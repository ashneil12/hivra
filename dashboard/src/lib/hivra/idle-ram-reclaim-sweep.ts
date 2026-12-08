import "server-only";

import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import { resolveProxmoxLifecycleTarget } from "@/lib/services/proxmox-infrastructure";
import {
  getProxmoxHostRoutingConfigFromInfrastructure,
  resolveProxmoxHostEnv,
  runProxmoxHostScript,
} from "@/lib/services/proxmox-instance-service";
import { resolveSleepTarget, type AgentRow } from "./agent-wake";
import {
  buildIdleRamReclaimHostScript,
  evaluateIdleRamReclaimEligibility,
  isIdleRamReclaimEnabled,
  parseIdleRamReclaimReceipt,
  resolveIdleRamReclaimConfig,
  type EnvLike,
} from "./idle-ram-reclaim";

/**
 * Cron-driven idle RAM reclaim sweep for running, awake Proxmox KVMs (ASH-83).
 *
 * Covers both `public.hivra_agents` and awake, running legacy
 * `public.hermes_instances` without disrupting sleep transitions, writing
 * status columns, or requiring DB schema migrations:
 *  - Default OFF behind `HIVRA_IDLE_RAM_RECLAIM_ENABLED`.
 *  - Evaluates awake, running, idle (>= 15 min) managed Proxmox KVMs not
 *    transitioning to Nap/Hibernate or resizing in the current tick.
 *  - Shares one cap on host reclaim calls per sweep (default 3, bounded 1..10).
 *  - Tracks per-VM reclaim cooldown in-process via a bounded Map with TTL.
 *  - Isolates query and per-VM errors so a reclaim failure never fails the sleep cron.
 */

const LOG_SOURCE = "idle-ram-reclaim-sweep";

export const DEFAULT_MAX_RECLAIMS_PER_SWEEP = 3;
export const MIN_MAX_RECLAIMS_PER_SWEEP = 1;
export const MAX_MAX_RECLAIMS_PER_SWEEP = 10;

export const DEFAULT_RECLAIM_SCRIPT_TIMEOUT_MS = 25_000;
export const DEFAULT_RECLAIM_SWEEP_BUDGET_MS = 45_000;
export const MAX_RECLAIM_COOLDOWN_ENTRIES = 2_000;

const RECLAIM_CANDIDATE_SCAN_LIMIT = 200;
const ACTIVITY_CHUNK_SIZE = 100;
const ACTIVITY_EVENT_ROW_LIMIT = 1_000;

type Db = NonNullable<typeof supabaseAdmin>;
export type IdleRamReclaimResolveTarget = (
  row: AgentRow,
  source: string,
) => ReturnType<typeof resolveSleepTarget>;

export type ClassicInstanceRow = Record<string, unknown> & {
  id?: unknown;
  status?: unknown;
  lifecycle_state?: unknown;
  proxmox_node?: unknown;
  proxmox_vmid?: unknown;
  host_id?: unknown;
  config?: unknown;
  ipv4_address?: unknown;
  gateway_url?: unknown;
  resize_operation_id?: unknown;
  last_agent_activity_at?: unknown;
  last_activity_at?: unknown;
  updated_at?: unknown;
};

export interface IdleRamReclaimResolvedTarget {
  host: string;
  vmid: number;
  bindingTag: string | null;
  env: EnvLike;
}

export type IdleRamReclaimResolveClassicTarget = (
  row: ClassicInstanceRow,
  env: EnvLike,
) =>
  | Promise<{ ok: true; target: IdleRamReclaimResolvedTarget } | { ok: false; reason?: string }>
  | { ok: true; target: IdleRamReclaimResolvedTarget }
  | { ok: false; reason?: string };

export interface IdleRamReclaimSweepSummary {
  enabled: boolean;
  attempted: number;
  reclaimed: number;
  skipped: number;
  failed: number;
  beforePssKibTotal: number;
}

export interface IdleRamReclaimSweepOptions {
  db?: Db | null;
  env?: EnvLike;
  now?: () => number;
  maxReclaimsPerSweep?: number;
  scriptTimeoutMs?: number;
  budgetMs?: number;
  /** Agent/instance IDs already transitioning to Nap/Hibernate in the current tick. */
  excludeAgentIds?: ReadonlySet<string>;
  resolveTarget?: IdleRamReclaimResolveTarget;
  resolveClassicTarget?: IdleRamReclaimResolveClassicTarget;
  runHostScript?: typeof runProxmoxHostScript;
}

interface ActivityRow {
  agent_id: string;
  last_used_at: string | null;
  active_runs: number | null;
}

interface EventRow {
  agent_id: string | null;
  created_at: string | null;
}

// In-process bounded cooldown map: vmKey (`${proxmoxHost}:${vmid}`) -> epoch ms of last reclaim.
const reclaimCooldowns = new Map<string, number>();

export function resetIdleRamReclaimCooldowns(): void {
  reclaimCooldowns.clear();
}

export function getIdleRamReclaimCooldownCount(): number {
  return reclaimCooldowns.size;
}

function pruneReclaimCooldowns(nowMs: number, cooldownMs: number): void {
  for (const [key, recordedAt] of reclaimCooldowns.entries()) {
    if (nowMs - recordedAt >= cooldownMs) {
      reclaimCooldowns.delete(key);
    }
  }
}

function recordReclaimCooldown(vmKey: string, nowMs: number, cooldownMs: number): void {
  if (reclaimCooldowns.size >= MAX_RECLAIM_COOLDOWN_ENTRIES) {
    pruneReclaimCooldowns(nowMs, cooldownMs);
  }
  reclaimCooldowns.delete(vmKey);
  while (reclaimCooldowns.size >= MAX_RECLAIM_COOLDOWN_ENTRIES) {
    const oldestKey = reclaimCooldowns.keys().next().value;
    if (oldestKey === undefined) break;
    reclaimCooldowns.delete(oldestKey);
  }
  reclaimCooldowns.set(vmKey, nowMs);
}

export function resolveMaxReclaimsPerSweep(
  env: EnvLike = process.env,
  override?: number,
): number {
  if (
    typeof override === "number" &&
    Number.isSafeInteger(override) &&
    override >= MIN_MAX_RECLAIMS_PER_SWEEP &&
    override <= MAX_MAX_RECLAIMS_PER_SWEEP
  ) {
    return override;
  }
  const raw = env.HIVRA_IDLE_RAM_RECLAIM_MAX_PER_SWEEP?.trim();
  if (raw && /^[0-9]+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_MAX_RECLAIMS_PER_SWEEP &&
      parsed <= MAX_MAX_RECLAIMS_PER_SWEEP
    ) {
      return parsed;
    }
  }
  return DEFAULT_MAX_RECLAIMS_PER_SWEEP;
}

export function emptyReclaimSummary(enabled: boolean): IdleRamReclaimSweepSummary {
  return {
    enabled,
    attempted: 0,
    reclaimed: 0,
    skipped: 0,
    failed: 0,
    beforePssKibTotal: 0,
  };
}

function parseOptionalTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return null;
}

function maxTimestampMs(values: Array<unknown>): number | null {
  let latest: number | null = null;
  for (const value of values) {
    const ms = parseOptionalTimestampMs(value);
    if (ms !== null && (latest === null || ms > latest)) {
      latest = ms;
    }
  }
  return latest;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function vmidOrNull(value: unknown): number | string | null {
  if (typeof value === "number" || typeof value === "string") return value;
  return null;
}

function buildVmCooldownKey(proxmoxHost: string | null, vmid: number | string | null): string | null {
  const host = proxmoxHost?.trim();
  if (!host || vmid === null || vmid === undefined) return null;
  const vmidStr = String(vmid).trim();
  if (!/^[0-9]{3,9}$/.test(vmidStr)) return null;
  return `${host}:${vmidStr}`;
}

async function loadActivitySignals(
  db: Db,
  agentIds: string[],
  windowStartIso: string,
): Promise<{
  activityByAgent: Map<string, ActivityRow>;
  latestEventByAgent: Map<string, number>;
  unreadableAgentIds: Set<string>;
}> {
  const activityByAgent = new Map<string, ActivityRow>();
  const latestEventByAgent = new Map<string, number>();
  const unreadableAgentIds = new Set<string>();

  for (let i = 0; i < agentIds.length; i += ACTIVITY_CHUNK_SIZE) {
    const chunk = agentIds.slice(i, i + ACTIVITY_CHUNK_SIZE);

    const { data: activityRows, error: activityError } = await db
      .from("hivra_agent_activity")
      .select("agent_id, last_used_at, active_runs")
      .in("agent_id", chunk);
    if (activityError) {
      log.warn("idle RAM reclaim failed to read agent activity; failing closed for chunk", {
        source: LOG_SOURCE,
        failureType: "idle_ram_reclaim_activity_query_failed",
        chunkSize: chunk.length,
      });
      for (const id of chunk) unreadableAgentIds.add(id);
      continue;
    }
    for (const row of (activityRows ?? []) as ActivityRow[]) {
      if (row.agent_id) activityByAgent.set(row.agent_id, row);
    }

    const { data: eventRows, error: eventError } = await db
      .from("hivra_agent_events")
      .select("agent_id, created_at")
      .in("agent_id", chunk)
      .gte("created_at", windowStartIso)
      .limit(ACTIVITY_EVENT_ROW_LIMIT);
    if (eventError) {
      log.warn("idle RAM reclaim failed to read recent agent events; failing closed for chunk", {
        source: LOG_SOURCE,
        failureType: "idle_ram_reclaim_events_query_failed",
        chunkSize: chunk.length,
      });
      for (const id of chunk) unreadableAgentIds.add(id);
      continue;
    }
    for (const row of (eventRows ?? []) as EventRow[]) {
      if (!row.agent_id) continue;
      const ms = parseOptionalTimestampMs(row.created_at);
      if (ms === null) continue;
      const prev = latestEventByAgent.get(row.agent_id);
      if (prev === undefined || ms > prev) {
        latestEventByAgent.set(row.agent_id, ms);
      }
    }
  }

  return { activityByAgent, latestEventByAgent, unreadableAgentIds };
}

const MIN_CLASSIC_VMID = 100;
const MAX_CLASSIC_VMID = 999_999_999;

function normalizeHostSlug(value: string): string {
  const raw = value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 95) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 95) end -= 1;
  return raw.slice(start, end);
}

export function resolveClassicReclaimTarget(
  row: ClassicInstanceRow,
  env: EnvLike = process.env,
): { ok: true; target: IdleRamReclaimResolvedTarget } | { ok: false; reason: string } {
  const rawNode = stringOrNull(row.proxmox_node)?.trim() ?? "";
  const rawVmid = vmidOrNull(row.proxmox_vmid);
  const vmid =
    typeof rawVmid === "number"
      ? rawVmid
      : typeof rawVmid === "string" && /^[0-9]{3,9}$/.test(rawVmid.trim())
        ? Number.parseInt(rawVmid.trim(), 10)
        : null;

  if (!rawNode) {
    return { ok: false, reason: "proxmox_node_missing" };
  }
  if (
    vmid === null ||
    !Number.isSafeInteger(vmid) ||
    vmid < MIN_CLASSIC_VMID ||
    vmid > MAX_CLASSIC_VMID
  ) {
    return { ok: false, reason: "invalid_vmid" };
  }

  const infra = resolveProxmoxLifecycleTarget({
    config: row.config,
    proxmox_node: rawNode,
    proxmox_vmid: vmid,
    ipv4_address: stringOrNull(row.ipv4_address),
    gateway_url: stringOrNull(row.gateway_url),
    host_id: stringOrNull(row.host_id),
  });

  if (infra && infra.vmid !== vmid) {
    return { ok: false, reason: "vmid_mismatch" };
  }
  const infraHost = infra?.hostSlug ?? infra?.node ?? null;
  if (infraHost && normalizeHostSlug(infraHost) !== normalizeHostSlug(rawNode)) {
    return { ok: false, reason: "host_mismatch" };
  }

  const routing = getProxmoxHostRoutingConfigFromInfrastructure(infra ?? { node: rawNode }, {
    host_id: stringOrNull(row.host_id),
  });
  if (!routing) {
    return { ok: false, reason: "host_routing_missing" };
  }

  try {
    const hostEnv = resolveProxmoxHostEnv(routing, env);
    return {
      ok: true,
      target: {
        host: rawNode,
        vmid,
        bindingTag: null,
        env: hostEnv,
      },
    };
  } catch {
    return { ok: false, reason: "host_env_missing" };
  }
}

async function executeReclaimAttempt(params: {
  instanceId: string;
  sourceKind: "hivra_agent" | "hermes_instance";
  proxmoxHost: string;
  resolve: () =>
    | Promise<{ ok: true; target: Pick<IdleRamReclaimResolvedTarget, "vmid" | "bindingTag" | "env"> } | { ok: false }>
    | { ok: true; target: Pick<IdleRamReclaimResolvedTarget, "vmid" | "bindingTag" | "env"> }
    | { ok: false };
  runHostScript: typeof runProxmoxHostScript;
  scriptTimeoutMs: number;
  now: () => number;
  reclaimCooldownMs: number;
  summary: IdleRamReclaimSweepSummary;
}): Promise<void> {
  const {
    instanceId,
    sourceKind,
    proxmoxHost,
    resolve,
    runHostScript,
    scriptTimeoutMs,
    now,
    reclaimCooldownMs,
    summary,
  } = params;

  summary.attempted += 1;
  try {
    const resolved = await resolve();
    if (!resolved.ok) {
      summary.failed += 1;
      log.warn("idle RAM reclaim target resolution failed", {
        source: LOG_SOURCE,
        failureType: "idle_ram_reclaim_target_failed",
        sourceKind,
        instanceId,
      });
      return;
    }

    const target = resolved.target;
    const script = buildIdleRamReclaimHostScript({
      vmid: target.vmid,
      bindingTag: target.bindingTag,
    });
    const run = await runHostScript(script, target.env, { timeoutMs: scriptTimeoutMs });
    const receipt = parseIdleRamReclaimReceipt(run?.stdout ?? "", target.vmid);

    if (!receipt) {
      summary.failed += 1;
      log.warn("idle RAM reclaim host script returned no valid receipt", {
        source: LOG_SOURCE,
        failureType: "idle_ram_reclaim_no_receipt",
        sourceKind,
        instanceId,
        vmid: target.vmid,
        runOk: run?.ok ?? false,
      });
      return;
    }

    if (!receipt.ok) {
      if (receipt.skippedReason) {
        summary.skipped += 1;
        log.info("idle RAM reclaim skipped by host safety guard", {
          source: LOG_SOURCE,
          sourceKind,
          instanceId,
          vmid: target.vmid,
          skippedReason: receipt.skippedReason,
        });
      } else {
        summary.failed += 1;
      }
      return;
    }

    summary.reclaimed += 1;
    if (receipt.beforePssKib !== null) {
      summary.beforePssKibTotal += receipt.beforePssKib;
    }
    const cooldownKey = `${proxmoxHost}:${target.vmid}`;
    recordReclaimCooldown(cooldownKey, now(), reclaimCooldownMs);

    log.info("idle RAM reclaim completed for idle KVM", {
      source: LOG_SOURCE,
      sourceKind,
      instanceId,
      vmid: target.vmid,
      beforePssKib: receipt.beforePssKib,
      orderBefore: receipt.orderBefore,
      orderAfter: receipt.orderAfter,
      cacheDropped: receipt.cacheDropped,
    });
  } catch (error) {
    summary.failed += 1;
    log.error(
      "idle RAM reclaim threw for candidate VM",
      error instanceof Error ? error : new Error(String(error)),
      {
        source: LOG_SOURCE,
        failureType: "idle_ram_reclaim_vm_threw",
        sourceKind,
        instanceId,
      },
    );
  }
}

export async function runIdleRamReclaimSweep(
  options: IdleRamReclaimSweepOptions = {},
): Promise<IdleRamReclaimSweepSummary> {
  const env = options.env ?? process.env;
  if (!isIdleRamReclaimEnabled(env)) {
    return emptyReclaimSummary(false);
  }

  const config = resolveIdleRamReclaimConfig(env);
  const summary = emptyReclaimSummary(true);
  const db = options.db !== undefined ? options.db : supabaseAdmin;
  if (!db) {
    log.warn("supabase admin client unavailable; skipping idle RAM reclaim sweep", {
      source: LOG_SOURCE,
      failureType: "idle_ram_reclaim_supabase_unavailable",
    });
    summary.failed += 1;
    return summary;
  }

  const now = options.now ?? Date.now;
  const startedAt = now();
  const budgetMs =
    typeof options.budgetMs === "number" && Number.isFinite(options.budgetMs) && options.budgetMs > 0
      ? options.budgetMs
      : DEFAULT_RECLAIM_SWEEP_BUDGET_MS;
  const deadline = startedAt + budgetMs;
  const maxReclaimsPerSweep = resolveMaxReclaimsPerSweep(env, options.maxReclaimsPerSweep);
  const scriptTimeoutMs =
    typeof options.scriptTimeoutMs === "number" &&
    Number.isFinite(options.scriptTimeoutMs) &&
    options.scriptTimeoutMs >= 1_000
      ? Math.floor(options.scriptTimeoutMs)
      : DEFAULT_RECLAIM_SCRIPT_TIMEOUT_MS;
  const resolveTarget = options.resolveTarget ?? resolveSleepTarget;
  const resolveClassicTarget = options.resolveClassicTarget ?? resolveClassicReclaimTarget;
  const runHostScript = options.runHostScript ?? runProxmoxHostScript;
  const excludeAgentIds = options.excludeAgentIds;

  pruneReclaimCooldowns(startedAt, config.reclaimCooldownMs);

  let rows: AgentRow[] = [];
  try {
    const { data, error } = await db
      .from("hivra_agents")
      .select("*")
      .eq("status", "running")
      .eq("desired_state", "running")
      .eq("sleep_state", "awake")
      .is("operation_id", null)
      .is("operation_kind", null)
      .eq("deployment_mode", "hivra-managed")
      .eq("computer_substrate", "proxmox-kvm")
      .is("deployment_target_id", null)
      .not("vmid", "is", null)
      .not("bootstrapped_at", "is", null)
      .order("sleep_tier_changed_at", { ascending: true, nullsFirst: true })
      .limit(RECLAIM_CANDIDATE_SCAN_LIMIT);
    if (error) {
      log.warn("idle RAM reclaim failed to query candidate agents", {
        source: LOG_SOURCE,
        failureType: "idle_ram_reclaim_candidates_query_failed",
      });
      summary.failed += 1;
    } else {
      rows = (data ?? []) as AgentRow[];
    }
  } catch (error) {
    log.error(
      "idle RAM reclaim candidate query threw",
      error instanceof Error ? error : new Error(String(error)),
      { source: LOG_SOURCE, failureType: "idle_ram_reclaim_candidates_query_threw" },
    );
    summary.failed += 1;
  }

  if (rows.length > 0) {
    const agentIds = rows
      .map((row) => (typeof row.id === "string" ? row.id : ""))
      .filter((id) => id.length > 0);
    const windowStartIso = new Date(startedAt - config.idleThresholdMs).toISOString();
    const { activityByAgent, latestEventByAgent, unreadableAgentIds } = await loadActivitySignals(
      db,
      agentIds,
      windowStartIso,
    );

    for (const row of rows) {
      if (summary.attempted >= maxReclaimsPerSweep) break;
      if (now() >= deadline) break;

      const agentId = typeof row.id === "string" ? row.id : "";
      if (!agentId) {
        summary.skipped += 1;
        continue;
      }
      if (excludeAgentIds?.has(agentId) || unreadableAgentIds.has(agentId)) {
        summary.skipped += 1;
        continue;
      }

      // Belt-and-suspenders check: skip any row that is not an awake, managed Proxmox KVM without an op in flight.
      if (
        (row.operation_id !== null && row.operation_id !== undefined && row.operation_id !== "") ||
        (row.deployment_mode !== undefined && row.deployment_mode !== "hivra-managed") ||
        (row.computer_substrate !== undefined && row.computer_substrate !== "proxmox-kvm")
      ) {
        summary.skipped += 1;
        continue;
      }

      const proxmoxHost = stringOrNull(row.proxmox_host);
      const vmid = vmidOrNull(row.vmid);
      const vmKey = buildVmCooldownKey(proxmoxHost, vmid);
      const lastReclaimedAt = vmKey ? (reclaimCooldowns.get(vmKey) ?? null) : null;

      const activity = activityByAgent.get(agentId);
      const latestEventMs = latestEventByAgent.get(agentId) ?? null;
      const lastActivityAt = maxTimestampMs([
        activity?.last_used_at,
        latestEventMs,
        row.sleep_tier_changed_at,
        row.bootstrapped_at,
      ]);
      const activeTurn = typeof activity?.active_runs === "number" && activity.active_runs > 0;
      const provisioning = !row.bootstrapped_at;

      const eligibility = evaluateIdleRamReclaimEligibility(
        {
          status: stringOrNull(row.status),
          operation_kind: stringOrNull(row.operation_kind),
          sleep_state: stringOrNull(row.sleep_state),
          proxmox_host: proxmoxHost,
          vmid,
          lastActivityAt,
          lastReclaimedAt,
          activeTurn,
          provisioning,
        },
        { nowMs: now(), env, config },
      );

      if (!eligibility.eligible || eligibility.vmid === null || !eligibility.proxmoxHost) {
        summary.skipped += 1;
        continue;
      }

      await executeReclaimAttempt({
        instanceId: agentId,
        sourceKind: "hivra_agent",
        proxmoxHost: eligibility.proxmoxHost,
        resolve: () => resolveTarget(row, LOG_SOURCE),
        runHostScript,
        scriptTimeoutMs,
        now,
        reclaimCooldownMs: config.reclaimCooldownMs,
        summary,
      });
    }
  }

  // Also cover awake, running legacy `public.hermes_instances` when per-tick
  // reclaim cap and sweep budget still have room.
  if (summary.attempted < maxReclaimsPerSweep && now() < deadline) {
    let classicRows: ClassicInstanceRow[] = [];
    try {
      const { data, error } = await db
        .from("hermes_instances")
        .select(
          "id, status, lifecycle_state, proxmox_node, proxmox_vmid, host_id, config, ipv4_address, gateway_url, resize_operation_id, last_agent_activity_at, last_activity_at, updated_at",
        )
        .eq("status", "running")
        .eq("lifecycle_state", "active")
        .not("proxmox_node", "is", null)
        .not("proxmox_vmid", "is", null)
        .is("resize_operation_id", null)
        .order("last_activity_at", { ascending: true, nullsFirst: false })
        .limit(RECLAIM_CANDIDATE_SCAN_LIMIT);
      if (error) {
        log.warn("idle RAM reclaim failed to query classic hermes instances", {
          source: LOG_SOURCE,
          failureType: "idle_ram_reclaim_classic_candidates_query_failed",
        });
        summary.failed += 1;
      } else {
        classicRows = (data ?? []) as ClassicInstanceRow[];
      }
    } catch (error) {
      log.error(
        "idle RAM reclaim classic instance query threw",
        error instanceof Error ? error : new Error(String(error)),
        { source: LOG_SOURCE, failureType: "idle_ram_reclaim_classic_candidates_query_threw" },
      );
      summary.failed += 1;
    }

    for (const row of classicRows) {
      if (summary.attempted >= maxReclaimsPerSweep) break;
      if (now() >= deadline) break;

      const instanceId = typeof row.id === "string" ? row.id : "";
      if (!instanceId) {
        summary.skipped += 1;
        continue;
      }
      if (excludeAgentIds?.has(instanceId)) {
        summary.skipped += 1;
        continue;
      }

      // Belt-and-suspenders check: skip any row not running/active or with an in-flight resize.
      if (
        row.status !== "running" ||
        row.lifecycle_state !== "active" ||
        (row.resize_operation_id !== null &&
          row.resize_operation_id !== undefined &&
          row.resize_operation_id !== "")
      ) {
        summary.skipped += 1;
        continue;
      }

      const proxmoxHost = stringOrNull(row.proxmox_node);
      const vmid = vmidOrNull(row.proxmox_vmid);
      const vmKey = buildVmCooldownKey(proxmoxHost, vmid);
      const lastReclaimedAt = vmKey ? (reclaimCooldowns.get(vmKey) ?? null) : null;

      const lastActivityAt = maxTimestampMs([
        row.last_agent_activity_at,
        row.last_activity_at,
        row.updated_at,
      ]);

      const eligibility = evaluateIdleRamReclaimEligibility(
        {
          status: stringOrNull(row.status),
          operation_kind: stringOrNull(row.resize_operation_id),
          sleep_state:
            row.lifecycle_state === "active" ? "awake" : stringOrNull(row.lifecycle_state),
          proxmox_host: proxmoxHost,
          vmid,
          lastActivityAt,
          lastReclaimedAt,
          activeTurn: false,
          provisioning: false,
        },
        { nowMs: now(), env, config },
      );

      if (!eligibility.eligible || eligibility.vmid === null || !eligibility.proxmoxHost) {
        summary.skipped += 1;
        continue;
      }

      await executeReclaimAttempt({
        instanceId,
        sourceKind: "hermes_instance",
        proxmoxHost: eligibility.proxmoxHost,
        resolve: () => resolveClassicTarget(row, env),
        runHostScript,
        scriptTimeoutMs,
        now,
        reclaimCooldownMs: config.reclaimCooldownMs,
        summary,
      });
    }
  }

  return summary;
}
