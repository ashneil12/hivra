import "server-only";

import { z } from "zod";
import { CloudComputerExecError, executeCloudComputerCommand } from "@/lib/hivra/cloud-computer-exec";
import {
  listLanHostNodes,
  queueLanHostCommand,
  type LanHostNodeSummary,
} from "@/lib/infrastructure/lan-hosts";
import {
  assertOwnedComputerId,
  assertOwnedHostIds,
  FleetHttpError,
  isSafeHttpProxyPath,
  isUniqueConstraintViolation,
  waitForHostCommandResult,
} from "@/lib/infrastructure/fleet-shared";
import { supabaseAdmin } from "@/lib/supabase";

const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,46}$/;
const PROXMOX_PREVIEW_MAX_BODY_BYTES = 180 * 1024;
const GVISOR_PREVIEW_MAX_BODY_BYTES = 44 * 1024;
const PROXMOX_POST_MAX_BYTES = 360 * 1024;
const GVISOR_POST_MAX_BYTES = 1200;

export const FleetPreviewCreateSchema = z
  .object({
    hostId: z.string().uuid().optional(),
    computerId: z.string().uuid().optional(),
    label: z.string().trim().min(1).max(80),
    slug: z.string().trim().toLowerCase().regex(SLUG_REGEX, "Slug must be 2–47 lowercase letters, digits, or hyphens."),
    targetPort: z.number().int().min(1).max(65535),
    accessMode: z.enum(["owner-only", "tailnet-direct"]).default("owner-only"),
  })
  .strict()
  .refine(
    (v) => Boolean(v.hostId) !== Boolean(v.computerId),
    "Provide either hostId or computerId (not both).",
  );

export const FleetPreviewUpdateSchema = z
  .object({
    hostId: z.string().uuid().optional(),
    computerId: z.string().uuid().optional(),
    label: z.string().trim().min(1).max(80).optional(),
    targetPort: z.number().int().min(1).max(65535).optional(),
    accessMode: z.enum(["owner-only", "tailnet-direct"]).optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) => !(v.hostId && v.computerId),
    "Cannot set both hostId and computerId.",
  );

export interface FleetPreviewSummary {
  id: string;
  hostId: string | null;
  computerId: string | null;
  targetName: string | null;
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

function buildCloudPreviewHttpScript(maxBytes: number): string {
  return [
    "import base64, http.client, json, sys",
    "req = json.loads(sys.stdin.read() or '{}')",
    "port = int(req.get('port', 0))",
    "method = str(req.get('method', 'GET')).upper()",
    "path = str(req.get('path', '/'))",
    "headers = {str(k): str(v) for k, v in (req.get('headers') or {}).items() if isinstance(k, str) and isinstance(v, str) and k.lower() in ('content-type', 'accept')}",
    "body_b64 = req.get('bodyBase64')",
    "body = base64.b64decode(body_b64) if isinstance(body_b64, str) and body_b64 else None",
    "if port < 1 or port > 65535:",
    "    print(json.dumps({'error': 'Invalid port'})); sys.exit(0)",
    "try:",
    "    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=15)",
    "    conn.request(method, path, body=body, headers=headers)",
    "    resp = conn.getresponse()",
    `    raw = b'' if method == 'HEAD' else resp.read(${maxBytes + 1})`,
    `    truncated = len(raw) > ${maxBytes}`,
    `    if truncated: raw = raw[:${maxBytes}]`,
    "    ct = resp.getheader('Content-Type') or 'application/octet-stream'",
    "    print(json.dumps({'statusCode': resp.status, 'contentType': ct, 'bodyBase64': base64.b64encode(raw).decode('ascii'), 'truncated': truncated}))",
    "except Exception as exc:",
    "    print(json.dumps({'error': str(exc)}))",
  ].join("\n");
}

function mapPreviewRow(
  row: Record<string, unknown>,
  hostMap?: Map<string, LanHostNodeSummary>,
  computerNameMap?: Map<string, string>,
): FleetPreviewSummary {
  const id = String(row.id);
  const hostId = row.host_id ? String(row.host_id) : null;
  const computerId = row.computer_id ? String(row.computer_id) : null;
  const targetPort = Number(row.target_port);
  const host = hostId ? hostMap?.get(hostId) : undefined;
  const tailnet = host?.capabilities?.tailnet;
  const tailnetHost = tailnet?.active ? (tailnet.dnsName || tailnet.ipv4 || null) : null;
  const targetName = host?.name ?? (computerId ? computerNameMap?.get(computerId) ?? null : null);
  return {
    id,
    hostId,
    computerId,
    targetName,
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
  const [res, hosts, computersRes] = await Promise.all([
    supabaseAdmin.from("hivra_fleet_preview_links").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(50),
    listLanHostNodes(userId).catch(() => [] as LanHostNodeSummary[]),
    supabaseAdmin.from("hivra_agents").select("id, name").eq("user_id", userId).neq("status", "deleted").limit(100),
  ]);
  if (res.error) throw new Error(`Failed to list preview links: ${res.error.message}`);
  const hostMap = new Map(hosts.map((h) => [h.id, h]));
  const computerNameMap = new Map(
    (computersRes.data ?? []).map((c) => [
      String((c as { id: unknown }).id),
      String((c as { name?: unknown }).name || (c as { id: unknown }).id),
    ]),
  );
  return (res.data ?? [])
    .filter((r) => {
      const cid = (r as { computer_id?: unknown }).computer_id;
      return !cid || computerNameMap.has(String(cid));
    })
    .map((r) => mapPreviewRow(r as Record<string, unknown>, hostMap, computerNameMap));
}

async function hydratePreviewTargetNames(userId: string, row: Record<string, unknown>): Promise<FleetPreviewSummary> {
  const hostId = row.host_id ? String(row.host_id) : null;
  const computerId = row.computer_id ? String(row.computer_id) : null;
  const [hosts, computerName] = await Promise.all([
    hostId ? listLanHostNodes(userId).catch(() => [] as LanHostNodeSummary[]) : Promise.resolve([] as LanHostNodeSummary[]),
    computerId ? assertOwnedComputerId(userId, computerId).catch(() => null) : Promise.resolve(null),
  ]);
  const hostMap = new Map(hosts.map((h) => [h.id, h]));
  const computerNameMap = computerId && computerName ? new Map([[computerId, computerName]]) : undefined;
  return mapPreviewRow(row, hostMap, computerNameMap);
}

export async function createFleetPreviewLink(
  userId: string,
  input: z.infer<typeof FleetPreviewCreateSchema>,
): Promise<FleetPreviewSummary> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (input.hostId) await assertOwnedHostIds(userId, [input.hostId]);
  if (input.computerId) await assertOwnedComputerId(userId, input.computerId);
  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_preview_links")
    .insert({
      user_id: userId,
      host_id: input.hostId ?? null,
      computer_id: input.computerId ?? null,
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
  return hydratePreviewTargetNames(userId, data as Record<string, unknown>);
}

export async function updateFleetPreviewLink(
  userId: string,
  previewId: string,
  input: z.infer<typeof FleetPreviewUpdateSchema>,
): Promise<FleetPreviewSummary | null> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (input.hostId) await assertOwnedHostIds(userId, [input.hostId]);
  if (input.computerId) await assertOwnedComputerId(userId, input.computerId);
  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (input.computerId) {
    patch.computer_id = input.computerId;
    patch.host_id = null;
  } else if (input.hostId) {
    patch.host_id = input.hostId;
    patch.computer_id = null;
  }
  if (input.label !== undefined) patch.label = input.label;
  if (input.targetPort !== undefined) patch.target_port = input.targetPort;
  if (input.accessMode !== undefined) patch.access_mode = input.accessMode;
  if (input.enabled !== undefined) patch.enabled = input.enabled;

  const { data, error } = await supabaseAdmin
    .from("hivra_fleet_preview_links")
    .update(patch)
    .eq("id", previewId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(`Failed to update preview link: ${error.message}`);
  if (!data) return null;
  return hydratePreviewTargetNames(userId, data as Record<string, unknown>);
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

async function getOwnedCloudComputerRow(userId: string, computerId: string): Promise<Record<string, unknown>> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_agents")
    .select("*")
    .eq("id", computerId)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .maybeSingle();
  if (error) throw new Error(`Failed to inspect cloud computer: ${error.message}`);
  if (!data) throw new FleetHttpError(404, "Cloud computer not found.");
  return data as Record<string, unknown>;
}

async function proxyViaCloudComputer(
  userId: string,
  computerId: string,
  targetPort: number,
  req: { method: "GET" | "HEAD" | "POST"; path: string; headers?: Record<string, string>; bodyBase64?: string },
): Promise<{ statusCode: number; contentType: string; body: Buffer }> {
  const computerRow = await getOwnedCloudComputerRow(userId, computerId);
  const gvisor = Boolean(computerRow.gvisor_sandbox_id) || computerRow.computer_substrate === "gvisor";
  const rawPostLen = req.bodyBase64 ? Buffer.from(req.bodyBase64, "base64").length : 0;
  const postMax = gvisor ? GVISOR_POST_MAX_BYTES : PROXMOX_POST_MAX_BYTES;
  if (rawPostLen > postMax) {
    throw new FleetHttpError(413, `Preview POST body exceeds ${Math.round(postMax / 1024)} KB limit for this cloud computer.`);
  }

  const maxRespBytes = gvisor ? GVISOR_PREVIEW_MAX_BODY_BYTES : PROXMOX_PREVIEW_MAX_BODY_BYTES;
  const stdinBuf = Buffer.from(
    JSON.stringify({
      port: targetPort,
      method: req.method,
      path: req.path,
      headers: req.headers ?? {},
      ...(req.bodyBase64 ? { bodyBase64: req.bodyBase64 } : {}),
    }),
    "utf8",
  );
  let execResult;
  try {
    execResult = await executeCloudComputerCommand(userId, computerId, {
      argv: ["python3", "-I", "-c", buildCloudPreviewHttpScript(maxRespBytes)],
      stdin: stdinBuf,
      timeoutSeconds: 20,
      computerRow,
      internal: true,
    });
  } catch (error) {
    if (error instanceof CloudComputerExecError) {
      throw new FleetHttpError(error.statusCode === 404 ? 404 : error.statusCode === 413 ? 413 : 502, error.message);
    }
    throw new FleetHttpError(502, error instanceof Error ? error.message : "Cloud computer preview proxy failed.");
  }

  const lines = String(execResult.stdout || "").trim().split(/\r?\n/).filter(Boolean);
  const lastLine = lines[lines.length - 1] || "";
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(lastLine) as Record<string, unknown>;
  } catch {
    throw new FleetHttpError(502, execResult.stderr || "Cloud preview returned an unreadable response.");
  }
  if (typeof parsed.error === "string" && parsed.error) {
    throw new FleetHttpError(502, `No service responded on cloud localhost:${targetPort} (${parsed.error}).`);
  }
  if (parsed.truncated === true) {
    throw new FleetHttpError(502, `Cloud preview response exceeds ${Math.round(maxRespBytes / 1024)} KB proxy limit.`);
  }
  const rawCode = typeof parsed.statusCode === "number" ? Math.trunc(parsed.statusCode) : 200;
  const statusCode = rawCode >= 200 && rawCode <= 599 ? rawCode : 502;
  return {
    statusCode,
    contentType: typeof parsed.contentType === "string" ? parsed.contentType : "application/octet-stream",
    body: Buffer.from(String(parsed.bodyBase64 || ""), "base64"),
  };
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

  let proxied: { statusCode: number; contentType: string; body: Buffer };
  if (row.computer_id) {
    proxied = await proxyViaCloudComputer(userId, String(row.computer_id), Number(row.target_port), req);
  } else if (row.host_id) {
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
    const rawCode = typeof done.resultJson.statusCode === "number" ? Math.trunc(done.resultJson.statusCode) : 200;
    const statusCode = rawCode >= 200 && rawCode <= 599 ? rawCode : 502;
    proxied = {
      statusCode,
      contentType: typeof done.resultJson.contentType === "string" ? done.resultJson.contentType : "application/octet-stream",
      body: Buffer.from(String(done.resultJson.bodyBase64 || ""), "base64"),
    };
  } else {
    throw new FleetHttpError(409, "Preview link has no configured target host or cloud computer.");
  }

  await supabaseAdmin
    .from("hivra_fleet_preview_links")
    .update({ last_accessed_at: new Date().toISOString() })
    .eq("id", previewId)
    .eq("user_id", userId)
    .then(undefined, () => undefined);

  return proxied;
}
