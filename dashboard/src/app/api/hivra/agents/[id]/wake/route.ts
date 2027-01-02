// Wake a sleeping agent. The owner's agent page calls this when it opens a
// computer that is napping or hibernated, and the chat calls it again if a
// send fails. It waits up to 45 seconds for the wake: 200 when the agent is up,
// 202 while it is still waking (ask again), 409 when the computer is switched off
// (it has to be started, not woken), and an error when it cannot be woken.

export const runtime = "nodejs";
// The invocation also covers the hibernate slot wait, restore and health check in after().
export const maxDuration = 350;

import { after, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { supabaseAdmin } from "@/lib/supabase";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { ensureHivraAgentAwake, MANAGED_WAKE_WORK_BUDGET_MS } from "@/lib/hivra/agent-wake";
import { isAgentAwake } from "@/lib/hivra/agent-sleep-store";
import { HOSTED_COMPUTE_REQUIRES_PLAN_MESSAGE } from "@/lib/billing/hosted-compute";
import { allowsOwnerChatPrewake } from "@/lib/hivra/owner-chat-prewake";
import { waitForPublicChatGateway } from "@/lib/hivra/public-chat-wake";
import { touchHivraAgentLastActivity } from "@/lib/hivra/agent-last-activity";
import {
  extractOpenIdFromHeaders,
  OPEN_ID_HEADER,
  recordWorkspaceOpenSpan,
  resolveOpenId,
  type WakeTimingSummary,
  type WorkspaceOpenOutcome,
} from "@/lib/telemetry/workspace-open-latency";

const WAKE_WAIT_MS = 45_000;
const CHAT_GATEWAY_WAIT_MS = 8_000;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const startMs = Date.now();
  const workDeadlineMs = startMs + MANAGED_WAKE_WORK_BUDGET_MS;
  try {
    const { id } = await params;
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 500);
    if (!isSameOriginMutationRequest(req)) return apiError("Same-origin request required.", 403);
    const limited = enforceAuthenticatedRouteRateLimit(req, {
      routeKey: "hivra_agent_wake",
      userId,
      limit: 30,
      windowMs: 5 * 60_000,
    });
    if (limited) return limited;

    const parsedBody = await req.json().catch(() => null);
    const source = parsedBody?.source;
    const openId = resolveOpenId(
      parsedBody?.openId,
      parsedBody?.open_id,
      extractOpenIdFromHeaders(req.headers),
    );
    // Owner scope first: ensureHivraAgentAwake reads by id alone.
    const baseWakeQuery = supabaseAdmin
      .from("hivra_agents")
      .select("id,status,deployment_mode,computer_substrate,deployment_target_id,infrastructure_connection_id,canary_qa_holder_expires_at,seat_funding,sleep_state,sleep_stored_at,type,chat_url,cf_hostname,api_token")
      .eq("id", id)
      .eq("user_id", userId);
    const activeWakeQuery = typeof baseWakeQuery.neq === "function"
      ? baseWakeQuery.neq("status", "deleted")
      : baseWakeQuery;
    const { data: agent, error } = await activeWakeQuery.maybeSingle();
    if (error && !["PGRST116", "22P02"].includes(error.code)) {
      return apiError("Could not load this computer.", 503);
    }
    if (!agent) return apiError("Agent not found", 404);

    const chatOpen = source === "chat-open";
    const chat = source === "chat" || source === "chat-typing" || chatOpen;
    const requireChatGateway = chat && allowsOwnerChatPrewake(agent);
    if (source === "chat-typing" && !requireChatGateway) return apiError("Typing wake is unavailable for this computer.", 403);
    if (chatOpen && !requireChatGateway) return apiError("Chat open wake is unavailable for this computer.", 403);
    const wakeTrigger = chat && !chatOpen ? "action" : "open";
    const allowedWakeSource =
      source === "chat" || source === "chat-typing" || source === "chat-open"
        ? source
        : null;
    const deferredTasks: Array<() => Promise<unknown>> = [];
    let afterScheduled = false;
    let afterFinished = false;
    const scheduleAfterOnce = (task: () => Promise<unknown>) => {
      if (afterFinished) {
        void task().catch(() => undefined);
        return;
      }
      deferredTasks.push(task);
      if (afterScheduled) return;
      afterScheduled = true;
      const runAll = async () => {
        try {
          while (deferredTasks.length > 0) {
            const batch = deferredTasks.splice(0);
            await Promise.allSettled(batch.map((fn) => Promise.resolve().then(fn)));
          }
        } finally {
          afterFinished = true;
        }
      };
      try {
        after(runAll);
      } catch {
        void runAll();
      }
    };
    const emitWakeSpan = (
      outcome: WorkspaceOpenOutcome,
      extra: Record<string, unknown> = {},
    ) => {
      // Capture handler latency synchronously before deferring persistence to after().
      const durationMs = Math.max(0, Date.now() - startMs);
      scheduleAfterOnce(() =>
        recordWorkspaceOpenSpan({
          openId,
          resourceKind: "hivra_agent",
          resourceId: String(agent.id),
          stage: "wake_agent",
          outcome,
          durationMs,
          source: "api-hivra-agent-wake",
          runtime: typeof agent.type === "string" ? agent.type : null,
          detail: {
            trigger: wakeTrigger,
            ...(allowedWakeSource ? { wake_source: allowedWakeSource } : {}),
            ...extra,
          },
        }),
      );
    };
    let wakeTimings: WakeTimingSummary | undefined;
    const result = await ensureHivraAgentAwake(String(agent.id), {
      trigger: wakeTrigger,
      portableOwnerId: userId,
      openId,
      onTimings: (timings) => { wakeTimings = timings; },
      ...(!isAgentAwake(agent) ? {
        knownAsleepRow: {
          user_id: userId,
          deployment_mode: agent.deployment_mode,
          computer_substrate: agent.computer_substrate,
          deployment_target_id: agent.deployment_target_id,
          infrastructure_connection_id: agent.infrastructure_connection_id,
          canary_qa_holder_expires_at: agent.canary_qa_holder_expires_at,
        },
      } : {}),
      waitMs: WAKE_WAIT_MS,
      workDeadlineMs,
      onBackground: (work) => scheduleAfterOnce(() => work),
      ...(requireChatGateway ? {
        chatGateway: {
          signal: req.signal,
          deadlineMs: startMs + WAKE_WAIT_MS,
          expected: {
            chat_url: agent.chat_url,
            cf_hostname: agent.cf_hostname,
            api_token: agent.api_token,
          },
        },
      } : {}),
    });

    const timingDetail: Record<string, unknown> = {
      ...(result.wakeMs !== undefined ? { wake_ms: result.wakeMs } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(wakeTimings?.via ? { via: wakeTimings.via } : {}),
      ...(wakeTimings?.healthzMs !== undefined ? { healthz_ms: wakeTimings.healthzMs } : {}),
      ...(wakeTimings?.chatGatewayMs !== undefined ? { chat_gateway_ms: wakeTimings.chatGatewayMs } : {}),
      ...(wakeTimings?.appMs !== undefined ? { app_ms: wakeTimings.appMs } : {}),
    };

    if (result.state === "cold") {
      emitWakeSpan("cold", timingDetail);
      // The computer is off with nothing saved, so there is nothing to wake. Saying "awake"
      // here would send the page to a tunnel that is down; the normal Start action owns this.
      return apiError("Your computer is switched off. Start it from its power controls.", 409, undefined, {
        code: "not_running",
        state: "cold",
      });
    }
    if (result.state === "awake") {
      let chatGatewayProbeMs: number | undefined;
      if (requireChatGateway) {
        const probeStartedAt = Date.now();
        const { data: current, error: readError } = await supabaseAdmin
          .from("hivra_agents")
          .select("status,deployment_mode,computer_substrate,seat_funding,sleep_stored_at,type,sleep_state,operation_kind,chat_url,cf_hostname,api_token")
          .eq("id", id)
          .eq("user_id", userId)
          .maybeSingle();
        const deadline = Math.min(startMs + WAKE_WAIT_MS, Date.now() + CHAT_GATEWAY_WAIT_MS);
        const alreadyVerified = result.chatGatewayReady === true && !req.signal.aborted && Date.now() < deadline;
        if (readError || !current || !allowsOwnerChatPrewake(current) || current.type !== agent.type ||
            current.chat_url !== agent.chat_url || current.cf_hostname !== agent.cf_hostname || current.api_token !== agent.api_token ||
            (current.sleep_state != null && current.sleep_state !== "awake") || current.operation_kind === "delete" ||
            (!alreadyVerified && !(await waitForPublicChatGateway(current, deadline, req.signal)))) {
          emitWakeSpan("unavailable", {
            ...timingDetail,
            reason: "public_chat_not_ready",
            chat_gateway_probe_ms: Date.now() - probeStartedAt,
          });
          return apiError("Your computer woke up, but chat couldn’t reach it. Try again in a moment.", 503, undefined, {
            state: "failed", reason: "public_chat_not_ready",
          });
        }
        chatGatewayProbeMs = Date.now() - probeStartedAt;
      }
      if (source === "chat" || source === "chat-typing") {
        await touchHivraAgentLastActivity(supabaseAdmin, { agentId: String(agent.id), userId });
      }
      emitWakeSpan("ok", {
        ...timingDetail,
        ...(chatGatewayProbeMs !== undefined ? { chat_gateway_probe_ms: chatGatewayProbeMs } : {}),
      });
      const response = apiSuccess({
        state: result.state,
        ...(result.wakeMs !== undefined ? { wakeMs: result.wakeMs } : {}),
        ...(result.sleepGeneration !== undefined ? { sleepGeneration: result.sleepGeneration } : {}),
      });
      response.headers.set("Cache-Control", "no-store");
      response.headers.set(OPEN_ID_HEADER, openId);
      return response;
    }
    if (result.state === "waking") {
      emitWakeSpan("waking", timingDetail);
      const response = apiSuccess({ state: "waking" }, 202);
      response.headers.set("Cache-Control", "no-store");
      response.headers.set(OPEN_ID_HEADER, openId);
      return response;
    }
    if (result.reason === "lapsed") {
      emitWakeSpan("denied", timingDetail);
      return apiError(
        `${HOSTED_COMPUTE_REQUIRES_PLAN_MESSAGE} This computer's files are kept.`,
        402,
        undefined,
        { code: "instance_entitlement_suspended", state: "failed" },
      );
    }
    if (result.reason === "not_found") return apiError("Agent not found", 404);
    emitWakeSpan("error", timingDetail);
    return apiError("Your agent could not be woken up. Try again in a moment.", 503, undefined, {
      state: "failed",
      reason: result.reason ?? "wake_failed",
    });
  } catch (error) {
    return handleApiError(error);
  }
}
