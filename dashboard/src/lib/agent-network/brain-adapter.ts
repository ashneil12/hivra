import type { SupabaseClient } from "@supabase/supabase-js";

import { PLANS, type PlanKey } from "@/lib/subscription/plans";

import {
  generateTextEmbedding,
  resolveOrgEmbeddingRuntimeConfig,
} from "./brain-embeddings";
import { upgradeUnsummarizedParentEpisodes } from "./brain-summarizer";
import { AgentNetworkError } from "./store";
import {
  exportBrainToMarkdownBundle,
  importMarkdownBundleToPages,
} from "./brain-markdown";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { checkOutboundUrlSafety } from "@/lib/url-safety";
import { runProjectScopedRecall } from "./brain-adapter-recall";
import { normalizeProjectSlug } from "./project-scope";

import {
  appendBrainEpisode,
  claimBrainHandoff,
  createBrainProposal,
  forgetBrainPage,
  getBrainBrief,
  getBrainEpisodeView,
  getBrainPage,
  getOrgBrainSummarizerSecretConfig,
  listBrainPages,
  listUnsummarizedParentEpisodes,
  updateBrainEpisodeSummary,
  putBrainPage,

  upsertBrainPageEmbedding,
  zoomBrainEpisode,
} from "./brain-store";
import type {
  BrainBackend,
  BrainBriefResult,
  BrainMemoryScope,
  BrainRecallScope,
  BrainEpisodeNode,
  BrainEpisodeZoomResult,
  BrainMigrationState,
  BrainPage,
  LocalCliPendingParentEpisode,
  LocalCliSummarizerHandoff,
  BrainReviewProposal,
  BrainSearchHit,
  WorkflowStatus,
} from "./brain-types";

// Unified adapter layer for Tier A (`hivra_pg`) and Tier B (`gbrain`), plan
// eligibility + compute-pool oversubscription profile, and lossless Markdown
// migration between backends (SM-T9).

export interface BrainAdapterBriefInput {
  orgId: string;
  sources: string[];
  maxChars?: number;
  limit?: number;
  project?: string | null;
}

export interface BrainAdapterRecallInput {
  orgId: string;
  sources: string[];
  query: string;
  limit?: number;
  project?: string | null;
  scope?: BrainRecallScope;
}

export interface BrainAdapterRememberInput {
  orgId: string;
  source: string;
  slug: string;
  title: string;
  content: string;
  mode?: "replace" | "append";
  pageType?: string;
  tags?: string[];
  pinned?: boolean;
  actorPrincipalId?: string | null;
  actorUserId?: string | null;
  reason?: string | null;
  expectedRevision?: number | null;
  metadata?: Record<string, unknown> | null;
  actorLabel?: string | null;
  memoryScope?: BrainMemoryScope | null;
  projectSlug?: string | null;
  expiresAt?: string | null;
}

export interface BrainAdapterClaimHandoffInput {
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

export interface BrainAdapterReadInput {
  orgId: string;
  source: string;
  slug: string;
}

export interface BrainAdapterForgetInput {
  orgId: string;
  source: string;
  slug: string;
  reason?: string | null;
  actorPrincipalId?: string | null;
  actorUserId?: string | null;
}

export interface BrainAdapterListInput {
  orgId: string;
  sources: string[];
  tag?: string;
  pinnedOnly?: boolean;
  includeArchived?: boolean;
  limit?: number;
}

export interface BrainAdapterLogEpisodeInput {
  orgId: string;
  principalId: string;
  rawContent: string;
  summaryLine?: string | null;
  tags?: string[];
  metadata?: Record<string, unknown> | null;
  projectSlug?: string | null;
}

export interface BrainAdapterGetEpisodeViewInput {
  orgId: string;
  principalId: string;
  limit?: number;
  projectSlug?: string | null;
}

export interface BrainAdapterZoomEpisodeInput { orgId: string; nodeId: string; principalId?: string; }

export interface BrainAdapterProposeLessonInput {
  orgId: string;
  principalId: string;
  title: string;
  lesson: string;
  rationale: string;
  slug: string;
  source?: string;
  tags?: string[];
  evidenceEpisodeIds?: string[];
}

export interface BrainBackendAdapter {
  readonly backend: BrainBackend;
  brief(input: BrainAdapterBriefInput): Promise<BrainBriefResult>;
  recall(input: BrainAdapterRecallInput): Promise<BrainSearchHit[]>;
  remember(input: BrainAdapterRememberInput): Promise<BrainPage>;
  read(input: BrainAdapterReadInput): Promise<BrainPage | null>;
  forget(input: BrainAdapterForgetInput): Promise<BrainPage | null>;
  list(input: BrainAdapterListInput): Promise<BrainPage[]>;
  claimHandoff?(input: BrainAdapterClaimHandoffInput): Promise<BrainPage>;
  logEpisode?(input: BrainAdapterLogEpisodeInput): Promise<BrainEpisodeNode>;
  getEpisodeView?(input: BrainAdapterGetEpisodeViewInput): Promise<BrainEpisodeNode[]>;
  zoomEpisode?(input: BrainAdapterZoomEpisodeInput): Promise<BrainEpisodeZoomResult>;
  proposeLesson?(input: BrainAdapterProposeLessonInput): Promise<BrainReviewProposal>;
  getPendingLocalCliSummaries?(input: {
    orgId: string;
    principalId: string;
    limit?: number;
  }): Promise<LocalCliSummarizerHandoff>;
  upgradeEpisodeSummary?(input: {
    orgId: string;
    principalId: string;
    episodeId: string;
    summaryLine: string;
    tags?: string[];
    metadataPatch?: Record<string, unknown>;
  }): Promise<BrainEpisodeNode>;
}

function parseLocalCliPreference(rawModel: string | null | undefined): {
  preferredCli: "auto" | "claude" | "codex";
  model: string | null;
} {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed || trimmed.toLowerCase() === "auto") {
    return { preferredCli: "auto", model: null };
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("claude:")) {
    return { preferredCli: "claude", model: trimmed.slice("claude:".length).trim() || "haiku" };
  }
  if (lower === "claude") {
    return { preferredCli: "claude", model: "haiku" };
  }
  if (lower.startsWith("codex:")) {
    return { preferredCli: "codex", model: trimmed.slice("codex:".length).trim() || "gpt-4o-mini" };
  }
  if (lower === "codex") {
    return { preferredCli: "codex", model: "gpt-4o-mini" };
  }
  return { preferredCli: "auto", model: trimmed };
}

export async function resolvePendingLocalCliSummariesForDb(
  db: SupabaseClient,
  input: { orgId: string; principalId: string; limit?: number }
): Promise<LocalCliSummarizerHandoff> {
  const cfg = await getOrgBrainSummarizerSecretConfig(db, input.orgId);
  if (cfg.provider !== "local_cli") {
    return { enabled: false, preferredCli: "auto", model: null, pendingParents: [] };
  }
  const pref = parseLocalCliPreference(cfg.model);
  const parents = await listUnsummarizedParentEpisodes(db, {
    orgId: input.orgId,
    principalId: input.principalId,
    limit: input.limit ?? 2,
  });
  const pendingParents: LocalCliPendingParentEpisode[] = [];
  for (const parent of parents) {
    try {
      const zoomed = await zoomBrainEpisode(db, { orgId: input.orgId, nodeId: parent.id });
      if (zoomed.children.length < 2) continue;
      pendingParents.push({
        id: parent.id,
        level: parent.level,
        tags: parent.tags,
        child1Summary: zoomed.children[0].summaryLine,
        child2Summary: zoomed.children[1].summaryLine,
      });
    } catch {
      // Best-effort skip if node cannot be zoomed.
    }
  }
  return {
    enabled: true,
    preferredCli: pref.preferredCli,
    model: pref.model,
    pendingParents,
  };
}

export async function upgradeOwnedEpisodeSummaryForDb(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    episodeId: string;
    summaryLine: string;
    tags?: string[];
    metadataPatch?: Record<string, unknown>;
  }
): Promise<BrainEpisodeNode> {
  const zoomed = await zoomBrainEpisode(db, { orgId: input.orgId, nodeId: input.episodeId });
  if (zoomed.node.principalId !== input.principalId) {
    throw new AgentNetworkError("Episode node does not belong to this principal", 403, "HN403");
  }
  return updateBrainEpisodeSummary(db, {
    orgId: input.orgId,
    episodeId: input.episodeId,
    summaryLine: input.summaryLine,
    tags: input.tags,
    metadataPatch: input.metadataPatch,
  });
}

/**
 * Tier A adapter backed by Hivra's multi-tenant PostgreSQL store (`hivra_pg`).
 */
export function createHivraPostgresBrainAdapter(db: SupabaseClient): BrainBackendAdapter {
  return {
    backend: "hivra_pg",

    async brief(input) {
      return getBrainBrief(db, {
        orgId: input.orgId,
        sources: input.sources,
        recentLimit: input.limit,
        projectSlug: normalizeProjectSlug(input.project),
      });
    },

    async recall(input) {
      return runProjectScopedRecall(db, { ...input, allowLoopback: isLocalAuthMode() });
    },

    async remember(input) {
      const page = await putBrainPage(db, {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        title: input.title,
        bodyMd: input.content,
        mode: input.mode ?? "replace",
        pageType: input.pageType ?? "note",
        tags: input.tags ?? [],
        pinned: input.pinned ?? false,
        actorPrincipalId: input.actorPrincipalId ?? null,
        actorUserId: input.actorUserId ?? null,
        changeReason: input.reason ?? null,
        expectedRevision: input.expectedRevision ?? null,
        metadata: input.metadata ?? null,
        actorLabel: input.actorLabel ?? null,
        memoryScope: input.memoryScope ?? null,
        projectSlug: normalizeProjectSlug(input.projectSlug),
        expiresAt: input.expiresAt ?? null,
      });

      // Best-effort embedding generation so hybrid search stays warm without breaking writes.
      try {
        const embOverride = await resolveOrgEmbeddingRuntimeConfig(db, input.orgId, {
          allowLoopback: isLocalAuthMode(),
        }).catch(() => null);
        const { model, vector } = await generateTextEmbedding(`${page.title}\n${page.bodyMd}`, embOverride);
        await upsertBrainPageEmbedding(db, {
          orgId: input.orgId,
          pageId: page.id,
          model,
          embedding: vector,
        });
      } catch {
        // Non-fatal: FTS search still works if embedding RPC is unavailable.
      }

      return page;
    },

    async claimHandoff(input) {
      return claimBrainHandoff(db, {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        expectedRevision: input.expectedRevision,
        status: input.status,
        note: input.note ?? null,
        actorPrincipalId: input.actorPrincipalId ?? null,
        actorUserId: input.actorUserId ?? null,
        actorLabel: input.actorLabel ?? null,
      });
    },

    async logEpisode(input) {
      const node = await appendBrainEpisode(db, {
        orgId: input.orgId,
        principalId: input.principalId,
        rawContent: input.rawContent,
        summaryLine: input.summaryLine ?? null,
        tags: input.tags ?? [],
        metadata: input.metadata ?? {},
        projectSlug: normalizeProjectSlug(input.projectSlug),
      });
      await upgradeUnsummarizedParentEpisodes(db, input.orgId, {
        principalId: input.principalId,
        maxNodes: 2,
        allowLoopback: isLocalAuthMode(),
        timeoutMs: 4_000,
      }).catch(() => undefined);
      return node;
    },

    async getEpisodeView(input) {
      return getBrainEpisodeView(db, {
        orgId: input.orgId,
        principalId: input.principalId,
        limit: input.limit,
        projectSlug: normalizeProjectSlug(input.projectSlug),
      });
    },

    async zoomEpisode(input) {
      return zoomBrainEpisode(db, {
        orgId: input.orgId, nodeId: input.nodeId, principalId: input.principalId });
    },

    async getPendingLocalCliSummaries(input) {
      return resolvePendingLocalCliSummariesForDb(db, input);
    },

    async upgradeEpisodeSummary(input) {
      return upgradeOwnedEpisodeSummaryForDb(db, input);
    },

    async proposeLesson(input) {
      return createBrainProposal(db, {
        orgId: input.orgId,
        kind: "lesson_from_mistake",
        title: input.title,
        rationale: input.rationale,
        targetPageIds: [],
        proposedPayload: {
          source: input.source ?? "org",
          slug: input.slug,
          title: input.title,
          bodyMd: input.lesson,
          pageType: "lesson",
          tags: input.tags ?? ["lesson"],
        },
        evidenceEpisodeIds: input.evidenceEpisodeIds ?? [],
        evalPassed: true,
        sourcePrincipalId: input.principalId,
      });
    },

    async read(input) {
      return getBrainPage(db, {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
      });
    },

    async forget(input) {
      return forgetBrainPage(db, {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        reason: input.reason ?? null,
        actorPrincipalId: input.actorPrincipalId ?? null,
        actorUserId: input.actorUserId ?? null,
      });
    },

    async list(input) {
      return listBrainPages(db, {
        orgId: input.orgId,
        sources: input.sources,
        tag: input.tag,
        pinnedOnly: input.pinnedOnly,
        includeArchived: input.includeArchived,
        limit: input.limit,
      });
    },
  };
}

export function validateGbrainEndpoint(endpoint: string): string {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    throw new Error("gbrain endpoint is not configured");
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw new Error("gbrain endpoint must be a valid HTTP(S) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`gbrain endpoint protocol "${parsed.protocol}" is not allowed`);
  }
  const allowPrivateNetwork = isLocalAuthMode();
  if (!allowPrivateNetwork && parsed.protocol !== "https:") {
    throw new Error("gbrain endpoint must use https:// in managed hosting");
  }
  const safety = checkOutboundUrlSafety(parsed.toString(), { allowPrivateNetwork });
  if (!safety.ok) {
    throw new Error(`gbrain endpoint is not allowed (${safety.reason})`);
  }
  return parsed.toString();
}

export { createGbrainHttpBrainAdapter, type GbrainHttpAdapterConfig } from "./brain-gbrain-adapter";

const formatPlanMonthlyPrice = (cents: number): string =>
  cents % 100 === 0 ? `$${cents / 100}/mo` : `$${(cents / 100).toFixed(2)}/mo`;

export const GBRAIN_UPGRADE_REASON =
  `Dedicated managed gbrain is available on ${PLANS.fleet.name} (${formatPlanMonthlyPrice(PLANS.fleet.price)}), ${PLANS.command.name} (${formatPlanMonthlyPrice(PLANS.command.price)}), or self-hosted deployments ($0).`;

export interface GbrainPoolProfile {
  reservedCpu: number;
  burstCpu: number;
  reservedRamMb: number;
  scaleToZeroIdleMinutes: number;
  oversubscriptionEligible: boolean;
}

export const DEFAULT_GBRAIN_POOL_PROFILE: Readonly<GbrainPoolProfile> = {
  reservedCpu: 0.25,
  burstCpu: 1,
  reservedRamMb: 512,
  scaleToZeroIdleMinutes: 15,
  oversubscriptionEligible: true,
};

export interface GbrainPlanEligibilityInput {
  planKey: PlanKey | string;
  isSelfHosted: boolean;
  poolCpuTotal?: number;
  poolRamMbTotal?: number;
  activeCpuAllocated?: number;
  activeRamMbAllocated?: number;
}

export interface GbrainPlanEligibilityResult {
  eligible: boolean;
  reason: string | null;
  poolProfile: GbrainPoolProfile;
  poolAccounting?: {
    remainingCpu: number;
    remainingRamMb: number;
    requiresOversubscription: boolean;
  };
}

/**
 * Evaluates Tier B (`gbrain`) eligibility and returns its pool-accounted
 * oversubscription + idle scale-to-zero profile.
 */
export function evaluateGbrainPlanEligibility(
  input: GbrainPlanEligibilityInput
): GbrainPlanEligibilityResult {
  const poolProfile: GbrainPoolProfile = { ...DEFAULT_GBRAIN_POOL_PROFILE };
  const eligible =
    input.isSelfHosted === true || input.planKey === "fleet" || input.planKey === "command";

  const hasPoolNumbers =
    typeof input.poolCpuTotal === "number" &&
    typeof input.poolRamMbTotal === "number";

  const poolAccounting = hasPoolNumbers
    ? (() => {
        const remainingCpu = (input.poolCpuTotal as number) - (input.activeCpuAllocated ?? 0);
        const remainingRamMb = (input.poolRamMbTotal as number) - (input.activeRamMbAllocated ?? 0);
        return {
          remainingCpu,
          remainingRamMb,
          requiresOversubscription:
            remainingCpu < poolProfile.reservedCpu || remainingRamMb < poolProfile.reservedRamMb,
        };
      })()
    : undefined;

  if (!eligible) {
    return {
      eligible: false,
      reason: GBRAIN_UPGRADE_REASON,
      poolProfile,
      ...(poolAccounting ? { poolAccounting } : {}),
    };
  }

  return {
    eligible: true,
    reason: null,
    poolProfile,
    ...(poolAccounting ? { poolAccounting } : {}),
  };
}

export interface MigrateBrainBackendInput {
  sourceAdapter: BrainBackendAdapter;
  targetAdapter: BrainBackendAdapter;
  orgId: string;
  sources: string[];
  actorUserId: string;
  onStateChange?: (state: BrainMigrationState) => Promise<void> | void;
}

export interface MigrateBrainBackendResult {
  ok: true;
  migratedCount: number;
  digestSha256: string;
}

function resolveCanonicalPageScope(p: {
  slug: string;
  pageType: string;
  tags: readonly string[];
  memoryScope?: BrainMemoryScope | null;
  projectSlug?: string | null;
  expiresAt?: string | null;
}): { memoryScope: BrainMemoryScope; projectSlug: string | null; expiresAt: string | null } {
  let memoryScope: BrainMemoryScope;
  if (p.memoryScope === "project" || p.memoryScope === "global" || p.memoryScope === "ephemeral") {
    memoryScope = p.memoryScope;
  } else if (p.slug.toLowerCase().startsWith("workflows/move-")) {
    memoryScope = "ephemeral";
  } else if (
    p.pageType === "preference" ||
    p.pageType === "identity" ||
    p.tags.some((t) => t.toLowerCase() === "global")
  ) {
    memoryScope = "global";
  } else {
    memoryScope = "project";
  }
  const projectSlug = memoryScope === "global" ? null : (normalizeProjectSlug(p.projectSlug) ?? null);
  let expiresAt: string | null = null;
  if (typeof p.expiresAt === "string" && p.expiresAt.trim()) {
    const parsedTs = Date.parse(p.expiresAt.trim());
    expiresAt = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : p.expiresAt.trim();
  }
  return { memoryScope, projectSlug, expiresAt };
}

function normalizeForContentDigest(pages: readonly BrainPage[]) {
  return pages.map((p) => {
    const canonicalScope = resolveCanonicalPageScope(p);
    return {
      slug: p.slug,
      title: p.title,
      source: p.source,
      pageType: p.pageType,
      tags: p.tags,
      pinned: p.pinned,
      status: p.status,
      memoryScope: canonicalScope.memoryScope,
      projectSlug: canonicalScope.projectSlug,
      expiresAt: canonicalScope.expiresAt,
      // Strip backend-generated volatile metadata so cross-backend digest proves lossless content/metadata parity.
      revision: 1,
      updatedAt: null,
      updatedBy: null,
      bodyMd: p.bodyMd,
    };
  });
}

/**
 * Lossless Tier A ↔ Tier B migration:
 * 1. Exports all active pages from `sourceAdapter` as a deterministic Markdown bundle.
 * 2. Writes every page into `targetAdapter`.
 * 3. Reads back from `targetAdapter` and verifies page count + canonical content digest match.
 */
export async function migrateBrainBackend(
  input: MigrateBrainBackendInput
): Promise<MigrateBrainBackendResult> {
  const migrationState: BrainMigrationState =
    input.targetAdapter.backend === "gbrain" ? "migrating_to_gbrain" : "migrating_to_hivra_pg";

  await input.onStateChange?.(migrationState);

  try {
    const sourcePages = await input.sourceAdapter.list({
      orgId: input.orgId,
      sources: input.sources,
      includeArchived: false,
      limit: 10000,
    });
    const activeSourcePages = sourcePages.filter((p) => p.status === "active");

    const sourceBundle = exportBrainToMarkdownBundle(activeSourcePages);
    const parsedPages = importMarkdownBundleToPages(sourceBundle);

    for (const page of parsedPages) {
      const canonicalScope = resolveCanonicalPageScope(page);
      await input.targetAdapter.remember({
        orgId: input.orgId,
        source: page.source,
        slug: page.slug,
        title: page.title,
        content: page.bodyMd,
        mode: "replace",
        pageType: page.pageType,
        tags: page.tags,
        pinned: page.pinned,
        memoryScope: canonicalScope.memoryScope,
        projectSlug: canonicalScope.projectSlug,
        expiresAt: canonicalScope.expiresAt,
        actorUserId: input.actorUserId,
        reason: `migrate_from_${input.sourceAdapter.backend}`,
      });
    }

    const targetPages = await input.targetAdapter.list({
      orgId: input.orgId,
      sources: input.sources,
      includeArchived: false,
      limit: 10000,
    });
    const activeTargetPages = targetPages.filter((p) => p.status === "active");

    const migratedKeys = new Set(parsedPages.map((p) => `${p.source}\0${p.slug}`));
    const matchingTargetPages = activeTargetPages.filter((p) =>
      migratedKeys.has(`${p.source}\0${p.slug}`)
    );

    if (matchingTargetPages.length !== activeSourcePages.length) {
      throw new Error(
        `Migration verification failed: expected ${activeSourcePages.length} pages in target, found ${matchingTargetPages.length}`
      );
    }

    const expectedContentBundle = exportBrainToMarkdownBundle(
      normalizeForContentDigest(activeSourcePages)
    );
    const actualContentBundle = exportBrainToMarkdownBundle(
      normalizeForContentDigest(matchingTargetPages)
    );

    if (expectedContentBundle.digestSha256 !== actualContentBundle.digestSha256) {
      throw new Error("Migration verification failed: content digest mismatch between source and target");
    }

    await input.onStateChange?.("idle");
    return {
      ok: true,
      migratedCount: activeSourcePages.length,
      digestSha256: expectedContentBundle.digestSha256,
    };
  } catch (err) {
    await input.onStateChange?.("failed");
    throw err;
  }
}
