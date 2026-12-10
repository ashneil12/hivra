import { NextRequest } from "next/server";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";
import {
  formatProvisionStageLabel,
  isProvisionStage,
  mapHostLaunchStageToProvisionStage,
  verifyProvisionCallbackToken,
} from "@/lib/hivra/provision-callback";
import { advanceProxmoxProvisionPoll } from "@/lib/hivra/proxmox-provision-poll";
import { resolveHivraAgentExecutionContext } from "@/lib/hivra/agent-execution-context";
import { log } from "@/lib/logger";

export const maxDuration = 60;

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
    if (!supabaseAdmin) return apiError("Database not configured", 500);
    const token = extractCallbackToken(req);
    if (!token) return apiError("Unauthorized", 401);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Invalid JSON payload", 400);
    }
    if (!body || typeof body !== "object") {
      return apiError("Invalid callback payload", 400);
    }

    const record = body as Record<string, unknown>;
    const agentId = typeof record.agentId === "string" ? record.agentId.trim() : "";
    const operationId = typeof record.operationId === "string" ? record.operationId.trim() : "";
    const rawStage = typeof record.stage === "string" ? record.stage.trim() : "";
    const stage = isProvisionStage(rawStage)
      ? rawStage
      : mapHostLaunchStageToProvisionStage(rawStage);

    if (!agentId || !operationId || !stage) {
      return apiError("Invalid callback payload", 400);
    }

    if (!verifyProvisionCallbackToken({ token, agentId, operationId })) {
      return apiError("Unauthorized", 401);
    }

    const { data: agent, error: loadError } = await supabaseAdmin
      .from("hivra_agents")
      .select("*")
      .eq("id", agentId)
      .maybeSingle();
    if (loadError) return apiError("Failed to load agent", 500);
    if (!agent) return apiError("Agent not found", 404);

    if (String(agent.operation_id ?? "") !== operationId) {
      return apiSuccess({ ignored: true, reason: "operation_mismatch" });
    }

    const existingPayload =
      agent.operation_payload && typeof agent.operation_payload === "object"
        ? (agent.operation_payload as Record<string, unknown>)
        : {};
    const stageLabel = formatProvisionStageLabel(stage);
    const nextPayload = {
      ...existingPayload,
      stage,
      stage_label: stageLabel,
      stage_updated_at: new Date().toISOString(),
    };

    const { data: updatedAgent, error: updateError } = await supabaseAdmin
      .from("hivra_agents")
      .update({ operation_payload: nextPayload })
      .eq("id", agentId)
      .eq("operation_id", operationId)
      .select("*")
      .maybeSingle();
    if (updateError) return apiError("Failed to record provision stage", 503);
    if (!updatedAgent) return apiSuccess({ ok: true, stage, stageLabel, converged: false, stale: true });

    let converged = false;
    const targetAgent = updatedAgent as Record<string, unknown>;
    if (
      stage === "ready" &&
      (targetAgent.status === "provisioning" || targetAgent.status === "starting")
    ) {
      try {
        const ownerId = String(targetAgent.user_id);
        const poll = await advanceProxmoxProvisionPoll(
          ownerId,
          targetAgent,
          () => resolveHivraAgentExecutionContext(ownerId, targetAgent),
        );
        converged = "agent" in poll && poll.agent.status === "running";
      } catch (err) {
        log.warn("provision callback convergence failed", {
          source: "hivra/internal/provision-callback",
          agentId,
          operationId,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return apiSuccess({
      ok: true,
      stage,
      stageLabel,
      converged,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
