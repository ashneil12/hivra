import "server-only";

import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import { parseSleepMode, sleepMemoryDropAfterDays, type SleepMode } from "./agent-sleep-policy";
import { resetSleepMemoryDropCooldowns, runSleepMemoryDrops, type MemoryDropCounts } from "./sleep-memory-drop";
import { resetSleepStorageState, runSleepStorage, type SleepStorageCounts } from "./sleep-storage";
import { resolveHivraProxmoxHost } from "./proxmox-target";
import {
  SCHEDULED_WAKE_LEAD_SECONDS,
  resolveSleepTimings,
  sleepHivraAgent,
  type SleepOutcome,
} from "./agent-sleep";
import { HOLDER_SEAT_HIBERNATE_AFTER_NAP_SECONDS, HOLDER_SEAT_NAP_AFTER_SECONDS } from "./seat-funding";
import { CANARY_DISK_IDLE_SECONDS, canaryIdleHibernateEnabled } from "./canary-idle-hibernate";
import { ensureHivraAgentAwake, type AgentRow, type EnsureAwakeResult } from "./agent-wake";
import { STALE_LEASE_MS, reconcileAgentSleep, sleepLeaseKind } from "./sleep-reconcile";
import { markAgentAwake } from "./sleep-aware";
import { telegramWakeCleanupEnabled } from "./telegram-wake/config";
import { runTelegramWakeSweep, type TelegramSweepCounts } from "./telegram-wake/sweep";
import { channelWakeCleanupEnabled } from "./channel-wake/config";
import { runChannelWakeSweep, type ChannelSweepCounts } from "./channel-wake/sweep";
import { disarmChannelsForWake, settleChannelsAfterWake } from "./channel-wake/lifecycle";
import { logAgentSleepEvent, parseSleepGeneration, reconcileAgentSleepState } from "./agent-sleep-store";
import { resolveSleepTarget } from "./agent-wake";
import { runProxmoxHostScript } from "@/lib/services/proxmox-instance-service";
import {
  INTERRUPTED_INGRESS_ERRORS,
  INTERRUPTED_INGRESS_PHASES,
  agentIngressStateFrom,
  hostIngressConfigured,
} from "./ingress/wake-client";
import type { AgentIngressRow } from "./ingress/store";
import type { IngressHostRow } from "./ingress/config";
import {
  buildIngressSweepHostScript,
  parseIngressMarkers,
  parseIngressStatsLine,
  proxyWakeAfter,
} from "./ingress/proxy-stats";

// The host state script, its parser and the lease rules live in sleep-reconcile.ts; they
// are re-exported here because this is where the sweep's callers and tests look for them.
export {
  SLEEP_STATE_PREFIX,
  STALE_LEASE_MS,
  buildSleepStateHostScript,
  leaselessReconcileTarget,
  parseSleepStateReceipt,
  staleLeaseResult,
  type SleepStateReceipt,
} from "./sleep-reconcile";

/**
 * The sleep sweep: the cron that puts idle agents to sleep and keeps the sleep
 * machinery honest. Every minute, in this order and inside one time budget:
 *
 *   1. Scheduled wakes: an agent whose next job is close is woken ahead of it.
 *   2. Stale lease recovery: a sleep or wake lease older than six minutes is
 *      finished to the state the host reports. Then record drift: agents whose
 *      sleep record is not awake without a lease, and awake agents that changed
 *      sleep state lately, are checked against the host and the record is set
 *      to what the host shows (an awake record on a paused or hibernated
 *      computer is corrected and the agent is woken).
 *   3. Hibernate: agents that have napped long enough save their memory to disk.
 *   4. Nap: awake agents that pass the cheap database prefilter go to
 *      sleepHivraAgent, and its live idle probe makes the real decision.
 *
 * Dark by default: it does nothing unless HIVRA_SLEEP_MODE is `canary` or `on`,
 * and it only touches hosts whose own sleep_mode is `canary` or `on`. Fail
 * toward awake: anything unknown or unreadable leaves the agent alone, and none
 * of it writes hivra_agents.status. A sleep that was cut off by the budget
 * leaves its lease for step 2 to settle on a later run.
 */

const LOG_SOURCE = "sleep-idle-agents";

/** The budget for starting work. A nap is cut off at it; the route's maxDuration is far above it. */
export const SWEEP_BUDGET_MS = 50_000;
/**
 * A hibernate may run past the budget, up to this long from the start of the run:
 * its host script is allowed 240 s, and cutting the call off would leave the
 * agent hibernating with no one to finish the lease. The route's maxDuration is 300 s.
 */
export const HIBERNATE_HARD_LIMIT_MS = 285_000;
/** While an agent is coming back from storage, the storage step looks again this often within one run. */
export const STORAGE_RECHECK_MS = 4_000;
const STORAGE_RECHECK_MARGIN_MS = 6_000;
const STORAGE_RECHECK_MAX = 12;
/** Scheduled wakes may use at most this much of the budget, so sleeping still gets a turn. */
const WAKE_STEP_BUDGET_MS = 22_000;
/** The Telegram webhook step's own share of the run, so a slow Telegram never starves the sleep step after it. */
const TELEGRAM_STEP_BUDGET_MS = 10_000;
/** The other channels' step gets the same share. */
const CHANNEL_STEP_BUDGET_MS = 10_000;
const WAKE_MAX_PER_RUN = 10;
const WAKE_CONCURRENCY = 4;
/** A wake that failed is retried by the schedule only after this long. */
const WAKE_RETRY_BACKOFF_MS = 5 * 60_000;

const LEASE_MAX_PER_RUN = 10;
/** More rows are read than settled, so leases that are left in place do not block the rest. */
const LEASE_SCAN_LIMIT = 40;
/** A lease the sweep had to leave is not looked at again for this long (best effort, per server instance). */
const LEASE_LEFT_COOLDOWN_MS = 5 * 60_000;
const LEASE_CONCURRENCY = 3;

/** Record drift: how many agents are checked against their host per run, and how many at once. */
const DRIFT_MAX_PER_RUN = 6;
const DRIFT_CONCURRENCY = 3;
const DRIFT_SCAN_LIMIT = 60;
/** A transient or failed record with no lease is checked once it has sat this long (the lease age limit). */
const DRIFT_STUCK_AFTER_MS = STALE_LEASE_MS;
/** An asleep record is checked only after it has been that way this long. */
const DRIFT_ASLEEP_AFTER_MS = 10 * 60_000;
/** An awake record is checked when its sleep state changed lately, but not while that change may still be settling. */
const DRIFT_AWAKE_RECENT_MS = 60 * 60_000;
const DRIFT_AWAKE_SETTLE_MS = 5 * 60_000;
/** An agent that was checked is not checked again for this long (best effort, per server instance). */
const DRIFT_COOLDOWN_MS = 15 * 60_000;

/** Work per host per run: hibernates and naps together. */
export const HOST_WORK_CAP = 3;
/** Calls per host per run, including cheap refusals, so a long candidate list cannot eat the run. */
const HOST_CALL_CAP = 12;
const CANDIDATE_SCAN_LIMIT = 500;
const PREFILTER_CHUNK = 100;
const PREFILTER_ROWS = 1000;
/** Time that must be left before a sleep may start. */
const MIN_NAP_START_MS = 20_000;
const MIN_HIBERNATE_START_MS = 30_000;
/** An agent the live probe found busy is not probed again for this long (best effort, per server instance). */
export const NOT_IDLE_COOLDOWN_MS = 5 * 60_000;

/** Skips that never reached a host: they do not use up a host's work cap. */
const CHEAP_SKIPS = new Set([
  "sleep_mode_off",
  "observe_only",
  "agent_unreadable",
  "not_awake",
  "not_awake_or_napping",
  "generation_unknown",
  "claim_refused",
]);

const cooldowns = new Map<string, number>();
const leaseCooldowns = new Map<string, number>();
const driftCooldowns = new Map<string, number>();
const INGRESS_KILL_WAKE_COOLDOWN_MS = 5 * 60_000;
const ingressCooldowns = new Map<string, number>();
const setBoundedCooldown = (m: Map<string, number>, k: string, until: number, nowMs: number) => { if (m.size >= 1024) { for (const [ek, ev] of m) if (ev <= nowMs) m.delete(ek); while (m.size >= 1024) { const o = m.keys().next().value; if (o === undefined) break; m.delete(o); } } m.set(k, until); };
/** Test support: forgets which agents were found busy. */
export function resetSleepSweepCooldowns(): void {
  cooldowns.clear();
  ingressCooldowns.clear();
  leaseCooldowns.clear();
  driftCooldowns.clear();
  resetSleepMemoryDropCooldowns();
  resetSleepStorageState();
}

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------

export interface SweepStepCounts {
  candidates: number;
  attempted: number;
  slept: number;
  /** The live check found the agent in use, or the script aborted. */
  kept_awake: number;
  ineligible: number;
  skipped: number;
  failed: number;
}

export interface SleepIdleSweepSummary {
  mode: SleepMode;
  skipped: boolean;
  reason?: string;
  wakes: { due: number; awake: number; waking: number; failed: number; cold: number };
  leases: { stale: number; settled: number; left: number };
  /** Stopped computers whose leftover sleep record was put back to awake. */
  stoppedReset?: number;
  /** Agents checked against their host for record drift, and what came of it. */
  drift: { checked: number; settled: number; consistent: number; left: number; woke: number };
  hibernate: SweepStepCounts;
  nap: SweepStepCounts;
  /** Long sleepers whose saved memory was dropped (disk kept). Only when that is switched on. */
  memoryDrops?: MemoryDropCounts;
  /** Agents packed into the storage box and brought back. Only when there was such work. */
  storage?: SleepStorageCounts;
  /** Telegram wake webhooks set and taken down. Only when that feature is configured. */
  telegram?: TelegramSweepCounts;
  /** Other channels' wake arms, and deferred channel wakes. Only when channel wake is configured. */
  channel?: ChannelSweepCounts;
  /** Host ingress: agents woken by the kill switch, and proxy wakes caught up. Only when host ingress is configured. */
  ingress?: IngressSweepCounts;
  timedOut: boolean;
  elapsedMs: number;
  errors: number;
}

function emptyCounts(): SweepStepCounts {
  return { candidates: 0, attempted: 0, slept: 0, kept_awake: 0, ineligible: 0, skipped: 0, failed: 0 };
}

function emptySummary(mode: SleepMode): SleepIdleSweepSummary {
  return {
    mode,
    skipped: false,
    wakes: { due: 0, awake: 0, waking: 0, failed: 0, cold: 0 },
    leases: { stale: 0, settled: 0, left: 0 },
    stoppedReset: 0,
    drift: { checked: 0, settled: 0, consistent: 0, left: 0, woke: 0 },
    hibernate: emptyCounts(),
    nap: emptyCounts(),
    timedOut: false,
    elapsedMs: 0,
    errors: 0,
  };
}

export interface SleepIdleSweepOptions {
  env?: Record<string, string | undefined>;
  now?: () => number;
  budgetMs?: number;
  /** How often the storage step looks again while an agent is coming back. For tests. */
  storageRecheckMs?: number;
}

type Db = NonNullable<typeof supabaseAdmin>;

interface HostInfo {
  status: string | null;
  sleep_mode: string | null;
}

interface Candidate {
  id: string;
  host: string;
}

interface Context {
  db: Db;
  env: Record<string, string | undefined>;
  now: () => number;
  startedAt: number;
  deadline: number;
  storageRecheckMs: number;
  summary: SleepIdleSweepSummary;
  /**
   * Work that outlived its step: wakes past their wait, sleeps cut off at the
   * budget. The run waits for it before returning, up to the hard limit, because
   * a serverless function is frozen once it answers, and work left running then
   * only moves on when the next request happens to reach the same instance.
   */
  pending: Promise<unknown>[];
}

function fail(ctx: Context, message: string, error: unknown, failureType: string) {
  ctx.summary.errors += 1;
  log.error(message, error instanceof Error ? error : new Error(JSON.stringify(error)), {
    source: LOG_SOURCE,
    failureType,
  });
}

const remaining = (ctx: Context) => ctx.deadline - ctx.now();

/** Races work against the deadline. The work keeps running when it loses; its lease is settled by step 2 later. */
async function untilDeadline<T>(
  ctx: Context,
  work: Promise<T>,
  limitAt: number = ctx.deadline,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  const ms = Math.max(0, limitAt - ctx.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  // The work may lose the race and fail later; that must not become an unhandled rejection.
  const guarded = work.then(
    (value) => ({ timedOut: false as const, value }),
    (error) => {
      throw error;
    },
  );
  guarded.catch(() => undefined);
  try {
    return await Promise.race([guarded, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Runs `items` through `worker` with at most `limit` in flight. */
async function pool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

const hostActs = (host: HostInfo | undefined): boolean =>
  !!host && host.status !== "maintenance" && (host.sleep_mode === "canary" || host.sleep_mode === "on");

// --- Step 1: scheduled wakes -------------------------------------------------

async function runScheduledWakes(ctx: Context): Promise<void> {
  const { db, summary } = ctx;
  const nowMs = ctx.now();
  const dueBefore = new Date(nowMs + SCHEDULED_WAKE_LEAD_SECONDS * 1000).toISOString();
  // A failed wake is retried on a back-off, so the rows still inside it are left out here,
  // not after the limit, where enough of them would hide every newer wake.
  const retryAfter = new Date(nowMs - WAKE_RETRY_BACKOFF_MS).toISOString();
  const { data, error } = await db
    .from("hivra_agents")
    .select("id, sleep_state, sleep_tier_changed_at, next_wake_at")
    .eq("status", "running")
    .in("sleep_state", ["napping", "hibernated", "wake_failed"])
    .not("next_wake_at", "is", null)
    .lte("next_wake_at", dueBefore)
    .or(`sleep_state.neq.wake_failed,sleep_tier_changed_at.lte.${retryAfter}`)
    .order("next_wake_at", { ascending: true })
    .limit(WAKE_MAX_PER_RUN * 3);
  if (error) {
    fail(ctx, "failed to load scheduled wakes", error, "sleep_sweep_wake_query_failed");
    return;
  }
  const rows = ((data ?? []) as Array<{ id: string; sleep_state: string; sleep_tier_changed_at: string | null }>).filter(
    (row) => {
      if (row.sleep_state !== "wake_failed") return true;
      // A failed wake is retried on a back-off, not every minute.
      const changed = row.sleep_tier_changed_at ? Date.parse(row.sleep_tier_changed_at) : Number.NaN;
      return Number.isFinite(changed) && nowMs - changed >= WAKE_RETRY_BACKOFF_MS;
    },
  );
  const due = rows.slice(0, WAKE_MAX_PER_RUN);
  summary.wakes.due = due.length;
  if (due.length === 0) return;

  const stepDeadline = Math.min(ctx.deadline, ctx.startedAt + WAKE_STEP_BUDGET_MS);
  const background: Promise<unknown>[] = [];
  await pool(due, WAKE_CONCURRENCY, async (row) => {
    const waitMs = Math.max(0, Math.min(30_000, stepDeadline - ctx.now() - 2_000));
    if (waitMs < 1_000) return;
    let result: EnsureAwakeResult;
    try {
      result = await ensureHivraAgentAwake(row.id, {
        trigger: "schedule",
        waitMs,
        onBackground: (work) => background.push(work),
      });
    } catch (error) {
      summary.wakes.failed += 1;
      fail(ctx, "scheduled wake threw", error, "sleep_sweep_wake_threw");
      return;
    }
    if (result.state === "awake") summary.wakes.awake += 1;
    else if (result.state === "waking") summary.wakes.waking += 1;
    else if (result.state === "cold") {
      summary.wakes.cold += 1;
      log.warn("scheduled wake found a computer that is off; the normal start path owns it", {
        source: LOG_SOURCE,
        failureType: "sleep_sweep_wake_cold",
        instanceId: row.id,
      });
    } else summary.wakes.failed += 1;
  });
  // Wakes still running after their wait get the rest of this step to finish,
  // and the run waits for any that are still going before it answers.
  if (background.length > 0) {
    await untilDeadline(ctx, Promise.allSettled(background), stepDeadline);
    ctx.pending.push(...background);
  }
}

// --- Step 2: stale lease recovery ---------------------------------------------

async function settleStaleLease(ctx: Context, row: AgentRow): Promise<void> {
  const { summary } = ctx;
  const outcome = await reconcileAgentSleep(row, { now: ctx.now });
  if (outcome.outcome === "settled") summary.leases.settled += 1;
  else summary.leases.left += 1;
}

async function recoverStaleLeases(ctx: Context): Promise<void> {
  const { db, summary } = ctx;
  const cutoff = new Date(ctx.now() - STALE_LEASE_MS).toISOString();
  const { data, error } = await db
    .from("hivra_agents")
    .select("*")
    .in("operation_kind", ["sleep", "wake"])
    .not("operation_id", "is", null)
    .lt("operation_started_at", cutoff)
    .order("operation_started_at", { ascending: true })
    .limit(LEASE_SCAN_LIMIT);
  if (error) {
    fail(ctx, "failed to load stale sleep leases", error, "sleep_sweep_lease_query_failed");
    return;
  }
  const nowMs = ctx.now();
  const rows = ((data ?? []) as AgentRow[])
    .filter((row) => (leaseCooldowns.get(String(row.operation_id)) ?? 0) <= nowMs)
    .slice(0, LEASE_MAX_PER_RUN);
  summary.leases.stale = rows.length;
  await pool(rows, LEASE_CONCURRENCY, async (row) => {
    if (remaining(ctx) < 5_000) {
      summary.leases.left += 1;
      return;
    }
    const leftBefore = summary.leases.left;
    try {
      const done = await untilDeadline(ctx, settleStaleLease(ctx, row));
      if (done.timedOut) summary.leases.left += 1;
    } catch (error) {
      summary.leases.left += 1;
      fail(ctx, "stale sleep lease recovery failed", error, "sleep_sweep_lease_failed");
    }
    // One that was left (unit still running, host unreadable) steps aside so the next ones get their turn.
    if (summary.leases.left > leftBefore) setBoundedCooldown(leaseCooldowns, String(row.operation_id), ctx.now() + LEASE_LEFT_COOLDOWN_MS, ctx.now());
  });
}

// --- Step 2b: record drift ----------------------------------------------------

/** One drift query: agents with no operation in flight, selected whole so the reconcile can read the row. */
function driftQuery(ctx: Context) {
  return ctx.db
    .from("hivra_agents")
    .select("*")
    .eq("status", "running")
    .eq("desired_state", "running")
    .is("operation_id", null)
    .eq("deployment_mode", "hivra-managed")
    .eq("computer_substrate", "proxmox-kvm");
}

async function loadDriftCandidates(ctx: Context): Promise<AgentRow[]> {
  const nowMs = ctx.now();
  const iso = (msAgo: number) => new Date(nowMs - msAgo).toISOString();
  const stuck = await driftQuery(ctx)
    .in("sleep_state", ["draining", "hibernating", "waking", "wake_failed"])
    .lte("sleep_tier_changed_at", iso(DRIFT_STUCK_AFTER_MS))
    .order("sleep_tier_changed_at", { ascending: true })
    .limit(DRIFT_SCAN_LIMIT);
  if (stuck.error) fail(ctx, "failed to load stuck sleep records", stuck.error, "sleep_sweep_drift_stuck_query_failed");
  const awake = await driftQuery(ctx)
    .eq("sleep_state", "awake")
    .gte("sleep_tier_changed_at", iso(DRIFT_AWAKE_RECENT_MS))
    .lte("sleep_tier_changed_at", iso(DRIFT_AWAKE_SETTLE_MS))
    .order("sleep_tier_changed_at", { ascending: false })
    .limit(DRIFT_SCAN_LIMIT);
  if (awake.error) fail(ctx, "failed to load recent awake records", awake.error, "sleep_sweep_drift_awake_query_failed");
  const asleep = await driftQuery(ctx)
    .in("sleep_state", ["napping", "hibernated"])
    .lte("sleep_tier_changed_at", iso(DRIFT_ASLEEP_AFTER_MS))
    .order("sleep_tier_changed_at", { ascending: true })
    .limit(DRIFT_SCAN_LIMIT);
  if (asleep.error) fail(ctx, "failed to load asleep records", asleep.error, "sleep_sweep_drift_asleep_query_failed");

  // Stuck records first, then awake ones that changed lately, then a rotating look at the sleepers.
  const ordered = [
    ...((stuck.data ?? []) as AgentRow[]),
    ...((awake.data ?? []) as AgentRow[]),
    ...shuffle((asleep.data ?? []) as AgentRow[]),
  ];
  const seen = new Set<string>();
  const out: AgentRow[] = [];
  for (const row of ordered) {
    const id = String(row.id);
    if (seen.has(id)) continue;
    seen.add(id);
    // A row that holds a lease is the lease step's, and one with another operation is not ours.
    if (row.operation_id != null || sleepLeaseKind(row)) continue;
    if ((driftCooldowns.get(id) ?? 0) > nowMs) continue;
    out.push(row);
    if (out.length >= DRIFT_MAX_PER_RUN) break;
  }
  return out;
}

async function reconcileDrift(ctx: Context): Promise<void> {
  const { summary } = ctx;
  const rows = await loadDriftCandidates(ctx);
  if (rows.length === 0) return;
  const background: Promise<unknown>[] = [];
  await pool(rows, DRIFT_CONCURRENCY, async (row) => {
    if (remaining(ctx) < 8_000) return;
    const id = String(row.id);
    setBoundedCooldown(driftCooldowns, id, ctx.now() + DRIFT_COOLDOWN_MS, ctx.now());
    summary.drift.checked += 1;
    try {
      const done = await untilDeadline(
        ctx,
        reconcileAgentSleep(row, { now: ctx.now, onBackground: (work) => background.push(work) }),
      );
      if (done.timedOut) {
        summary.drift.left += 1;
        return;
      }
      const outcome = done.value;
      if (outcome.outcome === "settled") {
        summary.drift.settled += 1;
        if (outcome.woke) summary.drift.woke += 1;
        log.warn("sleep record was out of line with its host and was corrected", {
          source: LOG_SOURCE,
          failureType: "sleep_sweep_drift_corrected",
          instanceId: id,
          from: String(row.sleep_state ?? "awake"),
          to: outcome.to,
          hostState: outcome.hostState,
          why: outcome.why,
        });
      } else if (outcome.outcome === "consistent") summary.drift.consistent += 1;
      else summary.drift.left += 1;
    } catch (error) {
      summary.drift.left += 1;
      fail(ctx, "sleep drift reconcile threw", error, "sleep_sweep_drift_threw");
    }
  });
  if (background.length > 0) {
    await untilDeadline(ctx, Promise.allSettled(background));
    ctx.pending.push(...background);
  }
}

// --- Step 2d: Telegram wake webhooks ------------------------------------------

/** Sets wake webhooks on bots of agents asleep long enough, and takes down any that should not be there. */
async function runTelegramWakes(ctx: Context): Promise<void> {
  const stepDeadline = Math.min(ctx.deadline, ctx.now() + TELEGRAM_STEP_BUDGET_MS);
  ctx.summary.telegram = await runTelegramWakeSweep({
    env: ctx.env,
    now: ctx.now,
    timeLeft: () => stepDeadline - ctx.now(),
    // The whole wake runs alongside the rest of the run, which waits for it before answering.
    wake: (agentId) => {
      ctx.pending.push(ensureHivraAgentAwake(agentId, { trigger: "telegram", waitMs: 120_000 }).catch(() => undefined));
    },
  });
}

// --- Step 2f: host ingress ----------------------------------------------------

export interface IngressSweepCounts {
  /** Host-served agents asleep while ingress may not act on them, woken. */
  killSwitchWakes: number;
  /** Hosts asked for their proxy's recent wakes, and napping records set awake from them. */
  hostsRead: number;
  reconciled: number;
  errors: number;
}

const INGRESS_KILL_WAKES_PER_RUN = 10;
const INGRESS_HOSTS_PER_RUN = 10;
const INGRESS_STEP_BUDGET_MS = 10_000;
const INGRESS_SCRIPT_TIMEOUT_MS = 20_000;

/**
 * Two jobs for agents whose public connector runs on the host:
 *   - The kill switch: a host-served agent that is asleep while ingress may not
 *     act on it (HIVRA_HOST_INGRESS or the host's ingress_mode off, or a row
 *     that is not cut over) is woken, because nothing would wake it.
 *   - Proxy wakes: a napping record whose proxy shows a wake after the nap was
 *     recorded, and no marker left, is set awake with trigger ingress, one SSH
 *     call per host. That beats the 15-minute drift check.
 * Only ever moves agents toward awake.
 */
async function runHostIngress(ctx: Context): Promise<void> {
  const counts: IngressSweepCounts = { killSwitchWakes: 0, hostsRead: 0, reconciled: 0, errors: 0 };
  ctx.summary.ingress = counts;
  const stepDeadline = Math.min(ctx.deadline, ctx.now() + INGRESS_STEP_BUDGET_MS);
  const { data: ingressData, error: ingressError } = await ctx.db
    .from("hivra_agent_ingress")
    .select("agent_id, vmid, host_id, mode, phase, metrics_port, generation, last_error, lease_id, lease_expires_at, updated_at")
    // Host-served rows, and guest rows an enable or rollback left half done (kept awake too).
    .or(`mode.neq.guest,phase.in.(${INTERRUPTED_INGRESS_PHASES.join(",")}),last_error.in.(${INTERRUPTED_INGRESS_ERRORS.join(",")})`)
    .limit(500);
  if (ingressError) {
    counts.errors += 1;
    fail(ctx, "failed to load host ingress rows", ingressError, "sleep_sweep_ingress_query_failed");
    return;
  }
  const ingressRows = (ingressData ?? []) as AgentIngressRow[];
  if (ingressRows.length === 0) return;
  const byAgent = new Map(ingressRows.map((row) => [String(row.agent_id), row]));
  const { data: agentData, error: agentError } = await ctx.db
    .from("hivra_agents")
    .select("*")
    .in("id", [...byAgent.keys()])
    .eq("status", "running")
    .eq("desired_state", "running")
    .is("operation_id", null)
    .in("sleep_state", ["napping", "hibernated", "wake_failed"]);
  if (agentError) {
    counts.errors += 1;
    fail(ctx, "failed to load host ingress agents", agentError, "sleep_sweep_ingress_agents_failed");
    return;
  }
  const agents = (agentData ?? []) as AgentRow[];
  if (agents.length === 0) return;
  const { data: hostData, error: hostError } = await ctx.db.from("proxmox_hosts").select("id, ingress_mode");
  if (hostError) {
    counts.errors += 1;
    fail(ctx, "failed to load hosts for host ingress", hostError, "sleep_sweep_ingress_hosts_failed");
    return;
  }
  const hosts = new Map(((hostData ?? []) as Array<IngressHostRow & { id: string }>).map((h) => [String(h.id), h]));

  const killWakes: string[] = [];
  const napping = new Map<string, AgentRow[]>();
  for (const agent of agents) {
    const id = String(agent.id);
    const ingressRow = byAgent.get(id);
    if (!ingressRow) continue;
    const hostId = resolveHivraProxmoxHost(typeof agent.proxmox_host === "string" ? agent.proxmox_host : null);
    const state = agentIngressStateFrom(ingressRow, hosts.get(hostId) ?? null, {
      vmid: Number(agent.vmid),
      hostId,
      env: ctx.env,
      nowMs: ctx.now(),
    });
    if (state.needsAwake) killWakes.push(id);
    else if (state.acts && agent.sleep_state === "napping") {
      const list = napping.get(hostId) ?? [];
      list.push(agent);
      napping.set(hostId, list);
    }
  }

  const dueKillWakes = killWakes.filter((id) => (ingressCooldowns.get(id) ?? 0) <= ctx.now());
  for (const id of dueKillWakes.slice(0, INGRESS_KILL_WAKES_PER_RUN)) {
    setBoundedCooldown(ingressCooldowns, id, ctx.now() + INGRESS_KILL_WAKE_COOLDOWN_MS, ctx.now());
    counts.killSwitchWakes += 1;
    log.warn("a host-served agent was asleep while host ingress may not act on it; waking it", {
      source: LOG_SOURCE,
      failureType: "sleep_sweep_ingress_kill_switch_wake",
      instanceId: id,
    });
    ctx.pending.push(ensureHivraAgentAwake(id, { trigger: "ingress", waitMs: 120_000 }).catch(() => undefined));
  }

  const hostEntries = [...napping.entries()].slice(0, INGRESS_HOSTS_PER_RUN);
  await pool(hostEntries, 3, async ([, rows]) => {
    if (stepDeadline - ctx.now() < 3_000) return;
    try {
      const done = await untilDeadline(ctx, reconcileProxyWakes(ctx, rows, counts), stepDeadline);
      if (done.timedOut) counts.errors += 1;
    } catch (error) {
      counts.errors += 1;
      fail(ctx, "host ingress proxy read failed", error, "sleep_sweep_ingress_host_failed");
    }
  });
}

/** One host: read the proxy's wakes and markers in one call, and set awake every napping record the proxy woke. */
async function reconcileProxyWakes(ctx: Context, rows: AgentRow[], counts: IngressSweepCounts): Promise<void> {
  const resolved = await resolveSleepTarget(rows[0], LOG_SOURCE);
  if (!resolved.ok) return;
  const vmids = rows.map((row) => Number(row.vmid)).filter((vmid) => Number.isSafeInteger(vmid) && vmid >= 100);
  if (vmids.length === 0) return;
  const run = await runProxmoxHostScript(buildIngressSweepHostScript(vmids), resolved.target.env, {
    timeoutMs: INGRESS_SCRIPT_TIMEOUT_MS,
  });
  counts.hostsRead += 1;
  const stats = parseIngressStatsLine(run?.stdout ?? "");
  const markers = parseIngressMarkers(run?.stdout ?? "");
  if (!stats) return;
  for (const row of rows) {
    const agentId = String(row.id);
    const vmid = Number(row.vmid);
    // Still marked: the proxy has not resumed it. No answer about the marker: leave it to the drift check.
    if (markers.get(vmid) !== false) continue;
    const napAt = Date.parse(String(row.sleep_tier_changed_at));
    const wake = proxyWakeAfter(stats.vms.get(vmid), napAt);
    if (!wake) continue;
    const generation = parseSleepGeneration(row.sleep_generation);
    if (generation === null) continue;
    if (!(await reconcileAgentSleepState({ agentId, expectedGeneration: generation, to: "awake" }))) continue;
    counts.reconciled += 1;
    await logAgentSleepEvent({
      agentId,
      kind: "wake",
      trigger: "ingress",
      fromState: "napping",
      toState: "awake",
      generation: generation + 1,
      reason: "proxy_wake",
      detail: { proxy_from: wake.from, woke: wake.woke, proxy_ms: wake.ms, lag_ms: Math.max(0, ctx.now() - wake.atMs) },
    });
    // It runs again: take any channel wake arm down, as every other wake does.
    try {
      const disarms = await disarmChannelsForWake(agentId);
      await settleChannelsAfterWake(agentId, disarms);
    } catch {
      // The channel sweep cleans up an arm left on an awake agent.
    }
  }
}

// --- Step 2e: channel wakes ---------------------------------------------------

/** Arms, cleans up and runs deferred wakes for every channel but Telegram. */
async function runChannelWakes(ctx: Context): Promise<void> {
  const stepDeadline = Math.min(ctx.deadline, ctx.now() + CHANNEL_STEP_BUDGET_MS);
  const counts = await runChannelWakeSweep({
    env: ctx.env,
    now: ctx.now,
    timeLeft: () => stepDeadline - ctx.now(),
    wake: (agentId) => {
      ctx.pending.push(ensureHivraAgentAwake(agentId, { trigger: "channel", waitMs: 120_000 }).catch(() => undefined));
    },
  });
  if (counts) ctx.summary.channel = counts;
}

/** A stopped computer has nothing napping; how many leftover records are reset per run. */
const STOPPED_RESET_MAX_PER_RUN = 10;

/**
 * A stopped computer whose sleep record is not awake (its stop could not reset it) can
 * never be started: Start refuses a computer it believes is asleep. The drift queries only
 * look at running agents, so this puts those records back to awake. Compare-and-set on the
 * generation, no host call, and it never touches status.
 */
async function resetStoppedSleepRecords(ctx: Context): Promise<void> {
  const { data, error } = await ctx.db
    .from("hivra_agents")
    .select("id")
    .eq("status", "stopped")
    .is("operation_id", null)
    .in("sleep_state", ["draining", "napping", "hibernating", "hibernated", "waking", "wake_failed"])
    .limit(STOPPED_RESET_MAX_PER_RUN);
  if (error) {
    fail(ctx, "failed to load stopped computers with a sleep record", error, "sleep_sweep_stopped_query_failed");
    return;
  }
  for (const row of (data ?? []) as Array<{ id?: unknown }>) {
    if (remaining(ctx) < 2_000) return;
    if (typeof row.id !== "string") continue;
    if (await markAgentAwake(row.id)) {
      ctx.summary.stoppedReset = (ctx.summary.stoppedReset ?? 0) + 1;
      log.warn("a stopped computer still had a sleep record and it was put back to awake", {
        source: LOG_SOURCE,
        failureType: "sleep_sweep_stopped_record_reset",
        instanceId: row.id,
      });
    }
  }
}

// --- Long sleepers: drop the saved memory, keep the disk ----------------------

async function runMemoryDrops(ctx: Context): Promise<void> {
  const hosts = await loadHosts(ctx);
  if (!hosts) return;
  const result = await runSleepMemoryDrops({
    db: ctx.db,
    env: ctx.env,
    now: ctx.now,
    // A host call may run past the budget for starting work, up to the run's hard limit.
    startBy: ctx.deadline,
    deadline: ctx.startedAt + HIBERNATE_HARD_LIMIT_MS,
    hostActs: (host) => hostActs(hosts.get(host)),
  });
  if (!result) return;
  ctx.summary.memoryDrops = result.counts;
  ctx.summary.errors += result.errors;
}

// --- Storage: pack long sleepers, bring back the ones asked for ---------------

async function runStorage(ctx: Context): Promise<void> {
  // The hosts are read only if something may be packed.
  let hosts: Map<string, HostInfo> | null | undefined;
  const once = () => runSleepStorage({
    db: ctx.db,
    env: ctx.env,
    scanCanaryQa: true,
    now: ctx.now,
    startBy: ctx.deadline,
    deadline: ctx.startedAt + HIBERNATE_HARD_LIMIT_MS,
    hostActs: async (host) => {
      if (hosts === undefined) hosts = await loadHosts(ctx);
      return !!hosts && hostActs(hosts.get(host));
    },
    resolveTarget: resolveSleepTarget,
    // Its disks are back: the normal wake boots it. The run waits for it like any other wake it starts.
    wake: async (agentId) => {
      ctx.pending.push(ensureHivraAgentAwake(agentId, { trigger: "schedule", waitMs: 120_000 }).catch(() => undefined));
    },
  });
  const first = await once();
  const c = first.counts;
  const report = () => {
    if (c.tracked + c.stored + c.storeStarted + c.storeEnded + c.unstoreStarted + c.unstored + c.unstoreFailed + c.refused > 0) {
      ctx.summary.storage = c;
    }
  };
  report();
  ctx.summary.errors += first.errors;
  if (first.returning === 0) return;
  // Someone is waiting for an agent that is on its way back. Rather than leave the next move to the
  // next run a minute away, look again every few seconds while this run may still start work. It runs
  // beside the later steps, so a return never costs the other agents their nap.
  ctx.pending.push((async () => {
    let returning = first.returning;
    for (let i = 0; i < STORAGE_RECHECK_MAX && returning > 0; i += 1) {
      if (ctx.deadline - ctx.now() <= ctx.storageRecheckMs + STORAGE_RECHECK_MARGIN_MS) break;
      await new Promise((resolve) => setTimeout(resolve, ctx.storageRecheckMs));
      const again = await once();
      for (const key of Object.keys(c) as Array<keyof SleepStorageCounts>) {
        if (key !== "tracked") c[key] += again.counts[key];
      }
      ctx.summary.errors += again.errors;
      returning = again.returning;
      report();
    }
  })().catch(() => undefined));
}

// --- Steps 3 and 4: hibernate and nap -----------------------------------------

async function loadHosts(ctx: Context): Promise<Map<string, HostInfo> | null> {
  const { data, error } = await ctx.db.from("proxmox_hosts").select("id, status, sleep_mode");
  if (error) {
    fail(ctx, "failed to load hosts for the sleep sweep", error, "sleep_sweep_hosts_query_failed");
    return null;
  }
  const hosts = new Map<string, HostInfo>();
  for (const row of (data ?? []) as Array<{ id: string; status: string | null; sleep_mode: string | null }>) {
    hosts.set(String(row.id), { status: row.status, sleep_mode: row.sleep_mode });
  }
  return hosts;
}

/**
 * Candidate windows are deliberately widened to include the fixed holder-seat
 * boundary beside the tunable seat timings. The runner re-checks each row's own
 * exact timings before any state change, so widening only costs cheap refusals;
 * narrowing would strand holder seats.
 */
function candidateTimings(env: Record<string, string | undefined>) {
  const timings = resolveSleepTimings(env);
  return {
    ...timings,
    napAfterSeconds: Math.min(timings.napAfterSeconds, HOLDER_SEAT_NAP_AFTER_SECONDS),
    hibernateAfterSeconds: Math.min(timings.hibernateAfterSeconds, HOLDER_SEAT_HIBERNATE_AFTER_NAP_SECONDS),
  };
}

function toCandidates(rows: Array<{ id: string; proxmox_host: string | null }>, hosts: Map<string, HostInfo>) {
  const out: Candidate[] = [];
  for (const row of rows) {
    const host = resolveHivraProxmoxHost(typeof row.proxmox_host === "string" ? row.proxmox_host : null);
    if (hostActs(hosts.get(host))) out.push({ id: String(row.id), host });
  }
  return out;
}

async function loadHibernateCandidates(ctx: Context, hosts: Map<string, HostInfo>): Promise<Candidate[]> {
  const timings = candidateTimings(ctx.env);
  const cutoff = new Date(ctx.now() - timings.hibernateAfterSeconds * 1000).toISOString();
  const horizonEnd = new Date(ctx.now() + timings.horizonSeconds * 1000).toISOString();
  const query = ctx.db
    .from("hivra_agents")
    .select("id, proxmox_host")
    .eq("status", "running")
    .eq("desired_state", "running")
    .eq("sleep_state", "napping")
    .is("operation_id", null)
    .eq("deployment_mode", "hivra-managed")
    .eq("computer_substrate", "proxmox-kvm")
    .is("deployment_target_id", null)
    .eq("always_on", false)
    .in("sleep_policy", ["t3", "full"])
    .lte("sleep_tier_changed_at", cutoff)
    // A nap with a job inside the horizon would be woken again at once: sleepHivraAgent
    // refuses it (job_soon) before any host call, so it must not take a candidate slot.
    .or(`next_wake_at.is.null,next_wake_at.gt.${horizonEnd}`);
  const { data, error } = await query
    .order("sleep_tier_changed_at", { ascending: true })
    .limit(CANDIDATE_SCAN_LIMIT);
  if (error) {
    fail(ctx, "failed to load hibernate candidates", error, "sleep_sweep_hibernate_query_failed");
    return [];
  }
  return toCandidates((data ?? []) as Array<{ id: string; proxmox_host: string | null }>, hosts);
}

function shuffle<T>(items: T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Agent ids with an event or a reported use inside the window. A chunk that cannot be read counts as busy. */
async function recentlyActive(ctx: Context, ids: string[], sinceIso: string): Promise<Set<string>> {
  const active = new Set<string>();
  for (let i = 0; i < ids.length; i += PREFILTER_CHUNK) {
    const chunk = ids.slice(i, i + PREFILTER_CHUNK);
    const { data: events, error: eventsError } = await ctx.db
      .from("hivra_agent_events")
      .select("agent_id")
      .in("agent_id", chunk)
      .gte("created_at", sinceIso)
      .limit(PREFILTER_ROWS);
    if (eventsError) {
      fail(ctx, "failed to read agent events for the nap prefilter", eventsError, "sleep_sweep_events_query_failed");
      for (const id of chunk) active.add(id);
      continue;
    }
    const eventRows = (events ?? []) as Array<{ agent_id: string | null }>;
    if (eventRows.length >= PREFILTER_ROWS) { for (const id of chunk) active.add(id); continue; }
    for (const row of eventRows) { if (row.agent_id) active.add(row.agent_id); }
    const { data: activity, error: activityError } = await ctx.db
      .from("hivra_agent_activity")
      .select("agent_id, last_used_at")
      .in("agent_id", chunk);
    if (activityError) {
      fail(ctx, "failed to read agent use for the nap prefilter", activityError, "sleep_sweep_activity_query_failed");
      for (const id of chunk) active.add(id);
      continue;
    }
    for (const row of (activity ?? []) as Array<{ agent_id: string; last_used_at: string | null }>) {
      const used = row.last_used_at ? Date.parse(row.last_used_at) : Number.NaN;
      if (Number.isFinite(used) && used >= Date.parse(sinceIso)) active.add(row.agent_id);
    }
  }
  return active;
}

async function loadAwakeCandidates(ctx: Context, hosts: Map<string, HostInfo>, tier: "nap" | "hibernate"): Promise<Candidate[]> {
  const timings = candidateTimings(ctx.env);
  const nowMs = ctx.now();
  const idleSeconds = tier === "hibernate" ? CANARY_DISK_IDLE_SECONDS : timings.napAfterSeconds;
  const windowStart = new Date(nowMs - idleSeconds * 1000).toISOString();
  const query = ctx.db
    .from("hivra_agents")
    .select("id, proxmox_host")
    .eq("status", "running")
    .eq("desired_state", "running")
    .eq("sleep_state", "awake")
    .is("operation_id", null)
    .eq("deployment_mode", "hivra-managed")
    .eq("computer_substrate", "proxmox-kvm")
    .is("deployment_target_id", null)
    .eq("always_on", false)
    .not("cf_hostname", "is", null)
    .not("vmid", "is", null)
    .not("bootstrapped_at", "is", null)
    .not("type", "in", "(aeon,linux-desktop)")
    // No wake, abort or other change inside the nap window.
    .or(`sleep_tier_changed_at.is.null,sleep_tier_changed_at.lte.${windowStart}`);
  const policies = tier === "hibernate"
    ? query.eq("sleep_policy", "t3").eq("seat_funding", "paid").lte("bootstrapped_at", windowStart)
    : query.in("sleep_policy", ["t1", "full"]);
  const { data, error } = await policies
    .order("sleep_tier_changed_at", { ascending: true, nullsFirst: true })
    .limit(CANDIDATE_SCAN_LIMIT);
  if (error) {
    fail(ctx, `failed to load awake ${tier} candidates`, error, tier === "nap"
      ? "sleep_sweep_nap_query_failed" : "sleep_sweep_direct_hibernate_query_failed");
    return [];
  }
  const candidates = toCandidates((data ?? []) as Array<{ id: string; proxmox_host: string | null }>, hosts);
  if (candidates.length === 0) return [];
  const active = await recentlyActive(ctx, candidates.map((c) => c.id), windowStart);
  // Shuffled so the same busy agents do not take every run's slots.
  return shuffle(candidates.filter((c) => !active.has(c.id)));
}

function touchedHost(outcome: SleepOutcome, tier: "nap" | "hibernate"): boolean {
  if (outcome.outcome === "ineligible") return false;
  // A napping agent with a job inside the horizon is refused before any host call. (A
  // nap's job_soon comes from the live probe, which did reach the host.)
  if (tier === "hibernate" && outcome.outcome === "not_idle" && outcome.reason === "job_soon") return false;
  if (outcome.outcome === "skipped" && CHEAP_SKIPS.has(outcome.reason ?? "")) return false;
  return true;
}

function tally(counts: SweepStepCounts, outcome: SleepOutcome) {
  switch (outcome.outcome) {
    case "slept":
      counts.slept += 1;
      break;
    case "aborted":
    case "not_idle":
      counts.kept_awake += 1;
      break;
    case "ineligible":
      counts.ineligible += 1;
      break;
    case "skipped":
      counts.skipped += 1;
      break;
    default:
      counts.failed += 1;
  }
}

async function runHostWork(
  ctx: Context,
  hibernates: Candidate[],
  naps: Candidate[],
): Promise<void> {
  const { summary } = ctx;
  let work = 0;
  let calls = 0;
  const queue: Array<{ candidate: Candidate; tier: "nap" | "hibernate" }> = [
    ...hibernates.map((candidate) => ({ candidate, tier: "hibernate" as const })),
    ...naps.map((candidate) => ({ candidate, tier: "nap" as const })),
  ];
  for (const { candidate, tier } of queue) {
    if (ctx.summary.timedOut) return;
    if (work >= HOST_WORK_CAP || calls >= HOST_CALL_CAP) return;
    const counts = tier === "nap" ? summary.nap : summary.hibernate;
    const cooldownKey = tier === "nap" ? candidate.id : `hibernate:${candidate.id}`;
    {
      const until = cooldowns.get(cooldownKey);
      if (until !== undefined && until > ctx.now()) continue;
    }
    if (remaining(ctx) < (tier === "nap" ? MIN_NAP_START_MS : MIN_HIBERNATE_START_MS)) {
      // Not enough time to finish another sleep safely; the next run takes it.
      return;
    }
    calls += 1;
    counts.attempted += 1;
    try {
      const sleeping = sleepHivraAgent(candidate.id, { tier, trigger: "sweep", env: ctx.env, now: ctx.now });
      const done = await untilDeadline(
        ctx,
        sleeping,
        tier === "hibernate" ? ctx.startedAt + HIBERNATE_HARD_LIMIT_MS : ctx.deadline,
      );
      if (done.timedOut) {
        ctx.pending.push(sleeping);
        ctx.summary.timedOut = true;
        counts.failed += 1;
        log.warn("agent sleep did not finish inside the sweep budget; its lease is settled later", {
          source: LOG_SOURCE,
          failureType: "sleep_sweep_budget_exhausted",
          instanceId: candidate.id,
          tier,
        });
        return;
      }
      const outcome = done.value;
      tally(counts, outcome);
      if (touchedHost(outcome, tier)) work += 1;
      // A hibernate that was refused or found the agent in use is not retried every minute
      // either, or the same agents at the head of the oldest-first list would take every slot.
      if (outcome.outcome === "not_idle" || outcome.outcome === "aborted"
        || (tier === "hibernate" && outcome.outcome === "ineligible")) {
        setBoundedCooldown(cooldowns, cooldownKey, ctx.now() + NOT_IDLE_COOLDOWN_MS, ctx.now());
      }
      if (outcome.outcome === "failed") {
        log.warn("sweep sleep failed", {
          source: LOG_SOURCE,
          failureType: "sleep_sweep_sleep_failed",
          instanceId: candidate.id,
          tier,
          reason: outcome.reason,
        });
      }
    } catch (error) {
      counts.failed += 1;
      fail(ctx, "sweep sleep threw", error, "sleep_sweep_sleep_threw");
    }
  }
}

async function runSleepSteps(ctx: Context): Promise<void> {
  const hosts = await loadHosts(ctx);
  if (!hosts) return;
  if (![...hosts.values()].some(hostActs)) return;

  const hibernates = await loadHibernateCandidates(ctx, hosts);
  if (canaryIdleHibernateEnabled(ctx.env) && remaining(ctx) >= MIN_HIBERNATE_START_MS) {
    hibernates.push(...await loadAwakeCandidates(ctx, hosts, "hibernate"));
  }
  const naps = remaining(ctx) > MIN_NAP_START_MS ? await loadAwakeCandidates(ctx, hosts, "nap") : [];
  ctx.summary.hibernate.candidates = hibernates.length;
  ctx.summary.nap.candidates = naps.length;

  const byHost = new Map<string, { hibernates: Candidate[]; naps: Candidate[] }>();
  const slot = (host: string) => {
    let entry = byHost.get(host);
    if (!entry) {
      entry = { hibernates: [], naps: [] };
      byHost.set(host, entry);
    }
    return entry;
  };
  for (const c of hibernates) slot(c.host).hibernates.push(c);
  for (const c of naps) slot(c.host).naps.push(c);

  // Hosts run in parallel; each host's own work is one at a time and capped.
  await Promise.all(
    [...byHost.values()].map((entry) =>
      runHostWork(ctx, entry.hibernates, entry.naps).catch((error) =>
        fail(ctx, "sleep sweep host work failed", error, "sleep_sweep_host_failed"),
      ),
    ),
  );
}

export async function runSleepIdleSweep(options: SleepIdleSweepOptions = {}): Promise<SleepIdleSweepSummary> {
  const env = options.env ?? process.env;
  const mode = parseSleepMode(env.HIVRA_SLEEP_MODE);
  // Off and observe never put an agent to sleep, but they must still bring one back:
  // turning the switch off with an agent asleep, or a lease open, would otherwise
  // strand it. Steps 1 and 2 only ever move an agent toward awake, and with nothing
  // asleep they find no rows.
  const actsOnSleep = mode === "canary" || mode === "on";

  const db = supabaseAdmin;
  if (!db) {
    log.error("supabase admin client unavailable; cannot run the sleep sweep", new Error("supabaseAdmin missing"), {
      source: LOG_SOURCE,
      failureType: "supabase_admin_unavailable",
    });
    return {
      ...emptySummary(mode),
      skipped: true,
      reason: "supabase_unavailable",
      errors: actsOnSleep ? 1 : 0,
    };
  }

  const now = options.now ?? Date.now;
  const startedAt = now();
  const summary = emptySummary(mode);
  const ctx: Context = {
    db,
    env,
    now,
    startedAt,
    deadline: startedAt + (options.budgetMs ?? SWEEP_BUDGET_MS),
    storageRecheckMs: options.storageRecheckMs ?? STORAGE_RECHECK_MS,
    summary,
    pending: [],
  };

  const steps: Array<[string, (c: Context) => Promise<void>]> = [
    ["scheduled wakes", runScheduledWakes],
    ["stale lease recovery", recoverStaleLeases],
    ["record drift", reconcileDrift],
    ["stopped sleep records", resetStoppedSleepRecords],
    ...(telegramWakeCleanupEnabled(env)
      ? ([["telegram wake webhooks", runTelegramWakes]] as Array<[string, (c: Context) => Promise<void>]>)
      : []),
    ...(channelWakeCleanupEnabled(env)
      ? ([["channel wakes", runChannelWakes]] as Array<[string, (c: Context) => Promise<void>]>)
      : []),
    ...(hostIngressConfigured(env)
      ? ([["host ingress", runHostIngress]] as Array<[string, (c: Context) => Promise<void>]>)
      : []),
    // Bringing a stored agent back never waits for the sleep switch: with it off, nothing new is packed.
    ["storage", runStorage],
    ...(actsOnSleep ? ([["hibernate and nap", runSleepSteps]] as Array<[string, (c: Context) => Promise<void>]>) : []),
    ...(actsOnSleep && sleepMemoryDropAfterDays(env.HIVRA_SLEEP_DROP_MEMORY_AFTER_DAYS) !== null
      ? ([["memory drops", runMemoryDrops]] as Array<[string, (c: Context) => Promise<void>]>)
      : []),
  ];
  for (const [name, step] of steps) {
    if (remaining(ctx) <= 0) {
      summary.timedOut = true;
      break;
    }
    try {
      await step(ctx);
    } catch (error) {
      fail(ctx, `sleep sweep step failed: ${name}`, error, "sleep_sweep_step_failed");
    }
  }

  // Finish what is still running before answering (see Context.pending). No new work starts here.
  if (ctx.pending.length > 0) {
    const hardLimit = startedAt + HIBERNATE_HARD_LIMIT_MS;
    // Work that is still running may add more (the storage re-check starts a wake once an agent's
    // disks are back), so wait again until a pass finds nothing new. Answering with a wake still in
    // flight would freeze it holding its lease, with the computer never started.
    let drained: { timedOut: boolean } = { timedOut: hardLimit <= now() };
    for (let waited = 0; !drained.timedOut && waited < ctx.pending.length;) {
      const batch = ctx.pending.slice();
      waited = batch.length;
      drained = await untilDeadline(ctx, Promise.allSettled(batch), hardLimit);
    }
    if (drained.timedOut) {
      log.warn("sleep sweep work still running at the hard limit; its leases are settled later", {
        source: LOG_SOURCE,
        failureType: "sleep_sweep_pending_at_hard_limit",
        pending: ctx.pending.length,
      });
    }
  }

  summary.elapsedMs = now() - startedAt;
  if (!actsOnSleep) {
    summary.skipped = true;
    summary.reason = mode === "off" ? "sleep_mode_off" : "observe_mode_only";
  }
  const acted =
    summary.wakes.due + summary.leases.stale + summary.drift.checked + (summary.stoppedReset ?? 0) + summary.hibernate.attempted + summary.nap.attempted > 0;
  if (acted) {
    log.info("sleep sweep finished", {
      source: LOG_SOURCE,
      mode,
      wakes: summary.wakes,
      leases: summary.leases,
      drift: summary.drift,
      stoppedReset: summary.stoppedReset,
      hibernate: summary.hibernate,
      nap: summary.nap,
      timedOut: summary.timedOut,
      elapsedMs: summary.elapsedMs,
    });
  }
  return summary;
}
