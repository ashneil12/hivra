import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { stripTrailingSlashes } from "./config.mjs";
import { runMemoryCommand } from "./memory-bridge.mjs";
import { packClaudeSession, restoreClaudeSession } from "./session-adapters/claude-code.mjs";
import { packCodexSession, restoreCodexSession } from "./session-adapters/codex.mjs";
import { buildSharedMemoryHandoffPayload } from "./session-adapters/shared-memory-handoff.mjs";

const MAX_UNTRACKED_FILES = 40;
const MAX_BASELINE_FILES = 80;
const MAX_UNTRACKED_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BUNDLE_BYTES = 6 * 1024 * 1024;
const INLINE_STDIN_THRESHOLD_BYTES = 450 * 1024;
const PROXMOX_CHUNK_SIZE_BYTES = 340 * 1024;
const GVISOR_CHUNK_SIZE_BYTES = 1200;

const REMOTE_STDIN_RESTORE_ARGV = [
  "node",
  "-e",
  'const fs=require("fs"),p=JSON.parse(fs.readFileSync(0,"utf8"));eval("("+p.fn+")").apply(null,p.args)',
];

const REMOTE_STDIN_PACK_ARGV = [
  "node",
  "-e",
  '/* bundleBase64 */ const fs=require("fs"),p=JSON.parse(fs.readFileSync(0,"utf8"));eval("("+p.fn+")").apply(null,p.args)',
];

const SAFE_MOVE_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;

function assertSafeMoveId(moveId) {
  const id = String(moveId || "").trim();
  if (!SAFE_MOVE_ID_RE.test(id)) {
    throw new Error(`Invalid moveId "${moveId}": expected 4-128 alphanumeric, dash, or underscore characters.`);
  }
  return id;
}

function unquoteGitPath(rawPath) {
  let s = String(rawPath || "").trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === "\\" && i + 1 < s.length) {
        const oct = s.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(parseInt(oct, 8));
          i += 3;
          continue;
        }
        const esc = s[i + 1];
        const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '"': 34, "\\": 92 };
        if (map[esc] !== undefined) {
          bytes.push(map[esc]);
          i += 1;
          continue;
        }
      }
      for (const b of Buffer.from(s[i], "utf8")) bytes.push(b);
    }
    s = Buffer.from(bytes).toString("utf8");
  }
  if (s.startsWith("a/") || s.startsWith("b/")) s = s.slice(2);
  return s;
}

function parseDiffSectionPaths(sec) {
  const paths = [];
  const firstLine = sec.split(/\r?\n/, 1)[0] || "";
  const quotedHdr = firstLine.match(/^diff --git ("(?:[^"\\]|\\.)+"|\S+) ("(?:[^"\\]|\\.)+"|\S+)$/);
  if (quotedHdr) {
    paths.push(unquoteGitPath(quotedHdr[1]), unquoteGitPath(quotedHdr[2]));
  } else {
    const plainHdr = firstLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (plainHdr) {
      paths.push(plainHdr[1].trim(), plainHdr[2].trim());
    }
  }
  for (const m of sec.matchAll(/^(?:--- |\+\+\+ )(.+)$/gm)) {
    const raw = m[1].replace(/\t.*$/, "").trim();
    if (raw && raw !== "/dev/null") {
      paths.push(unquoteGitPath(raw));
    }
  }
  for (const m of sec.matchAll(/^(?:rename|copy) (?:from|to) (.+)$/gm)) {
    const raw = m[1].trim();
    if (raw) {
      paths.push(unquoteGitPath(raw));
    }
  }
  return [...new Set(paths.filter(Boolean))];
}

function stripSecretAndSymlinkDiffs(rawDiff, secretPredicate) {
  if (!rawDiff || !String(rawDiff).trim()) return { cleanDiff: "", excludedSecretPaths: [], hadSymlinkMode: false };
  const sections = String(rawDiff).split(/(?=^diff --git )/m);
  const kept = [];
  const excludedSecretPaths = [];
  let hadSymlinkMode = false;
  for (const sec of sections) {
    if (!sec) continue;
    const candidatePaths = parseDiffSectionPaths(sec);
    const secretHit = candidatePaths.find((p) => secretPredicate(p));
    if (secretHit) {
      if (!excludedSecretPaths.includes(secretHit)) excludedSecretPaths.push(secretHit);
      continue;
    }
    if (/^(?:(?:new file |old |new )?mode 120000|index [0-9a-f]+\.\.[0-9a-f]+ 120000)$/m.test(sec)) {
      hadSymlinkMode = true;
      continue;
    }
    kept.push(sec);
  }
  return { cleanDiff: kept.join(""), excludedSecretPaths, hadSymlinkMode };
}

function assertSafeTargetWithinRoot(rootDir, relPath) {
  const realRoot = fs.realpathSync(rootDir);
  const dest = path.resolve(rootDir, relPath);
  if (!dest.startsWith(path.resolve(rootDir) + path.sep)) return null;
  const rel = path.relative(path.resolve(rootDir), dest);
  const outside = rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../");
  if (!rel || outside || path.isAbsolute(rel)) return null;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (
    parts.some((p) => {
      let end = p.length; while (end > 0 && (p[end - 1] === "." || p[end - 1] === " ")) end -= 1; const clean = p.slice(0, end).toLowerCase();
      return clean === ".git" || /^git~\d+$/.test(clean);
    })
  ) {
    return null;
  }
  let cursor = realRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) return null;
    } catch (err) {
      if (err?.code !== "ENOENT") return null;
    }
  }
  const canonical = path.join(realRoot, ...parts);
  if (!canonical.startsWith(realRoot + path.sep)) return null;
  return canonical;
}

const SECRET_FILE_PATTERNS = [
  /^\.env$/i,
  /^\.env\..+/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.token$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.hivra\/(cli|identity)\.json$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.kube\/config$/i,
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.git[. ]*(\/|$)/i,
  /(^|\/)git~\d+[. ]*(\/|$)/i,
  /(^|\/)\.git\/credentials$/i,
  /credentials\.json$/i,
  /service-account.*\.json$/i,
];

const SKIP_DIR_PATTERNS = [
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.next(\/|$)/,
  /(^|\/)target(\/|$)/,
  /(^|\/)dist(\/|$)/,
  /(^|\/)build(\/|$)/,
  /(^|\/)\.git(\/|$)/,
];

export function isSecretPath(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  const base = path.basename(normalized);
  return SECRET_FILE_PATTERNS.some((re) => re.test(normalized) || re.test(base));
}

function isSkippedDirPath(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  return SKIP_DIR_PATTERNS.some((re) => re.test(normalized));
}

function gitExec(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

function readSafeScrubbedFile(absPath, maxBytes = MAX_UNTRACKED_FILE_BYTES, rootDir = null) {
  const lstat = fs.lstatSync(absPath);
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > maxBytes) return null;
  if (rootDir) {
    const realRoot = fs.realpathSync(rootDir);
    const realFile = fs.realpathSync(absPath);
    if (!realFile.startsWith(realRoot + path.sep)) return null;
    if (isSecretPath(path.relative(realRoot, realFile))) return null;
  }
  const buf = fs.readFileSync(absPath);
  if (buf.includes(0)) return null;
  const rawText = buf.toString("utf8");
  const cleanText = scrubSecretsFromText(rawText);
  const redacted = cleanText !== rawText ? (cleanText.match(/\[REDACTED\]/g) || []).length : 0;
  return { cleanText, redacted };
}

function walkNonGitFiles(rootDir, baseDir = rootDir, depth = 0, out = []) {
  if (depth > 4 || out.length >= MAX_BASELINE_FILES) return out;
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (out.length >= MAX_BASELINE_FILES) break;
    const full = path.join(baseDir, ent.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, "/");
    if (ent.isDirectory()) {
      if (isSkippedDirPath(rel)) continue;
      walkNonGitFiles(rootDir, full, depth + 1, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export function resolveMovesDir(homeDir = os.homedir()) {
  const dir = path.join(homeDir, ".hivra", "moves");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function resolveDelegationFilePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".hivra", "active-delegation.json");
}

export function packageWorkspace({ cwd = process.cwd() } = {}) {
  const absCwd = path.resolve(cwd);
  const isGit = Boolean(gitExec(absCwd, ["rev-parse", "--is-inside-work-tree"], { allowFail: true }).trim());
  const excludedSecretPaths = [];
  let redactedSecretMatches = 0;

  let gitHeadSha = null;
  let gitBranch = null;
  let gitRemoteUrl = null;
  let diffPatch = "";
  const untrackedFiles = [];
  const changedFiles = [];
  const headFiles = [];
  let headTotalBytes = 0;

  if (isGit) {
    const revLines = gitExec(absCwd, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], { allowFail: true })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const revHead = revLines[0] && /^[0-9a-f]{7,64}$/i.test(revLines[0]) ? revLines[0] : null;
    gitHeadSha = revHead;
    gitBranch = revHead
      ? revLines[1] || null
      : gitExec(absCwd, ["symbolic-ref", "--short", "HEAD"], { allowFail: true }).trim() || null;
    gitRemoteUrl = gitExec(absCwd, ["remote", "get-url", "origin"], { allowFail: true }).trim() || null;

    const rawDiff = gitHeadSha
      ? gitExec(absCwd, ["-c", "core.quotePath=false", "diff", "HEAD"], { allowFail: true })
      : gitExec(absCwd, ["-c", "core.quotePath=false", "diff", "--cached"], { allowFail: true });
    const filteredDiff = stripSecretAndSymlinkDiffs(rawDiff, isSecretPath);
    for (const sPath of filteredDiff.excludedSecretPaths) {
      if (!excludedSecretPaths.includes(sPath)) excludedSecretPaths.push(sPath);
    }
    diffPatch = scrubSecretsFromText(filteredDiff.cleanDiff);
    if (diffPatch !== filteredDiff.cleanDiff) {
      redactedSecretMatches += (diffPatch.match(/\[REDACTED\]/g) || []).length;
    }

    const trackedChanged = [...new Set(
      [...filteredDiff.cleanDiff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1].trim()).filter(Boolean),
    )];
    for (const f of trackedChanged) {
      if (isSecretPath(f)) {
        if (!excludedSecretPaths.includes(f)) excludedSecretPaths.push(f);
      } else {
        changedFiles.push(f);
      }
    }

    const untrackedRaw = gitExec(absCwd, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard"], { allowFail: true })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (!gitHeadSha) {
      const stagedRaw = gitExec(absCwd, ["-c", "core.quotePath=false", "diff", "--cached", "--name-only"], { allowFail: true })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const s of stagedRaw) {
        if (!untrackedRaw.includes(s)) untrackedRaw.push(s);
      }
      diffPatch = "";
    }

    for (const rel of untrackedRaw) {
      if (isSkippedDirPath(rel)) continue;
      if (isSecretPath(rel)) {
        excludedSecretPaths.push(rel);
        continue;
      }
      if (untrackedFiles.length >= MAX_UNTRACKED_FILES) break;
      const full = path.join(absCwd, rel);
      try {
        const res = readSafeScrubbedFile(full, MAX_UNTRACKED_FILE_BYTES, absCwd);
        if (!res) continue;
        redactedSecretMatches += res.redacted;
        untrackedFiles.push({ path: rel, content: res.cleanText });
        if (!changedFiles.includes(rel)) changedFiles.push(rel);
      } catch {
        // Ignore unreadable untracked file
      }
    }

    if (gitHeadSha) {
      const trackedAll = gitExec(absCwd, ["-c", "core.quotePath=false", "ls-files"], { allowFail: true })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const changedSet = new Set(trackedChanged);
      const orderedTracked = [
        ...trackedChanged.filter((r) => trackedAll.includes(r)),
        ...trackedAll.filter((r) => !changedSet.has(r)),
      ];
      for (const rel of orderedTracked) {
        if (headFiles.length >= MAX_BASELINE_FILES || headTotalBytes >= 1_500_000) break;
        if (isSkippedDirPath(rel)) continue;
        if (isSecretPath(rel)) {
          if (!excludedSecretPaths.includes(rel)) excludedSecretPaths.push(rel);
          continue;
        }
        try {
          const buf = execFileSync("git", ["show", `HEAD:${rel}`], {
            cwd: absCwd,
            timeout: 5_000,
            maxBuffer: MAX_UNTRACKED_FILE_BYTES + 1024,
            stdio: ["ignore", "pipe", "ignore"],
          });
          if (!buf || buf.length > MAX_UNTRACKED_FILE_BYTES || buf.includes(0)) continue;
          const rawText = buf.toString("utf8");
          const cleanText = scrubSecretsFromText(rawText);
          if (cleanText !== rawText) {
            redactedSecretMatches += (cleanText.match(/\[REDACTED\]/g) || []).length;
          }
          headTotalBytes += Buffer.byteLength(cleanText, "utf8");
          headFiles.push({ path: rel, content: cleanText });
        } catch {
          // Ignore file missing in HEAD
        }
      }
    }
  } else {
    for (const rel of walkNonGitFiles(absCwd)) {
      if (isSecretPath(rel)) {
        excludedSecretPaths.push(rel);
        continue;
      }
      if (untrackedFiles.length >= MAX_UNTRACKED_FILES) break;
      try {
        const res = readSafeScrubbedFile(path.join(absCwd, rel));
        if (!res) continue;
        redactedSecretMatches += res.redacted;
        untrackedFiles.push({ path: rel, content: res.cleanText });
        changedFiles.push(rel);
      } catch {
        // Ignore unreadable file
      }
    }
  }

  return {
    isGit,
    cwd: absCwd,
    repoName: path.basename(absCwd) || "workspace",
    gitHeadSha,
    gitBranch,
    gitRemoteUrl,
    diffPatch,
    headFiles,
    untrackedFiles,
    changedFiles,
    excludedSecretPaths,
    redactedSecretMatches,
  };
}

export function detectRuntimeForMove({ runtime = "auto", cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const normalized = String(runtime || "auto").toLowerCase().trim();
  if (normalized && normalized !== "auto") {
    return normalized === "claude" ? "claude-code" : normalized;
  }
  const claude = packClaudeSession({ cwd, homeDir });
  const codex = packCodexSession({ cwd, homeDir });
  if (claude && codex) {
    return (codex.mtimeMs || 0) > (claude.mtimeMs || 0) ? "codex" : "claude-code";
  }
  if (claude) return "claude-code";
  if (codex) return "codex";
  return "claude-code";
}

export function buildMoveBundle({
  moveId = crypto.randomUUID(),
  direction = "local_to_cloud",
  mode = "transfer",
  runtime = "auto",
  cwd = process.cwd(),
  remoteCwd = "/workspace",
  homeDir = os.homedir(),
  sessionId,
  workspaceStrategy = "git_patch_bundle",
  summary = "",
} = {}) {
  const resolvedRuntime = detectRuntimeForMove({ runtime, cwd, homeDir });
  const workspace = packageWorkspace({ cwd });

  let packedSession = null;
  let sessionStrategy = "shared_memory_handoff";
  if (resolvedRuntime === "claude-code" || resolvedRuntime === "claude") {
    packedSession = packClaudeSession({ cwd, remoteCwd, homeDir, sessionId });
    if (packedSession) sessionStrategy = "native_resume";
  } else if (resolvedRuntime === "codex") {
    packedSession = packCodexSession({ cwd, remoteCwd, homeDir, sessionId });
    if (packedSession) sessionStrategy = "native_resume";
  }

  const totalRedacted =
    workspace.redactedSecretMatches + (packedSession?.redactedSecretMatches || 0);

  const handoff = buildSharedMemoryHandoffPayload({
    moveId,
    runtime: resolvedRuntime,
    direction,
    gitBranch: workspace.gitBranch,
    gitHeadSha: workspace.gitHeadSha,
    changedFiles: workspace.changedFiles,
    summary,
  });

  const payloadObj = {
    version: 1,
    moveId,
    direction,
    mode,
    runtime: resolvedRuntime,
    workspace: {
      cwd: workspace.cwd,
      repoName: workspace.repoName,
      gitHeadSha: workspace.gitHeadSha,
      gitBranch: workspace.gitBranch,
      gitRemoteUrl: workspace.gitRemoteUrl,
      diffPatch: workspace.diffPatch,
      headFiles: workspace.headFiles,
      untrackedFiles: workspace.untrackedFiles,
    },
    session: packedSession,
    handoff,
  };

  const jsonPayload = JSON.stringify(payloadObj);
  const compressed = zlib.gzipSync(Buffer.from(jsonPayload, "utf8"), { level: 6 }).toString("base64");
  if (Buffer.byteLength(compressed, "utf8") > MAX_TOTAL_BUNDLE_BYTES) {
    throw new Error("Packaged move bundle exceeds 6 MiB limit; commit large files or use --sync mutagen.");
  }
  const contentSha256 = crypto.createHash("sha256").update(compressed, "utf8").digest("hex");

  const manifest = {
    move_id: moveId,
    runtime: resolvedRuntime,
    workspace_strategy: workspaceStrategy,
    session_strategy: sessionStrategy,
    git_head_sha: workspace.gitHeadSha || undefined,
    git_branch: workspace.gitBranch || undefined,
    git_remote_url: workspace.gitRemoteUrl || undefined,
    included_untracked_count: workspace.untrackedFiles.length,
    included_baseline_count: workspace.headFiles.length,
    excluded_secret_paths: workspace.excludedSecretPaths,
    redacted_secret_matches: totalRedacted,
    content_sha256: contentSha256,
    expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  };

  return {
    moveId,
    runtime: resolvedRuntime,
    workspaceStrategy,
    sessionStrategy,
    manifest,
    bundleBase64: compressed,
    handoff,
    resumeCommand: packedSession?.resumeCommand || null,
  };
}

export function unpackMoveBundle(bundleBase64) {
  const buf = zlib.gunzipSync(Buffer.from(String(bundleBase64 || ""), "base64"), {
    maxOutputLength: 32 * 1024 * 1024,
  });
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw new Error(`Invalid move bundle JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid move bundle: expected a JSON object.");
  }
  return parsed;
}

function writeJsonAtomicSecure(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function saveLocalMoveRecord(record, { homeDir = os.homedir() } = {}) {
  const safeId = assertSafeMoveId(record?.move_id);
  const dir = resolveMovesDir(homeDir);
  const filePath = path.join(dir, `${safeId}.json`);
  writeJsonAtomicSecure(filePath, record);
  return filePath;
}

export function listLocalMoveRecords({ homeDir = os.homedir() } = {}) {
  const dir = resolveMovesDir(homeDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")));
}

function _remoteRestoreRunner(rawBase64, rawRemoteCwd) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const zlib = require("zlib");
  const cp = require("child_process");

  const secretPatterns = [
    /^\.env$/i,
    /^\.env\..+/i,
    /\.pem$/i,
    /\.key$/i,
    /\.p12$/i,
    /\.pfx$/i,
    /\.token$/i,
    /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
    /(^|\/)\.ssh(\/|$)/i,
    /(^|\/)\.aws(\/|$)/i,
    /(^|\/)\.hivra\/(cli|identity)\.json$/i,
    /(^|\/)\.npmrc$/i,
    /(^|\/)\.netrc$/i,
    /(^|\/)\.kube\/config$/i,
    /(^|\/)\.docker\/config\.json$/i,
    /(^|\/)\.git[. ]*(\/|$)/i,
    /(^|\/)git~\d+[. ]*(\/|$)/i,
    /(^|\/)\.git\/credentials$/i,
    /credentials\.json$/i,
    /service-account.*\.json$/i,
  ];
  const isRemoteSecret = (rel) => {
    const norm = String(rel || "").replace(/\\/g, "/");
    const base = path.basename(norm);
    return secretPatterns.some((re) => re.test(norm) || re.test(base));
  };
  const unquoteGit = (raw) => {
    let s = String(raw || "").trim();
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      s = s.slice(1, -1);
      const bytes = [];
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === "\\" && i + 1 < s.length) {
          const oct = s.slice(i + 1, i + 4);
          if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 3; continue; }
          const esc = s[i + 1];
          const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '"': 34, "\\": 92 };
          if (map[esc] !== undefined) { bytes.push(map[esc]); i += 1; continue; }
        }
        for (const b of Buffer.from(s[i], "utf8")) bytes.push(b);
      }
      s = Buffer.from(bytes).toString("utf8");
    }
    if (s.startsWith("a/") || s.startsWith("b/")) s = s.slice(2);
    return s;
  };
  const diffSectionHasSecret = (sec) => {
    const paths = [];
    const firstLine = sec.split(/\r?\n/, 1)[0] || "";
    const qm = firstLine.match(/^diff --git ("(?:[^"\\]|\\.)+"|\S+) ("(?:[^"\\]|\\.)+"|\S+)$/);
    if (qm) paths.push(unquoteGit(qm[1]), unquoteGit(qm[2]));
    else {
      const pm = firstLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (pm) paths.push(pm[1].trim(), pm[2].trim());
    }
    for (const m of sec.matchAll(/^(?:--- |\+\+\+ )(.+)$/gm)) {
      const raw = m[1].replace(/\t.*$/, "").trim();
      if (raw && raw !== "/dev/null") paths.push(unquoteGit(raw));
    }
    for (const m of sec.matchAll(/^(?:rename|copy) (?:from|to) (.+)$/gm)) {
      const raw = m[1].trim();
      if (raw) paths.push(unquoteGit(raw));
    }
    return paths.some((p) => p && isRemoteSecret(p));
  };

  let encoded = String(rawBase64 || "").trim();
  if (encoded.startsWith("@file:")) {
    const filePath = encoded.slice(6);
    encoded = fs.readFileSync(filePath, "utf8").trim();
    try { fs.unlinkSync(filePath); } catch {}
  } else if (!encoded) {
    encoded = fs.readFileSync(0, "utf8").trim();
  }

  const data = JSON.parse(zlib.gunzipSync(Buffer.from(encoded, "base64"), { maxOutputLength: 32 * 1024 * 1024 }).toString("utf8"));
  const repoSlugRaw = String((data.workspace && data.workspace.repoName) || "workspace");
  const slugDashed = repoSlugRaw.replace(/[^A-Za-z0-9._-]+/g, "-");
  let slugStart = 0;
  let slugEnd = slugDashed.length;
  while (slugStart < slugEnd && slugDashed[slugStart] === "-") slugStart += 1;
  while (slugEnd > slugStart && slugDashed[slugEnd - 1] === "-") slugEnd -= 1;
  const repoSlug = slugDashed.slice(slugStart, slugEnd) || "workspace";

  let remoteCwd = path.resolve(rawRemoteCwd || "/workspace");
  try {
    fs.mkdirSync(remoteCwd, { recursive: true });
    fs.accessSync(remoteCwd, fs.constants.W_OK);
  } catch (err) {
    if (String(rawRemoteCwd || "/workspace") === "/workspace") {
      remoteCwd = path.join(os.homedir(), "projects", repoSlug);
      fs.mkdirSync(remoteCwd, { recursive: true });
    } else {
      throw err;
    }
  }

  const realRemoteRoot = fs.realpathSync(remoteCwd);
  const safeWriteRelFile = (relPath, content) => {
    if (!relPath || isRemoteSecret(relPath)) return;
    const dest = path.resolve(remoteCwd, relPath);
    if (!dest.startsWith(remoteCwd + path.sep)) return;
    const rel = path.relative(remoteCwd, dest);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
    const parts = rel.split(/[\\/]/).filter(Boolean);
    if (
      parts.some((p) => {
        let end = p.length; while (end > 0 && (p[end - 1] === "." || p[end - 1] === " ")) end -= 1; const clean = p.slice(0, end).toLowerCase();
        return clean === ".git" || /^git~\d+$/.test(clean);
      })
    ) {
      return;
    }
    let cursor = realRemoteRoot;
    for (const part of parts) {
      cursor = path.join(cursor, part);
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) return;
      } catch (e) {
        if (e && e.code !== "ENOENT") return;
      }
    }
    const safeDest = path.join(realRemoteRoot, ...parts);
    if (!safeDest.startsWith(realRemoteRoot + path.sep)) return;
    fs.mkdirSync(path.dirname(safeDest), { recursive: true });
    fs.writeFileSync(safeDest, String(content || ""), "utf8");
  };

  const hasGit = fs.existsSync(path.join(remoteCwd, ".git"));
  if (!hasGit && data.workspace && Array.isArray(data.workspace.headFiles) && data.workspace.headFiles.length > 0) {
    for (const f of data.workspace.headFiles) {
      if (f && f.path) safeWriteRelFile(f.path, f.content);
    }
    const branch = String(data.workspace.gitBranch || "main").replace(/[^A-Za-z0-9._/-]+/g, "") || "main";
    try {
      cp.execFileSync("git", ["init", "-b", branch], { cwd: remoteCwd, stdio: "ignore", timeout: 30_000 });
    } catch {
      cp.execFileSync("git", ["init"], { cwd: remoteCwd, stdio: "ignore", timeout: 30_000 });
    }
    cp.execFileSync("git", ["config", "user.email", "hivra-move@local.hivra"], { cwd: remoteCwd, stdio: "ignore", timeout: 30_000 });
    cp.execFileSync("git", ["config", "user.name", "Hivra Move"], { cwd: remoteCwd, stdio: "ignore", timeout: 30_000 });
    cp.execFileSync("git", ["add", "-A"], { cwd: remoteCwd, stdio: "ignore", timeout: 30_000 });
    try {
      cp.execFileSync("git", ["commit", "-m", "hivra-move-baseline"], { cwd: remoteCwd, stdio: "ignore", timeout: 30_000 });
    } catch {
      // Allow baseline when no files committed
    }
  }

  if (data.workspace && data.workspace.diffPatch && data.workspace.diffPatch.trim()) {
    if (/^(?:(?:new file |old |new )?mode 120000|index [0-9a-f]+\.\.[0-9a-f]+ 120000)$/m.test(data.workspace.diffPatch)) {
      throw new Error("Refused applying workspace patch containing symbolic link mode 120000.");
    }
    const safePatch = String(data.workspace.diffPatch)
      .split(/(?=^diff --git )/m)
      .filter((sec) => sec && !diffSectionHasSecret(sec))
      .join("");
    if (safePatch.trim()) {
    const p = path.join(os.tmpdir(), "hivra-cloud-apply-" + process.pid + "-" + require("crypto").randomBytes(8).toString("hex") + ".patch");
    fs.writeFileSync(p, safePatch, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      cp.execFileSync("git", ["apply", "--whitespace=nowarn", p], { cwd: remoteCwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
    } catch (err) {
      try {
        cp.execFileSync("git", ["apply", "--3way", "--whitespace=nowarn", p], { cwd: remoteCwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
      } catch (err2) {
        try { fs.unlinkSync(p); } catch {}
        throw new Error("Failed to apply workspace patch in " + remoteCwd + ": " + String((err2 && err2.message) || (err && err.message) || err));
      }
    }
    try { fs.unlinkSync(p); } catch {}
    }
  }

  if (data.workspace && Array.isArray(data.workspace.untrackedFiles)) {
    for (const f of data.workspace.untrackedFiles) {
      if (f && f.path) safeWriteRelFile(f.path, f.content);
    }
  }

  const remapText = (rawText) => {
    let text = String(rawText || "").split("/workspace").join(remoteCwd);
    if (data.workspace && data.workspace.cwd) {
      text = text.split(String(data.workspace.cwd)).join(remoteCwd);
    }
    return text;
  };

  if (data.session && data.session.runtime === "claude-code" && data.session.sessionId) {
    const enc = remoteCwd.replace(/[^A-Za-z0-9]/g, "-");
    const d = path.join(os.homedir(), ".claude", "projects", enc);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(d, path.basename(data.session.sessionId) + ".jsonl"), remapText(data.session.jsonl), { mode: 0o600 });
  } else if (data.session && data.session.runtime === "codex" && data.session.sessionId) {
    const sessionsRoot = path.join(os.homedir(), ".codex", "sessions");
    const rawRel = String(data.session.relPath || path.basename(data.session.sessionId) + ".jsonl").replace(/\\/g, "/").replace(/^\/+/, "");
    const safeRel = rawRel.includes("..") ? path.basename(rawRel) : rawRel;
    const outPath = path.resolve(sessionsRoot, safeRel);
    const finalPath = outPath.startsWith(sessionsRoot + path.sep) ? outPath : path.join(sessionsRoot, path.basename(safeRel));
    fs.mkdirSync(path.dirname(finalPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(finalPath, remapText(data.session.content), { mode: 0o600 });
  }
  console.log(JSON.stringify({
    restored: true,
    moveId: data.moveId,
    remoteCwd,
    runtime: data.runtime || null,
    sessionId: (data.session && data.session.sessionId) || null,
  }));
}

export function buildRemoteRestoreNodeScript(bundleBase64, remoteCwd = "/workspace") {
  return `(${_remoteRestoreRunner.toString()})(${JSON.stringify(String(bundleBase64 || ""))}, ${JSON.stringify(String(remoteCwd || "/workspace"))});`;
}

function _remotePackRunner(rawCwd, rawRuntime, rawRepoSlug) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const zlib = require("zlib");
  const cp = require("child_process");
  const crypto = require("crypto");

  const secretPatterns = [
    /^\.env$/i,
    /^\.env\..+/i,
    /\.pem$/i,
    /\.key$/i,
    /\.p12$/i,
    /\.pfx$/i,
    /\.token$/i,
    /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
    /(^|\/)\.ssh(\/|$)/i,
    /(^|\/)\.aws(\/|$)/i,
    /(^|\/)\.hivra\/(cli|identity)\.json$/i,
    /(^|\/)\.npmrc$/i,
    /(^|\/)\.netrc$/i,
    /(^|\/)\.kube\/config$/i,
    /(^|\/)\.docker\/config\.json$/i,
    /(^|\/)\.git[. ]*(\/|$)/i,
    /(^|\/)git~\d+[. ]*(\/|$)/i,
    /(^|\/)\.git\/credentials$/i,
    /credentials\.json$/i,
    /service-account.*\.json$/i,
  ];
  const isRemoteSecret = (rel) => {
    const norm = String(rel || "").replace(/\\/g, "/");
    const base = path.basename(norm);
    return secretPatterns.some((re) => re.test(norm) || re.test(base));
  };
  const unquoteGit = (raw) => {
    let s = String(raw || "").trim();
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      s = s.slice(1, -1);
      const bytes = [];
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === "\\" && i + 1 < s.length) {
          const oct = s.slice(i + 1, i + 4);
          if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 3; continue; }
          const esc = s[i + 1];
          const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '"': 34, "\\": 92 };
          if (map[esc] !== undefined) { bytes.push(map[esc]); i += 1; continue; }
        }
        for (const b of Buffer.from(s[i], "utf8")) bytes.push(b);
      }
      s = Buffer.from(bytes).toString("utf8");
    }
    if (s.startsWith("a/") || s.startsWith("b/")) s = s.slice(2);
    return s;
  };
  const diffSectionHasSecret = (sec) => {
    const paths = [];
    const firstLine = sec.split(/\r?\n/, 1)[0] || "";
    const qm = firstLine.match(/^diff --git ("(?:[^"\\]|\\.)+"|\S+) ("(?:[^"\\]|\\.)+"|\S+)$/);
    if (qm) paths.push(unquoteGit(qm[1]), unquoteGit(qm[2]));
    else {
      const pm = firstLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (pm) paths.push(pm[1].trim(), pm[2].trim());
    }
    for (const m of sec.matchAll(/^(?:--- |\+\+\+ )(.+)$/gm)) {
      const raw = m[1].replace(/\t.*$/, "").trim();
      if (raw && raw !== "/dev/null") paths.push(unquoteGit(raw));
    }
    for (const m of sec.matchAll(/^(?:rename|copy) (?:from|to) (.+)$/gm)) {
      const raw = m[1].trim();
      if (raw) paths.push(unquoteGit(raw));
    }
    return paths.some((p) => p && isRemoteSecret(p));
  };

  let cwd = path.resolve(rawCwd || "/workspace");
  if (!fs.existsSync(cwd) && String(rawCwd || "/workspace") === "/workspace") {
    const projectsRoot = path.join(os.homedir(), "projects");
    if (rawRepoSlug) {
      const slugDashed = String(rawRepoSlug).replace(/[^A-Za-z0-9._-]+/g, "-");
      let slugStart = 0;
      let slugEnd = slugDashed.length;
      while (slugStart < slugEnd && slugDashed[slugStart] === "-") slugStart += 1;
      while (slugEnd > slugStart && slugDashed[slugEnd - 1] === "-") slugEnd -= 1;
      const cleaned = slugDashed.slice(slugStart, slugEnd);
      if (cleaned && fs.existsSync(path.join(projectsRoot, cleaned))) {
        cwd = path.join(projectsRoot, cleaned);
      }
    }
    if (!fs.existsSync(cwd) && fs.existsSync(projectsRoot)) {
      const dirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (dirs.length === 1) cwd = path.join(projectsRoot, dirs[0].name);
    }
    if (!fs.existsSync(cwd) && fs.existsSync(path.join(os.homedir(), "workspace"))) {
      cwd = path.join(os.homedir(), "workspace");
    }
  }
  const runtime = rawRuntime;
  const scrub = (s) =>
    String(s || "")
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
      .replace(/\bsk[_-](?:or-v1-|ant-api\d*-|proj-|live[_-]|test[_-])?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
      .replace(/\b(?:glpat-[A-Za-z0-9_-]{16,}|whsec_[A-Za-z0-9_-]{16,}|hvra_brain_v1_[A-Za-z0-9._-]{16,})\b/g, "[REDACTED]")
      .replace(/\b(?:xoxb|xoxp|xoxa|xoxr)-[A-Za-z0-9-]{16,}\b/g, "[REDACTED]")
      .replace(/\b(?:AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|r8_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|tvly-[A-Za-z0-9_-]{16,}|(?:hvu|hvk|hvn)_[A-Za-z0-9_-]{8,}|sbp_[A-Za-z0-9]{20,})\b/g, "[REDACTED]")
      .replace(/\b((?:authorization|cookie|set-cookie)\s*:\s*)([^\r\n]+)/gi, "$1[REDACTED]")
      .replace(/([?&](?:token|access_token|api_key|apikey|secret|key)=)([^&\s"'<>]+)/gi, "$1[REDACTED]")
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "Bearer [REDACTED]")
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]*):([^\s/@]+)@/gi, "$1$2:[REDACTED]@")
      .replace(/\b((?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key|client[_-]?secret)[\t ]*[:=][\t ]*["']?)([^\s"'\x60;]{8,})/gi, "$1[REDACTED]");
  const g = (a) => {
    try {
      return cp.execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
    } catch {
      return "";
    }
  };
  const isGit = Boolean(g(["rev-parse", "--is-inside-work-tree"]).trim());
  let diffBase = "HEAD";
  if (isGit) {
    const logLines = g(["log", "--format=%H:%s", "-n", "20"]).split(/\r?\n/).filter(Boolean);
    const baseline = logLines.find((line) => line.endsWith(":hivra-move-baseline"));
    if (baseline) diffBase = baseline.split(":")[0];
  }
  const rawRemoteDiff = isGit ? g(["-c", "core.quotePath=false", "diff", diffBase]) : "";
  const filteredRemoteDiff = rawRemoteDiff
    ? rawRemoteDiff
        .split(/(?=^diff --git )/m)
        .filter((sec) => {
          if (diffSectionHasSecret(sec)) return false;
          if (/^(?:(?:new file |old |new )?mode 120000|index [0-9a-f]+\.\.[0-9a-f]+ 120000)$/m.test(sec)) return false;
          return true;
        })
        .join("")
    : "";
  const diffPatch = filteredRemoteDiff ? scrub(filteredRemoteDiff) : "";
  const gitHeadSha = isGit ? g(["rev-parse", "HEAD"]).trim() || null : null;
  const gitBranch = isGit ? g(["rev-parse", "--abbrev-ref", "HEAD"]).trim() || null : null;
  const headFiles = [];
  if (isGit) {
    const trackedAll = g(["-c", "core.quotePath=false", "ls-files", "--with-tree=" + diffBase]).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const trackedList = trackedAll.length > 0 ? trackedAll : g(["-c", "core.quotePath=false", "ls-files"]).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const changedTracked = [...new Set([...diffPatch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1].trim()).filter(Boolean))];
    const changedSet = new Set(changedTracked);
    const orderedTracked = [...changedTracked.filter((r) => trackedList.includes(r)), ...trackedList.filter((r) => !changedSet.has(r))];
    let headBytes = 0;
    for (const rel of orderedTracked) {
      if (headFiles.length >= 80 || headBytes >= 1500000) break;
      const norm = rel.replace(/\\/g, "/");
      if (/(^|\/)(node_modules|\.next|target|dist|build|\.git)(\/|$)/.test(norm) || isRemoteSecret(norm)) continue;
      try {
        const buf = cp.execFileSync("git", ["show", diffBase + ":" + rel], { cwd, maxBuffer: 132096, stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
        if (!buf || buf.length > 131072 || buf.includes(0)) continue;
        const cleanText = scrub(buf.toString("utf8"));
        headBytes += Buffer.byteLength(cleanText, "utf8");
        headFiles.push({ path: rel, content: cleanText });
      } catch {}
    }
  }
  const untrackedFiles = [];
  const candidateRels = isGit
    ? g(["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard"]).split(/\r?\n/).filter(Boolean).slice(0, 30)
    : (() => {
        const list = [];
        const walk = (d, depth) => {
          if (depth > 4 || list.length >= 30 || !fs.existsSync(d)) return;
          for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            if (list.length >= 30) break;
            const full = path.join(d, ent.name);
            const rel = path.relative(cwd, full).replace(/\\/g, "/");
            if (ent.isDirectory()) {
              if (!/(^|\/)(node_modules|\.next|target|dist|build|\.git)(\/|$)/.test(rel)) walk(full, depth + 1);
            } else if (ent.isFile()) {
              list.push(rel);
            }
          }
        };
        walk(cwd, 0);
        return list;
      })();

  if (isGit && diffBase !== "HEAD") {
    const newlyCommitted = g(["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=A", diffBase, "HEAD"]).split(/\r?\n/).filter(Boolean);
    for (const rel of newlyCommitted) {
      if (!candidateRels.includes(rel)) candidateRels.push(rel);
    }
  }

  for (const rel of candidateRels) {
    const norm = rel.replace(/\\/g, "/");
    if (/(^|\/)(node_modules|\.next|target|dist|build|\.git)(\/|$)/.test(norm)) continue;
    if (isRemoteSecret(norm)) continue;
    try {
      const full = path.join(cwd, rel);
      const ls = fs.lstatSync(full);
      if (!ls.isSymbolicLink() && ls.isFile() && ls.size <= 131072) {
        const realRoot = fs.realpathSync(cwd);
        const realFull = fs.realpathSync(full);
        if (realFull.startsWith(realRoot + path.sep)) {
          const buf = fs.readFileSync(realFull);
          if (!buf.includes(0)) untrackedFiles.push({ path: rel, content: scrub(buf.toString("utf8")) });
        }
      }
    } catch {}
  }

  const clipLines = (text, maxBytes, keepFirst) => {
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    const lines = String(text || "").split("\n");
    const first = keepFirst && lines.length > 0 ? lines[0] : "";
    const firstCost = first ? Buffer.byteLength(first, "utf8") + 1 : 0;
    const budget = Math.max(0, maxBytes - firstCost);
    const kept = [];
    let bytes = 0;
    const stopIdx = keepFirst ? 1 : 0;
    for (let i = lines.length - 1; i >= stopIdx; i -= 1) {
      const line = lines[i];
      if (!line && i === lines.length - 1) continue;
      const cost = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
      if (bytes + cost > budget && kept.length > 0) break;
      kept.unshift(line);
      bytes += cost;
      if (bytes >= budget) break;
    }
    const out = first ? [first, ...kept] : kept;
    return out.join("\n") + (String(text).endsWith("\n") ? "\n" : "");
  };

  let session = null;
  try {
    if (runtime === "codex") {
      const root = path.join(os.homedir(), ".codex", "sessions");
      const files = [];
      const walk = (d, depth) => {
        if (depth > 4 || !fs.existsSync(d)) return;
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, ent.name);
          if (ent.isDirectory()) walk(full, depth + 1);
          else if (ent.isFile() && (ent.name.endsWith(".jsonl") || ent.name.endsWith(".json"))) {
            files.push({ f: ent.name, full, rel: path.relative(root, full), m: fs.statSync(full).mtimeMs });
          }
        }
      };
      walk(root, 0);
      files.sort((a, b) => b.m - a.m);
      for (const file of files) {
        const raw = fs.readFileSync(file.full, "utf8");
        const firstNl = raw.indexOf("\n");
        const firstChunk = file.f.endsWith(".json") ? raw.slice(0, 65536) : firstNl === -1 ? raw : raw.slice(0, firstNl);
        let metaCwd = null;
        let metaId = null;
        try {
          const parsed = JSON.parse(firstChunk);
          const p = (parsed && parsed.payload) || parsed;
          if (p && typeof p.cwd === "string") metaCwd = p.cwd;
          if (p && typeof p.session_id === "string" && p.session_id.trim()) metaId = p.session_id.trim();
          else if (p && typeof p.id === "string" && p.id.trim()) metaId = p.id.trim();
        } catch {}
        const matches = metaCwd
          ? path.resolve(metaCwd) === cwd
          : firstChunk.includes('"' + cwd + '"');
        if (matches) {
          const clipped = clipLines(scrub(raw).split(cwd).join("/workspace"), 1048576, true);
          const uuidMatch = file.f.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
          session = {
            runtime: "codex",
            sessionId: metaId || (uuidMatch ? uuidMatch[0] : file.f.replace(/\.jsonl$|\.json$/, "")),
            relPath: file.rel,
            content: clipped,
          };
          break;
        }
      }
    } else {
      const candidates = [
        path.join(os.homedir(), ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-")),
        path.join(os.homedir(), ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-").replace(/-+/g, "-")),
      ];
      for (const dir of candidates) {
        if (!fs.existsSync(dir)) continue;
        const files = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => ({ f, full: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
          .sort((a, b) => b.m - a.m);
        if (files[0]) {
          const raw = clipLines(scrub(fs.readFileSync(files[0].full, "utf8")).split(cwd).join("/workspace"), 1048576, false);
          session = {
            runtime: "claude-code",
            sessionId: files[0].f.replace(/\.jsonl$/, ""),
            jsonl: raw,
          };
          break;
        }
      }
    }
  } catch {
    // ignore missing/corrupt local session dir
  }
  const payload = {
    version: 1,
    moveId: crypto.randomUUID(),
    direction: "cloud_to_local",
    mode: "transfer",
    runtime,
    workspace: { cwd, repoName: path.basename(cwd), gitHeadSha, gitBranch, diffPatch, headFiles, untrackedFiles },
    session,
  };
  const b64 = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8")).toString("base64");
  console.log(JSON.stringify({ ok: true, bundleBase64: b64, remoteCwd: cwd }));
}

export function buildRemotePackNodeScript(remoteCwd = "/workspace", runtime = "claude-code") {
  return `(${_remotePackRunner.toString()})(${JSON.stringify(String(remoteCwd || "/workspace"))}, ${JSON.stringify(String(runtime || "claude-code"))});`;
}

function isGvisorComputer(computer) {
  const substrate = String(computer?.substrate || computer?.computer_substrate || "");
  return (
    substrate === "gvisor" ||
    substrate === "isolated-sandbox" ||
    computer?.type === "linux-terminal" ||
    computer?.computerProfile === "linux-terminal"
  );
}

function isRunnableComputer(computer) {
  if (!computer || computer.status !== "running") return false;
  return computer.execSupported !== false;
}

async function waitForComputerReady(hubClient, computerId, { timeoutMs = 300_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "provisioning";
  while (Date.now() < deadline) {
    if (typeof hubClient.inspectCloudComputer === "function") {
      try {
        const info = await hubClient.inspectCloudComputer(computerId);
        const comp = info?.computer || info?.agent || info;
        if (comp?.status) lastStatus = String(comp.status);
        if (comp?.status === "error" || comp?.status === "deleted") {
          throw new Error(`Cloud computer ${computerId} entered status "${comp.status}" while booting.`);
        }
        if (comp?.status === "running") {
          if (comp?.execSupported === false) {
            throw new Error(`Cloud computer ${computerId} finished booting but does not support remote exec.`);
          }
          return comp;
        }
      } catch (err) {
        if ([400, 401, 403, 404].includes(err?.status) || /entered status|does not support/i.test(String(err?.message || ""))) {
          throw err;
        }
      }
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`Timed out waiting for cloud computer ${computerId} to reach running state (last status: ${lastStatus}).`);
}

async function resolveOrLaunchMoveComputer(
  hubClient,
  {
    computerId = "auto",
    runtime = "claude-code",
    autoLaunch = false,
    repoName = "workspace",
    cpu = 1,
    ram = 2,
    waitMs = 300_000,
  } = {},
) {
  if (!hubClient) return { computerId, computer: null };

  const needsCodingAgentVm = runtime === "claude-code" || runtime === "codex" || runtime === "claude";

  if (computerId && computerId !== "auto") {
    if (typeof hubClient.resolveCloudComputer === "function") {
      const matched = await hubClient.resolveCloudComputer(computerId);
      if (matched?.status === "provisioning") {
        const ready = await waitForComputerReady(hubClient, matched.id, { timeoutMs: waitMs });
        if (needsCodingAgentVm && isGvisorComputer(ready)) {
          throw new Error(
            `Cloud computer "${ready.name || ready.id}" is a lightweight isolated Linux sandbox without Node/Git/Claude/Codex. Pick a coding-agent cloud computer or use --launch.`,
          );
        }
        return { computerId: String(ready?.id || matched.id), computer: ready || matched };
      }
      if (matched && matched.status && matched.status !== "running") {
        throw new Error(`Cloud computer "${matched.name || matched.id}" is ${matched.status}. Start it before moving a session to it.`);
      }
      if (matched && matched.execSupported === false) {
        throw new Error(`Cloud computer "${matched.name || matched.id}" does not support remote exec yet.`);
      }
      if (needsCodingAgentVm && isGvisorComputer(matched)) {
        throw new Error(
          `Cloud computer "${matched.name || matched.id}" is a lightweight isolated Linux sandbox without Node/Git/Claude/Codex. Pick a coding-agent cloud computer or use --launch.`,
        );
      }
      return { computerId: String(matched?.id || computerId), computer: matched || null };
    }
    return { computerId, computer: null };
  }

  const list = typeof hubClient.listComputers === "function" ? await hubClient.listComputers() : [];
  const running = (Array.isArray(list) ? list : []).filter(
    (c) => isRunnableComputer(c) && (!needsCodingAgentVm || !isGvisorComputer(c)),
  );
  const preferred =
    running.find((c) => String(c.type || "").toLowerCase().includes(runtime === "codex" ? "codex" : "claude")) ||
    running[0];
  if (preferred?.id) {
    return { computerId: String(preferred.id), computer: preferred };
  }

  if (autoLaunch && typeof hubClient.launchCloudComputer === "function") {
    const cleanSlug =
      trimBoundaryHyphens(
        String(repoName || "session")
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-"),
      ).slice(0, 24) || "session";
    const launchType = runtime === "codex" ? "codex" : "claude-code";
    const launched = await hubClient.launchCloudComputer({
      name: `move-${cleanSlug}-${Date.now().toString(36).slice(-4)}`,
      type: launchType,
      cpu: Number(cpu || 1),
      ram: Number(ram || 2),
      browser: false,
    });
    const launchedComp = launched?.computer || launched?.agent || launched;
    const id = launchedComp?.id || launched?.computerId || launched?.id;
    if (!id) {
      throw new Error("Cloud computer launch did not return a computer ID.");
    }
    const ready =
      launchedComp?.status === "running" && launchedComp?.execSupported !== false
        ? launchedComp
        : await waitForComputerReady(hubClient, String(id), { timeoutMs: waitMs });
    return { computerId: String(id), computer: ready };
  }

  throw new Error(
    "No running coding-agent Hivra Cloud computer is available. Re-run with `--launch` to provision one automatically, or specify `--computer <name-or-id>`.",
  );
}

function shellQuote(value) {
  return `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;
}

function isRetryableExecError(err) {
  const status = err?.status;
  const msg = String(err?.message || "").toLowerCase();
  return status === 503 || status === 429 || msg.includes("guest agent did not answer") || msg.includes("guest_unreachable");
}

function assertExecSucceeded(execRes, contextLabel = "Cloud command") {
  const r = execRes?.result ?? execRes ?? {};
  if (typeof r.exitCode === "number" && r.exitCode !== 0) {
    const detail = String(r.stderr || r.stdout || "").trim().slice(0, 400);
    throw new Error(`${contextLabel} failed with exitCode=${r.exitCode}${detail ? `: ${detail}` : ""}`);
  }
  return r;
}

async function execCloudWithRetry(hubClient, computerId, payload, { attempts = 5 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await hubClient.execOnCloudComputer(computerId, payload);
    } catch (err) {
      lastErr = err;
      if (i + 1 >= attempts || !isRetryableExecError(err)) throw err;
      const delayMs = err?.status === 429 ? Math.min(20_000, 3_000 * (i + 2)) : 3_000;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

async function transferAndRestoreBundle(hubClient, computerId, computer, built, remoteCwd) {
  const substrate = String(computer?.substrate || computer?.computer_substrate || "proxmox-kvm");
  const isGvisor = substrate === "gvisor" || substrate === "isolated-sandbox";
  const b64 = String(built.bundleBase64 || "");
  const fnSrc = _remoteRestoreRunner.toString();

  let execRes;
  const singlePayload = JSON.stringify({ fn: fnSrc, args: [b64, remoteCwd] });
  if (!isGvisor && Buffer.byteLength(singlePayload, "utf8") <= INLINE_STDIN_THRESHOLD_BYTES) {
    execRes = await execCloudWithRetry(hubClient, computerId, {
      argv: REMOTE_STDIN_RESTORE_ARGV,
      stdin: singlePayload,
      timeoutSeconds: 60,
      timeoutMs: 90_000,
    });
  } else {
    const chunkSize = isGvisor ? GVISOR_CHUNK_SIZE_BYTES : PROXMOX_CHUNK_SIZE_BYTES;
    const chunkFiles = [];
    const mergedFile = `/tmp/hivra-bundle-${built.moveId}.b64`;
    const cleanupRemoteTempFiles = async () => {
      const toRemove = [...chunkFiles, mergedFile].map(shellQuote).join(" ");
      if (!toRemove) return;
      await execCloudWithRetry(hubClient, computerId, {
        argv: ["/bin/bash", "-lc", `rm -f ${toRemove}`],
        timeoutSeconds: 15,
      }).catch(() => {});
    };
    try {
      for (let offset = 0, idx = 0; offset < b64.length; offset += chunkSize, idx += 1) {
        const chunkFile = `/tmp/hivra-c-${built.moveId}-${idx}.b64`;
        chunkFiles.push(chunkFile);
        const chunkRes = await execCloudWithRetry(hubClient, computerId, {
          argv: ["/bin/bash", "-lc", `umask 077 && cat > ${shellQuote(chunkFile)}`],
          stdin: b64.slice(offset, offset + chunkSize),
          timeoutSeconds: 30,
        });
        assertExecSucceeded(chunkRes, `Upload bundle chunk ${idx}`);
      }
      const quotedChunks = chunkFiles.map(shellQuote).join(" ");
      const mergeRes = await execCloudWithRetry(hubClient, computerId, {
        argv: ["/bin/bash", "-lc", `umask 077 && cat ${quotedChunks} > ${shellQuote(mergedFile)} && rm -f ${quotedChunks}`],
        timeoutSeconds: 30,
      });
      assertExecSucceeded(mergeRes, "Assemble uploaded bundle");

      const runnerPayload = JSON.stringify({ fn: fnSrc, args: [`@file:${mergedFile}`, remoteCwd] });
      execRes = await execCloudWithRetry(hubClient, computerId, {
        argv: REMOTE_STDIN_RESTORE_ARGV,
        stdin: runnerPayload,
        timeoutSeconds: 60,
        timeoutMs: 90_000,
      });
    } catch (uploadErr) {
      await cleanupRemoteTempFiles();
      throw uploadErr;
    }
  }

  const r = assertExecSucceeded(execRes, "Cloud workspace restore");
  const rawOut = String(r.stdout || "").trim();
  const lastLine = rawOut.split(/\r?\n/).filter(Boolean).pop() || "";
  let parsed = null;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new Error(`Cloud workspace restore returned unreadable output: ${rawOut.slice(0, 300)}`);
  }
  if (!parsed || parsed.restored !== true) {
    throw new Error(`Cloud workspace restore did not confirm completion: ${rawOut.slice(0, 300)}`);
  }
  return {
    remoteCwd: typeof parsed.remoteCwd === "string" && parsed.remoteCwd ? parsed.remoteCwd : remoteCwd,
    sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
  };
}

function validatePreviewPort(rawPort) {
  if (rawPort === undefined) return undefined;
  const num = Number(rawPort);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid preview port "${rawPort}". Specify an integer between 1 and 65535.`);
  }
  return num;
}

function trimBoundaryHyphens(value) {
  const s = String(value || "");
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === "-") start += 1;
  while (end > start && s[end - 1] === "-") end -= 1;
  return s.slice(start, end);
}

function sanitizePreviewSlug(rawSlug, fallback = "cloud-preview") {
  const clean = trimBoundaryHyphens(
    String(rawSlug || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-"),
  ).slice(0, 47);
  if (clean.length >= 2) return clean;
  return fallback;
}

async function setupCloudExecutionSurfaces(
  hubClient,
  computerId,
  {
    actualRemoteCwd,
    runtime,
    sessionId,
    prompt,
    port,
    devCmd,
    previewSlug,
    repoName,
  },
) {
  let agentSessionStarted = false;
  let devServerStarted = false;
  let preview = null;
  const warnings = [];

  const validPort = validatePreviewPort(port);
  const shouldStartTmuxSession = Boolean(prompt || sessionId || (devCmd && String(devCmd).trim()));
  if (shouldStartTmuxSession && typeof hubClient.execOnCloudComputer === "function") {
    const startLines = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
      `cd ${shellQuote(actualRemoteCwd)}`,
    ];

    const safeSess = sessionId ? shellQuote(sessionId) : "";
    const safePrompt = prompt ? shellQuote(prompt) : "";
    const binVar = runtime === "codex"
      ? 'BIN="${CODEX_BIN:-$HOME/.npm-global/bin/codex}"; [ -x "$BIN" ] || BIN="$(command -v codex || true)"'
      : 'BIN="${CLAUDE_BIN:-/usr/bin/claude}"; [ -x "$BIN" ] || BIN="$(command -v claude || true)"';
    const cliArgs = runtime === "codex"
      ? [safeSess ? `resume ${safeSess}` : "", safePrompt].filter(Boolean).join(" ")
      : [safeSess ? `--resume ${safeSess}` : "", safePrompt].filter(Boolean).join(" ");
    const idleNotice = shellQuote(`\n[Session idle in ${actualRemoteCwd}]`);
    const agentLaunchExpr = `${binVar}; cd ${shellQuote(actualRemoteCwd)}; if [ -n "$BIN" ] && [ -x "$BIN" ]; then "$BIN" ${cliArgs}; fi; printf '%s\\n' ${idleNotice}; exec /bin/bash -l`;

    startLines.push(
      "tmux -L hivra-agent kill-session -t agent-1 >/dev/null 2>&1 || true",
      `tmux -L hivra-agent -f /dev/null start-server \\; set-option -g status off \\; set-option -g mouse on \\; set-option -g escape-time 10 \\; set-option -g history-limit 50000 \\; new-session -d -s agent-1 -c ${shellQuote(actualRemoteCwd)} /bin/bash -lc ${shellQuote(agentLaunchExpr)} >/dev/null 2>&1 || true`,
      'if tmux -L hivra-agent has-session -t agent-1 >/dev/null 2>&1; then echo "HIVRA_AGENT_SESSION_OK"; fi',
    );

    if (devCmd && String(devCmd).trim()) {
      const cleanPort = validPort || 3000;
      const logFile = `/tmp/hivra-preview-${cleanPort}.log`;
      const devLaunch = `cd ${shellQuote(actualRemoteCwd)} && (${devCmd}) >> ${shellQuote(logFile)} 2>&1`;
      startLines.push(
        `tmux -L hivra-box kill-session -t preview-${cleanPort} >/dev/null 2>&1 || true`,
        `if ! tmux -L hivra-box -f /dev/null start-server \\; set-option -g status off \\; new-session -d -s preview-${cleanPort} -c ${shellQuote(actualRemoteCwd)} /bin/bash -lc ${shellQuote(devLaunch)} >/dev/null 2>&1; then setsid /bin/bash -lc ${shellQuote(devLaunch)} >/dev/null 2>&1 </dev/null & fi`,
      );
      if (validPort) {
        startLines.push(
          `for _ in $(seq 1 24); do if python3 -c "import socket; s=socket.socket(); s.settimeout(0.5); s.connect(('127.0.0.1', ${cleanPort})); s.close()" 2>/dev/null; then echo "HIVRA_DEV_SERVER_OK"; break; fi; sleep 0.25; done`,
        );
      } else {
        startLines.push(`echo "HIVRA_DEV_SERVER_OK"`);
      }
    }

    try {
      const res = await execCloudWithRetry(hubClient, computerId, {
        argv: ["/bin/bash", "-lc", startLines.join("\n")],
        timeoutSeconds: 30,
      }, { attempts: 2 });
      const out = String(res?.result?.stdout || res?.stdout || "");
      agentSessionStarted = out.includes("HIVRA_AGENT_SESSION_OK") || out.includes("HIVRA_CLOUD_SURFACES_OK");
      devServerStarted = Boolean(devCmd && String(devCmd).trim()) && (out.includes("HIVRA_DEV_SERVER_OK") || out.includes("HIVRA_CLOUD_SURFACES_OK"));
      if (devCmd && !devServerStarted) {
        warnings.push(`Dev server command started but port ${validPort || 3000} did not accept loopback connections within 6s.`);
      }
    } catch (err) {
      warnings.push(`Could not start remote tmux session/dev server: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (validPort && typeof hubClient.createFleetPreview === "function") {
    const slug = sanitizePreviewSlug(previewSlug || `${repoName || "app"}-${validPort}`, `app-${validPort}`);
    const label = `${repoName || "Cloud App"} (:${validPort})`.slice(0, 80);
    const baseUrl = stripTrailingSlashes(String(hubClient.url || hubClient.baseUrl || ""));
    try {
      const existingList = typeof hubClient.listFleetPreviews === "function"
        ? await hubClient.listFleetPreviews().catch(() => [])
        : [];
      const existing = Array.isArray(existingList)
        ? existingList.find((p) => p?.slug === slug || (p?.computerId === computerId && Number(p?.targetPort) === validPort))
        : null;
      const createdOrUpdated = existing?.id && typeof hubClient.updateFleetPreview === "function"
        ? await hubClient.updateFleetPreview(existing.id, {
            computerId,
            label,
            targetPort: validPort,
            enabled: true,
          })
        : await hubClient.createFleetPreview({
            computerId,
            label,
            slug,
            targetPort: validPort,
            accessMode: "owner-only",
          });
      if (createdOrUpdated?.proxyPath) {
        preview = {
          ...createdOrUpdated,
          previewUrl: baseUrl ? `${baseUrl}${createdOrUpdated.proxyPath}` : createdOrUpdated.proxyPath,
        };
      }
    } catch (err) {
      warnings.push(`Could not configure Private Preview Link for port ${validPort}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { agentSessionStarted, devServerStarted, preview, warnings };
}

export async function moveToCloud({
  hubClient = null,
  computerId = "auto",
  mode = "transfer",
  runtime = "auto",
  sync = "git",
  cwd = process.cwd(),
  remoteCwd = "/workspace",
  homeDir = os.homedir(),
  sessionId,
  summary = "",
  dryRun = false,
  autoLaunch = false,
  cpu = 1,
  ram = 2,
  prompt = "",
  port,
  devCmd = "",
  previewSlug = "",
  noStartSession = false,
  brainStateDir,
} = {}) {
  const validPort = validatePreviewPort(port);
  const workspaceStrategy = sync === "mutagen" ? "mutagen_sync" : "git_patch_bundle";
  const built = buildMoveBundle({
    direction: "local_to_cloud",
    mode,
    runtime,
    cwd,
    remoteCwd,
    homeDir,
    sessionId,
    workspaceStrategy,
    summary,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode,
      direction: "local_to_cloud",
      target_computer_id: computerId,
      manifest: built.manifest,
      resume_command: built.resumeCommand,
    };
  }

  const repoName = path.basename(path.resolve(cwd));
  const { computerId: resolvedComputerId, computer: resolvedComputer } = await resolveOrLaunchMoveComputer(hubClient, {
    computerId,
    runtime: built.runtime,
    autoLaunch,
    repoName,
    cpu,
    ram,
  });

  // Mode B: Stay-in-App Cloud Delegation
  if (mode === "delegate") {
    const delegationPath = resolveDelegationFilePath(homeDir);
    const delegationRecord = {
      move_id: built.moveId,
      mode: "delegate",
      target_computer_id: resolvedComputerId,
      local_workspace_path: path.resolve(cwd),
      remote_workspace_path: remoteCwd,
      workspace_strategy: workspaceStrategy,
      runtime: built.runtime,
      activated_at: new Date().toISOString(),
    };
    writeJsonAtomicSecure(delegationPath, delegationRecord);

    if (hubClient) {
      await hubClient
        .createSessionMove({
          move_id: built.moveId,
          direction: "local_to_cloud",
          mode: "delegate",
          runtime: built.runtime,
          target_computer_id: resolvedComputerId,
          workspace_strategy: workspaceStrategy,
          session_strategy: built.sessionStrategy,
          manifest: built.manifest,
        })
        .catch(() => {});
    }

    const op = {
      move_id: built.moveId,
      direction: "local_to_cloud",
      mode: "delegate",
      runtime: built.runtime,
      target_computer_id: resolvedComputerId,
      local_workspace_path: path.resolve(cwd),
      remote_workspace_path: remoteCwd,
      manifest: built.manifest,
      state: "active",
      delegation_path: delegationPath,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    saveLocalMoveRecord(op, { homeDir });
    return { ok: true, operation: op };
  }

  // Mode A: Full Session Transfer

  let actualRemoteCwd = remoteCwd;
  let restoredSessionId = built.resumeCommand?.split(/\s+/).pop() || null;
  let remoteMove = null;
  let remoteRestored = false;
  let surfaces = { agentSessionStarted: false, devServerStarted: false, preview: null, warnings: [] };

  if (hubClient) {
    remoteMove = await hubClient.createSessionMove({
      move_id: built.moveId,
      direction: "local_to_cloud",
      mode: "transfer",
      runtime: built.runtime,
      target_computer_id: resolvedComputerId,
      workspace_strategy: workspaceStrategy,
      session_strategy: built.sessionStrategy,
      manifest: {
        ...built.manifest,
        remote_cwd: remoteCwd,
      },
      bundle: built.bundleBase64,
    });

    if (
      resolvedComputerId &&
      resolvedComputerId !== "auto" &&
      typeof hubClient.execOnCloudComputer === "function"
    ) {
      let restoredInfo;
      try {
        restoredInfo = await transferAndRestoreBundle(
          hubClient,
          resolvedComputerId,
          resolvedComputer,
          built,
          remoteCwd,
        );
      } catch (restoreErr) {
        if (typeof hubClient.updateSessionMove === "function") {
          await hubClient
            .updateSessionMove(built.moveId, {
              state: "failed",
              error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
            })
            .catch(() => {});
        }
        throw restoreErr;
      }
      actualRemoteCwd = restoredInfo.remoteCwd || remoteCwd;
      if (restoredInfo.sessionId) restoredSessionId = restoredInfo.sessionId;
      remoteRestored = true;

      if (!noStartSession) {
        surfaces = await setupCloudExecutionSurfaces(hubClient, resolvedComputerId, {
          actualRemoteCwd,
          runtime: built.runtime,
          sessionId: restoredSessionId,
          prompt,
          port: validPort,
          devCmd,
          previewSlug,
          repoName,
        });
      }

      if (typeof hubClient.updateSessionMove === "function") {
        await hubClient
          .updateSessionMove(built.moveId, {
            state: "active",
            resume_command: built.resumeCommand || `hivra attach ${resolvedComputerId}`,
            purge_bundle: true,
          })
          .catch(() => {});
      }
    }
  }

  const effectiveBrainDir =
    brainStateDir || (homeDir ? path.join(homeDir, ".config", "hivra", "brain-link") : undefined);
  await runMemoryCommand(
    "handoff",
    [built.handoff.title],
    {
      slug: built.handoff.slug,
      body: built.handoff.body_md,
      status: "open",
      from: built.runtime,
      ...(built.handoff.memory_scope ? { "memory-scope": built.handoff.memory_scope } : {}),
    },
    { brainStateDir: effectiveBrainDir, homeDir },
  ).catch(() => {});

  const hubBaseUrl = stripTrailingSlashes(String(hubClient?.url || hubClient?.baseUrl || ""));
  const dashboardPath =
    resolvedComputer?.dashboardPath ||
    (resolvedComputerId && resolvedComputerId !== "auto" ? `/dashboard/agent/${resolvedComputerId}` : null);
  const dashboardUrl = dashboardPath && hubBaseUrl ? `${hubBaseUrl}${dashboardPath}?tab=terminal` : dashboardPath;

  const resumeCmd =
    built.resumeCommand ||
    (resolvedComputerId && resolvedComputerId !== "auto"
      ? `hivra attach ${resolvedComputerId}`
      : "hivra attach");

  const op = {
    move_id: built.moveId,
    direction: "local_to_cloud",
    mode: "transfer",
    runtime: built.runtime,
    target_computer_id: resolvedComputerId,
    local_workspace_path: path.resolve(cwd),
    remote_workspace_path: actualRemoteCwd,
    session_id: restoredSessionId,
    manifest: {
      ...built.manifest,
      remote_cwd: actualRemoteCwd,
    },
    state: remoteRestored || !remoteMove ? "active" : "transferring_session",
    remote_restored: remoteRestored,
    agent_session_started: surfaces.agentSessionStarted,
    dev_server_started: surfaces.devServerStarted,
    preview: surfaces.preview,
    ...(surfaces.warnings.length > 0 ? { warnings: surfaces.warnings } : {}),
    dashboard_url: dashboardUrl,
    resume_command: resumeCmd,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  saveLocalMoveRecord(op, { homeDir });
  return {
    ok: true,
    operation: op,
    remoteMove,
    preview: surfaces.preview,
    dashboardUrl,
    ...(surfaces.warnings.length > 0 ? { warnings: surfaces.warnings } : {}),
  };
}

/**
 * Safely applies a cloud move bundle back onto the local machine (SM-M8).
 * Never overwrites a dirty working tree: records rollback_ref and creates a
 * dedicated branch `hivra/cloud-<short-id>` by default.
 */
export function applyCloudBundleLocally({
  bundleBase64,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  applyMode = "branch",
  sourceCwd = "/workspace",
} = {}) {
  const absCwd = path.resolve(cwd);
  const unpacked = unpackMoveBundle(bundleBase64);
  const safeMoveId = unpacked.moveId ? assertSafeMoveId(unpacked.moveId) : crypto.randomUUID();
  const shortId = safeMoveId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || crypto.randomBytes(4).toString("hex");
  const isGitRepo = Boolean(gitExec(absCwd, ["rev-parse", "--is-inside-work-tree"], { allowFail: true }).trim());
  const originalBranch = isGitRepo ? gitExec(absCwd, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true }).trim() : "";
  const originalHead = isGitRepo ? gitExec(absCwd, ["rev-parse", "HEAD"], { allowFail: true }).trim() : "";
  const dirtyStatus = isGitRepo ? gitExec(absCwd, ["status", "--porcelain"], { allowFail: true }).trim() : "";

  if (dirtyStatus && applyMode !== "branch") {
    throw new Error(
      "Local working tree has uncommitted changes. Refusing to overwrite; re-run with --apply branch (default) to pull safely onto a new branch.",
    );
  }

  const incomingPatch = unpacked.workspace?.diffPatch && unpacked.workspace.diffPatch.trim() ? unpacked.workspace.diffPatch : "";
  if (incomingPatch && !isGitRepo) {
    throw new Error("Cannot apply git diff patch to a non-git local directory.");
  }
  if (incomingPatch && /^(?:(?:new file |old |new )?mode 120000|index [0-9a-f]+\.\.[0-9a-f]+ 120000)$/m.test(incomingPatch)) {
    throw new Error("Refused applying cloud bundle patch containing symbolic link mode 120000.");
  }
  const filteredIncoming = incomingPatch ? stripSecretAndSymlinkDiffs(incomingPatch, isSecretPath) : { cleanDiff: "" };
  const rawPatch = filteredIncoming.cleanDiff.trim() ? filteredIncoming.cleanDiff : "";

  let rollbackRef = originalBranch && originalBranch !== "HEAD" ? originalBranch : originalHead;
  let targetBranch = originalBranch;
  let createdBranch = null;
  let stashCreated = false;
  const stashLabel = `hivra-move-rollback-${shortId}`;

  const restoreOnFailure = () => {
    if (!isGitRepo) return;
    try {
      gitExec(absCwd, ["reset", "--hard", "HEAD"], { allowFail: true });
      gitExec(absCwd, ["clean", "-fd"], { allowFail: true });
      if (rollbackRef && !String(rollbackRef).startsWith("-")) {
        gitExec(absCwd, ["checkout", rollbackRef], { allowFail: true });
      }
      if (createdBranch && createdBranch !== rollbackRef && !String(createdBranch).startsWith("-")) {
        gitExec(absCwd, ["branch", "-D", createdBranch], { allowFail: true });
      }
      if (stashCreated) {
        const list = gitExec(absCwd, ["stash", "list"], { allowFail: true });
        const line = list.split(/\r?\n/).find((l) => l.includes(stashLabel));
        if (line) {
          const ref = line.split(":")[0].trim();
          gitExec(absCwd, ["stash", "pop", ref], { allowFail: true });
        }
      }
    } catch {
      // Best-effort cleanup on failure
    }
  };

  if (isGitRepo && dirtyStatus) {
    gitExec(absCwd, ["stash", "push", "-u", "-m", stashLabel]);
    stashCreated = true;
  }

  try {
    if (isGitRepo && applyMode === "branch") {
      targetBranch = `hivra/cloud-${shortId}`;
      gitExec(absCwd, ["checkout", "-B", targetBranch]);
      createdBranch = targetBranch;
    }

    if (rawPatch) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-move-"));
      try { fs.chmodSync(tmpDir, 0o700); } catch {}
      const tmpPatch = path.join(tmpDir, `move-${shortId}.patch`);
      try {
        fs.writeFileSync(tmpPatch, rawPatch, { encoding: "utf8", mode: 0o600, flag: "wx" });
        gitExec(absCwd, ["apply", "--whitespace=nowarn", tmpPatch]);
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup error
        }
      }
    }

    if (Array.isArray(unpacked.workspace?.untrackedFiles)) {
      for (const file of unpacked.workspace.untrackedFiles) {
        if (!file?.path || isSecretPath(file.path)) continue;
        const safeDest = assertSafeTargetWithinRoot(absCwd, file.path);
        if (!safeDest) continue;
        fs.mkdirSync(path.dirname(safeDest), { recursive: true });
        fs.writeFileSync(safeDest, String(file.content ?? ""), "utf8");
      }
    }

    const effectiveSourceCwd = unpacked.workspace?.cwd || sourceCwd || "/workspace";
    let restoredSession = null;
    if (unpacked.session?.runtime === "claude-code") {
      restoredSession = restoreClaudeSession({
        packed: unpacked.session,
        targetCwd: absCwd,
        sourceCwd: "/workspace",
        sourceWorkspaceCwd: effectiveSourceCwd,
        homeDir,
      });
    } else if (unpacked.session?.runtime === "codex") {
      restoredSession = restoreCodexSession({
        packed: unpacked.session,
        targetCwd: absCwd,
        sourceCwd: "/workspace",
        sourceWorkspaceCwd: effectiveSourceCwd,
        homeDir,
      });
    }

    const record = {
      move_id: safeMoveId,
      direction: "cloud_to_local",
      mode: "transfer",
      runtime: unpacked.runtime || "claude-code",
      local_workspace_path: absCwd,
      applied_branch: targetBranch,
      rollback_ref: rollbackRef,
      rollback_stash: stashCreated ? `hivra-move-rollback-${shortId}` : null,
      state: "active",
      resume_command: restoredSession?.resumeCommand || null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    saveLocalMoveRecord(record, { homeDir });
    return { ok: true, operation: record, restoredSession };
  } catch (applyErr) {
    restoreOnFailure();
    throw applyErr;
  }
}

export function rollbackLocalMove(moveId, { homeDir = os.homedir() } = {}) {
  const safeId = assertSafeMoveId(moveId);
  const dir = resolveMovesDir(homeDir);
  const filePath = path.join(dir, `${safeId}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Move record "${safeId}" not found.`);
  }
  let record;
  try {
    record = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`Move record "${safeId}" is corrupted: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error(`Move record "${safeId}" is corrupted.`);
  }
  if (record.state === "rolled_back") {
    throw new Error(`Move "${safeId}" has already been rolled back.`);
  }
  const cwd = record.local_workspace_path;
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Local workspace "${cwd}" no longer exists.`);
  }

  if (record.rollback_ref) {
    if (String(record.rollback_ref).startsWith("-")) {
      throw new Error("Invalid rollback_ref");
    }
    gitExec(cwd, ["reset", "--hard", "HEAD"]);
    gitExec(cwd, ["clean", "-fd"]);
    gitExec(cwd, ["checkout", record.rollback_ref]);
  }
  if (record.rollback_stash) {
    const stashList = gitExec(cwd, ["stash", "list"], { allowFail: true });
    const matchLine = stashList
      .split(/\r?\n/)
      .find((line) => line.includes(record.rollback_stash));
    if (matchLine) {
      const stashRef = matchLine.split(":")[0].trim();
      gitExec(cwd, ["stash", "pop", stashRef]);
    }
  }

  record.state = "rolled_back";
  record.updated_at = new Date().toISOString();
  saveLocalMoveRecord(record, { homeDir });
  return { ok: true, operation: record };
}

export async function moveToLocal({
  hubClient = null,
  moveId = null,
  computerId = null,
  remoteCwd = null,
  runtime = null,
  mode = "transfer",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  applyMode = "branch",
  bundleBase64 = null,
} = {}) {
  if (mode === "delegate") {
    const delegationPath = resolveDelegationFilePath(homeDir);
    let prev = null;
    if (fs.existsSync(delegationPath)) {
      try {
        prev = JSON.parse(fs.readFileSync(delegationPath, "utf8"));
      } catch {
        prev = null;
      }
      fs.unlinkSync(delegationPath);
    }
    return {
      ok: true,
      mode: "delegate",
      cleared: Boolean(prev),
      previous: prev,
    };
  }

  const localMoves = listLocalMoveRecords({ homeDir });
  const localMatch = moveId
    ? localMoves.find((m) => m.move_id === moveId)
    : localMoves.find((m) => m.direction === "local_to_cloud" && m.target_computer_id && m.target_computer_id !== "auto");

  let remoteMeta = null;
  let effectiveBundle = bundleBase64;
  if (!effectiveBundle && hubClient && moveId) {
    try {
      const metaRes = await hubClient.request(`/api/agent-network/moves/${encodeURIComponent(moveId)}`);
      remoteMeta = metaRes?.move ?? metaRes?.data?.move ?? null;
    } catch {
      remoteMeta = null;
    }
    const isOutboundOnly = remoteMeta?.direction === "local_to_cloud";
    const shouldFetchBundle = !isOutboundOnly && (!remoteMeta || remoteMeta.hasBundle !== false);
    if (shouldFetchBundle) {
      try {
        const res = await hubClient.request(
          `/api/agent-network/moves/${encodeURIComponent(moveId)}?includeBundle=1`,
        );
        effectiveBundle = res?.bundle ?? res?.data?.bundle ?? null;
      } catch (err) {
        if (err?.status !== 410 && err?.status !== 404) throw err;
      }
    }
  }

  const effectiveRemoteCwd =
    remoteCwd ||
    localMatch?.remote_workspace_path ||
    remoteMeta?.manifest?.remote_cwd ||
    "/workspace";
  const effectiveRuntime =
    runtime ||
    localMatch?.runtime ||
    remoteMeta?.runtime ||
    "claude-code";
  const resolvedComputer =
    computerId ||
    localMatch?.target_computer_id ||
    (remoteMeta?.targetComputerId && remoteMeta.targetComputerId !== "auto" ? remoteMeta.targetComputerId : null);

  if (!effectiveBundle && hubClient && typeof hubClient.execOnCloudComputer === "function" && resolvedComputer) {
    const repoSlugHint = path.basename(path.resolve(cwd)) || "workspace";
    const execRes = await execCloudWithRetry(hubClient, resolvedComputer, {
      argv: REMOTE_STDIN_PACK_ARGV,
      stdin: JSON.stringify({ fn: _remotePackRunner.toString(), args: [effectiveRemoteCwd, effectiveRuntime, repoSlugHint] }),
      timeoutSeconds: 60,
      timeoutMs: 90_000,
    });
    const r = assertExecSucceeded(execRes, "Cloud workspace pack");
    const rawOut = String(r.stdout || "").trim();
    const lastLine = rawOut.split(/\r?\n/).filter(Boolean).pop() || "";
    try {
      const parsed = JSON.parse(lastLine);
      if (parsed?.bundleBase64) effectiveBundle = parsed.bundleBase64;
    } catch (err) {
      throw new Error(`Cloud workspace pack returned unreadable output: ${rawOut.slice(0, 300)} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  if (!effectiveBundle) {
    throw new Error("No cloud move bundle available. Pass --computer <id> or --move-id <id> from an active cloud move.");
  }

  const applied = applyCloudBundleLocally({
    bundleBase64: effectiveBundle,
    cwd,
    homeDir,
    applyMode,
    sourceCwd: effectiveRemoteCwd,
  });

  if (hubClient && moveId) {
    await hubClient
      .updateSessionMove(moveId, {
        state: "active",
        resume_command: applied.operation.resume_command,
        purge_bundle: true,
      })
      .catch(() => {});
  }

  return applied;
}
