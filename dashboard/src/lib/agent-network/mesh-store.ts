import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

import { authorizeNetworkRequest, type AuthzStore } from "./authorize";
import { detectSensitiveMemoryContent } from "./brain-markdown";
import { AgentNetworkError, appendAudit } from "./store";

export const MESH_MAX_HOP_DEPTH = 3;
export const MESH_MAX_BODY_CHARS = 8192;
export const MESH_VALID_STATES = ["working", "idle", "blocked", "done", "offline"] as const;
export const MESH_VALID_KINDS = ["note", "question", "answer", "handoff", "status_ping"] as const;
export const MESH_VALID_DELIVERY_MODES = ["inbox", "wake_sync", "wake_async"] as const;

export type MeshPeerState = (typeof MESH_VALID_STATES)[number];
export type MeshMessageKind = (typeof MESH_VALID_KINDS)[number];
export type MeshDeliveryMode = (typeof MESH_VALID_DELIVERY_MODES)[number];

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

  // Always verify caller principal is joined and org network is enabled via live B1 brain.read check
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
    // Verify recipient is an active joined principal in the exact same personal org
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

  // Multi-user team org: strict B1 a2a.send edge policy (NET-4 default deny)
  const edgeDecision = await authorizeNetworkRequest(authzStore, {
    orgId: input.orgId,
    principalId: input.principalId,
    action: "a2a.send",
    peerPrincipalId: input.peerPrincipalId,
  });
  return { allow: edgeDecision.allow, reason: edgeDecision.reason, orgKind };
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

  const { data, error } = await db.rpc("hivra_mesh_enqueue_message", {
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
    p_ttl_seconds: input.ttlSeconds ?? 900,
    p_max_per_hour: input.maxPerHour ?? 60,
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
      kind: mapped.kind,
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
