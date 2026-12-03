import "server-only";

import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { removeInstanceDnsBestEffort } from "@/lib/services/cloudflare-dns";
import {
  archiveProxmoxDormantInstance,
  deleteProxmoxInstance,
  getProxmoxHostRoutingConfigFromInfrastructure,
  getProxmoxInfrastructure,
  removeProxmoxDormantArchive,
  type ProxmoxInfrastructure,
} from "@/lib/services/proxmox-instance-service";
import {
  DELETE_RUNNING_REFUSED_MARKER,
  DORMANT_ARCHIVE_NOT_STOPPED_MARKER,
} from "@/lib/services/proxmox/script-builders";
import { stripProxmoxInfrastructure } from "@/lib/services/proxmox-infrastructure";

const LOG_SOURCE = "dormant-reclaim";
const DEFAULT_RECLAIM_AFTER_DAYS = 7;
const DEFAULT_BATCH_LIMIT = 10;

type ProxmoxHostRoutingConfigArg = Parameters<typeof removeProxmoxDormantArchive>[1]["hostConfig"];

type DormantCandidate = {
  id: string;
  user_id: string;
  name: string | null;
  status: string | null;
  lifecycle_state: string | null;
  lifecycle_substate?: string | null;
  paused_reason: string | null;
  resource_tier: string | null;
  host_id: string | null;
  infrastructure_provider: string | null;
  proxmox_node: string | null;
  proxmox_vmid: number | null;
  gateway_url: string | null;
  subdomain: string | null;
  config: Record<string, unknown> | null;
  created_at: string | null;
  last_activity_at: string | null;
  last_lifecycle_transition_at: string | null;
  updated_at: string | null;
  cpu_limit: number | null;
  ram_limit: number | null;
  disk_size_gb: number | null;
};


export type DormantReclaimSummary = {
  enabled: boolean;
  commit: boolean;
  scanned: number;
  archived: number;
  reclaimed: number;
  skipped: number;
  failed: number;
  reclaimAfterDays: number;
};

type RunDormantReclaimOptions = {
  now?: Date;
};

function readBooleanEnv(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "true" || value === "1" || value === "yes";
}

const AGENT_USAGE_LOOKBACK_DAYS = 7;

async function hadAgentUsageBeforePause(
  candidate: DormantCandidate
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  const pausedAtMs =
    Date.parse(candidate.last_lifecycle_transition_at ?? "") ||
    Date.parse(candidate.created_at ?? "") ||
    Date.now();
  const sinceDay = new Date(pausedAtMs - AGENT_USAGE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const { data, error } = await supabaseAdmin
    .from("instance_usage_snapshots")
    .select("instance_id")
    .eq("instance_id", candidate.id)
    .gt("sessions", 0)
    .gte("stat_date", sinceDay)
    .limit(1);

  if (error) {
    log.warn("dormant reclaim could not read agent-side usage; skipping to be safe", {
      source: LOG_SOURCE,
      instanceId: candidate.id,
      userId: candidate.user_id,
      failureType: "dormant_reclaim_agent_usage_unreadable",
      errorMessage: error.message,
    });
    return true;
  }

  return (data?.length ?? 0) > 0;
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function extractArchivePath(stdout: string): string | null {
  const match = stdout.match(/^HERMES_DORMANT_ARCHIVE_PATH=(.+)$/m);
  const path = match?.[1]?.trim();
  return path || null;
}

function extractArchiveSizeBytes(stdout: string): number | null {
  const match = stdout.match(/^HERMES_DORMANT_ARCHIVE_SIZE_BYTES=(\d+)$/m);
  const size = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

function parseGatewayHost(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).host || null;
  } catch {
    return null;
  }
}

function resolveCandidateInfrastructure(
  candidate: DormantCandidate
): ProxmoxInfrastructure | null {
  const configInfra = getProxmoxInfrastructure(candidate.config);
  if (configInfra) return configInfra;

  if (!candidate.proxmox_node || !candidate.proxmox_vmid) {
    return null;
  }

  const gatewayHost = parseGatewayHost(candidate.gateway_url) ?? candidate.subdomain;
  if (!gatewayHost) {
    return null;
  }

  return {
    provider: "proxmox",
    node: candidate.proxmox_node,
    vmid: candidate.proxmox_vmid,
    privateIpv4: "",
    gatewayHost,
  };
}

async function fetchDormantCandidates(cutoffIso: string): Promise<DormantCandidate[]> {
  if (!supabaseAdmin) throw new Error("Database not configured");

  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .select(
      [
        "id",
        "user_id",
        "name",
        "status",
        "lifecycle_state",
        "lifecycle_substate",
        "paused_reason",
        "resource_tier",
        "host_id",
        "infrastructure_provider",
        "proxmox_node",
        "proxmox_vmid",
        "gateway_url",
        "subdomain",
        "config",
        "created_at",
        "last_activity_at",
        "last_lifecycle_transition_at",
        "updated_at",
        "cpu_limit",
        "ram_limit",
        "disk_size_gb",
      ].join(", ")
    )
    .eq("lifecycle_state", "paused")
    .eq("status", "stopped")
    .is("deleted_at", null)
    .is("archive_uri", null)
    .in("paused_reason", ["inactivity", "capacity_pressure", "dormant_reclaiming"])
    .lt("last_lifecycle_transition_at", cutoffIso)
    .order("updated_at", { ascending: true })
    .limit(DEFAULT_BATCH_LIMIT);

  if (error) {
    throw new Error(`Failed to load dormant reclaim candidates: ${error.message}`);
  }

  return ((data ?? []) as unknown) as DormantCandidate[];
}

function buildDormancyArchivePayload(input: {
  candidate: DormantCandidate;
  infrastructure: ProxmoxInfrastructure;
  archivePath: string;
  archiveSizeBytes: number;
  nowIso: string;
}) {
  return {
    instance_id: input.candidate.id,
    user_id: input.candidate.user_id,
    archive_kind: "proxmox_vzdump",
    archive_path: input.archivePath,
    archive_size_bytes: input.archiveSizeBytes,
    source_proxmox_node: input.infrastructure.node ?? input.candidate.proxmox_node,
    source_proxmox_vmid: input.infrastructure.vmid,
    source_host_id: input.candidate.host_id,
    metadata: {
      name: input.candidate.name,
      status: input.candidate.status,
      lifecycle_state: input.candidate.lifecycle_state,
      paused_reason: input.candidate.paused_reason,
      resource_tier: input.candidate.resource_tier,
      gateway_url: input.candidate.gateway_url,
      subdomain: input.candidate.subdomain,
      config: input.candidate.config,
      created_at: input.candidate.created_at,
      last_activity_at: input.candidate.last_activity_at,
      last_lifecycle_transition_at: input.candidate.last_lifecycle_transition_at,
      cpu_limit: input.candidate.cpu_limit,
      ram_limit: input.candidate.ram_limit,
      disk_size_gb: input.candidate.disk_size_gb,
    },
    created_at: input.nowIso,
  };
}

async function recordDormancyArchive(input: {
  candidate: DormantCandidate;
  infrastructure: ProxmoxInfrastructure;
  archivePath: string;
  archiveSizeBytes: number;
  nowIso: string;
}): Promise<string> {
  if (!supabaseAdmin) throw new Error("Database not configured");

  const { data, error } = await supabaseAdmin
    .from("instance_dormancy_archives")
    .insert(buildDormancyArchivePayload(input))
    .select("id")
    .single();

  if (error) {
    throw new Error(`Failed to record dormancy archive: ${error.message}`);
  }

  const archiveId =
    data && typeof data === "object" && "id" in data ? String(data.id) : "";
  return archiveId;
}

type DormantRowState = {
  lifecycle_state: string | null;
  paused_reason: string | null;
  last_lifecycle_transition_at: string | null;
  updated_at: string | null;
  config: Record<string, unknown> | null;
};

async function readDormantRowState(instanceId: string): Promise<DormantRowState | null> {
  if (!supabaseAdmin) throw new Error("Database not configured");

  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .select("lifecycle_state, paused_reason, last_lifecycle_transition_at, updated_at, config")
    .eq("id", instanceId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to re-read dormant instance: ${error.message}`);
  }
  return (data as DormantRowState | null) ?? null;
}

function rowStillPaused(
  row: DormantRowState | null,
  expected: { paused_reason: string | null; last_lifecycle_transition_at: string | null }
): row is DormantRowState {
  return (
    row !== null &&
    expected.paused_reason !== null &&
    expected.last_lifecycle_transition_at !== null &&
    row.lifecycle_state === "paused" &&
    row.paused_reason === expected.paused_reason &&
    row.last_lifecycle_transition_at === expected.last_lifecycle_transition_at
  );
}

async function deferCandidateInQueue(input: {
  candidate: DormantCandidate;
  nowIso: string;
  commit: boolean;
}): Promise<void> {
  const { candidate } = input;
  if (!input.commit || !supabaseAdmin) return;
  if (!candidate.paused_reason || !candidate.last_lifecycle_transition_at) return;

  try {
    const { error } = await supabaseAdmin
      .from("hermes_instances")
      .update({ updated_at: input.nowIso })
      .eq("id", candidate.id)
      .eq("lifecycle_state", "paused")
      .eq("paused_reason", candidate.paused_reason)
      .eq("last_lifecycle_transition_at", candidate.last_lifecycle_transition_at)
      .select("id")
      .maybeSingle();
    if (error) throw new Error(error.message);
  } catch (err) {
    log.warn("dormant reclaim could not move a skipped instance behind the rest of the batch", {
      source: LOG_SOURCE,
      instanceId: candidate.id,
      userId: candidate.user_id,
      failureType: "dormant_reclaim_defer_failed",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
  }
}

async function markDormantReclaimed(input: {
  candidate: DormantCandidate;
  archiveId: string;
  archivePath: string;
  nowIso: string;
}) {
  if (!supabaseAdmin) throw new Error("Database not configured");

  const current = await readDormantRowState(input.candidate.id);
  if (!current?.updated_at || current.paused_reason !== "dormant_reclaiming") {
    throw new Error("Dormant instance changed before the reclaim was recorded");
  }

  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .update({
      lifecycle_state: "paused",
      paused_reason: "dormant_reclaimed",
      status: "stopped",
      host_id: null,
      infrastructure_provider: null,
      proxmox_node: null,
      proxmox_vmid: null,
      config: stripProxmoxInfrastructure(
        {
          ...(current.config ?? {}),
          dormantArchive: {
            archiveId: input.archiveId,
            archivePath: input.archivePath,
            archivedAt: input.nowIso,
          },
        },
        "dormant_reclaim"
      ),
      last_lifecycle_transition_at: input.nowIso,
      updated_at: input.nowIso,
    })
    .eq("id", input.candidate.id)
    .eq("paused_reason", "dormant_reclaiming")
    .eq("updated_at", current.updated_at)
    .select("id")
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to mark dormant instance reclaimed: ${error.message}`);
  }
  if (!data) {
    throw new Error("Dormant instance changed before the reclaim was recorded");
  }
}

function readRecordedDormantArchive(
  config: Record<string, unknown> | null
): { archiveId: string; archivePath: string } | null {
  const blob = (
    config as { dormantArchive?: { archiveId?: unknown; archivePath?: unknown } } | null
  )?.dormantArchive;
  if (
    blob &&
    typeof blob.archiveId === "string" &&
    typeof blob.archivePath === "string"
  ) {
    return { archiveId: blob.archiveId, archivePath: blob.archivePath };
  }
  return null;
}

async function markDormantArchiveRecorded(input: {
  candidate: DormantCandidate;
  archiveId: string;
  archivePath: string;
  nowIso: string;
}): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database not configured");
  const { candidate } = input;
  if (!candidate.paused_reason || !candidate.last_lifecycle_transition_at) return false;

  const current = await readDormantRowState(candidate.id);
  if (!current?.updated_at || !rowStillPaused(current, candidate)) return false;

  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .update({
      lifecycle_state: "paused",
      paused_reason: "dormant_reclaiming",
      lifecycle_substate: "dormant_archive_recorded",
      status: "stopped",
      config: {
        ...(current.config ?? {}),
        dormantArchive: {
          archiveId: input.archiveId,
          archivePath: input.archivePath,
          archivedAt: input.nowIso,
        },
      },
      updated_at: input.nowIso,
    })
    .eq("id", candidate.id)
    .eq("lifecycle_state", "paused")
    .eq("paused_reason", candidate.paused_reason)
    .eq("last_lifecycle_transition_at", candidate.last_lifecycle_transition_at)
    .eq("updated_at", current.updated_at)
    .select("id")
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to mark dormant archive recorded: ${error.message}`);
  }
  return data !== null;
}

async function discardAbandonedDormantArchive(input: {
  infrastructure: ProxmoxInfrastructure;
  hostConfig: ProxmoxHostRoutingConfigArg;
  archiveDir: string;
  archiveId: string;
  archivePath: string;
}) {
  if (!supabaseAdmin) throw new Error("Database not configured");

  const removed = await removeProxmoxDormantArchive(input.infrastructure, {
    archiveDir: input.archiveDir,
    archivePath: input.archivePath,
    hostConfig: input.hostConfig,
  });
  if (!removed.ok) {
    throw new Error(
      removed.error || removed.stderr || "Failed to remove the abandoned dormant archive"
    );
  }

  const { error } = await supabaseAdmin
    .from("instance_dormancy_archives")
    .delete()
    .eq("id", input.archiveId);
  if (error) {
    throw new Error(`Failed to remove abandoned dormancy archive record: ${error.message}`);
  }
}

function rowHoldsDormantArchive(
  row: DormantRowState | null,
  candidate: DormantCandidate,
  archiveId: string
): row is DormantRowState {
  return (
    row !== null &&
    row.lifecycle_state === "paused" &&
    row.paused_reason === "dormant_reclaiming" &&
    row.last_lifecycle_transition_at === candidate.last_lifecycle_transition_at &&
    readRecordedDormantArchive(row.config)?.archiveId === archiveId
  );
}

async function revertDormantArchiveRecord(input: {
  candidate: DormantCandidate;
  row: DormantRowState;
  nowIso: string;
}): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database not configured");
  const { candidate, row } = input;
  if (!candidate.paused_reason || !candidate.last_lifecycle_transition_at || !row.updated_at) {
    throw new Error("Cannot revert a dormant archive record without the pre-archive row state");
  }

  const config = { ...(row.config ?? {}) };
  delete config.dormantArchive;

  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .update({
      paused_reason: candidate.paused_reason,
      lifecycle_substate: candidate.lifecycle_substate ?? null,
      config,
      updated_at: input.nowIso,
    })
    .eq("id", candidate.id)
    .eq("lifecycle_state", "paused")
    .eq("paused_reason", "dormant_reclaiming")
    .eq("last_lifecycle_transition_at", candidate.last_lifecycle_transition_at)
    .eq("updated_at", row.updated_at)
    .select("id")
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to revert dormant archive record: ${error.message}`);
  }
  return data !== null;
}

async function abandonRecordedDormantArchive(input: {
  candidate: DormantCandidate;
  infrastructure: ProxmoxInfrastructure;
  hostConfig: ProxmoxHostRoutingConfigArg;
  archiveDir: string;
  archiveId: string;
  archivePath: string;
  nowIso: string;
  resumed: boolean;
}): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const row = await readDormantRowState(input.candidate.id);
    if (!rowHoldsDormantArchive(row, input.candidate, input.archiveId)) break;
    if (input.resumed) return;
    if (await revertDormantArchiveRecord({ candidate: input.candidate, row, nowIso: input.nowIso })) {
      break;
    }
    if (attempt === 3) {
      throw new Error("Dormant archive kept: the row changed on every attempt to revert it");
    }
  }

  await discardAbandonedDormantArchive({
    infrastructure: input.infrastructure,
    hostConfig: input.hostConfig,
    archiveDir: input.archiveDir,
    archiveId: input.archiveId,
    archivePath: input.archivePath,
  });
}

function logDormantRowChanged(
  candidate: DormantCandidate,
  stage: string,
  infrastructure: ProxmoxInfrastructure,
  archive?: { archiveId: string; archivePath: string }
) {
  log.warn("dormant reclaim aborted: instance changed, VM left as the owner has it", {
    source: LOG_SOURCE,
    instanceId: candidate.id,
    userId: candidate.user_id,
    proxmoxNode: infrastructure.node ?? null,
    proxmoxVmid: infrastructure.vmid,
    stage,
    failureType: "dormant_reclaim_row_changed",
    ...(archive ? { archiveId: archive.archiveId, archivePath: archive.archivePath } : {}),
  });
}

export async function runDormantReclaimSweep(
  options: RunDormantReclaimOptions = {}
): Promise<DormantReclaimSummary> {
  const reclaimAfterDays = readPositiveIntegerEnv(
    "HERMES_DORMANT_RECLAIM_AFTER_DAYS",
    DEFAULT_RECLAIM_AFTER_DAYS
  );
  const commit = readBooleanEnv("HERMES_DORMANT_RECLAIM_COMMIT");

  if (!readBooleanEnv("HERMES_DORMANT_RECLAIM_ENABLED")) {
    log.warn("dormant reclaim sweep is disabled", {
      source: LOG_SOURCE,
      reason: "explicit_opt_in_required",
      optInEnv: "HERMES_DORMANT_RECLAIM_ENABLED",
    });
    return {
      enabled: false,
      commit: false,
      scanned: 0,
      archived: 0,
      reclaimed: 0,
      skipped: 0,
      failed: 0,
      reclaimAfterDays,
    };
  }

  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const cutoffIso = new Date(
    now.getTime() - reclaimAfterDays * 24 * 60 * 60 * 1000
  ).toISOString();
  const candidates = await fetchDormantCandidates(cutoffIso);
  let archived = 0;
  let reclaimed = 0;
  let skipped = 0;
  let failed = 0;

  for (const candidate of candidates) {
    const infrastructure = resolveCandidateInfrastructure(candidate);
    if (!infrastructure) {
      skipped += 1;
      log.warn("dormant reclaim skipped instance without Proxmox infrastructure", {
        source: LOG_SOURCE,
        instanceId: candidate.id,
        userId: candidate.user_id,
        failureType: "dormant_reclaim_missing_proxmox_infrastructure",
      });
      await deferCandidateInQueue({ candidate, nowIso, commit });
      continue;
    }

    if (await hadAgentUsageBeforePause(candidate)) {
      skipped += 1;
      log.info("dormant reclaim skipped agent-side-active instance", {
        source: LOG_SOURCE,
        instanceId: candidate.id,
        userId: candidate.user_id,
        proxmoxNode: infrastructure.node ?? null,
        proxmoxVmid: infrastructure.vmid,
        signal: "instance_usage_snapshots.sessions",
        cutoffIso,
      });
      await deferCandidateInQueue({ candidate, nowIso, commit });
      continue;
    }

    if (!commit) {
      skipped += 1;
      log.info("dormant reclaim dry-run candidate", {
        source: LOG_SOURCE,
        instanceId: candidate.id,
        userId: candidate.user_id,
        proxmoxNode: infrastructure.node ?? null,
        proxmoxVmid: infrastructure.vmid,
        cutoffIso,
      });
      continue;
    }

    const archiveDir = process.env.HERMES_DORMANT_ARCHIVE_DIR?.trim();
    if (!archiveDir) {
      failed += 1;
      log.error("dormant reclaim cannot commit without archive directory", undefined, {
        source: LOG_SOURCE,
        instanceId: candidate.id,
        userId: candidate.user_id,
        failureType: "dormant_reclaim_archive_dir_missing",
        requiredEnv: "HERMES_DORMANT_ARCHIVE_DIR",
      });
      await deferCandidateInQueue({ candidate, nowIso, commit });
      continue;
    }

    try {
      const effectiveSub = await resolveEffectiveSubscription(candidate.user_id);
      if (effectiveSub && effectiveSub.plan && effectiveSub.plan !== "free") {
        skipped += 1;
        log.info("dormant reclaim skipped paid-entitled user", {
          source: LOG_SOURCE,
          instanceId: candidate.id,
          userId: candidate.user_id,
          entitlementSource: effectiveSub.source,
          entitlementPlan: effectiveSub.plan,
        });
        await deferCandidateInQueue({ candidate, nowIso, commit });
        continue;
      }
    } catch {
      skipped += 1;
      await deferCandidateInQueue({ candidate, nowIso, commit });
      continue;
    }

    const hostConfig = getProxmoxHostRoutingConfigFromInfrastructure(
      infrastructure,
      { host_id: candidate.host_id }
    );

    try {
      const recorded =
        candidate.paused_reason === "dormant_reclaiming"
          ? readRecordedDormantArchive(candidate.config)
          : null;

      let archiveId: string;
      let archivePath: string;

      if (recorded) {
        archiveId = recorded.archiveId;
        archivePath = recorded.archivePath;
        log.info("dormant reclaim resuming from recorded archive", {
          source: LOG_SOURCE,
          instanceId: candidate.id,
          userId: candidate.user_id,
          archiveId,
        });
      } else {
        const beforeArchive = await readDormantRowState(candidate.id);
        if (!rowStillPaused(beforeArchive, candidate)) {
          skipped += 1;
          logDormantRowChanged(candidate, "before archive", infrastructure);
          continue;
        }

        const archiveResult = await archiveProxmoxDormantInstance(
          infrastructure,
          {
            archiveDir,
            instanceId: candidate.id,
            hostConfig,
          }
        );
        if (!archiveResult.ok && archiveResult.stderr.includes(DORMANT_ARCHIVE_NOT_STOPPED_MARKER)) {
          skipped += 1;
          log.warn("dormant reclaim skipped instance whose VM is not stopped", {
            source: LOG_SOURCE,
            instanceId: candidate.id,
            userId: candidate.user_id,
            proxmoxNode: infrastructure.node ?? null,
            proxmoxVmid: infrastructure.vmid,
            failureType: "dormant_reclaim_vm_not_stopped",
          });
          await deferCandidateInQueue({ candidate, nowIso, commit });
          continue;
        }
        const resolvedPath = archiveResult.ok
          ? extractArchivePath(archiveResult.stdout)
          : null;
        const archiveSizeBytes = archiveResult.ok
          ? extractArchiveSizeBytes(archiveResult.stdout)
          : null;
        if (!archiveResult.ok || !resolvedPath || archiveSizeBytes === null) {
          throw new Error(
            archiveResult.error ||
              archiveResult.stderr ||
              "Proxmox dormant archive did not produce an archive path and size"
          );
        }
        archiveId = await recordDormancyArchive({
          candidate,
          infrastructure,
          archivePath: resolvedPath,
          archiveSizeBytes,
          nowIso,
        });
        archivePath = resolvedPath;

        const marked = await markDormantArchiveRecorded({
          candidate,
          archiveId,
          archivePath,
          nowIso,
        });
        if (!marked) {
          await discardAbandonedDormantArchive({
            infrastructure,
            hostConfig,
            archiveDir,
            archiveId,
            archivePath,
          });
          skipped += 1;
          logDormantRowChanged(candidate, "while archiving", infrastructure, {
            archiveId,
            archivePath,
          });
          continue;
        }
        archived += 1;
      }

      const beforeDestroy = await readDormantRowState(candidate.id);
      if (
        !rowStillPaused(beforeDestroy, {
          paused_reason: "dormant_reclaiming",
          last_lifecycle_transition_at: candidate.last_lifecycle_transition_at,
        })
      ) {
        await abandonRecordedDormantArchive({
          candidate,
          infrastructure,
          hostConfig,
          archiveDir,
          archiveId,
          archivePath,
          nowIso,
          resumed: recorded !== null,
        });
        skipped += 1;
        logDormantRowChanged(candidate, "before destroy", infrastructure, {
          archiveId,
          archivePath,
        });
        continue;
      }

      const deleteResult = await deleteProxmoxInstance(infrastructure, {
        hostConfig,
        expectedInstanceId: candidate.id,
        refuseIfRunning: true,
      });
      if (!deleteResult.ok) {
        if (deleteResult.stderr.includes(DELETE_RUNNING_REFUSED_MARKER)) {
          await abandonRecordedDormantArchive({
            candidate,
            infrastructure,
            hostConfig,
            archiveDir,
            archiveId,
            archivePath,
            nowIso,
            resumed: recorded !== null,
          });
          skipped += 1;
          logDormantRowChanged(candidate, "VM is running at destroy", infrastructure, {
            archiveId,
            archivePath,
          });
          if (recorded !== null) {
            await deferCandidateInQueue({ candidate, nowIso, commit });
          }
          continue;
        }
        throw new Error(
          deleteResult.error ||
            deleteResult.stderr ||
            "Proxmox delete failed after dormant archive"
        );
      }

      await removeInstanceDnsBestEffort(candidate.subdomain, {
        source: LOG_SOURCE,
        instanceId: candidate.id,
        userId: candidate.user_id,
      });

      await markDormantReclaimed({
        candidate,
        archiveId,
        archivePath,
        nowIso,
      });
      reclaimed += 1;
      log.info("dormant reclaim archived and released instance", {
        source: LOG_SOURCE,
        instanceId: candidate.id,
        userId: candidate.user_id,
        archiveId,
        archivePath,
        proxmoxNode: infrastructure.node ?? null,
        proxmoxVmid: infrastructure.vmid,
      });
    } catch (err) {
      failed += 1;
      log.error("dormant reclaim failed for instance", err, {
        source: LOG_SOURCE,
        instanceId: candidate.id,
        userId: candidate.user_id,
        proxmoxNode: infrastructure.node ?? null,
        proxmoxVmid: infrastructure.vmid,
        failureType: "dormant_reclaim_instance_failed",
      });
      await deferCandidateInQueue({ candidate, nowIso, commit });
    }
  }

  return {
    enabled: true,
    commit,
    scanned: candidates.length,
    archived,
    reclaimed,
    skipped,
    failed,
    reclaimAfterDays,
  };
}
