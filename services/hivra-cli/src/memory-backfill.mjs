import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { callTool } from "../../hivra-agent-link/src/gateway-client.mjs";
import { loadConfig } from "../../hivra-agent-link/src/key-store.mjs";
import { rememberLocalMemory, resolveLocalMemoryDir } from "./local-memory.mjs";
import { computeCloudSyncFingerprint, invalidateBriefCache, resolveScopedBrainDir, updateCloudSyncHash } from "./memory-bridge.mjs";

export const BACKFILL_SOURCES = [
  "claude",
  "codex",
  "antigravity",
  "gbrain",
  "cursor",
  "markdown",
  "transcripts",
];

export const DEFAULT_CURATED_SOURCES = [
  "claude",
  "codex",
  "antigravity",
  "gbrain",
  "cursor",
];

const MAX_PAGE_CHARS = 42_000;
const MAX_SINGLE_FILE_BYTES = 260_000;
const MAX_TRANSCRIPT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_SESSIONS = 30;
const DEFAULT_MAX_PAGES = 150;
const HARD_MAX_PAGES = 500;
const DEFAULT_SINCE_DAYS = 30;
const UPLOAD_CONCURRENCY = 4;
const BACKFILL_STATE_FILE = "backfill-state.json";

const SENSITIVE_FILENAME_RE =
  /(?:^|[._/-])(?:env|secrets?|credentials?|id_rsa|id_ed25519|private[_-]?key|keychain|cookies?|tokens?)(?:$|[._/-])|\.(?:pem|key|p12|pfx|kdbx)$/i;

const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".system_generated",
  "scratch",
  "logs",
  ".next",
  "dist",
  "build",
  "target",
  ".codex-baseline",
  ".locks",
  "brain.pglite",
]);

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function trimEdgeChars(value, chars) {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start])) start += 1;
  while (end > start && chars.includes(value[end - 1])) end -= 1;
  return value.slice(start, end);
}

export function slugifySegment(raw, fallback = "notes", maxLen = 48) {
  const normalized = String(raw || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-");
  const trimmed = trimEdgeChars(normalized, "-_").slice(0, maxLen);
  const cleaned = trimEdgeChars(trimmed, "-_");
  return cleaned || fallback;
}

export function buildMemorySlug(parts) {
  const segs = parts
    .map((p) => slugifySegment(p, "", 48))
    .filter(Boolean);
  let joined = segs.join("/");
  if (joined.length > 120) {
    const suffix = sha256Hex(joined).slice(0, 8);
    joined = `${trimEdgeChars(joined.slice(0, 111), "-_/")}-${suffix}`;
  }
  return joined || "imported/general";
}

function humanizeProjectDirName(dirName) {
  let clean = String(dirName || "").trim();
  const markers = ["-Projects-", "-Worktrees-", "-Documents-", "-repos-", "-code-", "-src-"];
  for (const m of markers) {
    const idx = clean.lastIndexOf(m);
    if (idx !== -1 && idx + m.length < clean.length) {
      clean = clean.slice(idx + m.length);
      break;
    }
  }
  if (clean.startsWith("-Users-") || clean.startsWith("-home-")) {
    const parts = clean.split("-").filter(Boolean);
    clean = parts.length <= 2 ? "home" : parts.slice(2).join("-");
  }
  clean = trimEdgeChars(clean, "-_");
  return clean || "general";
}

function parseFrontmatter(raw) {
  const text = String(raw || "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { meta: {}, body: text.trim() };
  }
  const endIdx = text.indexOf("\n---", 3);
  if (endIdx === -1 || endIdx > 4000) {
    return { meta: {}, body: text.trim() };
  }
  const header = text.slice(4, endIdx);
  const meta = {};
  for (const line of header.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let val = line.slice(colon + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && val) meta[key] = val;
  }
  const afterClose = text.indexOf("\n", endIdx + 4);
  const body = afterClose === -1 ? "" : text.slice(afterClose + 1).trim();
  return { meta, body };
}

function normalizeWhitespace(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function containsUnredactedSensitivePayload(text) {
  const sample = String(text || "");
  if (/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/.test(sample)) return "private_key";
  if (/\b(?:password|passwd|secret_key|api_key|access_token|private_key)\s*[:=]\s*["']?[A-Za-z0-9._+/=-]{16,}/i.test(sample)) {
    return "inline_credential";
  }
  return null;
}

function safeReadTextFile(filePath, maxBytes = MAX_SINGLE_FILE_BYTES) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    return {
      text: fs.readFileSync(filePath, "utf8"),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } catch {
    return null;
  }
}

function walkMarkdownFiles(rootDir, { maxDepth = 4, maxFiles = 1000, skipNames = new Set() } = {}) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  function visit(dir, depth) {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith(".") && entry.name !== ".claude" && entry.name !== ".codex") continue;
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (skipNames.has(lower)) continue;
        if (lower.includes(".resolved")) continue;
        if (lower.endsWith(".md") || lower.endsWith(".mdc")) {
          results.push(fullPath);
        }
      }
    }
  }

  visit(rootDir, 0);
  return results;
}

function readTranscriptSample(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 200) return null;
    if (stat.size <= MAX_TRANSCRIPT_FILE_BYTES) {
      return { text: fs.readFileSync(filePath, "utf8"), mtimeMs: stat.mtimeMs };
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const headLen = 128 * 1024;
      const tailLen = 192 * 1024;
      const headBuf = Buffer.alloc(headLen);
      const tailBuf = Buffer.alloc(tailLen);
      const hRead = fs.readSync(fd, headBuf, 0, headLen, 0);
      const tRead = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
      const headStr = headBuf.subarray(0, hRead).toString("utf8");
      const tailStr = tailBuf.subarray(0, tRead).toString("utf8");
      return { text: `${headStr}\n${tailStr}`, mtimeMs: stat.mtimeMs };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function extractTranscriptDigest(filePath, runtime) {
  const file = readTranscriptSample(filePath);
  if (!file) return null;
  const lines = file.text.split("\n");
  const userPrompts = [];
  const assistantOutputs = [];
  let cwd = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
      cwd = obj.cwd.trim();
    }
    if (!cwd && typeof obj.payload?.cwd === "string" && obj.payload.cwd.trim()) {
      cwd = obj.payload.cwd.trim();
    }

    if (runtime === "claude") {
      const role = obj.type === "user" ? "user" : obj.type === "assistant" ? "assistant" : obj.message?.role;
      const rawContent = obj.message?.content ?? obj.content;
      const text = extractMessageText(rawContent);
      if (!text) continue;
      const cleanText = scrubSecretsFromText(text);
      if (role === "user" && userPrompts.length < 4) {
        userPrompts.push(cleanText.slice(0, 400));
      } else if (role === "assistant") {
        assistantOutputs.push(cleanText.slice(0, 500));
        if (assistantOutputs.length > 3) assistantOutputs.shift();
      }
    } else if (runtime === "codex") {
      const payloadType = obj.payload?.type || obj.type;
      if (payloadType === "message" || obj.role) {
        const role = obj.payload?.role || obj.role;
        const rawContent = obj.payload?.content ?? obj.content;
        const text = extractMessageText(rawContent);
        if (!text) continue;
        const cleanText = scrubSecretsFromText(text);
        if (role === "user" && userPrompts.length < 4) {
          userPrompts.push(cleanText.slice(0, 400));
        } else if (role === "assistant") {
          assistantOutputs.push(cleanText.slice(0, 500));
          if (assistantOutputs.length > 3) assistantOutputs.shift();
        }
      }
    } else if (runtime === "antigravity") {
      const rawRole = String(obj.role || obj.author || obj.type || "").toLowerCase();
      const role =
        rawRole === "user" || rawRole === "user_input"
          ? "user"
          : rawRole === "assistant" || rawRole === "model" || rawRole === "agent_response" || rawRole === "planner_response"
            ? "assistant"
            : null;
      if (!role) continue;
      const rawContent = obj.content ?? obj.text ?? obj.message?.content ?? obj.parts;
      const text = extractMessageText(rawContent);
      if (!text) continue;
      const cleanText = scrubSecretsFromText(text);
      if (role === "user" && userPrompts.length < 4) {
        userPrompts.push(cleanText.slice(0, 400));
      } else if (role === "assistant") {
        assistantOutputs.push(cleanText.slice(0, 500));
        if (assistantOutputs.length > 3) assistantOutputs.shift();
      }
    }
  }

  if (userPrompts.length === 0 && assistantOutputs.length === 0) return null;

  const projectLabel = cwd
    ? path.basename(cwd)
    : runtime === "claude"
      ? humanizeProjectDirName(path.basename(path.dirname(filePath)))
      : runtime === "antigravity"
        ? path.basename(path.resolve(path.dirname(filePath), "..", "..")) || "antigravity-sessions"
        : "codex-sessions";

  const dateIso = new Date(file.mtimeMs).toISOString().slice(0, 10);
  const sections = [];
  if (userPrompts.length > 0) {
    sections.push(`**Requests:** ${userPrompts.map((p) => p.replace(/\s+/g, " ").trim()).join(" | ")}`);
  }
  if (assistantOutputs.length > 0) {
    sections.push(`**Outcomes:** ${assistantOutputs[assistantOutputs.length - 1].replace(/\s+/g, " ").trim()}`);
  }
  return {
    source: "transcripts",
    group: projectLabel,
    title: `${runtime} session (${dateIso})`,
    filePath,
    mtimeMs: file.mtimeMs,
    body: sections.join("\n"),
  };
}

function extractMessageText(content) {
  if (typeof content === "string") {
    const cleaned = content.trim();
    if (!cleaned || cleaned.startsWith("<command-") || cleaned.startsWith("<local-command")) return "";
    return cleaned;
  }
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if ((item.type === "text" || item.type === "input_text" || item.type === "output_text") && typeof item.text === "string") {
      const cleaned = item.text.trim();
      if (cleaned && !cleaned.startsWith("<environment_context>") && !cleaned.startsWith("<permissions")) {
        parts.push(cleaned);
      }
    }
  }
  return parts.join(" ").trim();
}

export function resolveSelectedSources({ sources, includeTranscripts = false, customPaths = [] } = {}) {
  const customList = Array.isArray(customPaths) ? customPaths.filter(Boolean) : [];
  let requested = [];
  if (Array.isArray(sources) && sources.length > 0) {
    requested = sources.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);
  } else if (typeof sources === "string" && sources.trim()) {
    requested = sources.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  }
  for (const src of requested) {
    if (src !== "all" && !BACKFILL_SOURCES.includes(src)) {
      throw new Error(`Unknown backfill source "${src}". Valid sources: all, ${BACKFILL_SOURCES.join(", ")}`);
    }
  }

  let out;
  if (requested.length === 0 || requested.includes("all")) {
    out = [...DEFAULT_CURATED_SOURCES];
    for (const src of requested) {
      if (src !== "all" && !out.includes(src)) out.push(src);
    }
    if (customList.length > 0 && !out.includes("markdown")) out.push("markdown");
    if (includeTranscripts && !out.includes("transcripts")) out.push("transcripts");
  } else {
    out = [];
    for (const src of requested) {
      if (!out.includes(src)) out.push(src);
    }
    if (includeTranscripts && !out.includes("transcripts")) out.push("transcripts");
    if (customList.length > 0 && !out.includes("markdown")) out.push("markdown");
  }
  return out;
}

function collectRawEntries({
  homeDir = os.homedir(),
  sources,
  customPaths = [],
  sinceDays = DEFAULT_SINCE_DAYS,
} = {}) {
  const entries = [];
  const skippedSensitiveFiles = [];

  const pushMarkdownEntry = ({ source, group, filePath, fallbackTitle, baseDir }) => {
    const rel = baseDir ? path.relative(baseDir, filePath) : path.basename(filePath);
    if (SENSITIVE_FILENAME_RE.test(rel)) {
      skippedSensitiveFiles.push({ filePath, reason: "sensitive_filename" });
      return;
    }
    const file = safeReadTextFile(filePath);
    if (!file) return;
    const { meta, body } = parseFrontmatter(file.text);
    const cleanedBody = normalizeWhitespace(scrubSecretsFromText(body));
    if (!cleanedBody || cleanedBody.length < 20) return;

    const rawTitle = meta.name || fallbackTitle || path.basename(filePath, path.extname(filePath));
    const title = scrubSecretsFromText(String(rawTitle || "")).slice(0, 140);
    const description = meta.description ? `_${scrubSecretsFromText(meta.description)}_\n\n` : "";
    const fullBody = `${description}${cleanedBody}`;
    const sensitiveKind = containsUnredactedSensitivePayload(`${title}\n${fullBody}`);
    if (sensitiveKind) {
      skippedSensitiveFiles.push({ filePath, reason: sensitiveKind });
      return;
    }

    entries.push({
      source,
      group,
      title,
      filePath,
      mtimeMs: file.mtimeMs,
      body: fullBody,
    });
  };

  if (sources.includes("claude")) {
    const globalClaudeMd = path.join(homeDir, ".claude", "CLAUDE.md");
    if (fs.existsSync(globalClaudeMd)) {
      pushMarkdownEntry({
        source: "claude",
        group: "global-instructions",
        filePath: globalClaudeMd,
        fallbackTitle: "Claude Global Instructions",
        baseDir: path.join(homeDir, ".claude"),
      });
    }
    const projectsRoot = path.join(homeDir, ".claude", "projects");
    if (fs.existsSync(projectsRoot)) {
      let projectDirs = [];
      try {
        projectDirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        projectDirs = [];
      }
      for (const projDir of projectDirs) {
        const memDir = path.join(projectsRoot, projDir.name, "memory");
        if (!fs.existsSync(memDir)) continue;
        const group = humanizeProjectDirName(projDir.name);
        const files = walkMarkdownFiles(memDir, { maxDepth: 2, maxFiles: 300 });
        for (const f of files) {
          pushMarkdownEntry({ source: "claude", group, filePath: f, baseDir: memDir });
        }
      }
    }
  }

  if (sources.includes("codex")) {
    const codexDir = path.join(homeDir, ".codex");
    const globalAgentsMd = path.join(codexDir, "AGENTS.md");
    if (fs.existsSync(globalAgentsMd)) {
      pushMarkdownEntry({
        source: "codex",
        group: "global-instructions",
        filePath: globalAgentsMd,
        fallbackTitle: "Codex Global Instructions",
        baseDir: codexDir,
      });
    }
    const codexMemDir = path.join(codexDir, "memories");
    if (fs.existsSync(codexMemDir)) {
      for (const topName of ["memory_summary.md", "MEMORY.md"]) {
        const f = path.join(codexMemDir, topName);
        if (fs.existsSync(f)) {
          pushMarkdownEntry({
            source: "codex",
            group: topName === "memory_summary.md" ? "summary" : "core-memory",
            filePath: f,
            fallbackTitle: topName === "memory_summary.md" ? "Codex Memory Summary" : "Codex Core Memory",
            baseDir: codexMemDir,
          });
        }
      }
      const rolloutsDir = path.join(codexMemDir, "rollout_summaries");
      if (fs.existsSync(rolloutsDir)) {
        const files = walkMarkdownFiles(rolloutsDir, { maxDepth: 2, maxFiles: 250 });
        for (const f of files) {
          pushMarkdownEntry({ source: "codex", group: "rollout-summaries", filePath: f, baseDir: rolloutsDir });
        }
      }
    }
  }

  if (sources.includes("antigravity")) {
    const rulesDir = path.join(homeDir, ".gemini", "config", "rules");
    if (fs.existsSync(rulesDir)) {
      for (const f of walkMarkdownFiles(rulesDir, { maxDepth: 2, maxFiles: 50 })) {
        pushMarkdownEntry({ source: "antigravity", group: "rules", filePath: f, baseDir: rulesDir });
      }
    }
    const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
    if (fs.existsSync(brainDir)) {
      const files = walkMarkdownFiles(brainDir, { maxDepth: 2, maxFiles: 250 });
      for (const f of files) {
        const base = path.basename(f, ".md");
        const group = base === "implementation_plan" || base === "task" || base === "walkthrough"
          ? "session-artifacts"
          : "notes";
        pushMarkdownEntry({ source: "antigravity", group, filePath: f, baseDir: brainDir });
      }
    }
  }

  if (sources.includes("gbrain")) {
    const gbrainContent = path.join(homeDir, ".gbrain", "content");
    if (fs.existsSync(gbrainContent)) {
      const files = walkMarkdownFiles(gbrainContent, {
        maxDepth: 5,
        maxFiles: 300,
        skipNames: new Set(["readme.md", "license", "license.md"]),
      });
      for (const f of files) {
        const rel = path.relative(gbrainContent, f);
        const parts = rel.split(path.sep);
        const group = parts.length >= 4 ? parts[2] : "notes";
        pushMarkdownEntry({ source: "gbrain", group, filePath: f, baseDir: gbrainContent });
      }
    }
  }

  if (sources.includes("cursor")) {
    const cursorRules = path.join(homeDir, ".cursor", "rules");
    if (fs.existsSync(cursorRules)) {
      for (const f of walkMarkdownFiles(cursorRules, { maxDepth: 3, maxFiles: 100 })) {
        pushMarkdownEntry({ source: "cursor", group: "rules", filePath: f, baseDir: cursorRules });
      }
    }
  }

  if (sources.includes("markdown") && Array.isArray(customPaths)) {
    for (const rawPath of customPaths) {
      if (!rawPath || typeof rawPath !== "string") continue;
      const resolved = path.resolve(rawPath.startsWith("~/") ? path.join(homeDir, rawPath.slice(2)) : rawPath);
      if (!fs.existsSync(resolved)) continue;
      let stat;
      try {
        stat = fs.statSync(resolved);
      } catch {
        continue;
      }
      if (stat.isFile()) {
        pushMarkdownEntry({
          source: "markdown",
          group: path.basename(path.dirname(resolved)) || "custom",
          filePath: resolved,
          baseDir: path.dirname(resolved),
        });
      } else if (stat.isDirectory()) {
        const group = path.basename(resolved) || "custom";
        for (const f of walkMarkdownFiles(resolved, { maxDepth: 4, maxFiles: 300 })) {
          pushMarkdownEntry({ source: "markdown", group, filePath: f, baseDir: resolved });
        }
      }
    }
  }

  if (sources.includes("transcripts")) {
    const cutoffMs = Date.now() - Math.max(1, Number(sinceDays) || DEFAULT_SINCE_DAYS) * 86_400_000;
    const candidates = [];

    const collectJsonl = (rootDir, runtime, maxDepth) => {
      if (!fs.existsSync(rootDir)) return;
      const stack = [{ dir: rootDir, depth: 0 }];
      let foundForRuntime = 0;
      while (stack.length > 0 && foundForRuntime < 5000) {
        const { dir, depth } = stack.pop();
        if (depth > maxDepth) continue;
        let list;
        try {
          list = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of list) {
          if (SKIP_DIR_NAMES.has(entry.name)) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            stack.push({ dir: full, depth: depth + 1 });
          } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            try {
              const st = fs.statSync(full);
              if (st.mtimeMs >= cutoffMs && st.size > 200) {
                candidates.push({ filePath: full, runtime, mtimeMs: st.mtimeMs });
                foundForRuntime += 1;
              }
            } catch {
              // skip unreadable
            }
          }
        }
      }
    };

    collectJsonl(path.join(homeDir, ".claude", "projects"), "claude", 3);
    collectJsonl(path.join(homeDir, ".codex", "sessions"), "codex", 4);
    const agyBrainRoot = path.join(homeDir, ".gemini", "antigravity", "brain");
    if (fs.existsSync(agyBrainRoot)) {
      let convDirs = [];
      try {
        convDirs = fs.readdirSync(agyBrainRoot, { withFileTypes: true });
      } catch {
        convDirs = [];
      }
      for (const ent of convDirs) {
        if (!ent.isDirectory()) continue;
        const transcriptPath = path.join(agyBrainRoot, ent.name, ".system_generated", "logs", "transcript.jsonl");
        try {
          const st = fs.statSync(transcriptPath);
          if (st.isFile() && st.mtimeMs >= cutoffMs && st.size > 100) {
            candidates.push({ filePath: transcriptPath, runtime: "antigravity", mtimeMs: st.mtimeMs });
          }
        } catch {
          // skip unreadable or missing transcript
        }
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    let extractedCount = 0;
    let inspectedCount = 0;
    for (const c of candidates) {
      if (extractedCount >= MAX_TRANSCRIPT_SESSIONS || inspectedCount >= 200) break;
      inspectedCount += 1;
      const digest = extractTranscriptDigest(c.filePath, c.runtime);
      if (!digest) continue;
      const scrubbed = scrubSecretsFromText(digest.body);
      const sensitive = containsUnredactedSensitivePayload(scrubbed);
      if (sensitive) {
        skippedSensitiveFiles.push({ filePath: c.filePath, reason: sensitive });
        continue;
      }
      entries.push({ ...digest, body: scrubbed });
      extractedCount += 1;
    }
  }

  return { entries, skippedSensitiveFiles };
}

export function consolidateEntries(entries, { maxPages = DEFAULT_MAX_PAGES } = {}) {
  const seenHashes = new Set();
  const deduped = [];
  let skippedDuplicate = 0;

  // Sort newest first so the freshest copy of any duplicate wins
  const sorted = [...entries].sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  for (const entry of sorted) {
    const normHash = sha256Hex(entry.body.replace(/\s+/g, " ").trim().toLowerCase());
    if (seenHashes.has(normHash)) {
      skippedDuplicate += 1;
      continue;
    }
    seenHashes.add(normHash);
    deduped.push(entry);
  }

  // Group by source + group
  const grouped = new Map();
  for (const entry of deduped) {
    const key = `${entry.source}::${slugifySegment(entry.group, "general", 48)}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        source: entry.source,
        group: entry.group,
        groupSlug: slugifySegment(entry.group, "general", 48),
        entries: [],
        latestMtimeMs: entry.mtimeMs || 0,
      });
    }
    const bucket = grouped.get(key);
    bucket.entries.push(entry);
    if ((entry.mtimeMs || 0) > bucket.latestMtimeMs) {
      bucket.latestMtimeMs = entry.mtimeMs || 0;
    }
  }

  // Prioritize groups with most recent activity
  const orderedGroups = Array.from(grouped.values()).sort((a, b) => b.latestMtimeMs - a.latestMtimeMs);
  const pages = [];
  const cap = Math.max(1, Math.min(HARD_MAX_PAGES, Number(maxPages) || DEFAULT_MAX_PAGES));

  for (const g of orderedGroups) {
    if (pages.length >= cap) break;
    const chunks = [];
    let currentSections = [];
    let currentChars = 0;

    for (const item of g.entries) {
      let section = `## ${item.title}\n\n${item.body}`;
      if (section.length > MAX_PAGE_CHARS - 600) {
        section = `${section.slice(0, MAX_PAGE_CHARS - 650)}\n\n_(truncated from local file)_`;
      }
      if (currentChars + section.length + 4 > MAX_PAGE_CHARS && currentSections.length > 0) {
        chunks.push(currentSections);
        currentSections = [];
        currentChars = 0;
      }
      currentSections.push(section);
      currentChars += section.length + 4;
    }
    if (currentSections.length > 0) {
      chunks.push(currentSections);
    }

    const totalParts = chunks.length;
    for (let idx = 0; idx < totalParts; idx += 1) {
      if (pages.length >= cap) break;
      const partNum = idx + 1;
      const partSuffix = totalParts > 1 ? `-part-${partNum}` : "";
      const maxBaseLen = Math.max(8, 48 - partSuffix.length);
      const rawBaseGroupSlug =
        g.groupSlug.length > maxBaseLen
          ? `${trimEdgeChars(g.groupSlug.slice(0, Math.max(1, maxBaseLen - 7)), "-_") || "grp"}-${sha256Hex(g.groupSlug).slice(0, 6)}`
          : g.groupSlug;
      const baseGroupSlug = trimEdgeChars(rawBaseGroupSlug.slice(0, maxBaseLen), "-_") || "general";
      const slug = buildMemorySlug(["imported", g.source, `${baseGroupSlug}${partSuffix}`]);
      const titleBase = scrubSecretsFromText(`Imported ${g.source}: ${g.group}`);
      const title = (totalParts > 1 ? `${titleBase} (Part ${partNum}/${totalParts})` : titleBase).slice(0, 240);
      const header = `# ${title}\n\n_Backfilled from local ${g.source} memories (${chunks[idx].length} item${chunks[idx].length === 1 ? "" : "s"})._\n\n`;
      const content = `${header}${chunks[idx].join("\n\n---\n\n")}`;
      pages.push({
        slug,
        title,
        source: g.source,
        group: g.group,
        fileCount: chunks[idx].length,
        charCount: content.length,
        contentHash: sha256Hex(`${title}\n${content}`),
        tags: ["imported", g.source, g.groupSlug].filter(Boolean),
        content,
      });
    }
  }

  return { pages, skippedDuplicate, dedupedCount: deduped.length };
}

function loadBackfillState(brainStateDir) {
  const filePath = path.join(brainStateDir, BACKFILL_STATE_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object") {
      const legacy = parsed.uploadedHashes && typeof parsed.uploadedHashes === "object" ? parsed.uploadedHashes : {};
      const localImportedHashes =
        parsed.localImportedHashes && typeof parsed.localImportedHashes === "object"
          ? parsed.localImportedHashes
          : { ...legacy };
      const cloudUploadedHashes =
        parsed.cloudUploadedHashes && typeof parsed.cloudUploadedHashes === "object"
          ? parsed.cloudUploadedHashes
          : (parsed.version >= 2 ? {} : { ...legacy });
      return {
        version: 2,
        uploadedHashes: legacy,
        localImportedHashes,
        cloudUploadedHashes,
        updatedAt: parsed.updatedAt || null,
      };
    }
  } catch {
    // fresh state
  }
  return { version: 2, uploadedHashes: {}, localImportedHashes: {}, cloudUploadedHashes: {}, updatedAt: null };
}

function saveBackfillState(brainStateDir, state) {
  try {
    fs.mkdirSync(brainStateDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(brainStateDir, BACKFILL_STATE_FILE);
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(tmp, filePath);
  } catch {
    // non-fatal state write error
  }
}

export function planLocalMemoryBackfill({
  homeDir = os.homedir(),
  brainStateDir,
  env = process.env,
  sources,
  includeTranscripts = false,
  customPaths = [],
  maxPages = DEFAULT_MAX_PAGES,
  sinceDays = DEFAULT_SINCE_DAYS,
  force = false,
  target = undefined,
} = {}) {
  const dir = resolveScopedBrainDir(brainStateDir, homeDir, env);
  const effectiveTarget = target || (loadConfig(dir) ? "cloud" : "local");
  const selectedSources = resolveSelectedSources({ sources, includeTranscripts, customPaths });
  const { entries, skippedSensitiveFiles } = collectRawEntries({
    homeDir,
    sources: selectedSources,
    customPaths,
    sinceDays,
  });
  const { pages, skippedDuplicate, dedupedCount } = consolidateEntries(entries, { maxPages });

  const state = force
    ? { version: 2, uploadedHashes: {}, localImportedHashes: {}, cloudUploadedHashes: {} }
    : loadBackfillState(dir);
  const hashMap = effectiveTarget === "cloud" ? state.cloudUploadedHashes : state.localImportedHashes;
  const bySource = {};
  for (const s of selectedSources) {
    bySource[s] = { files: 0, pages: 0 };
  }
  for (const e of entries) {
    if (!bySource[e.source]) bySource[e.source] = { files: 0, pages: 0 };
    bySource[e.source].files += 1;
  }

  const toUpload = [];
  let skippedUnchanged = 0;
  for (const p of pages) {
    if (!bySource[p.source]) bySource[p.source] = { files: 0, pages: 0 };
    bySource[p.source].pages += 1;
    if (!force && hashMap[p.slug] === p.contentHash) {
      skippedUnchanged += 1;
    } else {
      toUpload.push(p);
    }
  }

  return {
    selectedSources,
    scannedFiles: entries.length + skippedSensitiveFiles.length,
    acceptedFiles: entries.length,
    dedupedFiles: dedupedCount,
    plannedPages: pages.length,
    pendingUploadPages: toUpload.length,
    skippedUnchanged,
    skippedDuplicate,
    skippedSensitiveFiles: skippedSensitiveFiles.length,
    bySource,
    pages,
    toUpload,
  };
}

export async function runLocalMemoryBackfill({
  homeDir = os.homedir(),
  brainStateDir,
  localMemoryDir,
  env = process.env,
  sources,
  includeTranscripts = false,
  customPaths = [],
  maxPages = DEFAULT_MAX_PAGES,
  sinceDays = DEFAULT_SINCE_DAYS,
  dryRun = false,
  force = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const dir = resolveScopedBrainDir(brainStateDir, homeDir, env);
  const enrolled = Boolean(loadConfig(dir));
  const plan = planLocalMemoryBackfill({
    homeDir,
    brainStateDir: dir,
    env,
    sources,
    includeTranscripts,
    customPaths,
    maxPages,
    sinceDays,
    force,
    target: enrolled ? "cloud" : "local",
  });
  const previewPages = plan.pages.slice(0, 25).map((p) => ({
    slug: p.slug,
    title: p.title,
    source: p.source,
    fileCount: p.fileCount,
    charCount: p.charCount,
  }));

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      enrolled,
      sources: plan.selectedSources,
      scannedFiles: plan.scannedFiles,
      dedupedFiles: plan.dedupedFiles,
      plannedPages: plan.plannedPages,
      pendingUploadPages: plan.pendingUploadPages,
      uploaded: 0,
      skippedUnchanged: plan.skippedUnchanged,
      skippedDuplicate: plan.skippedDuplicate,
      skippedSensitive: plan.skippedSensitiveFiles,
      failed: 0,
      bySource: plan.bySource,
      pages: previewPages,
      text: [
        `DRY RUN  Scanned ${plan.scannedFiles} local item(s) across ${plan.selectedSources.join(", ")}`,
        `Planned  : ${plan.plannedPages} consolidated page(s) (${plan.pendingUploadPages} new/changed, ${plan.skippedUnchanged} unchanged, ${plan.skippedDuplicate} duplicate, ${plan.skippedSensitiveFiles} sensitive skipped)`,
        enrolled
          ? "Ready    : Re-run without --dry-run to import into Local + Cloud Shared Memory."
          : "Ready    : Re-run without --dry-run to import into Local Shared Memory (enable 1-click Cloud Sync anytime).",
      ].join("\n"),
    };
  }

  const resolvedLocalDir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  if (!enrolled) {
    const state = loadBackfillState(dir);
    let importedLocal = 0;
    const failures = [];
    for (const page of plan.toUpload) {
      try {
        rememberLocalMemory({
          title: page.title,
          slug: page.slug,
          content: page.content,
          mode: "replace",
          source: "org",
          trust: "note",
          tags: page.tags,
          localMemoryDir: resolvedLocalDir,
          homeDir,
          env,
        });
        state.localImportedHashes[page.slug] = page.contentHash;
        importedLocal += 1;
      } catch (err) {
        failures.push({ slug: page.slug, error: err instanceof Error ? err.message : String(err) });
      }
    }
    saveBackfillState(dir, state);
    return {
      ok: failures.length === 0,
      dryRun: false,
      enrolled: false,
      destination: "local",
      sources: plan.selectedSources,
      scannedFiles: plan.scannedFiles,
      dedupedFiles: plan.dedupedFiles,
      plannedPages: plan.plannedPages,
      pendingUploadPages: plan.pendingUploadPages,
      uploaded: importedLocal,
      skippedUnchanged: plan.skippedUnchanged,
      skippedDuplicate: plan.skippedDuplicate,
      skippedSensitive: plan.skippedSensitiveFiles,
      failed: failures.length,
      failures,
      bySource: plan.bySource,
      pages: previewPages,
      text: `Imported ${importedLocal} page(s) into Local Shared Memory (${plan.skippedUnchanged} unchanged, ${plan.skippedDuplicate} duplicate, ${plan.skippedSensitiveFiles} sensitive skipped).`,
    };
  }

  const state = loadBackfillState(dir);
  let uploaded = 0;
  let skippedSensitiveServer = 0;
  const failures = [];

  let cursor = 0;
  const worker = async () => {
    while (cursor < plan.toUpload.length) {
      const idx = cursor;
      cursor += 1;
      const page = plan.toUpload[idx];
      try {
        const resp = await callTool({
          stateDir: dir,
          name: "memory_remember",
          arguments: {
            title: scrubSecretsFromText(page.title),
            slug: page.slug,
            content: scrubSecretsFromText(page.content),
            source: "org",
            mode: "replace",
            tags: page.tags,
          },
          fetchImpl,
          timeoutMs: 15_000,
        });
        const isErr = Boolean(resp?.error || resp?.result?.isError);
        const errText = resp?.error?.message
          || (Array.isArray(resp?.result?.content) ? resp.result.content.map((c) => c?.text || "").join(" ") : "");
        if (isErr) {
          if (/sensitive|secret|private key|credential|token/i.test(errText)) {
            skippedSensitiveServer += 1;
          } else {
            failures.push({ slug: page.slug, error: errText || "memory_remember rejected" });
          }
        } else {
          try {
            const savedPage = rememberLocalMemory({
              title: page.title,
              slug: page.slug,
              content: page.content,
              mode: "replace",
              source: "org",
              trust: "note",
              tags: page.tags,
              localMemoryDir: resolvedLocalDir,
              homeDir,
              env,
            });
            updateCloudSyncHash(resolvedLocalDir, savedPage.slug, computeCloudSyncFingerprint(savedPage));
          } catch {}
          uploaded += 1;
          state.cloudUploadedHashes[page.slug] = page.contentHash;
          state.localImportedHashes[page.slug] = page.contentHash;
          state.uploadedHashes[page.slug] = page.contentHash;
        }
      } catch (err) {
        failures.push({ slug: page.slug, error: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  const workerCount = Math.min(UPLOAD_CONCURRENCY, Math.max(1, plan.toUpload.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (uploaded > 0) {
    saveBackfillState(dir, state);
    invalidateBriefCache(dir);
  }

  const totalSensitive = plan.skippedSensitiveFiles + skippedSensitiveServer;
  return {
    ok: failures.length === 0,
    dryRun: false,
    enrolled: true,
    sources: plan.selectedSources,
    scannedFiles: plan.scannedFiles,
    dedupedFiles: plan.dedupedFiles,
    plannedPages: plan.plannedPages,
    uploaded,
    skippedUnchanged: plan.skippedUnchanged,
    skippedDuplicate: plan.skippedDuplicate,
    skippedSensitive: totalSensitive,
    failed: failures.length,
    failures: failures.slice(0, 10),
    bySource: plan.bySource,
    pages: previewPages,
    text: [
      `READY  Imported ${uploaded} consolidated page(s) into Hivra Shared Memory`,
      `Scanned: ${plan.scannedFiles} item(s) (${plan.skippedUnchanged} unchanged, ${plan.skippedDuplicate} duplicate, ${totalSensitive} sensitive skipped, ${failures.length} failed)`,
      "Verify : Run `hivra mem brief` or `hivra mem recall <topic>`.",
    ].join("\n"),
  };
}
