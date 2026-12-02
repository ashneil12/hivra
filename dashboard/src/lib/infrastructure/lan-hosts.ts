import "server-only";

import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { z } from "zod";

import { isLocalAuthMode } from "@/lib/self-host/config";
import { supabaseAdmin } from "@/lib/supabase";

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
  })
  .strict();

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
    capabilities: LanHostCapabilitiesSchema.default({}),
  })
  .strict();

export const LanHostHeartbeatSchema = z
  .object({
    nodeId: z.string().trim().min(3).max(80),
    lanAddresses: z.array(z.string().trim().min(7).max(45)).max(16).optional(),
    daemonPort: z.number().int().min(1).max(65535).optional(),
    capabilities: LanHostCapabilitiesSchema.optional(),
  })
  .strict();

export const LanHostPairRequestSchema = z
  .object({
    address: z.string().trim().min(7).max(45),
    port: z.number().int().min(1).max(65535).default(41235),
    pairingCode: z.string().trim().min(4).max(32),
    name: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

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
      "id,node_id,name,hostname,platform,arch,lan_addresses,daemon_port,ssh_port,ssh_host_fingerprint_sha256,capabilities,status,last_seen_at,created_at",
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
): Promise<{ host: LanHostNodeSummary; heartbeatToken: string }> {
  if (!supabaseAdmin) throw new Error("Database not configured.");
  const heartbeatToken = issueHostHeartbeatToken();
  const heartbeatTokenHash = hashHostHeartbeatToken(heartbeatToken);
  const nowIso = new Date().toISOString();

  const { data, error } = await supabaseAdmin
    .from("hivra_host_nodes")
    .upsert(
      {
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
      },
      { onConflict: "user_id,node_id" },
    )
    .select(
      "id,node_id,name,hostname,platform,arch,lan_addresses,daemon_port,ssh_port,ssh_host_fingerprint_sha256,capabilities,status,last_seen_at,created_at",
    )
    .single();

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
        if (typeof parsed.nonce === "string" && parsed.nonce && parsed.nonce !== nonce) return;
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
): Promise<{ host: LanHostNodeSummary }> {
  if (!isAllowedLanPairAddress(input.address)) {
    throw new Error("Only private LAN IPv4 addresses (10.x, 172.16-31.x, 192.168.x) or 127.0.0.1 can be paired.");
  }

  const heartbeatToken = issueHostHeartbeatToken();
  const response = await fetchImpl(`http://${input.address}:${input.port}/v1/pair`, {
    method: "POST",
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
  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("hivra_host_nodes")
    .upsert(
      {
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
      },
      { onConflict: "user_id,node_id" },
    )
    .select(
      "id,node_id,name,hostname,platform,arch,lan_addresses,daemon_port,ssh_port,ssh_host_fingerprint_sha256,capabilities,status,last_seen_at,created_at",
    )
    .single();

  if (error || !data) {
    throw new Error(`Host paired, but saving registration failed: ${error?.message ?? "unknown error"}`);
  }

  return { host: mapRow(data as Record<string, unknown>) };
}


export const LanHostClaimTokenCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    ttlSeconds: z.number().int().min(60).max(600).default(300),
  })
  .strict();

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

  return registerLanHostNode(ownerUserId, {
    ...registrationInput,
    name: effectiveName,
  });
}
