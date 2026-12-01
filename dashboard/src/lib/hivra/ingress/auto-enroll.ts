import "server-only";

// Non-blocking auto host-ingress enrollment for newly ready paid managed
// Proxmox KVMs. Moves the agent's public connector to the host right after
// first launch so subsequent hibernations wake without guest cloudflared
// reconnect latency.
//
// Strict fail-open: any refusal, timeout, or error leaves the agent serving
// through its guest connector and never fails or delays launch completion.

import { log } from "@/lib/logger";
import { runAfterResponse } from "@/lib/hivra/after-response";
import { isAgentAwake } from "@/lib/hivra/agent-sleep-store";
import { isCanonicalGitCanaryDeployment } from "@/lib/hivra/canonical-git-canary";
import {
  parseAgentIngressMode,
  parseBool,
  resolveHostIngressMode,
} from "@/lib/hivra/ingress/config";
import { enableHostIngress, type IngressRunResult } from "@/lib/hivra/ingress/enable";
import { isPrivateGuestIp, resolveIngressSecret } from "@/lib/hivra/ingress/route-file";
import {
  ingressLeaseHeld,
  readAgentIngressRow,
  type AgentIngressRow,
} from "@/lib/hivra/ingress/store";

const LOG_SOURCE = "hivra-ingress-auto-enroll";

export const AUTO_ENROLL_FLAG_ENV = "HIVRA_AUTO_HOST_INGRESS_ON_LAUNCH";
export const DEFAULT_AUTO_ENROLL_TIMEOUT_MS = 60_000;

type Env = Record<string, string | undefined>;
type AgentRow = Record<string, unknown>;

export type AutoEnrollTrigger = "provision" | "recovery";

export interface AutoEnrollDeps {
  env: Env;
  readIngressRow(agentId: string): Promise<AgentIngressRow | null>;
  enable(agentId: string): Promise<IngressRunResult>;
  timeoutMs: number;
}

export interface AutoEnrollResult {
  status: "enrolled" | "already_enrolled" | "skipped" | "failed" | "timed_out";
  agentId: string;
  reason?: string;
  ms: number;
  mode?: "guest" | "host" | "unknown";
  phase?: string;
}

/**
 * Whether newly ready paid managed Proxmox KVMs should auto-enroll into host
 * ingress. Opt-in via HIVRA_AUTO_HOST_INGRESS_ON_LAUNCH (default false on
 * production and non-Canary deployments). On canonical Git Canary, defaults to
 * true when unset so fresh Canary KVMs enrol automatically once host ingress
 * switches are on; an explicit false/0/off value still disables it.
 */
export function isAutoHostIngressOnLaunchEnabled(env: Env = process.env): boolean {
  const raw = env[AUTO_ENROLL_FLAG_ENV];
  if (raw !== undefined && raw.trim() !== "") {
    return parseBool(raw);
  }
  return isCanonicalGitCanaryDeployment(env);
}

/**
 * Why an agent row is ineligible for automatic host-ingress enrollment on
 * launch, or null when eligible. Pure.
 */
export function autoEnrollIneligibleReason(row: AgentRow): string | null {
  if (row.deployment_mode !== "hivra-managed") return "not_managed";
  if (row.deployment_target_id != null) return "custom_deployment_target";
  if (row.computer_substrate !== "proxmox-kvm") return "unsupported_substrate";
  if (row.seat_funding !== "paid") return "not_paid_seat";
  if (row.status !== "running" || (row.desired_state !== undefined && row.desired_state !== "running")) {
    return "agent_not_running";
  }
  if (row.operation_id) return "agent_busy";
  if (!isAgentAwake(row)) return "agent_asleep";
  if (
    typeof row.cf_tunnel_id !== "string" || !row.cf_tunnel_id.trim()
    || typeof row.cf_hostname !== "string" || !row.cf_hostname.trim()
  ) {
    return "no_named_tunnel";
  }
  if (typeof row.ip !== "string" || !isPrivateGuestIp(row.ip)) return "guest_ip_unknown";
  return null;
}

function precheckSkipReason(agent: AgentRow, env: Env): string | null {
  if (typeof agent.id !== "string" || !agent.id.trim()) return "invalid_agent_id";
  if (!isAutoHostIngressOnLaunchEnabled(env)) return "flag_disabled";
  if (resolveHostIngressMode(env) === "off") return "ingress_mode_off";
  if (!resolveIngressSecret(env)) return "ingress_secret_missing";
  return autoEnrollIneligibleReason(agent);
}

const DEFAULT_DEPS: AutoEnrollDeps = {
  env: process.env,
  readIngressRow: readAgentIngressRow,
  enable: (agentId) => enableHostIngress(agentId),
  timeoutMs: DEFAULT_AUTO_ENROLL_TIMEOUT_MS,
};

/**
 * Attempts host-ingress enrollment for a newly ready paid managed Proxmox KVM.
 * Bounded by a timeout and strictly fail-open: never throws, and any failure
 * leaves the agent on guest ingress.
 */
export async function autoEnrollHostIngress(
  agent: AgentRow,
  options: { trigger?: AutoEnrollTrigger; deps?: Partial<AutoEnrollDeps> } = {},
): Promise<AutoEnrollResult> {
  const startedAt = Date.now();
  const trigger: AutoEnrollTrigger = options.trigger ?? "provision";
  const deps: AutoEnrollDeps = { ...DEFAULT_DEPS, ...(options.deps ?? {}) };
  const agentId = typeof agent.id === "string" ? agent.id.trim() : "";

  const skipReason = precheckSkipReason(agent, deps.env);
  if (skipReason) {
    return { status: "skipped", agentId, reason: skipReason, ms: Date.now() - startedAt };
  }

  let existing: AgentIngressRow | null = null;
  try {
    existing = await deps.readIngressRow(agentId);
  } catch (error) {
    const ms = Date.now() - startedAt;
    log.warn("auto host-ingress pre-read failed; keeping guest ingress", {
      source: LOG_SOURCE,
      failureType: "hivra_ingress_auto_enroll_read_failed",
      agentId,
      trigger,
      ms,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return { status: "failed", agentId, reason: "ingress_row_unreadable", ms, mode: "guest" };
  }

  if (existing) {
    const existingMode = parseAgentIngressMode(existing.mode);
    if (existingMode === "host" && existing.phase === "cutover") {
      return {
        status: "already_enrolled",
        agentId,
        ms: Date.now() - startedAt,
        mode: "host",
        phase: "cutover",
      };
    }
    if (ingressLeaseHeld(existing)) {
      return { status: "skipped", agentId, reason: "lease_held", ms: Date.now() - startedAt };
    }
    if (existing.phase === "rolled_back") {
      return { status: "skipped", agentId, reason: "previously_rolled_back", ms: Date.now() - startedAt };
    }
  }

  const timeoutMs = Math.max(1, deps.timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const enablePromise = deps.enable(agentId);
    // Prevent unhandled rejection if the timeout wins the race.
    void enablePromise.catch(() => undefined);

    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });

    const outcome = await Promise.race([enablePromise, timeoutPromise]);
    const ms = Date.now() - startedAt;

    if (outcome === "timeout") {
      log.warn("auto host-ingress enrollment timed out; keeping guest ingress", {
        source: LOG_SOURCE,
        failureType: "hivra_ingress_auto_enroll_timed_out",
        agentId,
        trigger,
        timeoutMs,
        ms,
      });
      return { status: "timed_out", agentId, reason: "timeout", ms, mode: "guest" };
    }

    if (outcome.ok) {
      const status = outcome.already ? "already_enrolled" : "enrolled";
      log.info("auto host-ingress enrollment finished", {
        source: LOG_SOURCE,
        agentId,
        trigger,
        enrollStatus: status,
        mode: outcome.mode,
        phase: outcome.phase,
        ms,
      });
      return {
        status,
        agentId,
        ms,
        mode: outcome.mode,
        phase: outcome.phase,
      };
    }

    if (outcome.reason === "ingress_off") {
      log.info("auto host-ingress enrollment skipped because host ingress is off", {
        source: LOG_SOURCE,
        agentId,
        trigger,
        reason: outcome.reason,
        ms,
      });
      return {
        status: "skipped",
        agentId,
        reason: outcome.reason,
        ms,
        mode: outcome.mode,
        phase: outcome.phase,
      };
    }

    log.warn("auto host-ingress enrollment failed; falling back to guest ingress", {
      source: LOG_SOURCE,
      failureType: "hivra_ingress_auto_enroll_failed",
      agentId,
      trigger,
      reason: outcome.reason ?? "enable_failed",
      mode: outcome.mode,
      phase: outcome.phase,
      ms,
    });
    return {
      status: "failed",
      agentId,
      reason: outcome.reason ?? "enable_failed",
      ms,
      mode: outcome.mode,
      phase: outcome.phase,
    };
  } catch (error) {
    const ms = Date.now() - startedAt;
    log.warn("auto host-ingress enrollment threw; falling back to guest ingress", {
      source: LOG_SOURCE,
      failureType: "hivra_ingress_auto_enroll_threw",
      agentId,
      trigger,
      ms,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return { status: "failed", agentId, reason: "enable_threw", ms, mode: "guest" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Schedules non-blocking host-ingress auto-enrollment after the HTTP response
 * completes. Returns true only when pre-checks pass and background work was
 * queued. Never throws.
 */
export function scheduleAutoHostIngressEnrollment(
  agent: AgentRow,
  options: {
    trigger?: AutoEnrollTrigger;
    env?: Env;
    schedule?: (task: () => Promise<unknown>) => void;
    deps?: Partial<AutoEnrollDeps>;
  } = {},
): boolean {
  const env = options.env ?? options.deps?.env ?? process.env;
  if (precheckSkipReason(agent, env) !== null) return false;

  const trigger: AutoEnrollTrigger = options.trigger ?? "provision";
  const agentId = String(agent.id).trim();
  const task = () => autoEnrollHostIngress(agent, {
    trigger,
    deps: { ...(options.deps ?? {}), env },
  });

  if (options.schedule) {
    try {
      options.schedule(task);
      return true;
    } catch {
      return false;
    }
  }

  try {
    runAfterResponse(task, {
      source: LOG_SOURCE,
      failureType: "hivra_ingress_auto_enroll_background_failed",
      agentId,
      trigger,
    });
    return true;
  } catch {
    // Outside a Next.js request scope (e.g., background script/test): skip cleanly.
    return false;
  }
}
