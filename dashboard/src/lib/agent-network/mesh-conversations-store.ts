import type { SupabaseClient } from "@supabase/supabase-js";
import { log } from "@/lib/logger";
import { AgentNetworkError } from "./store";

export interface MeshConversationRow {
  org_id: string;
  conversation_id: string;
  source_peer_id: string;
  source_principal_id: string;
  agent_runtime: string;
  host_label: string | null;
  project_label: string | null;
  title: string;
  summary: string | null;
  turn_count: number;
  first_message_at: string | null;
  last_message_at: string;
  synced_at: string;
  content_hash: string | null;
  metadata: Record<string, unknown>;
}

export interface MeshConversationSummary {
  orgId: string;
  conversationId: string;
  sourcePeerId: string;
  sourcePrincipalId: string;
  agentRuntime: string;
  hostLabel: string | null;
  projectLabel: string | null;
  title: string;
  summary: string | null;
  turnCount: number;
  firstMessageAt: string | null;
  lastMessageAt: string;
  syncedAt: string;
  contentHash: string | null;
  metadata: Record<string, unknown>;
}

export interface MeshConversationTurnRow {
  org_id: string;
  conversation_id: string;
  turn_index: number;
  role: "user" | "assistant" | "system" | "tool_summary";
  author_label: string | null;
  body_md: string;
  created_at: string | null;
}

export interface MeshConversationTurn {
  turnIndex: number;
  role: "user" | "assistant" | "system" | "tool_summary";
  authorLabel: string | null;
  bodyMd: string;
  createdAt: string | null;
}

export interface MeshConversationUpsertInput {
  orgId: string;
  conversationId: string;
  sourcePeerId: string;
  sourcePrincipalId: string;
  agentRuntime: string;
  hostLabel?: string | null;
  projectLabel?: string | null;
  title: string;
  summary?: string | null;
  turnCount?: number;
  firstMessageAt?: string | null;
  lastMessageAt?: string | null;
  contentHash?: string | null;
  metadata?: Record<string, unknown>;
  turns?: Array<{
    turnIndex: number;
    role: "user" | "assistant" | "system" | "tool_summary";
    authorLabel?: string | null;
    bodyMd: string;
    createdAt?: string | null;
  }>;
}

function statusFromRpcError(code?: string): number {
  switch (code) {
    case "HN400":
    case "22P02":
    case "22007":
    case "23502":
    case "23503":
    case "23514":
      return 400;
    case "HN403":
      return 403;
    case "HN404":
      return 404;
    case "HN409":
    case "23505":
      return 409;
    case "HN422":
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

function mapConversationRow(row: MeshConversationRow): MeshConversationSummary {
  return {
    orgId: row.org_id,
    conversationId: row.conversation_id,
    sourcePeerId: row.source_peer_id,
    sourcePrincipalId: row.source_principal_id,
    agentRuntime: row.agent_runtime,
    hostLabel: row.host_label ?? null,
    projectLabel: row.project_label ?? null,
    title: row.title,
    summary: row.summary ?? null,
    turnCount: Number(row.turn_count ?? 0),
    firstMessageAt: row.first_message_at ?? null,
    lastMessageAt: row.last_message_at,
    syncedAt: row.synced_at,
    contentHash: row.content_hash ?? null,
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
  };
}

function mapTurnRow(row: MeshConversationTurnRow): MeshConversationTurn {
  return {
    turnIndex: Number(row.turn_index),
    role: row.role,
    authorLabel: row.author_label ?? null,
    bodyMd: row.body_md,
    createdAt: row.created_at ?? null,
  };
}

const VALID_ROLES = new Set(["user", "assistant", "system", "tool_summary"]);

export async function upsertMeshConversation(
  db: SupabaseClient,
  input: MeshConversationUpsertInput,
): Promise<MeshConversationSummary> {
  const cleanId = String(input.conversationId || "").trim();
  if (cleanId.length < 2 || cleanId.length > 180) {
    throw new AgentNetworkError("conversation_id must be 2..180 chars", 422, "HN422");
  }
  const cleanTitle = String(input.title || "Untitled conversation").trim().slice(0, 300) || "Untitled conversation";
  const turnsPayload = Array.isArray(input.turns)
    ? input.turns
        .slice(0, 400)
        .filter((t) => t && Number.isInteger(t.turnIndex) && t.turnIndex >= 0 && VALID_ROLES.has(t.role) && typeof t.bodyMd === "string" && t.bodyMd.trim().length > 0)
        .map((t) => ({
          turn_index: t.turnIndex,
          role: t.role,
          author_label: t.authorLabel ? String(t.authorLabel).trim().slice(0, 80) : null,
          body_md: t.bodyMd.slice(0, 16384),
          created_at: t.createdAt ?? null,
        }))
    : null;

  const { data, error } = await db.rpc("hivra_mesh_upsert_conversation", {
    p_org_id: input.orgId,
    p_conversation_id: cleanId,
    p_source_peer_id: String(input.sourcePeerId || "local:unknown").trim().slice(0, 180),
    p_source_principal_id: input.sourcePrincipalId,
    p_agent_runtime: String(input.agentRuntime || "custom").trim().slice(0, 40),
    p_host_label: input.hostLabel ? String(input.hostLabel).trim().slice(0, 120) : null,
    p_project_label: input.projectLabel ? String(input.projectLabel).trim().slice(0, 120) : null,
    p_title: cleanTitle,
    p_summary: input.summary ? String(input.summary).trim().slice(0, 2000) : null,
    p_turn_count: Math.max(0, Math.floor(input.turnCount ?? (turnsPayload ? turnsPayload.length : 0))),
    p_first_message_at: input.firstMessageAt ?? null,
    p_last_message_at: input.lastMessageAt ?? new Date().toISOString(),
    p_content_hash: input.contentHash ? String(input.contentHash).trim().slice(0, 128) : null,
    p_metadata: input.metadata ?? {},
    p_turns: turnsPayload,
  });
  if (error) throwRpcFailure("upsert mesh conversation", error);
  const row = (Array.isArray(data) ? data[0] : data) as MeshConversationRow | null | undefined;
  if (!row || !row.conversation_id) {
    throw new AgentNetworkError("upsert mesh conversation failed", 500, "HN500");
  }
  return mapConversationRow(row);
}

export async function listMeshConversations(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    orgWide?: boolean;
    query?: string | null;
    runtime?: string | null;
    project?: string | null;
    peerId?: string | null;
    before?: string | null;
    limit?: number;
  },
): Promise<MeshConversationSummary[]> {
  const { data, error } = await db.rpc("hivra_mesh_list_conversations", {
    p_org_id: input.orgId,
    p_principal_id: input.principalId,
    p_org_wide: Boolean(input.orgWide),
    p_query: input.query?.trim() ? input.query.trim().slice(0, 200) : null,
    p_runtime: input.runtime?.trim() ? input.runtime.trim().slice(0, 40) : null,
    p_project: input.project?.trim() ? input.project.trim().slice(0, 120) : null,
    p_peer_id: input.peerId?.trim() ? input.peerId.trim().slice(0, 180) : null,
    p_before: input.before?.trim() || null,
    p_limit: Math.max(1, Math.min(Math.floor(input.limit ?? 50), 200)),
  });
  if (error) throwRpcFailure("list mesh conversations", error);
  return ((data ?? []) as MeshConversationRow[]).map(mapConversationRow);
}

export interface MeshConversationsStats {
  totalCount: number;
  projects: Array<{ projectLabel: string; count: number }>;
}

export async function getMeshConversationsStats(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    orgWide?: boolean;
    query?: string | null;
    runtime?: string | null;
    project?: string | null;
    peerId?: string | null;
  },
): Promise<MeshConversationsStats> {
  const { data, error } = await db.rpc("hivra_mesh_conversations_stats", {
    p_org_id: input.orgId,
    p_principal_id: input.principalId,
    p_org_wide: Boolean(input.orgWide),
    p_query: input.query?.trim() ? input.query.trim().slice(0, 200) : null,
    p_runtime: input.runtime?.trim() ? input.runtime.trim().slice(0, 40) : null,
    p_project: input.project?.trim() ? input.project.trim().slice(0, 120) : null,
    p_peer_id: input.peerId?.trim() ? input.peerId.trim().slice(0, 180) : null,
  });
  if (error) {
    log.warn("[mesh-conversations] hivra_mesh_conversations_stats failed", {
      source: "mesh-conversations",
      code: (error as { code?: string }).code,
      message: (error as { message?: string }).message,
    });
    return { totalCount: 0, projects: [] };
  }
  const obj = (data && typeof data === "object" ? data : {}) as {
    total_count?: number | string;
    projects?: Array<{ project_label?: string; count?: number | string }>;
  };
  const projects = Array.isArray(obj.projects)
    ? obj.projects
        .filter((p) => p && typeof p.project_label === "string")
        .map((p) => ({ projectLabel: String(p.project_label), count: Number(p.count ?? 0) }))
    : [];
  return {
    totalCount: Number(obj.total_count ?? 0),
    projects,
  };
}

export async function getMeshConversation(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    orgWide?: boolean;
    conversationId: string;
    offset?: number;
    limit?: number;
    order?: "asc" | "desc";
  },
): Promise<{ conversation: MeshConversationSummary; turns: MeshConversationTurn[] } | null> {
  const cleanId = String(input.conversationId || "").trim();
  if (!cleanId) return null;

  let query = db
    .from("hivra_mesh_conversations")
    .select("*")
    .eq("org_id", input.orgId)
    .eq("conversation_id", cleanId);
  if (!input.orgWide) {
    query = query.eq("source_principal_id", input.principalId);
  }
  const { data: metaRow, error: metaErr } = await query.maybeSingle();
  if (metaErr) throwRpcFailure("get mesh conversation", metaErr);
  if (!metaRow) return null;

  const { data: turnRows, error: turnsErr } = await db.rpc("hivra_mesh_get_conversation_turns", {
    p_org_id: input.orgId,
    p_conversation_id: cleanId,
    p_offset: Math.max(0, Math.floor(input.offset ?? 0)),
    p_limit: Math.max(1, Math.min(Math.floor(input.limit ?? 100), 300)),
    p_order: input.order === "desc" ? "desc" : "asc",
  });
  if (turnsErr) throwRpcFailure("get mesh conversation turns", turnsErr);

  return {
    conversation: mapConversationRow(metaRow as MeshConversationRow),
    turns: ((turnRows ?? []) as MeshConversationTurnRow[]).map(mapTurnRow),
  };
}
