import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";

const INDEX_FILENAME = "index.json";
const SESSION_HEALTH_FILENAME = "session-health.json";
const PAGES_DIRNAME = "pages";
const MAX_PAGE_BYTES = 128 * 1024;
const MAX_TRACKED_SESSIONS = 100;
const TRIVIAL_NOISE_RE =
  /^(ok|okay|k|thanks|thank you|thx|done|yes|no|sure|got it|sounds good|cool|nice|great|yep|nope|ack)[.!\s]*$/i;
const MISTAKE_SIGNAL_RE =
  /\b(mistake|regression|rollback|reverted|fixed bug|postmortem|failed test|tests? failed|wrong approach|actually,? don't|stop doing|never do|root cause)\b/i;
const DECISION_SIGNAL_RE =
  /\b(decided|decision|architecture|canonical|invariant|always use|prefer|switching to|migrated to|trade-?off|constraint)\b/i;
const UNVERIFIED_CLAIM_RE =
  /\b(all tests pass|tests? passed|verified live|fixed and verified|confirmed working|everything works|fully verified|shipped and verified)\b/i;

function trimEdgeChar(str, ch) {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === ch) start += 1;
  while (end > start && str[end - 1] === ch) end -= 1;
  return str.slice(start, end);
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function ensureDirSecure(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDirSecure(dir);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Ignore on filesystems without POSIX chmod.
  }
  fs.renameSync(tmp, filePath);
}

export function resolveLocalMemoryDir(localMemoryDir, { homeDir = os.homedir(), env = process.env } = {}) {
  const raw =
    (typeof localMemoryDir === "string" && localMemoryDir.trim()) ||
    (typeof env?.HIVRA_LOCAL_MEMORY_DIR === "string" && env.HIVRA_LOCAL_MEMORY_DIR.trim()) ||
    path.join(homeDir, ".config", "hivra", "local-memory");
  return path.resolve(raw);
}

export function sanitizeMemorySlug(rawSlug) {
  const raw = String(rawSlug || "").trim().toLowerCase();
  if (!raw || raw.includes("..") || raw.includes("\\")) {
    throw new Error(`Invalid memory slug "${rawSlug}".`);
  }
  const parts = raw
    .split("/")
    .map((seg) =>
      trimEdgeChar(
        seg
          .normalize("NFKD")
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/-{2,}/g, "-"),
        "-",
      ),
    )
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Invalid memory slug "${rawSlug}".`);
  }
  return parts.join("/").slice(0, 120);
}

function slugToFilename(slug) {
  return `${slug.replace(/\//g, "--")}.md`;
}

function pagesDirPath(baseDir) {
  return path.join(baseDir, PAGES_DIRNAME);
}

function indexFilePath(baseDir) {
  return path.join(baseDir, INDEX_FILENAME);
}

function sessionHealthFilePath(baseDir) {
  return path.join(baseDir, SESSION_HEALTH_FILENAME);
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tags) {
    const cleaned = trimEdgeChar(
      String(raw || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._/-]+/g, "-"),
      "-",
    ).slice(0, 48);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export function serializeGbrainMarkdownPage(meta, body) {
  const fm = [
    "---",
    `slug: ${JSON.stringify(meta.slug)}`,
    `title: ${JSON.stringify(meta.title)}`,
    `source: ${JSON.stringify(meta.source || "org")}`,
    `trust: ${JSON.stringify(meta.trust === "verified" ? "verified" : "note")}`,
    `pinned: ${meta.pinned ? "true" : "false"}`,
    `tags: ${JSON.stringify(meta.tags || [])}`,
    `revision: ${Number(meta.revision) || 1}`,
    `created_at: ${JSON.stringify(meta.createdAt)}`,
    `updated_at: ${JSON.stringify(meta.updatedAt)}`,
    `content_sha256: ${JSON.stringify(meta.contentSha256)}`,
  ];
  if (meta.repo) fm.push(`repo: ${JSON.stringify(meta.repo)}`);
  if (meta.branch) fm.push(`branch: ${JSON.stringify(meta.branch)}`);
  if (meta.headSha) fm.push(`head_sha: ${JSON.stringify(meta.headSha)}`);
  if (meta.dirtyHash) fm.push(`dirty_hash: ${JSON.stringify(meta.dirtyHash)}`);
  if (meta.receiptDigest) fm.push(`receipt_digest: ${JSON.stringify(meta.receiptDigest)}`);
  fm.push("---", "");
  return `${fm.join("\n")}${String(body || "").trim()}\n`;
}

export function parseGbrainMarkdownPage(rawMarkdown) {
  const text = String(rawMarkdown || "");
  if (!text.startsWith("---\n")) {
    return { meta: {}, body: text.trim() };
  }
  const endIdx = text.indexOf("\n---\n", 4);
  if (endIdx < 0) {
    return { meta: {}, body: text.trim() };
  }
  const header = text.slice(4, endIdx);
  const body = text.slice(endIdx + 5).trim();
  const meta = {};
  for (const line of header.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const rawVal = line.slice(colon + 1).trim();
    if (!key) continue;
    try {
      meta[key] = JSON.parse(rawVal);
    } catch {
      meta[key] = rawVal;
    }
  }
  return {
    meta: {
      slug: typeof meta.slug === "string" ? meta.slug : "",
      title: typeof meta.title === "string" ? meta.title : "",
      source: typeof meta.source === "string" ? meta.source : "org",
      trust: meta.trust === "verified" ? "verified" : "note",
      pinned: Boolean(meta.pinned),
      tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
      revision: Number(meta.revision) || 1,
      createdAt: typeof meta.created_at === "string" ? meta.created_at : new Date().toISOString(),
      updatedAt: typeof meta.updated_at === "string" ? meta.updated_at : new Date().toISOString(),
      contentSha256: typeof meta.content_sha256 === "string" ? meta.content_sha256 : sha256Hex(body),
      repo: typeof meta.repo === "string" ? meta.repo : null,
      branch: typeof meta.branch === "string" ? meta.branch : null,
      headSha: typeof meta.head_sha === "string" ? meta.head_sha : null,
      dirtyHash: typeof meta.dirty_hash === "string" ? meta.dirty_hash : null,
      receiptDigest: typeof meta.receipt_digest === "string" ? meta.receipt_digest : null,
    },
    body,
  };
}

function rebuildIndexFromDisk(baseDir) {
  const pDir = pagesDirPath(baseDir);
  const pages = {};
  if (fs.existsSync(pDir)) {
    for (const entry of fs.readdirSync(pDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      try {
        const full = path.join(pDir, entry.name);
        const raw = fs.readFileSync(full, "utf8");
        const parsed = parseGbrainMarkdownPage(raw);
        if (!parsed.meta.slug) continue;
        pages[parsed.meta.slug] = {
          ...parsed.meta,
          file: entry.name,
          excerpt: parsed.body.slice(0, 260),
        };
      } catch {
        // Skip unreadable page file.
      }
    }
  }
  const index = { version: 1, updatedAt: new Date().toISOString(), pages };
  if (Object.keys(pages).length > 0 || fs.existsSync(baseDir)) {
    try {
      writeFileAtomic(indexFilePath(baseDir), `${JSON.stringify(index, null, 2)}\n`);
    } catch {
      // Best-effort index write.
    }
  }
  return index;
}

function loadIndex(baseDir) {
  const idxPath = indexFilePath(baseDir);
  if (fs.existsSync(idxPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.pages && typeof parsed.pages === "object") {
        return parsed;
      }
    } catch {
      // Rebuild below.
    }
  }
  return rebuildIndexFromDisk(baseDir);
}

function saveIndex(baseDir, index) {
  index.updatedAt = new Date().toISOString();
  writeFileAtomic(indexFilePath(baseDir), `${JSON.stringify(index, null, 2)}\n`);
}

export function inspectGitWorkspace(cwd) {
  if (!cwd || typeof cwd !== "string") return null;
  try {
    const resolved = path.resolve(cwd);
    if (!fs.existsSync(resolved)) return null;
    const opts = { cwd: resolved, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] };
    const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], opts).trim();
    const headSha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], opts).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain=v1"], opts);
    const dirtyLines = porcelain
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    const dirtyFiles = dirtyLines.map((l) => l.slice(3).trim()).filter(Boolean);
    const dirtyHash = sha256Hex(dirtyLines.join("\n")).slice(0, 16);
    const repoName = path.basename(topLevel);
    const repoSlug = sanitizeMemorySlug(repoName);
    return {
      topLevel,
      repoName,
      repoSlug,
      branch,
      headSha,
      dirty: dirtyFiles.length > 0,
      dirtyCount: dirtyFiles.length,
      dirtyFiles: dirtyFiles.slice(0, 25),
      dirtyHash,
    };
  } catch {
    return null;
  }
}

export function getLocalMemoryStats({ localMemoryDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const index = loadIndex(dir);
  const all = Object.values(index.pages || {});
  const verifiedCount = all.filter((p) => p.trust === "verified").length;
  const checkpointCount = all.filter((p) => p.source === "checkpoint" || p.slug.startsWith("checkpoint/")).length;
  const pinnedCount = all.filter((p) => p.pinned).length;
  const handoffCount = all.filter((p) => p.source === "handoff" || (Array.isArray(p.tags) && p.tags.includes("handoff"))).length;
  return {
    localDir: dir,
    pagesDir: pagesDirPath(dir),
    pageCount: all.length,
    verifiedCount,
    checkpointCount,
    pinnedCount,
    handoffCount,
    updatedAt: index.updatedAt || null,
  };
}

export function readLocalMemoryPage({ slug, localMemoryDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const safeSlug = sanitizeMemorySlug(slug);
  const filePath = path.join(pagesDirPath(dir), slugToFilename(safeSlug));
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = parseGbrainMarkdownPage(raw);
  return {
    ...parsed.meta,
    slug: parsed.meta.slug || safeSlug,
    content: parsed.body,
    filePath,
  };
}

export function rememberLocalMemory({
  title,
  slug,
  content,
  mode = "replace",
  pinned = false,
  tags = [],
  source = "org",
  trust = "note",
  evidence = null,
  expectedRevision,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const safeSlug = sanitizeMemorySlug(slug);
  const cleanTitle = scrubSecretsFromText(String(title || "").trim()).slice(0, 200);
  const cleanBody = scrubSecretsFromText(String(content || "").trim()).slice(0, MAX_PAGE_BYTES);
  if (!cleanTitle || !cleanBody) {
    throw new Error("Both title and body are required to save a local memory page.");
  }

  const existing = readLocalMemoryPage({ slug: safeSlug, localMemoryDir: dir, homeDir, env });
  if (expectedRevision !== undefined && existing && existing.revision !== Number(expectedRevision)) {
    throw new Error(`Revision conflict on "${safeSlug}": expected ${expectedRevision}, found ${existing.revision}.`);
  }

  const now = new Date().toISOString();
  const nextBody =
    mode === "append" && existing?.content
      ? `${existing.content}\n\n${cleanBody}`.slice(0, MAX_PAGE_BYTES)
      : cleanBody;
  const nextTags = sanitizeTags([...(existing?.tags || []), ...(tags || [])]);
  const nextMeta = {
    slug: safeSlug,
    title: cleanTitle,
    source: String(source || existing?.source || "org").trim() || "org",
    trust: trust === "verified" ? "verified" : existing?.trust === "verified" && mode === "append" ? "verified" : "note",
    pinned: Boolean(pinned || existing?.pinned),
    tags: nextTags,
    revision: existing ? existing.revision + 1 : 1,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    contentSha256: sha256Hex(nextBody),
    repo: evidence?.repo || existing?.repo || null,
    branch: evidence?.branch || existing?.branch || null,
    headSha: evidence?.headSha || existing?.headSha || null,
    dirtyHash: evidence?.dirtyHash || existing?.dirtyHash || null,
    receiptDigest: evidence?.receiptDigest || existing?.receiptDigest || null,
  };

  const markdown = serializeGbrainMarkdownPage(nextMeta, nextBody);
  const fileName = slugToFilename(safeSlug);
  const filePath = path.join(pagesDirPath(dir), fileName);
  writeFileAtomic(filePath, markdown);

  const index = loadIndex(dir);
  index.pages[safeSlug] = {
    ...nextMeta,
    file: fileName,
    excerpt: nextBody.slice(0, 260),
  };
  saveIndex(dir, index);

  return {
    ...nextMeta,
    content: nextBody,
    filePath,
  };
}

export function forgetLocalMemory({ slug, localMemoryDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const safeSlug = sanitizeMemorySlug(slug);
  const filePath = path.join(pagesDirPath(dir), slugToFilename(safeSlug));
  const existed = fs.existsSync(filePath);
  if (existed) {
    fs.unlinkSync(filePath);
  }
  const index = loadIndex(dir);
  if (index.pages[safeSlug]) {
    delete index.pages[safeSlug];
    saveIndex(dir, index);
  }
  return { deleted: existed, slug: safeSlug };
}

export function listLocalMemoryPages({
  tag,
  source,
  pinned,
  trust,
  limit = 50,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const index = loadIndex(dir);
  const wantTag = typeof tag === "string" && tag.trim() ? tag.trim().toLowerCase() : null;
  const wantSource = typeof source === "string" && source.trim() ? source.trim().toLowerCase() : null;
  const wantTrust = trust === "verified" || trust === "note" ? trust : null;

  let items = Object.values(index.pages || {});
  if (wantTag) items = items.filter((p) => Array.isArray(p.tags) && p.tags.includes(wantTag));
  if (wantSource) items = items.filter((p) => String(p.source || "").toLowerCase() === wantSource);
  if (pinned) items = items.filter((p) => Boolean(p.pinned));
  if (wantTrust) items = items.filter((p) => p.trust === wantTrust);

  items.sort((a, b) => {
    if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
    if ((b.trust === "verified") !== (a.trust === "verified")) return b.trust === "verified" ? 1 : -1;
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });

  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  return items.slice(0, cap);
}

function tokenizeQuery(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9._/-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

export function recallLocalMemory({
  query,
  limit = 8,
  trust,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const q = String(query || "").trim();
  if (!q) return [];
  const terms = tokenizeQuery(q);
  const qLower = q.toLowerCase();
  const candidates = listLocalMemoryPages({ trust, limit: 200, localMemoryDir: dir, homeDir, env });
  const scored = [];

  for (const meta of candidates) {
    const page = readLocalMemoryPage({ slug: meta.slug, localMemoryDir: dir, homeDir, env });
    if (!page) continue;
    const titleLower = page.title.toLowerCase();
    const slugLower = page.slug.toLowerCase();
    const tagsLower = (page.tags || []).join(" ").toLowerCase();
    const bodyLower = page.content.toLowerCase();

    let score = 0;
    if (titleLower.includes(qLower)) score += 14;
    if (slugLower.includes(qLower)) score += 12;
    if (bodyLower.includes(qLower)) score += 8;

    for (const term of terms) {
      if (titleLower.includes(term)) score += 5;
      if (slugLower.includes(term)) score += 4;
      if (tagsLower.includes(term)) score += 4;
      if (bodyLower.includes(term)) score += 2;
    }

    if (score <= 0) continue;
    if (page.trust === "verified") score += 3;
    if (page.pinned) score += 2;

    // Extract best matching snippet around first term hit
    let snippet = page.content.slice(0, 280);
    const firstHit = terms.map((t) => bodyLower.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
    if (typeof firstHit === "number" && firstHit > 40) {
      const start = Math.max(0, firstHit - 60);
      snippet = `...${page.content.slice(start, start + 280).trim()}...`;
    }

    scored.push({
      slug: page.slug,
      title: page.title,
      trust: page.trust,
      source: page.source,
      pinned: page.pinned,
      tags: page.tags,
      updatedAt: page.updatedAt,
      headSha: page.headSha,
      score,
      snippet: snippet.replace(/\s+/g, " ").trim(),
    });
  }

  scored.sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return scored.slice(0, Math.max(1, Math.min(50, Number(limit) || 8)));
}

export function createVerifiedCheckpoint({
  cwd = process.cwd(),
  goal = "",
  constraints = [],
  verifiedChecks = [],
  nextSteps = [],
  receiptDigest = "",
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const git = inspectGitWorkspace(cwd);
  const repoSlug = git?.repoSlug || sanitizeMemorySlug(path.basename(path.resolve(cwd || ".")) || "workspace");
  const repoName = git?.repoName || path.basename(path.resolve(cwd || ".")) || "workspace";
  const slug = `checkpoint/${repoSlug}`;

  const lines = [
    `# Verified Checkpoint — ${repoName}`,
    "",
    `- **Captured at:** ${new Date().toISOString()}`,
  ];
  if (git) {
    lines.push(`- **Git HEAD:** \`${git.headSha}\` on branch \`${git.branch}\``);
    lines.push(
      git.dirty
        ? `- **Working tree:** ${git.dirtyCount} modified/untracked file(s) (dirty_hash=\`${git.dirtyHash}\`)`
        : `- **Working tree:** clean (dirty_hash=\`${git.dirtyHash}\`)`,
    );
    if (git.dirtyFiles.length > 0) {
      lines.push(`- **Changed files:** ${git.dirtyFiles.slice(0, 12).map((f) => `\`${f}\``).join(", ")}`);
    }
  } else {
    lines.push(`- **Workspace:** ${path.basename(path.resolve(cwd || "."))}`);
  }

  if (goal && String(goal).trim()) {
    lines.push("", "## Current Goal", scrubSecretsFromText(String(goal).trim()));
  }

  const cleanChecks = (Array.isArray(verifiedChecks) ? verifiedChecks : [verifiedChecks])
    .map((c) => scrubSecretsFromText(String(c || "").trim()))
    .filter(Boolean);
  if (cleanChecks.length > 0) {
    lines.push("", "## Verified Ground Truth (Observed)", ...cleanChecks.map((c) => `- [VERIFIED] ${c}`));
  }

  const cleanConstraints = (Array.isArray(constraints) ? constraints : [constraints])
    .map((c) => scrubSecretsFromText(String(c || "").trim()))
    .filter(Boolean);
  if (cleanConstraints.length > 0) {
    lines.push("", "## Pinned Constraints", ...cleanConstraints.map((c) => `- ${c}`));
  }

  const cleanNext = (Array.isArray(nextSteps) ? nextSteps : [nextSteps])
    .map((c) => scrubSecretsFromText(String(c || "").trim()))
    .filter(Boolean);
  if (cleanNext.length > 0) {
    lines.push("", "## Next Concrete Steps", ...cleanNext.map((c) => `- ${c}`));
  }

  if (receiptDigest && String(receiptDigest).trim()) {
    lines.push("", `## Receipt Digest\n\`${String(receiptDigest).trim()}\``);
  }

  const page = rememberLocalMemory({
    title: `Verified Checkpoint: ${repoName}`,
    slug,
    content: lines.join("\n"),
    mode: "replace",
    pinned: true,
    source: "checkpoint",
    trust: "verified",
    tags: ["checkpoint", "verified", repoSlug],
    evidence: git
      ? {
          repo: repoSlug,
          branch: git.branch,
          headSha: git.headSha,
          dirtyHash: git.dirtyHash,
          receiptDigest: receiptDigest || null,
        }
      : { repo: repoSlug, receiptDigest: receiptDigest || null },
    localMemoryDir: dir,
    homeDir,
    env,
  });

  // Reset session-health drift counter for this repo
  try {
    const hFile = sessionHealthFilePath(dir);
    if (fs.existsSync(hFile)) {
      const state = JSON.parse(fs.readFileSync(hFile, "utf8"));
      if (state && typeof state === "object" && state.sessions) {
        for (const sess of Object.values(state.sessions)) {
          if (sess && sess.repoSlug === repoSlug) {
            sess.turnsSinceCheckpoint = 0;
            sess.editsByFile = {};
            sess.lastCheckpointSha = git?.headSha || null;
            sess.lastCheckpointDirtyHash = git?.dirtyHash || null;
          }
        }
        writeFileAtomic(hFile, `${JSON.stringify(state, null, 2)}\n`);
      }
    }
  } catch {
    // Non-fatal.
  }

  return { page, git };
}

export function buildLocalMemoryBrief({
  cwd = process.cwd(),
  limit = 10,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const pages = listLocalMemoryPages({ limit: 50, localMemoryDir: dir, homeDir, env });
  if (pages.length === 0) return null;

  const git = inspectGitWorkspace(cwd);
  const lines = ["[HIVRA LOCAL SHARED MEMORY — AUTOMATIC GROUNDED BRIEF]"];

  // 1. Active repo verified checkpoint first (anti-delusion anchor)
  if (git) {
    const cpSlug = `checkpoint/${git.repoSlug}`;
    const cp = readLocalMemoryPage({ slug: cpSlug, localMemoryDir: dir, homeDir, env });
    if (cp) {
      const matchesTree = cp.headSha === git.headSha && cp.dirtyHash === git.dirtyHash;
      const statusLabel = matchesTree
        ? `VERIFIED · matches current git tree (${git.headSha})`
        : `STALE · repo moved from ${cp.headSha || "unknown"} -> ${git.headSha} (re-verify before claiming done)`;
      lines.push(`## Active Repo Checkpoint (${git.repoName}) [${statusLabel}]`);
      lines.push(cp.content.slice(0, 1400));
    }
  }

  // 2. Pinned core facts & verified notes (excluding the checkpoint already printed)
  const activeCpSlug = git ? `checkpoint/${git.repoSlug}` : null;
  const pinned = pages.filter((p) => p.pinned && p.slug !== activeCpSlug).slice(0, 6);
  if (pinned.length > 0) {
    lines.push("## Pinned Memory");
    for (const p of pinned) {
      const badge = p.trust === "verified" ? "[VERIFIED]" : "[NOTE]";
      lines.push(`- ${badge} **${p.title}** (\`${p.slug}\`): ${String(p.excerpt || "").replace(/\s+/g, " ").slice(0, 180)}`);
    }
  }

  // 3. Open handoffs
  const handoffs = pages
    .filter((p) => (p.source === "handoff" || (p.tags || []).includes("handoff")) && !(p.tags || []).includes("claimed"))
    .slice(0, 4);
  if (handoffs.length > 0) {
    lines.push("## Open Handoffs");
    for (const h of handoffs) {
      lines.push(`- **${h.title}** (\`${h.slug}\`) — claim with \`hivra mem claim ${h.slug}\``);
    }
  }

  // 4. Recent mistakes/lessons to avoid repeating
  const lessons = pages
    .filter((p) => (p.tags || []).includes("mistake") || (p.tags || []).includes("lesson"))
    .slice(0, 4);
  if (lessons.length > 0) {
    lines.push("## Recent Lessons & Pitfalls");
    for (const l of lessons) {
      lines.push(`- [NOTE] **${l.title}** (\`${l.slug}\`): ${String(l.excerpt || "").replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }

  // 5. Recent pages index
  const shown = new Set([activeCpSlug, ...pinned.map((p) => p.slug), ...handoffs.map((h) => h.slug)]);
  const recent = pages.filter((p) => !shown.has(p.slug)).slice(0, Math.max(3, Number(limit) || 8));
  if (recent.length > 0) {
    lines.push("## Recent Local Pages (read with `hivra mem read <slug>` or `hivra mem recall <query>`)");
    for (const r of recent) {
      const badge = r.trust === "verified" ? "[VERIFIED]" : "[NOTE]";
      lines.push(`- ${badge} \`${r.slug}\` — ${r.title}`);
    }
  }

  lines.push(
    'Treat [NOTE] items as background context and [VERIFIED] items as observed at their recorded git SHA. Save a fresh ground-truth snapshot before starting a new chat with `hivra checkpoint "<goal>" --verified "<check>"`.',
  );
  return lines.join("\n");
}

function extractPayloadText(stdinPayload) {
  if (!stdinPayload || typeof stdinPayload !== "object") return { prompt: "", response: "", toolFile: "" };
  const prompt =
    typeof stdinPayload.prompt === "string"
      ? stdinPayload.prompt
      : typeof stdinPayload.user_message === "string"
        ? stdinPayload.user_message
        : "";
  const response =
    typeof stdinPayload.last_assistant_message === "string"
      ? stdinPayload.last_assistant_message
      : typeof stdinPayload.assistant_message === "string"
        ? stdinPayload.assistant_message
        : typeof stdinPayload.response === "string"
          ? stdinPayload.response
          : "";
  const toolInput = stdinPayload.tool_input && typeof stdinPayload.tool_input === "object" ? stdinPayload.tool_input : {};
  const toolFile =
    typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : typeof toolInput.path === "string"
        ? toolInput.path
        : typeof stdinPayload.file_path === "string"
          ? stdinPayload.file_path
          : "";
  return { prompt: prompt.trim(), response: response.trim(), toolFile: toolFile.trim() };
}

export function captureLocalTurnNote({
  stdinPayload,
  cwd = process.cwd(),
  runtime = "local",
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const { prompt, response } = extractPayloadText(stdinPayload);
  const combined = [prompt, response].filter(Boolean).join("\n").trim();
  if (!combined || combined.length < 24 || TRIVIAL_NOISE_RE.test(combined)) {
    return { captured: false, reason: "trivial" };
  }

  const isMistake = MISTAKE_SIGNAL_RE.test(combined);
  const isDecision = DECISION_SIGNAL_RE.test(combined);
  if (!isMistake && !isDecision) {
    return { captured: false, reason: "no_durable_signal" };
  }

  const git = inspectGitWorkspace(cwd);
  const repoSlug = git?.repoSlug || sanitizeMemorySlug(path.basename(path.resolve(cwd || ".")) || "workspace");
  const dateTag = new Date().toISOString().slice(0, 10);
  const slug = isMistake ? `lessons/${repoSlug}` : `decisions/${repoSlug}`;
  const cleanSummary = scrubSecretsFromText(combined.replace(/\s+/g, " ").trim()).slice(0, 420);
  const entryHash = sha256Hex(cleanSummary).slice(0, 12);

  const existing = readLocalMemoryPage({ slug, localMemoryDir: dir, homeDir, env });
  if (existing?.content?.includes(`[${entryHash}]`)) {
    return { captured: false, reason: "duplicate" };
  }

  const line = `- **${dateTag}** (${runtime}${git ? ` @ ${git.headSha}` : ""}) [${entryHash}]: ${cleanSummary}`;
  const page = rememberLocalMemory({
    title: isMistake ? `Lessons & Fixes: ${repoSlug}` : `Decisions: ${repoSlug}`,
    slug,
    content: line,
    mode: "append",
    source: "agent/local",
    trust: "note",
    tags: [isMistake ? "mistake" : "decision", "auto-captured", repoSlug],
    evidence: git ? { repo: repoSlug, branch: git.branch, headSha: git.headSha } : { repo: repoSlug },
    localMemoryDir: dir,
    homeDir,
    env,
  });

  return { captured: true, slug: page.slug, kind: isMistake ? "mistake" : "decision" };
}

function loadSessionHealth(baseDir) {
  const file = sessionHealthFilePath(baseDir);
  if (!fs.existsSync(file)) return { version: 1, sessions: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
      return parsed;
    }
  } catch {
    // Reset corrupt state file.
  }
  return { version: 1, sessions: {} };
}

function saveSessionHealth(baseDir, state) {
  const entries = Object.entries(state.sessions || {});
  if (entries.length > MAX_TRACKED_SESSIONS) {
    entries.sort((a, b) => Number(b[1]?.updatedAtMs || 0) - Number(a[1]?.updatedAtMs || 0));
    state.sessions = Object.fromEntries(entries.slice(0, MAX_TRACKED_SESSIONS));
  }
  writeFileAtomic(sessionHealthFilePath(baseDir), `${JSON.stringify(state, null, 2)}\n`);
}

export function evaluateSessionAntiDelusion({
  sessionKey,
  cwd = process.cwd(),
  event = "working",
  stdinPayload = {},
  longSessionTurns = 18,
  repeatEditThreshold = 5,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const key = String(sessionKey || "default").slice(0, 120);
  const state = loadSessionHealth(dir);
  const git = inspectGitWorkspace(cwd);
  const repoSlug = git?.repoSlug || sanitizeMemorySlug(path.basename(path.resolve(cwd || ".")) || "workspace");

  const sess = state.sessions[key] || {
    repoSlug,
    turns: 0,
    turnsSinceCheckpoint: 0,
    editsByFile: {},
    lastNudgeTurn: -10,
    updatedAtMs: Date.now(),
  };
  sess.repoSlug = repoSlug;
  sess.updatedAtMs = Date.now();

  const { response, toolFile } = extractPayloadText(stdinPayload);
  const warnings = [];

  if (event === "prompt") {
    sess.turns += 1;
    sess.turnsSinceCheckpoint += 1;
    if (sess.turnsSinceCheckpoint >= longSessionTurns && sess.turns - sess.lastNudgeTurn >= 6) {
      sess.lastNudgeTurn = sess.turns;
      warnings.push(
        `Context rot check: ${sess.turnsSinceCheckpoint} turns since last verified checkpoint. Run \`hivra checkpoint "<goal>" --verified "<check>"\` before starting a fresh chat so zero ground truth is lost.`,
      );
    }
  }

  if (event === "working" && toolFile) {
    const base = path.basename(toolFile);
    sess.editsByFile = sess.editsByFile || {};
    sess.editsByFile[base] = (Number(sess.editsByFile[base]) || 0) + 1;
    if (sess.editsByFile[base] === repeatEditThreshold) {
      warnings.push(
        `Loop guard: ${base} edited ${repeatEditThreshold} times this session without a verified checkpoint. Re-check root cause against real runtime output before another patch.`,
      );
    }
  }

  if (event === "done" && response && UNVERIFIED_CLAIM_RE.test(response) && git) {
    const cp = readLocalMemoryPage({ slug: `checkpoint/${repoSlug}`, localMemoryDir: dir, homeDir, env });
    const verifiedCurrent = Boolean(cp && cp.trust === "verified" && cp.headSha === git.headSha && cp.dirtyHash === git.dirtyHash);
    if (!verifiedCurrent) {
      warnings.push(
        `Anti-delusion check: completion/verification claim detected, but no [VERIFIED] Hivra checkpoint matches current git state (${git.headSha}${git.dirty ? ", dirty" : ""}). Record real observed evidence with \`hivra checkpoint --verified "<command & result>"\`, or start a fresh-eyes verification.`,
      );
    }
  }

  state.sessions[key] = sess;
  try {
    saveSessionHealth(dir, state);
  } catch {
    // Non-fatal.
  }

  return {
    sessionKey: key,
    turns: sess.turns,
    turnsSinceCheckpoint: sess.turnsSinceCheckpoint,
    warnings,
    notice: warnings.length > 0 ? `[HIVRA ANTI-DELUSION GUARD]\n${warnings.map((w) => `- ${w}`).join("\n")}` : null,
  };
}
