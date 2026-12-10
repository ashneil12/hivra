import crypto from "node:crypto";

import { RunnerHttpError } from "./supervisor.mjs";

const HIVRA_BRIDGE_TOOLS = new Set([
  "memory_brief",
  "memory_recall",
  "memory_remember",
  "memory_read",
  "memory_forget",
  "memory_list",
  "memory_claim",
  "memory_handoff",
]);

export function isHivraBridgeTool(toolName) {
  return typeof toolName === "string" && HIVRA_BRIDGE_TOOLS.has(toolName);
}

function isJsonRpcResponseObject(obj) {
  return Boolean(
    obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      ("result" in obj || "error" in obj),
  );
}

/**
 * Parses either a plain JSON-RPC object or a Streamable HTTP SSE frame
 * (`event: message\ndata: {...}\n\n`) returned by `gbrain serve --http`.
 */
export function parseGbrainRpcBody(body) {
  if (body && typeof body === "object" && !Array.isArray(body)) return body;
  const text = String(body ?? "").trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  const frames = text.split(/\r?\n\r?\n/);
  let rpcResponse = null;
  let fallbackObj = null;
  for (const frame of frames) {
    const dataLines = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (isJsonRpcResponseObject(parsed)) {
        rpcResponse = parsed;
      } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fallbackObj = parsed;
      }
    } catch {
      // ignore non-JSON SSE data frames
    }
  }
  return rpcResponse || fallbackObj;
}

const QUOTED_EXCERPT_RE = /^\[quoted [^\]]+\]\r?\n```(?:text)?\r?\n([\s\S]*?)\r?\n```$/;

/**
 * Upstream gbrain v0.60+ wraps agent-written fields in a deterministic
 * `[quoted conversation excerpt ...]\n```text\n...\n```` envelope.
 * Unwrap recursively with a depth cap and prototype-key guard.
 */
export function unwrapGbrainQuoted(value, depth = 0) {
  if (depth > 32) return value;
  if (typeof value === "string") {
    const match = value.match(QUOTED_EXCERPT_RE);
    return match ? match[1] : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => unwrapGbrainQuoted(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = unwrapGbrainQuoted(v, depth + 1);
    }
    return out;
  }
  return value;
}

function sanitizeSegment(segment) {
  let cleaned = String(segment || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-");
  while (cleaned.startsWith("-") || cleaned.startsWith(".") || cleaned.startsWith("_")) {
    cleaned = cleaned.slice(1);
  }
  while (cleaned.endsWith("-") || cleaned.endsWith(".") || cleaned.endsWith("_")) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

/**
 * Maps Hivra `(source, slug)` onto a collision-free slug accepted by upstream gbrain
 * (no `--` hyphen runs, no leading/trailing hyphens on any path segment).
 * Always appends a deterministic 12-hex SHA-256 hash of `source\0slug` so
 * distinct Hivra keys can never collide regardless of case, slashes, or punctuation.
 */
export function toGbrainSlug(source, slug) {
  const rawSource = String(source ?? "org");
  const rawSlug = String(slug ?? "");
  const digest = crypto
    .createHash("sha256")
    .update(`${rawSource}\0${rawSlug}`)
    .digest("hex")
    .slice(0, 12);
  const sourceSegs = rawSource
    .split("/")
    .map((s) => sanitizeSegment(s))
    .filter(Boolean);
  const slugSegs = rawSlug
    .split("/")
    .map((s) => sanitizeSegment(s))
    .filter(Boolean);
  const safeSource = sourceSegs.length > 0 ? sourceSegs.join("/") : "org";
  const safeSlug = slugSegs.length > 0 ? slugSegs.join("/") : "item";
  return `hivra/p/${safeSource}/${safeSlug}/${digest}`;
}

function yamlScalar(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return JSON.stringify(String(value));
}

function serializeHivraPageMarkdown(page) {
  const lines = [
    "---",
    `title: ${yamlScalar(page.title)}`,
    `source: ${yamlScalar(page.source)}`,
    `hivra_slug: ${yamlScalar(page.slug)}`,
    `slug: ${yamlScalar(page.slug)}`,
    `page_type: ${yamlScalar(page.pageType || "note")}`,
    `pinned: ${page.pinned ? "true" : "false"}`,
    `status: ${yamlScalar(page.status || "active")}`,
    `hivra_revision: ${Number.isInteger(page.revision) && page.revision >= 1 ? page.revision : 1}`,
    `memory_scope: ${yamlScalar(page.memoryScope || "project")}`,
    `project_slug: ${yamlScalar(page.projectSlug ?? null)}`,
    `expires_at: ${yamlScalar(page.expiresAt ?? null)}`,
    `actor_label: ${yamlScalar(page.actorLabel ?? null)}`,
    `updated_by: ${yamlScalar(page.updatedByPrincipalId ?? page.updatedByUserId ?? null)}`,
    `updated_at: ${yamlScalar(page.updatedAt || new Date().toISOString())}`,
    `tags: ${JSON.stringify(Array.isArray(page.tags) ? page.tags.map(String) : [])}`,
    `metadata_json: ${yamlScalar(JSON.stringify(page.metadata && typeof page.metadata === "object" ? page.metadata : {}))}`,
    "---",
    "",
    String(page.bodyMd ?? ""),
  ];
  return lines.join("\n");
}

function normalizeProjectSlug(raw) {
  if (typeof raw !== "string") return null;
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-");
  while (cleaned.startsWith("-") || cleaned.startsWith(".") || cleaned.startsWith("_")) {
    cleaned = cleaned.slice(1);
  }
  while (cleaned.endsWith("-") || cleaned.endsWith(".") || cleaned.endsWith("_")) {
    cleaned = cleaned.slice(0, -1);
  }
  cleaned = cleaned.slice(0, 64);
  if (!cleaned || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(cleaned)) return null;
  return cleaned;
}

function stripMarkdownFrontmatter(md) {
  const text = String(md ?? "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return text;
  const match = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n(?:\r?\n)?([\s\S]*)$/);
  return match ? match[1] : text;
}

function isExpired(expiresAt) {
  if (!expiresAt || typeof expiresAt !== "string") return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts <= Date.now();
}

function parseHivraPageFromGbrainGet(rawPage, orgId) {
  if (!rawPage || typeof rawPage !== "object") return null;
  if (rawPage.error || rawPage.code === "page_not_found") return null;
  const unwrapped = unwrapGbrainQuoted(rawPage);
  const fm = unwrapped.frontmatter && typeof unwrapped.frontmatter === "object" ? unwrapped.frontmatter : {};
  const source = typeof fm.source === "string" && fm.source ? fm.source : "org";
  const slug =
    typeof fm.hivra_slug === "string" && fm.hivra_slug
      ? fm.hivra_slug
      : typeof fm.slug === "string" && fm.slug
        ? fm.slug
        : String(unwrapped.slug || "untitled");
  const title = typeof fm.title === "string" && fm.title ? fm.title : (typeof unwrapped.title === "string" ? unwrapped.title : slug);
  const pageType = typeof fm.page_type === "string" && fm.page_type ? fm.page_type : "note";
  const status = fm.status === "archived" || fm.status === "superseded" ? fm.status : "active";
  const pinned = fm.pinned === true || fm.pinned === "true";
  const revisionRaw = Number(fm.hivra_revision);
  const revision = Number.isInteger(revisionRaw) && revisionRaw >= 1 ? revisionRaw : 1;
  const memoryScope =
    fm.memory_scope === "global" || fm.memory_scope === "ephemeral" || fm.memory_scope === "project"
      ? fm.memory_scope
      : slug.toLowerCase().startsWith("workflows/move-")
        ? "ephemeral"
        : "project";
  const projectSlug =
    memoryScope === "global"
      ? null
      : typeof fm.project_slug === "string" && fm.project_slug !== "null"
        ? normalizeProjectSlug(fm.project_slug)
        : null;
  const expiresAt =
    typeof fm.expires_at === "string" && fm.expires_at && fm.expires_at !== "null"
      ? fm.expires_at
      : null;
  const tags = Array.isArray(fm.tags)
    ? fm.tags.map(String)
    : Array.isArray(unwrapped.tags)
      ? unwrapped.tags.map(String)
      : [];
  let metadata = {};
  if (typeof fm.metadata_json === "string" && fm.metadata_json) {
    try {
      const parsedMeta = JSON.parse(fm.metadata_json);
      if (parsedMeta && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)) {
        metadata = parsedMeta;
      }
    } catch {
      metadata = {};
    }
  }
  const bodyMd =
    typeof unwrapped.compiled_truth === "string"
      ? unwrapped.compiled_truth
      : typeof unwrapped.content === "string"
        ? stripMarkdownFrontmatter(unwrapped.content)
        : "";
  const updatedAt =
    typeof fm.updated_at === "string" && fm.updated_at
      ? fm.updated_at
      : typeof unwrapped.updated_at === "string"
        ? unwrapped.updated_at
        : new Date().toISOString();
  const createdAt =
    typeof unwrapped.created_at === "string" ? unwrapped.created_at : updatedAt;
  const updatedBy =
    typeof fm.updated_by === "string" && fm.updated_by && fm.updated_by !== "null"
      ? fm.updated_by
      : null;
  const actorLabel =
    typeof fm.actor_label === "string" && fm.actor_label && fm.actor_label !== "null"
      ? fm.actor_label
      : null;

  return {
    page: {
      id: `${orgId}:${source}:${slug}`,
      orgId,
      source,
      slug,
      title,
      pageType,
      tags,
      bodyMd,
      pinned,
      status,
      revision,
      createdByPrincipalId: null,
      createdByUserId: null,
      updatedByPrincipalId: updatedBy,
      updatedByUserId: null,
      metadata,
      actorLabel,
      memoryScope,
      projectSlug,
      expiresAt,
      createdAt,
      updatedAt,
    },
    gbrainRevision: typeof unwrapped.revision === "string" ? unwrapped.revision : null,
    gbrainSlug: typeof unwrapped.slug === "string" ? unwrapped.slug : toGbrainSlug(source, slug),
  };
}

async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const current = nextIdx++;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function handleHivraBridgeRpc({ supervisor, orgId, rpcBody }) {
  const rpcId = rpcBody?.id ?? 1;
  const toolName = rpcBody?.params?.name;
  const args = rpcBody?.params?.arguments && typeof rpcBody.params.arguments === "object"
    ? rpcBody.params.arguments
    : {};

  let callSeq = 1;
  let lastWakeMs = 0;
  let anyColdStart = false;

  async function callNativeTool(name, toolArgs) {
    const res = await supervisor.proxyMcp(orgId, {
      jsonrpc: "2.0",
      id: callSeq++,
      method: "tools/call",
      params: { name, arguments: toolArgs },
    });
    lastWakeMs = Math.max(lastWakeMs, res.wakeMs || 0);
    if (res.coldStart) anyColdStart = true;

    const parsed = parseGbrainRpcBody(res.body);
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`Invalid gbrain response calling ${name}`);
    }
    if (parsed.error) {
      throw new Error(parsed.error.message || `gbrain RPC error calling ${name}`);
    }
    const text = parsed.result?.content?.[0]?.text;
    let data = parsed.result?.structuredContent;
    if (data === undefined && typeof text === "string") {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { isError: Boolean(parsed.result?.isError), data };
  }

  async function fetchHydratedPage(gbrainSlug, { includeDeleted = false } = {}) {
    const res = await callNativeTool("get_page", {
      slug: gbrainSlug,
      include_content: true,
      body: "full",
      ...(includeDeleted ? { include_deleted: true } : {}),
    });
    if (res.isError || !res.data || typeof res.data !== "object" || res.data.error) {
      return null;
    }
    return parseHivraPageFromGbrainGet(res.data, orgId);
  }

  function extractArrayFromEnvelope(data) {
    if (Array.isArray(data)) return data;
    if (data && typeof data === "object") {
      if (Array.isArray(data.pages)) return data.pages;
      if (Array.isArray(data.hits)) return data.hits;
      if (Array.isArray(data.results)) return data.results;
      if (Array.isArray(data.items)) return data.items;
    }
    return [];
  }

  async function listHydratedPages(listArgs = {}) {
    const includeArchived = Boolean(listArgs.includeArchived);
    const maxWanted = Math.min(2000, Math.max(Number(listArgs.limit) || 200, 100));
    const pageBatchSize = 100;
    const seenSlugs = new Set();
    const rows = [];
    let cursorUpdatedAfter = undefined;
    let cursorSlug = undefined;

    for (let pageIdx = 0; pageIdx < 20 && rows.length < maxWanted; pageIdx++) {
      const listRes = await callNativeTool("list_pages", {
        limit: pageBatchSize,
        slug_prefix: "hivra/",
        ...(includeArchived ? { include_deleted: true } : {}),
        ...(cursorUpdatedAfter ? { updated_after: cursorUpdatedAfter } : {}),
        ...(cursorSlug ? { updated_after_slug: cursorSlug } : {}),
      });
      const batch = extractArrayFromEnvelope(listRes.data);
      if (batch.length === 0) break;
      let addedThisPage = 0;
      for (const row of batch) {
        if (!row || typeof row.slug !== "string" || seenSlugs.has(row.slug)) continue;
        seenSlugs.add(row.slug);
        rows.push(row);
        addedThisPage += 1;
      }
      if (batch.length < pageBatchSize || addedThisPage === 0) break;
      const last = batch[batch.length - 1];
      cursorUpdatedAfter = last?.updated_at_iso || last?.updated_at;
      cursorSlug = last?.slug;
      if (!cursorUpdatedAfter || !cursorSlug) break;
    }

    const hydrated = await mapConcurrent(rows, 8, async (row) => {
      if (!row || typeof row.slug !== "string") return null;
      return fetchHydratedPage(row.slug, { includeDeleted: includeArchived });
    });
    const allowedSources = Array.isArray(listArgs.sources) ? new Set(listArgs.sources.map(String)) : null;
    const tagFilter = typeof listArgs.tag === "string" && listArgs.tag.trim() ? listArgs.tag.trim().toLowerCase() : null;
    const pinnedOnly = Boolean(listArgs.pinnedOnly);

    return hydrated
      .filter((entry) => entry && entry.page)
      .map((entry) => entry.page)
      .filter((page) => {
        if (!includeArchived && page.status !== "active") return false;
        if (allowedSources && allowedSources.size > 0 && !allowedSources.has(page.source)) return false;
        if (pinnedOnly && !page.pinned) return false;
        if (tagFilter && !page.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
        return true;
      });
  }

  function wrapSuccess(structuredContent) {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      wakeMs: lastWakeMs,
      coldStart: anyColdStart,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          structuredContent,
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        },
      },
    };
  }

  function wrapToolError(message) {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      wakeMs: lastWakeMs,
      coldStart: anyColdStart,
      body: {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          isError: true,
          content: [{ type: "text", text: String(message || "gbrain tool error") }],
        },
      },
    };
  }

  try {
    if (toolName === "memory_read") {
      const gSlug = toGbrainSlug(args.source || "org", args.slug);
      const found = await fetchHydratedPage(gSlug);
      if (!found) return wrapSuccess({ found: false, page: null });
      return wrapSuccess({ found: true, page: found.page });
    }

    if (toolName === "memory_remember") {
      const source = String(args.source || "org");
      const slug = String(args.slug || "");
      const gSlug = toGbrainSlug(source, slug);
      const existing = await fetchHydratedPage(gSlug);

      if (args.expectedRevision !== undefined && args.expectedRevision !== null) {
        const expected = Number(args.expectedRevision);
        const actual = existing ? existing.page.revision : 0;
        if (actual !== expected) {
          return wrapToolError(`Revision conflict: expected ${expected}, found ${actual}`);
        }
      }

      const now = new Date().toISOString();
      const bodyMd =
        args.mode === "append" && existing?.page?.bodyMd
          ? `${existing.page.bodyMd}\n\n${String(args.content ?? "")}`
          : String(args.content ?? "");
      const memoryScope =
        args.memoryScope === "global" || args.memoryScope === "ephemeral" || args.memoryScope === "project"
          ? args.memoryScope
          : existing?.page?.memoryScope || "project";
      const projectSlug =
        memoryScope === "global"
          ? null
          : args.projectSlug !== undefined
            ? normalizeProjectSlug(args.projectSlug)
            : (existing?.page?.projectSlug ?? null);
      const expiresAt =
        args.expiresAt !== undefined ? args.expiresAt : (existing?.page?.expiresAt ?? null);

      const page = {
        id: `${orgId}:${source}:${slug}`,
        orgId,
        source,
        slug,
        title: String(args.title || existing?.page?.title || slug),
        pageType: String(args.pageType || existing?.page?.pageType || "note"),
        tags: Array.isArray(args.tags) ? args.tags.map(String) : (existing?.page?.tags ?? []),
        bodyMd,
        pinned: args.pinned !== undefined ? Boolean(args.pinned) : Boolean(existing?.page?.pinned),
        status: "active",
        revision: (existing?.page?.revision ?? 0) + 1,
        createdByPrincipalId: existing?.page?.createdByPrincipalId ?? (args.actorPrincipalId ?? null),
        createdByUserId: existing?.page?.createdByUserId ?? (args.actorUserId ?? null),
        updatedByPrincipalId: args.actorPrincipalId ?? null,
        updatedByUserId: args.actorUserId ?? null,
        metadata:
          args.metadata && typeof args.metadata === "object"
            ? args.metadata
            : (existing?.page?.metadata ?? {}),
        actorLabel: args.actorLabel !== undefined ? args.actorLabel : (existing?.page?.actorLabel ?? null),
        memoryScope,
        projectSlug,
        expiresAt,
        createdAt: existing?.page?.createdAt ?? now,
        updatedAt: now,
      };

      const markdown = serializeHivraPageMarkdown(page);
      const putArgs = {
        slug: gSlug,
        content: markdown,
        content_origin: "user_said",
        allow_empty: true,
        allow_shrink: true,
        ...(existing?.gbrainRevision ? { expected_revision: existing.gbrainRevision } : {}),
        ...(args.reason ? { reason: String(args.reason) } : {}),
      };
      const putRes = await callNativeTool("put_page", putArgs);
      if (putRes.isError || (putRes.data && typeof putRes.data === "object" && putRes.data.error)) {
        const msg =
          (putRes.data && typeof putRes.data === "object" && putRes.data.message) ||
          "gbrain put_page failed";
        return wrapToolError(msg);
      }
      return wrapSuccess({ page });
    }

    if (toolName === "memory_list") {
      const pages = await listHydratedPages(args);
      const limit = Number(args.limit);
      return wrapSuccess({
        pages: Number.isFinite(limit) && limit > 0 ? pages.slice(0, limit) : pages,
      });
    }

    if (toolName === "memory_forget") {
      const gSlug = toGbrainSlug(args.source || "org", args.slug);
      const existing = await fetchHydratedPage(gSlug);
      if (!existing) return wrapSuccess({ page: null });
      const delRes = await callNativeTool("delete_page", {
        slug: gSlug,
        ...(existing.gbrainRevision ? { expected_revision: existing.gbrainRevision } : {}),
      });
      if (delRes.isError || (delRes.data && typeof delRes.data === "object" && delRes.data.error)) {
        const msg =
          (delRes.data && typeof delRes.data === "object" && delRes.data.message) ||
          "gbrain delete_page failed";
        return wrapToolError(msg);
      }
      return wrapSuccess({
        page: {
          ...existing.page,
          status: "archived",
          revision: existing.page.revision + 1,
          updatedAt: new Date().toISOString(),
        },
      });
    }

    if (toolName === "memory_recall") {
      const query = String(args.query || "").trim();
      if (!query) return wrapSuccess({ hits: [] });
      const limit = Math.min(50, Math.max(Number(args.limit) || 12, 12));
      const searchRes = await callNativeTool("search", { query, limit });
      const rawHits = extractArrayFromEnvelope(searchRes.data);
      const allowedSources = Array.isArray(args.sources) ? new Set(args.sources.map(String)) : null;

      const hydratedHits = await mapConcurrent(rawHits, 8, async (rawHit) => {
        if (!rawHit || typeof rawHit !== "object" || typeof rawHit.slug !== "string") return null;
        const unwrapped = unwrapGbrainQuoted(rawHit);
        const hydrated = await fetchHydratedPage(rawHit.slug);
        if (!hydrated || !hydrated.page) return null;
        const page = hydrated.page;
        if (page.status !== "active" || page.memoryScope === "ephemeral" || isExpired(page.expiresAt)) {
          return null;
        }
        if (allowedSources && allowedSources.size > 0 && !allowedSources.has(page.source)) {
          return null;
        }
        return {
          id: page.id,
          source: page.source,
          slug: page.slug,
          title: page.title,
          pageType: page.pageType,
          tags: page.tags,
          bodyMd:
            typeof unwrapped.chunk_text === "string" && unwrapped.chunk_text.trim()
              ? unwrapped.chunk_text
              : page.bodyMd,
          pinned: page.pinned,
          revision: page.revision,
          updatedByPrincipalId: page.updatedByPrincipalId,
          updatedByUserId: page.updatedByUserId,
          updatedAt: page.updatedAt,
          memoryScope: page.memoryScope,
          projectSlug: page.projectSlug,
          expiresAt: page.expiresAt,
          rank: typeof unwrapped.score === "number" && Number.isFinite(unwrapped.score) ? unwrapped.score : 0.5,
        };
      });

      return wrapSuccess({ hits: hydratedHits.filter(Boolean) });
    }

    if (toolName === "memory_brief") {
      const allPages = await listHydratedPages({
        sources: args.sources,
        includeArchived: false,
        limit: 500,
      });
      const activeProject = normalizeProjectSlug(args.project);
      const otherMap = new Map();
      const kept = [];

      for (const page of allPages) {
        if (page.memoryScope === "ephemeral" || isExpired(page.expiresAt)) continue;
        if (activeProject && page.memoryScope !== "global" && page.projectSlug && page.projectSlug !== activeProject) {
          const entry = otherMap.get(page.projectSlug) || { pageCount: 0, lastUpdatedAt: page.updatedAt };
          entry.pageCount += 1;
          if (page.updatedAt > entry.lastUpdatedAt) entry.lastUpdatedAt = page.updatedAt;
          otherMap.set(page.projectSlug, entry);
          continue;
        }
        kept.push(page);
      }

      kept.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 12));
      const pinned = kept.filter((p) => p.pinned).slice(0, limit);
      const handoffs = kept.filter((p) => p.pageType === "handoff" && !p.pinned).slice(0, limit);
      const apps = kept.filter((p) => p.pageType === "app" && !p.pinned).slice(0, limit);
      const recent = kept
        .filter((p) => !p.pinned && p.pageType !== "handoff" && p.pageType !== "app")
        .slice(0, limit);
      const otherProjects = [...otherMap.entries()]
        .map(([projectSlug, info]) => ({
          projectSlug,
          pageCount: info.pageCount,
          lastUpdatedAt: info.lastUpdatedAt,
        }))
        .sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt));

      return wrapSuccess({ pinned, handoffs, apps, recent, otherProjects });
    }

    if (toolName === "memory_claim" || toolName === "memory_handoff") {
      const source = String(args.source || "org");
      const slug = String(args.slug || "");
      const gSlug = toGbrainSlug(source, slug);
      const existing = await fetchHydratedPage(gSlug);
      if (!existing) return wrapToolError("Handoff page not found");
      if (
        args.expectedRevision !== undefined &&
        existing.page.revision !== Number(args.expectedRevision)
      ) {
        return wrapToolError(
          `Revision conflict: expected ${args.expectedRevision}, found ${existing.page.revision}`,
        );
      }
      const now = new Date().toISOString();
      const nextMeta = {
        ...(existing.page.metadata || {}),
        workflowStatus: args.status || "in_progress",
        ...(args.note ? { lastClaimNote: String(args.note) } : {}),
        claimedAt: now,
      };
      const updated = {
        ...existing.page,
        revision: existing.page.revision + 1,
        metadata: nextMeta,
        updatedByPrincipalId: args.actorPrincipalId ?? existing.page.updatedByPrincipalId,
        updatedByUserId: args.actorUserId ?? existing.page.updatedByUserId,
        actorLabel: args.actorLabel ?? existing.page.actorLabel,
        updatedAt: now,
      };
      const putRes = await callNativeTool("put_page", {
        slug: gSlug,
        content: serializeHivraPageMarkdown(updated),
        content_origin: "user_said",
        allow_empty: true,
        allow_shrink: true,
        ...(existing.gbrainRevision ? { expected_revision: existing.gbrainRevision } : {}),
      });
      if (putRes.isError || (putRes.data && typeof putRes.data === "object" && putRes.data.error)) {
        return wrapToolError("Failed to update handoff page");
      }
      return wrapSuccess({ page: updated });
    }

    return wrapToolError(`Unsupported Hivra bridge tool: ${toolName}`);
  } catch (err) {
    if (err instanceof RunnerHttpError) throw err;
    return wrapToolError(err instanceof Error ? err.message : String(err));
  }
}
