import type { SupabaseClient } from "@supabase/supabase-js";

import { log } from "@/lib/logger";

import type {
  BrainBackend,
  BrainBriefResult,
  BrainMemoryScope,
  BrainOtherProjectSummary,
  BrainRecallScope,
  BrainEmbeddingConfig,
  BrainEmbeddingProvider,
  BrainEmbeddingSecretRecord,
  BrainEnrollment,
  BrainEnrollmentStatus,
  BrainEpisodeNode,
  BrainEpisodeZoomResult,
  BrainExternalClient,
  BrainMigrationState,
  BrainMorningBrief,
  BrainNoncePurpose,
  BrainPage,
  BrainPageRevision,
  BrainPageStatus,
  BrainProposalKind,
  BrainProposalStatus,
  BrainPutMode,
  BrainReviewProposal,
  BrainSearchHit,
  BrainSummarizerConfig,
  BrainSummarizerProvider,
  BrainSummarizerSecretRecord,
  ExternalClientKind,
  OrgBrainConfig,
  WorkflowStatus,
} from "./brain-types";
import { AgentNetworkError } from "./store";

// Service-role access to the shared-memory Tier A tables. Every write goes
// through a SECURITY DEFINER database function so revision immutability, page
// limits, nonces, and audit logging are enforced in one place: the database.

const SOURCE = "agent-network-brain";

interface RpcError {
  code?: string;
  message?: string;
}

function statusFor(code: string | undefined): number {
  switch (code) {
    case "HN403":
      return 403;
    case "HN404":
      return 404;
    case "HN405":
      return 405;
    case "HN409":
    case "23505":
      return 409;
    case "HN422":
    case "23514":
    case "23502":
    case "23503":
      return 422;
    default:
      return 500;
  }
}

function fail(operation: string, error: RpcError): never {
  const status = statusFor(error.code);
  log.warn(`${operation} failed`, { source: SOURCE, failureType: error.code, dbMessage: error.message });
  throw new AgentNetworkError(
    status >= 500
      ? `${operation} failed`
      : (error.message ?? `${operation} was refused`).replace(/^(?:hivra_net|hivra_brain):\s*/, ""),
    status,
    error.code
  );
}

async function rpc<T>(db: SupabaseClient, name: string, args: Record<string, unknown>, operation: string): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) fail(operation, error as RpcError);
  return data as T;
}

interface OrgBrainConfigRow {
  org_id: string;
  backend: BrainBackend;
  migration_state: BrainMigrationState;
  shared_memory_opted_in_at: string | null;
  shared_memory_consent_version: string | null;
  shared_memory_opted_out_at: string | null;
  auto_join_personal_default: boolean;
  gbrain_endpoint: string | null;
  gbrain_instance_id: string | null;
  gbrain_pool_profile: Record<string, unknown> | null;
  max_pages: number | string;
  summarizer_provider?: BrainSummarizerProvider | null;
  summarizer_model?: string | null;
  summarizer_base_url?: string | null;
  summarizer_api_key_encrypted?: string | null;
  summarizer_updated_at?: string | null;
  embedding_provider?: BrainEmbeddingProvider | null;
  embedding_model?: string | null;
  embedding_base_url?: string | null;
  embedding_api_key_encrypted?: string | null;
  embedding_updated_at?: string | null;
  updated_at: string;
}

interface BrainPageRow {
  id: string;
  org_id: string;
  source: string;
  slug: string;
  title: string;
  page_type: string;
  tags: string[] | null;
  body_md: string;
  pinned: boolean;
  status: BrainPageStatus;
  revision: number | string;
  created_by_principal_id: string | null;
  created_by_user_id: string | null;
  updated_by_principal_id: string | null;
  updated_by_user_id: string | null;
  metadata?: Record<string, unknown> | null;
  actor_label?: string | null;
  memory_scope?: BrainMemoryScope | null;
  project_slug?: string | null;
  expires_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface BrainPageRevisionRow {
  id: string;
  org_id: string;
  page_id: string;
  revision: number | string;
  source: string;
  slug: string;
  title: string;
  page_type: string;
  tags: string[] | null;
  body_md: string;
  pinned: boolean;
  status: BrainPageStatus;
  change_reason: string | null;
  actor_principal_id: string | null;
  actor_user_id: string | null;
  metadata?: Record<string, unknown> | null;
  actor_label?: string | null;
  created_at: string;
}

interface BrainSearchHitRow {
  id: string;
  source: string;
  slug: string;
  title: string;
  page_type: string;
  tags: string[] | null;
  body_md: string;
  pinned: boolean;
  revision: number | string;
  updated_by_principal_id: string | null;
  updated_by_user_id: string | null;
  updated_at: string;
  memory_scope?: BrainMemoryScope | null;
  project_slug?: string | null;
  rank: number | string;
}

interface BrainEnrollmentRow {
  agent_identity_id: string;
  org_id: string;
  user_id: string;
  principal_id: string | null;
  opted_out: boolean;
  status: BrainEnrollmentStatus;
  link_seeded_at: string | null;
  updated_at: string;
}

interface BrainExternalClientRow {
  id: string;
  org_id: string;
  principal_id: string;
  user_id: string;
  label: string;
  client_kind: ExternalClientKind;
  created_at: string;
}

export function mapOrgBrainConfigRow(row: OrgBrainConfigRow): OrgBrainConfig {
  return {
    orgId: row.org_id,
    backend: row.backend,
    migrationState: row.migration_state,
    sharedMemoryOptedInAt: row.shared_memory_opted_in_at ?? null,
    sharedMemoryConsentVersion: row.shared_memory_consent_version ?? null,
    sharedMemoryOptedOutAt: row.shared_memory_opted_out_at ?? null,
    autoJoinPersonalDefault: Boolean(row.auto_join_personal_default),
    gbrainEndpoint: row.gbrain_endpoint ?? null,
    gbrainInstanceId: row.gbrain_instance_id ?? null,
    gbrainPoolProfile: row.gbrain_pool_profile ?? {},
    maxPages: Number(row.max_pages),
    summarizer: {
      provider: row.summarizer_provider ?? "local_cli",
      model: row.summarizer_model ?? (row.summarizer_provider ? null : "auto"),
      baseUrl: row.summarizer_base_url ?? null,
      hasApiKey: Boolean(row.summarizer_api_key_encrypted),
      updatedAt: row.summarizer_updated_at ?? null,
    },
    embedding: {
      provider: row.embedding_provider ?? "local",
      model: row.embedding_model ?? null,
      baseUrl: row.embedding_base_url ?? null,
      hasApiKey: Boolean(row.embedding_api_key_encrypted),
      updatedAt: row.embedding_updated_at ?? null,
    },
    updatedAt: row.updated_at,
  };
}

export function mapBrainPageRow(row: BrainPageRow): BrainPage {
  return {
    id: row.id,
    orgId: row.org_id,
    source: row.source,
    slug: row.slug,
    title: row.title,
    pageType: row.page_type,
    tags: Array.isArray(row.tags) ? row.tags : [],
    bodyMd: row.body_md,
    pinned: Boolean(row.pinned),
    status: row.status,
    revision: Number(row.revision),
    createdByPrincipalId: row.created_by_principal_id ?? null,
    createdByUserId: row.created_by_user_id ?? null,
    updatedByPrincipalId: row.updated_by_principal_id ?? null,
    updatedByUserId: row.updated_by_user_id ?? null,
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    actorLabel: row.actor_label ?? null,
    memoryScope: row.memory_scope ?? "project",
    projectSlug: row.project_slug ?? null,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapBrainPageRevisionRow(row: BrainPageRevisionRow): BrainPageRevision {
  return {
    id: row.id,
    orgId: row.org_id,
    pageId: row.page_id,
    revision: Number(row.revision),
    source: row.source,
    slug: row.slug,
    title: row.title,
    pageType: row.page_type,
    tags: Array.isArray(row.tags) ? row.tags : [],
    bodyMd: row.body_md,
    pinned: Boolean(row.pinned),
    status: row.status,
    changeReason: row.change_reason ?? null,
    actorPrincipalId: row.actor_principal_id ?? null,
    actorUserId: row.actor_user_id ?? null,
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    actorLabel: row.actor_label ?? null,
    createdAt: row.created_at,
  };
}

export function mapBrainSearchHitRow(row: BrainSearchHitRow): BrainSearchHit {
  return {
    id: row.id,
    source: row.source,
    slug: row.slug,
    title: row.title,
    pageType: row.page_type,
    tags: Array.isArray(row.tags) ? row.tags : [],
    bodyMd: row.body_md,
    pinned: Boolean(row.pinned),
    revision: Number(row.revision),
    updatedByPrincipalId: row.updated_by_principal_id ?? null,
    updatedByUserId: row.updated_by_user_id ?? null,
    updatedAt: row.updated_at,
    memoryScope: row.memory_scope ?? "project",
    projectSlug: row.project_slug ?? null,
    rank: Number(row.rank),
  };
}

export function mapBrainEnrollmentRow(row: BrainEnrollmentRow): BrainEnrollment {
  return {
    agentIdentityId: row.agent_identity_id,
    orgId: row.org_id,
    userId: row.user_id,
    principalId: row.principal_id ?? null,
    optedOut: Boolean(row.opted_out),
    status: row.status,
    linkSeededAt: row.link_seeded_at ?? null,
    updatedAt: row.updated_at,
  };
}

export function mapBrainExternalClientRow(row: BrainExternalClientRow): BrainExternalClient {
  return {
    id: row.id,
    orgId: row.org_id,
    principalId: row.principal_id,
    userId: row.user_id,
    label: row.label,
    clientKind: row.client_kind,
    createdAt: row.created_at,
  };
}

export async function getOrgBrainConfig(db: SupabaseClient, orgId: string): Promise<OrgBrainConfig | null> {
  const { data, error } = await db
    .from("hivra_org_brain_config")
    .select(
      "org_id, backend, migration_state, shared_memory_opted_in_at, shared_memory_consent_version, shared_memory_opted_out_at, auto_join_personal_default, gbrain_endpoint, gbrain_instance_id, gbrain_pool_profile, max_pages, summarizer_provider, summarizer_model, summarizer_base_url, summarizer_api_key_encrypted, summarizer_updated_at, embedding_provider, embedding_model, embedding_base_url, embedding_api_key_encrypted, embedding_updated_at, updated_at"
    )
    .eq("org_id", orgId)
    .maybeSingle();

  if (error) fail("get org brain config", error as RpcError);
  if (!data) return null;
  return mapOrgBrainConfigRow(data as OrgBrainConfigRow);
}

export async function putBrainPage(
  db: SupabaseClient,
  input: {
    orgId: string;
    source: string;
    slug: string;
    title: string;
    bodyMd: string;
    pageType?: string;
    tags?: string[];
    pinned?: boolean;
    mode?: BrainPutMode;
    changeReason?: string | null;
    actorPrincipalId?: string | null;
    actorUserId?: string | null;
    expectedRevision?: number | null;
    metadata?: Record<string, unknown> | null;
    actorLabel?: string | null;
    memoryScope?: BrainMemoryScope | null;
    projectSlug?: string | null;
    expiresAt?: string | null;
  }
): Promise<BrainPage> {
  const row = await rpc<BrainPageRow>(
    db,
    "hivra_brain_put_page",
    {
      p_org_id: input.orgId,
      p_source: input.source,
      p_slug: input.slug,
      p_title: input.title,
      p_body_md: input.bodyMd,
      p_page_type: input.pageType ?? "note",
      p_tags: input.tags ?? [],
      p_pinned: input.pinned ?? false,
      p_mode: input.mode ?? "replace",
      p_change_reason: input.changeReason ?? null,
      p_actor_principal_id: input.actorPrincipalId ?? null,
      p_actor_user_id: input.actorUserId ?? null,
      p_expected_revision: input.expectedRevision ?? null,
      p_metadata: input.metadata ?? null,
      p_actor_label: input.actorLabel ?? null,
      ...(input.memoryScope !== undefined ? { p_memory_scope: input.memoryScope } : {}),
      ...(input.projectSlug !== undefined ? { p_project_slug: input.projectSlug } : {}),
      ...(input.expiresAt !== undefined ? { p_expires_at: input.expiresAt } : {}),
    },
    "put brain page"
  );
  return mapBrainPageRow(row);
}

export async function claimBrainHandoff(
  db: SupabaseClient,
  input: {
    orgId: string;
    source: string;
    slug: string;
    expectedRevision: number;
    status: WorkflowStatus;
    note?: string | null;
    actorPrincipalId?: string | null;
    actorUserId?: string | null;
    actorLabel?: string | null;
  }
): Promise<BrainPage> {
  const row = await rpc<BrainPageRow>(
    db,
    "hivra_brain_claim_handoff",
    {
      p_org_id: input.orgId,
      p_source: input.source,
      p_slug: input.slug,
      p_expected_revision: input.expectedRevision,
      p_status: input.status,
      p_note: input.note ?? null,
      p_actor_principal_id: input.actorPrincipalId ?? null,
      p_actor_user_id: input.actorUserId ?? null,
      p_actor_label: input.actorLabel ?? null,
    },
    "claim brain handoff"
  );
  return mapBrainPageRow(row);
}

export async function getBrainPage(
  db: SupabaseClient,
  input: { orgId: string; source: string; slug: string }
): Promise<BrainPage | null> {
  const row = await rpc<BrainPageRow | null>(
    db,
    "hivra_brain_get_page",
    {
      p_org_id: input.orgId,
      p_source: input.source,
      p_slug: input.slug,
    },
    "get brain page"
  );
  if (!row || !row.id) return null;
  return mapBrainPageRow(row);
}

export async function getBrainPageById(
  db: SupabaseClient,
  input: { orgId: string; pageId: string }
): Promise<BrainPage | null> {
  const { data, error } = await db
    .from("hivra_brain_pages")
    .select(
      "id, org_id, source, slug, title, page_type, tags, body_md, pinned, status, revision, created_by_principal_id, created_by_user_id, updated_by_principal_id, updated_by_user_id, metadata, actor_label, memory_scope, project_slug, expires_at, created_at, updated_at"
    )
    .eq("org_id", input.orgId)
    .eq("id", input.pageId)
    .maybeSingle();

  if (error) fail("get brain page by id", error as RpcError);
  if (!data) return null;
  return mapBrainPageRow(data as BrainPageRow);
}

export async function getBrainPageRevisions(
  db: SupabaseClient,
  input: { orgId: string; pageId: string; limit?: number }
): Promise<BrainPageRevision[]> {
  const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
  const { data, error } = await db
    .from("hivra_brain_page_revisions")
    .select(
      "id, org_id, page_id, revision, source, slug, title, page_type, tags, body_md, pinned, status, change_reason, actor_principal_id, actor_user_id, metadata, actor_label, created_at"
    )
    .eq("org_id", input.orgId)
    .eq("page_id", input.pageId)
    .order("revision", { ascending: false })
    .limit(limit);

  if (error) fail("get brain page revisions", error as RpcError);
  return ((data ?? []) as BrainPageRevisionRow[]).map(mapBrainPageRevisionRow);
}

export async function searchBrainPages(
  db: SupabaseClient,
  input: { orgId: string; sources: string[]; query: string; limit?: number }
): Promise<BrainSearchHit[]> {
  const rows = await rpc<BrainSearchHitRow[] | null>(
    db,
    "hivra_brain_search_pages",
    {
      p_org_id: input.orgId,
      p_sources: input.sources,
      p_query: input.query,
      p_limit: input.limit ?? 10,
    },
    "search brain pages"
  );
  return (rows ?? []).map(mapBrainSearchHitRow);
}

export async function getBrainBrief(
  db: SupabaseClient,
  input: { orgId: string; sources: string[]; recentLimit?: number; projectSlug?: string | null }
): Promise<BrainBriefResult> {
  const data = await rpc<{
    pinned?: BrainPageRow[];
    handoffs?: BrainPageRow[];
    apps?: BrainPageRow[];
    recent?: BrainPageRow[];
    other_projects?: Array<{ project_slug: string; page_count: number | string; last_updated_at: string }>;
  } | null>(
    db,
    "hivra_brain_brief",
    {
      p_org_id: input.orgId,
      p_sources: input.sources,
      p_recent_limit: input.recentLimit ?? 15,
      ...(input.projectSlug ? { p_project_slug: input.projectSlug } : {}),
    },
    "get brain brief"
  );
  const otherProjects: BrainOtherProjectSummary[] = Array.isArray(data?.other_projects)
    ? data.other_projects
        .filter((p) => p && typeof p.project_slug === "string" && p.project_slug.trim().length > 0)
        .map((p) => ({
          projectSlug: p.project_slug,
          pageCount: Number(p.page_count ?? 0),
          lastUpdatedAt: String(p.last_updated_at ?? ""),
        }))
    : [];
  return {
    pinned: Array.isArray(data?.pinned) ? data.pinned.map(mapBrainPageRow) : [],
    handoffs: Array.isArray(data?.handoffs) ? data.handoffs.map(mapBrainPageRow) : [],
    apps: Array.isArray(data?.apps) ? data.apps.map(mapBrainPageRow) : [],
    recent: Array.isArray(data?.recent) ? data.recent.map(mapBrainPageRow) : [],
    otherProjects,
  };
}

export async function listBrainPages(
  db: SupabaseClient,
  input: {
    orgId: string;
    sources: string[];
    tag?: string | null;
    pinnedOnly?: boolean;
    includeArchived?: boolean;
    limit?: number;
  }
): Promise<BrainPage[]> {
  const rows = await rpc<BrainPageRow[] | null>(
    db,
    "hivra_brain_list_pages",
    {
      p_org_id: input.orgId,
      p_sources: input.sources,
      p_tag: input.tag ?? null,
      p_pinned_only: input.pinnedOnly ?? false,
      p_include_archived: input.includeArchived ?? false,
      p_limit: input.limit ?? 50,
    },
    "list brain pages"
  );
  return (rows ?? []).map(mapBrainPageRow);
}

export async function forgetBrainPage(
  db: SupabaseClient,
  input: {
    orgId: string;
    source: string;
    slug: string;
    reason?: string | null;
    actorPrincipalId?: string | null;
    actorUserId?: string | null;
  }
): Promise<BrainPage> {
  const row = await rpc<BrainPageRow>(
    db,
    "hivra_brain_forget_page",
    {
      p_org_id: input.orgId,
      p_source: input.source,
      p_slug: input.slug,
      p_reason: input.reason ?? null,
      p_actor_principal_id: input.actorPrincipalId ?? null,
      p_actor_user_id: input.actorUserId ?? null,
    },
    "forget brain page"
  );
  return mapBrainPageRow(row);
}

export async function restoreBrainPageRevision(
  db: SupabaseClient,
  input: {
    orgId: string;
    pageId: string;
    targetRevision: number;
    actorUserId: string;
  }
): Promise<BrainPage> {
  const row = await rpc<BrainPageRow>(
    db,
    "hivra_brain_restore_revision",
    {
      p_org_id: input.orgId,
      p_page_id: input.pageId,
      p_target_revision: input.targetRevision,
      p_actor_user_id: input.actorUserId,
    },
    "restore brain page revision"
  );
  return mapBrainPageRow(row);
}

export async function eraseAllBrainPages(
  db: SupabaseClient,
  input: { orgId: string; actorUserId: string }
): Promise<number> {
  const count = await rpc<number | string>(
    db,
    "hivra_brain_erase_all_pages",
    {
      p_org_id: input.orgId,
      p_actor_user_id: input.actorUserId,
    },
    "erase all brain pages"
  );
  return Number(count);
}

export async function setOrgBrainBackend(
  db: SupabaseClient,
  input: {
    orgId: string;
    backend: BrainBackend;
    migrationState: BrainMigrationState;
    gbrainEndpoint?: string | null;
    gbrainInstanceId?: string | null;
    gbrainPoolProfile?: Record<string, unknown> | null;
    actorUserId?: string | null;
  }
): Promise<OrgBrainConfig> {
  const row = await rpc<OrgBrainConfigRow>(
    db,
    "hivra_brain_set_backend",
    {
      p_org_id: input.orgId,
      p_backend: input.backend,
      p_migration_state: input.migrationState,
      p_gbrain_endpoint: input.gbrainEndpoint ?? null,
      p_gbrain_instance_id: input.gbrainInstanceId ?? null,
      p_gbrain_pool_profile: input.gbrainPoolProfile ?? null,
      p_actor_user_id: input.actorUserId ?? null,
    },
    "set org brain backend"
  );
  return mapOrgBrainConfigRow(row);
}

export async function issueBrainNonce(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    purpose: BrainNoncePurpose;
    ttlSeconds?: number;
  }
): Promise<{ nonce: string; expiresAt: string }> {
  const rows = await rpc<Array<{ nonce: string; expires_at: string }> | { nonce: string; expires_at: string } | null>(
    db,
    "hivra_brain_issue_nonce",
    {
      p_org_id: input.orgId,
      p_principal_id: input.principalId,
      p_purpose: input.purpose,
      p_ttl_seconds: input.ttlSeconds ?? 300,
    },
    "issue brain nonce"
  );
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row?.nonce || !row?.expires_at) {
    throw new AgentNetworkError("issue brain nonce failed", 500);
  }
  return { nonce: row.nonce, expiresAt: row.expires_at };
}

export async function consumeBrainNonce(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    purpose: BrainNoncePurpose;
    nonce: string;
  }
): Promise<boolean> {
  const ok = await rpc<boolean>(
    db,
    "hivra_brain_consume_nonce",
    {
      p_org_id: input.orgId,
      p_principal_id: input.principalId,
      p_purpose: input.purpose,
      p_nonce: input.nonce,
    },
    "consume brain nonce"
  );
  return Boolean(ok);
}

export async function recordBrainEnrollment(
  db: SupabaseClient,
  input: {
    agentIdentityId: string;
    orgId: string;
    userId: string;
    principalId?: string | null;
    optedOut?: boolean;
    status?: BrainEnrollmentStatus;
    linkSeeded?: boolean;
  }
): Promise<BrainEnrollment> {
  const row = await rpc<BrainEnrollmentRow>(
    db,
    "hivra_brain_record_enrollment",
    {
      p_agent_identity_id: input.agentIdentityId,
      p_org_id: input.orgId,
      p_user_id: input.userId,
      p_principal_id: input.principalId ?? null,
      p_opted_out: input.optedOut ?? false,
      p_status: input.status ?? "pending",
      p_link_seeded: input.linkSeeded ?? false,
    },
    "record brain enrollment"
  );
  return mapBrainEnrollmentRow(row);
}

export async function registerExternalBrainClient(
  db: SupabaseClient,
  input: {
    orgId: string;
    ownerUserId: string;
    label: string;
    clientKind: ExternalClientKind;
  }
): Promise<{ clientId: string; principalId: string; nonce: string; expiresAt: string }> {
  const rows = await rpc<
    | Array<{ client_id: string; principal_id: string; nonce: string; expires_at: string }>
    | { client_id: string; principal_id: string; nonce: string; expires_at: string }
    | null
  >(
    db,
    "hivra_brain_register_external_client",
    {
      p_org_id: input.orgId,
      p_owner_user_id: input.ownerUserId,
      p_label: input.label,
      p_client_kind: input.clientKind,
    },
    "register external brain client"
  );
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row?.client_id || !row?.principal_id || !row?.nonce || !row?.expires_at) {
    throw new AgentNetworkError("register external brain client failed", 500);
  }
  return {
    clientId: row.client_id,
    principalId: row.principal_id,
    nonce: row.nonce,
    expiresAt: row.expires_at,
  };
}

export async function listExternalBrainClients(
  db: SupabaseClient,
  input: { orgId: string; userId?: string }
): Promise<BrainExternalClient[]> {
  let query = db
    .from("hivra_brain_external_clients")
    .select("id, org_id, principal_id, user_id, label, client_kind, created_at")
    .eq("org_id", input.orgId);
  if (input.userId) {
    query = query.eq("user_id", input.userId);
  }
  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) fail("list external brain clients", error as RpcError);
  return ((data ?? []) as BrainExternalClientRow[]).map(mapBrainExternalClientRow);
}

interface BrainEpisodeRow {
  id: string;
  org_id: string;
  principal_id: string;
  parent_id: string | null;
  level: number | string;
  seq: number | string;
  summary_line: string;
  raw_content: string | null;
  child_count: number | string;
  tags: string[] | null;
  metadata: Record<string, unknown> | null;
  project_slug?: string | null;
  created_at: string;
}

interface BrainReviewProposalRow {
  id: string;
  org_id: string;
  kind: BrainProposalKind;
  status: BrainProposalStatus;
  title: string;
  rationale: string;
  target_page_ids: string[] | null;
  proposed_payload: Record<string, unknown> | null;
  undo_snapshot: Record<string, unknown> | null;
  evidence_episode_ids: string[] | null;
  eval_passed: boolean;
  source_principal_id: string | null;
  resolved_by_user_id: string | null;
  resolved_at: string | null;
  created_at: string;
}

export function mapBrainEpisodeRow(row: BrainEpisodeRow): BrainEpisodeNode {
  return {
    id: row.id,
    orgId: row.org_id,
    principalId: row.principal_id,
    parentId: row.parent_id ?? null,
    level: Number(row.level),
    seq: Number(row.seq),
    summaryLine: row.summary_line,
    rawContent: row.raw_content ?? null,
    childCount: Number(row.child_count),
    tags: Array.isArray(row.tags) ? row.tags : [],
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    projectSlug: row.project_slug ?? null,
    createdAt: row.created_at,
  };
}

export function mapBrainProposalRow(row: BrainReviewProposalRow): BrainReviewProposal {
  return {
    id: row.id,
    orgId: row.org_id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    rationale: row.rationale,
    targetPageIds: Array.isArray(row.target_page_ids) ? row.target_page_ids : [],
    proposedPayload:
      row.proposed_payload && typeof row.proposed_payload === "object" ? row.proposed_payload : {},
    undoSnapshot:
      row.undo_snapshot && typeof row.undo_snapshot === "object" ? row.undo_snapshot : null,
    evidenceEpisodeIds: Array.isArray(row.evidence_episode_ids) ? row.evidence_episode_ids : [],
    evalPassed: Boolean(row.eval_passed),
    sourcePrincipalId: row.source_principal_id ?? null,
    resolvedByUserId: row.resolved_by_user_id ?? null,
    resolvedAt: row.resolved_at ?? null,
    createdAt: row.created_at,
  };
}

export async function appendBrainEpisode(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    rawContent: string;
    summaryLine?: string | null;
    tags?: string[];
    metadata?: Record<string, unknown> | null;
    projectSlug?: string | null;
  }
): Promise<BrainEpisodeNode> {
  const row = await rpc<BrainEpisodeRow>(
    db,
    "hivra_brain_append_episode",
    {
      p_org_id: input.orgId,
      p_principal_id: input.principalId,
      p_raw_content: input.rawContent,
      p_summary_line: input.summaryLine ?? null,
      p_tags: input.tags ?? [],
      p_metadata: input.metadata ?? {},
      ...(input.projectSlug ? { p_project_slug: input.projectSlug } : {}),
    },
    "append brain episode"
  );
  return mapBrainEpisodeRow(row);
}

export async function getBrainEpisodeView(
  db: SupabaseClient,
  input: { orgId: string; principalId: string; limit?: number; projectSlug?: string | null }
): Promise<BrainEpisodeNode[]> {
  const rows = await rpc<BrainEpisodeRow[] | null>(
    db,
    "hivra_brain_get_episode_view",
    {
      p_org_id: input.orgId,
      p_principal_id: input.principalId,
      p_limit: input.limit ?? 24,
      ...(input.projectSlug ? { p_project_slug: input.projectSlug } : {}),
    },
    "get brain episode view"
  );
  return (rows ?? []).map(mapBrainEpisodeRow);
}

export async function zoomBrainEpisode(
  db: SupabaseClient,
  input: { orgId: string; nodeId: string; principalId?: string }
): Promise<BrainEpisodeZoomResult> {
  const rows = await rpc<
    Array<{ node: BrainEpisodeRow; children: BrainEpisodeRow[] }> | { node: BrainEpisodeRow; children: BrainEpisodeRow[] } | null
  >(
    db,
    "hivra_brain_zoom_episode",
    {
      p_org_id: input.orgId,
      p_node_id: input.nodeId,
    },
    "zoom brain episode"
  );
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row?.node) {
    throw new AgentNetworkError("episode node not found", 404, "HN404");
  }
  const node = mapBrainEpisodeRow(row.node);
  if (input.principalId && node.principalId !== input.principalId) throw new AgentNetworkError("episode node not found", 404, "HN404");
  const children = Array.isArray(row.children) ? row.children.map(mapBrainEpisodeRow) : [];
  return { node, children: input.principalId ? children.filter((c) => c.principalId === input.principalId) : children };
}

export async function getOrgBrainSummarizerSecretConfig(
  db: SupabaseClient,
  orgId: string
): Promise<BrainSummarizerSecretRecord> {
  const { data, error } = await db
    .from("hivra_org_brain_config")
    .select(
      "summarizer_provider, summarizer_model, summarizer_base_url, summarizer_api_key_encrypted, summarizer_updated_at"
    )
    .eq("org_id", orgId)
    .maybeSingle();
  if (error) fail("load brain summarizer config", error as RpcError);
  const row = (data ?? null) as Partial<OrgBrainConfigRow> | null;
  const provider = row?.summarizer_provider ?? "local_cli";
  return {
    provider,
    model: row?.summarizer_model ?? (provider === "local_cli" ? "auto" : null),
    baseUrl: row?.summarizer_base_url ?? null,
    hasApiKey: Boolean(row?.summarizer_api_key_encrypted),
    apiKeyEncrypted: row?.summarizer_api_key_encrypted ?? null,
    updatedAt: row?.summarizer_updated_at ?? null,
  };
}

export async function getOrgBrainEmbeddingSecretConfig(
  db: SupabaseClient,
  orgId: string
): Promise<BrainEmbeddingSecretRecord> {
  const { data, error } = await db
    .from("hivra_org_brain_config")
    .select(
      "embedding_provider, embedding_model, embedding_base_url, embedding_api_key_encrypted, embedding_updated_at"
    )
    .eq("org_id", orgId)
    .maybeSingle();
  if (error) fail("load brain embedding config", error as RpcError);
  const row = (data ?? null) as Partial<OrgBrainConfigRow> | null;
  return {
    provider: row?.embedding_provider ?? "local",
    model: row?.embedding_model ?? null,
    baseUrl: row?.embedding_base_url ?? null,
    hasApiKey: Boolean(row?.embedding_api_key_encrypted),
    apiKeyEncrypted: row?.embedding_api_key_encrypted ?? null,
    updatedAt: row?.embedding_updated_at ?? null,
  };
}

export async function setOrgBrainEmbeddingConfig(
  db: SupabaseClient,
  input: {
    orgId: string;
    provider: BrainEmbeddingProvider;
    model?: string | null;
    baseUrl?: string | null;
    apiKeyEncrypted?: string | null;
    clearApiKey?: boolean;
    actorUserId?: string | null;
  }
): Promise<BrainEmbeddingConfig> {
  const row = await rpc<OrgBrainConfigRow>(
    db,
    "hivra_brain_set_embedding_config",
    {
      p_org_id: input.orgId,
      p_provider: input.provider,
      p_model: input.model ?? null,
      p_base_url: input.baseUrl ?? null,
      p_api_key_encrypted: input.apiKeyEncrypted ?? null,
      p_clear_api_key: Boolean(input.clearApiKey),
      p_actor_user_id: input.actorUserId ?? null,
    },
    "set org brain embedding config"
  );
  return mapOrgBrainConfigRow(row).embedding!;
}

export async function setOrgBrainSummarizerConfig(
  db: SupabaseClient,
  input: {
    orgId: string;
    provider: BrainSummarizerProvider;
    model?: string | null;
    baseUrl?: string | null;
    apiKeyEncrypted?: string | null;
    clearApiKey?: boolean;
    actorUserId?: string | null;
  }
): Promise<BrainSummarizerConfig> {
  const row = await rpc<OrgBrainConfigRow>(
    db,
    "hivra_brain_set_summarizer_config",
    {
      p_org_id: input.orgId,
      p_provider: input.provider,
      p_model: input.model ?? null,
      p_base_url: input.baseUrl ?? null,
      p_api_key_encrypted: input.apiKeyEncrypted ?? null,
      p_clear_api_key: Boolean(input.clearApiKey),
      p_actor_user_id: input.actorUserId ?? null,
    },
    "set org brain summarizer config"
  );
  return mapOrgBrainConfigRow(row).summarizer!;
}

export async function updateBrainEpisodeSummary(
  db: SupabaseClient,
  input: {
    orgId: string;
    episodeId: string;
    summaryLine: string;
    metadataPatch?: Record<string, unknown>;
    tags?: string[];
  }
): Promise<BrainEpisodeNode> {
  const row = await rpc<BrainEpisodeRow>(
    db,
    "hivra_brain_update_episode_summary",
    {
      p_org_id: input.orgId,
      p_episode_id: input.episodeId,
      p_summary_line: input.summaryLine,
      p_metadata_patch: input.metadataPatch ?? {},
      p_tags: input.tags && input.tags.length > 0 ? input.tags : null,
    },
    "update brain episode summary"
  );
  return mapBrainEpisodeRow(row);
}

export async function listUnsummarizedParentEpisodes(
  db: SupabaseClient,
  input: { orgId: string; principalId?: string; limit?: number }
): Promise<BrainEpisodeNode[]> {
  let query = db
    .from("hivra_brain_episodes")
    .select("*")
    .eq("org_id", input.orgId)
    .gte("level", 1)
    .is("metadata->>summarizedBy", null)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(input.limit ?? 10, 50)));
  if (input.principalId) {
    query = query.eq("principal_id", input.principalId);
  }
  const { data, error } = await query;
  if (error) fail("list unsummarized parent episodes", error as RpcError);
  return ((data ?? []) as BrainEpisodeRow[]).map(mapBrainEpisodeRow);
}

export async function listBrainEpisodePrincipals(
  db: SupabaseClient,
  input: { orgId: string; limit?: number }
): Promise<string[]> {
  const { data, error } = await db
    .from("hivra_brain_episodes")
    .select("principal_id")
    .eq("org_id", input.orgId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(input.limit ?? 200, 1000)));
  if (error) fail("list brain episode principals", error as RpcError);
  const seen = new Set<string>();
  for (const row of (data ?? []) as Array<{ principal_id?: string }>) {
    if (typeof row.principal_id === "string" && row.principal_id) {
      seen.add(row.principal_id);
    }
  }
  return Array.from(seen);
}

export async function upsertBrainPageEmbedding(
  db: SupabaseClient,
  input: { orgId: string; pageId: string; model: string; embedding: number[] }
): Promise<void> {
  await rpc<null>(
    db,
    "hivra_brain_upsert_page_embedding",
    {
      p_org_id: input.orgId,
      p_page_id: input.pageId,
      p_model: input.model,
      p_embedding: input.embedding,
    },
    "upsert brain page embedding"
  );
}

export async function searchBrainPagesHybrid(
  db: SupabaseClient,
  input: {
    orgId: string;
    sources: string[];
    query: string;
    queryEmbedding?: number[] | null;
    limit?: number;
    projectSlug?: string | null;
    scope?: BrainRecallScope;
  }
): Promise<BrainSearchHit[]> {
  const rows = await rpc<BrainSearchHitRow[] | null>(
    db,
    "hivra_brain_search_hybrid",
    {
      p_org_id: input.orgId,
      p_sources: input.sources,
      p_query: input.query,
      p_query_embedding: input.queryEmbedding ?? null,
      p_limit: input.limit ?? 10,
      ...(input.projectSlug ? { p_project_slug: input.projectSlug } : {}),
      ...(input.scope ? { p_scope: input.scope } : {}),
    },
    "search brain pages hybrid"
  );
  return (rows ?? []).map(mapBrainSearchHitRow);
}

export async function createBrainProposal(
  db: SupabaseClient,
  input: {
    orgId: string;
    kind: BrainProposalKind;
    title: string;
    rationale: string;
    targetPageIds?: string[];
    proposedPayload?: Record<string, unknown>;
    evidenceEpisodeIds?: string[];
    evalPassed?: boolean;
    sourcePrincipalId?: string | null;
  }
): Promise<BrainReviewProposal> {
  const row = await rpc<BrainReviewProposalRow>(
    db,
    "hivra_brain_create_proposal",
    {
      p_org_id: input.orgId,
      p_kind: input.kind,
      p_title: input.title,
      p_rationale: input.rationale,
      p_target_page_ids: input.targetPageIds ?? [],
      p_proposed_payload: input.proposedPayload ?? {},
      p_evidence_episode_ids: input.evidenceEpisodeIds ?? [],
      p_eval_passed: input.evalPassed ?? false,
      p_source_principal_id: input.sourcePrincipalId ?? null,
    },
    "create brain proposal"
  );
  return mapBrainProposalRow(row);
}

export async function listBrainProposals(
  db: SupabaseClient,
  input: { orgId: string; status?: BrainProposalStatus | null; limit?: number }
): Promise<BrainReviewProposal[]> {
  const rows = await rpc<BrainReviewProposalRow[] | null>(
    db,
    "hivra_brain_list_proposals",
    {
      p_org_id: input.orgId,
      p_status: input.status ?? null,
      p_limit: input.limit ?? 50,
    },
    "list brain proposals"
  );
  return (rows ?? []).map(mapBrainProposalRow);
}

export async function resolveBrainProposal(
  db: SupabaseClient,
  input: {
    orgId: string;
    proposalId: string;
    decision: "approve" | "reject" | "undo";
    actorUserId: string;
  }
): Promise<BrainReviewProposal> {
  const row = await rpc<BrainReviewProposalRow>(
    db,
    "hivra_brain_resolve_proposal",
    {
      p_org_id: input.orgId,
      p_proposal_id: input.proposalId,
      p_decision: input.decision,
      p_actor_user_id: input.actorUserId,
    },
    "resolve brain proposal"
  );
  return mapBrainProposalRow(row);
}

export async function getBrainMorningBrief(
  db: SupabaseClient,
  input: { orgId: string }
): Promise<BrainMorningBrief> {
  const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const [proposals, brief, pagesCountRes, episodesCountRes] = await Promise.all([
    listBrainProposals(db, { orgId: input.orgId, limit: 50 }),
    getBrainBrief(db, { orgId: input.orgId, sources: ["org"], recentLimit: 10 }),
    db
      .from("hivra_brain_pages")
      .select("id", { count: "exact", head: true })
      .eq("org_id", input.orgId)
      .eq("status", "active"),
    db
      .from("hivra_brain_episodes")
      .select("id", { count: "exact", head: true })
      .eq("org_id", input.orgId)
      .eq("level", 0)
      .gte("created_at", sinceIso),
  ]);

  const pendingProposals = proposals.filter((p) => p.status === "pending");
  const recentResolvedProposals = proposals
    .filter((p) => p.status !== "pending")
    .slice(0, 10);
  const allHandoffs = brief.handoffs ?? [];
  const isBlockedHandoff = (p: { metadata?: Record<string, unknown> | null }) =>
    p.metadata?.workflowStatus === "blocked" || p.metadata?.workflow_status === "blocked";
  const blockedHandoffs = allHandoffs.filter(isBlockedHandoff);
  const activeHandoffs = allHandoffs.filter((p) => !isBlockedHandoff(p));
  const seenLessonIds = new Set<string>();
  const recentLessons = [...brief.pinned, ...brief.recent]
    .filter((p) => {
      if (seenLessonIds.has(p.id)) return false;
      const isLesson = p.pageType === "lesson" || p.tags.includes("lesson");
      if (isLesson) seenLessonIds.add(p.id);
      return isLesson;
    })
    .slice(0, 10);
  const episodeCount24h = episodesCountRes.count ?? 0;

  return {
    orgId: input.orgId,
    generatedAt: new Date().toISOString(),
    pendingProposals,
    pendingProposalsCount: pendingProposals.length,
    recentResolvedProposals,
    recentPages: brief.recent,
    activeHandoffs,
    blockedHandoffs,
    recentLessons,
    episodeCount24h,
    episodeSummaryCount: episodeCount24h,
    pageCount: pagesCountRes.count ?? brief.pinned.length + brief.recent.length,
  };
}
