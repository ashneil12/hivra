import type { SupabaseClient } from "@supabase/supabase-js";

import type { PlanKey } from "@/lib/subscription/plans";

import {
  generateTextEmbedding,
  resolveOrgEmbeddingRuntimeConfig,
} from "./brain-embeddings";
import { upgradeUnsummarizedParentEpisodes } from "./brain-summarizer";
import { AgentNetworkError } from "./store";
import {
  exportBrainToMarkdownBundle,
  importMarkdownBundleToPages,
  parseBrainPageFromMarkdown,
  slugifyMemoryTitle,
} from "./brain-markdown";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";
import { detectExplicitProjectMention, normalizeProjectSlug } from "./project-scope";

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
  searchBrainPages,
  searchBrainPagesHybrid,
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

async function resolvePendingLocalCliSummariesForDb(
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

async function upgradeOwnedEpisodeSummaryForDb(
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
      const scope: BrainRecallScope = input.scope ?? "auto";
      let targetProject = normalizeProjectSlug(input.project);
      if (scope === "auto" && input.sources.length > 0) {
        try {
          const { data: projRows } = await db
            .from("hivra_brain_pages")
            .select("project_slug")
            .eq("org_id", input.orgId)
            .eq("status", "active")
            .eq("memory_scope", "project")
            .in("source", [...input.sources])
            .not("project_slug", "is", null)
            .order("updated_at", { ascending: false })
            .limit(200);
          const known = Array.isArray(projRows)
            ? projRows.map((r) => (r as { project_slug?: string | null }).project_slug)
            : [];
          const mentioned = detectExplicitProjectMention(input.query, known);
          if (mentioned && mentioned !== targetProject) {
            targetProject = mentioned;
          }
        } catch {
          // Best-effort project mention detection
        }
      }
      let queryVector: number[] | null = null;
      try {
        const embOverride = await resolveOrgEmbeddingRuntimeConfig(db, input.orgId, {
          allowLoopback: isLocalAuthMode(),
        }).catch(() => null);
        const { vector } = await generateTextEmbedding(input.query, embOverride);
        queryVector = vector;
      } catch {
        queryVector = null;
      }
      try {
        return await searchBrainPagesHybrid(db, {
          orgId: input.orgId,
          sources: input.sources,
          query: input.query,
          queryEmbedding: queryVector,
          limit: input.limit,
          projectSlug: targetProject,
          scope,
        });
      } catch {
        return searchBrainPages(db, {
          orgId: input.orgId,
          sources: input.sources,
          query: input.query,
          limit: input.limit,
        });
      }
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

export const GBRAIN_ALLOWED_TOOLS = new Set([
  "memory_brief",
  "memory_recall",
  "memory_remember",
  "memory_read",
  "memory_forget",
  "memory_list",
  "memory_handoff",
  "memory_claim",
] as const);

export interface GbrainHttpAdapterConfig {
  endpoint: string;
  bearerToken: string;
  fetchImpl?: typeof fetch;
  /**
   * Optional Hivra Postgres client used to keep Layer 1 episodic zoom trees
   * (`memory_log_episode` / `memory_zoom`) and Review Memory lesson proposals
   * (`memory_propose_lesson`) active on top of gbrain.
   */
  overlayDb?: SupabaseClient;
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

function coerceBrainPage(raw: unknown, fallback: { orgId: string; source?: string; slug?: string }): BrainPage {
  if (typeof raw === "string") {
    const parsed = parseBrainPageFromMarkdown(raw, fallback.source ?? "org");
    const now = new Date().toISOString();
    return {
      id: `${fallback.orgId}:${parsed.source}:${parsed.slug}`,
      orgId: fallback.orgId,
      source: parsed.source,
      slug: parsed.slug,
      title: parsed.title,
      pageType: parsed.pageType,
      tags: parsed.tags,
      bodyMd: parsed.bodyMd,
      pinned: parsed.pinned,
      status: parsed.status,
      revision: parsed.revision,
      createdByPrincipalId: null,
      createdByUserId: null,
      updatedByPrincipalId: parsed.updatedBy,
      updatedByUserId: null,
      createdAt: parsed.updatedAt ?? now,
      updatedAt: parsed.updatedAt ?? now,
    };
  }

  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const now = new Date().toISOString();
  const title = typeof obj.title === "string" && obj.title ? obj.title : fallback.slug ?? "Untitled";
  const slug =
    typeof obj.slug === "string" && obj.slug ? obj.slug : slugifyMemoryTitle(fallback.slug ?? title);
  const source = typeof obj.source === "string" && obj.source ? obj.source : fallback.source ?? "org";
  const statusRaw = typeof obj.status === "string" ? obj.status : "active";
  const status =
    statusRaw === "active" || statusRaw === "archived" || statusRaw === "superseded"
      ? statusRaw
      : "active";

  return {
    id: typeof obj.id === "string" && obj.id ? obj.id : `${fallback.orgId}:${source}:${slug}`,
    orgId: typeof obj.orgId === "string" ? obj.orgId : fallback.orgId,
    source,
    slug,
    title,
    pageType:
      typeof obj.pageType === "string"
        ? obj.pageType
        : typeof obj.type === "string"
          ? obj.type
          : "note",
    tags: Array.isArray(obj.tags) ? obj.tags.map(String) : [],
    bodyMd:
      typeof obj.bodyMd === "string"
        ? obj.bodyMd
        : typeof obj.body === "string"
          ? obj.body
          : typeof obj.content === "string"
            ? obj.content
            : "",
    pinned: Boolean(obj.pinned),
    status,
    revision:
      typeof obj.revision === "number" && Number.isInteger(obj.revision) && obj.revision >= 1
        ? obj.revision
        : 1,
    createdByPrincipalId:
      typeof obj.createdByPrincipalId === "string" ? obj.createdByPrincipalId : null,
    createdByUserId: typeof obj.createdByUserId === "string" ? obj.createdByUserId : null,
    updatedByPrincipalId:
      typeof obj.updatedByPrincipalId === "string"
        ? obj.updatedByPrincipalId
        : typeof obj.updatedBy === "string"
          ? obj.updatedBy
          : null,
    updatedByUserId: typeof obj.updatedByUserId === "string" ? obj.updatedByUserId : null,
    metadata:
      obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
        ? (obj.metadata as Record<string, unknown>)
        : {},
    actorLabel:
      typeof obj.actorLabel === "string"
        ? obj.actorLabel
        : typeof obj.actor_label === "string"
          ? obj.actor_label
          : null,
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : now,
  };
}

function coerceSearchHit(raw: unknown, fallbackOrgId: string): BrainSearchHit {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title : "Untitled";
  const slug = typeof obj.slug === "string" && obj.slug ? obj.slug : slugifyMemoryTitle(title);
  const source = typeof obj.source === "string" && obj.source ? obj.source : "org";
  return {
    id: typeof obj.id === "string" && obj.id ? obj.id : `${fallbackOrgId}:${source}:${slug}`,
    source,
    slug,
    title,
    pageType:
      typeof obj.pageType === "string"
        ? obj.pageType
        : typeof obj.type === "string"
          ? obj.type
          : "note",
    tags: Array.isArray(obj.tags) ? obj.tags.map(String) : [],
    bodyMd:
      typeof obj.bodyMd === "string"
        ? obj.bodyMd
        : typeof obj.snippet === "string"
          ? obj.snippet
          : typeof obj.body === "string"
            ? obj.body
            : "",
    pinned: Boolean(obj.pinned),
    revision:
      typeof obj.revision === "number" && Number.isInteger(obj.revision) && obj.revision >= 1
        ? obj.revision
        : 1,
    updatedByPrincipalId:
      typeof obj.updatedByPrincipalId === "string"
        ? obj.updatedByPrincipalId
        : typeof obj.updatedBy === "string"
          ? obj.updatedBy
          : null,
    updatedByUserId: typeof obj.updatedByUserId === "string" ? obj.updatedByUserId : null,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
    rank: typeof obj.rank === "number" && Number.isFinite(obj.rank) ? obj.rank : 0,
  };
}

function unwrapMcpPayload(rpcResult: unknown): unknown {
  if (!rpcResult || typeof rpcResult !== "object") return rpcResult;
  const record = rpcResult as Record<string, unknown>;
  if ("structuredContent" in record && record.structuredContent !== undefined) {
    return record.structuredContent;
  }
  if (Array.isArray(record.content) && record.content.length > 0) {
    const first = record.content[0] as Record<string, unknown> | undefined;
    if (first && typeof first.text === "string") {
      try {
        return JSON.parse(first.text);
      } catch {
        return first.text;
      }
    }
  }
  return record;
}

/**
 * Tier B adapter speaking to a dedicated private `gbrain` MCP HTTP endpoint
 * using a server-held org credential (never forwards agent box tokens).
 */
export function createGbrainHttpBrainAdapter(config: GbrainHttpAdapterConfig): BrainBackendAdapter {
  const endpoint = validateGbrainEndpoint(config.endpoint);
  const bearerToken = typeof config.bearerToken === "string" ? config.bearerToken.trim() : "";
  if (!bearerToken) {
    throw new Error("gbrain bearerToken is required");
  }
  const allowPrivateNetwork = isLocalAuthMode();
  const fetchFn: typeof fetch = config.fetchImpl ?? ((input, init) => ssrfSafeFetch(String(input), init, { allowPrivateNetwork }));
  let requestCounter = 0;

  async function callGbrainTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    if (!GBRAIN_ALLOWED_TOOLS.has(toolName as never)) {
      throw new Error(`Disallowed gbrain tool: ${toolName}`);
    }
    const id = ++requestCounter;
    const response = await fetchFn(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: args,
        },
      }),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`gbrain HTTP error ${response.status} calling ${toolName}`);
    }

    const payload = (await response.json().catch(() => null)) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    } | null;
    if (!payload || typeof payload !== "object") throw new Error(`gbrain returned invalid JSON calling ${toolName}`);
    if (payload.error) {
      throw new Error(`gbrain RPC error (${payload.error.code ?? "unknown"}): ${payload.error.message ?? "failed"}`);
    }

    const resultRecord = payload.result as Record<string, unknown> | undefined;
    if (resultRecord && resultRecord.isError === true) {
      const content = Array.isArray(resultRecord.content) ? resultRecord.content : [];
      const firstText = (content[0] as { text?: string } | undefined)?.text ?? "gbrain tool error";
      throw new Error(firstText);
    }

    return unwrapMcpPayload(payload.result);
  }

  return {
    backend: "gbrain",

    async brief(input) {
      const raw = await callGbrainTool("memory_brief", {
        orgId: input.orgId,
        sources: input.sources,
        maxChars: input.maxChars,
        limit: input.limit,
      });
      const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const pinned = Array.isArray(obj.pinned)
        ? obj.pinned.map((p) => coerceBrainPage(p, { orgId: input.orgId }))
        : [];
      const handoffs = Array.isArray(obj.handoffs)
        ? obj.handoffs.map((p) => coerceBrainPage(p, { orgId: input.orgId }))
        : [];
      const apps = Array.isArray(obj.apps)
        ? obj.apps.map((p) => coerceBrainPage(p, { orgId: input.orgId }))
        : [];
      const recent = Array.isArray(obj.recent)
        ? obj.recent.map((p) => coerceBrainPage(p, { orgId: input.orgId }))
        : [];
      return { pinned, handoffs, apps, recent };
    },

    async recall(input) {
      const raw = await callGbrainTool("memory_recall", {
        orgId: input.orgId,
        sources: input.sources,
        query: input.query,
        limit: input.limit,
      });
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).hits)
          ? ((raw as Record<string, unknown>).hits as unknown[])
          : [];
      return list.map((item) => coerceSearchHit(item, input.orgId));
    },

    async remember(input) {
      const raw = await callGbrainTool("memory_remember", {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        title: input.title,
        content: input.content,
        mode: input.mode ?? "replace",
        pageType: input.pageType ?? "note",
        tags: input.tags ?? [],
        pinned: input.pinned ?? false,
        actorPrincipalId: input.actorPrincipalId ?? null,
        actorUserId: input.actorUserId ?? null,
        reason: input.reason ?? null,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(input.actorLabel !== undefined ? { actorLabel: input.actorLabel } : {}),
      });
      const obj =
        raw && typeof raw === "object" && "page" in (raw as Record<string, unknown>)
          ? (raw as Record<string, unknown>).page
          : raw;
      return coerceBrainPage(obj, {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
      });
    },

    async claimHandoff(input) {
      const raw = await callGbrainTool("memory_claim", {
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
      const obj =
        raw && typeof raw === "object" && "page" in (raw as Record<string, unknown>)
          ? (raw as Record<string, unknown>).page
          : raw;
      return coerceBrainPage(obj, {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
      });
    },

    async read(input) {
      const raw = await callGbrainTool("memory_read", {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
      });
      if (raw === null || raw === undefined) return null;
      if (typeof raw === "object" && "page" in (raw as Record<string, unknown>)) {
        const inner = (raw as Record<string, unknown>).page;
        return inner ? coerceBrainPage(inner, input) : null;
      }
      if (typeof raw === "object" && (raw as Record<string, unknown>).found === false) {
        return null;
      }
      return coerceBrainPage(raw, input);
    },

    async forget(input) {
      const raw = await callGbrainTool("memory_forget", {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        reason: input.reason ?? null,
        actorPrincipalId: input.actorPrincipalId ?? null,
        actorUserId: input.actorUserId ?? null,
      });
      if (raw === null || raw === undefined) return null;
      if (typeof raw === "object" && "page" in (raw as Record<string, unknown>)) {
        const inner = (raw as Record<string, unknown>).page;
        return inner ? coerceBrainPage(inner, input) : null;
      }
      return coerceBrainPage(raw, input);
    },

    async list(input) {
      const raw = await callGbrainTool("memory_list", {
        orgId: input.orgId,
        sources: input.sources,
        tag: input.tag,
        pinnedOnly: input.pinnedOnly,
        includeArchived: input.includeArchived,
        limit: input.limit,
      });
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).pages)
          ? ((raw as Record<string, unknown>).pages as unknown[])
          : [];
      return list.map((item) => coerceBrainPage(item, { orgId: input.orgId }));
    },

    ...(config.overlayDb
      ? {
          async logEpisode(input) {
            const node = await appendBrainEpisode(config.overlayDb!, {
              orgId: input.orgId,
              principalId: input.principalId,
              rawContent: input.rawContent,
              summaryLine: input.summaryLine ?? null,
              tags: input.tags ?? [],
              metadata: input.metadata ?? {},
              projectSlug: normalizeProjectSlug(input.projectSlug),
            });
            await upgradeUnsummarizedParentEpisodes(config.overlayDb!, input.orgId, {
              principalId: input.principalId,
              maxNodes: 2,
              allowLoopback: isLocalAuthMode(),
              timeoutMs: 4_000,
            }).catch(() => undefined);
            return node;
          },
          async getEpisodeView(input) {
            return getBrainEpisodeView(config.overlayDb!, {
              orgId: input.orgId,
              principalId: input.principalId,
              limit: input.limit,
              projectSlug: normalizeProjectSlug(input.projectSlug),
            });
          },
          async zoomEpisode(input) {
            return zoomBrainEpisode(config.overlayDb!, {
              orgId: input.orgId,
              nodeId: input.nodeId,
              principalId: input.principalId,
            });
          },
          async getPendingLocalCliSummaries(input) {
            return resolvePendingLocalCliSummariesForDb(config.overlayDb!, input);
          },
          async upgradeEpisodeSummary(input) {
            return upgradeOwnedEpisodeSummaryForDb(config.overlayDb!, input);
          },
          async proposeLesson(input) {
            return createBrainProposal(config.overlayDb!, {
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
        }
      : {}),
  };
}

export const GBRAIN_UPGRADE_REASON =
  "Dedicated gbrain is available on Power ($19.99/mo), Command ($49/mo), or self-hosted deployments.";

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

function normalizeForContentDigest(pages: readonly BrainPage[]) {
  return pages.map((p) => ({
    slug: p.slug,
    title: p.title,
    source: p.source,
    pageType: p.pageType,
    tags: p.tags,
    pinned: p.pinned,
    status: p.status,
    // Strip backend-generated volatile metadata so cross-backend digest proves lossless content/metadata parity.
    revision: 1,
    updatedAt: null,
    updatedBy: null,
    bodyMd: p.bodyMd,
  }));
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
