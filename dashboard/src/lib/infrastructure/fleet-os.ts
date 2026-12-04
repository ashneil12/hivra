import "server-only";

import { z } from "zod";
import { decryptSecret, encryptSecret } from "@/lib/crypto";

import {
  cancelQueuedLanHostCommand,
  getLanHostCommandById,
  listLanHostNodes,
  queueLanHostCommand,
  type LanHostCommandSummary,
  type LanHostNodeSummary,
} from "@/lib/infrastructure/lan-hosts";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,46}$/;
const SECRET_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// Static compile-time provider origins so user input can never control outbound fetch URLs (SSRF-safe).
const STATIC_MODEL_PROVIDER_URLS = {
  openai: "https://api.openai.com/v1/chat/completions",
  anthropic: "https://api.anthropic.com/v1/messages",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
} as const;

export function isValidUuid(id: string): boolean {
  return UUID_REGEX.test(id);
}

export class FleetHttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "FleetHttpError";
    this.statusCode = statusCode;
  }
}

export function formatSecretPreview(value: string): string {
  const trimmed = String(value || "");
  if (trimmed.length < 16) {
    return "••••";
  }
  return `••••${trimmed.slice(-4)}`;
}

export function isValidRemotePeerTarget(target: string): boolean {
  if (!target || target.startsWith("-") || /[\0\r\n\s]/.test(target)) {
    return false;
  }
  if (/^(?:ssh|docker):\/\/[A-Za-z0-9._@:-]+\/.+/.test(target)) {
    return true;
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:.+/.test(target)) {
    return true;
  }
  // Hostname:path (host >= 2 chars so Windows drive letters like C:\ are never treated as remote peers).
  if (/^[A-Za-z0-9][A-Za-z0-9._-]+:.+/.test(target)) {
    return true;
  }
  return false;
}

export function isSafeHttpProxyPath(rawPath: string): boolean {
  if (!rawPath || !rawPath.startsWith("/") || rawPath.length > 2048) {
    return false;
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) {
      return false;
    }
  }
  return true;
}

async function assertOwnedHostIds(userId: string, hostIds: Array<string | null | undefined>): Promise<void> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const uniqueIds = Array.from(new Set(hostIds.filter((id): id is string => typeof id === "string" && id.length > 0)));
  if (uniqueIds.length === 0) return;

  const { data, error } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id")
    .eq("user_id", userId)
    .neq("status", "revoked")
    .in("id", uniqueIds);

  if (error) {
    throw new Error(`Failed to verify host ownership: ${error.message}`);
  }
  const foundIds = new Set((data ?? []).map((row) => String((row as { id: unknown }).id)));
  for (const id of uniqueIds) {
    if (!foundIds.has(id)) {
      throw new FleetHttpError(404, "Referenced host node not found.");
    }
  }
}

function isUniqueConstraintViolation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === "23505" || String(error.message || "").toLowerCase().includes("duplicate key");
}

// ============================================================================
// Pillar 1: Shared Projects (Mutagen Sync across fleet computers)
// ============================================================================

export const FleetProjectPeerSchema = z
  .object({
    hostId: z.string().uuid().optional(),
    target: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine(
        isValidRemotePeerTarget,
        "Peer target must use a remote transport (user@host:/path, ssh://..., or docker://...).",
      ),
    label: z.string().trim().max(80).optional(),
  })
  .strict();

export const FleetProjectCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    slug: z.string().trim().toLowerCase().regex(SLUG_REGEX, "Slug must be 2–47 lowercase letters, digits, or hyphens."),
    alphaHostId: z.string().uuid(),
    alphaPath: z.string().trim().min(1).max(512).refine((v) => !v.startsWith("-") && !/[\0\r\n]/.test(v), "Invalid alphaPath."),
    peerTargets: z.array(FleetProjectPeerSchema).max(16).default([]),
    ignorePatterns: z.array(z.string().trim().min(1).max(120)).max(24).default(["node_modules", ".git/index.lock", ".next", "target"]),
    syncMode: z.enum(["two-way-safe", "two-way-resolved", "one-way-replica"]).default("two-way-safe"),
  })
  .strict();

export const FleetProjectActionSchema = z
  .object({
    action: z.enum(["sync_now", "status", "pause", "resume", "terminate"]),
  })
  .strict();

export interface FleetProjectSummary {
  id: string;
  name: string;
  slug: string;
  alphaHostId: string;
  alphaPath: string;
  peerTargets: Array<z.infer<typeof FleetProjectPeerSchema>>;
  ignorePatterns: string[];
  syncMode: "two-way-safe" | "two-way-resolved" | "one-way-replica";
  status: "active" | "paused" | "conflict" | "error";
  lastSyncedAt: string | null;
  syncTelemetry: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

function mapProjectRow(row: Record<string, unknown>): FleetProjectSummary {
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    alphaHostId: String(row.alpha_host_id),
    alphaPath: String(row.alpha_path),
    peerTargets: Array.isArray(row.peer_targets) ? (row.peer_targets as FleetProjectSummary["peerTargets"]) : [],
    ignorePatterns: Array.isArray(row.ignore_patterns) ? row.ignore_patterns.map(String) : [],
    syncMode: (String(row.sync_mode || "two-way-safe") as FleetProjectSummary["syncMode"]),
    status: (String(row.status || "active") as FleetProjectSummary["status"]),
    lastSyncedAt: row.last_synced_at ? String(row.last_synced_at) : null,
    syncTelemetry: row.sync_telemetry && typeof row.sync_telemetry === "object" ? (row.sync_telemetry as Record<string, unknown>) : {},
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function listFleetProjects(userId: string): Promise<FleetProjectSummary[]> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_projects")
    .select("*")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(50);
  if (error) throw new Error(`Failed to list shared projects: ${error.message}`);
  return (data ?? []).map((r) => mapProjectRow(r as Record<string, unknown>));
}

export async function createFleetProject(
  userId: string,
  input: z.infer<typeof FleetProjectCreateSchema>,
): Promise<FleetProjectSummary> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  await assertOwnedHostIds(userId, [input.alphaHostId, ...input.peerTargets.map((p) => p.hostId)]);
  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_projects")
    .insert({
      user_id: userId,
      name: input.name,
      slug: input.slug,
      alpha_host_id: input.alphaHostId,
      alpha_path: input.alphaPath,
      peer_targets: input.peerTargets,
      ignore_patterns: input.ignorePatterns,
      sync_mode: input.syncMode,
      status: "active",
      updated_at: nowIso,
    })
    .select("*")
    .single();
  if (error || !data) {
    if (isUniqueConstraintViolation(error)) {
      throw new FleetHttpError(409, "A shared project with this slug already exists.");
    }
    throw new Error(`Failed to create shared project: ${error?.message ?? "unknown"}`);
  }
  return mapProjectRow(data as Record<string, unknown>);
}

export async function deleteFleetProject(userId: string, projectId: string): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_projects")
    .delete()
    .eq("id", projectId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`Failed to delete shared project: ${error.message}`);
  return Boolean(data?.id);
}

export async function triggerFleetProjectAction(
  userId: string,
  projectId: string,
  action: z.infer<typeof FleetProjectActionSchema>["action"],
  options: { isAgentCaller?: boolean } = {},
): Promise<{ project: FleetProjectSummary; queuedCommands: LanHostCommandSummary[] } | null> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data: row, error } = await supabaseAdmin
    .from("hivra_fleet_projects")
    .select("*")
    .eq("id", projectId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load project: ${error.message}`);
  if (!row) return null;

  const project = mapProjectRow(row as Record<string, unknown>);
  const queuedCommands: LanHostCommandSummary[] = [];

  if (action === "sync_now") {
    const targets = project.peerTargets.length > 0 ? project.peerTargets : [];
    if (targets.length === 0) {
      throw new Error("Add at least one peer target before starting Mutagen sync.");
    }
    for (let i = 0; i < targets.length; i += 1) {
      const cmd = await queueLanHostCommand(
        userId,
        project.alphaHostId,
        {
          kind: "sync_apply",
          command: JSON.stringify({
            slug: project.slug,
            peerIndex: i,
            alphaPath: project.alphaPath,
            peerTarget: targets[i].target,
            syncMode: project.syncMode,
            ignorePatterns: project.ignorePatterns,
          }),
          timeoutSeconds: 30,
        },
        options,
      );
      queuedCommands.push(cmd);
    }
    await supabaseAdmin
      .from("hivra_fleet_projects")
      .update({ status: "active", last_synced_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", project.id)
      .eq("user_id", userId);
    project.status = "active";
  } else if (action === "status") {
    const cmd = await queueLanHostCommand(
      userId,
      project.alphaHostId,
      { kind: "sync_status", command: JSON.stringify({ slug: project.slug }), timeoutSeconds: 20 },
      options,
    );
    queuedCommands.push(cmd);
  } else {
    const kind = action === "pause" ? "sync_pause" : action === "resume" ? "sync_resume" : "sync_terminate";
    const count = Math.max(1, project.peerTargets.length);
    for (let i = 0; i < count; i += 1) {
      const cmd = await queueLanHostCommand(
        userId,
        project.alphaHostId,
        { kind, command: JSON.stringify({ slug: project.slug, peerIndex: i }), timeoutSeconds: 20 },
        options,
      );
      queuedCommands.push(cmd);
    }
    const nextStatus = action === "pause" || action === "terminate" ? "paused" : "active";
    await supabaseAdmin
      .from("hivra_fleet_projects")
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq("id", project.id)
      .eq("user_id", userId);
    project.status = nextStatus;
  }

  return { project, queuedCommands };
}

// ============================================================================
// Pillar 2: Tailnet Awareness & Authenticated Private Preview Links
// ============================================================================

export const FleetPreviewCreateSchema = z
  .object({
    hostId: z.string().uuid(),
    label: z.string().trim().min(1).max(80),
    slug: z.string().trim().toLowerCase().regex(SLUG_REGEX, "Slug must be 2–47 lowercase letters, digits, or hyphens."),
    targetPort: z.number().int().min(1).max(65535),
    accessMode: z.enum(["owner-only", "tailnet-direct"]).default("owner-only"),
  })
  .strict();

export interface FleetPreviewSummary {
  id: string;
  hostId: string;
  label: string;
  slug: string;
  targetPort: number;
  accessMode: "owner-only" | "tailnet-direct";
  enabled: boolean;
  proxyPath: string;
  tailnetDirectUrl: string | null;
  lastAccessedAt: string | null;
  createdAt: string;
}

function mapPreviewRow(row: Record<string, unknown>, hostMap?: Map<string, LanHostNodeSummary>): FleetPreviewSummary {
  const id = String(row.id);
  const hostId = String(row.host_id);
  const targetPort = Number(row.target_port);
  const host = hostMap?.get(hostId);
  const tailnet = host?.capabilities?.tailnet;
  const tailnetHost = tailnet?.active ? (tailnet.dnsName || tailnet.ipv4 || null) : null;
  return {
    id,
    hostId,
    label: String(row.label),
    slug: String(row.slug),
    targetPort,
    accessMode: String(row.access_mode || "owner-only") === "tailnet-direct" ? "tailnet-direct" : "owner-only",
    enabled: row.enabled !== false,
    proxyPath: `/api/infrastructure/fleet/previews/${id}/proxy`,
    tailnetDirectUrl: tailnetHost ? `http://${tailnetHost}:${targetPort}` : null,
    lastAccessedAt: row.last_accessed_at ? String(row.last_accessed_at) : null,
    createdAt: String(row.created_at),
  };
}

export async function listFleetPreviewLinks(userId: string): Promise<FleetPreviewSummary[]> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const [res, hosts] = await Promise.all([
    supabaseAdmin.from("hivra_fleet_preview_links").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(50),
    listLanHostNodes(userId).catch(() => [] as LanHostNodeSummary[]),
  ]);
  if (res.error) throw new Error(`Failed to list preview links: ${res.error.message}`);
  const hostMap = new Map(hosts.map((h) => [h.id, h]));
  return (res.data ?? []).map((r) => mapPreviewRow(r as Record<string, unknown>, hostMap));
}

export async function createFleetPreviewLink(
  userId: string,
  input: z.infer<typeof FleetPreviewCreateSchema>,
): Promise<FleetPreviewSummary> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  await assertOwnedHostIds(userId, [input.hostId]);
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_preview_links")
    .insert({
      user_id: userId,
      host_id: input.hostId,
      label: input.label,
      slug: input.slug,
      target_port: input.targetPort,
      access_mode: input.accessMode,
      enabled: true,
    })
    .select("*")
    .single();
  if (error || !data) {
    if (isUniqueConstraintViolation(error)) {
      throw new FleetHttpError(409, "A preview link with this slug already exists.");
    }
    throw new Error(`Failed to create preview link: ${error?.message ?? "unknown"}`);
  }
  return mapPreviewRow(data as Record<string, unknown>);
}

export async function deleteFleetPreviewLink(userId: string, previewId: string): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_preview_links")
    .delete()
    .eq("id", previewId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`Failed to delete preview link: ${error.message}`);
  return Boolean(data?.id);
}

async function waitForHostCommandResult(
  userId: string,
  hostId: string,
  commandId: string,
  waitMs = 12_000,
): Promise<LanHostCommandSummary | null> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const found = await getLanHostCommandById(userId, hostId, commandId);
    if (found && ["completed", "failed", "timed_out", "cancelled"].includes(found.status)) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  await cancelQueuedLanHostCommand(userId, hostId, commandId).catch(() => undefined);
  return null;
}

export async function proxyFleetPreviewRequest(
  userId: string,
  previewId: string,
  req: { method: "GET" | "HEAD" | "POST"; path: string; headers?: Record<string, string>; bodyBase64?: string },
  options: { isAgentCaller?: boolean } = {},
): Promise<{ statusCode: number; contentType: string; body: Buffer } | null> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data: row, error } = await supabaseAdmin
    .from("hivra_fleet_preview_links")
    .select("*")
    .eq("id", previewId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load preview link: ${error.message}`);
  if (!row || row.enabled === false) return null;

  if (!isSafeHttpProxyPath(req.path)) {
    throw new FleetHttpError(400, "Invalid preview request path.");
  }
  const queued = await queueLanHostCommand(
    userId,
    String(row.host_id),
    {
      kind: "http_proxy",
      command: JSON.stringify({
        port: Number(row.target_port),
        method: req.method,
        path: req.path,
        headers: req.headers ?? {},
        ...(req.bodyBase64 ? { bodyBase64: req.bodyBase64 } : {}),
      }),
      timeoutSeconds: 15,
    },
    options,
  );

  const done = await waitForHostCommandResult(userId, String(row.host_id), queued.id, 13_000);
  if (!done) {
    throw new FleetHttpError(504, "Host preview timed out waiting for the paired laptop to respond.");
  }
  if (done.status !== "completed" || !done.resultJson) {
    throw new FleetHttpError(502, done.stderr || "Host preview request failed.");
  }

  try {
    await supabaseAdmin
      .from("hivra_fleet_preview_links")
      .update({ last_accessed_at: new Date().toISOString() })
      .eq("id", previewId)
      .eq("user_id", userId);
  } catch {
    // Best-effort telemetry update.
  }

  const rawCode = typeof done.resultJson.statusCode === "number" ? Math.trunc(done.resultJson.statusCode) : 200;
  const statusCode = rawCode >= 200 && rawCode <= 599 ? rawCode : 502;
  return {
    statusCode,
    contentType: typeof done.resultJson.contentType === "string" ? done.resultJson.contentType : "application/octet-stream",
    body: Buffer.from(String(done.resultJson.bodyBase64 || ""), "base64"),
  };
}

// ============================================================================
// Pillar 3: Fleet Model & Subscription Gateway (Multi-Account Failover)
// ============================================================================

export const FleetModelAccountCreateSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    provider: z.enum(["openai", "anthropic", "openrouter", "ollama-host", "vllm-host"]),
    hostId: z.string().uuid().optional(),
    apiKey: z.string().trim().min(1).max(512).optional(),
    models: z.array(z.string().trim().min(1).max(120)).max(32).default([]),
    priority: z.number().int().min(1).max(1000).default(100),
  })
  .strict()
  .refine(
    (v) =>
      v.provider === "ollama-host" || v.provider === "vllm-host"
        ? Boolean(v.hostId)
        : Boolean(v.apiKey),
    "Cloud model providers require apiKey; local host providers (ollama-host, vllm-host) require hostId.",
  );

export const FleetChatCompletionRequestSchema = z.object({
  model: z.string().trim().min(1).max(120),
  messages: z
    .array(
      z.object({
        role: z.enum(["system", "user", "assistant"]),
        content: z.string().max(64_000),
      }),
    )
    .min(1)
    .max(64),
  max_tokens: z.number().int().min(1).max(16384).optional(),
  temperature: z.number().min(0).max(2).optional(),
  stream: z.boolean().optional(),
});

export interface FleetModelAccountSummary {
  id: string;
  label: string;
  provider: "openai" | "anthropic" | "openrouter" | "ollama-host" | "vllm-host";
  hostId: string | null;
  keyPreview: string | null;
  models: string[];
  priority: number;
  enabled: boolean;
  cooldownUntil: string | null;
  inCooldown: boolean;
  totalRequests: number;
  lastError: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

function mapModelAccountRow(row: Record<string, unknown>, nowMs = Date.now()): FleetModelAccountSummary {
  const cooldownUntil = row.cooldown_until ? String(row.cooldown_until) : null;
  return {
    id: String(row.id),
    label: String(row.label),
    provider: String(row.provider) as FleetModelAccountSummary["provider"],
    hostId: row.host_id ? String(row.host_id) : null,
    keyPreview: row.key_preview ? String(row.key_preview) : null,
    models: Array.isArray(row.models) ? row.models.map(String) : [],
    priority: typeof row.priority === "number" ? row.priority : 100,
    enabled: row.enabled !== false,
    cooldownUntil,
    inCooldown: Boolean(cooldownUntil && Date.parse(cooldownUntil) > nowMs),
    totalRequests: Number(row.total_requests ?? 0),
    lastError: row.last_error ? String(row.last_error) : null,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    createdAt: String(row.created_at),
  };
}

export async function listFleetModelAccounts(userId: string): Promise<FleetModelAccountSummary[]> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_model_accounts")
    .select("id,label,provider,host_id,key_preview,models,priority,enabled,cooldown_until,total_requests,last_error,last_used_at,created_at")
    .eq("user_id", userId)
    .order("priority", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(50);
  if (error) throw new Error(`Failed to list model gateway accounts: ${error.message}`);
  const nowMs = Date.now();
  return (data ?? []).map((r) => mapModelAccountRow(r as Record<string, unknown>, nowMs));
}

export async function createFleetModelAccount(
  userId: string,
  input: z.infer<typeof FleetModelAccountCreateSchema>,
): Promise<FleetModelAccountSummary> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (input.hostId) {
    await assertOwnedHostIds(userId, [input.hostId]);
  }
  const encryptedApiKey = input.apiKey ? encryptSecret(input.apiKey) : null;
  const keyPreview = input.apiKey ? formatSecretPreview(input.apiKey) : null;
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_model_accounts")
    .insert({
      user_id: userId,
      label: input.label,
      provider: input.provider,
      host_id: input.hostId ?? null,
      encrypted_api_key: encryptedApiKey,
      key_preview: keyPreview,
      models: input.models,
      priority: input.priority,
      enabled: true,
    })
    .select("id,label,provider,host_id,key_preview,models,priority,enabled,cooldown_until,total_requests,last_error,last_used_at,created_at")
    .single();
  if (error || !data) throw new Error(`Failed to add model gateway account: ${error?.message ?? "unknown"}`);
  return mapModelAccountRow(data as Record<string, unknown>);
}

export async function listFleetGatewayModels(userId: string): Promise<Array<{ id: string; object: "model"; owned_by: string }>> {
  const accounts = await listFleetModelAccounts(userId);
  const seen = new Map<string, string>();
  for (const account of accounts) {
    if (!account.enabled) continue;
    for (const model of account.models) {
      if (model && model !== "*" && !seen.has(model)) {
        seen.set(model, account.provider);
      }
    }
  }
  return Array.from(seen.entries()).map(([id, provider]) => ({
    id,
    object: "model" as const,
    owned_by: provider,
  }));
}

export async function deleteFleetModelAccount(userId: string, accountId: string): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_model_accounts")
    .delete()
    .eq("id", accountId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`Failed to delete model gateway account: ${error.message}`);
  return Boolean(data?.id);
}

export async function routeFleetChatCompletion(
  userId: string,
  request: z.infer<typeof FleetChatCompletionRequestSchema>,
  options: { fetchImpl?: typeof fetch; isAgentCaller?: boolean } = {},
): Promise<{
  completion: Record<string, unknown>;
  routedVia: { accountId: string; label: string; provider: string };
  failoverAttempts: number;
}> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (request.stream === true) {
    throw new FleetHttpError(400, "Streaming completions are not yet supported by the Fleet Model Gateway; pass stream: false.");
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_model_accounts")
    .select("*")
    .eq("user_id", userId)
    .eq("enabled", true)
    .order("priority", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(20);
  if (error) throw new Error(`Failed to load model gateway pool: ${error.message}`);

  const nowMs = Date.now();
  const rows = (data ?? []) as Array<Record<string, unknown>>;
  const matching = rows.filter((r) => {
    const models = Array.isArray(r.models) ? r.models.map(String) : [];
    const modelOk = models.length === 0 || models.includes("*") || models.includes(request.model);
    const cool = r.cooldown_until ? Date.parse(String(r.cooldown_until)) > nowMs : false;
    return modelOk && !cool;
  });

  if (matching.length === 0) {
    throw new FleetHttpError(
      503,
      "No healthy model gateway accounts available for this model (add an account or wait for cooldown).",
    );
  }

  let attempts = 0;
  let lastFailure = "All pooled model accounts failed.";

  for (const row of matching) {
    attempts += 1;
    const accountId = String(row.id);
    const label = String(row.label);
    const provider = String(row.provider) as FleetModelAccountSummary["provider"];

    try {
      let completionJson: Record<string, unknown>;
      let httpStatus = 200;

      if (provider === "ollama-host" || provider === "vllm-host") {
        const hostId = String(row.host_id || "");
        const port = provider === "ollama-host" ? 11434 : 8000;
        const bodyBase64 = Buffer.from(JSON.stringify({ ...request, stream: false }), "utf8").toString("base64");
        const queued = await queueLanHostCommand(
          userId,
          hostId,
          {
            kind: "http_proxy",
            command: JSON.stringify({
              port,
              method: "POST",
              path: "/v1/chat/completions",
              headers: { "content-type": "application/json" },
              bodyBase64,
              timeoutMs: 30_000,
            }),
            timeoutSeconds: 60,
          },
          { isAgentCaller: options.isAgentCaller },
        );
        const done = await waitForHostCommandResult(userId, hostId, queued.id, 50_000);
        if (!done || done.status !== "completed" || !done.resultJson) {
          throw new Error(done?.stderr || "Local model host did not reply in time.");
        }
        httpStatus = typeof done.resultJson.statusCode === "number" ? done.resultJson.statusCode : 502;
        const decoded = Buffer.from(String(done.resultJson.bodyBase64 || ""), "base64").toString("utf8");
        if (httpStatus === 400 || httpStatus === 404 || httpStatus === 422) {
          throw new FleetHttpError(httpStatus, `${provider} rejected request (HTTP ${httpStatus}): ${decoded.slice(0, 160)}`);
        }
        if (httpStatus < 200 || httpStatus >= 300) {
          throw new Error(`Upstream HTTP ${httpStatus}: ${decoded.slice(0, 160)}`);
        }
        try {
          completionJson = JSON.parse(decoded) as Record<string, unknown>;
        } catch {
          throw new Error(`Local model host returned non-JSON response (HTTP ${httpStatus}).`);
        }
      } else {
        const apiKey = row.encrypted_api_key ? decryptSecret(String(row.encrypted_api_key)) : "";
        if (!apiKey) throw new Error("Stored API key is missing.");
        const url = STATIC_MODEL_PROVIDER_URLS[provider];

        if (provider === "anthropic") {
          const systemMsgs = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
          const nonSystem = request.messages.filter((m) => m.role !== "system");
          if (nonSystem.length === 0) {
            throw new FleetHttpError(400, "Anthropic requires at least one non-system message.");
          }
          const res = await fetchImpl(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": apiKey,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: request.model,
              max_tokens: request.max_tokens ?? 1024,
              ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
              ...(systemMsgs ? { system: systemMsgs } : {}),
              messages: nonSystem,
            }),
            signal: AbortSignal.timeout(45_000),
          });
          httpStatus = res.status;
          if (res.status === 400 || res.status === 404 || res.status === 422) {
            throw new FleetHttpError(res.status, `Anthropic rejected request (HTTP ${res.status})`);
          }
          if (!res.ok) {
            throw new Error(`Anthropic HTTP ${res.status}`);
          }
          const body = (await res.json()) as { id?: string; model?: string; content?: Array<{ text?: string }>; usage?: Record<string, unknown> };
          const text = Array.isArray(body.content) ? body.content.map((c) => c.text || "").join("") : "";
          completionJson = {
            id: body.id || `chatcmpl-hivra-${Date.now()}`,
            object: "chat.completion",
            model: body.model || request.model,
            choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
            usage: body.usage ?? {},
          };
        } else {
          const res = await fetchImpl(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ ...request, stream: false }),
            signal: AbortSignal.timeout(45_000),
          });
          httpStatus = res.status;
          if (res.status === 400 || res.status === 404 || res.status === 422) {
            throw new FleetHttpError(res.status, `${provider} rejected request (HTTP ${res.status})`);
          }
          if (!res.ok) {
            throw new Error(`${provider} HTTP ${res.status}`);
          }
          completionJson = (await res.json()) as Record<string, unknown>;
        }
      }

      try {
        await supabaseAdmin
          .from("hivra_fleet_model_accounts")
          .update({
            total_requests: Number(row.total_requests ?? 0) + 1,
            last_used_at: new Date().toISOString(),
            last_error: null,
            cooldown_until: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", accountId)
          .eq("user_id", userId);
      } catch {
        // Best-effort telemetry update.
      }

      return {
        completion: completionJson,
        routedVia: { accountId, label, provider },
        failoverAttempts: attempts,
      };
    } catch (err) {
      if (err instanceof FleetHttpError && err.statusCode >= 400 && err.statusCode < 500) {
        // Caller-side 4xx error: do not mark a healthy account in cooldown or fail over.
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      lastFailure = `${label}: ${msg}`;
      const cooldownUntil = new Date(Date.now() + 60_000).toISOString();
      try {
        await supabaseAdmin
          .from("hivra_fleet_model_accounts")
          .update({
            cooldown_until: cooldownUntil,
            last_error: msg.slice(0, 240),
            updated_at: new Date().toISOString(),
          })
          .eq("id", accountId)
          .eq("user_id", userId);
      } catch {
        // Best-effort cooldown persistence.
      }
    }
  }

  throw new FleetHttpError(502, `All ${attempts} pooled model account(s) failed (${lastFailure}).`);
}

// ============================================================================
// Pillar 4: Fleet Secrets Vault (Encrypted at Rest + Zero-Disk Injection)
// ============================================================================

export const FleetSecretUpsertSchema = z
  .object({
    environment: z.string().trim().min(1).max(40).regex(/^[a-z0-9_-]+$/i, "Use letters, digits, _ or - for environment.").default("default"),
    projectSlug: z.string().trim().toLowerCase().max(48).refine((v) => v === "" || SLUG_REGEX.test(v), "Invalid projectSlug.").default(""),
    keyName: z.string().trim().regex(SECRET_KEY_REGEX, "Secret key must be a valid env var name (e.g. DATABASE_URL)."),
    value: z.string().min(1).max(16_384).refine((v) => !/[\r\n\0]/.test(v), "Secret value cannot contain newlines or NUL."),
    allowedHostIds: z.array(z.string().uuid()).max(32).nullable().optional(),
  })
  .strict();

export interface FleetSecretSummary {
  id: string;
  environment: string;
  projectSlug: string;
  keyName: string;
  valuePreview: string;
  allowedHostIds: string[] | null;
  lastInjectedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function mapSecretRow(row: Record<string, unknown>): FleetSecretSummary {
  return {
    id: String(row.id),
    environment: String(row.environment || "default"),
    projectSlug: String(row.project_slug || ""),
    keyName: String(row.key_name),
    valuePreview: String(row.value_preview || "****"),
    allowedHostIds: Array.isArray(row.allowed_host_ids) ? row.allowed_host_ids.map(String) : null,
    lastInjectedAt: row.last_injected_at ? String(row.last_injected_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function listFleetSecrets(userId: string): Promise<FleetSecretSummary[]> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_secrets")
    .select("id,environment,project_slug,key_name,value_preview,allowed_host_ids,last_injected_at,created_at,updated_at")
    .eq("user_id", userId)
    .order("environment", { ascending: true })
    .order("key_name", { ascending: true })
    .limit(200);
  if (error) throw new Error(`Failed to list fleet secrets: ${error.message}`);
  return (data ?? []).map((r) => mapSecretRow(r as Record<string, unknown>));
}

export async function upsertFleetSecret(
  userId: string,
  input: z.infer<typeof FleetSecretUpsertSchema>,
): Promise<FleetSecretSummary> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (input.allowedHostIds && input.allowedHostIds.length > 0) {
    await assertOwnedHostIds(userId, input.allowedHostIds);
  }
  const encryptedValue = encryptSecret(input.value);
  const valuePreview = formatSecretPreview(input.value);
  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_secrets")
    .upsert(
      {
        user_id: userId,
        environment: input.environment,
        project_slug: input.projectSlug,
        key_name: input.keyName,
        encrypted_value: encryptedValue,
        value_preview: valuePreview,
        allowed_host_ids: input.allowedHostIds ?? null,
        updated_at: nowIso,
      },
      { onConflict: "user_id,environment,project_slug,key_name" },
    )
    .select("id,environment,project_slug,key_name,value_preview,allowed_host_ids,last_injected_at,created_at,updated_at")
    .single();
  if (error || !data) throw new Error(`Failed to save fleet secret: ${error?.message ?? "unknown"}`);
  return mapSecretRow(data as Record<string, unknown>);
}

export async function deleteFleetSecret(userId: string, secretId: string): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_secrets")
    .delete()
    .eq("id", secretId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`Failed to delete fleet secret: ${error.message}`);
  return Boolean(data?.id);
}

/**
 * Server-only secret resolver: decrypts matching secrets for an allowed host right before
 * enqueueing a single-delivery host command (scrubbed from Postgres upon daemon claim).
 */
export async function resolveSecretsForHostExecution(
  userId: string,
  { environment, projectSlug = "", hostId }: { environment: string; projectSlug?: string; hostId: string },
): Promise<Record<string, string>> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_secrets")
    .select("id,key_name,encrypted_value,project_slug,allowed_host_ids")
    .eq("user_id", userId)
    .eq("environment", environment)
    .in("project_slug", projectSlug ? ["", projectSlug] : [""])
    .limit(100);
  if (error) throw new Error(`Failed to resolve fleet secrets: ${error.message}`);

  const rows = (data ?? []) as Array<Record<string, unknown>>;
  // Apply global secrets ("") first, then project-scoped overrides.
  rows.sort((a, b) => String(a.project_slug || "").length - String(b.project_slug || "").length);

  const envMap: Record<string, string> = {};
  const usedIds: string[] = [];
  for (const row of rows) {
    const allowed = Array.isArray(row.allowed_host_ids) ? row.allowed_host_ids.map(String) : null;
    if (allowed !== null && !allowed.includes(hostId)) {
      continue;
    }
    envMap[String(row.key_name)] = decryptSecret(String(row.encrypted_value));
    usedIds.push(String(row.id));
  }

  if (usedIds.length > 0) {
    void supabaseAdmin
      .from("hivra_fleet_secrets")
      .update({ last_injected_at: new Date().toISOString() })
      .in("id", usedIds)
      .eq("user_id", userId)
      .then(() => undefined, () => undefined);
  }
  return envMap;
}

// ============================================================================
// Pillar 5: Network Services Board, Machine Roles, NAS & Smart Overflow Dispatch
// ============================================================================

export const FleetServiceCreateSchema = z
  .object({
    hostId: z.string().uuid(),
    kind: z.enum(["service", "nas-share", "runner", "dashboard", "database", "model-server"]).default("service"),
    name: z.string().trim().min(1).max(80),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    healthPath: z.string().trim().max(256).refine((v) => !v || (v.startsWith("/") && !/[\r\n\0]/.test(v)), "healthPath must start with '/'.").nullable().optional(),
    shareUri: z.string().trim().max(512).nullable().optional(),
    mountPoint: z.string().trim().max(512).nullable().optional(),
  })
  .strict();

export const FleetDispatchSchema = z
  .object({
    command: z.string().trim().min(1).max(8192),
    cwd: z.string().trim().max(512).optional(),
    preferredRole: z.enum(["general", "main-hub", "cloud-overflow", "sync-peer", "jump-point", "nas-storage"]).optional(),
    requireGpu: z.boolean().default(false),
    minMemoryGb: z.number().min(0).max(4096).optional(),
    allowCloudOverflow: z.boolean().default(true),
    secretsEnv: z.string().trim().max(40).optional(),
    projectSlug: z.string().trim().toLowerCase().max(48).optional(),
  })
  .strict();

export interface FleetServiceSummary {
  id: string;
  hostId: string;
  hostName: string | null;
  hostStatus: string | null;
  kind: "service" | "nas-share" | "runner" | "dashboard" | "database" | "model-server";
  name: string;
  port: number | null;
  healthPath: string | null;
  shareUri: string | null;
  mountPoint: string | null;
  status: "healthy" | "unreachable" | "offline" | "mounted" | "unknown";
  metadata: Record<string, unknown>;
  lastCheckedAt: string | null;
  createdAt: string;
}

function mapServiceRow(row: Record<string, unknown>, hostMap?: Map<string, LanHostNodeSummary>): FleetServiceSummary {
  const hostId = String(row.host_id);
  const host = hostMap?.get(hostId);
  return {
    id: String(row.id),
    hostId,
    hostName: host?.name ?? null,
    hostStatus: host?.status ?? null,
    kind: String(row.kind || "service") as FleetServiceSummary["kind"],
    name: String(row.name),
    port: typeof row.port === "number" ? row.port : null,
    healthPath: row.health_path ? String(row.health_path) : null,
    shareUri: row.share_uri ? String(row.share_uri) : null,
    mountPoint: row.mount_point ? String(row.mount_point) : null,
    status: (host?.status === "offline" ? "offline" : String(row.status || "unknown")) as FleetServiceSummary["status"],
    metadata: row.metadata && typeof row.metadata === "object" ? (row.metadata as Record<string, unknown>) : {},
    lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : null,
    createdAt: String(row.created_at),
  };
}

export async function listFleetServices(userId: string): Promise<FleetServiceSummary[]> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const [res, hosts] = await Promise.all([
    supabaseAdmin.from("hivra_fleet_services").select("*").eq("user_id", userId).order("kind", { ascending: true }).order("name", { ascending: true }).limit(100),
    listLanHostNodes(userId).catch(() => [] as LanHostNodeSummary[]),
  ]);
  if (res.error) throw new Error(`Failed to list network services: ${res.error.message}`);
  const hostMap = new Map(hosts.map((h) => [h.id, h]));
  return (res.data ?? []).map((r) => mapServiceRow(r as Record<string, unknown>, hostMap));
}

export async function createFleetService(
  userId: string,
  input: z.infer<typeof FleetServiceCreateSchema>,
): Promise<FleetServiceSummary> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  await assertOwnedHostIds(userId, [input.hostId]);
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_services")
    .insert({
      user_id: userId,
      host_id: input.hostId,
      kind: input.kind,
      name: input.name,
      port: input.port ?? null,
      health_path: input.healthPath ?? null,
      share_uri: input.shareUri ?? null,
      mount_point: input.mountPoint ?? null,
      status: "unknown",
    })
    .select("*")
    .single();
  if (error || !data) throw new Error(`Failed to pin network service: ${error?.message ?? "unknown"}`);
  return mapServiceRow(data as Record<string, unknown>);
}

export async function deleteFleetService(userId: string, serviceId: string): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_services")
    .delete()
    .eq("id", serviceId)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`Failed to remove network service: ${error.message}`);
  return Boolean(data?.id);
}

export async function checkFleetServiceHealth(
  userId: string,
  serviceId: string,
  options: { isAgentCaller?: boolean } = {},
): Promise<FleetServiceSummary | null> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data: row, error } = await supabaseAdmin
    .from("hivra_fleet_services")
    .select("*")
    .eq("id", serviceId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to load service: ${error.message}`);
  if (!row) return null;

  const hostId = String(row.host_id);
  let nextStatus: FleetServiceSummary["status"] = "unknown";
  if (row.kind === "nas-share") {
    const queued = await queueLanHostCommand(userId, hostId, { kind: "nas_status", command: "{}", timeoutSeconds: 15 }, options);
    const done = await waitForHostCommandResult(userId, hostId, queued.id, 10_000);
    const shares = Array.isArray(done?.resultJson?.shares) ? (done?.resultJson?.shares as Array<{ mountPoint?: string }>) : [];
    const targetMount = String(row.mount_point || "");
    nextStatus = shares.some((s) => !targetMount || s.mountPoint === targetMount) ? "mounted" : "unreachable";
  } else if (typeof row.port === "number") {
    const queued = await queueLanHostCommand(
      userId,
      hostId,
      {
        kind: "http_proxy",
        command: JSON.stringify({ port: row.port, method: "GET", path: String(row.health_path || "/") }),
        timeoutSeconds: 15,
      },
      options,
    );
    const done = await waitForHostCommandResult(userId, hostId, queued.id, 10_000);
    const code = typeof done?.resultJson?.statusCode === "number" ? done.resultJson.statusCode : 0;
    nextStatus = done?.status === "completed" && code > 0 && code < 500 ? "healthy" : "unreachable";
  }

  const nowIso = new Date().toISOString();
  const { data: updated } = await supabaseAdmin
    .from("hivra_fleet_services")
    .update({ status: nextStatus, last_checked_at: nowIso, updated_at: nowIso })
    .eq("id", serviceId)
    .eq("user_id", userId)
    .select("*")
    .single();
  return updated ? mapServiceRow(updated as Record<string, unknown>) : null;
}

export function selectBestFleetHost(
  hosts: LanHostNodeSummary[],
  criteria: { preferredRole?: string; requireGpu?: boolean; minMemoryGb?: number },
): LanHostNodeSummary | null {
  const eligible = hosts.filter((h) => {
    if (h.status !== "online") return false;
    if (!h.settings.allowAgents || !h.settings.allowRemoteCommands) return false;
    if (criteria.requireGpu && !h.capabilities.gpu) return false;
    if (criteria.minMemoryGb && (h.capabilities.memoryGb ?? 0) < criteria.minMemoryGb) return false;
    return true;
  });
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const aRole = criteria.preferredRole && a.settings.machineRole === criteria.preferredRole ? 1 : 0;
    const bRole = criteria.preferredRole && b.settings.machineRole === criteria.preferredRole ? 1 : 0;
    if (aRole !== bRole) return bRole - aRole;
    const aGpu = a.capabilities.gpu ? 1 : 0;
    const bGpu = b.capabilities.gpu ? 1 : 0;
    if (aGpu !== bGpu) return bGpu - aGpu;
    return (b.capabilities.memoryGb ?? 0) - (a.capabilities.memoryGb ?? 0);
  });
  return eligible[0] ?? null;
}

export async function dispatchFleetWorkload(
  userId: string,
  input: z.infer<typeof FleetDispatchSchema>,
  options: {
    isAgentCaller?: boolean;
    allowLanHost?: boolean;
    allowCloudOverflow?: boolean;
    allowSecrets?: boolean;
  } = {},
): Promise<
  | { targetType: "lan-host"; hostId: string; hostName: string; role: string; injectedSecretCount: number; command: LanHostCommandSummary }
  | { targetType: "cloud-overflow"; computerId: string; computerName: string; result: unknown }
> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (input.secretsEnv && options.allowSecrets === false) {
    throw new FleetHttpError(403, "Token lacks secrets:write scope for secret injection.");
  }

  const canUseLanHost = options.allowLanHost !== false;
  const canUseCloudOverflow = options.allowCloudOverflow !== false;

  const hosts = canUseLanHost ? await listLanHostNodes(userId) : [];
  const picked = canUseLanHost
    ? selectBestFleetHost(hosts, {
        preferredRole: input.preferredRole,
        requireGpu: input.requireGpu,
        minMemoryGb: input.minMemoryGb,
      })
    : null;

  if (picked) {
    let commandStr = input.command;
    let injectedSecretCount = 0;
    if (input.secretsEnv) {
      const secrets = await resolveSecretsForHostExecution(userId, {
        environment: input.secretsEnv,
        projectSlug: input.projectSlug || "",
        hostId: picked.id,
      });
      const keys = Object.keys(secrets);
      injectedSecretCount = keys.length;
      if (keys.length > 0) {
        commandStr = JSON.stringify({ __hivraShellEnvelope: 1, command: input.command, env: secrets });
      }
    }
    const queued = await queueLanHostCommand(
      userId,
      picked.id,
      { kind: "shell", command: commandStr, cwd: input.cwd, timeoutSeconds: 120 },
      { isAgentCaller: options.isAgentCaller, requireOnline: Boolean(input.secretsEnv) },
    );
    return {
      targetType: "lan-host",
      hostId: picked.id,
      hostName: picked.name,
      role: picked.settings.machineRole,
      injectedSecretCount,
      command: queued,
    };
  }

  if (!input.allowCloudOverflow) {
    if (!canUseLanHost) {
      throw new FleetHttpError(403, "Token lacks hosts:write scope to execute on paired LAN hosts.");
    }
    throw new FleetHttpError(
      503,
      "No eligible online home host matched the dispatch requirements (and cloud overflow is disabled).",
    );
  }
  if (!canUseCloudOverflow) {
    throw new FleetHttpError(403, "Token lacks computers:exec scope for cloud overflow.");
  }
  if (input.secretsEnv) {
    throw new FleetHttpError(
      400,
      "Fleet secret injection (secretsEnv) is only supported on paired LAN hosts, not cloud overflow computers.",
    );
  }
  if (input.secretsEnv) {
    throw new Error("No eligible online home host matched for secret-injected dispatch; cloud overflow does not silently drop secretsEnv.");
  }

  // Automatic cloud overflow onto a running Hivra Cloud gVisor computer
  const { data: computers, error: compErr } = await supabaseAdmin
    .from("hivra_agents")
    .select("id,name,status")
    .eq("user_id", userId)
    .eq("status", "running")
    .eq("computer_substrate", "gvisor")
    .not("gvisor_sandbox_id", "is", null)
    .is("operation_id", null)
    .order("created_at", { ascending: false })
    .limit(5);
  if (compErr) throw new Error(`Cloud overflow lookup failed: ${compErr.message}`);
  const cloudBox = (computers ?? [])[0] as { id: string; name: string } | undefined;
  if (!cloudBox) {
    throw new FleetHttpError(
      503,
      "No online home host matched and no running Hivra Cloud computer is available for overflow. Launch one with `hivra computers launch`.",
    );
  }
  const { executeGvisorComputerCommand } = await import("@/lib/hivra/gvisor-computer-service");
  const result = await executeGvisorComputerCommand(userId, cloudBox.id, ["/bin/sh", "-lc", input.command]);
  return {
    targetType: "cloud-overflow",
    computerId: cloudBox.id,
    computerName: cloudBox.name,
    result,
  };
}
