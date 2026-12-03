import "server-only";
import { trimTrailingSlashes } from "@/lib/string-utils";
import { chunk } from "@/lib/array-utils";

import { Agent } from "undici";
import { fetchFirstReachableGatewayResponse } from "@/lib/agent-gateway";
import { isPausedLifecycleState } from "@/lib/instance-lifecycle";
import { log } from "@/lib/logger";
import { hasHostnameSuffix } from "@/lib/string-utils";
import { reportOpsEvent } from "@/lib/ops-events";
import { supabaseAdmin } from "@/lib/supabase";
import { isWebfreeBackend } from "@/lib/types/instance";

interface InstanceHealthProbeRow {
  id: string;
  user_id: string;
  gateway_url: string | null;
  status: string | null;
  backend: string | null;
  infrastructure_provider?: string | null;
  hetzner_server_id?: number | null;
  ipv4_address?: string | null;
  proxmox_vmid?: number | null;
  proxmox_node?: string | null;
  product_surface?: string | null;
  lifecycle_state?: string | null;
  last_lifecycle_transition_at?: string | null;
  deleted_at?: string | null;
  scheduled_deletion_at?: string | null;
}

export interface InstanceHealthProbeResult {
  instanceId: string;
  gatewayUrl: string;
  status: number | null;
  ok: boolean;
  durationMs: number;
  errorName?: string;
  errorMessage?: string;
  // Set when the default-protocol (HTTP/2) probe failed with a TLS or
  // protocol-level error AND the HTTP/1.1 fallback succeeded. Strong
  // signal of a Caddy certmagic-panic-style wedge: cert is on disk,
  // ALPN negotiates h2, but in-memory HTTP/2 server state is broken.
  // Recovery is `systemctl stop caddy && start caddy` on the host.
  tlsWedged?: boolean;
  tlsError?: boolean;
  expectedGatewayUrl?: string;
  // Signed skew (ms) between the box's HTTP `Date` response header and our
  // (NTP-correct) clock: positive = box ahead, negative = box behind. Undefined
  // when the probe had no parseable Date header. Fuels the clock-skew guard —
  // a box drifting past the webui-login token window serves a blank chat.
  clockSkewMs?: number;
}

const PROBE_TIMEOUT_MS = 12000;

const PROBE_BATCH_SIZE = 25;

const CLOCK_SKEW_ALERT_MS = 20_000;

const HEALTH_FAILURE_OPEN_THRESHOLD = 2;

// Pattern-match Node fetch / undici TLS errors. Anchored on the cause
// chain's name/message rather than `instanceof TypeError` because the
// surface error is always TypeError("fetch failed") and the actual
// detail lives in `error.cause`. We're conservative — anything that
// looks remotely TLS-shaped triggers the HTTP/1.1 fallback so we
// don't miss a wedge by being too strict on the error string.
const TLS_ERROR_PATTERNS = [
  /tlsv1.+alert.+internal.+error/i,
  /SSL routines/i,
  /handshake/i,
  /ECONNRESET/,
  /HPE_/, // undici HTTP parser errors
  /protocol error/i,
];

function looksLikeTlsError(err: unknown): boolean {
  if (!err) return false;
  const visited = new Set<unknown>();
  let current: unknown = err;
  while (current && !visited.has(current)) {
    visited.add(current);
    const name = (current as { name?: unknown }).name;
    const message = (current as { message?: unknown }).message;
    const code = (current as { code?: unknown }).code;
    const haystack = [
      typeof name === "string" ? name : "",
      typeof message === "string" ? message : "",
      typeof code === "string" ? code : "",
    ].join(" ");
    if (TLS_ERROR_PATTERNS.some((pattern) => pattern.test(haystack))) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

let h11Dispatcher: Agent | null = null;
function getHttp11Dispatcher(): Agent {
  if (!h11Dispatcher) {
    h11Dispatcher = new Agent({
      allowH2: false,
      connections: 2,
      keepAliveTimeout: 4000,
    });
  }
  return h11Dispatcher;
}

function readClockSkewMs(response: Response): number | undefined {
  try {
    const dateHeader = response.headers?.get?.("date");
    if (!dateHeader) return undefined;
    const boxMs = Date.parse(dateHeader);
    if (!Number.isFinite(boxMs)) return undefined;
    return boxMs - Date.now();
  } catch {
    return undefined;
  }
}

export async function probeInstanceGateway(input: {
  instanceId: string;
  gatewayUrl: string;
}): Promise<InstanceHealthProbeResult> {
  const start = performance.now();
  const probeUrl = `${trimTrailingSlashes(input.gatewayUrl)}/health`;

  let primaryError: Error | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(probeUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    return {
      instanceId: input.instanceId,
      gatewayUrl: input.gatewayUrl,
      status: response.status,
      ok: response.status < 500,
      durationMs: Math.round(performance.now() - start),
      clockSkewMs: readClockSkewMs(response),
    };
  } catch (err) {
    primaryError = err instanceof Error ? err : new Error(String(err));
  }

  if (primaryError && looksLikeTlsError(primaryError)) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      let h11Response: Response;
      try {
        h11Response = await fetch(probeUrl, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          // @ts-expect-error: undici-specific dispatcher option not in
          // the standard fetch type; runtime supports it on Node 18+.
          dispatcher: getHttp11Dispatcher(),
        });
      } finally {
        clearTimeout(timer);
      }
      if (h11Response.status < 500) {
        return {
          instanceId: input.instanceId,
          gatewayUrl: input.gatewayUrl,
          status: h11Response.status,
          ok: false,
          durationMs: Math.round(performance.now() - start),
          errorName: primaryError.name,
          errorMessage: primaryError.message,
          tlsWedged: true,
        };
      }
    } catch {
    }
  }

  return {
    instanceId: input.instanceId,
    gatewayUrl: input.gatewayUrl,
    status: null,
    ok: false,
    durationMs: Math.round(performance.now() - start),
    errorName: primaryError?.name,
    errorMessage: primaryError?.message,
    tlsError: primaryError ? looksLikeTlsError(primaryError) : false,
  };
}

function canonicalHetznerGatewayUrl(ipv4Address: string): string {
  return `https://${ipv4Address.replace(/\./g, "-")}.sslip.io`;
}

function getHetznerGatewayConfigIssue(
  row: InstanceHealthProbeRow & { gateway_url: string },
): { expectedGatewayUrl: string } | null {
  if (!row.hetzner_server_id && row.infrastructure_provider !== "hetzner") {
    return null;
  }
  const ipv4Address = row.ipv4_address?.trim();
  if (!ipv4Address) {
    return null;
  }
  const expectedGatewayUrl = canonicalHetznerGatewayUrl(ipv4Address);
  if (trimTrailingSlashes(row.gateway_url) === expectedGatewayUrl) {
    return null;
  }
  return { expectedGatewayUrl };
}

export interface InstanceHealthSweepResult {
  probed: number;
  failed: number;
  recoveredViaFallback: number;
  suppressedPendingFailures: number;
  skippedPaused: number;
  archivedHealthy: number;
  archivedActionFailures: number;
  backendLaneViolations: number;
  healthObservationFailures?: number;
  results: InstanceHealthProbeResult[];
  hostTiming?: HostHealthTiming;
}

const HOST_TIMING_UPPER_MS = [100, 250, 500, 1_000, 2_000, 5_000, 12_000] as const;

interface HostHealthTiming {
  version: 1;
  startedAt: string;
  endedAt: string;
  upperBoundsMs: typeof HOST_TIMING_UPPER_MS;
  hosts: Array<{ host: string; probes: number; failures: number; reachableBuckets: number[] }>;
}

// PostgREST encodes `.in()` filters in the GET/PATCH query string; past a
// few hundred UUIDs the URL overflows the gateway's request-line limit and
// the query 400s. Chunk every id-list query — same landmine that killed
// recover-unhealthy-active on 2026-06-10.
const ARCHIVE_ID_CHUNK_SIZE = 100;

const HEALTH_EVENT_SOURCE = "synthetic.instance-health";

const ACTION_FAILURE_SOURCES = ["instance-actions", "instance-orchestrator"];
const ACTION_FAILURE_RESOLVED_TYPES = [
  "instance_action_failed",
  "live_update_failed",
  "update_launch_failed",
  "ssh_exec_failed",
];

async function confirmReachableViaRecoverySet(
  row: InstanceHealthProbeRow & { gateway_url: string },
): Promise<boolean> {
  try {
    const { response } = await fetchFirstReachableGatewayResponse({
      baseUrl: row.gateway_url,
      pathname: "/health",
      instanceIpv4: row.ipv4_address ?? undefined,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    await response.text().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

async function archiveHealthyInstanceEvents(
  db: NonNullable<typeof supabaseAdmin>,
  instanceIds: string[],
): Promise<number> {
  const ids = Array.from(
    new Set(instanceIds.filter((id) => typeof id === "string" && id.trim().length > 0)),
  );
  if (ids.length === 0) return 0;

  let archived = 0;
  for (let i = 0; i < ids.length; i += ARCHIVE_ID_CHUNK_SIZE) {
    const { data, error } = await db
      .from("ops_events")
      .update({ archived_at: new Date().toISOString() })
      .eq("source", HEALTH_EVENT_SOURCE)
      .is("archived_at", null)
      .in("instance_id", ids.slice(i, i + ARCHIVE_ID_CHUNK_SIZE))
      .select("id");
    if (error) {
      log.warn("instance-health-sweep healthy-event archive failed", {
        source: "probe-instance-health",
        failureType: "instance_health_archive_failed",
        errorMessage: error.message,
      });
      continue;
    }
    archived += data?.length ?? 0;
  }
  return archived;
}

async function archiveResolvedActionFailureEvents(
  db: NonNullable<typeof supabaseAdmin>,
  instanceIds: string[],
): Promise<number> {
  const ids = Array.from(
    new Set(instanceIds.filter((id) => typeof id === "string" && id.trim().length > 0)),
  );
  if (ids.length === 0) return 0;

  let archived = 0;
  for (let i = 0; i < ids.length; i += ARCHIVE_ID_CHUNK_SIZE) {
    const { data, error } = await db
      .from("ops_events")
      .update({ archived_at: new Date().toISOString() })
      .is("archived_at", null)
      .in("source", ACTION_FAILURE_SOURCES)
      .in("metadata->>failureType", ACTION_FAILURE_RESOLVED_TYPES)
      .in("instance_id", ids.slice(i, i + ARCHIVE_ID_CHUNK_SIZE))
      .select("id");
    if (error) {
      log.warn("instance-health-sweep action-failure archive failed", {
        source: "probe-instance-health",
        failureType: "instance_action_failure_archive_failed",
        errorMessage: error.message,
      });
      continue;
    }
    archived += data?.length ?? 0;
  }
  return archived;
}

async function resetHealthyProbeFailureCounters(
  db: NonNullable<typeof supabaseAdmin>,
  instanceIds: string[],
): Promise<void> {
  const ids = Array.from(
    new Set(instanceIds.filter((id) => typeof id === "string" && id.trim().length > 0)),
  );
  if (ids.length === 0) return;
  for (let i = 0; i < ids.length; i += ARCHIVE_ID_CHUNK_SIZE) {
    const { error } = await db
      .from("instance_health_probe_state")
      .delete()
      .in("instance_id", ids.slice(i, i + ARCHIVE_ID_CHUNK_SIZE));
    if (error) {
      log.warn("instance-health-sweep failure-counter reset failed", {
        source: "probe-instance-health",
        failureType: "instance_health_counter_reset_failed",
        errorMessage: error.message,
      });
    }
  }
}

async function resetHealthyAutoRestartAttempts(
  db: NonNullable<typeof supabaseAdmin>,
  instanceIds: string[],
): Promise<void> {
  const ids = Array.from(
    new Set(instanceIds.filter((id) => typeof id === "string" && id.trim().length > 0)),
  );
  if (ids.length === 0) return;
  const nowIso = new Date().toISOString();
  for (let i = 0; i < ids.length; i += ARCHIVE_ID_CHUNK_SIZE) {
    const { error } = await db
      .from("hermes_instances")
      .update({ auto_restart_attempts: 0, updated_at: nowIso })
      .in("id", ids.slice(i, i + ARCHIVE_ID_CHUNK_SIZE))
      .gt("auto_restart_attempts", 0);
    if (error) {
      log.warn("instance-health-sweep auto-restart-attempts reset failed", {
        source: "probe-instance-health",
        failureType: "instance_health_auto_restart_reset_failed",
        errorMessage: error.message,
      });
    }
  }
}

async function bumpProbeFailureCounter(
  db: NonNullable<typeof supabaseAdmin>,
  instanceId: string,
): Promise<number> {
  try {
    const nowIso = new Date().toISOString();
    const { data: existing } = await db
      .from("instance_health_probe_state")
      .select("consecutive_failures")
      .eq("instance_id", instanceId)
      .maybeSingle();
    const next = (existing?.consecutive_failures ?? 0) + 1;
    const { error } = await db
      .from("instance_health_probe_state")
      .upsert(
        {
          instance_id: instanceId,
          consecutive_failures: next,
          last_failure_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: "instance_id" },
      );
    if (error) {
      log.warn("instance-health-sweep failure-counter bump failed", {
        source: "probe-instance-health",
        failureType: "instance_health_counter_bump_failed",
        instanceId,
        errorMessage: error.message,
      });
      return HEALTH_FAILURE_OPEN_THRESHOLD;
    }
    return next;
  } catch (err) {
    log.warn("instance-health-sweep failure-counter bump threw", {
      source: "probe-instance-health",
      failureType: "instance_health_counter_bump_threw",
      instanceId,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return HEALTH_FAILURE_OPEN_THRESHOLD;
  }
}

/**
 * Probe every running instance with a non-empty gateway_url and report
 * failures to ops_events. Exists as a pure function (no Next request
 * context) so the same code path can run from cron, from a manual
 * script, or from a future "Run health check" dashboard button.
 */
export async function runInstanceHealthSweep(): Promise<InstanceHealthSweepResult> {
  const db = supabaseAdmin;
  if (!db) {
    throw new Error("Supabase admin client not configured");
  }

  const rows: InstanceHealthProbeRow[] = [];
  const pageSize = 250;
  for (let cursor = ""; ;) {
    const query = db
      .from("hermes_instances")
      .select("id, user_id, gateway_url, status, backend, infrastructure_provider, hetzner_server_id, ipv4_address, proxmox_vmid, proxmox_node, product_surface, lifecycle_state, last_lifecycle_transition_at, deleted_at, scheduled_deletion_at")
      .eq("status", "running")
      .not("gateway_url", "is", null)
      .order("id")
      .limit(pageSize);
    const { data, error } = await (cursor ? query.gt("id", cursor) : query);
    if (error) throw new Error(error.message || "Failed to fetch instances");
    rows.push(...(data ?? []));
    if (!data || data.length < pageSize) break;
    cursor = data[data.length - 1].id;
  }

  const liveRows = rows.filter((row) => !isPausedLifecycleState(row.lifecycle_state));
  const skippedPaused = rows.length - liveRows.length;

  const probable = liveRows.filter(
    (row): row is InstanceHealthProbeRow & { gateway_url: string } =>
      typeof row.gateway_url === "string" && row.gateway_url.trim().length > 0,
  );

  const timingHosts = new Set(
    (process.env.HERMES_PVE_PROBE_TIMING_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter((host) => /^[a-z][a-z0-9-]{0,31}$/.test(host))
      .slice(0, 16),
  );
  const timingStartedAt = timingHosts.size ? new Date().toISOString() : undefined;

  const observedAt = new Date().toISOString();
  const results: InstanceHealthProbeResult[] = [];
  for (const batch of chunk(probable, PROBE_BATCH_SIZE)) {
    const batchResults = await Promise.all(
      batch.map((row): Promise<InstanceHealthProbeResult> => {
        const configIssue = getHetznerGatewayConfigIssue(row);
        if (configIssue) {
          return Promise.resolve({
            instanceId: row.id,
            gatewayUrl: row.gateway_url,
            status: null,
            ok: false,
            durationMs: 0,
            errorName: "GatewayConfigurationError",
            errorMessage: `Hetzner gateway_url must use ${configIssue.expectedGatewayUrl}`,
            expectedGatewayUrl: configIssue.expectedGatewayUrl,
          } satisfies InstanceHealthProbeResult);
        }
        return probeInstanceGateway({ instanceId: row.id, gatewayUrl: row.gateway_url });
      }),
    );
    results.push(...batchResults);
  }

  let hostTiming: HostHealthTiming | undefined;
  if (timingStartedAt) {
    const endedAt = new Date().toISOString();
    const hosts = new Map<string, HostHealthTiming["hosts"][number]>();
    for (const [index, result] of results.entries()) {
      const row = probable[index];
      const host = row.proxmox_node;
      if (row.infrastructure_provider !== "proxmox" || !host || !timingHosts.has(host) || result.expectedGatewayUrl) continue;
      const entry = hosts.get(host) ?? {
        host, probes: 0, failures: 0, reachableBuckets: Array<number>(HOST_TIMING_UPPER_MS.length + 1).fill(0),
      };
      entry.probes++;
      if (!result.ok) {
        entry.failures++;
      } else {
        const bucket = HOST_TIMING_UPPER_MS.findIndex((upper) => result.durationMs <= upper);
        entry.reachableBuckets[bucket < 0 ? HOST_TIMING_UPPER_MS.length : bucket]++;
      }
      hosts.set(host, entry);
    }
    hostTiming = {
      version: 1,
      startedAt: timingStartedAt,
      endedAt,
      upperBoundsMs: HOST_TIMING_UPPER_MS,
      hosts: [...hosts.values()].filter((entry) => entry.probes >= 3),
    };
  }

  let failed = 0;
  let recoveredViaFallback = 0;
  let suppressedPendingFailures = 0;
  const healthyInstanceIds = new Set<string>();
  for (let i = 0; i < results.length; i += 1) {
    if (results[i].ok) healthyInstanceIds.add(probable[i].id);
  }

  const indexedResults = results.map((result, index) => ({ result, index }));
  for (const batch of chunk(indexedResults, PROBE_BATCH_SIZE)) {
    await Promise.all(
      batch.map(async ({ result, index }) => {
        if (result.ok) return;
        const row = probable[index];

        if (result.tlsWedged) {
          failed += 1;
          await reportOpsEvent({
            source: "synthetic.tls-wedged",
            severity: "fatal",
            title: `Caddy TLS wedged on ${result.gatewayUrl} — h2 fails, h1.1 works`,
            message:
              `HTTP/2 probe to ${result.gatewayUrl}/health failed with a TLS/protocol ` +
              `error, but the same request over HTTP/1.1 succeeded. Browsers negotiate ` +
              `h2 by default and cannot reach this agent. Recovery: SSH to the Proxmox ` +
              `host and run 'systemctl stop caddy && sleep 2 && systemctl start caddy'. ` +
              `The exact h2 error + h1.1 status are in this event's metadata.`,
            instanceId: row.id,
            userId: row.user_id,
            metadata: {
              failureOwner: "hypervisor",
              failurePhase: "network",
              failureType: "caddy_tls_wedged",
              recoveryAction: "restart_gateway",
              gatewayUrl: result.gatewayUrl,
              h2ErrorName: result.errorName,
              h2ErrorMessage: result.errorMessage,
              h11Status: result.status,
              backend: row.backend,
              durationMs: result.durationMs,
            },
          });
          return;
        }

        if (result.expectedGatewayUrl) {
          failed += 1;
          await reportOpsEvent({
            source: "synthetic.gateway-config",
            severity: "fatal",
            title: `Hetzner gateway URL is not canonical: ${result.gatewayUrl}`,
            message:
              `Hetzner instance ${row.id} has gateway_url=${result.gatewayUrl}, ` +
              `but Hetzner gateways must use ${result.expectedGatewayUrl}. ` +
              `Custom hermesos.cloud hostnames do not self-create DNS records and ` +
              `will fail before reaching the instance. Recovery: update gateway_url ` +
              `and the instance Caddy site label to ${result.expectedGatewayUrl}.`,
            instanceId: row.id,
            userId: row.user_id,
            metadata: {
              failureOwner: "control-plane",
              failurePhase: "routing",
              failureType: "hetzner_gateway_url_not_sslip",
              recoveryAction: "canonicalize_gateway_url",
              gatewayUrl: result.gatewayUrl,
              expectedGatewayUrl: result.expectedGatewayUrl,
              hetznerServerId: row.hetzner_server_id ?? null,
              ipv4Address: row.ipv4_address ?? null,
              backend: row.backend,
            },
          });
          return;
        }

        if (
          result.tlsError &&
          row.infrastructure_provider === "proxmox" &&
          hasHostnameSuffix(result.gatewayUrl, ".agents.hermesos.cloud")
        ) {
          failed += 1;
          await reportOpsEvent({
            source: "synthetic.gateway-route",
            severity: "fatal",
            title: `Proxmox gateway route or certificate missing: ${result.gatewayUrl}`,
            message:
              `TLS failed before ${result.gatewayUrl}/health returned an HTTP response. ` +
              `For Proxmox agents.hermesos.cloud gateways this usually means the host Caddy ` +
              `does not have a current site route/certificate for the DB gateway_url. ` +
              `Recovery: rebuild the per-instance Caddy route for VM ${row.proxmox_vmid ?? "<unknown>"}, ` +
              `validate Caddy, reload it, and re-probe the gateway.`,
            instanceId: row.id,
            userId: row.user_id,
            metadata: {
              failureOwner: "hypervisor",
              failurePhase: "routing",
              failureType: "proxmox_caddy_route_or_cert_missing",
              recoveryAction: "rebuild_caddy_route",
              gatewayUrl: result.gatewayUrl,
              proxmoxVmid: row.proxmox_vmid ?? null,
              backend: row.backend,
              durationMs: result.durationMs,
              errorName: result.errorName,
              errorMessage: result.errorMessage,
            },
          });
          return;
        }

        if (result.status === null) {
          const reachable = await confirmReachableViaRecoverySet(row);
          if (reachable) {
            recoveredViaFallback += 1;
            healthyInstanceIds.add(row.id);
            log.info("instance-health-sweep generic failure rescued by fallback URL", {
              source: "probe-instance-health",
              failureType: "instance_health_fallback_reachable",
              instanceId: row.id,
              userId: row.user_id,
              gatewayUrl: result.gatewayUrl,
            });
            return;
          }
        }

        failed += 1;

        const consecutiveFailures = await bumpProbeFailureCounter(db, row.id);
        if (consecutiveFailures < HEALTH_FAILURE_OPEN_THRESHOLD) {
          suppressedPendingFailures += 1;
          log.info("instance-health-sweep failure below open threshold — not yet opening event", {
            source: "probe-instance-health",
            failureType: "instance_health_failure_pending",
            instanceId: row.id,
            userId: row.user_id,
            gatewayUrl: result.gatewayUrl,
            consecutiveFailures,
          });
          return;
        }

        await reportOpsEvent({
          source: "synthetic.instance-health",
          severity: "error",
          title: `Instance gateway unhealthy: ${result.gatewayUrl}`,
          message: result.errorMessage
            ? `Probe to ${result.gatewayUrl}/health failed: ${result.errorName}: ${result.errorMessage}`
            : `Probe to ${result.gatewayUrl}/health returned ${result.status}`,
          instanceId: row.id,
          userId: row.user_id,
          metadata: {
            failureOwner: "runtime",
            failurePhase: "runtime",
            failureType: "instance_gateway_unhealthy",
            recoveryAction: "repair_runtime",
            gatewayUrl: result.gatewayUrl,
            status: result.status,
            backend: row.backend,
            durationMs: result.durationMs,
            errorName: result.errorName,
            consecutiveFailures,
          },
        });
      }),
    );
  }

  await emitProxmoxHostWedgeEvents(probable, results);

  const archivedHealthy = await archiveHealthyInstanceEvents(db, [...healthyInstanceIds]);

  const archivedActionFailures = await archiveResolvedActionFailureEvents(db, [
    ...healthyInstanceIds,
  ]);

  await resetHealthyProbeFailureCounters(db, [...healthyInstanceIds]);

  await resetHealthyAutoRestartAttempts(db, [...healthyInstanceIds]);

  let healthObservationFailures = 0;
  for (const batch of chunk(probable, ARCHIVE_ID_CHUNK_SIZE)) {
    const { error: observationError } = await db.rpc("record_computer_health_observations", {
      p_observed_at: observedAt,
      p_observations: batch.map((row) => ({
        instance_id: row.id,
        lifecycle_at: row.last_lifecycle_transition_at ?? null,
        healthy: healthyInstanceIds.has(row.id),
      })),
    });
    if (observationError) {
      healthObservationFailures += batch.length;
      log.warn("Computer health observations were not persisted", {
        source: "probe-instance-health",
        failureType: "computer_health_observation_write_failed",
        errorCode: observationError.code,
      });
    }
  }

  const backendLaneViolators =
    process.env.HERMES_BACKEND_LANE_GUARD === "off"
      ? []
      : probable.filter(
          (row) =>
            !isWebfreeBackend(row.backend) &&
            row.infrastructure_provider === "proxmox" &&
            (row.product_surface ?? "hermesos") !== "workspace_cloud" &&
            (row.lifecycle_state ?? "active") === "active" &&
            !row.deleted_at &&
            !row.scheduled_deletion_at,
        );
  const backendLaneViolations = backendLaneViolators.length;
  if (backendLaneViolations > 0) {
    await reportOpsEvent({
      source: "instance-health-sweep",
      severity: "fatal",
      title: "Instances on a non-webfree backend (no public dashboard shell)",
      message:
        `One or more running Proxmox instances are on a NON-webfree backend ` +
        `(expected webui or gateway); their dashboards 404 in the workspace iframe ` +
        `(no public /webchat or /dash shell). A deploy path regressed the default ` +
        `backend or a backend branch point — see the 2026-06-15 webfree-backend ` +
        `incident. Count + sample instance ids are in this event's metadata.`,
      metadata: {
        failureType: "instance_backend_not_webfree",
        count: backendLaneViolations,
        sampleInstanceIds: backendLaneViolators.slice(0, 25).map((r) => r.id),
      },
    });
  }

  const clockSkewViolators =
    process.env.HERMES_CLOCK_SKEW_GUARD === "off"
      ? []
      : results.filter(
          (r) =>
            typeof r.clockSkewMs === "number" &&
            Math.abs(r.clockSkewMs) > CLOCK_SKEW_ALERT_MS,
        );
  if (clockSkewViolators.length > 0) {
    const worst = clockSkewViolators.reduce((a, b) =>
      Math.abs(b.clockSkewMs as number) > Math.abs(a.clockSkewMs as number) ? b : a,
    );
    await reportOpsEvent({
      source: "instance-health-sweep",
      severity: "fatal",
      title: "Instances with host clock skew (webui login handoff at risk)",
      message:
        `One or more running instances report an HTTP Date more than ` +
        `${Math.round(CLOCK_SKEW_ALERT_MS / 1000)}s off our NTP-correct clock. A box whose ` +
        `clock drifts past the webui-login token window serves a blank chat (the 30s login ` +
        `token expires on arrival -> 401) while /health stays 200. Usually a Proxmox host ` +
        `whose chrony is stuck on the unreachable 2.debian.pool default and free-running — ` +
        `repoint at reachable NTP and step the guests. ` +
        `Count, worst skew, and sample instance ids are in this event's metadata.`,
      metadata: {
        failureType: "instance_clock_skew",
        count: clockSkewViolators.length,
        thresholdMs: CLOCK_SKEW_ALERT_MS,
        worstSkewMs: worst.clockSkewMs,
        worstInstanceId: worst.instanceId,
        sampleInstanceIds: clockSkewViolators.slice(0, 25).map((r) => r.instanceId),
      },
    });
  }

  return {
    probed: probable.length,
    failed,
    recoveredViaFallback,
    suppressedPendingFailures,
    skippedPaused,
    archivedHealthy,
    archivedActionFailures,
    backendLaneViolations,
    ...(healthObservationFailures ? { healthObservationFailures } : {}),
    results,
    ...(hostTiming ? { hostTiming } : {}),
  };
}

// Cloudflare 520–527 are the "I tried to reach origin and couldn't" range.
// 521 specifically = "Web server is down" — Cloudflare's edge could not
// open a TCP connection to the origin. When several instances on the same
// Proxmox host return one of these in the same probe run, the host (or
// its Caddy) is the common factor, not any individual VM. The h1.1
// fallback above can't catch this because Cloudflare absorbs the wedge
// and serves a clean 521 response — from the probe's POV that's a
// successful HTTP response, just with a bad status.
const CLOUDFLARE_ORIGIN_UNREACHABLE_STATUSES = new Set([520, 521, 522, 523, 524, 525, 526, 527]);

const HOST_WEDGE_MIN_INSTANCES = 2;

async function emitProxmoxHostWedgeEvents(
  probable: ReadonlyArray<InstanceHealthProbeRow & { gateway_url: string }>,
  results: ReadonlyArray<InstanceHealthProbeResult>,
): Promise<void> {
  const wedgesByNode = new Map<
    string,
    Array<{ instanceId: string; gatewayUrl: string; status: number | null }>
  >();

  for (let i = 0; i < results.length; i += 1) {
    const result = results[i];
    if (result.ok) continue;
    const row = probable[i];
    if (row.infrastructure_provider !== "proxmox") continue;
    const node = row.proxmox_node?.trim();
    if (!node) continue;
    const status = typeof result.status === "number" ? result.status : null;
    if (status === null || !CLOUDFLARE_ORIGIN_UNREACHABLE_STATUSES.has(status)) continue;

    const bucket = wedgesByNode.get(node) ?? [];
    bucket.push({ instanceId: row.id, gatewayUrl: result.gatewayUrl, status });
    wedgesByNode.set(node, bucket);
  }

  for (const [node, affected] of wedgesByNode) {
    if (affected.length < HOST_WEDGE_MIN_INSTANCES) continue;

    const statusCounts = affected.reduce<Record<string, number>>((acc, item) => {
      const key = String(item.status);
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {});

    await reportOpsEvent({
      source: "synthetic.proxmox-host-wedged",
      severity: "fatal",
      title: `Proxmox host ${node}: multiple gateways unreachable from Cloudflare`,
      message:
        `Multiple instances on Proxmox node ${node} returned Cloudflare "origin ` +
        `unreachable" codes (520–527) in a single probe run. The shared factor is the ` +
        `host, not any individual VM — most often Caddy on the host has wedged or ` +
        `stopped listening on the origin port. Recovery: SSH to ${node} and run ` +
        `'systemctl restart caddy' (see RUNBOOK). Affected count + per-status ` +
        `breakdown + instance ids are in this event's metadata.`,
      metadata: {
        failureOwner: "hypervisor",
        failurePhase: "network",
        failureType: "proxmox_host_origin_unreachable",
        recoveryAction: "restart_host_caddy",
        proxmoxNode: node,
        affectedInstanceCount: affected.length,
        affectedInstanceIds: affected.map((a) => a.instanceId),
        statusCounts,
      },
    });
  }
}
