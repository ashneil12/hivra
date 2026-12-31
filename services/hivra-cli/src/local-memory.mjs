import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import {
  detectExplicitProjectMention,
  loadProjectAliases,
  normalizeProjectSlug,
  resolveCanonicalProjectSlug,
} from "../../hivra-agent-link/src/project-scope.mjs";
import { READ_ONLY_TOOL_NAMES } from "./hook-utils.mjs";

const INDEX_FILENAME = "index.json";
const SESSION_HEALTH_FILENAME = "session-health.json";
const PAGES_DIRNAME = "pages";
const MAX_PAGE_BYTES = 128 * 1024;
const MAX_READ_FILE_BYTES = MAX_PAGE_BYTES + 16 * 1024;
const MAX_INDEX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TAGS = 64;
const MAX_RAW_TAGS = 256;
const MAX_SOURCE_CHARS = 64;
const FORBIDDEN_SLUG_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TRACKED_SESSIONS = 100;
const TRIVIAL_NOISE_RE =
  /^(ok|okay|k|thanks|thank you|thx|done|yes|no|sure|got it|sounds good|cool|nice|great|yep|nope|ack)[.!\s]*$/i;
const MISTAKE_SIGNAL_RE =
  /\b(mistake|regression|rollback|reverted|fixed bug|postmortem|failed test|tests? failed|wrong approach|actually,? don't|stop doing|never do|root cause)\b/i;
const DECISION_SIGNAL_RE =
  /\b(decided to|key decision|architecture decision|canonical|invariant|always use|switched to|migrated to|trade-?off)\b/i;
const UNVERIFIED_CLAIM_RE =
  /\b(all tests pass|tests pass|tests are passing|tests are green|all tests are green|tests? passed|passing now|all checks pass|checks? passed|build passes|build succeeded|verified live|verified end-to-end|verified the fix|fixed and verified|bug is fixed|bug is now fixed|issue is fixed|the fix works|confirmed working|everything works|everything is working|fully verified|shipped and verified|ready to ship)\b/i;
const NEGATED_CLAIM_RE =
  /\b(not (?:yet )?(?:verified|fixed|passing|working)|unverified|haven't (?:verified|run|tested)|have not (?:verified|run|tested)|didn't (?:verify|run|test)|did not (?:verify|run|test)|cannot (?:verify|confirm|say)|can't (?:verify|confirm|say)|tests? failed|test failed|is failing|are failing|still failing)\b/i;
const EDIT_TOOL_NAMES = new Set([
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "apply_patch",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "edit_file",
]);
const SHELL_TOOL_NAMES = new Set(["bash", "exec_command", "shell", "run_command"]);

function hasUnverifiedCompletionClaim(response) {
  const text = String(response || "").trim();
  if (!text || !UNVERIFIED_CLAIM_RE.test(text)) return false;
  const clauses = text.split(/(?<=[.!?\n;])\s+|\n+/).map((c) => c.trim()).filter(Boolean);
  for (const clause of clauses) {
    if (UNVERIFIED_CLAIM_RE.test(clause) && !NEGATED_CLAIM_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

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

function truncateUtf8Head(text, maxBytes) {
  const str = String(text || "");
  if (maxBytes <= 0 || !str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let bytes = 0;
  let end = 0;
  while (end < str.length) {
    const cp = str.codePointAt(end);
    const charLen = cp > 0xffff ? 2 : 1;
    const byteLen = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + byteLen > maxBytes) break;
    bytes += byteLen;
    end += charLen;
  }
  return str.slice(0, end);
}

function truncateUtf8Tail(text, maxBytes) {
  const str = String(text || "");
  if (maxBytes <= 0 || !str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let bytes = 0;
  let start = str.length;
  while (start > 0) {
    let charLen = 1;
    let cp = str.charCodeAt(start - 1);
    if (cp >= 0xdc00 && cp <= 0xdfff && start >= 2) {
      const high = str.charCodeAt(start - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        charLen = 2;
        cp = ((high - 0xd800) << 10) + (cp - 0xdc00) + 0x10000;
      }
    }
    const byteLen = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + byteLen > maxBytes) break;
    bytes += byteLen;
    start -= charLen;
  }
  return str.slice(start);
}

function ensureDirSecure(dir) {
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to use symlinked or non-directory path "${dir}".`);
    }
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function assertSafeLocalMemoryDir(baseDir, { checkPages = true } = {}) {
  let dirSt = null;
  try {
    dirSt = fs.lstatSync(baseDir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
    throw new Error("Local memory directory must not be a symlink or non-directory.");
  }
  if (checkPages) {
    const pDir = pagesDirPath(baseDir);
    let pDirSt = null;
    try {
      pDirSt = fs.lstatSync(pDir);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (pDirSt && (pDirSt.isSymbolicLink() || !pDirSt.isDirectory())) {
      throw new Error("Local memory pages directory must not be a symlink or non-directory.");
    }
  }
}

function readRegularFileBoundedUtf8(filePath, maxBytes, label) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    if (err && (err.code === "ELOOP" || err.code === "EMLINK")) {
      throw new Error(`Refusing to read symlinked ${label}.`);
    }
    if (err && err.code === "EISDIR") {
      throw new Error(`Refusing to read non-regular ${label}.`);
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to read non-regular ${label}.`);
    }
    if (st.size > maxBytes) {
      throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    if (!fs.constants.O_NOFOLLOW) {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`Refusing to read non-regular or symlinked ${label}.`);
      }
    }
    const buf = Buffer.allocUnsafe(Math.min(st.size + 1, maxBytes + 1));
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > maxBytes) {
      throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

function sanitizeMetaString(raw, maxLen = 128) {
  if (typeof raw !== "string") return null;
  const cleaned = scrubSecretsFromText(raw)
    .replace(/[\x00-\x1f\x7f\r\n]+/g, " ")
    .trim();
  if (!cleaned) return null;
  return truncateUtf8Head(cleaned, maxLen).trim() || null;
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
  const rawInput = String(rawSlug || "").trim();
  const safeLabel = scrubSecretsFromText(rawInput);
  if (!rawInput || rawInput.includes("..") || rawInput.includes("\\")) {
    throw new Error(`Invalid memory slug "${safeLabel}".`);
  }
  const raw = safeLabel.trim().toLowerCase();
  if (!raw || raw.includes("..") || raw.includes("\\")) {
    throw new Error(`Invalid memory slug "${safeLabel}".`);
  }
  const parts = raw
    .split("/")
    .map((seg) =>
      trimEdgeChar(
        seg
          .normalize("NFKD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/-{2,}/g, "-"),
        "-",
      ),
    )
    .filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) {
    throw new Error(`Invalid memory slug "${safeLabel}".`);
  }
  const sliced = trimEdgeChar(parts.join("/").slice(0, 120), "/");
  const finalParts = sliced.split("/").filter((p) => p && p !== "." && p !== "..");
  if (
    finalParts.length === 0 ||
    finalParts.some((p) => FORBIDDEN_SLUG_KEYS.has(p))
  ) {
    throw new Error(`Invalid memory slug "${safeLabel}".`);
  }
  return finalParts.join("/");
}

export function deriveRepoSlug(rawName) {
  const cleaned = String(rawName || "").replace(/\.\./g, "-").replace(/[\\/]+/g, "-");
  try {
    return sanitizeMemorySlug(cleaned);
  } catch {
    return `workspace-${sha256Hex(String(rawName || "workspace")).slice(0, 8)}`;
  }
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

function sanitizeMemorySource(rawSource, fallback = "org") {
  const cleaned = scrubSecretsFromText(String(rawSource || ""))
    .replace(/[\x00-\x1f\x7f\r\n]+/g, " ")
    .trim()
    .slice(0, MAX_SOURCE_CHARS)
    .trim();
  return cleaned || fallback;
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  const limit = Math.min(tags.length, MAX_RAW_TAGS);
  for (let i = 0; i < limit; i += 1) {
    if (out.length >= MAX_TAGS) break;
    const raw = tags[i];
    const cleaned = trimEdgeChar(
      scrubSecretsFromText(String(raw || ""))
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
    `trust: ${JSON.stringify(meta.trust === "verified" ? "verified" : meta.trust === "self_reported" ? "self_reported" : "note")}`,
    `pinned: ${meta.pinned ? "true" : "false"}`,
    `tags: ${JSON.stringify(meta.tags || [])}`,
    `revision: ${Number(meta.revision) || 1}`,
    `created_at: ${JSON.stringify(meta.createdAt)}`,
    `updated_at: ${JSON.stringify(meta.updatedAt)}`,
    `content_sha256: ${JSON.stringify(meta.contentSha256)}`,
  ];
  if (meta.memoryScope) fm.push(`memory_scope: ${JSON.stringify(meta.memoryScope)}`);
  if (meta.projectSlug) fm.push(`project_slug: ${JSON.stringify(meta.projectSlug)}`);
  if (meta.expiresAt) fm.push(`expires_at: ${JSON.stringify(meta.expiresAt)}`);
  if (meta.repo) fm.push(`repo: ${JSON.stringify(meta.repo)}`);
  if (meta.branch) fm.push(`branch: ${JSON.stringify(meta.branch)}`);
  if (meta.headSha) fm.push(`head_sha: ${JSON.stringify(meta.headSha)}`);
  if (meta.dirtyHash) fm.push(`dirty_hash: ${JSON.stringify(meta.dirtyHash)}`);
  if (meta.receiptDigest) fm.push(`receipt_digest: ${JSON.stringify(meta.receiptDigest)}`);
  if (meta.verdict) fm.push(`verdict: ${JSON.stringify(meta.verdict)}`);
  fm.push("---", "");
  return `${fm.join("\n")}${String(body || "").trim()}\n`;
}

export function parseGbrainMarkdownPage(rawMarkdown) {
  const text = String(rawMarkdown || "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) {
    return { meta: {}, body: text.trim() };
  }
  let endIdx = text.indexOf("\n---\n", 4);
  let bodyStart = endIdx + 5;
  if (endIdx < 0 && text.endsWith("\n---")) {
    endIdx = text.length - 4;
    bodyStart = text.length;
  }
  if (endIdx < 0) {
    return { meta: {}, body: text.trim() };
  }
  const header = text.slice(4, endIdx);
  const body = text.slice(bodyStart).trim();
  const meta = Object.create(null);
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
      trust: meta.trust === "verified" ? "verified" : meta.trust === "self_reported" ? "self_reported" : "note",
      pinned: Boolean(meta.pinned),
      tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
      revision: Number(meta.revision) || 1,
      createdAt: typeof meta.created_at === "string" ? meta.created_at : new Date().toISOString(),
      updatedAt: typeof meta.updated_at === "string" ? meta.updated_at : new Date().toISOString(),
      contentSha256: typeof meta.content_sha256 === "string" ? meta.content_sha256 : sha256Hex(body),
      memoryScope:
        meta.memory_scope === "global" || meta.memory_scope === "ephemeral" || meta.memory_scope === "project"
          ? meta.memory_scope
          : null,
      projectSlug: typeof meta.project_slug === "string" ? normalizeProjectSlug(meta.project_slug) : null,
      expiresAt: typeof meta.expires_at === "string" ? meta.expires_at : null,
      repo: typeof meta.repo === "string" ? meta.repo : null,
      branch: typeof meta.branch === "string" ? meta.branch : null,
      headSha: typeof meta.head_sha === "string" ? meta.head_sha : null,
      dirtyHash: typeof meta.dirty_hash === "string" ? meta.dirty_hash : null,
      receiptDigest: typeof meta.receipt_digest === "string" ? meta.receipt_digest : null,
      verdict: typeof meta.verdict === "string" ? meta.verdict : null,
    },
    body,
  };
}

function scanPagesIndexFromDisk(baseDir) {
  assertSafeLocalMemoryDir(baseDir, { checkPages: true });
  const pDir = pagesDirPath(baseDir);
  const pages = Object.create(null);
  let pDirSt = null;
  try {
    pDirSt = fs.lstatSync(pDir);
  } catch {
    pDirSt = null;
  }
  if (pDirSt && !pDirSt.isSymbolicLink() && pDirSt.isDirectory()) {
    for (const entry of fs.readdirSync(pDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      try {
        const full = path.join(pDir, entry.name);
        const raw = readRegularFileBoundedUtf8(full, MAX_READ_FILE_BYTES, `local memory page "${entry.name}"`);
        if (raw === null) continue;
        const parsed = parseGbrainMarkdownPage(raw);
        if (!parsed.meta.slug) continue;
        const safeSlug = sanitizeMemorySlug(parsed.meta.slug);
        pages[safeSlug] = {
          ...parsed.meta,
          slug: safeSlug,
          file: entry.name,
          excerpt: parsed.body.slice(0, 260),
        };
      } catch {
        // Skip unreadable page file.
      }
    }
  }
  return { version: 1, updatedAt: new Date().toISOString(), pages };
}

let activeLocalMemoryLockDirs = new Set();

function rebuildIndexFromDisk(baseDir) {
  assertSafeLocalMemoryDir(baseDir, { checkPages: true });
  const doRebuild = () => {
    const index = scanPagesIndexFromDisk(baseDir);
    if (Object.keys(index.pages).length > 0 || fs.existsSync(baseDir)) {
      try {
        writeFileAtomic(indexFilePath(baseDir), `${JSON.stringify(index, null, 2)}\n`);
      } catch {
        // Best-effort index write.
      }
    }
    return index;
  };
  if (fs.existsSync(baseDir) && !activeLocalMemoryLockDirs.has(path.resolve(baseDir))) {
    try {
      return withLocalMemoryLock(baseDir, doRebuild);
    } catch {
      return scanPagesIndexFromDisk(baseDir);
    }
  }
  return doRebuild();
}

function withLocalMemoryLock(baseDir, fn, { timeoutMs = 2000 } = {}) {
  assertSafeLocalMemoryDir(baseDir, { checkPages: true });
  const resolvedBase = path.resolve(baseDir);
  if (activeLocalMemoryLockDirs.has(resolvedBase)) {
    return fn();
  }
  ensureDirSecure(baseDir);
  const lockDir = path.join(baseDir, ".lock");
  let acquired = false;
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 2000;
  const deadline = Date.now() + effectiveTimeout;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      acquired = true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = fs.lstatSync(lockDir);
        if (Date.now() - st.mtimeMs > 10_000) {
          const staleDest = path.join(baseDir, `.lock.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
          try {
            fs.renameSync(lockDir, staleDest);
            fs.rmSync(staleDest, { recursive: true, force: true });
          } catch {}
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for local memory lock at ${lockDir} after ${effectiveTimeout}ms.`);
      }
      const waitUntil = Date.now() + 10;
      while (Date.now() < waitUntil) { /* short spin */ }
    }
  }
  activeLocalMemoryLockDirs.add(resolvedBase);
  try {
    return fn();
  } finally {
    activeLocalMemoryLockDirs.delete(resolvedBase);
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }
}

function loadIndex(baseDir) {
  assertSafeLocalMemoryDir(baseDir, { checkPages: true });
  const idxPath = indexFilePath(baseDir);
  try {
    const raw = readRegularFileBoundedUtf8(idxPath, MAX_INDEX_FILE_BYTES, "local memory index");
    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.pages && typeof parsed.pages === "object" && !Array.isArray(parsed.pages)) {
        const safePages = Object.create(null);
        for (const [k, v] of Object.entries(parsed.pages)) {
          if (FORBIDDEN_SLUG_KEYS.has(k)) continue;
          safePages[k] = v;
        }
        return { ...parsed, pages: safePages };
      }
    }
  } catch {
    // Rebuild below.
  }
  return rebuildIndexFromDisk(baseDir);
}

function saveIndex(baseDir, index) {
  index.updatedAt = new Date().toISOString();
  writeFileAtomic(indexFilePath(baseDir), `${JSON.stringify(index, null, 2)}\n`);
}

export function findGitRootFast(cwd) {
  if (!cwd || typeof cwd !== "string") return null;
  try {
    let dir = path.resolve(cwd);
    if (!fs.existsSync(dir)) return null;
    while (true) {
      if (fs.existsSync(path.join(dir, ".git"))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

export function resolveGitRepoIdentity(cwd) {
  if (!cwd || typeof cwd !== "string") return null;
  try {
    const resolved = path.resolve(cwd);
    if (!fs.existsSync(resolved)) return null;
    const topLevel = findGitRootFast(resolved);
    if (!topLevel) return null;
    const repoName = path.basename(topLevel);
    return {
      resolved,
      topLevel,
      repoName,
      repoSlug: deriveRepoSlug(repoName),
    };
  } catch {
    return null;
  }
}

export function inspectGitWorkspace(cwd) {
  const identity = resolveGitRepoIdentity(cwd);
  if (!identity) return null;
  const { resolved, topLevel: fastRoot } = identity;
  try {
    const opts = { cwd: resolved, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] };
    let topLevel = fastRoot;
    let headSha = "unborn";
    try {
      const revOut = execFileSync("git", ["rev-parse", "--show-toplevel", "--short=12", "HEAD"], opts)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      topLevel = revOut[0] || fastRoot;
      headSha = revOut[1] || "unborn";
    } catch {
      topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], opts).trim() || fastRoot;
    }
    const porcelainBuf = execFileSync("git", ["status", "--porcelain=v1", "-z", "-b", "-uall"], {
      cwd: resolved,
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const rawRecords = porcelainBuf.toString("utf8").split("\0").filter(Boolean);
    const headerLine = rawRecords[0]?.startsWith("## ") ? rawRecords.shift() : "";
    let branch = "HEAD";
    if (headerLine) {
      const rawHeader = headerLine.slice(3).trim();
      if (rawHeader.startsWith("HEAD (no branch)")) {
        branch = "HEAD";
      } else {
        branch =
          rawHeader
            .replace(/^(?:No commits yet on |Initial commit on )/, "")
            .split("...")[0]
            .replace(/\s+\[[^\]]+\]$/, "")
            .trim() || "HEAD";
      }
    }
    const dirtyEntries = [];
    for (let i = 0; i < rawRecords.length; i += 1) {
      const rec = rawRecords[i];
      const code = rec.slice(0, 2);
      const rel = rec.slice(3);
      if (rel) dirtyEntries.push({ code, rel });
      if ((code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") && i + 1 < rawRecords.length) {
        i += 1;
      }
    }
    const dirtyFiles = dirtyEntries.map((e) => e.rel);

    let dirtyHash;
    if (dirtyEntries.length === 0) {
      dirtyHash = sha256Hex("CLEAN").slice(0, 16);
    } else {
      const hash = crypto.createHash("sha256");
      for (const e of dirtyEntries) hash.update(`${e.code}:${e.rel}\0`);
      const diffOpts = { cwd: topLevel, timeout: 1500, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] };
      let diffOk = false;
      try {
        const diffBuf = execFileSync("git", ["diff", "--binary", ...(headSha === "unborn" ? [] : ["HEAD"])], diffOpts);
        hash.update("\0DIFF\0");
        hash.update(diffBuf);
        if (headSha === "unborn") {
          const cachedBuf = execFileSync("git", ["diff", "--cached", "--binary"], diffOpts);
          hash.update("\0CACHED\0");
          hash.update(cachedBuf);
        }
        diffOk = true;
      } catch {
        diffOk = false;
      }
      let readBudget = 5 * 1024 * 1024;
      for (const entry of dirtyEntries) {
        if (entry.code !== "??" && diffOk) continue;
        const full = path.join(topLevel, entry.rel);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) {
            hash.update(`\0FILE:${entry.code}:${entry.rel}:${st.size}:${st.mtimeMs}:`);
            if (readBudget > 0) {
              const take = Math.min(st.size, 65536, readBudget);
              if (take > 0) {
                const fd = fs.openSync(full, "r");
                try {
                  const buf = Buffer.allocUnsafe(take);
                  const n = fs.readSync(fd, buf, 0, take, 0);
                  hash.update(buf.subarray(0, n));
                  readBudget -= n;
                } finally {
                  fs.closeSync(fd);
                }
              }
            }
          } else {
            hash.update(`\0DIR:${entry.code}:${entry.rel}`);
          }
        } catch {
          hash.update(`\0MISSING:${entry.code}:${entry.rel}`);
        }
      }
      dirtyHash = hash.digest("hex").slice(0, 16);
    }

    const repoName = path.basename(topLevel);
    const repoSlug = deriveRepoSlug(repoName);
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
  const verifiedCheckpointCount = all.filter((p) => (p.source === "checkpoint" || p.slug.startsWith("checkpoint/")) && p.trust === "verified").length;
  const pinnedCount = all.filter((p) => p.pinned).length;
  const handoffCount = all.filter((p) => p.source === "handoff" || (Array.isArray(p.tags) && p.tags.includes("handoff"))).length;
  return {
    localDir: dir,
    pagesDir: pagesDirPath(dir),
    pageCount: all.length,
    verifiedCount,
    checkpointCount,
    verifiedCheckpointCount,
    pinnedCount,
    handoffCount,
    updatedAt: index.updatedAt || null,
  };
}

export function readLocalMemoryPage({ slug, localMemoryDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  assertSafeLocalMemoryDir(dir, { checkPages: true });
  const safeSlug = sanitizeMemorySlug(slug);
  const pDir = pagesDirPath(dir);
  const filePath = path.join(pDir, slugToFilename(safeSlug));
  const raw = readRegularFileBoundedUtf8(filePath, MAX_READ_FILE_BYTES, `local memory page "${safeSlug}"`);
  if (raw === null) return null;
  const parsed = parseGbrainMarkdownPage(raw);
  return {
    ...parsed.meta,
    slug: parsed.meta.slug || safeSlug,
    content: parsed.body,
    filePath,
  };
}

export function inferLocalPageScopeAndProject(page, aliases = Object.create(null)) {
  const slug = String(page?.slug || "").toLowerCase();
  const tags = Array.isArray(page?.tags) ? page.tags.map((t) => String(t).toLowerCase()) : [];
  const rawScope = page?.memoryScope || null;
  let memoryScope = "project";
  if (rawScope === "global" || rawScope === "ephemeral" || rawScope === "project") {
    memoryScope = rawScope;
  } else if (slug.startsWith("workflows/move-")) {
    memoryScope = "ephemeral";
  } else if (page?.source === "preference" || page?.source === "identity" || tags.includes("global") || tags.includes("preference")) {
    memoryScope = "global";
  }

  let projectSlug = null;
  if (memoryScope !== "global") {
    let rawProj = page?.projectSlug || page?.repo || null;
    if (!rawProj && slug.startsWith("checkpoint/")) rawProj = slug.slice("checkpoint/".length);
    if (!rawProj && slug.startsWith("sessions/precompact-")) rawProj = slug.slice("sessions/precompact-".length);
    const norm = normalizeProjectSlug(rawProj);
    projectSlug =
      norm && aliases && Object.prototype.hasOwnProperty.call(aliases, norm) ? aliases[norm] || norm : norm;
  }
  const expiresAt = typeof page?.expiresAt === "string" && page.expiresAt.trim() ? page.expiresAt.trim() : null;
  const expired = Boolean(expiresAt && Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) <= Date.now());
  return { memoryScope, projectSlug, expiresAt, expired };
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
  memoryScope = null,
  project = null,
  projectSlug = null,
  expiresAt = null,
  expectedRevision,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const safeSlug = sanitizeMemorySlug(slug);
  const cleanTitle = truncateUtf8Head(scrubSecretsFromText(String(title || "").trim()), 200).trim();
  const cleanBody = truncateUtf8Head(scrubSecretsFromText(String(content || "").trim()), MAX_PAGE_BYTES).trim();
  if (!cleanTitle || !cleanBody) {
    throw new Error("Both title and body are required to save a local memory page.");
  }

  return withLocalMemoryLock(dir, () => {
    const existing = readLocalMemoryPage({ slug: safeSlug, localMemoryDir: dir, homeDir, env });
    if (expectedRevision !== undefined) {
      const expNum = Number(expectedRevision);
      if (!Number.isFinite(expNum) || expNum < 0) {
        throw new Error(`Invalid expectedRevision "${expectedRevision}" on "${safeSlug}".`);
      }
      const actualRev = existing ? existing.revision : 0;
      if (actualRev !== expNum) {
        throw new Error(`Revision conflict on "${safeSlug}": expected ${expNum}, found ${actualRev}.`);
      }
    }

    const now = new Date().toISOString();
    const isAppend = mode === "append" && Boolean(existing);
    let nextBody = cleanBody;
    if (isAppend && existing?.content) {
      const combined = `${existing.content}\n\n${cleanBody}`;
      nextBody = truncateUtf8Tail(combined, MAX_PAGE_BYTES).trim();
    }
    const nextTags = sanitizeTags(isAppend ? [...(existing?.tags || []), ...(tags || [])] : (tags || []));
    const rawReceipt = evidence?.receiptDigest ?? (isAppend ? existing?.receiptDigest : null) ?? null;
    const cleanReceipt = sanitizeMetaString(rawReceipt, 256);
    const nextMeta = {
      slug: safeSlug,
      title: cleanTitle,
      source: sanitizeMemorySource(source || existing?.source || "org"),
      trust: trust === "verified" && source !== "checkpoint" && /^checkpoint\//i.test(safeSlug) ? "self_reported" : trust === "verified" ? "verified" : trust === "self_reported" ? "self_reported" : "note",
      pinned: Boolean(pinned || (isAppend && existing?.pinned)),
      tags: nextTags,
      revision: existing ? existing.revision + 1 : 1,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      contentSha256: sha256Hex(nextBody),
      ...(() => {
        const resolvedScope =
          memoryScope === "global" || memoryScope === "ephemeral" || memoryScope === "project"
            ? memoryScope
            : (isAppend ? existing?.memoryScope : null) ??
              (safeSlug.startsWith("workflows/move-")
                ? "ephemeral"
                : nextTags.includes("global") || source === "preference" || source === "identity"
                  ? "global"
                  : "project");
        const rawProjectCandidate =
          project ?? projectSlug ?? evidence?.repo ?? (isAppend ? existing?.projectSlug : null) ?? null;
        const cleanProjectCandidate =
          typeof rawProjectCandidate === "string" ? scrubSecretsFromText(rawProjectCandidate) : null;
        return {
          memoryScope: resolvedScope,
          projectSlug: resolvedScope === "global" ? null : normalizeProjectSlug(cleanProjectCandidate),
        };
      })(),
      expiresAt: sanitizeMetaString(expiresAt ?? (isAppend ? existing?.expiresAt : null) ?? null, 64),
      repo: sanitizeMetaString(evidence?.repo ?? (isAppend ? existing?.repo : null) ?? null, 128),
      branch: sanitizeMetaString(evidence?.branch ?? (isAppend ? existing?.branch : null) ?? null, 128),
      headSha: sanitizeMetaString(evidence?.headSha ?? (isAppend ? existing?.headSha : null) ?? null, 128),
      dirtyHash: sanitizeMetaString(evidence?.dirtyHash ?? (isAppend ? existing?.dirtyHash : null) ?? null, 128),
      receiptDigest: cleanReceipt,
      verdict: sanitizeMetaString(evidence?.verdict ?? (isAppend ? existing?.verdict : null) ?? null, 128),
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
  });
}

export function forgetLocalMemory({ slug, localMemoryDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  assertSafeLocalMemoryDir(dir, { checkPages: true });
  const safeSlug = sanitizeMemorySlug(slug);
  return withLocalMemoryLock(dir, () => {
    assertSafeLocalMemoryDir(dir, { checkPages: true });
    const filePath = path.join(pagesDirPath(dir), slugToFilename(safeSlug));
    let existed = false;
    let st = null;
    try {
      st = fs.lstatSync(filePath);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    if (st) {
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing to delete non-regular or symlinked local memory page "${safeSlug}".`);
      }
      fs.unlinkSync(filePath);
      existed = true;
    }
    const index = loadIndex(dir);
    if (index.pages[safeSlug]) {
      delete index.pages[safeSlug];
      saveIndex(dir, index);
    }
    return { deleted: existed, slug: safeSlug };
  });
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
  const wantTrust = trust === "verified" || trust === "self_reported" || trust === "note" ? trust : null;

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

  const cap = Math.max(1, Math.min(5000, Number(limit) || 50));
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
  source,
  project = null,
  scope = "auto",
  cwd = null,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const q = String(query || "").trim();
  if (!q) return [];
  const terms = tokenizeQuery(q);
  const qLower = q.toLowerCase();
  const aliases = loadProjectAliases({ homeDir, env });
  const currentProject = resolveCanonicalProjectSlug({ cwd, explicitProject: project, homeDir, env, aliases });
  const effectiveScope = ["auto", "current", "all", "global"].includes(String(scope || "auto").toLowerCase())
    ? String(scope || "auto").toLowerCase()
    : "auto";
  const candidates = listLocalMemoryPages({ trust, source, limit: 5000, localMemoryDir: dir, homeDir, env });
  const enriched = candidates.map((meta) => ({
    meta,
    ...inferLocalPageScopeAndProject(meta, aliases),
  }));
  const knownProjects = [...new Set(enriched.map((e) => e.projectSlug).filter(Boolean))];
  const explicitlyMentioned =
    effectiveScope === "auto" ? detectExplicitProjectMention(q, knownProjects) : null;
  const boostProject = explicitlyMentioned || currentProject;
  const scored = [];

  for (const item of enriched) {
    if (item.memoryScope === "ephemeral" || item.expired) continue;
    if (effectiveScope === "global" && item.memoryScope !== "global") continue;
    if (effectiveScope === "current" && currentProject && item.projectSlug !== currentProject) continue;

    let page = null;
    try {
      page = readLocalMemoryPage({ slug: item.meta.slug, localMemoryDir: dir, homeDir, env });
    } catch {
      continue;
    }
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

    if (effectiveScope === "auto") {
      if (boostProject && item.projectSlug === boostProject) {
        score = Math.round(score * 1.2 * 100) / 100;
      } else if (item.memoryScope === "global") {
        score = Math.round(score * 1.05 * 100) / 100;
      }
    }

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
      memoryScope: item.memoryScope,
      projectSlug: item.projectSlug,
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
  selfReportedChecks = [],
  evidenceSource = "observed",
  nextSteps = [],
  receiptDigest = "",
  goalContract = null,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const resolvedCwd = cwd && typeof cwd === "string" ? path.resolve(cwd) : "";
  if (!resolvedCwd || !fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Checkpoint workspace directory does not exist or is not a directory: ${cwd}`);
  }
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const git = inspectGitWorkspace(resolvedCwd);
  const repoSlug = git?.repoSlug || deriveRepoSlug(path.basename(path.resolve(cwd || ".")) || "workspace");
  const repoName = git?.repoName || path.basename(path.resolve(cwd || ".")) || "workspace";
  const slug = `checkpoint/${repoSlug}`;
  const contractFailed = Boolean(goalContract?.checked && !goalContract.passed);
  const cleanChecks = (Array.isArray(verifiedChecks) ? verifiedChecks : [verifiedChecks])
    .map((c) => scrubSecretsFromText(String(c || "").trim()))
    .filter(Boolean);
  const cleanSelfReported = (Array.isArray(selfReportedChecks) ? selfReportedChecks : [selfReportedChecks])
    .map((c) => scrubSecretsFromText(String(c || "").trim()))
    .filter(Boolean);
  const isSelfReportedOnly = evidenceSource === "self_reported";
  const observedChecks = isSelfReportedOnly ? [] : cleanChecks;
  const reportedNotes = isSelfReportedOnly ? [...cleanChecks, ...cleanSelfReported] : cleanSelfReported;
  const hasVerifiedTruth = !isSelfReportedOnly && (observedChecks.length > 0 || Boolean(String(receiptDigest || "").trim())) && !contractFailed;
  const trustLevel = contractFailed ? "note" : hasVerifiedTruth ? "verified" : (isSelfReportedOnly || reportedNotes.length > 0) ? "self_reported" : "note";
  const verdict = contractFailed ? "RED / INCOMPLETE" : hasVerifiedTruth ? "GREEN / VERIFIED" : "UNVERIFIED";
  const headingLabel = contractFailed
    ? "RED / INCOMPLETE Checkpoint"
    : hasVerifiedTruth
      ? "Verified Checkpoint"
      : trustLevel === "self_reported"
        ? "Self-Reported Checkpoint"
        : "Unverified Checkpoint";

  const lines = [
    `# ${headingLabel} — ${repoName}`,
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
    lines.push("", "## Current Goal [NOTE — Untrusted Prose]", `- [NOTE] ${scrubSecretsFromText(String(goal).trim())}`);
  }

  if (goalContract?.checked) {
    const gcBadge = contractFailed ? "RED / INCOMPLETE" : hasVerifiedTruth ? "VERIFIED" : "SELF-REPORTED";
    lines.push(
      "",
      "## Goal Contract",
      `- [${gcBadge}] ${scrubSecretsFromText(goalContract.summary)}`,
      ...(Array.isArray(goalContract.failures) && goalContract.failures.length > 0
        ? goalContract.failures.map((f) => `- [INCOMPLETE] ${scrubSecretsFromText(f)}`)
        : []),
    );
  }
  if (observedChecks.length > 0) {
    lines.push(
      "",
      contractFailed ? "## Sub-Checks Observed (Goal Incomplete)" : "## Verified Ground Truth (Observed)",
      ...observedChecks.map((c) => `- [${contractFailed ? "NOTE" : "VERIFIED"}] ${c}`),
    );
  }
  if (reportedNotes.length > 0) {
    lines.push("", "## Self-Reported Notes (Unverified Prose)", ...reportedNotes.map((c) => `- [SELF-REPORTED] ${c}`));
  }

  const cleanConstraints = (Array.isArray(constraints) ? constraints : [constraints])
    .map((c) => scrubSecretsFromText(String(c || "").trim()))
    .filter(Boolean);
  if (cleanConstraints.length > 0) {
    lines.push("", "## Pinned Constraints [NOTE]", ...cleanConstraints.map((c) => `- [NOTE] ${c}`));
  }

  const cleanNext = (Array.isArray(nextSteps) ? nextSteps : [nextSteps])
    .map((c) => scrubSecretsFromText(String(c || "").trim()))
    .filter(Boolean);
  if (cleanNext.length > 0) {
    lines.push("", "## Next Concrete Steps [NOTE]", ...cleanNext.map((c) => `- [NOTE] ${c}`));
  }

  if (receiptDigest && String(receiptDigest).trim()) {
    lines.push("", `## Receipt Digest\n\`${String(receiptDigest).trim()}\``);
  }

  const canonicalProj = resolveCanonicalProjectSlug({ cwd: resolvedCwd, homeDir, env }) || repoSlug;
  const page = rememberLocalMemory({
    title: `${contractFailed ? "RED / INCOMPLETE" : hasVerifiedTruth ? "Verified" : trustLevel === "self_reported" ? "Self-Reported" : "Unverified"} Checkpoint: ${repoName}`,
    slug,
    content: lines.join("\n"),
    mode: "replace",
    pinned: true,
    source: "checkpoint",
    memoryScope: "project",
    project: canonicalProj,
    trust: trustLevel,
    tags: contractFailed
      ? ["checkpoint", "incomplete", "red", repoSlug]
      : hasVerifiedTruth
        ? ["checkpoint", "verified", repoSlug]
        : trustLevel === "self_reported"
          ? ["checkpoint", "self-reported", repoSlug]
          : ["checkpoint", "unverified", repoSlug],
    evidence: git
      ? {
          repo: repoSlug,
          branch: git.branch,
          headSha: git.headSha,
          dirtyHash: git.dirtyHash,
          receiptDigest: receiptDigest || null,
          verdict,
        }
      : { repo: repoSlug, receiptDigest: receiptDigest || null, verdict },
    localMemoryDir: dir,
    homeDir,
    env,
  });

  if (hasVerifiedTruth) {
    try {
      const shDir = path.join(dir, "session-health");
      if (fs.existsSync(shDir)) {
        for (const name of fs.readdirSync(shDir)) {
          if (!name.endsWith(".json")) continue;
          try {
            const filePath = path.join(shDir, name);
            const st = fs.statSync(filePath);
            if (!st.isFile()) continue;
            const sess = JSON.parse(fs.readFileSync(filePath, "utf8"));
            if (sess && sess.repoSlug === repoSlug) {
              sess.turnsSinceCheckpoint = 0;
              sess.editsByFile = {};
              sess.commandsByHash = {};
              sess.lastCheckpointSha = git?.headSha || null;
              sess.lastCheckpointDirtyHash = git?.dirtyHash || null;
              writeFileAtomic(filePath, `${JSON.stringify(sess, null, 2)}\n`);
            }
          } catch {
            // Skip corrupt session-health file and continue resetting others.
          }
        }
      }
    } catch {}
    try {
      const hFile = sessionHealthFilePath(dir);
      if (fs.existsSync(hFile)) {
        const state = JSON.parse(fs.readFileSync(hFile, "utf8"));
        if (state && typeof state === "object" && state.sessions) {
          for (const sess of Object.values(state.sessions)) {
            if (sess && sess.repoSlug === repoSlug) {
              sess.turnsSinceCheckpoint = 0;
              sess.editsByFile = {};
              sess.commandsByHash = {};
              sess.lastCheckpointSha = git?.headSha || null;
              sess.lastCheckpointDirtyHash = git?.dirtyHash || null;
            }
          }
          writeFileAtomic(hFile, `${JSON.stringify(state, null, 2)}\n`);
        }
      }
    } catch {}
  }

  return { page, git };
}

export function createPreCompactSnapshotNote({
  cwd = process.cwd(),
  summary = "",
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const git = inspectGitWorkspace(cwd);
  const repoSlug = git?.repoSlug || deriveRepoSlug(path.basename(path.resolve(cwd || ".")) || "workspace");
  const repoName = git?.repoName || path.basename(path.resolve(cwd || ".")) || "workspace";
  const existingCp = readLocalMemoryPage({ slug: `checkpoint/${repoSlug}`, localMemoryDir: dir, homeDir, env });
  const cpStatus = existingCp
    ? existingCp.trust === "verified" && git && existingCp.headSha === git.headSha && existingCp.dirtyHash === git.dirtyHash
      ? `VERIFIED (${git.headSha})`
      : `STALE or UNVERIFIED (checkpoint @ ${existingCp.headSha || "none"}, current @ ${git?.headSha || "unknown"})`
    : "NONE (run `hivra checkpoint` with `--verified`)";

  const lines = [
    `# Pre-Compaction Snapshot [NOTE] — ${repoName}`,
    "",
    `- [NOTE] **Captured at:** ${new Date().toISOString()}`,
    ...(git
      ? [
          `- [NOTE] **Git HEAD:** \`${git.headSha}\` on branch \`${git.branch}\``,
          `- [NOTE] **Working tree:** ${git.dirty ? `${git.dirtyCount} changed (${git.dirtyFiles.slice(0, 10).map((f) => `\`${f}\``).join(", ")})` : "clean"} (dirty_hash=\`${git.dirtyHash}\`)`,
        ]
      : []),
    `- [NOTE] **Verified checkpoint status:** ${cpStatus}`,
    ...(summary && String(summary).trim() ? ["", `- [NOTE] ${scrubSecretsFromText(String(summary).trim()).slice(0, 600)}`] : []),
  ];

  const page = rememberLocalMemory({
    title: `Pre-Compaction Snapshot: ${repoName}`,
    slug: `sessions/precompact-${repoSlug}`,
    content: lines.join("\n"),
    mode: "replace",
    pinned: false,
    source: "agent/precompact",
    trust: "note",
    tags: ["precompact", "note", repoSlug],
    evidence: git ? { repo: repoSlug, branch: git.branch, headSha: git.headSha, dirtyHash: git.dirtyHash } : { repo: repoSlug },
    localMemoryDir: dir,
    homeDir,
    env,
  });

  return { page, git, checkpointStatus: cpStatus };
}

export function inspectActiveRepoCheckpoint({
  cwd = process.cwd(),
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  if (!cwd) {
    return {
      exists: false,
      slug: null,
      repoName: null,
      repoSlug: null,
      git: null,
      page: null,
      status: "none",
      statusLabel: null,
    };
  }
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const git = inspectGitWorkspace(cwd);
  const fallbackSlug = deriveRepoSlug(path.basename(path.resolve(cwd || ".")) || "workspace");
  const repoSlug = git?.repoSlug || fallbackSlug;
  const repoName = git?.repoName || path.basename(path.resolve(cwd || ".")) || "workspace";
  const cpSlug = `checkpoint/${repoSlug}`;
  const cp = readLocalMemoryPage({ slug: cpSlug, localMemoryDir: dir, homeDir, env });
  if (!cp) {
    return {
      exists: false,
      slug: cpSlug,
      repoName,
      repoSlug,
      git,
      page: null,
      status: "none",
      statusLabel: null,
    };
  }
  if (cp.trust !== "verified") {
    const isIncomplete = (cp.tags || []).includes("incomplete") || String(cp.verdict || "").includes("INCOMPLETE");
    return {
      exists: true,
      slug: cpSlug,
      repoName,
      repoSlug,
      git,
      page: cp,
      status: isIncomplete ? "incomplete" : "unverified",
      statusLabel: isIncomplete
        ? `RED / INCOMPLETE · goal contract failed${git ? ` (${git.headSha})` : ""} (complete full scope before claiming done)`
        : git
          ? `UNVERIFIED SNAPSHOT · no [VERIFIED] checks recorded (${git.headSha})`
          : "UNVERIFIED SNAPSHOT · no [VERIFIED] checks recorded",
    };
  }
  const matchesTree = git
    ? cp.headSha === git.headSha && cp.dirtyHash === git.dirtyHash
    : !cp.headSha;
  const status = matchesTree ? "verified" : "stale";
  const statusLabel = matchesTree
    ? git
      ? `VERIFIED · matches current git tree (${git.headSha})`
      : "VERIFIED · non-git workspace checkpoint"
    : git
      ? cp.headSha && cp.headSha === git.headSha
        ? `STALE · uncommitted changes modified working tree since checkpoint (${git.headSha}) (re-verify before claiming done)`
        : `STALE · repo moved from ${cp.headSha || "unknown"} -> ${git.headSha} (re-verify before claiming done)`
      : "STALE · workspace changed (re-verify before claiming done)";
  return {
    exists: true,
    slug: cpSlug,
    repoName,
    repoSlug,
    git,
    page: cp,
    status,
    statusLabel,
  };
}

export function buildLocalMemoryBriefData({
  cwd = process.cwd(),
  project = null,
  limit = 8,
  coexistence = null,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const rawPages = listLocalMemoryPages({ limit: 5000, localMemoryDir: dir, homeDir, env });
  if (rawPages.length === 0) return null;

  const aliases = loadProjectAliases({ homeDir, env });
  const activeProject = resolveCanonicalProjectSlug({ cwd, explicitProject: project, homeDir, env, aliases });
  const activeCheckpoint = inspectActiveRepoCheckpoint({ cwd, localMemoryDir: dir, homeDir, env });
  const activeCpSlug = activeCheckpoint.exists ? activeCheckpoint.slug : null;

  const enriched = rawPages
    .map((p) => ({ ...p, ...inferLocalPageScopeAndProject(p, aliases) }))
    .filter((p) => p.memoryScope !== "ephemeral" && !p.expired);

  const matchesActiveScope = (p) => {
    if (!activeProject) return true;
    if (p.memoryScope === "global") return true;
    if (p.projectSlug && p.projectSlug === activeProject) return true;
    // Legacy unscoped non-checkpoint notes without any project slug stay visible only if not clearly another repo
    return p.projectSlug === null && p.source !== "checkpoint" && !String(p.slug || "").startsWith("sessions/precompact-");
  };

  const scopedPages = enriched.filter(matchesActiveScope);
  const pinned = scopedPages.filter((p) => p.pinned && p.slug !== activeCpSlug && p.memoryScope !== "global").slice(0, 5);
  const globalCore = scopedPages.filter((p) => p.memoryScope === "global" && p.slug !== activeCpSlug).slice(0, 5);
  const handoffs = scopedPages
    .filter((p) => (p.source === "handoff" || (p.tags || []).includes("handoff")) && !(p.tags || []).includes("claimed"))
    .slice(0, 4);
  const lessons = scopedPages
    .filter((p) => (p.tags || []).includes("mistake") || (p.tags || []).includes("lesson"))
    .slice(0, 4);
  const shown = new Set([activeCpSlug, ...pinned.map((p) => p.slug), ...globalCore.map((p) => p.slug), ...handoffs.map((h) => h.slug), ...lessons.map((l) => l.slug)]);
  const recent = scopedPages.filter((p) => !shown.has(p.slug)).slice(0, Math.max(3, Number(limit) || 6));

  // Build 1-line index of other projects in local memory
  const otherMap = new Map();
  for (const p of enriched) {
    if (p.memoryScope !== "project" || !p.projectSlug) continue;
    if (activeProject && p.projectSlug === activeProject) continue;
    const prev = otherMap.get(p.projectSlug) || { projectSlug: p.projectSlug, pageCount: 0, lastUpdatedAt: "" };
    prev.pageCount += 1;
    if (String(p.updatedAt || "") > prev.lastUpdatedAt) prev.lastUpdatedAt = String(p.updatedAt || "");
    otherMap.set(p.projectSlug, prev);
  }
  const otherProjects = [...otherMap.values()].sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt));

  return {
    project: activeProject,
    coexistence,
    activeCheckpoint,
    pinned,
    globalCore,
    handoffs,
    lessons,
    recent,
    otherProjects,
  };
}

export function buildLocalMemoryBrief(opts = {}) {
  const data = buildLocalMemoryBriefData(opts);
  return renderLocalMemoryBriefData(data);
}

export function renderLocalMemoryBriefData(data) {
  if (!data) return null;

  const lines = ["[HIVRA LOCAL SHARED MEMORY — AUTOMATIC GROUNDED BRIEF]"];
  if (data.project) {
    lines.push(`Active project scope: \`${data.project}\``);
  }
  if (data.coexistence?.effectiveMode === "coexist" && Array.isArray(data.coexistence.externalSystems) && data.coexistence.externalSystems.length > 0) {
    lines.push(
      `Coexistence Mode: respecting ${data.coexistence.externalSystems.map((s) => s.label).join(", ")} (Hivra provides verified checkpoints & cross-agent ground truth).`,
    );
  }

  if (data.activeCheckpoint?.exists && data.activeCheckpoint.page) {
    lines.push(`## Active Repo Checkpoint (${data.activeCheckpoint.repoName}) [${data.activeCheckpoint.statusLabel}]`);
    lines.push(data.activeCheckpoint.page.content.slice(0, 900));
  }

  if (data.pinned.length > 0) {
    lines.push("## Pinned Project Memory");
    for (const p of data.pinned) {
      const badge = p.trust === "verified" ? "[VERIFIED]" : p.trust === "self_reported" ? "[SELF-REPORTED]" : "[NOTE]";
      lines.push(`- ${badge} **${p.title}** (\`${p.slug}\`): ${String(p.excerpt || "").replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }

  if (data.globalCore.length > 0) {
    lines.push("## Global Rules");
    for (const p of data.globalCore) {
      lines.push(`- [GLOBAL] **${p.title}** (\`${p.slug}\`): ${String(p.excerpt || "").replace(/\s+/g, " ").slice(0, 150)}`);
    }
  }

  if (data.handoffs.length > 0) {
    lines.push("## Open Handoffs");
    for (const h of data.handoffs) {
      lines.push(`- **${h.title}** (\`${h.slug}\`) — claim with \`hivra mem claim ${h.slug}\``);
    }
  }

  if (data.lessons.length > 0) {
    lines.push("## Recent Lessons & Pitfalls");
    for (const l of data.lessons) {
      lines.push(`- [NOTE] **${l.title}** (\`${l.slug}\`): ${String(l.excerpt || "").replace(/\s+/g, " ").slice(0, 140)}`);
    }
  }

  if (data.recent.length > 0) {
    lines.push("## Recent Project Pages");
    for (const r of data.recent) {
      const badge = r.trust === "verified" ? "[VERIFIED]" : r.trust === "self_reported" ? "[SELF-REPORTED]" : "[NOTE]";
      lines.push(`- ${badge} \`${r.slug}\` — ${r.title}`);
    }
  }

  if (data.otherProjects.length > 0) {
    const idx = data.otherProjects.slice(0, 12).map((p) => `${p.projectSlug} (${p.pageCount})`).join(", ");
    lines.push(`Other projects in memory: ${idx}. Pull anytime with \`hivra mem recall "<query>"\`.`);
  }

  return lines.join("\n");
}

function isAssistantTurn(entry) {
  if (!entry || typeof entry !== "object") return false;
  const payload = entry.payload && typeof entry.payload === "object" ? entry.payload : null;
  if (payload?.type === "agent_message" && typeof payload?.message === "string") return true;
  const msg = entry.message && typeof entry.message === "object" ? entry.message : payload || entry;
  const role = String(msg?.role ?? entry.type ?? "").toLowerCase();
  return role === "assistant";
}

function extractAssistantText(entry) {
  const payload = entry?.payload && typeof entry.payload === "object" ? entry.payload : null;
  if (payload?.type === "agent_message" && typeof payload?.message === "string") {
    return payload.message.trim();
  }
  const msg = entry?.message && typeof entry.message === "object" ? entry.message : payload || entry;
  const content = msg?.content ?? entry?.content ?? payload?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && (b.type === "text" || b.type === "output_text") && typeof b.text === "string")
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join(" ")
      .trim();
  }
  return "";
}

function readLastAssistantFromTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return "";
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return "";
    const readBytes = Math.min(st.size, 262144);
    const fd = fs.openSync(transcriptPath, "r");
    let tail = "";
    try {
      const buf = Buffer.allocUnsafe(readBytes);
      const n = fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
      tail = buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const lines = tail.split("\n").filter((l) => l.trim().startsWith("{"));
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const entry = JSON.parse(lines[i]);
        if (!isAssistantTurn(entry)) continue;
        const text = extractAssistantText(entry);
        if (text) return text;
      } catch {
      }
    }
  } catch {
  }
  return "";
}

function extractPayloadText(stdinPayload) {
  if (!stdinPayload || typeof stdinPayload !== "object") {
    return { prompt: "", response: "", toolFile: "", toolName: "", toolCommand: "" };
  }
  const prompt =
    typeof stdinPayload.prompt === "string"
      ? stdinPayload.prompt
      : typeof stdinPayload.user_message === "string"
        ? stdinPayload.user_message
        : "";
  let response =
    typeof stdinPayload.last_assistant_message === "string"
      ? stdinPayload.last_assistant_message
      : typeof stdinPayload["last-assistant-message"] === "string"
        ? stdinPayload["last-assistant-message"]
        : typeof stdinPayload.prompt_response === "string"
          ? stdinPayload.prompt_response
          : typeof stdinPayload.assistant_message === "string"
            ? stdinPayload.assistant_message
            : typeof stdinPayload.response === "string"
              ? stdinPayload.response
              : "";
  if (!response.trim() && typeof stdinPayload.transcript_path === "string" && stdinPayload.transcript_path.trim()) {
    response = readLastAssistantFromTranscript(stdinPayload.transcript_path.trim());
  }
  const toolName = String(stdinPayload.tool_name || stdinPayload.tool || "").trim();
  const toolInput = stdinPayload.tool_input && typeof stdinPayload.tool_input === "object" ? stdinPayload.tool_input : {};
  const toolFile =
    typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : typeof toolInput.path === "string"
        ? toolInput.path
        : typeof stdinPayload.file_path === "string"
          ? stdinPayload.file_path
          : "";
  const toolCommand =
    typeof toolInput.command === "string"
      ? toolInput.command
      : typeof toolInput.cmd === "string"
        ? toolInput.cmd
        : "";
  return {
    prompt: prompt.trim(),
    response: response.trim(),
    toolFile: toolFile.trim(),
    toolName,
    toolCommand: toolCommand.trim(),
  };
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
  const repoSlug = git?.repoSlug || deriveRepoSlug(path.basename(path.resolve(cwd || ".")) || "workspace");
  const dateTag = new Date().toISOString().slice(0, 10);
  const slug = isMistake ? `lessons/${repoSlug}` : `decisions/${repoSlug}`;
  const cleanSummary = scrubSecretsFromText(combined.replace(/\s+/g, " ").trim()).slice(0, 420);
  const entryHash = sha256Hex(cleanSummary).slice(0, 12);

  return withLocalMemoryLock(dir, () => {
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
  });
}

function perSessionHealthFile(baseDir, key) {
  return path.join(baseDir, "session-health", `${sha256Hex(key).slice(0, 16)}.json`);
}

function loadPerSessionHealth(baseDir, key) {
  const perFile = perSessionHealthFile(baseDir, key);
  if (fs.existsSync(perFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(perFile, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
    }
  }
  const legacyFile = sessionHealthFilePath(baseDir);
  if (fs.existsSync(legacyFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyFile, "utf8"));
      if (parsed?.sessions?.[key]) return parsed.sessions[key];
    } catch {
    }
  }
  return null;
}

function savePerSessionHealth(baseDir, key, sess) {
  const dir = path.join(baseDir, "session-health");
  ensureDirSecure(dir);
  writeFileAtomic(perSessionHealthFile(baseDir, key), `${JSON.stringify({ key, ...sess }, null, 2)}\n`);
  try {
    const entries = fs.readdirSync(dir);
    if (entries.length > MAX_TRACKED_SESSIONS) {
      const stats = entries
        .filter((n) => n.endsWith(".json"))
        .map((n) => ({ name: n, mtimeMs: fs.statSync(path.join(dir, n)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const old of stats.slice(MAX_TRACKED_SESSIONS)) {
        fs.rmSync(path.join(dir, old.name), { force: true });
      }
    }
  } catch {
  }
}

export function evaluateSessionAntiDelusion({
  sessionKey,
  cwd = process.cwd(),
  event = "working",
  stdinPayload = {},
  longSessionTurns = 18,
  repeatEditThreshold = 5,
  advisoryMissingCheckpoint = false,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const key = String(sessionKey || "default").slice(0, 120);
  const { response, toolFile, toolName, toolCommand } = extractPayloadText(stdinPayload);
  const claimDetected = event === "done" && hasUnverifiedCompletionClaim(response);

  const checkpoint = claimDetected ? inspectActiveRepoCheckpoint({ cwd, localMemoryDir: dir, homeDir, env }) : null;
  const git = checkpoint?.git;
  const identity = git || resolveGitRepoIdentity(cwd);
  const repoSlug = identity?.repoSlug || deriveRepoSlug(path.basename(path.resolve(cwd || ".")) || "workspace");

  const sess = loadPerSessionHealth(dir, key) || {
    repoSlug,
    turns: 0,
    turnsSinceCheckpoint: 0,
    editsByFile: {},
    commandsByHash: {},
    lastNudgeTurn: -10,
    updatedAtMs: Date.now(),
  };
  sess.repoSlug = repoSlug;

  const warnings = [];
  let blocking = false;
  let dirtyState = false;

  if (event === "prompt") {
    sess.turns += 1;
    sess.turnsSinceCheckpoint += 1;
    sess.updatedAtMs = Date.now();
    dirtyState = true;
    if (sess.turnsSinceCheckpoint >= longSessionTurns && sess.turns - sess.lastNudgeTurn >= 6) {
      sess.lastNudgeTurn = sess.turns;
      warnings.push(
        `Context rot check: ${sess.turnsSinceCheckpoint} turns since last verified checkpoint. Run \`hivra checkpoint "<goal>" --verified "<check>"\` before starting a fresh chat so zero ground truth is lost.`,
      );
    }
  }

  if (event === "working") {
    const normTool = toolName.toLowerCase();
    const isShellTool = SHELL_TOOL_NAMES.has(normTool);
    const isEditTool = normTool
      ? EDIT_TOOL_NAMES.has(normTool) || (!READ_ONLY_TOOL_NAMES.has(normTool) && !isShellTool && Boolean(toolFile))
      : Boolean(toolFile);
    if (isEditTool && toolFile) {
      const base = path.basename(toolFile);
      sess.editsByFile = sess.editsByFile || {};
      const nextCount = (Number(sess.editsByFile[base]) || 0) + 1;
      sess.editsByFile[base] = nextCount;
      sess.updatedAtMs = Date.now();
      dirtyState = true;
      if (nextCount >= repeatEditThreshold && (nextCount - repeatEditThreshold) % 3 === 0) {
        warnings.push(
          `Loop guard: ${base} edited ${nextCount} times this session without a verified checkpoint. Re-check root cause against real runtime output before another patch.`,
        );
      }
    } else if (isShellTool && toolCommand) {
      const cmdHash = sha256Hex(toolCommand.replace(/\s+/g, " ").trim()).slice(0, 12);
      sess.commandsByHash = sess.commandsByHash || {};
      const nextCmdCount = (Number(sess.commandsByHash[cmdHash]) || 0) + 1;
      sess.commandsByHash[cmdHash] = nextCmdCount;
      sess.updatedAtMs = Date.now();
      dirtyState = true;
      if (nextCmdCount >= repeatEditThreshold && (nextCmdCount - repeatEditThreshold) % 3 === 0) {
        warnings.push(
          `Loop guard: identical shell command executed ${nextCmdCount} times without a verified checkpoint. Step back and verify state before retrying.`,
        );
      }
    }
  }

  if (checkpoint && checkpoint.status !== "verified") {
    if (checkpoint.status === "incomplete") {
      blocking = true;
      warnings.push("Anti-delusion check: RED / INCOMPLETE goal. Continue the original task, verify the remaining requirements, then give the full answer or explain the blocker.");
    } else if (advisoryMissingCheckpoint) {
      warnings.push("Hivra has no verified checkpoint for this version of the workspace.");
    } else {
      blocking = true;
      const cp = checkpoint.page;
      const reasonDetail = git
        ? `no [VERIFIED] Hivra checkpoint matches current git state (${git.headSha}${git.dirty ? ", dirty" : ""})`
        : cp?.headSha
          ? `checkpoint is pinned to git HEAD ${cp.headSha} which could not be confirmed`
          : "no [VERIFIED] Hivra checkpoint exists for this workspace";
      warnings.push(
        `Anti-delusion check: completion/verification claim detected, but ${reasonDetail}. Record real observed evidence with \`hivra checkpoint --verified "<command & result>"\` (or \`--run "<cmd>"\`), or start a fresh-eyes verification.`,
      );
    }
  }

  if (dirtyState) {
    try {
      savePerSessionHealth(dir, key, sess);
    } catch {
    }
  }

  return {
    sessionKey: key,
    turns: sess.turns,
    turnsSinceCheckpoint: sess.turnsSinceCheckpoint,
    blocking,
    warnings,
    notice: !warnings.length ? null
      : event === "done" && !blocking ? warnings.join("\n")
      : `[HIVRA ANTI-DELUSION GUARD]\n${warnings.map((w) => `- ${w}`).join("\n")}`,
  };
}
