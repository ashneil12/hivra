import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";

// Learned from Agentes (brain-silence.ts) and CopilotKit OpenBot (v1.2.3):
// Measure silence since the last real sign of life — never cut off active long-running work by default.
export const DEFAULT_WAKE_SILENCE_MS = 300_000; // 5 minutes of inactivity (0 = unlimited)
export const DEFAULT_WAKE_STARTUP_SILENCE_MS = 15_000; // Fail fast if 0 bytes arrive during CLI startup (0 = disabled)
export const MIN_WAKE_SILENCE_MS = 500;
export const MAX_WAKE_SILENCE_MS = 3_600_000; // 60 minutes (or 0 = unlimited)
export const DEFAULT_WAKE_MAX_DURATION_MS = 0; // 0 = unlimited wall-clock while actively making progress
export const MAX_WAKE_MAX_DURATION_MS = 7 * 24 * 3_600_000; // Optional explicit ceiling up to 7 days (0 = unlimited)
export const WAKE_POLL_INTERVAL_MS = 250; // Constant interval (CodeQL-safe)
export const WAKE_KILL_GRACE_MS = 5_000;
export const WAKE_COALESCE_WINDOW_MS = 120_000;
export const WAKE_COALESCE_MAX_ITEMS = 8;
export const MAX_WAKE_HISTORY = 120;
export const MAX_WAKE_QUEUE_PER_PEER = 32;
export const MAX_WAKE_OUTPUT_BYTES = 1024 * 1024;

function clampInt(val, fallback, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(Math.floor(num), max));
}

function clampOrZero(val, fallback, min, max) {
  if (val === undefined || val === null || val === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  if (num <= 0) return 0;
  return Math.max(min, Math.min(Math.floor(num), max));
}

export function resolveWakeTimeouts({
  silenceTimeoutMs,
  maxDurationMs,
  legacyTimeoutMs,
  env = process.env,
} = {}) {
  const defaultSilence = clampOrZero(
    env?.HIVRA_WAKE_SILENCE_MS,
    DEFAULT_WAKE_SILENCE_MS,
    MIN_WAKE_SILENCE_MS,
    MAX_WAKE_SILENCE_MS,
  );
  const defaultMax = clampOrZero(
    env?.HIVRA_WAKE_MAX_DURATION_MS,
    DEFAULT_WAKE_MAX_DURATION_MS,
    MIN_WAKE_SILENCE_MS,
    MAX_WAKE_MAX_DURATION_MS,
  );

  const silenceMs = clampOrZero(
    silenceTimeoutMs ?? legacyTimeoutMs,
    defaultSilence,
    MIN_WAKE_SILENCE_MS,
    MAX_WAKE_SILENCE_MS,
  );
  const maxMs = clampOrZero(
    maxDurationMs,
    defaultMax,
    Math.max(MIN_WAKE_SILENCE_MS, silenceMs || MIN_WAKE_SILENCE_MS),
    MAX_WAKE_MAX_DURATION_MS,
  );
  return { silenceMs, maxMs };
}

/**
 * Pure keep-alive stream lines (Anthropic SSE ping / keep_alive) do NOT prove forward progress.
 * Learned from Agentes apps/server/runner/brain-silence.ts.
 */
export function isKeepAliveStreamLine(line) {
  if (typeof line !== "string") return false;
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (!trimmed.includes('"ping"') && !trimmed.includes('"keep_alive"')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if (parsed.type === "keep_alive" || parsed.event === "keep_alive") return true;
    if (parsed.type === "stream_event" && parsed.event && typeof parsed.event === "object" && parsed.event.type === "ping") {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Parses one NDJSON line emitted by headless claude / codex / agy stream-json modes.
 * Returns { activity, phase?, sessionRef?, finalText?, deltaText?, errorText? }.
 */
export function parseRuntimeStreamLine(runtime, rawLine) {
  const line = String(rawLine || "").trim();
  if (!line) return { activity: false };
  if (isKeepAliveStreamLine(line)) return { activity: false };

  let parsed = null;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { activity: true, plainText: line };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { activity: true, plainText: line };
  }

  const rt = String(runtime || "").toLowerCase();

  // Claude Code: claude -p ... --output-format stream-json --verbose
  if (rt === "claude-code" || rt === "claude") {
    const sessionRef = typeof parsed.session_id === "string" && parsed.session_id.trim() ? parsed.session_id.trim() : undefined;
    if (parsed.type === "result") {
      const rawResult = typeof parsed.result === "string" ? parsed.result : undefined;
      const errorText = parsed.is_error ? (rawResult || String(parsed.subtype || "claude_error")) : undefined;
      const finalText = parsed.is_error ? undefined : rawResult;
      return { activity: true, structured: true, phase: "done", sessionRef, finalText, errorText };
    }
    if (parsed.type === "assistant" && Array.isArray(parsed.message?.content)) {
      const parts = [];
      let hasToolUse = false;
      for (const block of parsed.message.content) {
        if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
        if (block?.type === "tool_use") hasToolUse = true;
      }
      return {
        activity: true,
        structured: true,
        phase: hasToolUse ? "tool" : "model",
        sessionRef,
        ...(parts.length > 0 ? { assistantText: parts.join("") } : {}),
      };
    }
    if (parsed.type === "system" && parsed.subtype === "status" && parsed.status === "compacting") {
      return { activity: true, structured: true, phase: "compacting", sessionRef };
    }
    return { activity: true, structured: true, phase: "model", sessionRef };
  }

  // Codex: codex exec --json ...
  if (rt === "codex" || rt === "dot") {
    if (parsed.type === "thread.started" && typeof parsed.thread_id === "string" && parsed.thread_id.trim()) {
      return { activity: true, structured: true, phase: "starting", sessionRef: parsed.thread_id.trim() };
    }
    if (parsed.type === "turn.started") {
      return { activity: true, structured: true, phase: "model" };
    }
    if (parsed.type === "item.completed" && parsed.item && typeof parsed.item === "object") {
      const itemType = parsed.item.type;
      if (itemType === "agent_message" && typeof parsed.item.text === "string") {
        return { activity: true, structured: true, phase: "model", assistantText: parsed.item.text };
      }
      if (itemType === "command_execution" || itemType === "file_change" || itemType === "mcp_tool_call") {
        return { activity: true, structured: true, phase: "tool" };
      }
      return { activity: true, structured: true, phase: "model" };
    }
    if (parsed.type === "turn.completed") {
      return { activity: true, structured: true, phase: "done" };
    }
    if (parsed.type === "turn.failed" || parsed.type === "error") {
      const errMsg = parsed.error?.message || parsed.message || "codex_turn_failed";
      return { activity: true, structured: true, phase: "done", errorText: String(errMsg) };
    }
    return { activity: true, structured: true, phase: "model" };
  }

  // Antigravity: agy --output-format stream-json --print ...
  if (rt === "antigravity" || rt === "agy") {
    const convId =
      (typeof parsed.conversation_id === "string" && parsed.conversation_id.trim()) ||
      (typeof parsed.result?.conversation_id === "string" && parsed.result.conversation_id.trim()) ||
      (typeof parsed.step_update?.conversation_id === "string" && parsed.step_update.conversation_id.trim()) ||
      undefined;
    if (parsed.event === "init") {
      return { activity: true, structured: true, phase: "connected", sessionRef: convId };
    }
    if (parsed.event === "step_update" && parsed.step_update && typeof parsed.step_update === "object") {
      const step = parsed.step_update;
      const isTool = step.step_type && !["user_input", "agent_response", "planner_response"].includes(step.step_type);
      const deltaText = typeof step.text_delta === "string" ? step.text_delta : undefined;
      return {
        activity: true,
        structured: true,
        phase: isTool ? "tool" : deltaText ? "streaming" : "model",
        sessionRef: convId,
        ...(deltaText ? { deltaText } : {}),
      };
    }
    if (parsed.event === "error") {
      const errMsg = parsed.error?.message || parsed.message || "agy_stream_error";
      return { activity: true, structured: true, phase: "error", sessionRef: convId, errorText: String(errMsg) };
    }
    if (parsed.event === "result" && parsed.result && typeof parsed.result === "object") {
      const status = String(parsed.result.status || "").toUpperCase();
      const response = typeof parsed.result.response === "string" ? parsed.result.response : undefined;
      const errorText = status && status !== "SUCCESS" ? (parsed.result.error || status) : undefined;
      return { activity: true, structured: true, phase: errorText ? "error" : "done", sessionRef: convId, finalText: errorText ? undefined : response, errorText };
    }
    return { activity: true, structured: true, phase: "model", sessionRef: convId };
  }

  // Gemini CLI: gemini --output-format stream-json -p ...
  if (rt === "gemini-cli" || rt === "gemini") {
    const sessionRef = typeof parsed.session_id === "string" && parsed.session_id.trim() ? parsed.session_id.trim() : undefined;
    if (parsed.type === "init") {
      return { activity: true, structured: true, phase: "starting", sessionRef };
    }
    if (parsed.type === "tool_use" || parsed.type === "tool_result") {
      return { activity: true, structured: true, phase: "tool", sessionRef };
    }
    if (parsed.type === "message" && parsed.role === "assistant" && typeof parsed.content === "string") {
      return {
        activity: true,
        structured: true,
        phase: "model",
        sessionRef,
        ...(parsed.delta === true ? { deltaText: parsed.content } : { assistantText: parsed.content }),
      };
    }
    const formatStreamErr = (errObj, fallback) => {
      if (typeof errObj === "string" && errObj.trim()) return errObj.trim();
      if (errObj && typeof errObj === "object") {
        if (typeof errObj.message === "string" && errObj.message.trim()) return errObj.message.trim();
        try {
          const serialized = JSON.stringify(errObj);
          if (serialized && serialized !== "{}") return serialized;
        } catch {
          // ignore unserializable error
        }
      }
      return fallback;
    };
    if (parsed.type === "error") {
      if (String(parsed.severity || "").toLowerCase() === "warning") {
        return { activity: true, structured: true, phase: "model", sessionRef };
      }
      const errMsg = formatStreamErr(parsed.error ?? parsed.message, "gemini_stream_error");
      return { activity: true, structured: true, phase: "done", sessionRef, errorText: errMsg };
    }
    if (parsed.type === "result") {
      const status = String(parsed.status || "").toLowerCase();
      const isErr = status === "error" || status === "failed";
      const rawResponse = typeof parsed.response === "string" ? parsed.response : typeof parsed.result === "string" ? parsed.result : undefined;
      const errorText = isErr ? formatStreamErr(parsed.error, rawResponse || "gemini_result_error") : undefined;
      return {
        activity: true,
        structured: true,
        phase: "done",
        sessionRef,
        ...(errorText ? { errorText } : rawResponse ? { finalText: rawResponse } : {}),
      };
    }
    return { activity: true, structured: true, phase: "model", sessionRef };
  }

  return { activity: true, structured: true };
}

/**
 * Coalesces consecutive queued wakes from the same sender on the same thread within windowMs.
 * Learned from DuskBot server/admission.ts (drainCoalesceHead).
 */
export function coalesceWakeHead(
  items,
  { windowMs = WAKE_COALESCE_WINDOW_MS, maxItems = WAKE_COALESCE_MAX_ITEMS } = {},
) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const head = [];
  let prevKey = null;
  let prevAt = null;
  for (const item of items) {
    if (head.length >= maxItems) break;
    // Never coalesce sync asks or channel items with different channel targets
    const identityKey = item.sync
      ? `sync:${item.wake_id}`
      : `${item.envelope?.from_peer_id || ""}|${item.envelope?.thread_id || ""}|${item.channel_name || ""}`;
    const at = Number(item.queued_at_ms || 0);
    const gap = prevAt === null ? 0 : at - prevAt;
    if (head.length === 0 || (identityKey === prevKey && gap >= 0 && gap <= windowMs)) {
      head.push(item);
      prevKey = identityKey;
      prevAt = at;
    } else {
      break;
    }
  }
  return head;
}

export function mergeCoalescedEnvelopes(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  if (items.length === 1) return items[0].envelope;
  const primary = items[items.length - 1].envelope;
  const combinedBody = items
    .map((it, idx) => `[Message ${idx + 1} (${it.envelope.message_id})]\n${it.envelope.body}`)
    .join("\n\n");
  const combinedArtifacts = [];
  const seenArt = new Set();
  for (const it of items) {
    for (const art of Array.isArray(it.envelope?.artifacts) ? it.envelope.artifacts : []) {
      const key = typeof art === "string" ? art : `${art?.type}:${art?.value}`;
      if (!seenArt.has(key)) {
        seenArt.add(key);
        combinedArtifacts.push(art);
      }
    }
  }
  return {
    ...primary,
    body: combinedBody,
    artifacts: combinedArtifacts.slice(0, 10),
    coalesced_message_ids: items.map((it) => it.envelope.message_id),
  };
}

function isFilesystemRootPath(candidate) {
  if (!candidate || typeof candidate !== "string") return true;
  const resolved = path.resolve(candidate);
  return resolved === path.parse(resolved).root;
}

export function resolveSafeWakeCwd(
  builtCwd,
  {
    homeDir = os.homedir(),
    fallbackCwd = process.cwd(),
    platform = process.platform,
    existsSync = fs.existsSync,
  } = {},
) {
  const candidates = [builtCwd, homeDir, fallbackCwd, os.tmpdir()];
  for (const cand of candidates) {
    if (!cand || typeof cand !== "string") continue;
    // Check raw uncollapsed path BEFORE path.resolve so `Documents/../safe` cannot bypass TCC checks.
    if (platform === "darwin" && homeDir && resolvesToMacOsTccPath(cand, homeDir)) continue;
    const resolved = path.resolve(cand);
    if (isFilesystemRootPath(resolved)) continue;
    if (platform === "darwin" && homeDir && resolvesToMacOsTccPath(resolved, homeDir)) continue;
    try {
      if (existsSync(resolved)) return resolved;
    } catch {
      // Try next candidate.
    }
  }
  return os.tmpdir();
}

const MACOS_TCC_HOME_SUBDIRS = [
  ["Library", "Mobile Documents"],
  ["Library", "CloudStorage"],
  ["Desktop"],
  ["Documents"],
  ["Downloads"],
];

const TCC_FILTERED_SKILL_TREES = {
  ".claude": { skills: "FILTER_SKILLS", commands: "FILTER_SKILLS" },
  ".agents": { skills: "FILTER_SKILLS" },
  ".codex": { skills: "FILTER_SKILLS" },
  ".gemini": {
    skills: "FILTER_SKILLS",
    config: { skills: "FILTER_SKILLS" },
    antigravity: { skills: "FILTER_SKILLS" },
  },
  ".cursor": { skills: "FILTER_SKILLS" },
};

function normalizePathForCompare(p) {
  return path.resolve(p).normalize("NFC").toLowerCase();
}

function stripMacPrivate(p) {
  return p.startsWith("/private/") ? p.slice("/private".length) : p;
}

function canonicalizePath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSameCanonicalPath(a, b) {
  if (!a || !b) return false;
  const ca = stripMacPrivate(canonicalizePath(a)).normalize("NFC").toLowerCase();
  const cb = stripMacPrivate(canonicalizePath(b)).normalize("NFC").toLowerCase();
  return ca === cb;
}

function canonicalizeWithMissingTail(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const missing = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      missing.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...missing);
      } catch {
        // Keep walking up until we find an existing ancestor.
      }
    }
  }
}

function relativeSubpathForPair(rawTarget, rawBase) {
  const normTarget = stripMacPrivate(rawTarget).normalize("NFC");
  const normBase = stripMacPrivate(rawBase).normalize("NFC");
  const lowerTarget = normTarget.toLowerCase();
  const lowerBase = normBase.toLowerCase();
  if (lowerTarget === lowerBase) return "";
  const sep = lowerBase.endsWith(path.sep) ? "" : path.sep;
  if (lowerTarget.startsWith(lowerBase + sep)) {
    return normTarget.slice(normBase.length + sep.length);
  }
  return null;
}

function relativeSubpathIfInside(targetPath, baseDir) {
  if (!targetPath || !baseDir) return null;
  // Resolve existing ancestors via realpathSync so symlink escapes out of baseDir are rejected
  // while still matching non-existent tails beneath a symlinked baseDir.
  return relativeSubpathForPair(canonicalizeWithMissingTail(targetPath), canonicalizeWithMissingTail(baseDir));
}

function isStrictlyInsideCanonical(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  try {
    const realTarget = fs.realpathSync(path.resolve(targetPath));
    const realBase = fs.realpathSync(path.resolve(baseDir));
    return relativeSubpathForPair(realTarget, realBase) !== null;
  } catch {
    return false;
  }
}

function addMacHomeVariants(homeBases, candidate) {
  if (!candidate) return;
  homeBases.add(candidate);
  const lower = candidate.toLowerCase();
  if (lower.startsWith("/users/")) {
    homeBases.add(`/private${candidate}`);
    homeBases.add(`/System/Volumes/Data${candidate}`);
  } else if (lower.startsWith("/private/users/")) {
    const stripped = candidate.slice("/private".length);
    homeBases.add(stripped);
    homeBases.add(`/System/Volumes/Data${stripped}`);
  } else if (lower.startsWith("/system/volumes/data/users/")) {
    const stripped = candidate.slice("/System/Volumes/Data".length);
    homeBases.add(stripped);
    homeBases.add(`/private${stripped}`);
  } else if (lower.startsWith("/private/")) {
    homeBases.add(candidate.slice("/private".length));
  }
}

function getMacOsTccRoots(homeDir) {
  const resolvedHome = path.resolve(homeDir);
  const homeBases = new Set();
  addMacHomeVariants(homeBases, resolvedHome);
  try {
    const realHome = fs.realpathSync(resolvedHome);
    if (realHome) {
      addMacHomeVariants(homeBases, realHome);
    }
  } catch {
    // Best-effort realpath expansion for symlinked home roots (e.g. /var -> /private/var).
  }
  const roots = [];
  for (const base of homeBases) {
    for (const parts of MACOS_TCC_HOME_SUBDIRS) {
      roots.push(path.join(base, ...parts));
    }
  }
  return roots;
}

function isPathInsideAnyRoot(targetPath, roots) {
  const abs = normalizePathForCompare(targetPath);
  return roots.some((root) => {
    const r = normalizePathForCompare(root);
    return abs === r || abs.startsWith(r + path.sep);
  });
}

function splitRawPathSegments(rawPath, platform = process.platform) {
  const str = String(rawPath || "");
  const isAbs = path.isAbsolute(str);
  const root = isAbs ? path.parse(str).root : "";
  const body = isAbs ? str.slice(root.length) : str;
  const segments = (platform === "win32" ? body.split(/[\\/]+/) : body.split(/\/+/)).filter(Boolean);
  return { isAbs, root, segments };
}

/**
 * Pure lstat + readlink component-by-component symlink chain resolver.
 * Never opens target directories, so it NEVER blocks on macOS TCC kernel open() prompts.
 * Walks uncollapsed raw segments (catching `../../Documents/../safe` before `..` collapse),
 * normalizes Unicode NFC/NFD, and fails closed (returns true) on EPERM/EACCES or >maxHops.
 */
export function resolvesToMacOsTccPath(entryPath, homeDir = os.homedir(), { maxHops = 32 } = {}) {
  if (!entryPath || !homeDir) return false;
  const tccRoots = getMacOsTccRoots(homeDir);
  const visited = new Set();

  function walkSegments(startBase, rawSegments, depth) {
    if (depth > maxHops) return true;
    const baseResolved = path.resolve(startBase);
    const visitKey = `${baseResolved}\0${rawSegments.join("/")}`.normalize("NFC").toLowerCase();
    if (visited.has(visitKey)) return false;
    visited.add(visitKey);

    let cur = baseResolved;
    if (isPathInsideAnyRoot(cur, tccRoots)) return true;

    let missingDepth = 0;
    for (let i = 0; i < rawSegments.length; i += 1) {
      const seg = rawSegments[i];
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (missingDepth > 0) missingDepth -= 1;
        cur = path.dirname(cur);
        if (isPathInsideAnyRoot(cur, tccRoots)) return true;
        continue;
      }
      cur = path.join(cur, seg);
      if (isPathInsideAnyRoot(cur, tccRoots)) return true;
      if (missingDepth > 0) {
        missingDepth += 1;
        continue;
      }

      let lst;
      try {
        lst = fs.lstatSync(cur);
      } catch (err) {
        if (err?.code === "EPERM" || err?.code === "EACCES") return true;
        missingDepth = 1;
        continue;
      }
      if (lst.isSymbolicLink()) {
        let linkTarget;
        try {
          linkTarget = fs.readlinkSync(cur);
        } catch (err) {
          if (err?.code === "EPERM" || err?.code === "EACCES") return true;
          return false;
        }
        const parsedLink = splitRawPathSegments(linkTarget);
        const linkBase = parsedLink.isAbs ? parsedLink.root : path.dirname(cur);
        // Check intermediate symlink target BEFORE joining trailing segments (prevents `~/tcc-link/../../safe` bypass).
        if (walkSegments(linkBase, parsedLink.segments, depth + 1)) return true;
        const rest = rawSegments.slice(i + 1);
        if (rest.length > 0) {
          return walkSegments(linkBase, [...parsedLink.segments, ...rest], depth + 1);
        }
        return false;
      }
    }
    return isPathInsideAnyRoot(cur, tccRoots);
  }

  const parsedEntry = splitRawPathSegments(entryPath);
  if (parsedEntry.isAbs) {
    return walkSegments(parsedEntry.root, parsedEntry.segments, 0);
  }
  const cwdPath = process.cwd();
  const parsedCwd = splitRawPathSegments(cwdPath);
  return walkSegments(
    parsedCwd.root || path.parse(cwdPath).root,
    [...parsedCwd.segments, ...parsedEntry.segments],
    0,
  );
}

function scanDirForTccHits(dir, homeDir, hits, depth = 0, maxDepth = 4) {
  if (depth > maxDepth) return;
  if (resolvesToMacOsTccPath(dir, homeDir)) {
    hits.push(dir);
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "EPERM" || err?.code === "EACCES") {
      hits.push(dir);
    }
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (resolvesToMacOsTccPath(full, homeDir)) {
      hits.push(full);
      continue;
    }
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch (err) {
        if (err?.code === "EPERM" || err?.code === "EACCES") {
          hits.push(full);
          continue;
        }
        isDir = false;
      }
    }
    if (isDir && depth < maxDepth) {
      scanDirForTccHits(full, homeDir, hits, depth + 1, maxDepth);
    }
  }
}

/**
 * Finds skill/command entries whose symlink chains resolve into macOS TCC-protected folders
 * (iCloud Drive, Desktop, Documents, Downloads), which block launchd child processes in kernel open().
 * Always checks resolvesToMacOsTccPath(dir) BEFORE opening dir with readdirSync.
 */
export function findTccLinkedSkillEntries(homeDir = os.homedir()) {
  if (!homeDir || !fs.existsSync(homeDir)) return [];
  const hits = [];
  const scanDirs = [
    path.join(homeDir, ".claude", "skills"),
    path.join(homeDir, ".claude", "commands"),
    path.join(homeDir, ".agents", "skills"),
    path.join(homeDir, ".codex", "skills"),
    path.join(homeDir, ".gemini", "skills"),
    path.join(homeDir, ".gemini", "config", "skills"),
    path.join(homeDir, ".gemini", "antigravity", "skills"),
    path.join(homeDir, ".cursor", "skills"),
  ];
  for (const dir of scanDirs) {
    scanDirForTccHits(dir, homeDir, hits, 0, 4);
  }
  return hits;
}

function isAccessibleDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * On macOS, a launchd LaunchAgent running a non-TCC binary (e.g. Homebrew node) causes
 * child runtimes (agy, claude, codex) to hang indefinitely in kernel open() when scanning
 * skill symlinks targeting iCloud Drive / Desktop / Documents / Downloads.
 * Builds an ephemeral owner-only (0700) shadow HOME symlinking real home entries while
 * shadowing ONLY the specific skill/command subtrees that contain TCC-linked entries,
 * keeping unaffected dotfiles/auth/conversations directly symlinked to real homeDir.
 */
export function prepareTccSafeWakeHome({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  forceShadow = false,
} = {}) {
  if (platform !== "darwin" || !homeDir || env?.HIVRA_DISABLE_TCC_SHADOW_HOME === "1") {
    return { effectiveHome: homeDir, shadowed: false, skippedPaths: [], cleanup: () => {} };
  }
  const tccHits = findTccLinkedSkillEntries(homeDir);
  if (tccHits.length === 0 && !forceShadow) {
    return { effectiveHome: homeDir, shadowed: false, skippedPaths: [], cleanup: () => {} };
  }

  const normalizedHits = tccHits.map((h) => normalizePathForCompare(h));
  const subtreeHasHit = (dirPath) => {
    const abs = normalizePathForCompare(dirPath);
    return normalizedHits.some((h) => h === abs || h.startsWith(abs + path.sep));
  };

  let shadowHome = null;
  const skippedPaths = [];
  try {
    shadowHome = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-wake-home-"));
    try {
      fs.chmodSync(shadowHome, 0o700);
    } catch {
      // Ignore chmod errors.
    }

    const mirrorSkillsDir = (srcDir, destDir, depth = 0) => {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      if (resolvesToMacOsTccPath(srcDir, homeDir)) {
        skippedPaths.push(srcDir);
        return;
      }
      let entries = [];
      try {
        entries = fs.readdirSync(srcDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const src = path.join(srcDir, ent.name);
        const dst = path.join(destDir, ent.name);
        if (resolvesToMacOsTccPath(src, homeDir)) {
          skippedPaths.push(src);
          continue;
        }
        if (depth < 4 && subtreeHasHit(src) && isAccessibleDirectory(src)) {
          mirrorSkillsDir(src, dst, depth + 1);
          continue;
        }
        try {
          fs.symlinkSync(src, dst);
        } catch {
          // Ignore symlink conflicts.
        }
      }
    };

    const shadowTree = (srcDir, destDir, spec) => {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      let entries = [];
      try {
        entries = fs.readdirSync(srcDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const src = path.join(srcDir, ent.name);
        const dst = path.join(destDir, ent.name);
        if (resolvesToMacOsTccPath(src, homeDir)) {
          skippedPaths.push(src);
          continue;
        }
        const rule = Object.hasOwn(spec, ent.name)
          ? spec[ent.name]
          : Object.hasOwn(spec, ent.name.toLowerCase())
            ? spec[ent.name.toLowerCase()]
            : undefined;
        if (rule === "FILTER_SKILLS" && subtreeHasHit(src) && isAccessibleDirectory(src)) {
          mirrorSkillsDir(src, dst, 0);
        } else if (rule && typeof rule === "object" && subtreeHasHit(src) && isAccessibleDirectory(src)) {
          shadowTree(src, dst, rule);
        } else {
          try {
            fs.symlinkSync(src, dst);
          } catch {
            // Ignore symlink conflicts.
          }
        }
      }
    };

    shadowTree(homeDir, shadowHome, TCC_FILTERED_SKILL_TREES);
    return {
      effectiveHome: shadowHome,
      shadowed: true,
      skippedPaths,
      cleanup: () => {
        try {
          if (shadowHome) fs.rmSync(shadowHome, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      },
    };
  } catch {
    if (shadowHome) {
      try {
        fs.rmSync(shadowHome, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
    return { effectiveHome: homeDir, shadowed: false, skippedPaths: [], cleanup: () => {} };
  }
}

export function buildWakeRecoveryHint({ runtime, reason = "", stderr = "", bytesReceived = 0 } = {}) {
  const rt = String(runtime || "agent").toLowerCase();
  const combined = `${reason} ${stderr}`.toLowerCase();
  if (combined.includes("enoent") || combined.includes("not found") || combined.includes("spawn ")) {
    const binHint = rt === "antigravity" || rt === "agy" ? "agy" : rt === "claude-code" || rt === "claude" ? "claude" : rt;
    return `Install "${binHint}" on PATH and verify with: hivra mesh doctor`;
  }
  if (combined.includes("not logged in") || combined.includes("unauthorized") || combined.includes("login") || combined.includes("auth")) {
    if (rt === "antigravity" || rt === "agy") return "Sign in to Antigravity: agy login (then re-run hivra mesh doctor)";
    if (rt === "claude-code" || rt === "claude") return "Sign in to Claude Code: claude login (then re-run hivra mesh doctor)";
    if (rt === "codex") return "Sign in to Codex: codex login (then re-run hivra mesh doctor)";
    return "Re-authenticate the target runtime and run: hivra mesh doctor";
  }
  if (bytesReceived === 0) {
    return "No output arrived from the runtime before timeout. Run: hivra mesh doctor (checks daemon env, runtime auth, and macOS TCC permissions).";
  }
  return "Run: hivra mesh doctor to inspect daemon health and runtime status.";
}

function encodeClaudeProjectDirForShadow(cwd) {
  return String(cwd || "").replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * When TCC shadow-HOME remaps `cwd` from real `homeDir` to ephemeral `shadowHome` for a Claude Code wake,
 * Claude scopes `--resume <id>` to `$HOME/.claude/projects/<encodeClaudeProjectDir(cwd)>/`.
 * Materializing `$shadowHome/.claude/projects` locally and aliasing the shadow-HOME encoded key(s) to the
 * real home project dir preserves `--resume` while preventing ephemeral temp dirs from polluting real `~/.claude/projects/`.
 */
function aliasClaudeShadowProjectDir({
  realHome,
  shadowHome,
  rawCwd,
  originalCwd = null,
  sessionRef = null,
  env = process.env,
}) {
  if (!realHome || !shadowHome) return;
  let configRel = ".claude";
  if (typeof env?.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()) {
    const rawCfg = env.CLAUDE_CONFIG_DIR.trim();
    if (resolvesToMacOsTccPath(rawCfg, realHome)) {
      // buildChildEnv will delete a TCC-pointing CLAUDE_CONFIG_DIR on darwin, so Claude will fall back to `.claude`.
      configRel = ".claude";
    } else {
      const rel = relativeSubpathIfInside(rawCfg, realHome);
      if (rel === null) return; // Custom CLAUDE_CONFIG_DIR outside realHome is left untouched by shadow HOME.
      configRel = rel;
    }
  }
  const realClaudeDir = configRel ? path.join(realHome, configRel) : realHome;
  const realProjectsDir = path.join(realClaudeDir, "projects");
  if (
    resolvesToMacOsTccPath(realClaudeDir, realHome) ||
    resolvesToMacOsTccPath(realProjectsDir, realHome)
  ) {
    return;
  }

  const shadowClaudeDir = configRel ? path.join(shadowHome, configRel) : shadowHome;
  try {
    // Materialize every intermediate component of `configRel` inside `shadowHome` so we NEVER traverse
    // a symlink (e.g. `$shadowHome/.config -> $realHome/.config`) and mutate the user's real home directory,
    // even on fresh installs where real `~/.claude/projects` does not exist yet or multi-segment CLAUDE_CONFIG_DIR.
    const relParts = configRel ? configRel.split(/[\\/]+/).filter(Boolean) : [];
    let shadowCur = shadowHome;
    let realCur = realHome;
    for (let idx = 0; idx < relParts.length; idx += 1) {
      const part = relParts[idx];
      const nextShadow = path.join(shadowCur, part);
      const nextReal = path.join(realCur, part);
      const excludeChild = idx + 1 < relParts.length ? relParts[idx + 1] : "projects";
      const excludeLower = excludeChild.toLowerCase();
      let st = null;
      try {
        st = fs.lstatSync(nextShadow);
      } catch {
        st = null;
      }
      if (st && !st.isSymbolicLink() && !st.isDirectory()) {
        return;
      }
      const needsPopulate = Boolean(st?.isSymbolicLink()) || !st;
      if (st?.isSymbolicLink()) {
        fs.unlinkSync(nextShadow);
      }
      if (needsPopulate) {
        fs.mkdirSync(nextShadow, { recursive: true, mode: 0o700 });
        if (isAccessibleDirectory(nextReal) && !resolvesToMacOsTccPath(nextReal, realHome)) {
          for (const ent of fs.readdirSync(nextReal, { withFileTypes: true })) {
            if (ent.name === excludeChild || ent.name.toLowerCase() === excludeLower) continue;
            const src = path.join(nextReal, ent.name);
            if (resolvesToMacOsTccPath(src, realHome)) continue;
            try {
              fs.symlinkSync(src, path.join(nextShadow, ent.name));
            } catch {
              // Ignore symlink conflicts.
            }
          }
        }
      }
      shadowCur = nextShadow;
      realCur = nextReal;
    }

    // Defense-in-depth: confirm materialized shadowClaudeDir resolves strictly inside shadowHome via realpathSync.
    if (!isStrictlyInsideCanonical(shadowClaudeDir, shadowHome)) return;

    const shadowProjectsDir = path.join(shadowClaudeDir, "projects");
    let projStat = null;
    try {
      projStat = fs.lstatSync(shadowProjectsDir);
    } catch {
      projStat = null;
    }
    if (projStat?.isSymbolicLink()) {
      fs.unlinkSync(shadowProjectsDir);
    } else if (projStat && !projStat.isDirectory()) {
      return;
    }
    fs.mkdirSync(shadowProjectsDir, { recursive: true, mode: 0o700 });
    if (!isStrictlyInsideCanonical(shadowProjectsDir, shadowHome)) return;

    if (!isAccessibleDirectory(realProjectsDir)) return;

    const existingRealEntries = fs.readdirSync(realProjectsDir, { withFileTypes: true });
    for (const ent of existingRealEntries) {
      const src = path.join(realProjectsDir, ent.name);
      if (resolvesToMacOsTccPath(src, realHome)) continue;
      const dst = path.join(shadowProjectsDir, ent.name);
      if (fs.existsSync(dst)) continue;
      try {
        fs.symlinkSync(src, dst);
      } catch {
        // Ignore symlink conflicts.
      }
    }

    const candidateRealDirs = [];
    const addCandidate = (p) => {
      if (!p) return;
      const enc = encodeClaudeProjectDirForShadow(p);
      if (enc) candidateRealDirs.push(path.join(realProjectsDir, enc));
    };
    if (originalCwd) {
      addCandidate(originalCwd);
      addCandidate(stripMacPrivate(path.resolve(originalCwd)));
    }
    addCandidate(rawCwd);
    addCandidate(realHome);
    addCandidate(canonicalizePath(realHome));
    if (rawCwd) addCandidate(stripMacPrivate(canonicalizePath(rawCwd)));
    addCandidate(stripMacPrivate(canonicalizePath(realHome)));

    let targetRealProjectDir = null;
    const isSafeSessionRef =
      typeof sessionRef === "string" &&
      sessionRef.trim() &&
      !sessionRef.includes("/") &&
      !sessionRef.includes("\\") &&
      !sessionRef.includes("..");
    if (isSafeSessionRef) {
      for (const dir of candidateRealDirs) {
        if (resolvesToMacOsTccPath(dir, realHome)) continue;
        const sessionFile = path.join(dir, `${sessionRef}.jsonl`);
        if (resolvesToMacOsTccPath(sessionFile, realHome)) continue;
        if (fs.existsSync(sessionFile)) {
          targetRealProjectDir = dir;
          break;
        }
      }
      if (!targetRealProjectDir) {
        for (const ent of existingRealEntries) {
          const dir = path.join(realProjectsDir, ent.name);
          if (resolvesToMacOsTccPath(dir, realHome)) continue;
          const sessionFile = path.join(dir, `${sessionRef}.jsonl`);
          if (resolvesToMacOsTccPath(sessionFile, realHome)) continue;
          if (fs.existsSync(sessionFile)) {
            targetRealProjectDir = dir;
            break;
          }
        }
      }
    }
    if (!targetRealProjectDir) {
      for (const dir of candidateRealDirs) {
        if (resolvesToMacOsTccPath(dir, realHome)) continue;
        if (isAccessibleDirectory(dir)) {
          targetRealProjectDir = dir;
          break;
        }
      }
    }
    if (targetRealProjectDir && !resolvesToMacOsTccPath(targetRealProjectDir, realHome)) {
      const shadowKeys = new Set([
        encodeClaudeProjectDirForShadow(shadowHome),
        encodeClaudeProjectDirForShadow(canonicalizePath(shadowHome)),
      ]);
      for (const key of shadowKeys) {
        if (!key) continue;
        const aliasPath = path.join(shadowProjectsDir, key);
        try {
          fs.lstatSync(aliasPath);
        } catch {
          try {
            fs.symlinkSync(targetRealProjectDir, aliasPath);
          } catch {
            // Ignore symlink conflict.
          }
        }
      }
    }
  } catch {
    // Best-effort Claude shadow project aliasing; never break wake launch.
  }
}

const SHADOW_REMAPPED_RUNTIME_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "XDG_CONFIG_HOME",
];

const WAKE_TIER_RANK = {
  observe: 0,
  "workspace-coop": 1,
  "fleet-operator": 2,
};

function mergeMonotonicTierCap(a, b) {
  const parse = (val) => {
    if (typeof val !== "string") return null;
    const trimmed = val.trim().toLowerCase();
    if (!trimmed) return null;
    return Object.prototype.hasOwnProperty.call(WAKE_TIER_RANK, trimmed) ? trimmed : "observe";
  };
  const capA = parse(a);
  const capB = parse(b);
  if (!capA) return capB;
  if (!capB) return capA;
  return WAKE_TIER_RANK[capA] <= WAKE_TIER_RANK[capB] ? capA : capB;
}

function buildChildEnv({
  env = process.env,
  homeDir,
  realHomeDir = null,
  socketPath = null,
  cwd = null,
  shadowed = false,
  tierOverride = null,
  platform = process.platform,
  hopDepth = 0,
  traceId = null,
}) {
  const pathSep = platform === "win32" ? ";" : ":";
  const effectiveHome = homeDir || env?.HOME || os.homedir();
  const binHome = realHomeDir || effectiveHome;
  const existingParts = String(env?.PATH || "")
    .split(pathSep)
    .filter(Boolean);
  const extraBins =
    platform === "win32"
      ? [path.dirname(process.execPath)]
      : [
          path.join(binHome, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.dirname(process.execPath),
        ];
  for (const dir of extraBins) {
    if (dir && !existingParts.includes(dir)) existingParts.push(dir);
  }

  const effectiveTierCap = mergeMonotonicTierCap(env?.HIVRA_WAKE_TIER_CAP, tierOverride);
  const nextEnv = {
    ...env,
    ...(platform !== "win32" && effectiveHome ? { HOME: effectiveHome } : {}),
    PATH: existingParts.join(pathSep),
    HIVRA_MESH_DEPTH: String(Number(hopDepth || 0) + 1),
    ...(traceId ? { HIVRA_MESH_TRACE_ID: String(traceId) } : {}),
    ...(effectiveTierCap ? { HIVRA_WAKE_TIER_CAP: effectiveTierCap } : {}),
    HIVRA_CAPTURE_HOOK_SKIP: "1",
  };

  function normalizeSocketPathForEnv(rawSock) {
    if (typeof rawSock !== "string") return "";
    const trimmed = rawSock.trim();
    if (!trimmed) return "";
    if (/^\\\\\.\\pipe\\/i.test(trimmed)) return trimmed;
    return path.resolve(trimmed);
  }

  // Propagate the owning daemon's socket path so shadow-HOME wakes never overflow macOS 104B sun_path
  // and custom --socket daemons stay reachable from woken runtimes/MCP tools.
  const explicitSock = normalizeSocketPathForEnv(socketPath);
  if (explicitSock) {
    nextEnv.HIVRA_MESH_SOCKET = explicitSock;
  } else if (
    shadowed &&
    realHomeDir &&
    !nextEnv.HIVRA_MESH_SOCKET &&
    !nextEnv.HIVRA_RUNTIME_DIR &&
    !nextEnv.XDG_RUNTIME_DIR
  ) {
    nextEnv.HIVRA_MESH_SOCKET = path.join(realHomeDir, ".local", "state", "hivra", "run", "mesh.sock");
  }

  // Always scrub macOS TCC-pointing runtime env overrides even when shadow HOME is inactive.
  if (platform === "darwin" && realHomeDir) {
    if (typeof nextEnv.PWD === "string" && nextEnv.PWD.trim() && resolvesToMacOsTccPath(nextEnv.PWD, realHomeDir)) {
      delete nextEnv.PWD;
    }
    for (const key of SHADOW_REMAPPED_RUNTIME_ENV_KEYS) {
      const val = nextEnv[key];
      if (typeof val === "string" && val.trim() && resolvesToMacOsTccPath(val, realHomeDir)) {
        delete nextEnv[key];
      }
    }
  }

  if (shadowed && realHomeDir && effectiveHome && platform !== "win32") {
    if (cwd) {
      nextEnv.PWD = cwd;
    } else if (typeof nextEnv.PWD === "string" && nextEnv.PWD.trim()) {
      if (relativeSubpathIfInside(nextEnv.PWD, realHomeDir) !== null) {
        delete nextEnv.PWD;
      }
    }
    for (const key of SHADOW_REMAPPED_RUNTIME_ENV_KEYS) {
      const val = nextEnv[key];
      if (typeof val !== "string" || !val.trim()) continue;
      const rel = relativeSubpathIfInside(val, realHomeDir);
      if (rel !== null) {
        nextEnv[key] = rel ? path.join(effectiveHome, rel) : effectiveHome;
      }
    }
  } else if (platform === "darwin" && cwd && !nextEnv.PWD) {
    nextEnv.PWD = cwd;
  }

  return nextEnv;
}

export class WakeManager {
  constructor({
    buildCommand,
    resolvePeer,
    resolveArtifacts,
    onWakeCompleted,
    onWakeFailed,
    onSessionCaptured,
    onStateChange,
    onQueueDirty,
    homeDir = os.homedir(),
    socketPath = null,
    platform = process.platform,
    env = process.env,
    spawnImpl = spawn,
    execImpl = null,
    useCustomExec = false,
    maxBodyChars = 8192,
    pollIntervalMs = WAKE_POLL_INTERVAL_MS,
    killGraceMs = WAKE_KILL_GRACE_MS,
    now = () => Date.now(),
  }) {
    this.buildCommand = buildCommand;
    this.resolvePeer = resolvePeer;
    this.resolveArtifacts = resolveArtifacts;
    this.onWakeCompleted = onWakeCompleted;
    this.onWakeFailed = onWakeFailed;
    this.onSessionCaptured = onSessionCaptured;
    this.onStateChange = onStateChange;
    this.onQueueDirty = onQueueDirty;
    this.homeDir = homeDir || os.homedir();
    this.socketPath =
      typeof socketPath === "string" && socketPath.trim()
        ? /^\\\\\.\\pipe\\/i.test(socketPath.trim())
          ? socketPath.trim()
          : path.resolve(socketPath.trim())
        : null;
    this.platform = platform;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.execImpl = execImpl;
    this.useCustomExec = useCustomExec;
    this.maxBodyChars = maxBodyChars;
    this.pollIntervalMs = Math.max(25, Math.min(Number(pollIntervalMs) || WAKE_POLL_INTERVAL_MS, 5000));
    this.killGraceMs = Math.max(100, Math.min(Number(killGraceMs) || WAKE_KILL_GRACE_MS, 15_000));
    this.now = now;

    /** @type {Map<string, any>} */
    this.jobsById = new Map();
    /** @type {Map<string, any[]>} */
    this.queuesByPeer = new Map();
    /** @type {Map<string, any>} */
    this.activeByPeer = new Map();
    /** @type {Set<string>} */
    this.pausedPeers = new Set();
    /** @type {Map<string, any>} */
    this.latestWakeByMessageId = new Map();
    this._stopped = false;
  }

  publicJob(job) {
    if (!job) return null;
    const nowMs = this.now();
    const startedMs = job.started_at_ms || null;
    const finishedMs = job.finished_at_ms || null;
    const lastActMs = job.last_activity_at_ms || startedMs || job.queued_at_ms;
    const elapsedMs = startedMs ? Math.max(0, (finishedMs || nowMs) - startedMs) : 0;
    const silentMs = job.state === "running" && lastActMs ? Math.max(0, nowMs - lastActMs) : 0;
    let queuePosition = null;
    if (job.state === "queued") {
      const q = this.queuesByPeer.get(job.peer_id) || [];
      const idx = q.findIndex((item) => item.wake_id === job.wake_id);
      queuePosition = idx >= 0 ? idx + 1 : null;
    }
    return {
      wake_id: job.wake_id,
      peer_id: job.peer_id,
      runtime: job.runtime,
      message_id: job.envelope?.message_id || job.message_id,
      coalesced_message_ids: job.coalesced_message_ids || [job.envelope?.message_id || job.message_id].filter(Boolean),
      thread_id: job.envelope?.thread_id || job.thread_id || null,
      channel_name: job.channel_name || null,
      state: job.state,
      phase: job.phase || job.state,
      queue_position: queuePosition,
      paused: this.pausedPeers.has(job.peer_id),
      pid: job.pid || null,
      session_ref: job.session_ref || null,
      silence_timeout_ms: job.silence_ms,
      max_duration_ms: job.max_ms,
      bytes_received: job.bytes_received || 0,
      events_received: job.events_received || 0,
      elapsed_ms: elapsedMs,
      silent_ms: silentMs,
      queued_at: new Date(job.queued_at_ms).toISOString(),
      started_at: startedMs ? new Date(startedMs).toISOString() : null,
      last_activity_at: lastActMs ? new Date(lastActMs).toISOString() : null,
      finished_at: finishedMs ? new Date(finishedMs).toISOString() : null,
      error: job.error || null,
      answer_message_id: job.answer_message_id || null,
    };
  }

  _recordJob(job) {
    this.jobsById.set(job.wake_id, job);
    const msgIds = Array.isArray(job.coalesced_message_ids) && job.coalesced_message_ids.length > 0
      ? job.coalesced_message_ids
      : [job.envelope?.message_id].filter(Boolean);
    for (const mid of msgIds) {
      this.latestWakeByMessageId.set(mid, job.wake_id);
    }
    if (this.jobsById.size > MAX_WAKE_HISTORY) {
      for (const [key, entry] of this.jobsById.entries()) {
        if (this.jobsById.size <= MAX_WAKE_HISTORY) break;
        if (entry && (entry.state === "running" || entry.state === "queued")) continue;
        this.jobsById.delete(key);
        const ids = Array.isArray(entry?.coalesced_message_ids) ? entry.coalesced_message_ids : [entry?.message_id].filter(Boolean);
        for (const mid of ids) {
          if (this.latestWakeByMessageId.get(mid) === key) {
            this.latestWakeByMessageId.delete(mid);
          }
        }
      }
    }
  }

  _settleCancelledWaiters(job, reason) {
    const waiters = Array.isArray(job?._waiters) ? job._waiters.splice(0) : [];
    const payload = { woken: false, cancelled: true, reason, wake: this.publicJob(job) };
    try {
      this.onWakeFailed?.(job, payload);
    } catch {
      // Ignore callback error.
    }
    for (const resolve of waiters) {
      try {
        resolve(payload);
      } catch {
        // Ignore waiter error.
      }
    }
  }

  /**
   * Called whenever a peer makes any live Mesh RPC (presence, inbox, artifact, message, channel).
   * Resets its active wake's silence timer so working agents never get falsely killed.
   */
  touchPeerActivity(peerId, phase = null) {
    const active = this.activeByPeer.get(peerId);
    if (!active || active.state !== "running") return false;
    active.last_activity_at_ms = this.now();
    active.events_received = (active.events_received || 0) + 1;
    if (phase) active.phase = phase;
    return true;
  }

  getWake(wakeId) {
    const job = this.jobsById.get(String(wakeId || "").trim());
    return job ? this.publicJob(job) : null;
  }

  getWakeForMessage(messageId) {
    const wakeId = this.latestWakeByMessageId.get(String(messageId || "").trim());
    if (!wakeId) return null;
    return this.getWake(wakeId);
  }

  listWakes({ peerId, state } = {}) {
    const out = [];
    for (const job of this.jobsById.values()) {
      if (peerId && job.peer_id !== peerId) continue;
      if (state && job.state !== state) continue;
      out.push(this.publicJob(job));
    }
    out.sort((a, b) => String(b.queued_at).localeCompare(String(a.queued_at)));
    return out;
  }

  getPeerQueueDepth(peerId) {
    return (this.queuesByPeer.get(peerId) || []).length;
  }

  isPeerBusy(peerId) {
    return this.activeByPeer.has(peerId);
  }

  isPeerPaused(peerId) {
    return this.pausedPeers.has(peerId);
  }

  pausePeer(peerId) {
    if (!peerId) return { ok: false };
    this.pausedPeers.add(peerId);
    this.onQueueDirty?.();
    return {
      ok: true,
      peer_id: peerId,
      paused: true,
      queued_count: this.getPeerQueueDepth(peerId),
      active_wake: this.publicJob(this.activeByPeer.get(peerId)),
    };
  }

  resumePeer(peerId) {
    if (!peerId) return { ok: false };
    this.pausedPeers.delete(peerId);
    this.onQueueDirty?.();
    this._scheduleDrain(peerId);
    return {
      ok: true,
      peer_id: peerId,
      paused: false,
      queued_count: this.getPeerQueueDepth(peerId),
      active_wake: this.publicJob(this.activeByPeer.get(peerId)),
    };
  }

  cancelWake(wakeId, reason = "Cancelled by caller") {
    const safeReason = scrubSecretsFromText(String(reason || "Cancelled by caller")).slice(0, 600);
    const job = this.jobsById.get(String(wakeId || "").trim());
    if (!job) return { found: false };
    if (job.state === "queued") {
      const q = this.queuesByPeer.get(job.peer_id) || [];
      const nextQ = q.filter((item) => item.wake_id !== job.wake_id);
      if (nextQ.length > 0) this.queuesByPeer.set(job.peer_id, nextQ);
      else this.queuesByPeer.delete(job.peer_id);
      job.state = "cancelled";
      job.phase = "cancelled";
      job.error = safeReason;
      job.finished_at_ms = this.now();
      this.onQueueDirty?.();
      this.onStateChange?.("peer_wake_cancelled", this.publicJob(job));
      this._settleCancelledWaiters(job, safeReason);
      return { found: true, cancelled: true, wake: this.publicJob(job) };
    }
    if (job.state === "running") {
      job._cancelReason = safeReason;
      job._cancelled = true;
      if (typeof job._abort === "function") {
        job._abort(safeReason);
      }
      return { found: true, cancelled: true, wake: this.publicJob(job) };
    }
    return { found: true, cancelled: false, wake: this.publicJob(job) };
  }

  /**
   * Enqueues a wake request into the peer's crash-safe FIFO queue.
   * Starts immediately if idle & unpaused; otherwise drains sequentially when the current wake finishes.
   */
  enqueueWake({
    peer,
    envelope,
    explicitSilence,
    channelName = null,
    channelHistory = null,
    channelInstructions = null,
    tierOverride = null,
    silenceTimeoutMs,
    maxDurationMs,
    legacyTimeoutMs,
    sync = false,
  }) {
    const peerId = peer?.peer_id || envelope?.to_peer_id;
    const { silenceMs, maxMs } = resolveWakeTimeouts({
      silenceTimeoutMs,
      maxDurationMs,
      legacyTimeoutMs,
      env: this.env,
    });
    const nowMs = this.now();
    const job = {
      wake_id: `wake_${crypto.randomBytes(6).toString("hex")}`,
      peer_id: peerId,
      runtime: peer?.runtime || "custom",
      peer_snapshot: peer ? { ...peer } : null,
      envelope: { ...envelope },
      message_id: envelope?.message_id || null,
      thread_id: envelope?.thread_id || null,
      coalesced_message_ids: [envelope?.message_id].filter(Boolean),
      channel_name: channelName || null,
      channel_history: Array.isArray(channelHistory) ? channelHistory : null,
      channel_instructions: typeof channelInstructions === "string" && channelInstructions.trim() ? channelInstructions.trim() : null,
      tier_override: mergeMonotonicTierCap(tierOverride, null),
      silence_ms: silenceMs,
      _explicitSilence:
        explicitSilence !== undefined
          ? Boolean(explicitSilence)
          : Boolean(silenceTimeoutMs !== undefined || legacyTimeoutMs !== undefined),
      max_ms: maxMs,
      sync: Boolean(sync),
      state: "queued",
      phase: "queued",
      pid: null,
      session_ref: peer?.session_ref || null,
      bytes_received: 0,
      events_received: 0,
      queued_at_ms: nowMs,
      started_at_ms: null,
      last_activity_at_ms: nowMs,
      finished_at_ms: null,
      error: null,
      answer_message_id: null,
      _waiters: [],
    };

    const q = this.queuesByPeer.get(peerId) || [];
    if (q.length >= MAX_WAKE_QUEUE_PER_PEER) {
      const dropped = q.shift();
      if (dropped) {
        dropped.state = "cancelled";
        dropped.phase = "cancelled";
        dropped.error = "Evicted by newer wake queue items";
        dropped.finished_at_ms = nowMs;
        this.onStateChange?.("peer_wake_cancelled", this.publicJob(dropped));
        this._settleCancelledWaiters(dropped, dropped.error);
      }
    }
    q.push(job);
    this.queuesByPeer.set(peerId, q);
    this._recordJob(job);
    this.onQueueDirty?.();
    this.onStateChange?.("peer_wake_queued", this.publicJob(job));

    const willStartImmediately = !this.activeByPeer.has(peerId) && !this.pausedPeers.has(peerId);
    if (willStartImmediately) {
      this._scheduleDrain(peerId);
    }

    const promise = new Promise((resolve) => {
      job._waiters.push(resolve);
    });
    return {
      wake: this.publicJob(job),
      startedImmediately: willStartImmediately,
      promise,
    };
  }

  _scheduleDrain(peerId) {
    if (this._stopped) return;
    setImmediate(() => {
      this._drainPeer(peerId).catch(() => {});
    });
  }

  async _drainPeer(peerId) {
    if (this._stopped) return;
    if (this.activeByPeer.has(peerId) || this.pausedPeers.has(peerId)) return;
    const q = this.queuesByPeer.get(peerId);
    if (!q || q.length === 0) {
      this.queuesByPeer.delete(peerId);
      return;
    }

    const batch = coalesceWakeHead(q);
    if (batch.length === 0) return;
    q.splice(0, batch.length);
    if (q.length === 0) this.queuesByPeer.delete(peerId);

    const primary = batch[batch.length - 1];
    const mergedEnvelope = mergeCoalescedEnvelopes(batch);
    const allWaiters = batch.flatMap((it) => it._waiters || []);
    const allMsgIds = batch.map((it) => it.envelope?.message_id).filter(Boolean);

    // Mark superseded items in the coalesced batch cleanly
    for (let i = 0; i < batch.length - 1; i += 1) {
      batch[i].state = "coalesced";
      batch[i].phase = "coalesced";
      batch[i].finished_at_ms = this.now();
      batch[i].coalesced_into_wake_id = primary.wake_id;
    }
    primary.envelope = mergedEnvelope;
    primary.coalesced_message_ids = allMsgIds;
    primary.tier_override = batch.reduce(
      (acc, b) => mergeMonotonicTierCap(acc, b.tier_override),
      null,
    );
    primary.silence_ms = batch.some((b) => b.silence_ms === 0) ? 0 : Math.max(...batch.map((b) => b.silence_ms));
    primary._explicitSilence = batch.some((b) => Boolean(b._explicitSilence));
    primary.max_ms = batch.some((b) => b.max_ms === 0) ? 0 : Math.max(...batch.map((b) => b.max_ms));
    primary.state = "running";
    primary.phase = "starting";
    primary.started_at_ms = this.now();
    primary.last_activity_at_ms = primary.started_at_ms;
    this._recordJob(primary);
    this.activeByPeer.set(peerId, primary);
    this.onQueueDirty?.();
    this.onStateChange?.("peer_wake_started", this.publicJob(primary));

    let result = { woken: false, reason: "Unknown wake failure" };
    try {
      const livePeer = this.resolvePeer?.(peerId) || primary.peer_snapshot;
      if (livePeer?.session_ref && !primary.session_ref) {
        primary.session_ref = livePeer.session_ref;
      }
      result = await this._executeWakeJob(primary, livePeer);
    } catch (err) {
      result = {
        woken: false,
        reason: scrubSecretsFromText(err instanceof Error ? err.message : String(err)).slice(0, 600),
      };
    }

    primary.finished_at_ms = this.now();
    delete primary._abort;

    if (result?.sessionRef && !primary.session_ref) {
      primary.session_ref = result.sessionRef;
    }
    if (result?.sessionRef) {
      try {
        this.onSessionCaptured?.(peerId, result.sessionRef);
      } catch {
        // Ignore callback error.
      }
    }

    const safeCall = (fn) => {
      try {
        fn?.();
      } catch {
        // Never allow user callback exceptions to wedge the peer wake FIFO.
      }
    };
    try {
      if (primary._cancelled) {
        primary.state = "cancelled";
        primary.phase = "cancelled";
        primary.error = primary._cancelReason || "Cancelled";
        safeCall(() => this.onStateChange?.("peer_wake_cancelled", this.publicJob(primary)));
        safeCall(() => this.onWakeFailed?.(primary, result));
      } else if (result?.timedOut) {
        primary.state = "timed_out";
        primary.phase = "timed_out";
        primary.error = result.reason || "Wake timed out";
        safeCall(() => this.onStateChange?.("peer_wake_timed_out", this.publicJob(primary)));
        safeCall(() => this.onWakeFailed?.(primary, result));
      } else if (result?.woken) {
        primary.state = "completed";
        primary.phase = "done";
        primary.error = null;
        try {
          const answerInfo = await this.onWakeCompleted?.(primary, result);
          if (answerInfo?.message_id) {
            primary.answer_message_id = answerInfo.message_id;
          }
        } catch (cbErr) {
          primary.error = scrubSecretsFromText(cbErr instanceof Error ? cbErr.message : String(cbErr)).slice(0, 600);
        }
        safeCall(() => this.onStateChange?.("peer_wake_completed", this.publicJob(primary)));
      } else {
        primary.state = "failed";
        primary.phase = "failed";
        primary.error = result?.reason || "Peer wake failed";
        safeCall(() => this.onStateChange?.("peer_wake_failed", this.publicJob(primary)));
        safeCall(() => this.onWakeFailed?.(primary, result));
      }
    } finally {
      this.activeByPeer.delete(peerId);
      safeCall(() => this.onQueueDirty?.());

      const finalPayload = { ...result, wake: this.publicJob(primary) };
      for (const resolve of allWaiters) {
        try {
          resolve(finalPayload);
        } catch {
          // Ignore waiter errors.
        }
      }

      // Drain the next FIFO item for this peer automatically!
      if (!this._stopped && !this.pausedPeers.has(peerId) && (this.queuesByPeer.get(peerId)?.length || 0) > 0) {
        this._scheduleDrain(peerId);
      }
    }
  }

  _executeWakeJob(job, peer) {
    const resolvedArtifacts = this.resolveArtifacts ? this.resolveArtifacts(job.envelope) : [];
    const useStreaming = !this.useCustomExec;
    const built = this.buildCommand(peer, job.envelope.body, {
      envelope: job.envelope,
      resolvedArtifacts,
      streamJson: useStreaming,
      channelName: job.channel_name,
      channelHistory: job.channel_history,
      channelInstructions: job.channel_instructions,
      maxMs: job.max_ms,
      ...(job.tier_override ? { tierOverride: job.tier_override } : {}),
    });
    if (!built) {
      return Promise.resolve({
        woken: false,
        reason: `Runtime "${peer?.runtime || job.runtime}" does not support headless wake; delivered to inbox.`,
      });
    }

    const builtCwdRejectedAsTcc =
      this.platform === "darwin" &&
      Boolean(built.cwd) &&
      Boolean(this.homeDir) &&
      resolvesToMacOsTccPath(built.cwd, this.homeDir);
    const wakeHome = this.useCustomExec
      ? { effectiveHome: this.homeDir, shadowed: false, skippedPaths: [], cleanup: () => {} }
      : prepareTccSafeWakeHome({
          homeDir: this.homeDir,
          platform: this.platform,
          env: this.env,
          forceShadow: builtCwdRejectedAsTcc && built.bin === "claude",
        });
    let cwd;
    let childEnv;
    try {
      const rawCwd = resolveSafeWakeCwd(built.cwd, { homeDir: this.homeDir, platform: this.platform });
      // If wake cwd canonicalizes to real homeDir while TCC shadow HOME is active, run inside shadow HOME
      // so runtimes scanning `${cwd}/.claude/skills` or `${cwd}/.agents/skills` cannot hit TCC symlinks.
      const remappedToShadow = wakeHome.shadowed && isSameCanonicalPath(rawCwd, this.homeDir);
      cwd = remappedToShadow ? wakeHome.effectiveHome : rawCwd;
      if (remappedToShadow && built.bin === "claude") {
        aliasClaudeShadowProjectDir({
          realHome: this.homeDir,
          shadowHome: wakeHome.effectiveHome,
          rawCwd,
          originalCwd: built.cwd || null,
          sessionRef: job.session_ref || peer?.session_ref || null,
          env: this.env,
        });
      }
      childEnv = buildChildEnv({
        env: this.env,
        homeDir: wakeHome.effectiveHome,
        realHomeDir: this.homeDir,
        socketPath: this.socketPath,
        cwd,
        shadowed: wakeHome.shadowed,
        tierOverride: mergeMonotonicTierCap(job.tier_override, built.tier === "observe" ? "observe" : null),
        platform: this.platform,
        hopDepth: job.envelope?.hop_depth || 0,
        traceId: job.envelope?.trace_id || null,
      });
    } catch (envErr) {
      wakeHome.cleanup();
      return Promise.resolve({
        woken: false,
        reason: scrubSecretsFromText(envErr instanceof Error ? envErr.message : String(envErr)).slice(0, 600),
      });
    }

    // Compatibility path when tests inject a custom execImpl mock
    if (this.useCustomExec && typeof this.execImpl === "function") {
      return new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        let child = null;
        job._abort = (reason) => {
          try {
            child?.kill?.("SIGTERM");
          } catch {
            // Ignore kill error.
          }
          finish({ woken: false, cancelled: true, reason: scrubSecretsFromText(String(reason || "Cancelled")).slice(0, 600) });
        };
        child = this.execImpl(
          built.bin,
          built.args,
          { cwd, env: childEnv, ...(job.silence_ms > 0 ? { timeout: job.silence_ms } : {}), maxBuffer: MAX_WAKE_OUTPUT_BYTES },
          (err, stdout, stderr) => {
            if (err) {
              finish({
                woken: false,
                timedOut: Boolean(err.killed && err.signal),
                reason: scrubSecretsFromText(String(err.message || "Peer wake failed")).slice(0, 600),
                stderr: scrubSecretsFromText(String(stderr || "")).slice(0, 600),
              });
              return;
            }
            const answerText = scrubSecretsFromText(String(stdout || "").trim()).slice(0, this.maxBodyChars);
            if (!answerText) {
              finish({
                woken: false,
                reason: scrubSecretsFromText(String(stderr || "").trim()).slice(0, 400) || "Headless wake returned empty stdout",
              });
              return;
            }
            job.bytes_received = Buffer.byteLength(answerText, "utf8");
            job.events_received += 1;
            job.last_activity_at_ms = this.now();
            finish({ woken: true, answer: answerText });
          },
        );
        if (child?.pid) job.pid = child.pid;
        child?.stdin?.end?.();
      });
    }

    // Production streaming spawn with silence timeout + hard max duration ceiling
    return new Promise((resolve) => {
      let settled = false;
      let child = null;
      let watchdog = null;
      let killEscalationAtMs = null;
      let timedOut = false;
      let timeoutReason = null;

      let stdoutLineBuf = "";
      let discardingOversizedLine = false;
      const stdoutDecoder = new StringDecoder("utf8");
      const plainStdoutChunks = [];
      let stdoutTotalBytes = 0;
      const stderrChunks = [];
      let stderrTotalBytes = 0;

      let capturedSessionRef = job.session_ref || null;
      let finalResultText = null;
      let lastAssistantText = null;
      let priorTurnFallback = null;
      let sawToolSinceLastText = false;
      const agyDeltas = [];
      let agyDeltasLen = 0;
      let streamErrorText = null;
      let sawStructuredJson = false;

      job._cleanup = wakeHome.cleanup;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (watchdog) clearInterval(watchdog);
        delete job._cleanup;
        wakeHome.cleanup();
        if (outcome && !outcome.woken) {
          if (typeof outcome.reason === "string" && outcome.reason) {
            outcome.reason = scrubSecretsFromText(outcome.reason).slice(0, 600);
          }
          if (!outcome.cancelled && !outcome.recovery_hint) {
            outcome.recovery_hint = buildWakeRecoveryHint({
              runtime: peer?.runtime || job.runtime,
              reason: outcome.reason || "",
              stderr: outcome.stderr || "",
              bytesReceived: job.bytes_received || 0,
            });
          }
        }
        resolve(outcome);
      };

      const isPosixDetached = process.platform !== "win32";
      const signalChildTree = (sig) => {
        if (!child) return;
        if (isPosixDetached && typeof child.pid === "number" && child.pid > 0) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // Fall through to direct child.kill if group already exited or custom spawn wasn't detached.
          }
        }
        try {
          child.kill(sig);
        } catch {
          // Ignore kill error.
        }
      };

      const terminateChild = (reason, isTimeout = false, immediateKill = false) => {
        if (isTimeout) {
          timedOut = true;
          timeoutReason = reason;
        }
        if (child && child.exitCode === null && child.signalCode === null) {
          signalChildTree(immediateKill ? "SIGKILL" : "SIGTERM");
        }
        // Always arm escalation so open grandchild stdio pipes cannot wedge the peer queue
        if (killEscalationAtMs === null) {
          killEscalationAtMs = immediateKill ? this.now() : this.now() + this.killGraceMs;
        }
      };

      job._abort = (reason, immediateKill = false) => {
        terminateChild(reason || "Cancelled", false, immediateKill);
      };

      try {
        child = this.spawnImpl(built.bin, built.args, {
          cwd,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
          ...(isPosixDetached ? { detached: true } : {}),
        });
      } catch (spawnErr) {
        return finish({
          woken: false,
          reason: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
        });
      }

      if (child?.pid) job.pid = child.pid;
      child?.once?.("spawn", () => {
        if (job.bytes_received === 0) {
          job.last_activity_at_ms = this.now();
        }
      });

      const processLine = (rawLine) => {
        const line = String(rawLine || "").trim();
        if (!line) return;
        if (!built.streamJson) {
          job.last_activity_at_ms = this.now();
          job.events_received += 1;
          return;
        }
        const ev = parseRuntimeStreamLine(peer?.runtime || job.runtime, line);
        if (ev.structured) sawStructuredJson = true;
        if (ev.activity) {
          job.last_activity_at_ms = this.now();
          job.events_received += 1;
        }
        if (ev.phase && ev.phase !== job.phase) {
          job.phase = ev.phase;
          try {
            this.onStateChange?.("peer_wake_phase", this.publicJob(job));
          } catch {
            // Ignore callback error.
          }
        }
        if (ev.sessionRef && !capturedSessionRef) {
          capturedSessionRef = ev.sessionRef;
          job.session_ref = ev.sessionRef;
        }
        if (ev.phase === "tool") {
          sawToolSinceLastText = true;
        }
        if (typeof ev.finalText === "string" && ev.finalText.trim()) {
          finalResultText = ev.finalText;
        }
        if (typeof ev.assistantText === "string" && ev.assistantText.trim()) {
          lastAssistantText = ev.assistantText;
          agyDeltas.length = 0;
          agyDeltasLen = 0;
          sawToolSinceLastText = false;
        }
        if (typeof ev.deltaText === "string") {
          if (sawToolSinceLastText) {
            const prevText =
              (typeof lastAssistantText === "string" && lastAssistantText.trim()) ||
              (agyDeltas.length > 0 ? agyDeltas.join("").trim() : "");
            if (prevText) priorTurnFallback = prevText;
            lastAssistantText = null;
            agyDeltas.length = 0;
            agyDeltasLen = 0;
            sawToolSinceLastText = false;
          } else if (lastAssistantText) {
            priorTurnFallback = lastAssistantText.trim() || priorTurnFallback;
            lastAssistantText = null;
          }
          if (agyDeltasLen < this.maxBodyChars) {
            const take = ev.deltaText.slice(0, this.maxBodyChars - agyDeltasLen);
            agyDeltas.push(take);
            agyDeltasLen += take.length;
          }
        }
        if (ev.errorText) {
          streamErrorText = scrubSecretsFromText(String(ev.errorText)).slice(0, 600);
        }
      };

      child.stdout?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        job.bytes_received += buf.length;
        if (stdoutTotalBytes < MAX_WAKE_OUTPUT_BYTES) {
          const slice = buf.subarray(0, MAX_WAKE_OUTPUT_BYTES - stdoutTotalBytes);
          plainStdoutChunks.push(slice);
          stdoutTotalBytes += slice.length;
        }
        let text = stdoutDecoder.write(buf);
        if (discardingOversizedLine) {
          const nlPos = text.indexOf("\n");
          job.last_activity_at_ms = this.now();
          job.events_received += 1;
          if (nlPos === -1) return;
          discardingOversizedLine = false;
          text = text.slice(nlPos + 1);
        }
        stdoutLineBuf += text;
        let nlIdx;
        while ((nlIdx = stdoutLineBuf.indexOf("\n")) !== -1) {
          const line = stdoutLineBuf.slice(0, nlIdx);
          stdoutLineBuf = stdoutLineBuf.slice(nlIdx + 1);
          processLine(line);
        }
        if (stdoutLineBuf.length > MAX_WAKE_OUTPUT_BYTES) {
          // Drop only this oversized single line and keep parsing subsequent lines cleanly
          stdoutLineBuf = "";
          discardingOversizedLine = true;
          job.last_activity_at_ms = this.now();
          job.events_received += 1;
        }
      });

      child.stderr?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        job.bytes_received += buf.length;
        // Real stderr output (progress logs, tool traces) also resets silence.
        if (buf.toString("utf8").trim().length > 0) {
          job.last_activity_at_ms = this.now();
          job.events_received += 1;
        }
        if (stderrTotalBytes < 64 * 1024) {
          const slice = buf.subarray(0, 64 * 1024 - stderrTotalBytes);
          stderrChunks.push(slice);
          stderrTotalBytes += slice.length;
        }
      });

      // Constant-interval watchdog checking silence & hard wall-clock ceiling (CodeQL-safe!)
      watchdog = setInterval(() => {
        const t = this.now();
        if (killEscalationAtMs !== null) {
          if (t >= killEscalationAtMs) {
            signalChildTree("SIGKILL");
            try {
              child?.stdout?.destroy?.();
              child?.stderr?.destroy?.();
            } catch {
              // Ignore stream destroy error.
            }
            finish({
              woken: false,
              timedOut,
              cancelled: Boolean(job._cancelled),
              reason: timeoutReason || job._cancelReason || "Wake process did not exit after SIGTERM",
              sessionRef: capturedSessionRef,
            });
          }
          return;
        }
        const silentFor = t - (job.last_activity_at_ms || job.started_at_ms || t);
        const totalElapsed = t - (job.started_at_ms || t);
        const hasExplicitStartupEnv =
          this.env?.HIVRA_WAKE_STARTUP_MS !== undefined && String(this.env.HIVRA_WAKE_STARTUP_MS).trim() !== "";
        const configuredStartupMs = clampOrZero(
          this.env?.HIVRA_WAKE_STARTUP_MS,
          DEFAULT_WAKE_STARTUP_SILENCE_MS,
          MIN_WAKE_SILENCE_MS,
          MAX_WAKE_SILENCE_MS,
        );
        const applyStartupCeiling =
          Boolean(built.streamJson) &&
          job.bytes_received === 0 &&
          job.silence_ms > 0 &&
          configuredStartupMs > 0 &&
          (!job._explicitSilence || hasExplicitStartupEnv);
        const silenceThresholdMs = applyStartupCeiling
          ? Math.min(job.silence_ms, configuredStartupMs)
          : job.silence_ms;
        if (silenceThresholdMs > 0 && silentFor >= silenceThresholdMs) {
          const stderrPreview = scrubSecretsFromText(Buffer.concat(stderrChunks).toString("utf8").trim()).slice(0, 240);
          const stallDetail =
            job.bytes_received === 0
              ? `Wake stalled after ${Math.round(silentFor / 1000)}s with 0 bytes received (phase: ${job.phase || "starting"})${stderrPreview ? ` — ${stderrPreview}` : ""}`
              : `Wake stalled after ${Math.round(silentFor / 1000)}s of silence (phase: ${job.phase || "unknown"})`;
          terminateChild(stallDetail, true);
        } else if (job.max_ms > 0 && totalElapsed >= job.max_ms) {
          terminateChild(
            `Wake reached max duration limit of ${Math.round(job.max_ms / 1000)}s`,
            true,
          );
        }
      }, this.pollIntervalMs);
      watchdog.unref?.();

      child.on("error", (err) => {
        finish({
          woken: false,
          reason: err instanceof Error ? err.message : String(err),
          sessionRef: capturedSessionRef,
        });
      });

      child.on("close", (code, signal) => {
        const trailing = stdoutDecoder.end();
        if (trailing) stdoutLineBuf += trailing;
        if (stdoutLineBuf.trim()) {
          processLine(stdoutLineBuf);
          stdoutLineBuf = "";
        }
        const stderrText = scrubSecretsFromText(Buffer.concat(stderrChunks).toString("utf8").trim()).slice(0, 600);
        if (job._cancelled) {
          return finish({
            woken: false,
            cancelled: true,
            reason: job._cancelReason || "Cancelled",
            stderr: stderrText,
            sessionRef: capturedSessionRef,
          });
        }
        if (timedOut) {
          return finish({
            woken: false,
            timedOut: true,
            reason: timeoutReason || "Wake timed out",
            stderr: stderrText,
            sessionRef: capturedSessionRef,
          });
        }
        if (code !== 0) {
          return finish({
            woken: false,
            reason: streamErrorText || stderrText || `Peer wake exited with code ${code ?? signal}`,
            stderr: stderrText,
            sessionRef: capturedSessionRef,
          });
        }
        if (streamErrorText) {
          return finish({
            woken: false,
            reason: streamErrorText,
            stderr: stderrText,
            sessionRef: capturedSessionRef,
          });
        }

        let extracted = "";
        if (built.streamJson && sawStructuredJson) {
          extracted =
            (typeof finalResultText === "string" && finalResultText.trim()) ||
            (typeof lastAssistantText === "string" && lastAssistantText.trim()) ||
            (agyDeltas.length > 0 ? agyDeltas.join("").trim() : "") ||
            (typeof priorTurnFallback === "string" ? priorTurnFallback.trim() : "");
        } else {
          extracted = Buffer.concat(plainStdoutChunks).toString("utf8").trim();
        }
        const answerText = scrubSecretsFromText(extracted).slice(0, this.maxBodyChars);
        if (!answerText) {
          return finish({
            woken: false,
            reason: stderrText || (built.streamJson && sawStructuredJson ? "Headless wake produced no assistant text" : "Headless wake returned empty stdout"),
            stderr: stderrText,
            sessionRef: capturedSessionRef,
          });
        }
        finish({
          woken: true,
          answer: answerText,
          sessionRef: capturedSessionRef,
        });
      });
    });
  }

  exportSnapshot() {
    const queued = [];
    const serializeItem = (item) => ({
      wake_id: item.wake_id,
      peer_id: item.peer_id,
      runtime: item.runtime,
      peer_snapshot: item.peer_snapshot,
      envelope: item.envelope,
      coalesced_message_ids: Array.isArray(item.coalesced_message_ids) && item.coalesced_message_ids.length > 0
        ? item.coalesced_message_ids
        : [item.envelope.message_id],
      session_ref: item.session_ref || item.peer_snapshot?.session_ref || null,
      channel_name: item.channel_name,
      channel_history: item.channel_history,
      channel_instructions: item.channel_instructions || null,
      tier_override: item.tier_override || null,
      silence_ms: item.silence_ms,
      explicit_silence: Boolean(item._explicitSilence),
      max_ms: item.max_ms,
      queued_at_ms: item.queued_at_ms,
    });
    // Include active non-sync wakes so a crash or restart re-queues interrupted work
    for (const active of this.activeByPeer.values()) {
      if (active.state === "running" && !active.sync && !active._cancelled) {
        queued.push(serializeItem(active));
      }
    }
    for (const items of this.queuesByPeer.values()) {
      for (const item of items) {
        if (item.state !== "queued") continue;
        queued.push(serializeItem(item));
      }
    }
    return {
      paused_peers: [...this.pausedPeers],
      queued,
    };
  }

  importSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return 0;
    if (Array.isArray(snapshot.paused_peers)) {
      for (const peerId of snapshot.paused_peers) {
        if (typeof peerId === "string" && peerId.trim()) this.pausedPeers.add(peerId.trim());
      }
    }
    let restored = 0;
    if (Array.isArray(snapshot.queued)) {
      for (const item of snapshot.queued) {
        if (!item?.peer_id || !item?.envelope?.message_id) continue;
        const q = this.queuesByPeer.get(item.peer_id) || [];
        if (q.length >= MAX_WAKE_QUEUE_PER_PEER) continue;
        const coalescedIds =
          Array.isArray(item.coalesced_message_ids) && item.coalesced_message_ids.length > 0
            ? item.coalesced_message_ids.filter((id) => typeof id === "string" && id.trim())
            : Array.isArray(item.envelope?.coalesced_message_ids) && item.envelope.coalesced_message_ids.length > 0
              ? item.envelope.coalesced_message_ids.filter((id) => typeof id === "string" && id.trim())
              : [item.envelope.message_id];
        const restoredJob = {
          wake_id: item.wake_id || `wake_${crypto.randomBytes(6).toString("hex")}`,
          peer_id: item.peer_id,
          runtime: item.runtime || item.peer_snapshot?.runtime || "custom",
          peer_snapshot: item.peer_snapshot || null,
          envelope: item.envelope,
          message_id: item.envelope.message_id,
          thread_id: item.envelope.thread_id || null,
          coalesced_message_ids: coalescedIds.length > 0 ? coalescedIds : [item.envelope.message_id],
          channel_name: item.channel_name || null,
          channel_history: Array.isArray(item.channel_history) ? item.channel_history : null,
          channel_instructions: typeof item.channel_instructions === "string" ? item.channel_instructions : null,
          tier_override: mergeMonotonicTierCap(item.tier_override, null),
          silence_ms: clampOrZero(item.silence_ms, DEFAULT_WAKE_SILENCE_MS, MIN_WAKE_SILENCE_MS, MAX_WAKE_SILENCE_MS),
          _explicitSilence: Boolean(item.explicit_silence),
          max_ms: clampOrZero(item.max_ms, DEFAULT_WAKE_MAX_DURATION_MS, MIN_WAKE_SILENCE_MS, MAX_WAKE_MAX_DURATION_MS),
          sync: false,
          state: "queued",
          phase: "queued",
          pid: null,
          session_ref: item.session_ref || item.peer_snapshot?.session_ref || null,
          bytes_received: 0,
          events_received: 0,
          queued_at_ms: Number(item.queued_at_ms) || this.now(),
          started_at_ms: null,
          last_activity_at_ms: Number(item.queued_at_ms) || this.now(),
          finished_at_ms: null,
          error: null,
          answer_message_id: null,
          _waiters: [],
        };
        q.push(restoredJob);
        this.queuesByPeer.set(item.peer_id, q);
        this._recordJob(restoredJob);
        restored += 1;
      }
      for (const peerId of this.queuesByPeer.keys()) {
        if (!this.pausedPeers.has(peerId)) {
          this._scheduleDrain(peerId);
        }
      }
    }
    return restored;
  }

  stop() {
    this._stopped = true;
    const reason = "Mesh daemon shutting down";
    for (const job of this.activeByPeer.values()) {
      job._cancelled = true;
      job._cancelReason = reason;
      try {
        job._abort?.(reason, true);
      } catch {
        // Ignore shutdown abort errors.
      }
      try {
        job._cleanup?.();
        delete job._cleanup;
      } catch {
        // Ignore shutdown temp cleanup errors.
      }
    }
    for (const items of this.queuesByPeer.values()) {
      for (const job of items) {
        job.state = "cancelled";
        job.phase = "cancelled";
        job.error = reason;
        job.finished_at_ms = this.now();
        this._settleCancelledWaiters(job, reason);
      }
    }
    this.queuesByPeer.clear();
  }
}
