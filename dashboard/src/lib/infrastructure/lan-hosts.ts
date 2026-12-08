import "server-only";

import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { z } from "zod";

import { log } from "@/lib/logger";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { supabaseAdmin } from "@/lib/supabase";
import {
  assertCliTokenMonotonicHardening,
  DEFAULT_LAN_HOST_SETTINGS,
  FAIL_CLOSED_LAN_HOST_SETTINGS,
  LanHostConcurrencyError,
  LanHostSettingsPatchSchema,
  LanHostSettingsSchema,
  type LanHostSettings,
  parseStoredLanHostSettings,
} from "./lan-host-policy";

export {
  DEFAULT_LAN_HOST_SETTINGS,
  FAIL_CLOSED_LAN_HOST_SETTINGS,
  LanHostSettingsPatchSchema,
  LanHostSettingsSchema,
  type LanHostSettings,
  parseStoredLanHostSettings,
};

const HIVRA_LAN_PROTOCOL = "hivra-lan-v1";
const HIVRA_MULTICAST_ADDR = "224.0.0.251";
const DEFAULT_DISCOVERY_PORT = 41234;
const ONLINE_WINDOW_MS = 90_000;

export const LanHostCapabilitiesSchema = z
  .object({
    cpuCores: z.number().int().min(1).max(1024).optional(),
    memoryGb: z.number().min(0.5).max(16384).optional(),
    diskFreeGb: z.number().min(0).max(1_000_000).optional(),
    dockerAvailable: z.boolean().optional(),
    wslAvailable: z.boolean().optional(),
    lidClosedAwake: z.boolean().optional(),
    sunshineAvailable: z.boolean().optional(),
    sunshinePort: z.number().int().min(1).max(65535).optional(),
    screenCaptureAvailable: z.boolean().optional(),
    installedTools: z.array(z.string().trim().min(1).max(40)).max(32).optional(),
    daemonVersion: z.string().trim().min(1).max(64).optional(),
    supportedCommands: z.array(z.string().trim().min(1).max(48)).max(64).optional(),
    gpu: z.object({
      vendor: z.string().trim().min(1).max(32),
      name: z.string().trim().min(1).max(120),
      vramGb: z.number().min(0).max(4096).nullable().optional(),
    }).optional(),
    localLlmRuntimes: z.array(z.object({
      name: z.string().trim().min(1).max(32),
      port: z.number().int().min(1).max(65535),
      models: z.array(z.string().trim().min(1).max(120)).max(25).default([]),
    })).max(8).optional(),
    tailnet: z.object({
      active: z.boolean(),
      ipv4: z.string().trim().max(64).nullable().optional(),
      dnsName: z.string().trim().max(255).nullable().optional(),
      tailnetName: z.string().trim().max(120).nullable().optional(),
    }).optional(),
    nasMounts: z.array(z.object({
      filesystem: z.string().trim().min(1).max(256),
      mountPoint: z.string().trim().min(1).max(256),
      sizeGb: z.number().min(0).max(1_000_000),
      availGb: z.number().min(0).max(1_000_000),
    })).max(16).optional(),
  });

export const LanHostCommandKindSchema = z.enum([
  "shell",
  "screenshot",
  "input",
  "desktop_stream_info",
  "power",
  "file_read",
  "file_write",
  "job_start",
  "job_status",
  "job_logs",
  "job_kill",
  "service_list",
  "sync_apply",
  "sync_status",
  "sync_pause",
  "sync_resume",
  "sync_terminate",
  "http_proxy",
  "nas_mount",
  "nas_status",
]);

export type LanHostCommandKind = z.infer<typeof LanHostCommandKindSchema>;

export const LanHostCommandCreateSchema = z
  .object({
    kind: LanHostCommandKindSchema.default("shell"),
    command: z.string().max(393_216).default(""),
    cwd: z.string().trim().max(512).optional(),
    timeoutSeconds: z.number().int().min(5).max(300).default(60),
    secretsEnv: z.string().trim().max(40).optional(),
    projectSlug: z.string().trim().toLowerCase().max(48).optional(),
  })
  .refine(
    (v) => v.kind === "file_write" || v.command.length <= 16_384,
    "Command payload exceeds 16 KB limit (only file_write allows up to 384 KB).",
  );

export const LanHostCommandResultSchema = z
  .object({
    status: z.enum(["completed", "failed", "timed_out"]),
    exitCode: z.number().int().min(-255).max(65535).nullable().optional(),
    stdout: z.string().max(65536).default(""),
    stderr: z.string().max(65536).default(""),
    resultJson: z.record(z.string(), z.unknown()).nullable().optional(),
  });

export interface LanHostCommandSummary {
  id: string;
  hostNodeId: string;
  kind: LanHostCommandKind;
  command: string;
  cwd: string | null;
  timeoutSeconds: number;
  status: "queued" | "running" | "completed" | "failed" | "timed_out" | "cancelled";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  resultJson: Record<string, unknown> | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export const LanHostRegisterSchema = z
  .object({
    nodeId: z.string().trim().min(3).max(80).regex(/^[a-zA-Z0-9._-]+$/),
    name: z.string().trim().min(1).max(80),
    hostname: z.string().trim().min(1).max(255),
    platform: z.enum(["windows", "darwin", "linux"]),
    arch: z.string().trim().min(1).max(32).default("x64"),
    lanAddresses: z.array(z.string().trim().min(7).max(45)).max(16).default([]),
    daemonPort: z.number().int().min(1).max(65535).default(41235),
    sshPort: z.number().int().min(1).max(65535).default(22),
    sshHostFingerprintSha256: z.string().trim().max(128).nullable().optional(),
    daemonVersion: z.string().trim().min(1).max(64).optional(),
    supportedCommands: z.array(z.string().trim().min(1).max(48)).max(64).optional(),
    capabilities: LanHostCapabilitiesSchema.default({}),
    settings: LanHostSettingsPatchSchema.optional(),
  });

export const LanHostHeartbeatSchema = z
  .object({
    nodeId: z.string().trim().min(3).max(80),
    daemonVersion: z.string().trim().min(1).max(64).optional(),
    supportedCommands: z.array(z.string().trim().min(1).max(48)).max(64).optional(),
    lanAddresses: z.array(z.string().trim().min(7).max(45)).max(16).optional(),
    daemonPort: z.number().int().min(1).max(65535).optional(),
    capabilities: LanHostCapabilitiesSchema.optional(),
  });

export const LanHostPairRequestSchema = z
  .object({
    address: z.string().trim().min(7).max(45),
    port: z.number().int().min(1).max(65535).default(41235),
    pairingCode: z.string().trim().min(4).max(32),
    name: z.string().trim().min(1).max(80).optional(),
  });

export type LanHostCapabilities = z.infer<typeof LanHostCapabilitiesSchema>;

export interface LanHostNodeSummary {
  id: string;
  nodeId: string;
  name: string;
  hostname: string;
  platform: "windows" | "darwin" | "linux";
  arch: string;
  lanAddresses: string[];
  daemonPort: number;
  sshPort: number;
  sshHostFingerprintSha256: string | null;
  capabilities: LanHostCapabilities;
  settings: LanHostSettings;
  status: "online" | "offline" | "revoked";
  lastSeenAt: string;
  createdAt: string;
}

export interface DiscoveredLanHost {
  nodeId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  address: string;
  lanAddresses: string[];
  daemonPort: number;
  sshPort: number;
  pairingHint: string;
  capabilities: LanHostCapabilities;
}

export function hashHostHeartbeatToken(token: string): string {
  return createHash("sha256").update(`hivra-host-node|v1|${token}`).digest("hex");
}

export function issueHostHeartbeatToken(): string {
  return `hvn_${randomBytes(24).toString("base64url")}`;
}

/**
 * SSRF guard for pairing from the control plane: only RFC 1918 private LAN IPv4
 * addresses or loopback (127.0.0.1 for local verification) are allowed.
 * Cloud metadata (169.254.0.0/16) and public internet IPs are refused.
 */
export function isAllowedLanPairAddress(address: string): boolean {
  const parts = address.trim().split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 127 && octets[1] === 0 && octets[2] === 0 && octets[3] === 1) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function mapRow(row: Record<string, unknown>, nowMs = Date.now()): LanHostNodeSummary {
  const rawStatus = row.status === "revoked" ? "revoked" : "online";
  const lastSeenAt = typeof row.last_seen_at === "string" ? row.last_seen_at : new Date(0).toISOString();
  const seenMs = Date.parse(lastSeenAt);
  const computedStatus: "online" | "offline" | "revoked" =
    rawStatus === "revoked"
      ? "revoked"
      : Number.isFinite(seenMs) && nowMs - seenMs <= ONLINE_WINDOW_MS
        ? "online"
        : "offline";

  return {
    id: String(row.id),
    nodeId: String(row.node_id),
    name: String(row.name),
    hostname: String(row.hostname),
    platform: (row.platform === "windows" || row.platform === "darwin" ? row.platform : "linux"),
    arch: typeof row.arch === "string" ? row.arch : "x64",
    lanAddresses: Array.isArray(row.lan_addresses)
      ? row.lan_addresses.filter((v): v is string => typeof v === "string")
      : [],
    daemonPort: typeof row.daemon_port === "number" ? row.daemon_port : 41235,
    sshPort: typeof row.ssh_port === "number" ? row.ssh_port : 22,
    sshHostFingerprintSha256:
      typeof row.ssh_host_fingerprint_sha256 === "string" ? row.ssh_host_fingerprint_sha256 : null,
    capabilities:
      row.capabilities && typeof row.capabilities === "object" && !Array.isArray(row.capabilities)
        ? (row.capabilities as LanHostCapabilities)
        : {},
    settings: parseStoredLanHostSettings(row.settings),
    status: computedStatus,
    lastSeenAt,
    createdAt: typeof row.created_at === "string" ? row.created_at : lastSeenAt,
  };
}

export async function listLanHostNodes(userId: string): Promise<LanHostNodeSummary[]> {
  if (!supabaseAdmin) throw new Error("Database not configured.");
  const { data, error } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select(
      "id,node_id,name,hostname,platform,arch,lan_addresses,daemon_port,ssh_port,ssh_host_fingerprint_sha256,capabilities,settings,status,last_seen_at,created_at",
    )
    .eq("user_id", userId)
    .neq("status", "revoked")
    .order("last_seen_at", { ascending: false });

  if (error) throw new Error(`Failed to list home hosts: ${error.message}`);
  const nowMs = Date.now();
  return (data ?? []).map((row) => mapRow(row as Record<string, unknown>, nowMs));
}

export async function registerLanHostNode(
  userId: string,
  input: z.infer<typeof LanHostRegisterSchema>,
  options: { allowOverwriteExisting?: boolean } = {},
): Promise<{ host: LanHostNodeSummary; heartbeatToken: string }> {
  if (!supabaseAdmin) throw new Error("Database not configured.");

  const { data: existing, error: existingError } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id, status, settings")
    .eq("user_id", userId)
    .eq("node_id", input.nodeId)
    .maybeSingle();

  if (existingError) {
    throw new Error(`Failed to check existing home host: ${existingError.message}`);
  }
  if (existing) {
    if (existing.status === "revoked") {
      throw new Error("Host node is revoked and cannot be re-registered.");
    }
    if (options.allowOverwriteExisting === false) {
      throw new Error("Host node is already registered; remove it from the dashboard before re-registering via CLI token.");
    }
  }

  const heartbeatToken = issueHostHeartbeatToken();
  const heartbeatTokenHash = hashHostHeartbeatToken(heartbeatToken);
  const nowIso = new Date().toISOString();

  const mergedSettings = input.settings
    ? {
        ...(existing ? parseStoredLanHostSettings(existing.settings) : DEFAULT_LAN_HOST_SETTINGS),
        ...input.settings,
      }
    : undefined;

  const upsertRow: Record<string, unknown> = {
    user_id: userId,
    node_id: input.nodeId,
    name: input.name,
    hostname: input.hostname,
    platform: input.platform,
    arch: input.arch,
    lan_addresses: input.lanAddresses,
    daemon_port: input.daemonPort,
    ssh_port: input.sshPort,
    ssh_host_fingerprint_sha256: input.sshHostFingerprintSha256 ?? null,
    capabilities: input.capabilities,
    heartbeat_token_hash: heartbeatTokenHash,
    status: "online",
    last_seen_at: nowIso,
    updated_at: nowIso,
  };
  if (mergedSettings) {
    upsertRow.settings = mergedSettings;
  }

  const selectCols =
    "id,node_id,name,hostname,platform,arch,lan_addresses,daemon_port,ssh_port,ssh_host_fingerprint_sha256,capabilities,settings,status,last_seen_at,created_at";
  const hostTable = supabaseAdmin.from("hivra_host_nodes");
  let data: Record<string, unknown> | null = null;
  let error: { code?: string; message?: string } | null = null;

  if (existing && typeof hostTable.update === "function") {
    const updateRes = await hostTable
      .update(upsertRow)
      .eq("user_id", userId)
      .eq("node_id", input.nodeId)
      .neq("status", "revoked")
      .select(selectCols)
      .maybeSingle();
    if (updateRes.error) {
      error = updateRes.error;
    } else if (!updateRes.data) {
      throw new Error("Host node is revoked and cannot be re-registered.");
    } else {
      data = updateRes.data as Record<string, unknown>;
    }
  } else if (!existing && typeof hostTable.insert === "function") {
    const insertRes = await hostTable.insert(upsertRow).select(selectCols).single();
    if (!insertRes.error && insertRes.data) {
      data = insertRes.data as Record<string, unknown>;
    } else if ((insertRes.error as { code?: string } | null)?.code === "23505") {
      if (options.allowOverwriteExisting === false) {
        throw new Error("Host node is already registered; remove it from the dashboard before re-registering via CLI token.");
      }
      const updateRes = await supabaseAdmin
        .from("hivra_host_nodes")
        .update(upsertRow)
        .eq("user_id", userId)
        .eq("node_id", input.nodeId)
        .neq("status", "revoked")
        .select(selectCols)
        .maybeSingle();
      if (updateRes.error) {
        error = updateRes.error;
      } else if (!updateRes.data) {
        throw new Error("Host node is revoked and cannot be re-registered.");
      } else {
        data = updateRes.data as Record<string, unknown>;
      }
    } else {
      error = insertRes.error;
    }
  } else {
    const upsertRes = await hostTable
      .upsert(upsertRow, { onConflict: "user_id,node_id" })
      .select(selectCols)
      .single();
    data = upsertRes.data as Record<string, unknown> | null;
    error = upsertRes.error;
  }

  if (error || !data) {
    throw new Error(`Failed to register home host: ${error?.message ?? "unknown error"}`);
  }

  return {
    host: mapRow(data as Record<string, unknown>),
    heartbeatToken,
  };
}

export async function deleteLanHostNode(userId: string, id: string): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database not configured.");
  const { data, error } = await supabaseAdmin
    .from("hivra_host_nodes")
    .delete()
    .eq("id", id)
    .eq("user_id", userId)
    .select("id");

  if (error) throw new Error(`Failed to remove home host: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

export async function recordLanHostHeartbeat(
  bearerToken: string,
  payload: z.infer<typeof LanHostHeartbeatSchema>,
): Promise<{ ok: true; id: string } | { ok: false }> {
  if (!supabaseAdmin) throw new Error("Database not configured.");
  const tokenHash = hashHostHeartbeatToken(bearerToken);
  const nowIso = new Date().toISOString();

  const updateFields: Record<string, unknown> = {
    status: "online",
    last_seen_at: nowIso,
    updated_at: nowIso,
  };
  if (payload.lanAddresses) updateFields.lan_addresses = payload.lanAddresses;
  if (payload.daemonPort) updateFields.daemon_port = payload.daemonPort;
  if (payload.capabilities) updateFields.capabilities = payload.capabilities;

  const { data, error } = await supabaseAdmin
    .from("hivra_host_nodes")
    .update(updateFields)
    .eq("heartbeat_token_hash", tokenHash)
    .eq("node_id", payload.nodeId)
    .neq("status", "revoked")
    .select("id")
    .maybeSingle();

  if (error) throw new Error(`Failed to record host heartbeat: ${error.message}`);
  if (!data?.id) return { ok: false };
  return { ok: true, id: String(data.id) };
}

export async function probeLanHostsFromControlPlane({
  timeoutMs = 1500,
  port = DEFAULT_DISCOVERY_PORT,
}: { timeoutMs?: number; port?: number } = {}): Promise<{ supported: boolean; hosts: DiscoveredLanHost[] }> {
  if (!isLocalAuthMode()) {
    return { supported: false, hosts: [] };
  }

  const hosts = await new Promise<DiscoveredLanHost[]>((resolve) => {
    const nonce = randomBytes(8).toString("hex");
    const probe = Buffer.from(
      JSON.stringify({ protocol: HIVRA_LAN_PROTOCOL, type: "discover", nonce }),
      "utf8",
    );
    const found = new Map<string, DiscoveredLanHost>();
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore already closed.
      }
      resolve(Array.from(found.values()).sort((a, b) => a.name.localeCompare(b.name)));
    };

    socket.on("error", finish);
    socket.on("message", (msg, rinfo) => {
      try {
        const parsed = JSON.parse(msg.toString("utf8")) as Record<string, unknown>;
        if (parsed?.protocol !== HIVRA_LAN_PROTOCOL || parsed?.type !== "host-beacon") return;
        if (typeof parsed.nonce !== "string" || parsed.nonce !== nonce) return;
        if (typeof parsed.nodeId !== "string" || typeof parsed.name !== "string") return;
        found.set(parsed.nodeId, {
          nodeId: parsed.nodeId,
          name: parsed.name,
          hostname: typeof parsed.hostname === "string" ? parsed.hostname : parsed.name,
          platform: typeof parsed.platform === "string" ? parsed.platform : "linux",
          arch: typeof parsed.arch === "string" ? parsed.arch : "x64",
          address: rinfo.address,
          lanAddresses: Array.isArray(parsed.lanAddresses)
            ? parsed.lanAddresses.filter((v): v is string => typeof v === "string")
            : [rinfo.address],
          daemonPort: typeof parsed.daemonPort === "number" ? parsed.daemonPort : 41235,
          sshPort: typeof parsed.sshPort === "number" ? parsed.sshPort : 22,
          pairingHint: typeof parsed.pairingHint === "string" ? parsed.pairingHint : "****-****",
          capabilities:
            parsed.capabilities && typeof parsed.capabilities === "object" && !Array.isArray(parsed.capabilities)
              ? (parsed.capabilities as LanHostCapabilities)
              : {},
        });
      } catch {
        // Ignore malformed datagrams.
      }
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // Optional on restricted sockets.
      }
      for (const target of [HIVRA_MULTICAST_ADDR, "255.255.255.255", "127.0.0.1"]) {
        try {
          socket.send(probe, 0, probe.length, port, target);
        } catch {
          // Best effort.
        }
      }
    });

    const timer = setTimeout(finish, Math.max(200, Math.min(timeoutMs, 5_000)));
  });

  return { supported: true, hosts };
}

export async function pairLanHostFromControlPlane(
  userId: string,
  input: z.infer<typeof LanHostPairRequestSchema>,
  hubUrl: string,
  fetchImpl: typeof fetch = fetch,
  options: { allowOverwriteExisting?: boolean } = {},
): Promise<{ host: LanHostNodeSummary }> {
  if (!isLocalAuthMode()) {
    throw new Error("LAN pairing is only available in self-hosted local mode.");
  }
  if (!isAllowedLanPairAddress(input.address)) {
    throw new Error("Only private LAN IPv4 addresses (10.x, 172.16-31.x, 192.168.x) or 127.0.0.1 can be paired.");
  }

  const heartbeatToken = issueHostHeartbeatToken();
  const response = await fetchImpl(`http://${input.address}:${input.port}/v1/pair`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      pairingCode: input.pairingCode.trim().toUpperCase(),
      hubUrl: (() => { let s = hubUrl.trim(); while (s.endsWith("/")) s = s.slice(0, -1); return s; })(),
      heartbeatToken,
    }),
    signal: AbortSignal.timeout(8_000),
  });

  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || body.paired !== true) {
    throw new Error(
      typeof body.error === "string"
        ? body.error
        : `Host rejected pairing (${response.status}).`,
    );
  }

  const parsedManifest = LanHostRegisterSchema.parse({
    nodeId: body.nodeId,
    name: input.name || body.name || body.hostname,
    hostname: body.hostname || input.address,
    platform: body.platform === "windows" || body.platform === "darwin" ? body.platform : "linux",
    arch: typeof body.arch === "string" ? body.arch : "x64",
    lanAddresses:
      Array.isArray(body.lanAddresses) && body.lanAddresses.length > 0
        ? body.lanAddresses
        : [input.address],
    daemonPort: typeof body.daemonPort === "number" ? body.daemonPort : input.port,
    sshPort: typeof body.sshPort === "number" ? body.sshPort : 22,
    sshHostFingerprintSha256:
      typeof body.sshHostFingerprintSha256 === "string" ? body.sshHostFingerprintSha256 : null,
    capabilities:
      body.capabilities && typeof body.capabilities === "object" ? body.capabilities : {},
  });

  if (!supabaseAdmin) throw new Error("Database not configured.");
  const { data: existingPairNode, error: existingPairError } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id, status")
    .eq("user_id", userId)
    .eq("node_id", parsedManifest.nodeId)
    .maybeSingle();
  if (existingPairError) {
    throw new Error(`Host paired, but verifying existing node failed: ${existingPairError.message}`);
  }
  if (existingPairNode) {
    if (existingPairNode.status === "revoked") {
      throw new Error("Host node is revoked and cannot be re-paired.");
    }
    if (options.allowOverwriteExisting === false) {
      throw new Error("Host node is already registered; remove it from the dashboard before re-pairing via CLI token.");
    }
  }
  const nowIso = new Date().toISOString();
  const pairRow = {
    user_id: userId,
    node_id: parsedManifest.nodeId,
    name: parsedManifest.name,
    hostname: parsedManifest.hostname,
    platform: parsedManifest.platform,
    arch: parsedManifest.arch,
    lan_addresses: parsedManifest.lanAddresses,
    daemon_port: parsedManifest.daemonPort,
    ssh_port: parsedManifest.sshPort,
    ssh_host_fingerprint_sha256: parsedManifest.sshHostFingerprintSha256 ?? null,
    capabilities: parsedManifest.capabilities,
    heartbeat_token_hash: hashHostHeartbeatToken(heartbeatToken),
    status: "online",
    last_seen_at: nowIso,
    updated_at: nowIso,
  };
  const selectCols =
    "id,node_id,name,hostname,platform,arch,lan_addresses,daemon_port,ssh_port,ssh_host_fingerprint_sha256,capabilities,settings,status,last_seen_at,created_at";
  const hostTable = supabaseAdmin.from("hivra_host_nodes");
  let data: Record<string, unknown> | null = null;
  let error: { code?: string; message?: string } | null = null;

  if (existingPairNode && typeof hostTable.update === "function") {
    const updateRes = await hostTable
      .update(pairRow)
      .eq("user_id", userId)
      .eq("node_id", parsedManifest.nodeId)
      .neq("status", "revoked")
      .select(selectCols)
      .maybeSingle();
    if (updateRes.error) {
      error = updateRes.error;
    } else if (!updateRes.data) {
      throw new Error("Host node is revoked and cannot be re-paired.");
    } else {
      data = updateRes.data as Record<string, unknown>;
    }
  } else if (!existingPairNode && typeof hostTable.insert === "function") {
    const insertRes = await hostTable.insert(pairRow).select(selectCols).single();
    if (!insertRes.error && insertRes.data) {
      data = insertRes.data as Record<string, unknown>;
    } else if ((insertRes.error as { code?: string } | null)?.code === "23505") {
      if (options.allowOverwriteExisting === false) {
        throw new Error("Host node is already registered; remove it from the dashboard before re-pairing via CLI token.");
      }
      const updateRes = await supabaseAdmin
        .from("hivra_host_nodes")
        .update(pairRow)
        .eq("user_id", userId)
        .eq("node_id", parsedManifest.nodeId)
        .neq("status", "revoked")
        .select(selectCols)
        .maybeSingle();
      if (updateRes.error) {
        error = updateRes.error;
      } else if (!updateRes.data) {
        throw new Error("Host node is revoked and cannot be re-paired.");
      } else {
        data = updateRes.data as Record<string, unknown>;
      }
    } else {
      error = insertRes.error;
    }
  } else {
    const upsertRes = await hostTable
      .upsert(pairRow, { onConflict: "user_id,node_id" })
      .select(selectCols)
      .single();
    data = (upsertRes.data as Record<string, unknown> | null) ?? null;
    error = upsertRes.error;
  }

  if (error || !data) {
    throw new Error(`Host paired, but saving registration failed: ${error?.message ?? "unknown error"}`);
  }

  return { host: mapRow(data as Record<string, unknown>) };
}


export const LanHostClaimTokenCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    ttlSeconds: z.number().int().min(60).max(600).default(300),
  });

export function issueHostClaimToken(): string {
  return `hvc_${randomBytes(32).toString("base64url")}`;
}

export async function createLanHostClaimToken(
  userId: string,
  input: z.infer<typeof LanHostClaimTokenCreateSchema> = { ttlSeconds: 300 },
): Promise<{
  id: string;
  claimToken: string;
  expiresAt: string;
  hostName: string | null;
}> {
  const claimToken = issueHostClaimToken();
  const tokenHash = hashHostHeartbeatToken(claimToken);
  const ttlSeconds = input.ttlSeconds ?? 300;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  if (!supabaseAdmin) {
    throw new Error("Database unavailable.");
  }

  const { data, error } = await supabaseAdmin
    .from("hivra_host_claim_tokens")
    .insert({
      user_id: userId,
      token_hash: tokenHash,
      host_name: input.name ?? null,
      expires_at: expiresAt,
    })
    .select("id, expires_at, host_name")
    .single();

  if (error || !data) {
    throw new Error(`Failed to create host claim token: ${error?.message ?? "unknown"}`);
  }

  return {
    id: String(data.id),
    claimToken,
    expiresAt: String(data.expires_at),
    hostName: typeof data.host_name === "string" ? data.host_name : null,
  };
}

export async function claimLanHostWithToken(
  claimToken: string,
  registrationInput: z.infer<typeof LanHostRegisterSchema>,
): Promise<{ host: LanHostNodeSummary; heartbeatToken: string } | null> {
  if (!claimToken || !claimToken.startsWith("hvc_")) {
    return null;
  }

  const nowIso = new Date().toISOString();
  const tokenHash = hashHostHeartbeatToken(claimToken);

  if (!supabaseAdmin) {
    throw new Error("Database unavailable.");
  }

  const { data: consumed, error } = await supabaseAdmin
    .from("hivra_host_claim_tokens")
    .update({
      used_at: nowIso,
      claimed_node_id: registrationInput.nodeId,
    })
    .eq("token_hash", tokenHash)
    .is("used_at", null)
    .gt("expires_at", nowIso)
    .select("id, user_id, host_name")
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to redeem host claim token: ${error.message}`);
  }
  if (!consumed) {
    return null;
  }

  const ownerUserId = String(consumed.user_id);
  const effectiveName =
    typeof consumed.host_name === "string" && consumed.host_name.trim()
      ? consumed.host_name.trim()
      : registrationInput.name;

  return registerLanHostNode(
    ownerUserId,
    {
      ...registrationInput,
      name: effectiveName,
      settings: undefined,
    },
    { allowOverwriteExisting: false },
  );
}


export function redactHostCommandPayload(kind: string, command: string): { command: string; redacted: boolean } {
  if ((kind !== "job_start" && kind !== "shell") || !command || !command.trim().startsWith("{")) {
    return { command, redacted: false };
  }
  try {
    const parsed = JSON.parse(command) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !parsed.env || typeof parsed.env !== "object") {
      return { command, redacted: false };
    }
    const envKeys = Object.keys(parsed.env as Record<string, unknown>);
    if (envKeys.length === 0) return { command, redacted: false };
    const rest: Record<string, unknown> = { ...parsed };
    delete rest.env;
    rest.envRedactedKeys = envKeys;
    return { command: JSON.stringify(rest), redacted: true };
  } catch {
    return { command, redacted: false };
  }
}

function mapCommandRow(
  row: Record<string, unknown>,
  options: { redactSecrets?: boolean } = {},
): LanHostCommandSummary {
  const kindParsed = LanHostCommandKindSchema.safeParse(row.kind);
  const kind = kindParsed.success ? kindParsed.data : "shell";
  const rawStatus = String(row.status ?? "queued");
  const status =
    rawStatus === "running" ||
    rawStatus === "completed" ||
    rawStatus === "failed" ||
    rawStatus === "timed_out" ||
    rawStatus === "cancelled"
      ? rawStatus
      : "queued";
  const rawCommand = String(row.command ?? "");
  const command =
    options.redactSecrets === false
      ? rawCommand
      : redactHostCommandPayload(kind, rawCommand).command;

  return {
    id: String(row.id),
    hostNodeId: String(row.host_node_id),
    kind,
    command,
    cwd: typeof row.cwd === "string" ? row.cwd : null,
    timeoutSeconds: typeof row.timeout_seconds === "number" ? row.timeout_seconds : 60,
    status,
    exitCode: typeof row.exit_code === "number" ? row.exit_code : null,
    stdout: String(row.stdout ?? ""),
    stderr: String(row.stderr ?? ""),
    resultJson:
      row.result_json && typeof row.result_json === "object"
        ? (row.result_json as Record<string, unknown>)
        : null,
    createdAt: String(row.created_at ?? new Date().toISOString()),
    startedAt: typeof row.started_at === "string" ? row.started_at : null,
    completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
  };
}

export async function updateLanHostSettings(
  userId: string,
  hostId: string,
  patch: z.infer<typeof LanHostSettingsPatchSchema>,
  options: { enforceCliHardeningOnly?: boolean } = {},
): Promise<LanHostNodeSummary | null> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");

  const { data: existing, error: fetchError } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("*")
    .eq("id", hostId)
    .eq("user_id", userId)
    .neq("status", "revoked")
    .maybeSingle();

  if (fetchError) throw new Error(`Failed to load host settings: ${fetchError.message}`);
  if (!existing) return null;

  const currentSettings = parseStoredLanHostSettings(existing.settings);
  if (options.enforceCliHardeningOnly) {
    assertCliTokenMonotonicHardening(currentSettings, patch);
  }
  const nextSettings: LanHostSettings = {
    ...currentSettings,
    ...patch,
  };

  let updateQuery = supabaseAdmin
    .from("hivra_host_nodes")
    .update({
      settings: nextSettings,
      updated_at: new Date().toISOString(),
    })
    .eq("id", hostId)
    .eq("user_id", userId)
    .neq("status", "revoked");
  if (typeof existing.updated_at === "string" && existing.updated_at.length > 0) {
    updateQuery = updateQuery.eq("updated_at", existing.updated_at);
  }
  const { data: updated, error: updateError } = await updateQuery
    .select("*")
    .maybeSingle();

  if (updateError) {
    throw new Error(`Failed to save host settings: ${updateError.message}`);
  }
  if (!updated) {
    throw new LanHostConcurrencyError();
  }
  return mapRow(updated as Record<string, unknown>);
}

export async function isLanHostOnline(userId: string, hostId: string): Promise<{ exists: boolean; online: boolean }> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data: hostRow, error: hostError } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id, status, last_seen_at")
    .eq("id", hostId)
    .eq("user_id", userId)
    .neq("status", "revoked")
    .maybeSingle();
  if (hostError) throw new Error(`Failed to verify host node: ${hostError.message}`);
  if (!hostRow) return { exists: false, online: false };
  const seenMs = typeof hostRow.last_seen_at === "string" ? Date.parse(hostRow.last_seen_at) : NaN;
  return { exists: true, online: Number.isFinite(seenMs) && Date.now() - seenMs <= ONLINE_WINDOW_MS };
}

export async function queueLanHostCommand(
  userId: string,
  hostId: string,
  input: z.infer<typeof LanHostCommandCreateSchema>,
  options?: { isAgentCaller?: boolean; requireOnline?: boolean },
): Promise<LanHostCommandSummary> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");

  if (input.kind === "shell" && !input.command.trim()) {
    throw new Error("Command cannot be empty.");
  }

  const { data: hostRow, error: hostError } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id, user_id, status, settings, last_seen_at")
    .eq("id", hostId)
    .eq("user_id", userId)
    .neq("status", "revoked")
    .maybeSingle();

  if (hostError) throw new Error(`Failed to verify host node: ${hostError.message}`);
  if (!hostRow) throw new Error("Host node not found.");

  if (options?.requireOnline) {
    const seenMs = typeof hostRow.last_seen_at === "string" ? Date.parse(hostRow.last_seen_at) : NaN;
    if (!Number.isFinite(seenMs) || Date.now() - seenMs > ONLINE_WINDOW_MS) {
      throw new Error("Cannot inject secrets into an offline host; start the host daemon first.");
    }
  }

  const settings = parseStoredLanHostSettings(hostRow.settings);

  if (options?.isAgentCaller && !settings.allowAgents) {
    throw new Error("Coding-agent access is paused on this host (enable allowAgents in Host Settings).");
  }
  const COMMAND_POLICY: Record<LanHostCommandKind, "remote" | "screen"> = {
    shell: "remote",
    power: "remote",
    file_read: "remote",
    file_write: "remote",
    job_start: "remote",
    job_status: "remote",
    job_logs: "remote",
    job_kill: "remote",
    service_list: "remote",
    sync_apply: "remote",
    sync_status: "remote",
    sync_pause: "remote",
    sync_resume: "remote",
    sync_terminate: "remote",
    http_proxy: "remote",
    nas_mount: "remote",
    nas_status: "remote",
    screenshot: "screen",
    input: "screen",
    desktop_stream_info: "screen",
  };
  const policyGate = COMMAND_POLICY[input.kind];
  if (policyGate === "remote" && !settings.allowRemoteCommands) {
    throw new Error("Remote terminal commands are disabled in this host's Customize settings.");
  }
  if (policyGate === "screen" && !settings.allowScreenStream) {
    throw new Error("Remote desktop screen control is disabled in this host's Customize settings.");
  }

  const { data, error } = await supabaseAdmin
    .from("hivra_host_commands")
    .insert({
      host_node_id: hostId,
      user_id: userId,
      kind: input.kind,
      command: input.command,
      cwd: input.cwd ?? null,
      timeout_seconds: input.timeoutSeconds,
      status: "queued",
    })
    .select("*")
    .single();

  if (error || !data) {
    throw new Error(`Failed to queue host command: ${error?.message ?? "unknown"}`);
  }
  return mapCommandRow(data as Record<string, unknown>);
}

export async function listLanHostCommands(
  userId: string,
  hostId: string,
  limit = 20,
): Promise<LanHostCommandSummary[]> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const clamped = Math.max(1, Math.min(50, Math.floor(limit)));
  const { data, error } = await supabaseAdmin
    .from("hivra_host_commands")
    .select("*")
    .eq("user_id", userId)
    .eq("host_node_id", hostId)
    .order("created_at", { ascending: false })
    .limit(clamped);

  if (error) throw new Error(`Failed to list host commands: ${error.message}`);
  return (data ?? []).map((row) => mapCommandRow(row as Record<string, unknown>));
}

export async function getLanHostCommandById(
  userId: string,
  hostId: string,
  commandId: string,
): Promise<LanHostCommandSummary | null> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_host_commands")
    .select("*")
    .eq("id", commandId)
    .eq("user_id", userId)
    .eq("host_node_id", hostId)
    .maybeSingle();

  if (error) throw new Error(`Failed to load host command: ${error.message}`);
  return data ? mapCommandRow(data as Record<string, unknown>) : null;
}

export async function cancelQueuedLanHostCommand(
  userId: string,
  hostId: string,
  commandId: string,
): Promise<void> {
  if (!supabaseAdmin) return;
  const { data: existingCmd } = await supabaseAdmin
    .from("hivra_host_commands")
    .select("kind, command")
    .eq("id", commandId)
    .eq("user_id", userId)
    .eq("host_node_id", hostId)
    .eq("status", "queued")
    .maybeSingle();
  const updatePayload: Record<string, unknown> = {
    status: "cancelled",
    completed_at: new Date().toISOString(),
  };
  if (existingCmd) {
    const scrubbed = redactHostCommandPayload(
      String(existingCmd.kind ?? ""),
      String(existingCmd.command ?? ""),
    );
    if (scrubbed.redacted) {
      updatePayload.command = scrubbed.command;
    }
  }
  const { error } = await supabaseAdmin
    .from("hivra_host_commands")
    .update(updatePayload)
    .eq("id", commandId)
    .eq("user_id", userId)
    .eq("host_node_id", hostId)
    .eq("status", "queued");
  if (error) {
    throw new Error(`Failed to cancel queued command: ${error.message}`);
  }
}

export async function pollLanHostCommand(
  heartbeatToken: string,
  payload: z.infer<typeof LanHostHeartbeatSchema>,
): Promise<
  | { ok: false }
  | {
      ok: true;
      hostId: string;
      settings: LanHostSettings;
      command: LanHostCommandSummary | null;
    }
> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (!heartbeatToken || !heartbeatToken.startsWith("hvn_")) return { ok: false };

  const tokenHash = hashHostHeartbeatToken(heartbeatToken);
  const nowIso = new Date().toISOString();
  const updateBody: Record<string, unknown> = {
    status: "online",
    last_seen_at: nowIso,
    updated_at: nowIso,
  };
  if (payload.lanAddresses) updateBody.lan_addresses = payload.lanAddresses;
  if (payload.daemonPort) updateBody.daemon_port = payload.daemonPort;
  if (payload.capabilities) updateBody.capabilities = payload.capabilities;

  const { data: hostRow, error: hostError } = await supabaseAdmin
    .from("hivra_host_nodes")
    .update(updateBody)
    .eq("heartbeat_token_hash", tokenHash)
    .eq("node_id", payload.nodeId)
    .neq("status", "revoked")
    .select("id, settings")
    .maybeSingle();

  if (hostError) throw new Error(`Failed to poll host status: ${hostError.message}`);
  if (!hostRow) return { ok: false };

  const hostId = String(hostRow.id);
  const settings = parseStoredLanHostSettings(hostRow.settings);

  const { data: nextRows, error: nextError } = await supabaseAdmin
    .from("hivra_host_commands")
    .select("id")
    .eq("host_node_id", hostId)
    .eq("status", "queued")
    .order("created_at", { ascending: true })
    .limit(1);

  if (nextError || !nextRows || nextRows.length === 0) {
    return { ok: true, hostId, settings, command: null };
  }

  const nextId = String(nextRows[0].id);
  const { data: claimed, error: claimError } = await supabaseAdmin
    .from("hivra_host_commands")
    .update({
      status: "running",
      started_at: nowIso,
    })
    .eq("id", nextId)
    .eq("host_node_id", hostId)
    .eq("status", "queued")
    .select("*")
    .maybeSingle();

  if (claimError || !claimed) {
    return { ok: true, hostId, settings, command: null };
  }

  const claimedRow = claimed as Record<string, unknown>;
  const scrubbed = redactHostCommandPayload(String(claimedRow.kind ?? ""), String(claimedRow.command ?? ""));
  if (scrubbed.redacted) {
    try {
      const { error: scrubError } = await supabaseAdmin
        .from("hivra_host_commands")
        .update({ command: scrubbed.command })
        .eq("id", nextId);
      if (scrubError) {
        log.warn("Failed to scrub secret payload after command claim", { source: "lan-hosts", errorMessage: scrubError.message });
      }
    } catch (scrubErr) {
      log.warn("Failed to scrub secret payload after command claim", { source: "lan-hosts", errorMessage: scrubErr instanceof Error ? scrubErr.message : String(scrubErr) });
    }
  }

  return {
    ok: true,
    hostId,
    settings,
    command: mapCommandRow(claimedRow, { redactSecrets: false }),
  };
}

export async function completeLanHostCommand(
  heartbeatToken: string,
  commandId: string,
  result: z.infer<typeof LanHostCommandResultSchema>,
): Promise<LanHostCommandSummary | null> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (!heartbeatToken || !heartbeatToken.startsWith("hvn_")) return null;

  const tokenHash = hashHostHeartbeatToken(heartbeatToken);
  const { data: hostRow, error: hostError } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id")
    .eq("heartbeat_token_hash", tokenHash)
    .neq("status", "revoked")
    .maybeSingle();

  if (hostError) throw new Error(`Failed to verify host token: ${hostError.message}`);
  if (!hostRow) return null;

  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("hivra_host_commands")
    .update({
      status: result.status,
      exit_code: result.exitCode ?? null,
      stdout: result.stdout.slice(0, 65536),
      stderr: result.stderr.slice(0, 65536),
      result_json: result.resultJson ?? null,
      completed_at: nowIso,
    })
    .eq("id", commandId)
    .eq("host_node_id", String(hostRow.id))
    .eq("status", "running")
    .select("*")
    .maybeSingle();

  if (error) throw new Error(`Failed to save command result: ${error.message}`);
  if (!data) return null;

  const completedRow = data as Record<string, unknown>;
  const scrubbedOnComplete = redactHostCommandPayload(
    String(completedRow.kind ?? ""),
    String(completedRow.command ?? ""),
  );
  if (scrubbedOnComplete.redacted) {
    try {
      await supabaseAdmin
        .from("hivra_host_commands")
        .update({ command: scrubbedOnComplete.command })
        .eq("id", commandId);
    } catch {
      // Best-effort scrub; mapCommandRow redacts on reads.
    }
  }

  await supabaseAdmin
    .from("hivra_host_nodes")
    .update({ last_seen_at: nowIso, updated_at: nowIso })
    .eq("id", String(hostRow.id));

  return mapCommandRow(data as Record<string, unknown>);
}
