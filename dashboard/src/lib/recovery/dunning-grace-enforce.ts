import "server-only";

import { supabaseAdmin } from "@/lib/supabase";
import { log } from "@/lib/logger";
import {
  getProxmoxHostRoutingConfigFromInfrastructure,
  getProxmoxInfrastructure,
  isProxmoxVmMissingResult,
  shutdownProxmoxInstance,
  type ProxmoxInfrastructure,
} from "@/lib/services/proxmox-instance-service";
import { rotatingContainmentBatch } from "@/lib/recovery/orphaned-instances";
import {
  hasTokenTierInGrace,
  resolveEffectiveSubscription,
} from "@/lib/billing/instance-entitlement";
import { paysForHostedCompute } from "@/lib/billing/hosted-compute";

const DUNNING_ENFORCE_LOG_SOURCE = "dunning-grace-enforce";

/** Terminal-for-now reason set once compute is actually stopped post-grace. */
export const GRACE_EXPIRED_ENTITLEMENT_REASON = "subscription_grace_expired";

const STOPPABLE_ENTITLEMENT_REASONS = ["subscription_past_due", "subscription_canceled"];

const SHUTDOWN_CALL_TIMEOUT_MS = 90_000;

const TERMINAL_LIFECYCLE_STATES = ["deleted", "deleting", "cold_archived", "pending_deletion", "archiving", "restoring"];

export function isDunningGraceEnforceLive(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.DUNNING_GRACE_ENFORCE_LIVE === "true";
}

type GraceEnforceOutcome =
  | "stopped"
  | "skipped_entitled"
  | "skipped_entitlement_unknown"
  | "skipped_no_instances"
  | "dry_run"
  | "error";

export interface GraceEnforceResult {
  userId: string;
  outcome: GraceEnforceOutcome;
  /** VMs actually stopped (live mode) or that WOULD stop (dry-run). */
  affected: number;
  detail?: string;
}

interface EnforceCandidate {
  id: string;
  user_id: string;
  proxmox_node: string | null;
  proxmox_vmid: number | null;
  host_id: string | null;
  config: Record<string, unknown> | null;
  infrastructure_provider: string | null;
  entitlement_reason?: string | null;
}

function resolveInfra(candidate: EnforceCandidate): ProxmoxInfrastructure | null {
  return (
    getProxmoxInfrastructure(candidate.config) ??
    (candidate.proxmox_vmid && candidate.proxmox_node
      ? ({
          provider: "proxmox" as const,
          node: candidate.proxmox_node,
          vmid: candidate.proxmox_vmid,
          privateIpv4: "",
          gatewayHost: "",
        } satisfies ProxmoxInfrastructure)
      : null)
  );
}

/**
 * Stop compute for a single user who has no entitlement left: a cancelled
 * owner, or a past_due owner whose grace has expired.
 *
 * @param userId  the cancelled, or past_due and grace-expired, subscriber
 * @param opts.live  override the env flag (tests / explicit callers)
 */
export async function enforceGraceExpiredComputeStop(
  userId: string,
  opts: { live?: boolean } = {}
): Promise<GraceEnforceResult> {
  const db = supabaseAdmin;
  if (!db) {
    return { userId, outcome: "error", affected: 0, detail: "db not configured" };
  }

  let effective: Awaited<ReturnType<typeof resolveEffectiveSubscription>>;
  let inTokenGrace = false;
  try {
    effective = await resolveEffectiveSubscription(userId, { throwOnQueryError: true });
    if (!paysForHostedCompute(effective)) inTokenGrace = await hasTokenTierInGrace(userId);
  } catch (err) {
    log.error("dunning grace enforce could not read the entitlement; stopping nothing", err, {
      source: DUNNING_ENFORCE_LOG_SOURCE,
      failureType: "grace_enforce_entitlement_unreadable",
      userId,
    });
    return {
      userId,
      outcome: "skipped_entitlement_unknown",
      affected: 0,
      detail: err instanceof Error ? err.message : "entitlement read failed",
    };
  }
  if (paysForHostedCompute(effective) || inTokenGrace) {
    return {
      userId,
      outcome: "skipped_entitled",
      affected: 0,
      detail: effective && !inTokenGrace
        ? `still entitled via ${effective.source}`
        : "token tier still inside its grace",
    };
  }

  const { data: rows, error } = await db
    .from("hermes_instances")
    .select(
      "id, user_id, proxmox_node, proxmox_vmid, host_id, config, infrastructure_provider, entitlement_reason"
    )
    .eq("user_id", userId)
    .eq("product_surface", "hermesos")
    .or(`entitlement_reason.is.null,entitlement_reason.in.(${STOPPABLE_ENTITLEMENT_REASONS.join(",")})`)
    .not("lifecycle_state", "in", `(${TERMINAL_LIFECYCLE_STATES.join(",")})`)
    .is("deleted_at", null);

  if (error) {
    log.error("failed to load grace-expired enforce candidates", error, {
      source: DUNNING_ENFORCE_LOG_SOURCE,
      failureType: "grace_enforce_query_failed",
      userId,
    });
    return { userId, outcome: "error", affected: 0, detail: error.message };
  }

  const candidates = (rows as EnforceCandidate[] | null) ?? [];
  if (candidates.length === 0) {
    return { userId, outcome: "skipped_no_instances", affected: 0 };
  }

  const live = opts.live ?? isDunningGraceEnforceLive();
  if (!live) {
    log.info("dunning grace enforce (dry-run) — would stop compute", {
      source: DUNNING_ENFORCE_LOG_SOURCE,
      userId,
      wouldStop: candidates.length,
    });
    return { userId, outcome: "dry_run", affected: candidates.length };
  }

  let stopped = 0;
  const nowIso = new Date().toISOString();
  for (const candidate of candidates) {
    try {
      const infra = resolveInfra(candidate);
      if (!infra) {
        continue;
      }

      const recheckBase = db
        .from("hermes_instances")
        .select("id")
        .eq("id", candidate.id)
        .is("deleted_at", null);
      const { data: stillEligible, error: recheckError } = await (
        candidate.entitlement_reason === null
          ? recheckBase.eq("entitlement_state", "suspended").is("entitlement_reason", null)
          : recheckBase.in("entitlement_reason", STOPPABLE_ENTITLEMENT_REASONS)
      );
      if (recheckError) throw new Error(recheckError.message || "eligibility re-check failed");
      if (!stillEligible || stillEligible.length === 0) continue;

      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        shutdownProxmoxInstance(infra, {
          expectedInstanceId: candidate.id,
          hostConfig: getProxmoxHostRoutingConfigFromInfrastructure(infra, {
            host_id: candidate.host_id,
          }),
          setOnboot: 0,
          shutdownTimeoutSeconds: 30,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("qm shutdown timed out")),
            SHUTDOWN_CALL_TIMEOUT_MS
          );
        }),
      ]).finally(() => clearTimeout(timer));

      if (!result.ok && !isProxmoxVmMissingResult(result)) {
        throw new Error(
          result.error || result.stderr || "qm shutdown returned non-zero"
        );
      }

      const baseUpdate = db
        .from("hermes_instances")
        .update({
          status: "stopped",
          lifecycle_state: "suspended",
          entitlement_state: "suspended",
          entitlement_reason: GRACE_EXPIRED_ENTITLEMENT_REASON,
          entitlement_suspended_at: nowIso,
          last_lifecycle_transition_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", candidate.id)
        .is("deleted_at", null);
      const { error: updateError } = await (
        candidate.entitlement_reason === null
          ? baseUpdate.eq("entitlement_state", "suspended").is("entitlement_reason", null)
          : baseUpdate.in("entitlement_reason", STOPPABLE_ENTITLEMENT_REASONS)
      );

      if (updateError) {
        throw new Error(updateError.message || "reason flip failed after stop");
      }
      stopped += 1;
      log.info("dunning grace enforce stopped compute", {
        source: DUNNING_ENFORCE_LOG_SOURCE,
        userId,
        instanceId: candidate.id,
        proxmoxNode: candidate.proxmox_node,
        proxmoxVmid: candidate.proxmox_vmid,
      });
    } catch (err) {
      log.error("dunning grace enforce failed for instance", err, {
        source: DUNNING_ENFORCE_LOG_SOURCE,
        failureType: "grace_enforce_stop_failed",
        userId,
        instanceId: candidate.id,
      });
    }
  }

  return {
    userId,
    outcome: stopped > 0 ? "stopped" : "error",
    affected: stopped,
    detail: stopped < candidates.length ? `${stopped}/${candidates.length} stopped` : undefined,
  };
}

/** Users the sweep takes per run, so one box that can never be stopped cannot starve the rest. */
export const BILLING_SWEEP_MAX_USERS_PER_RUN = 5;

/** The sweep stops starting new users after this long, so it cannot starve the lapse sweep in the same cron run. */
export const BILLING_SWEEP_BUDGET_MS = 60_000;

export interface BillingSweepResult {
  live: boolean;
  /** Users visited this run (at most BILLING_SWEEP_MAX_USERS_PER_RUN). */
  picked: number;
  stopped: number;
  /** Users whose enforcer call threw or ended in "error" (host unreachable, non-Proxmox box). */
  failed: number;
}

/**
 * Revisit computers whose owner was cancelled or left unpaid and whose row is
 * already suspended in the database. Those rows are the ones nothing else
 * reaches: customers suspended before the cancel handler powered computers off,
 * and any stop that failed once. Each picked user goes through
 * `enforceGraceExpiredComputeStop`, so every guard above applies: an entitled
 * user (including one who re-subscribed) is skipped, a failed entitlement read
 * stops nothing, and nothing is stopped or written unless
 * DUNNING_GRACE_ENFORCE_LIVE is "true".
 *
 * Owners whose hermes_subscriptions row is still `past_due` are left to the grace
 * reconciler: it asks Stripe before stopping anything, so a customer who paid
 * but whose webhook was lost is not stopped here. Stripe "unpaid" is stored as
 * status `inactive`, so those owners are swept.
 */
export async function sweepBillingSuspendedCompute(
  now: Date = new Date(),
  budgetMs: number = BILLING_SWEEP_BUDGET_MS
): Promise<BillingSweepResult> {
  const live = isDunningGraceEnforceLive();
  const result: BillingSweepResult = { live, picked: 0, stopped: 0, failed: 0 };
  const db = supabaseAdmin;
  if (!db) return result;

  const { data, error } = await db
    .from("hermes_instances")
    .select("user_id")
    .eq("product_surface", "hermesos")
    .eq("lifecycle_state", "suspended")
    .in("entitlement_reason", STOPPABLE_ENTITLEMENT_REASONS)
    .is("deleted_at", null)
    .order("user_id");
  if (error) {
    log.error("billing-suspended compute sweep could not list suspended rows", error, {
      source: DUNNING_ENFORCE_LOG_SOURCE,
      failureType: "billing_sweep_query_failed",
    });
    return result;
  }

  const { data: pastDueRows, error: pastDueError } = await db
    .from("hermes_subscriptions")
    .select("user_id")
    .eq("status", "past_due");
  if (pastDueError) {
    log.error("billing-suspended compute sweep could not list past_due subscriptions", pastDueError, {
      source: DUNNING_ENFORCE_LOG_SOURCE,
      failureType: "billing_sweep_query_failed",
    });
    return result;
  }
  const reconcilerOwned = new Set(
    ((pastDueRows as Array<{ user_id: string }> | null) ?? []).map((r) => r.user_id)
  );

  const userIds = Array.from(
    new Set(((data as Array<{ user_id: string }> | null) ?? []).map((r) => r.user_id))
  )
    .filter((id) => !reconcilerOwned.has(id))
    .sort();
  const picked = rotatingContainmentBatch(userIds, BILLING_SWEEP_MAX_USERS_PER_RUN, now);

  const startedAt = Date.now();
  for (const userId of picked) {
    if (result.picked > 0 && Date.now() - startedAt >= budgetMs) break;
    result.picked += 1;
    try {
      const outcome = await enforceGraceExpiredComputeStop(userId);
      if (outcome.outcome === "stopped") result.stopped += outcome.affected;
      if (outcome.outcome === "error") result.failed += 1;
    } catch (err) {
      result.failed += 1;
      log.error("billing-suspended compute sweep failed for a user", err, {
        source: DUNNING_ENFORCE_LOG_SOURCE,
        failureType: "billing_sweep_user_failed",
        userId,
      });
    }
  }
  return result;
}
