import { NextRequest } from "next/server";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { readBoundedJson } from "@/app/api/infrastructure/connections/request-security";
import {
  formatProvisionStageLabel,
  isContainerReadyRawStage,
  isProvisionStage,
  mapHostLaunchStageToProvisionStage,
  verifyProvisionCallbackToken,
} from "@/lib/hivra/provision-callback";
import { advanceProxmoxProvisionPoll } from "@/lib/hivra/proxmox-provision-poll";
import {
  resolveHivraAgentExecutionContext,
  type HivraAgentExecutionContext,
} from "@/lib/hivra/agent-execution-context";
import {
  hasAgentPostReadySeedNeeds,
  runAgentPostReadySeedsOnce,
} from "@/lib/hivra/agent-bootstrap-upkeep";
import { runAfterResponse } from "@/lib/hivra/after-response";
import { log } from "@/lib/logger";
import {
  elapsedMsSince,
  scheduleWorkspaceOpenSpan,
} from "@/lib/telemetry/workspace-open-latency";

export const maxDuration = 60;
const MAX_CALLBACK_BODY_BYTES = 4_096;
const CALLBACK_BODY_TIMEOUT_MS = 5_000;

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function extractCallbackToken(req: NextRequest): string | null {
  const headerToken = req.headers.get("x-hivra-callback-token")?.trim();
  if (headerToken) return headerToken;
  const authHeader = req.headers.get("authorization")?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, "").trim() || null;
  }
  return null;
}

export async function POST(req: NextRequest) {
  try {
    if (!supabaseAdmin) return noStore(apiError("Database not configured", 500));
    const admin = supabaseAdmin;
    const token = extractCallbackToken(req);
    if (!token) return noStore(apiError("Unauthorized", 401));

    const ip = getIP(req);
    if (!enforceRateLimit(`provision_callback:${ip}`, { limit: 120, windowMs: 60_000 }).success) {
      return noStore(apiError("Too many requests", 429));
    }

    const parsed = await readBoundedJson(req, MAX_CALLBACK_BODY_BYTES, CALLBACK_BODY_TIMEOUT_MS);
    if (!parsed.ok) {
      if (parsed.reason === "too_large") return noStore(apiError("Payload too large", 413));
      if (parsed.reason === "timeout") return noStore(apiError("Request body timeout", 408));
      return noStore(apiError("Invalid JSON payload", 400));
    }
    const body = parsed.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return noStore(apiError("Invalid callback payload", 400));
    }

    const record = body as Record<string, unknown>;
    const agentId = typeof record.agentId === "string" ? record.agentId.trim() : "";
    const operationId = typeof record.operationId === "string" ? record.operationId.trim() : "";
    const rawStage = typeof record.stage === "string" ? record.stage.trim().toLowerCase() : "";
    const stage = isProvisionStage(rawStage)
      ? rawStage
      : mapHostLaunchStageToProvisionStage(rawStage);

    if (!agentId || !operationId || !stage) {
      return noStore(apiError("Invalid callback payload", 400));
    }

    if (!verifyProvisionCallbackToken({ token, agentId, operationId })) {
      return noStore(apiError("Unauthorized", 401));
    }

    const { data: agent, error: loadError } = await supabaseAdmin
      .from("hivra_agents")
      .select("*")
      .eq("id", agentId)
      .maybeSingle();
    if (loadError) return noStore(apiError("Failed to load agent", 500));
    if (!agent) return noStore(apiError("Agent not found", 404));

    if (String(agent.operation_id ?? "") !== operationId) {
      return noStore(apiSuccess({ ignored: true, reason: "operation_mismatch" }));
    }
    if (agent.status !== "provisioning" && agent.status !== "starting") {
      return noStore(apiSuccess({ ignored: true, reason: "inactive_status" }));
    }
    if (agent.operation_kind !== "provision") {
      return noStore(apiSuccess({ ignored: true, reason: "non_provision_operation" }));
    }

    const stageLabel = formatProvisionStageLabel(stage);
    const markContainerReady = isContainerReadyRawStage(rawStage);
    let updatedAgent: Record<string, unknown> | null = null;
    let containerReadyNewlyMarked = false;

    let usedRpc = false;
    if (typeof supabaseAdmin.rpc === "function") {
      const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc(
        "record_hivra_provision_stage",
        {
          p_agent_id: agentId,
          p_operation_id: operationId,
          p_stage: stage,
          p_stage_label: stageLabel,
          p_mark_container_ready: markContainerReady,
        },
      );
      const missingRpc = rpcError?.code === "PGRST202" || rpcError?.code === "42883";
      if (rpcError && !missingRpc) return noStore(apiError("Failed to record provision stage", 503));
      if (!missingRpc) {
        usedRpc = true;
        const rpcRow = Array.isArray(rpcData) ? rpcData[0] : rpcData;
        if (rpcRow && typeof rpcRow === "object") {
          const recordRow = rpcRow as {
            operation_payload?: Record<string, unknown> | null;
            agent_row?: Record<string, unknown> | null;
            container_ready_newly_marked?: boolean;
          };
          if (
            recordRow.operation_payload &&
            typeof recordRow.operation_payload === "object" &&
            !Array.isArray(recordRow.operation_payload)
          ) {
            updatedAgent = { ...agent, operation_payload: recordRow.operation_payload };
          } else if (recordRow.agent_row && typeof recordRow.agent_row === "object") {
            updatedAgent = recordRow.agent_row;
          }
          containerReadyNewlyMarked = recordRow.container_ready_newly_marked === true;
        }
      }
    }
    if (!usedRpc) {
      const existingPayload =
        agent.operation_payload &&
        typeof agent.operation_payload === "object" &&
        !Array.isArray(agent.operation_payload)
          ? (agent.operation_payload as Record<string, unknown>)
          : {};
      const nowIso = new Date().toISOString();
      containerReadyNewlyMarked =
        markContainerReady && typeof existingPayload.container_ready_at !== "string";
      const nextPayload = {
        ...existingPayload,
        stage,
        stage_label: stageLabel,
        stage_updated_at: nowIso,
        ...(containerReadyNewlyMarked ? { container_ready_at: nowIso } : {}),
      };

      const { data: updatedRow, error: updateError } = await supabaseAdmin
        .from("hivra_agents")
        .update({ operation_payload: nextPayload })
        .eq("id", agentId)
        .eq("operation_id", operationId)
        .in("status", ["provisioning", "starting"])
        .eq("operation_kind", "provision")
        .select("*")
        .maybeSingle();
      if (updateError) return noStore(apiError("Failed to record provision stage", 503));
      updatedAgent = (updatedRow as Record<string, unknown> | null) ?? null;
    }

    if (!updatedAgent) return noStore(apiSuccess({ ok: true, stage, stageLabel, converged: false, stale: true }));

    if (containerReadyNewlyMarked) {
      const containerReadyMs =
        elapsedMsSince(agent.created_at ?? agent.operation_started_at) ?? 0;
      scheduleWorkspaceOpenSpan({
        openId: operationId,
        resourceKind: "hivra_agent",
        resourceId: agentId,
        stage: "container_ready",
        outcome: "ok",
        durationMs: containerReadyMs,
        source: "provision-callback",
        runtime: typeof agent.type === "string" ? agent.type : null,
        detail: {
          provision_stage: stage,
          raw_stage: rawStage,
        },
      });
    }

    let converged = false;
    let targetAgent = updatedAgent as Record<string, unknown>;
    let hasScopedTarget = true;
    const isTerminalCallbackStage = stage === "ready" || stage === "failed";
    if (isTerminalCallbackStage && usedRpc) {
      const { data: freshAgent, error: freshError } = await supabaseAdmin
        .from("hivra_agents")
        .select("*")
        .eq("id", agentId)
        .eq("operation_id", operationId)
        .eq("operation_kind", "provision")
        .maybeSingle();
      if (freshError || !freshAgent || typeof freshAgent !== "object") {
        hasScopedTarget = false;
      } else {
        targetAgent = freshAgent as Record<string, unknown>;
      }
    }
    if (
      isTerminalCallbackStage &&
      hasScopedTarget &&
      String(targetAgent.operation_id ?? "") === operationId &&
      targetAgent.operation_kind === "provision" &&
      (targetAgent.status === "provisioning" || targetAgent.status === "starting")
    ) {
      try {
        const ownerId = String(targetAgent.user_id);
        let memoizedContext: HivraAgentExecutionContext | null = null;
        const getExecutionContext = async (): Promise<HivraAgentExecutionContext> => {
          if (!memoizedContext) {
            memoizedContext = await resolveHivraAgentExecutionContext(ownerId, targetAgent);
          }
          return memoizedContext;
        };
        const poll = await advanceProxmoxProvisionPoll(
          ownerId,
          targetAgent,
          getExecutionContext,
          { bypassCallbackThrottle: true },
        );
        converged =
          "agent" in poll &&
          (poll.agent.status === "running" || poll.agent.status === "error");
        if (
          stage === "ready" &&
          "agent" in poll &&
          !poll.stop &&
          poll.agent.status === "running" &&
          poll.agent.desired_state !== "deleted"
        ) {
          const runningAgent = poll.agent;
          if (hasAgentPostReadySeedNeeds(runningAgent)) {
            try {
              runAfterResponse(
                async () => {
                  const { data: latestAgent, error: latestError } = await admin
                    .from("hivra_agents")
                    .select("*")
                    .eq("id", agentId)
                    .eq("user_id", ownerId)
                    .maybeSingle();
                  if (
                    latestError ||
                    !latestAgent ||
                    latestAgent.status !== "running" ||
                    latestAgent.desired_state === "deleted" ||
                    !hasAgentPostReadySeedNeeds(latestAgent as Record<string, unknown>)
                  ) {
                    return;
                  }
                  const ctx = await getExecutionContext();
                  await runAgentPostReadySeedsOnce(
                    latestAgent as Record<string, unknown>,
                    ownerId,
                    ctx,
                  );
                },
                {
                  source: "hivra/internal/provision-callback",
                  failureType: "provision_callback_post_ready_seed_failed",
                  userId: ownerId,
                  agentId,
                  operationId,
                },
              );
            } catch {
              // Outside a Next.js request scope (e.g. direct unit tests), skip
              // background scheduling cleanly; the next agent poll still seeds.
            }
          }
        }
      } catch (err) {
        log.warn("provision callback convergence failed", {
          source: "hivra/internal/provision-callback",
          agentId,
          operationId,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return noStore(apiSuccess({
      ok: true,
      stage,
      stageLabel,
      converged,
    }));
  } catch (err) {
    return noStore(handleApiError(err));
  }
}
