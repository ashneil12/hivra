// Shared Memory System (Tier A hivra_pg + Tier B gbrain): types for
// per-organization configuration, Markdown pages, immutable revision history,
// search/brief results, and per-agent enrollment state.

export const BRAIN_BACKENDS = ["hivra_pg", "gbrain"] as const;
export type BrainBackend = (typeof BRAIN_BACKENDS)[number];

export const BRAIN_MIGRATION_STATES = [
  "idle",
  "migrating_to_gbrain",
  "migrating_to_hivra_pg",
  "failed",
] as const;
export type BrainMigrationState = (typeof BRAIN_MIGRATION_STATES)[number];

export const BRAIN_PAGE_STATUSES = ["active", "archived", "superseded"] as const;
export type BrainPageStatus = (typeof BRAIN_PAGE_STATUSES)[number];

export const BRAIN_ENROLLMENT_STATUSES = ["pending", "enrolled", "opted_out", "revoked"] as const;
export type BrainEnrollmentStatus = (typeof BRAIN_ENROLLMENT_STATUSES)[number];

export const WORKFLOW_STATUSES = ["open", "in_progress", "blocked", "done"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const EXTERNAL_CLIENT_KINDS = [
  "claude_desktop",
  "claude_code",
  "codex",
  "cursor",
  "windsurf",
  "gemini_cli",
  "opencode",
  "antigravity",
  "t3_code",
  "local_cli",
  "custom_app",
] as const;
export type ExternalClientKind = (typeof EXTERNAL_CLIENT_KINDS)[number];

export type BrainPutMode = "replace" | "append";
export type BrainNoncePurpose = "join" | "token";
export type BrainMemoryScope = "project" | "global" | "ephemeral";
export type BrainRecallScope = "auto" | "current" | "all" | "global";

export interface BrainOtherProjectSummary {
  projectSlug: string;
  pageCount: number;
  lastUpdatedAt: string;
}

export type BrainSummarizerProvider =
  | "off"
  | "local_cli"
  | "openrouter"
  | "openai_compatible"
  | "anthropic";

export interface LocalCliPendingParentEpisode {
  id: string;
  level: number;
  tags: string[];
  child1Summary: string;
  child2Summary: string;
}

export interface LocalCliSummarizerHandoff {
  enabled: boolean;
  preferredCli: "auto" | "claude" | "codex";
  model: string | null;
  pendingParents: LocalCliPendingParentEpisode[];
}

export interface BrainSummarizerConfig {
  provider: BrainSummarizerProvider;
  model: string | null;
  baseUrl: string | null;
  hasApiKey: boolean;
  updatedAt: string | null;
}

export interface BrainSummarizerSecretRecord extends BrainSummarizerConfig {
  apiKeyEncrypted: string | null;
}

export type BrainEmbeddingProvider = "local" | "openrouter" | "openai_compatible";

export interface BrainEmbeddingConfig {
  provider: BrainEmbeddingProvider;
  model: string | null;
  baseUrl: string | null;
  hasApiKey: boolean;
  updatedAt: string | null;
}

export interface BrainEmbeddingSecretRecord extends BrainEmbeddingConfig {
  apiKeyEncrypted: string | null;
}

export interface OrgBrainConfig {
  orgId: string;
  backend: BrainBackend;
  migrationState: BrainMigrationState;
  sharedMemoryOptedInAt: string | null;
  sharedMemoryConsentVersion: string | null;
  sharedMemoryOptedOutAt: string | null;
  autoJoinPersonalDefault: boolean;
  gbrainEndpoint: string | null;
  gbrainInstanceId: string | null;
  gbrainPoolProfile: Record<string, unknown>;
  maxPages: number;
  summarizer?: BrainSummarizerConfig;
  embedding?: BrainEmbeddingConfig;
  updatedAt: string;
}

export interface BrainPage {
  id: string;
  orgId: string;
  source: string;
  slug: string;
  title: string;
  pageType: string;
  tags: string[];
  bodyMd: string;
  pinned: boolean;
  status: BrainPageStatus;
  revision: number;
  createdByPrincipalId: string | null;
  createdByUserId: string | null;
  updatedByPrincipalId: string | null;
  updatedByUserId: string | null;
  metadata?: Record<string, unknown>;
  actorLabel?: string | null;
  memoryScope?: BrainMemoryScope;
  projectSlug?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BrainPageRevision {
  id: string;
  orgId: string;
  pageId: string;
  revision: number;
  source: string;
  slug: string;
  title: string;
  pageType: string;
  tags: string[];
  bodyMd: string;
  pinned: boolean;
  status: BrainPageStatus;
  changeReason: string | null;
  actorPrincipalId: string | null;
  actorUserId: string | null;
  metadata?: Record<string, unknown>;
  actorLabel?: string | null;
  createdAt: string;
}

export interface BrainSearchHit {
  id: string;
  source: string;
  slug: string;
  title: string;
  pageType: string;
  tags: string[];
  bodyMd: string;
  pinned: boolean;
  revision: number;
  updatedByPrincipalId: string | null;
  updatedByUserId: string | null;
  updatedAt: string;
  memoryScope?: BrainMemoryScope;
  projectSlug?: string | null;
  rank: number;
}

export interface BrainBriefResult {
  pinned: BrainPage[];
  handoffs?: BrainPage[];
  apps?: BrainPage[];
  recent: BrainPage[];
  otherProjects?: BrainOtherProjectSummary[];
}

export interface BrainExternalClient {
  id: string;
  orgId: string;
  principalId: string;
  userId: string;
  label: string;
  clientKind: ExternalClientKind;
  createdAt: string;
}

export interface BrainEnrollment {
  agentIdentityId: string;
  orgId: string;
  userId: string;
  principalId: string | null;
  optedOut: boolean;
  status: BrainEnrollmentStatus;
  linkSeededAt: string | null;
  updatedAt: string;
}

export interface BrainEpisodeNode {
  id: string;
  orgId: string;
  principalId: string;
  parentId: string | null;
  level: number;
  seq: number;
  summaryLine: string;
  rawContent: string | null;
  childCount: number;
  tags: string[];
  metadata: Record<string, unknown>;
  projectSlug?: string | null;
  createdAt: string;
}

export interface BrainEpisodeZoomResult {
  node: BrainEpisodeNode;
  children: BrainEpisodeNode[];
}

export const BRAIN_PROPOSAL_KINDS = [
  "merge_duplicate",
  "resolve_contradiction",
  "archive_stale",
  "lesson_from_mistake",
  "promote_shared",
] as const;
export type BrainProposalKind = (typeof BRAIN_PROPOSAL_KINDS)[number];

export const BRAIN_PROPOSAL_STATUSES = ["pending", "approved", "rejected", "undone"] as const;
export type BrainProposalStatus = (typeof BRAIN_PROPOSAL_STATUSES)[number];

export interface BrainReviewProposal {
  id: string;
  orgId: string;
  kind: BrainProposalKind;
  status: BrainProposalStatus;
  title: string;
  rationale: string;
  targetPageIds: string[];
  proposedPayload: Record<string, unknown>;
  undoSnapshot: Record<string, unknown> | null;
  evidenceEpisodeIds: string[];
  evalPassed: boolean;
  sourcePrincipalId: string | null;
  resolvedByUserId: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface BrainMorningBrief {
  orgId: string;
  generatedAt: string;
  pendingProposals: BrainReviewProposal[];
  pendingProposalsCount: number;
  recentResolvedProposals: BrainReviewProposal[];
  recentPages: BrainPage[];
  activeHandoffs: BrainPage[];
  blockedHandoffs: BrainPage[];
  recentLessons: BrainPage[];
  episodeCount24h: number;
  episodeSummaryCount: number;
  pageCount: number;
}
