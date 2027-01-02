/**
 * Hourly host capacity history persistence (append-only / hourly peak bucket).
 *
 * Records each host capacity sweep sample into public.proxmox_host_capacity_history
 * via record_proxmox_host_capacity_sample so 7-day/30-day peak RAM, CPU load,
 * thin-pool usage, and reboot-safe /proc/vmstat OOM/swap-out deltas survive
 * proxmox_hosts.capacity_reading overwrites.
 *
 * Strictly fail-open: a transient DB error is logged and counted by the caller
 * without ever blocking proxmox_hosts.capacity_reading or alerting.
 */

import type { CapacityLevel } from "@/lib/hivra/capacity/classify";
import type { HostCapacityProbe } from "@/lib/hivra/capacity/host-probe";

type RpcResult = { data?: unknown; error?: { code?: string; message?: string } | null };
type RpcCapableDb = {
  rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<RpcResult> | RpcResult;
} | null | undefined;

export const CAPACITY_HISTORY_RETENTION_DAYS = 90;
export const WORKSPACE_OPEN_LATENCY_RETENTION_DAYS = 30;
export const CAPACITY_HISTORY_PRUNE_BATCH_LIMIT = 5000;
/** Prune once per day during the 03:00-03:04 UTC cron tick so table size stays bounded. */
const DAILY_PRUNE_UTC_HOUR = 3;
const DAILY_PRUNE_UTC_MAX_MINUTE = 4;

export interface HostCapacityHistorySampleInput {
  hostId: string;
  recordedAt: string;
  level: CapacityLevel;
  canAdmitStandard: boolean;
  memTotalMb: number;
  memAvailableMb: number;
  oversubscriptionRatio: number;
  physicalCores: number | null;
  activeVcpuLoad: number | null;
  pool: HostCapacityProbe["pool"];
  memPsiSomeAvg10: number | null;
  memPsiFullAvg10: number | null;
  vmstatOomKillsRaw: number | null;
  vmstatSwapOutPagesRaw: number | null;
  oomKillsDelta: number;
  swapOutPagesDelta: number;
  vms: HostCapacityProbe["vms"];
  agentsTotal: number;
  committedRamMb: number;
}

export interface HostCapacityHistoryWriteResult {
  recorded: boolean;
  failed: boolean;
  skipped?: boolean;
  errorCode?: string;
}

function finiteNonNegativeInt(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function finiteNonNegativeNumber(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100) / 100;
}

function isMissingSchemaError(error: { code?: string; message?: string } | null | undefined): boolean {
  const code = error?.code ?? "";
  return code === "42P01" || code === "42883" || code === "PGRST202" || code === "PGRST205";
}

export function buildHostCapacityHistoryRpcArgs(
  input: HostCapacityHistorySampleInput,
): Record<string, unknown> {
  return {
    p_host_id: input.hostId.trim().toLowerCase(),
    p_recorded_at: input.recordedAt,
    p_level: input.level,
    p_can_admit_standard: Boolean(input.canAdmitStandard),
    p_mem_total_mb: Math.max(1, Math.round(input.memTotalMb)),
    p_mem_available_mb: Math.max(0, Math.round(input.memAvailableMb)),
    p_oversubscription_ratio: finiteNonNegativeNumber(input.oversubscriptionRatio) ?? 0,
    p_physical_cores:
      typeof input.physicalCores === "number" && Number.isFinite(input.physicalCores) && input.physicalCores > 0
        ? Math.round(input.physicalCores)
        : null,
    p_active_vcpu_load: finiteNonNegativeNumber(input.activeVcpuLoad),
    p_pool_name: input.pool?.name ?? null,
    p_pool_size_mb:
      input.pool && Number.isFinite(input.pool.sizeMb) && input.pool.sizeMb > 0
        ? Math.round(input.pool.sizeMb)
        : null,
    p_pool_data_used_pct: finiteNonNegativeNumber(input.pool?.usedPercent),
    p_pool_metadata_used_pct: finiteNonNegativeNumber(input.pool?.metadataUsedPercent),
    p_mem_psi_some_avg10: finiteNonNegativeNumber(input.memPsiSomeAvg10),
    p_mem_psi_full_avg10: finiteNonNegativeNumber(input.memPsiFullAvg10),
    p_vmstat_oom_kills_raw: finiteNonNegativeInt(input.vmstatOomKillsRaw),
    p_vmstat_swap_out_pages_raw: finiteNonNegativeInt(input.vmstatSwapOutPagesRaw),
    p_oom_kills_delta: finiteNonNegativeInt(input.oomKillsDelta) ?? 0,
    p_swap_out_pages_delta: finiteNonNegativeInt(input.swapOutPagesDelta) ?? 0,
    p_running_vms: finiteNonNegativeInt(input.vms?.running),
    p_paused_vms: finiteNonNegativeInt(input.vms?.paused),
    p_stopped_vms: finiteNonNegativeInt(input.vms?.stopped),
    p_agents_total: finiteNonNegativeInt(input.agentsTotal) ?? 0,
    p_committed_ram_mb: finiteNonNegativeInt(input.committedRamMb) ?? 0,
  };
}

/**
 * Records one hourly-bucketed host capacity sample. Never throws.
 * When `db.rpc` is unavailable (e.g., minimal unit-test stubs), skips cleanly.
 */
export async function recordHostCapacityHistorySample(
  db: RpcCapableDb,
  input: HostCapacityHistorySampleInput,
): Promise<HostCapacityHistoryWriteResult> {
  if (!db || typeof db.rpc !== "function") {
    return { recorded: false, failed: false, skipped: true };
  }
  try {
    const res = await db.rpc(
      "record_proxmox_host_capacity_sample",
      buildHostCapacityHistoryRpcArgs(input),
    );
    if (!res || typeof res !== "object") {
      return { recorded: false, failed: true };
    }
    if (res.error) {
      if (isMissingSchemaError(res.error)) {
        return { recorded: false, failed: false, skipped: true };
      }
      return {
        recorded: false,
        failed: true,
        errorCode: typeof res.error.code === "string" ? res.error.code : "rpc_error",
      };
    }
    return { recorded: res.data === true, failed: false };
  } catch {
    return { recorded: false, failed: true, errorCode: "rpc_exception" };
  }
}

export function shouldRunDailyHistoryPrune(nowMs: number): boolean {
  const date = new Date(nowMs);
  return (
    date.getUTCHours() === DAILY_PRUNE_UTC_HOUR &&
    date.getUTCMinutes() <= DAILY_PRUNE_UTC_MAX_MINUTE
  );
}

async function runDailyRetentionPruneRpc(
  db: RpcCapableDb,
  rpcName:
    | "prune_proxmox_host_capacity_history"
    | "prune_sandbox_startup_events"
    | "prune_workspace_open_latency_events",
  retentionDays: number,
  limit: number = CAPACITY_HISTORY_PRUNE_BATCH_LIMIT,
): Promise<{ pruned: boolean; deleted: number; failed: boolean; errorCode?: string }> {
  if (!db || typeof db.rpc !== "function") {
    return { pruned: false, deleted: 0, failed: false };
  }
  try {
    const res = await db.rpc(rpcName, {
      p_retention_days: retentionDays,
      p_limit: limit,
    });
    if (!res || typeof res !== "object") {
      return { pruned: false, deleted: 0, failed: true, errorCode: "invalid_response" };
    }
    if (res.error) {
      if (isMissingSchemaError(res.error)) {
        return { pruned: false, deleted: 0, failed: false };
      }
      return {
        pruned: false,
        deleted: 0,
        failed: true,
        errorCode: typeof res.error.code === "string" ? res.error.code : "rpc_error",
      };
    }
    const deleted =
      typeof res.data === "number" && Number.isFinite(res.data)
        ? Math.max(0, Math.trunc(res.data))
        : typeof res.data === "string" && /^\d+$/.test(res.data)
          ? Number.parseInt(res.data, 10)
          : 0;
    return { pruned: true, deleted, failed: false };
  } catch {
    return { pruned: false, deleted: 0, failed: true, errorCode: "rpc_exception" };
  }
}

/**
 * Runs bounded 90-day retention pruning for sandbox_startup_events once daily
 * during the 03:00 UTC window, decoupled from HIVRA_HOST_CAPACITY_ALERTS. Never throws.
 */
export async function pruneSandboxStartupEventsIfDue(
  db: RpcCapableDb,
  nowMs: number,
  retentionDays: number = CAPACITY_HISTORY_RETENTION_DAYS,
  limit: number = CAPACITY_HISTORY_PRUNE_BATCH_LIMIT,
): Promise<{ pruned: boolean; deleted: number; failed: boolean; errorCode?: string }> {
  if (!shouldRunDailyHistoryPrune(nowMs) || !db || typeof db.rpc !== "function") {
    return { pruned: false, deleted: 0, failed: false };
  }
  return runDailyRetentionPruneRpc(db, "prune_sandbox_startup_events", retentionDays, limit);
}

/**
 * Runs bounded 30-day retention pruning for workspace_open_latency_events once
 * daily during the 03:00 UTC window, decoupled from HIVRA_HOST_CAPACITY_ALERTS.
 * Never throws.
 */
export async function pruneWorkspaceOpenLatencyEventsIfDue(
  db: RpcCapableDb,
  nowMs: number,
  retentionDays: number = WORKSPACE_OPEN_LATENCY_RETENTION_DAYS,
  limit: number = CAPACITY_HISTORY_PRUNE_BATCH_LIMIT,
): Promise<{ pruned: boolean; deleted: number; failed: boolean; errorCode?: string }> {
  if (!shouldRunDailyHistoryPrune(nowMs) || !db || typeof db.rpc !== "function") {
    return { pruned: false, deleted: 0, failed: false };
  }
  return runDailyRetentionPruneRpc(db, "prune_workspace_open_latency_events", retentionDays, limit);
}

/**
 * Runs bounded retention pruning for proxmox_host_capacity_history (90d),
 * sandbox_startup_events (90d), and workspace_open_latency_events (30d) once
 * daily during the 03:00 UTC window. Never throws.
 */
export async function pruneHostCapacityHistoryIfDue(
  db: RpcCapableDb,
  nowMs: number,
  retentionDays: number = CAPACITY_HISTORY_RETENTION_DAYS,
  limit: number = CAPACITY_HISTORY_PRUNE_BATCH_LIMIT,
): Promise<{
  pruned: boolean;
  deleted: number;
  startupEventsDeleted: number;
  workspaceOpenLatencyEventsDeleted: number;
  failed: boolean;
  errorCode?: string;
}> {
  if (!shouldRunDailyHistoryPrune(nowMs) || !db || typeof db.rpc !== "function") {
    return {
      pruned: false,
      deleted: 0,
      startupEventsDeleted: 0,
      workspaceOpenLatencyEventsDeleted: 0,
      failed: false,
    };
  }
  const [capRes, startupRes, openLatencyRes] = await Promise.all([
    runDailyRetentionPruneRpc(db, "prune_proxmox_host_capacity_history", retentionDays, limit),
    runDailyRetentionPruneRpc(db, "prune_sandbox_startup_events", retentionDays, limit),
    runDailyRetentionPruneRpc(
      db,
      "prune_workspace_open_latency_events",
      WORKSPACE_OPEN_LATENCY_RETENTION_DAYS,
      limit,
    ),
  ]);
  return {
    pruned: capRes.pruned || startupRes.pruned || openLatencyRes.pruned,
    deleted: capRes.deleted,
    startupEventsDeleted: startupRes.deleted,
    workspaceOpenLatencyEventsDeleted: openLatencyRes.deleted,
    failed: capRes.failed || startupRes.failed || openLatencyRes.failed,
    ...(capRes.errorCode || startupRes.errorCode || openLatencyRes.errorCode
      ? { errorCode: capRes.errorCode ?? startupRes.errorCode ?? openLatencyRes.errorCode }
      : {}),
  };
}
