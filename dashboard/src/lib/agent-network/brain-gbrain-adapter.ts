import type { SupabaseClient } from "@supabase/supabase-js";

import { isLocalAuthMode } from "@/lib/self-host/config";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import type { BrainBackendAdapter } from "./brain-adapter";
import {
  resolvePendingLocalCliSummariesForDb,
  upgradeOwnedEpisodeSummaryForDb,
  validateGbrainEndpoint,
} from "./brain-adapter";
import { parseBrainPageFromMarkdown, slugifyMemoryTitle } from "./brain-markdown";
import {
  appendBrainEpisode,
  createBrainProposal,
  getBrainEpisodeView,
  zoomBrainEpisode,
} from "./brain-store";
import { upgradeUnsummarizedParentEpisodes } from "./brain-summarizer";
import type {
  BrainMemoryScope,
  BrainOtherProjectSummary,
  BrainPage,
  BrainRecallScope,
  BrainSearchHit,
} from "./brain-types";
import { detectExplicitProjectMention, normalizeProjectSlug } from "./project-scope";

const GBRAIN_ALLOWED_TOOLS = new Set([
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

function parseMemoryScopeValue(value: unknown): BrainMemoryScope | undefined {
  if (value === "project" || value === "global" || value === "ephemeral") {
    return value;
  }
  return undefined;
}

function parseIsoStringValue(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return undefined;
}

function isExpiredTimestamp(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts <= Date.now();
}

function coerceBrainPage(
  raw: unknown,
  fallback: {
    orgId: string;
    source?: string;
    slug?: string;
    memoryScope?: BrainMemoryScope | null;
    projectSlug?: string | null;
    expiresAt?: string | null;
  },
): BrainPage {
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
      memoryScope:
        parsed.memoryScope ??
        fallback.memoryScope ??
        (parsed.slug.toLowerCase().startsWith("workflows/move-") ? "ephemeral" : undefined),
      projectSlug:
        parsed.projectSlug !== undefined
          ? normalizeProjectSlug(parsed.projectSlug)
          : fallback.projectSlug !== undefined
            ? normalizeProjectSlug(fallback.projectSlug)
            : undefined,
      expiresAt: parsed.expiresAt !== undefined ? parsed.expiresAt : fallback.expiresAt ?? undefined,
      createdAt: parsed.updatedAt ?? now,
      updatedAt: parsed.updatedAt ?? now,
    };
  }

  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const metadata =
    obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
      ? (obj.metadata as Record<string, unknown>)
      : {};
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

  const rawProject =
    obj.projectSlug ??
    obj.project_slug ??
    metadata.projectSlug ??
    metadata.project_slug ??
    fallback.projectSlug;
  const projectSlug =
    rawProject === null
      ? null
      : typeof rawProject === "string"
        ? normalizeProjectSlug(rawProject)
        : undefined;

  const memoryScope =
    parseMemoryScopeValue(
      obj.memoryScope ?? obj.memory_scope ?? metadata.memoryScope ?? metadata.memory_scope ?? fallback.memoryScope,
    ) ?? (slug.toLowerCase().startsWith("workflows/move-") ? "ephemeral" : projectSlug ? "project" : undefined);

  const expiresAt = parseIsoStringValue(
    obj.expiresAt ?? obj.expires_at ?? metadata.expiresAt ?? metadata.expires_at ?? fallback.expiresAt,
  );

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
    metadata,
    actorLabel:
      typeof obj.actorLabel === "string"
        ? obj.actorLabel
        : typeof obj.actor_label === "string"
          ? obj.actor_label
          : null,
    ...(memoryScope !== undefined ? { memoryScope } : {}),
    ...(projectSlug !== undefined ? { projectSlug } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : now,
  };
}

interface CoercedSearchHitWithExpiry {
  hit: BrainSearchHit;
  expiresAt: string | null | undefined;
}

function coerceSearchHitWithExpiry(raw: unknown, fallbackOrgId: string): CoercedSearchHitWithExpiry {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const metadata =
    obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
      ? (obj.metadata as Record<string, unknown>)
      : {};
  const title = typeof obj.title === "string" ? obj.title : "Untitled";
  const slug = typeof obj.slug === "string" && obj.slug ? obj.slug : slugifyMemoryTitle(title);
  const source = typeof obj.source === "string" && obj.source ? obj.source : "org";
  const rawProject =
    obj.projectSlug ?? obj.project_slug ?? metadata.projectSlug ?? metadata.project_slug;
  const projectSlug =
    rawProject === null
      ? null
      : typeof rawProject === "string"
        ? normalizeProjectSlug(rawProject)
        : undefined;
  const memoryScope =
    parseMemoryScopeValue(
      obj.memoryScope ?? obj.memory_scope ?? metadata.memoryScope ?? metadata.memory_scope,
    ) ?? (slug.toLowerCase().startsWith("workflows/move-") ? "ephemeral" : projectSlug ? "project" : undefined);
  const expiresAt = parseIsoStringValue(
    obj.expiresAt ?? obj.expires_at ?? metadata.expiresAt ?? metadata.expires_at,
  );

  return {
    expiresAt,
    hit: {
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
      ...(memoryScope !== undefined ? { memoryScope } : {}),
      ...(projectSlug !== undefined ? { projectSlug } : {}),
      rank: typeof obj.rank === "number" && Number.isFinite(obj.rank) ? obj.rank : 0,
    },
  };
}

function coerceOtherProjects(raw: unknown): BrainOtherProjectSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: BrainOtherProjectSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const projectSlug = normalizeProjectSlug(
      typeof rec.projectSlug === "string"
        ? rec.projectSlug
        : typeof rec.project_slug === "string"
          ? rec.project_slug
          : null,
    );
    if (!projectSlug) continue;
    const pageCount =
      typeof rec.pageCount === "number" && Number.isFinite(rec.pageCount)
        ? Math.max(0, Math.floor(rec.pageCount))
        : typeof rec.page_count === "number" && Number.isFinite(rec.page_count)
          ? Math.max(0, Math.floor(rec.page_count))
          : 0;
    const lastUpdatedAt =
      typeof rec.lastUpdatedAt === "string"
        ? rec.lastUpdatedAt
        : typeof rec.last_updated_at === "string"
          ? rec.last_updated_at
          : new Date().toISOString();
    out.push({ projectSlug, pageCount, lastUpdatedAt });
  }
  return out;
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
  const fetchFn: typeof fetch =
    config.fetchImpl ??
    ((input, init) => ssrfSafeFetch(String(input), init, { allowPrivateNetwork }));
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

    const rawText = await response.text().catch(() => "");
    let payload: {
      result?: unknown;
      error?: { code?: number; message?: string };
    } | null = null;
    const trimmed = rawText.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as { result?: unknown; error?: { code?: number; message?: string } };
        }
      } catch {
        payload = null;
      }
    } else if (trimmed.includes("data:")) {
      let rpcObj: { result?: unknown; error?: { code?: number; message?: string } } | null = null;
      let fallbackObj: { result?: unknown; error?: { code?: number; message?: string } } | null = null;
      for (const frame of trimmed.split(/\r?\n\r?\n/)) {
        const dataLines: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue;
        const dataStr = dataLines.join("\n").trim();
        if (!dataStr || dataStr === "[DONE]") continue;
        try {
          const parsed = JSON.parse(dataStr) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const rec = parsed as { result?: unknown; error?: { code?: number; message?: string } };
            if ("result" in rec || "error" in rec) rpcObj = rec;
            else fallbackObj = rec;
          }
        } catch {
          // ignore non-JSON SSE lines
        }
      }
      payload = rpcObj ?? fallbackObj;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error(`gbrain returned invalid JSON calling ${toolName}`);
    }
    if (payload.error) {
      throw new Error(
        `gbrain RPC error (${payload.error.code ?? "unknown"}): ${payload.error.message ?? "failed"}`,
      );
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
      const normalizedProject = normalizeProjectSlug(input.project);
      const fetchLimit = normalizedProject
        ? Math.min(50, Math.max((input.limit ?? 10) * 3, 24))
        : input.limit;
      const raw = await callGbrainTool("memory_brief", {
        orgId: input.orgId,
        sources: input.sources,
        maxChars: input.maxChars,
        limit: fetchLimit,
        ...(normalizedProject ? { project: normalizedProject } : {}),
      });
      const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const droppedByProject = new Map<string, { slugs: Set<string>; lastUpdatedAt: string }>();
      const filterPages = (items: unknown): BrainPage[] => {
        if (!Array.isArray(items)) return [];
        const coerced = items.map((p) => coerceBrainPage(p, { orgId: input.orgId }));
        const kept: BrainPage[] = [];
        for (const page of coerced) {
          if (page.memoryScope === "ephemeral" || isExpiredTimestamp(page.expiresAt)) {
            continue;
          }
          if (
            normalizedProject &&
            page.memoryScope !== "global" &&
            page.projectSlug &&
            page.projectSlug !== normalizedProject
          ) {
            const entry = droppedByProject.get(page.projectSlug) ?? {
              slugs: new Set<string>(),
              lastUpdatedAt: page.updatedAt,
            };
            entry.slugs.add(`${page.source}:${page.slug}`);
            if (page.updatedAt > entry.lastUpdatedAt) {
              entry.lastUpdatedAt = page.updatedAt;
            }
            droppedByProject.set(page.projectSlug, entry);
            continue;
          }
          kept.push(page);
        }
        return kept;
      };

      const pinned = filterPages(obj.pinned);
      const handoffs = filterPages(obj.handoffs);
      const apps = filterPages(obj.apps);
      const recent = filterPages(obj.recent);
      const serverOtherProjects = coerceOtherProjects(obj.otherProjects ?? obj.other_projects);
      const otherProjects: BrainOtherProjectSummary[] =
        serverOtherProjects.length > 0
          ? serverOtherProjects
          : [...droppedByProject.entries()]
              .map(([projectSlug, info]) => ({
                projectSlug,
                pageCount: info.slugs.size,
                lastUpdatedAt: info.lastUpdatedAt,
              }))
              .sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt));

      return {
        pinned,
        handoffs,
        apps,
        recent,
        ...(otherProjects.length > 0 ? { otherProjects } : {}),
      };
    },

    async recall(input) {
      const targetLimit = Math.max(1, input.limit ?? 8);
      const effectiveScope: BrainRecallScope = input.scope ?? "auto";
      const fetchLimit =
        input.project !== undefined || input.scope !== undefined
          ? Math.min(50, Math.max(targetLimit * 3, 20))
          : targetLimit;
      const raw = await callGbrainTool("memory_recall", {
        orgId: input.orgId,
        sources: input.sources,
        query: input.query,
        limit: fetchLimit,
        ...(input.project !== undefined ? { project: input.project } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
      });
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).hits)
          ? ((raw as Record<string, unknown>).hits as unknown[])
          : [];

      const activeHits = list
        .map((item) => coerceSearchHitWithExpiry(item, input.orgId))
        .filter(({ hit, expiresAt }) => hit.memoryScope !== "ephemeral" && !isExpiredTimestamp(expiresAt))
        .map(({ hit }) => hit);

      const currentProject = normalizeProjectSlug(input.project);
      let filtered = activeHits;
      if (effectiveScope === "global") {
        filtered = activeHits.filter((hit) => hit.memoryScope === "global");
      } else if (effectiveScope === "current" && currentProject) {
        filtered = activeHits.filter(
          (hit) => hit.memoryScope === "global" || hit.projectSlug === currentProject,
        );
      }

      if (effectiveScope === "auto") {
        const knownProjects = [
          currentProject,
          ...filtered.map((hit) => hit.projectSlug),
        ];
        const mentionedProject = detectExplicitProjectMention(input.query, knownProjects);
        const boostProject = mentionedProject ?? currentProject;
        if (boostProject) {
          const total = filtered.length;
          filtered = filtered
            .map((hit, idx) => {
              const baseScore = hit.rank > 0 ? hit.rank : (total - idx) / Math.max(1, total);
              const isMatch = hit.projectSlug === boostProject;
              const boostedScore = isMatch ? baseScore * 1.2 + 0.15 : baseScore;
              return { hit, idx, boostedScore };
            })
            .sort((a, b) => b.boostedScore - a.boostedScore || a.idx - b.idx)
            .map((entry) => entry.hit);
        }
      }

      return filtered.slice(0, targetLimit);
    },

    async remember(input) {
      const normalizedProject =
        input.memoryScope === "global"
          ? null
          : input.projectSlug !== undefined
            ? normalizeProjectSlug(input.projectSlug)
            : undefined;
      const mergedMetadata: Record<string, unknown> = {
        ...(input.metadata ?? {}),
        ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
        ...(normalizedProject !== undefined ? { projectSlug: normalizedProject } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      };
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
        ...(Object.keys(mergedMetadata).length > 0 ? { metadata: mergedMetadata } : {}),
        ...(input.actorLabel !== undefined ? { actorLabel: input.actorLabel } : {}),
        ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
        ...(normalizedProject !== undefined ? { projectSlug: normalizedProject } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      });
      const obj =
        raw && typeof raw === "object" && "page" in (raw as Record<string, unknown>)
          ? (raw as Record<string, unknown>).page
          : raw;
      return coerceBrainPage(obj, {
        orgId: input.orgId,
        source: input.source,
        slug: input.slug,
        memoryScope: input.memoryScope,
        projectSlug: normalizedProject,
        expiresAt: input.expiresAt,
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
