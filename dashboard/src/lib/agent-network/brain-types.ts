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
  "cursor",
  "windsurf",
  "local_cli",
  "custom_app",
] as const;
export type ExternalClientKind = (typeof EXTERNAL_CLIENT_KINDS)[number];

export type BrainPutMode = "replace" | "append";
export type BrainNoncePurpose = "join" | "token";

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
  rank: number;
}

export interface BrainBriefResult {
  pinned: BrainPage[];
  handoffs?: BrainPage[];
  apps?: BrainPage[];
  recent: BrainPage[];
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
