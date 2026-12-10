import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash, randomInt } from "node:crypto";

import { authorizeNetworkRequest, type AuthzStore } from "./authorize";
import { detectSensitiveMemoryContent } from "./brain-markdown";
import { AgentNetworkError, appendAudit } from "./store";

export const MESH_MAX_HOP_DEPTH = 3;
export const MESH_MAX_BODY_CHARS = 8192;
export const MESH_DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MESH_MAX_TTL_SECONDS = 90 * 24 * 60 * 60;
export const MESH_MAX_ARTIFACT_BYTES = 500 * 1024 * 1024;
export const MESH_MAX_INLINE_ARTIFACT_BYTES = 256 * 1024;
export const MESH_VALID_STATES = ["working", "idle", "blocked", "done", "offline"] as const;
export const MESH_VALID_KINDS = ["note", "question", "answer", "handoff", "status_ping"] as const;
export const MESH_VALID_DELIVERY_MODES = ["inbox", "wake_sync", "wake_async"] as const;
export const MESH_VALID_ARTIFACT_KINDS = [
  "file",
  "diff",
  "media",
  "video",
  "image",
  "audio",
  "snippet",
  "archive",
] as const;

export type MeshPeerState = (typeof MESH_VALID_STATES)[number];
export type MeshMessageKind = (typeof MESH_VALID_KINDS)[number];
export type MeshDeliveryMode = (typeof MESH_VALID_DELIVERY_MODES)[number];
export type MeshArtifactKind = (typeof MESH_VALID_ARTIFACT_KINDS)[number];

const BLOCKED_ARTIFACT_FILENAME_RE =
  /(?:^|[._/-])(?:env|secrets?|credentials?|id_rsa|id_ed25519|private[_-]?key|keychain|cookies?|tokens?)(?:$|[._/-])|\.(?:pem|key|p12|pfx|kdbx)$/i;

export function isBlockedArtifactFilename(rawName: string): boolean {
  const clean = String(rawName || "").trim();
  if (!clean) return true;
  if (clean.includes("..") || clean.includes("/") || clean.includes("\\")) return true;
  return BLOCKED_ARTIFACT_FILENAME_RE.test(clean);
}

export function sanitizeArtifactFilename(rawName: string): string {
  const base = String(rawName || "").trim().replace(/^.*[/\\]/, "");
  const cleaned = base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/\s+/g, " ").trim().slice(0, 180);
  return cleaned || "file";
}

export interface MeshPresenceRow {
  org_id: string;
  principal_id: string;
  peer_id: string;
  runtime: string;
  location: "local" | "cloud";
  host_label: string;
  computer_id: string | null;
  repo_label: string | null;
  git_branch: string | null;
  state: MeshPeerState;
  summary: string;
  capabilities: string[];
  updated_at: string;
  expires_at: string;
}

export interface MeshPresenceRecord {
  orgId: string;
  principalId: string;
  peerId: string;
  runtime: string;
  location: "local" | "cloud";
  hostLabel: string;
  computerId: string | null;
  repoLabel: string | null;
  gitBranch: string | null;
  state: MeshPeerState;
  summary: string;
  capabilities: string[];
  updatedAt: string;
  expiresAt: string;
}

export interface MeshMessageRow {
  org_id: string;
  message_id: string;
  thread_id: string;
  in_reply_to?: string | null;
  from_principal_id: string;
  to_principal_id: string;
  from_peer_id: string;
  to_peer_id: string;
  kind: MeshMessageKind;
  delivery_mode: MeshDeliveryMode;
  hop_depth: number;
  trace_id: string;
  body_md: string;
  artifacts: unknown;
  status: "queued" | "delivered" | "answered" | "expired" | "rejected";
  created_at: string;
  expires_at: string;
  acked_at: string | null;
}

export interface MeshMessageRecord {
  orgId: string;
  messageId: string;
  threadId: string;
  inReplyTo: string | null;
  fromPrincipalId: string;
  toPrincipalId: string;
  fromPeerId: string;
  toPeerId: string;
  kind: MeshMessageKind;
  deliveryMode: MeshDeliveryMode;
  hopDepth: number;
  traceId: string;
  bodyMd: string;
  artifacts: unknown[];
  status: "queued" | "delivered" | "answered" | "expired" | "rejected";
  createdAt: string;
  expiresAt: string;
  ackedAt: string | null;
  untrustedFraming: true;
}

export interface MeshArtifactRow {
  org_id: string;
  artifact_id: string;
  owner_principal_id: string;
  from_peer_id: string;
  thread_id: string | null;
  name: string;
  kind: MeshArtifactKind;
  content_type: string;
  size_bytes: number;
  sha256: string | null;
  storage_backend: "supabase_storage" | "r2" | "inline";
  storage_key: string | null;
  inline_content: string | null;
  status: "pending" | "ready" | "deleted";
  created_at: string;
  expires_at: string;
}

export interface MeshArtifactRecord {
  orgId: string;
  artifactId: string;
  ownerPrincipalId: string;
  fromPeerId: string;
  threadId: string | null;
  name: string;
  kind: MeshArtifactKind;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
  storageBackend: "supabase_storage" | "r2" | "inline";
  storageKey: string | null;
  inlineContent?: string | null;
  status: "pending" | "ready" | "deleted";
  createdAt: string;
  expiresAt: string;
}

function mapPresenceRow(row: MeshPresenceRow): MeshPresenceRecord {
  return {
    orgId: row.org_id,
    principalId: row.principal_id,
    peerId: row.peer_id,
    runtime: row.runtime,
    location: row.location,
    hostLabel: row.host_label,
    computerId: row.computer_id ?? null,
    repoLabel: row.repo_label ?? null,
    gitBranch: row.git_branch ?? null,
    state: row.state,
    summary: row.summary ?? "",
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

function mapMessageRow(row: MeshMessageRow): MeshMessageRecord {
  return {
    orgId: row.org_id,
    messageId: row.message_id,
    threadId: row.thread_id,
    inReplyTo: row.in_reply_to ?? null,
    fromPrincipalId: row.from_principal_id,
    toPrincipalId: row.to_principal_id,
    fromPeerId: row.from_peer_id,
    toPeerId: row.to_peer_id,
    kind: row.kind,
    deliveryMode: row.delivery_mode,
    hopDepth: row.hop_depth,
    traceId: row.trace_id,
    bodyMd: row.body_md,
    artifacts: Array.isArray(row.artifacts) ? row.artifacts : [],
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ackedAt: row.acked_at ?? null,
    untrustedFraming: true,
  };
}

function mapArtifactRow(row: MeshArtifactRow, includeInlineContent = false): MeshArtifactRecord {
  return {
    orgId: row.org_id,
    artifactId: row.artifact_id,
    ownerPrincipalId: row.owner_principal_id,
    fromPeerId: row.from_peer_id,
    threadId: row.thread_id ?? null,
    name: row.name,
    kind: row.kind,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256 ?? null,
    storageBackend: row.storage_backend,
    storageKey: row.storage_key ?? null,
    ...(includeInlineContent && row.inline_content !== null ? { inlineContent: row.inline_content } : {}),
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

function statusFromRpcError(code?: string): number {
  switch (code) {
    case "HN403":
      return 403;
    case "HN404":
      return 404;
    case "HN409":
      return 409;
    case "HN422":
    case "23514":
    case "23502":
    case "23503":
      return 422;
    case "HN429":
      return 429;
    default:
      return 500;
  }
}

function throwRpcFailure(op: string, error: { code?: string; message?: string }): never {
  const status = statusFromRpcError(error.code);
  const msg = status >= 500 ? `${op} failed` : (error.message ?? `${op} refused`).replace(/^hivra_mesh:\s*/, "");
  throw new AgentNetworkError(msg, status, error.code);
}

/**
 * Authorizes a principal for mesh operations.
 * Personal orgs (organization of one) with Shared Memory enabled allow joined
 * sibling principals to coordinate automatically; team orgs enforce B1 a2a.send edges.
 */
export async function authorizeMeshAction(
  db: SupabaseClient,
  authzStore: AuthzStore,
  input: {
    orgId: string;
    principalId: string;
    peerPrincipalId?: string;
    action: "presence" | "send";
  },
): Promise<{ allow: boolean; reason: string; orgKind: string }> {
  const { data: orgRow } = await db
    .from("hivra_orgs")
    .select("kind")
    .eq("id", input.orgId)
    .maybeSingle();

  const orgKind = String(orgRow?.kind ?? "team");

  const selfDecision = await authorizeNetworkRequest(authzStore, {
    orgId: input.orgId,
    principalId: input.principalId,
    action: "brain.read",
    source: "org",
  });
  if (!selfDecision.allow) {
    return { allow: false, reason: selfDecision.reason, orgKind };
  }

  if (input.action === "presence") {
    return { allow: true, reason: "ok", orgKind };
  }

  if (!input.peerPrincipalId) {
    return { allow: false, reason: "missing_peer_principal", orgKind };
  }

  if (orgKind === "personal") {
    const { data: targetRow } = await db
      .from("hivra_principals")
      .select("state")
      .eq("org_id", input.orgId)
      .eq("id", input.peerPrincipalId)
      .maybeSingle();

    if (!targetRow || targetRow.state !== "joined") {
      return { allow: false, reason: "peer_not_joined", orgKind };
    }
    return { allow: true, reason: "personal_org_mesh", orgKind };
  }

  const edgeDecision = await authorizeNetworkRequest(authzStore, {
    orgId: input.orgId,
    principalId: input.principalId,
    action: "a2a.send",
    peerPrincipalId: input.peerPrincipalId,
  });
  return { allow: edgeDecision.allow, reason: edgeDecision.reason, orgKind };
}

export async function targetPeerSupportsCloudWake(
  db: SupabaseClient,
  input: { orgId: string; toPeerId: string; toPrincipalId: string },
): Promise<boolean> {
  const peers = await listMeshPresence(db, input.orgId);
  const match = peers.find(
    (p) =>
      p.peerId === input.toPeerId &&
      p.principalId === input.toPrincipalId &&
      p.location === "local",
  );
  if (!match) return false;
  return Array.isArray(match.capabilities) && match.capabilities.includes("cloud_wake");
}

export async function upsertMeshPresence(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    peerId: string;
    runtime: string;
    location: "local" | "cloud";
    hostLabel: string;
    computerId?: string | null;
    repoLabel?: string | null;
    gitBranch?: string | null;
    state: MeshPeerState;
    summary?: string;
    capabilities?: string[];
    ttlSeconds?: number;
  },
): Promise<MeshPresenceRecord> {
  const { data, error } = await db.rpc("hivra_mesh_upsert_presence", {
    p_org_id: input.orgId,
    p_principal_id: input.principalId,
    p_peer_id: input.peerId,
    p_runtime: input.runtime,
    p_location: input.location,
    p_host_label: input.hostLabel,
    p_computer_id: input.computerId ?? null,
    p_repo_label: input.repoLabel ?? null,
    p_git_branch: input.gitBranch ?? null,
    p_state: input.state,
    p_summary: input.summary ?? "",
    p_capabilities: input.capabilities ?? [],
    p_ttl_seconds: input.ttlSeconds ?? 90,
  });
  if (error) throwRpcFailure("upsert mesh presence", error);
  return mapPresenceRow(data as MeshPresenceRow);
}

export async function listMeshPresence(
  db: SupabaseClient,
  orgId: string,
): Promise<MeshPresenceRecord[]> {
  const { data, error } = await db.rpc("hivra_mesh_list_presence", {
    p_org_id: orgId,
  });
  if (error) throwRpcFailure("list mesh presence", error);
  const rows = Array.isArray(data) ? (data as MeshPresenceRow[]) : [];
  return rows.map(mapPresenceRow);
}

export async function enqueueMeshMessage(
  db: SupabaseClient,
  input: {
    orgId: string;
    messageId: string;
    threadId: string;
    inReplyTo?: string | null;
    fromPrincipalId: string;
    toPrincipalId: string;
    fromPeerId: string;
    toPeerId: string;
    kind: MeshMessageKind;
    deliveryMode: MeshDeliveryMode;
    hopDepth: number;
    traceId: string;
    bodyMd: string;
    artifacts?: unknown[];
    ttlSeconds?: number;
    maxPerHour?: number;
  },
): Promise<MeshMessageRecord> {
  if (!Number.isInteger(input.hopDepth) || input.hopDepth < 0 || input.hopDepth > MESH_MAX_HOP_DEPTH) {
    throw new AgentNetworkError(`hop_depth must be between 0 and ${MESH_MAX_HOP_DEPTH}`, 422, "HN422");
  }
  const trimmedBody = String(input.bodyMd ?? "").trim();
  if (!trimmedBody || trimmedBody.length > MESH_MAX_BODY_CHARS) {
    throw new AgentNetworkError(`body must be between 1 and ${MESH_MAX_BODY_CHARS} chars`, 422, "HN422");
  }
  const sensitive = detectSensitiveMemoryContent(trimmedBody);
  if (!sensitive.ok) {
    throw new AgentNetworkError(
      sensitive.message || `Refused to send peer message containing potential secret (${sensitive.kind})`,
      422,
      "HN422",
    );
  }

  const ttlSeconds = Math.max(
    60,
    Math.min(
      typeof input.ttlSeconds === "number" && Number.isFinite(input.ttlSeconds)
        ? Math.floor(input.ttlSeconds)
        : MESH_DEFAULT_TTL_SECONDS,
      MESH_MAX_TTL_SECONDS,
    ),
  );

  const { data, error } = await db.rpc("hivra_mesh_enqueue_message_v2", {
    p_org_id: input.orgId,
    p_message_id: input.messageId,
    p_thread_id: input.threadId,
    p_from_principal_id: input.fromPrincipalId,
    p_to_principal_id: input.toPrincipalId,
    p_from_peer_id: input.fromPeerId,
    p_to_peer_id: input.toPeerId,
    p_kind: input.kind,
    p_delivery_mode: input.deliveryMode,
    p_hop_depth: input.hopDepth,
    p_trace_id: input.traceId,
    p_body_md: trimmedBody,
    p_artifacts: input.artifacts ?? [],
    p_ttl_seconds: ttlSeconds,
    p_max_per_hour: input.maxPerHour ?? 60,
    p_in_reply_to: input.inReplyTo ?? null,
  });
  if (error) throwRpcFailure("enqueue mesh message", error);

  const mapped = mapMessageRow(data as MeshMessageRow);
  if (mapped.fromPrincipalId !== input.fromPrincipalId) {
    throw new AgentNetworkError("Message ID already belongs to another principal", 409, "HN409");
  }
  const digest = createHash("sha256").update(trimmedBody, "utf8").digest("hex");
  await appendAudit(db, {
    orgId: input.orgId,
    action: "mesh.message.send",
    actorPrincipalId: input.fromPrincipalId,
    subjectPrincipalId: input.toPrincipalId,
    resource: `peer:${input.toPeerId}`.slice(0, 256),
    decision: "allow",
    rule: "mesh:send",
    digest,
    sizeBytes: Buffer.byteLength(trimmedBody, "utf8"),
    detail: {
      messageId: mapped.messageId,
      threadId: mapped.threadId,
      inReplyTo: mapped.inReplyTo,
      kind: mapped.kind,
      deliveryMode: mapped.deliveryMode,
      hopDepth: mapped.hopDepth,
    },
  }).catch(() => {});

  return mapped;
}

export async function listMeshInbox(
  db: SupabaseClient,
  input: {
    orgId: string;
    toPrincipalId: string;
    toPeerId?: string | null;
    includeDelivered?: boolean;
    limit?: number;
  },
): Promise<MeshMessageRecord[]> {
  const { data, error } = await db.rpc("hivra_mesh_list_inbox", {
    p_org_id: input.orgId,
    p_to_principal_id: input.toPrincipalId,
    p_to_peer_id: input.toPeerId ?? null,
    p_include_delivered: Boolean(input.includeDelivered),
    p_limit: input.limit ?? 50,
  });
  if (error) throwRpcFailure("list mesh inbox", error);
  const rows = Array.isArray(data) ? (data as MeshMessageRow[]) : [];
  return rows.map(mapMessageRow);
}

export async function listMeshHistory(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    orgWide?: boolean;
    peerId?: string | null;
    threadId?: string | null;
    query?: string | null;
    before?: string | null;
    limit?: number;
  },
): Promise<MeshMessageRecord[]> {
  const { data, error } = await db.rpc("hivra_mesh_list_history", {
    p_org_id: input.orgId,
    p_principal_id: input.principalId,
    p_org_wide: Boolean(input.orgWide),
    p_peer_id: input.peerId ?? null,
    p_thread_id: input.threadId ?? null,
    p_query: input.query ?? null,
    p_before: input.before ?? null,
    p_limit: Math.max(1, Math.min(input.limit ?? 50, 200)),
  });
  if (error) throwRpcFailure("list mesh history", error);
  const rows = Array.isArray(data) ? (data as MeshMessageRow[]) : [];
  return rows.map(mapMessageRow);
}

export async function ackMeshMessage(
  db: SupabaseClient,
  input: {
    orgId: string;
    messageId: string;
    toPrincipalId: string;
    status?: "delivered" | "answered" | "rejected";
  },
): Promise<MeshMessageRecord> {
  const { data, error } = await db.rpc("hivra_mesh_ack_message", {
    p_org_id: input.orgId,
    p_message_id: input.messageId,
    p_to_principal_id: input.toPrincipalId,
    p_status: input.status ?? "delivered",
  });
  if (error) throwRpcFailure("ack mesh message", error);
  return mapMessageRow(data as MeshMessageRow);
}

export async function createMeshArtifact(
  db: SupabaseClient,
  input: {
    orgId: string;
    artifactId: string;
    ownerPrincipalId: string;
    fromPeerId: string;
    threadId?: string | null;
    name: string;
    kind: MeshArtifactKind;
    contentType: string;
    sizeBytes: number;
    sha256?: string | null;
    storageBackend: "supabase_storage" | "r2" | "inline";
    storageKey?: string | null;
    inlineContent?: string | null;
    status?: "pending" | "ready";
    ttlSeconds?: number;
  },
): Promise<MeshArtifactRecord> {
  const cleanName = sanitizeArtifactFilename(input.name);
  if (isBlockedArtifactFilename(cleanName)) {
    throw new AgentNetworkError(`Refused to share sensitive or invalid filename: ${cleanName}`, 422, "HN422");
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1 || input.sizeBytes > MESH_MAX_ARTIFACT_BYTES) {
    throw new AgentNetworkError(`size_bytes must be between 1 and ${MESH_MAX_ARTIFACT_BYTES}`, 422, "HN422");
  }
  if (input.storageBackend === "inline") {
    const text = String(input.inlineContent ?? "");
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen < 1 || byteLen > MESH_MAX_INLINE_ARTIFACT_BYTES) {
      throw new AgentNetworkError(
        `Inline artifact content must be 1..${MESH_MAX_INLINE_ARTIFACT_BYTES} bytes`,
        422,
        "HN422",
      );
    }
    const sensitive = detectSensitiveMemoryContent(text);
    if (!sensitive.ok) {
      throw new AgentNetworkError(
        sensitive.message || `Refused to share artifact containing potential secret (${sensitive.kind})`,
        422,
        "HN422",
      );
    }
  }

  const ttlSeconds = Math.max(
    300,
    Math.min(
      typeof input.ttlSeconds === "number" && Number.isFinite(input.ttlSeconds)
        ? Math.floor(input.ttlSeconds)
        : MESH_DEFAULT_TTL_SECONDS,
      MESH_MAX_TTL_SECONDS,
    ),
  );

  const { data, error } = await db.rpc("hivra_mesh_create_artifact", {
    p_org_id: input.orgId,
    p_artifact_id: input.artifactId,
    p_owner_principal_id: input.ownerPrincipalId,
    p_from_peer_id: input.fromPeerId,
    p_thread_id: input.threadId ?? null,
    p_name: cleanName,
    p_kind: input.kind,
    p_content_type: input.contentType,
    p_size_bytes: input.sizeBytes,
    p_sha256: input.sha256 ?? null,
    p_storage_backend: input.storageBackend,
    p_storage_key: input.storageKey ?? null,
    p_inline_content: input.inlineContent ?? null,
    p_status: input.status ?? (input.storageBackend === "inline" ? "ready" : "pending"),
    p_ttl_seconds: ttlSeconds,
  });
  if (error) throwRpcFailure("create mesh artifact", error);

  const mapped = mapArtifactRow(data as MeshArtifactRow, false);
  await appendAudit(db, {
    orgId: input.orgId,
    action: "mesh.artifact.create",
    actorPrincipalId: input.ownerPrincipalId,
    resource: `artifact:${mapped.artifactId}`.slice(0, 256),
    decision: "allow",
    rule: "mesh:artifact_create",
    digest: mapped.sha256 ?? undefined,
    sizeBytes: mapped.sizeBytes,
    detail: {
      artifactId: mapped.artifactId,
      name: mapped.name,
      kind: mapped.kind,
      contentType: mapped.contentType,
      storageBackend: mapped.storageBackend,
    },
  }).catch(() => {});

  return mapped;
}

export async function completeMeshArtifact(
  db: SupabaseClient,
  input: {
    orgId: string;
    artifactId: string;
    ownerPrincipalId: string;
    sha256?: string | null;
    sizeBytes?: number | null;
  },
): Promise<MeshArtifactRecord> {
  const { data, error } = await db.rpc("hivra_mesh_complete_artifact", {
    p_org_id: input.orgId,
    p_artifact_id: input.artifactId,
    p_owner_principal_id: input.ownerPrincipalId,
    p_sha256: input.sha256 ?? null,
    p_size_bytes: input.sizeBytes ?? null,
  });
  if (error) throwRpcFailure("complete mesh artifact", error);
  return mapArtifactRow(data as MeshArtifactRow, false);
}

export async function getMeshArtifact(
  db: SupabaseClient,
  input: { orgId: string; artifactId: string; includeInlineContent?: boolean },
): Promise<MeshArtifactRecord | null> {
  const { data, error } = await db.rpc("hivra_mesh_get_artifact", {
    p_org_id: input.orgId,
    p_artifact_id: input.artifactId,
  });
  if (error) throwRpcFailure("get mesh artifact", error);
  const row = Array.isArray(data) ? (data[0] as MeshArtifactRow | undefined) : (data as MeshArtifactRow | null);
  if (!row || !row.artifact_id) return null;
  return mapArtifactRow(row, Boolean(input.includeInlineContent));
}

export async function listMeshArtifacts(
  db: SupabaseClient,
  input: { orgId: string; threadId?: string | null; limit?: number },
): Promise<MeshArtifactRecord[]> {
  const { data, error } = await db.rpc("hivra_mesh_list_artifacts", {
    p_org_id: input.orgId,
    p_thread_id: input.threadId ?? null,
    p_limit: Math.max(1, Math.min(input.limit ?? 50, 100)),
  });
  if (error) throwRpcFailure("list mesh artifacts", error);
  const rows = Array.isArray(data) ? (data as MeshArtifactRow[]) : [];
  return rows.map((row) => mapArtifactRow(row, false));
}

const JOIN_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateMeshJoinUserCode(): string {
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += JOIN_CODE_ALPHABET[randomInt(0, JOIN_CODE_ALPHABET.length)];
    if (i === 3) out += "-";
  }
  return out;
}

export function normalizeMeshJoinUserCode(raw: string): string | null {
  const compact = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (compact.length !== 8) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

export interface MeshJoinRequestPreview {
  requestId: string;
  userCode: string;
  name: string;
  runtime: string;
  alias: string | null;
  location: "local" | "cloud";
  status: "pending" | "approved" | "denied" | "expired" | "consumed";
  createdAt: string;
  expiresAt: string;
}

export interface MeshJoinPollResult {
  requestId: string;
  status: "pending" | "approved" | "denied" | "expired" | "consumed";
  orgId: string | null;
  principalId: string | null;
  joinNonce: string | null;
  peerId: string | null;
  name: string;
  runtime: string;
  alias: string | null;
  location: "local" | "cloud";
  expiresAt: string;
}

export async function createMeshJoinRequest(
  db: SupabaseClient,
  input: {
    requestId: string;
    userCode: string;
    pollTokenHash: string;
    name: string;
    runtime: string;
    alias?: string | null;
    location?: "local" | "cloud";
    ttlSeconds?: number;
  },
): Promise<MeshJoinRequestPreview> {
  const { data, error } = await db.rpc("hivra_mesh_create_join_request", {
    p_request_id: input.requestId,
    p_user_code: input.userCode,
    p_poll_token_hash: input.pollTokenHash,
    p_name: input.name,
    p_runtime: input.runtime,
    p_alias: input.alias ?? null,
    p_location: input.location === "local" ? "local" : "cloud",
    p_ttl_seconds: input.ttlSeconds ?? 600,
  });
  if (error) throwRpcFailure("create mesh join request", error);
  const row = data as Record<string, unknown>;
  return {
    requestId: String(row.request_id),
    userCode: String(row.user_code),
    name: String(row.name),
    runtime: String(row.runtime),
    alias: row.alias ? String(row.alias) : null,
    location: row.location === "local" ? "local" : "cloud",
    status: String(row.status) as MeshJoinRequestPreview["status"],
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
  };
}

export async function lookupMeshJoinRequestByCode(
  db: SupabaseClient,
  userCode: string,
): Promise<MeshJoinRequestPreview | null> {
  const normalized = normalizeMeshJoinUserCode(userCode);
  if (!normalized) return null;
  const { data, error } = await db.rpc("hivra_mesh_lookup_join_request_by_code", {
    p_user_code: normalized,
  });
  if (error) throwRpcFailure("lookup mesh join request", error);
  const row = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : (data as Record<string, unknown> | null);
  if (!row || !row.request_id) return null;
  return {
    requestId: String(row.request_id),
    userCode: String(row.user_code),
    name: String(row.name),
    runtime: String(row.runtime),
    alias: row.alias ? String(row.alias) : null,
    location: row.location === "local" ? "local" : "cloud",
    status: String(row.status) as MeshJoinRequestPreview["status"],
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
  };
}

export async function resolveMeshJoinRequest(
  db: SupabaseClient,
  input: {
    userCode: string;
    decision: "approved" | "denied";
    userId: string;
    orgId?: string | null;
    principalId?: string | null;
    joinNonce?: string | null;
    peerId?: string | null;
  },
): Promise<MeshJoinRequestPreview> {
  const normalized = normalizeMeshJoinUserCode(input.userCode);
  if (!normalized) {
    throw new AgentNetworkError("Invalid 8-character approval code", 400, "HN422");
  }
  const { data, error } = await db.rpc("hivra_mesh_resolve_join_request", {
    p_user_code: normalized,
    p_decision: input.decision,
    p_user_id: input.userId,
    p_org_id: input.orgId ?? null,
    p_principal_id: input.principalId ?? null,
    p_join_nonce: input.joinNonce ?? null,
    p_peer_id: input.peerId ?? null,
  });
  if (error) throwRpcFailure("resolve mesh join request", error);
  const row = data as Record<string, unknown>;
  return {
    requestId: String(row.request_id),
    userCode: String(row.user_code),
    name: String(row.name),
    runtime: String(row.runtime),
    alias: row.alias ? String(row.alias) : null,
    location: row.location === "local" ? "local" : "cloud",
    status: String(row.status) as MeshJoinRequestPreview["status"],
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
  };
}

export async function pollMeshJoinRequest(
  db: SupabaseClient,
  input: { requestId: string; pollTokenHash: string },
): Promise<MeshJoinPollResult> {
  const { data, error } = await db.rpc("hivra_mesh_poll_join_request", {
    p_request_id: input.requestId,
    p_poll_token_hash: input.pollTokenHash,
  });
  if (error) throwRpcFailure("poll mesh join request", error);
  const row = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : (data as Record<string, unknown> | null);
  if (!row || !row.request_id) {
    throw new AgentNetworkError("Join request not found", 404, "HN404");
  }
  return {
    requestId: String(row.request_id),
    status: String(row.status) as MeshJoinPollResult["status"],
    orgId: row.approved_org_id ? String(row.approved_org_id) : null,
    principalId: row.approved_principal_id ? String(row.approved_principal_id) : null,
    joinNonce: row.approved_join_nonce ? String(row.approved_join_nonce) : null,
    peerId: row.approved_peer_id ? String(row.approved_peer_id) : null,
    name: String(row.name),
    runtime: String(row.runtime),
    alias: row.alias ? String(row.alias) : null,
    location: row.location === "local" ? "local" : "cloud",
    expiresAt: String(row.expires_at),
  };
}

export async function removeMeshPresence(
  db: SupabaseClient,
  input: { orgId: string; principalId?: string | null; peerId?: string | null },
): Promise<number> {
  const { data, error } = await db.rpc("hivra_mesh_remove_presence", {
    p_org_id: input.orgId,
    p_principal_id: input.principalId ?? null,
    p_peer_id: input.peerId ?? null,
  });
  if (error) throwRpcFailure("remove mesh presence", error);
  return Number(data ?? 0);
}
