import crypto from "node:crypto";
import path from "node:path";

let cachedLocalMemoryModulePromise = null;

export async function loadLocalMemoryModule() {
  if (!cachedLocalMemoryModulePromise) {
    cachedLocalMemoryModulePromise = import("../../hivra-cli/src/local-memory.mjs").catch(() => null);
  }
  return cachedLocalMemoryModulePromise;
}

export function resolveFallbackLocalMemoryDir({
  stateDir,
  explicitStateDir = false,
  env = process.env,
  localMem,
}) {
  if (typeof env?.HIVRA_LOCAL_MEMORY_DIR === "string" && env.HIVRA_LOCAL_MEMORY_DIR.trim()) {
    return localMem.resolveLocalMemoryDir(undefined, { env });
  }
  if (explicitStateDir && stateDir) {
    return path.join(path.resolve(stateDir), "local-memory");
  }
  return localMem.resolveLocalMemoryDir(undefined, { env });
}

export const LOCAL_MEMORY_MCP_TOOLS = Object.freeze([
  {
    name: "memory_brief",
    description: "Return a compact wake-up brief from local markdown memory.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "memory_recall",
    description: "Search local markdown memory pages by query.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: true,
    },
  },
  {
    name: "memory_remember",
    description: "Create, replace, or append a local markdown memory page.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        slug: { type: "string" },
        mode: { type: "string", enum: ["replace", "append"] },
        tags: { type: "array", items: { type: "string" } },
        pinned: { type: "boolean" },
        expected_revision: { type: "integer", minimum: 0 },
        source: { type: "string" },
      },
      required: ["title", "content"],
      additionalProperties: true,
    },
  },
  {
    name: "memory_read",
    description: "Read a full local markdown memory page by slug.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
      additionalProperties: true,
    },
  },
  {
    name: "memory_forget",
    description: "Archive (delete) a local markdown memory page by slug.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        reason: { type: "string" },
      },
      required: ["slug"],
      additionalProperties: true,
    },
  },
  {
    name: "memory_list",
    description: "List local markdown memory pages.",
    inputSchema: {
      type: "object",
      properties: {
        tag: { type: "string" },
        pinned: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        source: { type: "string" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "memory_handoff",
    description: "Create or update a local multi-agent workflow handoff page.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        slug: { type: "string" },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "done"] },
        assigned_to: { type: "string" },
        from_agent: { type: "string" },
        artifacts: { type: "array", items: { type: "string" } },
        tags: { type: "array", items: { type: "string" } },
        expected_revision: { type: "integer", minimum: 0 },
      },
      required: ["title", "content"],
      additionalProperties: true,
    },
  },
  {
    name: "memory_claim",
    description: "Atomically claim or update a local workflow handoff using optimistic revision concurrency.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        expected_revision: { type: "integer", minimum: 1 },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "done"] },
        note: { type: "string" },
        actor_label: { type: "string" },
      },
      required: ["slug", "expected_revision", "status"],
      additionalProperties: true,
    },
  },
  {
    name: "memory_log_episode",
    description: "Log an episodic memory event locally.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" },
        summary: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["content"],
      additionalProperties: true,
    },
  },
  {
    name: "memory_zoom",
    description: "Inspect the local episodic timeline or drill into a specific episode slug.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: true,
    },
  },
  {
    name: "memory_propose_lesson",
    description: "Save a lesson proposal locally for review.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        lesson: { type: "string" },
        rationale: { type: "string" },
        slug: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        evidence_episode_ids: { type: "array", items: { type: "string" } },
      },
      required: ["title", "lesson"],
      additionalProperties: true,
    },
  },
]);

function textResult(text, isError = false) {
  return {
    content: [{ type: "text", text: String(text) }],
    isError,
  };
}

export async function executeLocalMemoryTool({
  name,
  arguments: args = {},
  stateDir,
  explicitStateDir = false,
  cwd = process.cwd(),
  env = process.env,
}) {
  const localMem = await loadLocalMemoryModule();
  if (!localMem) return null;

  const localMemoryDir = resolveFallbackLocalMemoryDir({
    stateDir,
    explicitStateDir,
    env,
    localMem,
  });

  try {
    if (name === "memory_brief") {
      const brief = localMem.buildLocalMemoryBrief({ cwd, localMemoryDir, env });
      if (!brief) {
        return textResult(
          `[HIVRA LOCAL MEMORY] No memory pages saved yet (${localMemoryDir}).\nSave your first note with: hivra-mem remember "Title" "Content"`,
        );
      }
      return textResult(brief);
    }

    if (name === "memory_remember") {
      const title = String(args.title || "").trim();
      const content = String(args.content || "").trim();
      if (!title || !content) {
        return textResult("Both title and content are required.", true);
      }
      const slug =
        typeof args.slug === "string" && args.slug.trim()
          ? localMem.sanitizeMemorySlug(args.slug)
          : localMem.sanitizeMemorySlug(title);
      const saved = localMem.rememberLocalMemory({
        title,
        slug,
        content,
        mode: args.mode === "append" ? "append" : "replace",
        pinned: Boolean(args.pinned),
        tags: Array.isArray(args.tags) ? args.tags : [],
        source: typeof args.source === "string" && args.source.trim() ? args.source : "local",
        expectedRevision: args.expected_revision,
        localMemoryDir,
        env,
      });
      return textResult(`Saved local memory page "${saved.slug}" (revision ${saved.revision}).`);
    }

    if (name === "memory_recall") {
      const query = String(args.query || "").trim();
      if (!query) return textResult("Query is required.", true);
      const matches = localMem.recallLocalMemory({
        query,
        limit: Number(args.limit) || 8,
        localMemoryDir,
        env,
      });
      if (matches.length === 0) {
        return textResult(`No local memory matches found for "${query}".`);
      }
      const lines = matches.map((m) => `- ${m.title} (${m.slug}): ${m.snippet}`);
      return textResult(lines.join("\n"));
    }

    if (name === "memory_read") {
      const slug = String(args.slug || "").trim();
      if (!slug) return textResult("Slug is required.", true);
      const page = localMem.readLocalMemoryPage({ slug, localMemoryDir, env });
      if (!page) {
        return textResult(`Local memory page "${slug}" not found.`, true);
      }
      return textResult(`# ${page.title} (${page.slug})\n\n${page.content}`);
    }

    if (name === "memory_forget") {
      const slug = String(args.slug || "").trim();
      if (!slug) return textResult("Slug is required.", true);
      const res = localMem.forgetLocalMemory({ slug, localMemoryDir, env });
      if (!res.deleted) {
        return textResult(`Local memory page "${slug}" not found.`, true);
      }
      return textResult(`Archived local memory page "${res.slug}".`);
    }

    if (name === "memory_list") {
      const pages = localMem.listLocalMemoryPages({
        tag: typeof args.tag === "string" ? args.tag : undefined,
        pinned: Boolean(args.pinned),
        limit: Number(args.limit) || 50,
        source: typeof args.source === "string" ? args.source : undefined,
        localMemoryDir,
        env,
      });
      if (pages.length === 0) {
        return textResult(
          'No local memory pages saved yet. Save one with: hivra-mem remember "Title" "Content"',
        );
      }
      const lines = pages.map(
        (p) => `- ${p.slug} - ${p.title}${p.pinned ? " [pinned]" : ""} (rev ${p.revision})`,
      );
      return textResult(lines.join("\n"));
    }

    if (name === "memory_handoff") {
      const title = String(args.title || "").trim();
      const content = String(args.content || "").trim();
      if (!title || !content) return textResult("Both title and content are required.", true);
      const status = typeof args.status === "string" ? args.status : "open";
      const slug =
        typeof args.slug === "string" && args.slug.trim()
          ? localMem.sanitizeMemorySlug(args.slug)
          : localMem.sanitizeMemorySlug(`handoff/${title}`);
      const metaLines = [`Status: ${status}`];
      if (typeof args.assigned_to === "string" && args.assigned_to.trim()) {
        metaLines.push(`Assigned to: ${args.assigned_to.trim()}`);
      }
      if (typeof args.from_agent === "string" && args.from_agent.trim()) {
        metaLines.push(`From: ${args.from_agent.trim()}`);
      }
      if (Array.isArray(args.artifacts) && args.artifacts.length > 0) {
        metaLines.push(`Artifacts: ${args.artifacts.join(", ")}`);
      }
      const body = `${metaLines.join("\n")}\n\n${content}`;
      const tags = [
        "handoff",
        `status-${status}`,
        ...(Array.isArray(args.tags) ? args.tags : []),
      ];
      const saved = localMem.rememberLocalMemory({
        title,
        slug,
        content: body,
        tags,
        source: "handoff",
        expectedRevision: args.expected_revision,
        localMemoryDir,
        env,
      });
      return textResult(`Published local handoff "${saved.slug}" [${status}] (revision ${saved.revision}).`);
    }

    if (name === "memory_claim") {
      const rawSlug = String(args.slug || "").trim();
      const status = String(args.status || "").trim();
      if (!rawSlug || !status || args.expected_revision === undefined) {
        return textResult("slug, expected_revision, and status are required.", true);
      }
      let page = localMem.readLocalMemoryPage({ slug: rawSlug, localMemoryDir, env });
      if (!page && !rawSlug.startsWith("handoff/")) {
        page = localMem.readLocalMemoryPage({ slug: `handoff/${rawSlug}`, localMemoryDir, env });
      }
      if (!page) {
        return textResult(`Local handoff "${rawSlug}" not found.`, true);
      }
      const actor = typeof args.actor_label === "string" && args.actor_label.trim() ? args.actor_label.trim() : "local-agent";
      const note = typeof args.note === "string" && args.note.trim() ? ` - ${args.note.trim()}` : "";
      const filteredTags = (page.tags || []).filter((t) => !String(t).startsWith("status-"));
      filteredTags.push("handoff", `status-${status}`);
      if (status === "in_progress" || status === "done") filteredTags.push("claimed");
      const updated = localMem.rememberLocalMemory({
        title: page.title,
        slug: page.slug,
        content: `${page.content}\n\n[${new Date().toISOString()}] ${actor} -> ${status}${note}`,
        mode: "replace",
        pinned: page.pinned,
        tags: filteredTags,
        source: "handoff",
        expectedRevision: args.expected_revision,
        localMemoryDir,
        env,
      });
      return textResult(`Claimed local handoff "${updated.slug}" -> ${status} (revision ${updated.revision}).`);
    }

    if (name === "memory_log_episode") {
      const content = String(args.content || "").trim();
      if (!content) return textResult("Episode content is required.", true);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").toLowerCase();
      const slug = localMem.sanitizeMemorySlug(`episodes/${stamp}-${crypto.randomBytes(3).toString("hex")}`);
      const title =
        typeof args.summary === "string" && args.summary.trim()
          ? args.summary.trim()
          : content.slice(0, 80);
      const saved = localMem.rememberLocalMemory({
        title,
        slug,
        content,
        tags: ["episode", ...(Array.isArray(args.tags) ? args.tags : [])],
        source: "episode",
        localMemoryDir,
        env,
      });
      return textResult(`Logged local episode "${saved.slug}".`);
    }

    if (name === "memory_zoom") {
      if (typeof args.node_id === "string" && args.node_id.trim()) {
        const page = localMem.readLocalMemoryPage({ slug: args.node_id.trim(), localMemoryDir, env });
        if (!page) return textResult(`Local episode "${args.node_id}" not found.`, true);
        return textResult(`# ${page.title} (${page.slug})\n\n${page.content}`);
      }
      const episodes = localMem.listLocalMemoryPages({
        source: "episode",
        limit: Number(args.limit) || 20,
        localMemoryDir,
        env,
      });
      if (episodes.length === 0) {
        return textResult('No local episodes logged yet. Log one with: hivra-mem episode "Deployed v1.0"');
      }
      const lines = episodes.map((ep) => `- ${ep.slug} - ${ep.title} (${ep.updatedAt})`);
      return textResult(lines.join("\n"));
    }

    if (name === "memory_propose_lesson") {
      const title = String(args.title || "").trim();
      const lesson = String(args.lesson || "").trim();
      if (!title || !lesson) return textResult("Both title and lesson are required.", true);
      const slug =
        typeof args.slug === "string" && args.slug.trim()
          ? localMem.sanitizeMemorySlug(args.slug)
          : localMem.sanitizeMemorySlug(`lessons/${title}`);
      const parts = [lesson];
      if (typeof args.rationale === "string" && args.rationale.trim()) {
        parts.push(`Rationale: ${args.rationale.trim()}`);
      }
      if (Array.isArray(args.evidence_episode_ids) && args.evidence_episode_ids.length > 0) {
        parts.push(`Evidence: ${args.evidence_episode_ids.join(", ")}`);
      }
      const saved = localMem.rememberLocalMemory({
        title,
        slug,
        content: parts.join("\n\n"),
        tags: ["lesson", ...(Array.isArray(args.tags) ? args.tags : [])],
        source: "lesson",
        localMemoryDir,
        env,
      });
      return textResult(`Saved local lesson proposal "${saved.slug}" (revision ${saved.revision}).`);
    }

    return textResult(`Unknown local memory tool: ${name}`, true);
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }
}
