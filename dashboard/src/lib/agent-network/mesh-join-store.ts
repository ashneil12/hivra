import { randomInt } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AgentNetworkError } from "./store";

function statusFromRpcError(code?: string): number {
  switch (code) {
    case "HN403":
      return 403;
    case "HN404":
      return 404;
    case "HN409":
    case "23505":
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
  const row = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : (data as Record<string, unknown> | null);
  if (!row || !row.request_id) {
    throw new AgentNetworkError("create mesh join request failed", 500, "HN500");
  }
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
  const row = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : (data as Record<string, unknown> | null);
  if (!row || !row.request_id) {
    throw new AgentNetworkError("resolve mesh join request failed", 500, "HN500");
  }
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
