import { after } from "next/server";
import { log } from "@/lib/logger";
import { posthogClient } from "@/lib/posthog";
import { parseOpenId } from "@/lib/telemetry/open-id";

export type HivraAgentReadyEvidence =
  | "host_ready_result"
  | "remote_desktop_capability_receipt"
  | "recovery_log_marker"
  | "recovery_tunnel_healthz";

/**
 * Emit the canonical activation-readiness event only after the caller has won the atomic
 * provisioning-to-running completion. The stable insert id gives PostHog a
 * second dedupe boundary if a delivery retry ever crosses processes.
 *
 * This is deliberately server-side: accepting POST /api/hivra/agents creates
 * durable launch intent, but it does not prove that the runtime is reachable.
 */
export async function captureHivraAgentComputerReady(input: {
  userId: string;
  agentId: string;
  agentType: string | null;
  deploymentMode: string | null;
  operationId: string;
  vmid: number | null;
  evidence: HivraAgentReadyEvidence;
  openId?: string | null;
  durationMs?: number | null;
  containerToAppMs?: number | null;
}): Promise<void> {
  try {
    posthogClient.capture({
      distinctId: input.userId,
      event: "activation_instance_ready",
      properties: {
        lane: "hivra",
        outcome: "hivra_verified_running",
        hasInstanceId: true,
        agent_id: input.agentId,
        agent_type: input.agentType,
        deployment_mode: input.deploymentMode,
        operation_id: input.operationId,
        vmid: input.vmid,
        readiness_evidence: input.evidence,
        ...(parseOpenId(input.openId) ? { open_id: parseOpenId(input.openId) } : {}),
        ...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0
          ? { duration_ms: Math.round(input.durationMs) }
          : {}),
        ...(typeof input.containerToAppMs === "number" && Number.isFinite(input.containerToAppMs) && input.containerToAppMs >= 0
          ? { container_to_app_ms: Math.round(input.containerToAppMs) }
          : {}),
        $insert_id: `activation_instance_ready_${input.agentId}`,
        $set_once: { hermes_user_id: input.userId },
      },
    });
    // Trigger flush off the readiness critical path while keeping the serverless
    // invocation alive via Next.js after() so activation_instance_ready is never dropped.
    const flushPromise = Promise.resolve(posthogClient.flush()).catch((flushError) => {
      log.warn(
        "failed to flush hivra activation_instance_ready",
        {
          source: "hivra/agent-ready-telemetry",
          failureType: "hivra_agent_ready_flush_failed",
          userId: input.userId,
          agentId: input.agentId,
          agentType: input.agentType,
          deploymentMode: input.deploymentMode,
        },
        flushError,
      );
    });
    try {
      after(() => flushPromise);
    } catch {
      void flushPromise;
    }
  } catch (error) {
    log.warn(
      "failed to capture hivra activation_instance_ready",
      {
        source: "hivra/agent-ready-telemetry",
        failureType: "hivra_agent_ready_capture_failed",
        userId: input.userId,
        agentId: input.agentId,
        agentType: input.agentType,
        deploymentMode: input.deploymentMode,
      },
      error,
    );
  }
}
