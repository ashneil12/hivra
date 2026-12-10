import type {
  BrainBackend,
  BrainEmbeddingProvider,
  BrainEnrollmentStatus,
  BrainMemoryScope,
  BrainMigrationState,
  BrainPage,
  BrainPageStatus,
  BrainSummarizerProvider,
  ExternalClientKind,
  OrgBrainConfig,
} from "./brain-types";

export interface OrgBrainConfigRow {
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

export interface BrainPageRow {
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

export interface BrainPageRevisionRow {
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

export interface BrainSearchHitRow {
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

export interface BrainEnrollmentRow {
  agent_identity_id: string;
  org_id: string;
  user_id: string;
  principal_id: string | null;
  opted_out: boolean;
  status: BrainEnrollmentStatus;
  link_seeded_at: string | null;
  updated_at: string;
}

export interface BrainExternalClientRow {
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

