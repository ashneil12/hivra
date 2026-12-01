import {
  isCatalogAppId,
  UNIVERSAL_CATALOG_MANIFESTS,
  type CatalogAppManifest,
} from "@/lib/hivra/catalog-manifests";
import { hasCurrentCatalogCertification } from "@/lib/hivra/catalog-manifests/certification";
import { supabaseAdmin } from "@/lib/supabase";

export const CATALOG_HEALTH_WINDOWS = ["24h", "7d", "30d"] as const;
export type CatalogHealthWindow = (typeof CATALOG_HEALTH_WINDOWS)[number];

const WINDOW_MS: Record<CatalogHealthWindow, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

export const STUCK_PROVISIONING_MS = 15 * 60 * 1000;

export function parseCatalogHealthWindow(raw: unknown): CatalogHealthWindow {
  if (typeof raw === "string" && (CATALOG_HEALTH_WINDOWS as readonly string[]).includes(raw)) {
    return raw as CatalogHealthWindow;
  }
  return "7d";
}

export interface CatalogHealthAgentRow {
  id: string;
  type: string;
  name: string | null;
  status: string | null;
  error: string | null;
  proxmox_host: string | null;
  created_at: string;
  provisioned_at: string | null;
  operation_kind?: string | null;
}

export interface CatalogHealthOpsEventRow {
  id: string;
  source: string;
  severity: string;
  title: string;
  message: string;
  instance_id: string | null;
  metadata: Record<string, unknown> | null;
  last_seen_at: string;
  occurrence_count: number;
}

export type CatalogCertificationStatus = "certified" | "uncertified" | "github-byo";

export interface CatalogAppHealthRow {
  appId: string;
  name: string;
  category: "agent" | "app" | "github-byo";
  certificationStatus: CatalogCertificationStatus;
  attempts: number;
  succeeded: number;
  failed: number;
  stuck: number;
  inProgress: number;
  passRatePct: number | null;
  medianBootSeconds: number | null;
  lastError: string | null;
  lastFailureAt: string | null;
  hosts: string[];
  opsErrorCount: number;
}

export interface CatalogRecentFailure {
  id: string;
  appId: string;
  name: string;
  kind: "agent-error" | "stuck-provisioning" | "ops-event";
  error: string;
  host: string | null;
  occurredAt: string;
  agentId: string | null;
  githubRepo: string | null;
}

export interface CatalogHealthSummary {
  registeredCount: number;
  certifiedCount: number;
  uncertifiedCount: number;
  totalLaunches: number;
  succeededLaunches: number;
  failedLaunches: number;
  stuckLaunches: number;
  inProgressLaunches: number;
  overallPassRatePct: number | null;
  failingAppCount: number;
  githubByoLaunches: number;
  githubByoFailed: number;
  opsFailureEvents: number;
}

export interface CatalogHealthReport {
  window: CatalogHealthWindow;
  sinceIso: string;
  generatedAt: string;
  summary: CatalogHealthSummary;
  failingApps: CatalogAppHealthRow[];
  recentFailures: CatalogRecentFailure[];
  apps: CatalogAppHealthRow[];
}

function isCatalogOrByoType(type: string | null | undefined, manifestIds: ReadonlySet<string>): boolean {
  if (!type) return false;
  return type === "github-app" || manifestIds.has(type) || isCatalogAppId(type);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Math.round(raw);
}

function sanitizeErrorText(text: string | null | undefined): string {
  const cleaned = (text ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Launch failed without a recorded message.";
  return cleaned.length <= 280 ? cleaned : `${cleaned.slice(0, 277)}...`;
}

function extractAgentTypeFromEvent(event: CatalogHealthOpsEventRow): string | null {
  const meta = event.metadata;
  if (!meta) return null;
  for (const key of ["agentType", "appId", "app_id", "type"]) {
    const val = meta[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

function extractStringMeta(meta: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!meta) return null;
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return null;
}

export function buildCatalogHealthReport(input: {
  window: CatalogHealthWindow;
  agents: readonly CatalogHealthAgentRow[];
  opsEvents: readonly CatalogHealthOpsEventRow[];
  manifests?: readonly CatalogAppManifest[];
  certifiedIds?: ReadonlySet<string>;
  nowMs?: number;
}): CatalogHealthReport {
  const nowMs = input.nowMs ?? Date.now();
  const sinceMs = nowMs - WINDOW_MS[input.window];
  const sinceIso = new Date(sinceMs).toISOString();
  const manifests = input.manifests ?? UNIVERSAL_CATALOG_MANIFESTS;
  const manifestById = new Map<string, CatalogAppManifest>(manifests.map((m) => [m.id, m]));
  const manifestIds = new Set<string>(manifestById.keys());
  const certifiedIds = input.certifiedIds ?? new Set<string>(
    manifests.filter((m) => hasCurrentCatalogCertification(m)).map((m) => m.id),
  );

  type Accumulator = {
    row: CatalogAppHealthRow;
    bootSeconds: number[];
    hostSet: Set<string>;
  };

  const accById = new Map<string, Accumulator>();

  const ensureAcc = (appId: string): Accumulator => {
    const existing = accById.get(appId);
    if (existing) return existing;
    const manifest = manifestById.get(appId);
    const isByo = appId === "github-app";
    const certificationStatus: CatalogCertificationStatus = isByo
      ? "github-byo"
      : certifiedIds.has(appId)
        ? "certified"
        : "uncertified";
    const created: Accumulator = {
      row: {
        appId,
        name: isByo ? "GitHub Link Deploy" : (manifest?.name ?? appId),
        category: isByo ? "github-byo" : (manifest?.category ?? "app"),
        certificationStatus,
        attempts: 0,
        succeeded: 0,
        failed: 0,
        stuck: 0,
        inProgress: 0,
        passRatePct: null,
        medianBootSeconds: null,
        lastError: null,
        lastFailureAt: null,
        hosts: [],
        opsErrorCount: 0,
      },
      bootSeconds: [],
      hostSet: new Set<string>(),
    };
    accById.set(appId, created);
    return created;
  };

  // Pre-seed every registered manifest + github-app so the matrix is complete.
  ensureAcc("github-app");
  for (const manifest of manifests) {
    ensureAcc(manifest.id);
  }

  const recentFailures: CatalogRecentFailure[] = [];

  for (const agent of input.agents) {
    if (!isCatalogOrByoType(agent.type, manifestIds)) continue;
    const createdMs = Date.parse(agent.created_at);
    if (Number.isFinite(createdMs) && createdMs < sinceMs) continue;

    const acc = ensureAcc(agent.type);
    acc.row.attempts += 1;
    if (agent.proxmox_host) acc.hostSet.add(agent.proxmox_host);

    const status = (agent.status ?? "").toLowerCase();
    const isError = status === "error";
    const isProvisioning = status === "provisioning";
    const isStuck = isProvisioning && Number.isFinite(createdMs) && nowMs - createdMs > STUCK_PROVISIONING_MS;

    if (isError) {
      acc.row.failed += 1;
      const errText = sanitizeErrorText(agent.error);
      if (!acc.row.lastFailureAt || agent.created_at > acc.row.lastFailureAt) {
        acc.row.lastFailureAt = agent.created_at;
        acc.row.lastError = errText;
      }
      recentFailures.push({
        id: `agent-${agent.id}`,
        appId: agent.type,
        name: agent.name || acc.row.name,
        kind: "agent-error",
        error: errText,
        host: agent.proxmox_host,
        occurredAt: agent.created_at,
        agentId: agent.id,
        githubRepo: null,
      });
    } else if (isStuck) {
      acc.row.stuck += 1;
      const ageMin = Math.round((nowMs - createdMs) / 60_000);
      const errText = agent.error
        ? sanitizeErrorText(agent.error)
        : `Stuck in provisioning for ${ageMin} minutes.`;
      if (!acc.row.lastFailureAt || agent.created_at > acc.row.lastFailureAt) {
        acc.row.lastFailureAt = agent.created_at;
        acc.row.lastError = errText;
      }
      recentFailures.push({
        id: `stuck-${agent.id}`,
        appId: agent.type,
        name: agent.name || acc.row.name,
        kind: "stuck-provisioning",
        error: errText,
        host: agent.proxmox_host,
        occurredAt: agent.created_at,
        agentId: agent.id,
        githubRepo: null,
      });
    } else if (isProvisioning) {
      acc.row.inProgress += 1;
    } else {
      acc.row.succeeded += 1;
      if (agent.provisioned_at && Number.isFinite(createdMs)) {
        const provMs = Date.parse(agent.provisioned_at);
        if (Number.isFinite(provMs) && provMs >= createdMs) {
          acc.bootSeconds.push((provMs - createdMs) / 1000);
        }
      }
    }
  }

  let opsFailureEvents = 0;
  for (const event of input.opsEvents) {
    const seenMs = Date.parse(event.last_seen_at);
    if (Number.isFinite(seenMs) && seenMs < sinceMs) continue;
    if (event.severity !== "error" && event.severity !== "fatal") continue;

    const appType = extractAgentTypeFromEvent(event);
    const taggedCatalog = event.metadata?.catalogFailure === true || event.source === "hivra/catalog-launch";
    if (!taggedCatalog && !isCatalogOrByoType(appType, manifestIds)) continue;

    const appId = appType && isCatalogOrByoType(appType, manifestIds) ? appType : "github-app";
    const acc = ensureAcc(appId);
    const count = Math.max(1, Number(event.occurrence_count) || 1);
    acc.row.opsErrorCount += count;
    opsFailureEvents += count;

    const host = extractStringMeta(event.metadata, ["proxmoxHost", "host", "targetId", "stickyHost"]);
    if (host) acc.hostSet.add(host);
    const githubRepo = extractStringMeta(event.metadata, ["githubRepo", "repoFullName"]);
    const errText = sanitizeErrorText(`${event.title}: ${event.message}`);
    if (!acc.row.lastFailureAt || event.last_seen_at > acc.row.lastFailureAt) {
      acc.row.lastFailureAt = event.last_seen_at;
      acc.row.lastError = errText;
    }

    recentFailures.push({
      id: `ops-${event.id}`,
      appId,
      name: acc.row.name,
      kind: "ops-event",
      error: errText,
      host,
      occurredAt: event.last_seen_at,
      agentId: event.instance_id,
      githubRepo,
    });
  }

  const apps: CatalogAppHealthRow[] = [];
  for (const acc of accById.values()) {
    const finished = acc.row.succeeded + acc.row.failed + acc.row.stuck;
    acc.row.passRatePct = finished > 0 ? Math.round((acc.row.succeeded / finished) * 100) : null;
    acc.row.medianBootSeconds = median(acc.bootSeconds);
    acc.row.hosts = [...acc.hostSet].sort();
    apps.push(acc.row);
  }

  const failingApps = apps
    .filter((row) => row.failed > 0 || row.stuck > 0 || row.opsErrorCount > 0)
    .sort((a, b) => {
      const scoreDiff = (b.failed + b.stuck + b.opsErrorCount) - (a.failed + a.stuck + a.opsErrorCount);
      if (scoreDiff !== 0) return scoreDiff;
      const rateA = a.passRatePct ?? 101;
      const rateB = b.passRatePct ?? 101;
      if (rateA !== rateB) return rateA - rateB;
      return a.name.localeCompare(b.name);
    });

  recentFailures.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

  let totalLaunches = 0;
  let succeededLaunches = 0;
  let failedLaunches = 0;
  let stuckLaunches = 0;
  let inProgressLaunches = 0;
  for (const row of apps) {
    totalLaunches += row.attempts;
    succeededLaunches += row.succeeded;
    failedLaunches += row.failed;
    stuckLaunches += row.stuck;
    inProgressLaunches += row.inProgress;
  }
  const finishedTotal = succeededLaunches + failedLaunches + stuckLaunches;
  const githubRow = accById.get("github-app")?.row;

  const certifiedCount = manifests.filter((m) => certifiedIds.has(m.id)).length;
  const summary: CatalogHealthSummary = {
    registeredCount: manifests.length,
    certifiedCount,
    uncertifiedCount: Math.max(0, manifests.length - certifiedCount),
    totalLaunches,
    succeededLaunches,
    failedLaunches,
    stuckLaunches,
    inProgressLaunches,
    overallPassRatePct: finishedTotal > 0 ? Math.round((succeededLaunches / finishedTotal) * 100) : null,
    failingAppCount: failingApps.length,
    githubByoLaunches: githubRow?.attempts ?? 0,
    githubByoFailed: (githubRow?.failed ?? 0) + (githubRow?.stuck ?? 0),
    opsFailureEvents,
  };

  return {
    window: input.window,
    sinceIso,
    generatedAt: new Date(nowMs).toISOString(),
    summary,
    failingApps,
    recentFailures: recentFailures.slice(0, 100),
    apps,
  };
}

export async function fetchCatalogHealthReport(
  window: CatalogHealthWindow,
): Promise<{ report: CatalogHealthReport | null; error: string | null }> {
  if (!supabaseAdmin) {
    return { report: null, error: "Supabase admin client is not configured." };
  }
  const nowMs = Date.now();
  const sinceIso = new Date(nowMs - WINDOW_MS[window]).toISOString();

  const [agentsRes, opsRes] = await Promise.all([
    supabaseAdmin
      .from("hivra_agents")
      .select("id,type,name,status,error,proxmox_host,created_at,provisioned_at,operation_kind")
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(5000),
    supabaseAdmin
      .from("ops_events")
      .select("id,source,severity,title,message,instance_id,metadata,last_seen_at,occurrence_count")
      .in("source", ["hivra/agents", "hivra/catalog-launch"])
      .in("severity", ["error", "fatal"])
      .gte("last_seen_at", sinceIso)
      .order("last_seen_at", { ascending: false })
      .limit(1000),
  ]);

  if (agentsRes.error) {
    return { report: null, error: `Failed to load launch rows: ${agentsRes.error.message}` };
  }
  if (opsRes.error) {
    return { report: null, error: `Failed to load ops events: ${opsRes.error.message}` };
  }

  const report = buildCatalogHealthReport({
    window,
    agents: (agentsRes.data ?? []) as CatalogHealthAgentRow[],
    opsEvents: (opsRes.data ?? []) as CatalogHealthOpsEventRow[],
    nowMs,
  });
  return { report, error: null };
}
