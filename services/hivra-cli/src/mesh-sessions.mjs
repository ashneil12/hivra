import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { filterSignalEntries } from "../../hivra-agent-link/src/peer-roster.mjs";

function cleanPreview(text, maxLen = 140) {
  return scrubSecretsFromText(String(text || ""))
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function readHeadChunk(filePath, maxBytes = 12 * 1024) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function extractJsonStringField(line, fieldName) {
  const re = new RegExp(`"${fieldName}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const match = line.match(re);
  if (!match) return null;
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

function statSafe(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function parseClaudeSessionCandidate(cand) {
  const head = readHeadChunk(cand.fullPath, 64 * 1024);
  let sessionId = cand.name.replace(/\.jsonl$/, "");
  let parsedSessionId = Boolean(sessionId);
  let cwd = null;
  let title = "";
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
        sessionId = obj.sessionId.trim();
        parsedSessionId = true;
      }
      if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
      if (!title) {
        if (obj.type === "user" && typeof obj.message?.content === "string") {
          title = cleanPreview(obj.message.content);
        } else if (obj.type === "user" && Array.isArray(obj.message?.content)) {
          const txt = obj.message.content.find((c) => c?.type === "text" && typeof c.text === "string");
          if (txt) title = cleanPreview(txt.text);
        } else if (typeof obj.content === "string" && obj.content.trim()) {
          title = cleanPreview(obj.content);
        }
      }
    } catch {
      if (!cwd) {
        const fallbackCwd = extractJsonStringField(line, "cwd");
        if (fallbackCwd) cwd = fallbackCwd;
      }
      if (!parsedSessionId) {
        const fallbackId = extractJsonStringField(line, "sessionId");
        if (fallbackId) sessionId = fallbackId;
      }
    }
  }
  return {
    runtime: "claude-code",
    session_id: sessionId,
    cwd: cwd || null,
    repo_label: cwd ? path.basename(cwd) : cand.projName,
    title: title || "(untitled Claude session)",
    updated_at: new Date(cand.mtimeMs).toISOString(),
    size_bytes: cand.sizeBytes,
    resume_hint: `hivra mesh ask claude "<question>"`,
  };
}

function scanClaudeSessions({ homeDir = os.homedir(), limit = 15 } = {}) {
  const projectsDir = path.join(homeDir, ".claude", "projects");
  if (!fs.existsSync(projectsDir)) return [];
  const candidates = [];
  let projEntries = [];
  try {
    projEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const proj of projEntries) {
    const projPath = path.join(projectsDir, proj.name);
    const projStat = proj.isSymbolicLink() ? statSafe(projPath) : null;
    if (!proj.isDirectory() && !projStat?.isDirectory()) continue;
    let files = [];
    try {
      files = fs.readdirSync(projPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.name.endsWith(".jsonl")) continue;
      const fullPath = path.join(projPath, f.name);
      const st = statSafe(fullPath);
      if (!st?.isFile()) continue;
      candidates.push({ fullPath, name: f.name, projName: proj.name, mtimeMs: st.mtimeMs, sizeBytes: st.size });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const out = [];
  for (const cand of candidates.slice(0, Math.max(limit * 2, 30))) {
    if (out.length >= limit) break;
    out.push(parseClaudeSessionCandidate(cand));
  }
  return out;
}

function findClaudeSessionByIdDirect(needle, { homeDir = os.homedir() } = {}) {
  const projectsDir = path.join(homeDir, ".claude", "projects");
  if (!fs.existsSync(projectsDir)) return null;
  let projEntries = [];
  try {
    projEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const targetFileLower = `${needle}.jsonl`;
  for (const proj of projEntries) {
    const projPath = path.join(projectsDir, proj.name);
    const projStat = proj.isSymbolicLink() ? statSafe(projPath) : null;
    if (!proj.isDirectory() && !projStat?.isDirectory()) continue;
    let files = [];
    try {
      files = fs.readdirSync(projPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (f.name.toLowerCase() !== targetFileLower) continue;
      const fullPath = path.join(projPath, f.name);
      const st = statSafe(fullPath);
      if (!st?.isFile()) continue;
      const parsed = parseClaudeSessionCandidate({
        fullPath,
        name: f.name,
        projName: proj.name,
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
      });
      if (String(parsed.session_id || "").toLowerCase() === needle) return parsed;
    }
  }
  return null;
}

function walkCodexJsonl(dir, depth, acc, visited = new Set(), maxFiles = 300) {
  if (depth > 4 || (maxFiles > 0 && acc.length > maxFiles)) return;
  let real = dir;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return;
  }
  if (visited.has(real)) return;
  visited.add(real);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const ent of entries) {
    if (maxFiles > 0 && acc.length > maxFiles) break;
    const fullPath = path.join(dir, ent.name);
    const st = ent.isSymbolicLink() ? statSafe(fullPath) : null;
    if (ent.isDirectory() || st?.isDirectory()) {
      walkCodexJsonl(fullPath, depth + 1, acc, visited, maxFiles);
    } else if (ent.name.endsWith(".jsonl")) {
      const fStat = st || statSafe(fullPath);
      if (fStat?.isFile()) {
        acc.push({ fullPath, name: ent.name, mtimeMs: fStat.mtimeMs, sizeBytes: fStat.size });
      }
    }
  }
}

function parseCodexSessionCandidate(cand) {
  const head = readHeadChunk(cand.fullPath, 64 * 1024);
  let sessionId = null;
  let cwd = null;
  let title = "";
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === "session_meta" && obj.payload && typeof obj.payload === "object") {
        sessionId = obj.payload.session_id || obj.payload.id || sessionId;
        cwd = obj.payload.cwd || cwd;
      }
      if (!title && obj.type === "response_item" && obj.payload?.role === "user" && Array.isArray(obj.payload?.content)) {
        const txt = obj.payload.content.find((c) => typeof c?.text === "string" && c.text.trim());
        if (txt) title = cleanPreview(txt.text);
      }
      if (!title && obj.type === "event_msg" && obj.payload?.type === "user_message" && typeof obj.payload?.message === "string") {
        title = cleanPreview(obj.payload.message);
      }
    } catch {
      // Oversized session_meta line (e.g. >64 KB with base_instructions): extract & JSON-unescape fields cleanly
      if (!sessionId) {
        sessionId = extractJsonStringField(line, "session_id") || extractJsonStringField(line, "id") || sessionId;
      }
      if (!cwd) {
        cwd = extractJsonStringField(line, "cwd") || cwd;
      }
    }
  }
  if (!sessionId) {
    const fnMatch = cand.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
    if (fnMatch) sessionId = fnMatch[1];
  }
  if (!sessionId) return null;
  return {
    runtime: "codex",
    session_id: String(sessionId),
    cwd: cwd || null,
    repo_label: cwd ? path.basename(cwd) : null,
    title: title || "(untitled Codex session)",
    updated_at: new Date(cand.mtimeMs).toISOString(),
    size_bytes: cand.sizeBytes,
    resume_hint: `hivra mesh ask codex "<question>"`,
  };
}

function findCodexSessionByIdDirect(needle, { homeDir = os.homedir() } = {}) {
  const sessionsDir = path.join(homeDir, ".codex", "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  const visited = new Set();
  const exactName = `${needle}.jsonl`;
  const dashSuffix = `-${needle}.jsonl`;
  const underSuffix = `_${needle}.jsonl`;
  let filesChecked = 0;
  const MAX_DIRECT_READS = 20;
  const findInDir = (dir, depth) => {
    if (depth > 4 || filesChecked >= MAX_DIRECT_READS) return null;
    let real = dir;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return null;
    }
    if (visited.has(real)) return null;
    visited.add(real);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const ent of entries) {
      if (filesChecked >= MAX_DIRECT_READS) break;
      const fullPath = path.join(dir, ent.name);
      const st = ent.isSymbolicLink() ? statSafe(fullPath) : null;
      if (ent.isDirectory() || st?.isDirectory()) {
        const hit = findInDir(fullPath, depth + 1);
        if (hit) return hit;
      } else if (ent.name.endsWith(".jsonl")) {
        const lowerName = ent.name.toLowerCase();
        if (lowerName !== exactName && !lowerName.endsWith(dashSuffix) && !lowerName.endsWith(underSuffix)) {
          continue;
        }
        filesChecked += 1;
        const fStat = st || statSafe(fullPath);
        if (!fStat?.isFile()) continue;
        const parsed = parseCodexSessionCandidate({
          fullPath,
          name: ent.name,
          mtimeMs: fStat.mtimeMs,
          sizeBytes: fStat.size,
        });
        if (parsed && String(parsed.session_id || "").toLowerCase() === needle) return parsed;
      }
    }
    return null;
  };
  return findInDir(sessionsDir, 0);
}

function scanCodexSessions({ homeDir = os.homedir(), limit = 15 } = {}) {
  const sessionsDir = path.join(homeDir, ".codex", "sessions");
  if (!fs.existsSync(sessionsDir)) return [];
  const candidates = [];
  walkCodexJsonl(sessionsDir, 0, candidates);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const out = [];
  for (const cand of candidates.slice(0, Math.max(limit * 2, 30))) {
    if (out.length >= limit) break;
    const parsed = parseCodexSessionCandidate(cand);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function parseAgyConversationsOutput(rawText) {
  const out = [];
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Format: <id>  <size>  <YYYY-MM-DD HH:MM>  <status>  <title>
    const match = trimmed.match(/^([A-Za-z0-9_-]{8,80})\s+(\S+(?:\s+(?:B|KB|MB|GB))?)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.+)$/);
    if (!match) continue;
    const [, id, sizeLabel, modified, status, rawTitle] = match;
    const isoDate = modified.replace(" ", "T") + ":00Z";
    out.push({
      runtime: "antigravity",
      session_id: id,
      cwd: null,
      repo_label: null,
      status: status.toLowerCase(),
      size_label: sizeLabel,
      title: cleanPreview(rawTitle) || "(untitled)",
      updated_at: isoDate,
      resume_hint: `hivra mesh ask antigravity "<question>"`,
    });
  }
  return out;
}

function scanAntigravitySessions({ homeDir = os.homedir(), limit = 15, env = process.env, execSyncImpl = execFileSync } = {}) {
  const pathSep = process.platform === "win32" ? ";" : ":";
  const parts = String(env?.PATH || "").split(pathSep).filter(Boolean);
  const localBin = path.join(homeDir, ".local", "bin");
  if (!parts.includes(localBin)) parts.push(localBin);
  try {
    // agy --sort age lists oldest first, so fetch full list and sort descending by updated_at
    const raw = execSyncImpl("agy", ["conversations", "list", "--sort", "age", "--limit", "0"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...env, PATH: parts.join(pathSep) },
      stdio: ["ignore", "pipe", "pipe"],
      ...(process.platform === "win32" ? { shell: true } : {}),
    });
    const parsed = parseAgyConversationsOutput(raw);
    parsed.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    return limit > 0 ? parsed.slice(0, limit) : parsed;
  } catch {
    return [];
  }
}

export function findLocalSessionById(
  sessionId,
  { homeDir = os.homedir(), env = process.env, execSyncImpl = execFileSync } = {},
) {
  const needle = String(sessionId || "").trim().toLowerCase();
  if (!needle || needle.includes("/") || needle.includes("\\") || needle.includes("..")) return null;
  // Direct uncapped filename lookup for Claude and Codex first (finds older >250/300 sessions in O(dir) without reading non-matching JSONL files)
  const directClaude = findClaudeSessionByIdDirect(needle, { homeDir });
  if (directClaude) return directClaude;
  const directCodex = findCodexSessionByIdDirect(needle, { homeDir });
  if (directCodex) return directCodex;
  // Fallback recent scan for custom filenames whose internal session_id differs from the filename
  const claude = scanClaudeSessions({ homeDir, limit: 250 });
  const claudeHit = claude.find((s) => String(s.session_id || "").toLowerCase() === needle);
  if (claudeHit) return claudeHit;
  const codex = scanCodexSessions({ homeDir, limit: 250 });
  const codexHit = codex.find((s) => String(s.session_id || "").toLowerCase() === needle);
  if (codexHit) return codexHit;
  const agyAll = scanAntigravitySessions({ homeDir, limit: 0, env, execSyncImpl });
  const agyHit = agyAll.find((s) => String(s.session_id || "").toLowerCase() === needle);
  return agyHit || null;
}

export function discoverLocalSessionsWithMeta({
  runtime = "all",
  cwd = null,
  limit = 20,
  includeEphemeral = false,
  homeDir = os.homedir(),
  env = process.env,
  execSyncImpl = execFileSync,
} = {}) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
  const filterRt = String(runtime || "all").toLowerCase();
  const hasCwdFilter = Boolean(cwd && typeof cwd === "string" && cwd.trim());
  const perRuntimeLimit = hasCwdFilter
    ? Math.max(200, safeLimit * 8)
    : Math.max(250, safeLimit * 8);

  const sessions = [];
  if (filterRt === "all" || filterRt === "claude" || filterRt === "claude-code") {
    sessions.push(...scanClaudeSessions({ homeDir, limit: perRuntimeLimit }));
  }
  if (filterRt === "all" || filterRt === "codex") {
    sessions.push(...scanCodexSessions({ homeDir, limit: perRuntimeLimit }));
  }
  if (filterRt === "all" || filterRt === "antigravity" || filterRt === "agy") {
    sessions.push(...scanAntigravitySessions({ homeDir, limit: perRuntimeLimit, env, execSyncImpl }));
  }

  let filtered = sessions;
  if (hasCwdFilter) {
    const resolvedNeedle = path.resolve(cwd.trim());
    const needle = resolvedNeedle.toLowerCase();
    const encodedNeedle = resolvedNeedle.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
    const exactEncodedNeedle = resolvedNeedle.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
    const base = path.basename(needle);
    filtered = sessions.filter((s) => {
      if (s.cwd) {
        return path.resolve(s.cwd).toLowerCase() === needle;
      }
      if (s.repo_label) {
        const lbl = s.repo_label.toLowerCase();
        return lbl === encodedNeedle || lbl === exactEncodedNeedle || lbl === base;
      }
      return false;
    });
  }

  filtered.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  const signal = filterSignalEntries(filtered, {
    includeEphemeral,
    homeDir,
    allowCwd: hasCwdFilter ? cwd.trim() : null,
  });
  return {
    sessions: signal.visible.slice(0, safeLimit),
    hiddenCount: signal.hiddenCount,
    totalDiscovered: filtered.length,
  };
}

export function discoverLocalSessions(opts = {}) {
  return discoverLocalSessionsWithMeta(opts).sessions;
}
