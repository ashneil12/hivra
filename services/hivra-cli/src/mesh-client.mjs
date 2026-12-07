import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runCaptureHook } from "../../hivra-agent-link/src/capture-hook.mjs";
import { formatOnlineAgentsContext, formatPeerLine } from "../../hivra-agent-link/src/peer-roster.mjs";
import { loadFeatures } from "./config.mjs";
import { resolveEffectiveMemoryMode } from "./local-gbrain.mjs";
import { captureLocalTurnNote, createVerifiedCheckpoint, evaluateSessionAntiDelusion } from "./local-memory.mjs";
import { getMemoryBriefSafe, getSharedMemoryLocalStatus, runMemoryCommand } from "./memory-bridge.mjs";
import { isSecretPath } from "./move-engine.mjs";
import {
  DEFAULT_WAKE_MAX_DURATION_MS,
  formatUntrustedPeerEnvelope,
  MAX_HOP_DEPTH,
  resolveMeshSocketPath,
} from "./mesh-daemon.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN_PATH = path.resolve(__dirname, "..", "bin", "hivra.mjs");

export { resolveMeshSocketPath, formatUntrustedPeerEnvelope };

function readTcpDiscovery(socketPath) {
  const file = `${socketPath}.json`;
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed?.host && Number.isInteger(parsed?.port) && typeof parsed?.token === "string") {
      return parsed;
    }
  } catch {
    // Ignore malformed discovery file.
  }
  return null;
}

export function meshHttpRequest({
  socketPath = resolveMeshSocketPath(),
  method = "GET",
  reqPath = "/v1/health",
  body = null,
  timeoutMs = 2000,
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {};
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const tcp = process.platform === "win32" || (!fs.existsSync(socketPath) && fs.existsSync(`${socketPath}.json`))
      ? readTcpDiscovery(socketPath)
      : null;
    if (tcp?.token) {
      headers.Authorization = `Bearer ${tcp.token}`;
    }
    const reqOpts = tcp
      ? { host: tcp.host, port: tcp.port, method, path: reqPath, headers }
      : { socketPath, method, path: reqPath, headers };
    const req = http.request(reqOpts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = { raw };
        }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Mesh request timed out after ${timeoutMs}ms`));
      });
    }
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export async function isMeshDaemonHealthy({ socketPath = resolveMeshSocketPath(), timeoutMs = 400 } = {}) {
  if (!fs.existsSync(socketPath) && !fs.existsSync(`${socketPath}.json`)) return false;
  try {
    const res = await meshHttpRequest({ socketPath, reqPath: "/v1/health", timeoutMs });
    return res.status === 200 && Boolean(res.body?.ok);
  } catch {
    return false;
  }
}

function acquireStartupLock(lockPath, staleMs = 5000) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") return false;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

export async function ensureMeshDaemon({
  socketPath = resolveMeshSocketPath(),
  env = process.env,
  waitMs = 1500,
} = {}) {
  if (await isMeshDaemonHealthy({ socketPath })) {
    return { started: false, socketPath };
  }

  const lockPath = `${socketPath}.start.lock`;
  const acquired = acquireStartupLock(lockPath);
  try {
    if (acquired) {
      if (await isMeshDaemonHealthy({ socketPath, timeoutMs: 200 })) {
        return { started: false, socketPath };
      }
      const child = spawn(process.execPath, [CLI_BIN_PATH, "mesh", "serve", "--socket", socketPath], {
        env: { ...env, HIVRA_MESH_SOCKET: socketPath },
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    }

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (await isMeshDaemonHealthy({ socketPath, timeoutMs: 250 })) {
        return { started: acquired, socketPath };
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    return { started: false, socketPath, warning: "Mesh daemon did not become healthy in time" };
  } finally {
    if (acquired) {
      try {
        if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
      } catch {
        // Ignore lock cleanup error.
      }
    }
  }
}

export async function stopMeshDaemon({
  socketPath = resolveMeshSocketPath(),
  timeoutMs = 1500,
} = {}) {
  const tcpDiscoveryPath = `${socketPath}.json`;
  const existed = fs.existsSync(socketPath) || fs.existsSync(tcpDiscoveryPath);
  if (!existed) {
    return { stopped: false, alreadyStopped: true, socketPath };
  }
  try {
    await meshHttpRequest({
      socketPath,
      method: "POST",
      reqPath: "/v1/shutdown",
      body: {},
      timeoutMs: Math.min(timeoutMs, 800),
    });
  } catch {
    // Daemon may already be dead with a stale socket/discovery file.
  }

  const deadline = Date.now() + Math.min(timeoutMs, 600);
  while (Date.now() < deadline) {
    if (!fs.existsSync(socketPath) && !fs.existsSync(tcpDiscoveryPath)) {
      return { stopped: true, alreadyStopped: false, socketPath };
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  for (const stale of [socketPath, tcpDiscoveryPath]) {
    if (fs.existsSync(stale)) {
      try {
        fs.unlinkSync(stale);
      } catch {
        // Ignore cleanup error.
      }
    }
  }
  return { stopped: true, alreadyStopped: false, socketPath };
}

/**
 * Zero-fork git branch reader (<0.1ms): walks upward for .git/HEAD (supporting
 * both standard repositories and git worktree pointer files).
 */
export function detectGitBranchSafe(cwd = process.cwd()) {
  try {
    let dir = path.resolve(cwd || process.cwd());
    for (let depth = 0; depth < 24; depth += 1) {
      const dotGit = path.join(dir, ".git");
      if (fs.existsSync(dotGit)) {
        const stat = fs.statSync(dotGit);
        let headPath = null;
        if (stat.isDirectory()) {
          headPath = path.join(dotGit, "HEAD");
        } else if (stat.isFile()) {
          const pointer = fs.readFileSync(dotGit, "utf8").trim();
          const match = pointer.match(/^gitdir:\s*(.+)$/i);
          if (match) {
            const gitDir = path.resolve(dir, match[1].trim());
            headPath = path.join(gitDir, "HEAD");
          }
        }
        if (headPath && fs.existsSync(headPath)) {
          const head = fs.readFileSync(headPath, "utf8").trim();
          if (head.startsWith("ref: refs/heads/")) {
            return head.slice("ref: refs/heads/".length).trim();
          }
          if (head.startsWith("ref: ")) {
            return head.slice("ref: ".length).trim();
          }
          return head ? head.slice(0, 10) : null;
        }
        return null;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Ignore unreadable paths.
  }
  return null;
}

export function deriveLocalPeerId({ runtime, cwd = process.cwd(), sessionRef, env = process.env } = {}) {
  const effectiveRuntime =
    runtime ||
    (env?.ANTIGRAVITY_CONVERSATION_ID || env?.ANTIGRAVITY_LS_ADDRESS ? "antigravity" : "local-cli");
  const effectiveSessionRef =
    sessionRef !== undefined
      ? sessionRef
      : effectiveRuntime === "antigravity"
        ? env?.ANTIGRAVITY_CONVERSATION_ID
        : undefined;
  runtime = effectiveRuntime;
  sessionRef = effectiveSessionRef;
  const safeRuntime = String(runtime || "local-cli")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 32);
  const folder = path
    .basename(cwd || process.cwd())
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 48);
  const base = `local:${safeRuntime}:${folder || "workspace"}`;
  if (typeof sessionRef === "string" && sessionRef.trim()) {
    const shortId = sessionRef
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .slice(-8);
    if (shortId) return `${base}:${shortId}`;
  }
  return base;
}

export async function listPeersWithMeta({ socketPath = resolveMeshSocketPath(), location, timeoutMs = 1500 } = {}) {
  const qs = location ? `?location=${encodeURIComponent(location)}` : "";
  const res = await meshHttpRequest({ socketPath, reqPath: `/v1/peers${qs}`, timeoutMs });
  if (res.status !== 200) {
    throw new Error(res.body?.error || `Failed to list peers (HTTP ${res.status})`);
  }
  return {
    peers: res.body?.peers || [],
    offlineAliases: res.body?.offline_aliases || [],
  };
}

export async function listPeers({ socketPath = resolveMeshSocketPath(), location, timeoutMs = 1500 } = {}) {
  const { peers } = await listPeersWithMeta({ socketPath, location, timeoutMs });
  return peers;
}

export async function reportPresence(record, { socketPath = resolveMeshSocketPath(), timeoutMs = 400 } = {}) {
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: "/v1/presence",
    body: record,
    timeoutMs,
  });
  return res.body;
}

const OVERSIZED_BODY_SPILL_CHARS = 6500;

export function collectLocalGitSummary(cwd = process.cwd()) {
  const resolved = path.resolve(cwd || process.cwd());
  const branch = detectGitBranchSafe(resolved);
  let headSha = null;
  let changedFiles = [];
  try {
    headSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: resolved,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim() || null;
  } catch {
    headSha = null;
  }
  try {
    const statusOut = execFileSync("git", ["status", "--short"], {
      cwd: resolved,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    changedFiles = statusOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^(\S+)\s+(.+)$/);
        if (!match) return null;
        const relPath = match[2].trim();
        if (isSecretPath(relPath)) return null;
        return `${match[1]} ${relPath}`;
      })
      .filter(Boolean)
      .slice(0, 20);
  } catch {
    changedFiles = [];
  }
  return { branch, headSha, changedFiles };
}

const WRAP_TRIM_CHARS = new Set(["'", '"', "`", "(", ")", "[", "]", "{", "}", "<", ">", ",", ";", ":", "!", "?"]);

function stripTokenWrappers(raw) {
  const s = String(raw || "");
  let start = 0;
  let end = s.length;
  while (start < end && WRAP_TRIM_CHARS.has(s[start])) start += 1;
  while (end > start && (WRAP_TRIM_CHARS.has(s[end - 1]) || s[end - 1] === ".")) end -= 1;
  return s.slice(start, end);
}

export function extractMentionedWorkspaceFiles(text, cwd = process.cwd(), { limit = 5 } = {}) {
  const raw = String(text || "");
  if (!raw || !cwd) return [];
  const resolvedCwd = path.resolve(cwd);
  const prefix = resolvedCwd.endsWith(path.sep) ? resolvedCwd : resolvedCwd + path.sep;
  const seen = new Set();
  const found = [];
  for (const part of raw.split(/\s+/)) {
    if (found.length >= limit) break;
    const token = stripTokenWrappers(part);
    if (!token || token.length > 200) continue;
    if (token.includes("://") || token.includes("..") || path.isAbsolute(token)) continue;
    if (!token.includes("/") && !token.includes(".") && !token.includes("\\")) continue;
    if (isSecretPath(token)) continue;
    const full = path.resolve(resolvedCwd, token);
    if (!full.startsWith(prefix)) continue;
    if (seen.has(token)) continue;
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        seen.add(token);
        found.push(token);
      }
    } catch {
      // Ignore unreadable paths.
    }
  }
  return found;
}

export function buildMessageContextAndArtifacts({
  cwd = process.cwd(),
  body = "",
  files = [],
  memorySlugs = [],
  withGit = true,
  autoAttachFiles = true,
  artifacts = [],
} = {}) {
  const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();
  const gitBranch = detectGitBranchSafe(resolvedCwd);
  const context = {
    repo_root: resolvedCwd,
    repo_label: path.basename(resolvedCwd) || "workspace",
    ...(gitBranch ? { git_branch: gitBranch } : {}),
  };

  const outArtifacts = Array.isArray(artifacts) ? [...artifacts] : [];
  const seenFiles = new Set();
  const combinedFiles = [
    ...(Array.isArray(files) ? files : []),
    ...(autoAttachFiles && body ? extractMentionedWorkspaceFiles(body, resolvedCwd) : []),
  ];
  for (const f of combinedFiles) {
    const clean = String(f || "").trim();
    if (clean && !seenFiles.has(clean) && !isSecretPath(clean)) {
      seenFiles.add(clean);
      outArtifacts.push({ type: "file", value: clean });
    }
  }
  for (const slug of Array.isArray(memorySlugs) ? memorySlugs : []) {
    const clean = String(slug || "").trim();
    if (clean) {
      outArtifacts.push({ type: "memory", value: clean });
    }
  }
  if (withGit) {
    const git = collectLocalGitSummary(resolvedCwd);
    if (git.headSha) {
      outArtifacts.push({ type: "commit", value: git.headSha });
    }
    if (git.changedFiles.length > 0) {
      outArtifacts.push({
        type: "git_status",
        value: git.changedFiles.slice(0, 12).join(", "),
      });
    }
  }

  return { context, artifacts: outArtifacts.slice(0, 10) };
}

async function maybeSpillOversizedBody(body, artifacts, { brainStateDir, fetchImpl = globalThis.fetch, fromPeerId } = {}) {
  const text = String(body || "");
  if (text.length <= OVERSIZED_BODY_SPILL_CHARS) {
    return { body: text, artifacts, spilledSlug: null };
  }
  const memStatus = getSharedMemoryLocalStatus({ brainStateDir });
  if (!memStatus.enrolled) {
    return { body: text.slice(0, 7800), artifacts, spilledSlug: null };
  }
  const slug = `peer-ctx-${crypto.randomBytes(4).toString("hex")}`;
  try {
    const res = await runMemoryCommand(
      "handoff",
      [`Peer context from ${fromPeerId || "agent"}`],
      { slug, body: text, status: "open", from: fromPeerId || "agent" },
      { brainStateDir: memStatus.stateDir, fetchImpl },
    );
    if (res?.ok) {
      const nextArtifacts = [...artifacts, { type: "memory", value: slug }].slice(0, 10);
      const preview = text.slice(0, 1200).trim();
      const compactBody = `${preview}\n\n[Full context (${text.length} chars) saved in Shared Memory — read with: hivra mem read ${slug}]`;
      return { body: compactBody, artifacts: nextArtifacts, spilledSlug: slug };
    }
  } catch {
    // Fall back to bounded truncation if gateway is unreachable.
  }
  return { body: text.slice(0, 7800), artifacts, spilledSlug: null };
}

export async function sendPeerMessage(
  {
    toPeerId,
    body,
    fromPeerId,
    location,
    threadId,
    inReplyTo,
    kind = "note",
    hopDepth,
    traceId,
    artifacts,
    cwd = process.cwd(),
    files = [],
    memorySlugs = [],
    withGit = true,
    ping = true,
    silenceTimeoutMs,
    maxDurationMs,
  },
  { socketPath = resolveMeshSocketPath(), env = process.env, timeoutMs = 4000, brainStateDir, fetchImpl } = {},
) {
  const resolvedFromPeerId = fromPeerId || deriveLocalPeerId({ cwd, env });
  const currentDepth =
    hopDepth !== undefined ? Number(hopDepth) : Number(env?.HIVRA_MESH_DEPTH || 0);
  if (currentDepth > MAX_HOP_DEPTH) {
    throw new Error(`hop_depth_exceeded: current depth ${currentDepth} exceeds max ${MAX_HOP_DEPTH}`);
  }
  const built = buildMessageContextAndArtifacts({ cwd, body, files, memorySlugs, withGit, artifacts });
  const bundledArtifacts = await maybeBundleFilesAsArtifacts(files, built.artifacts, {
    cwd,
    fromPeerId: resolvedFromPeerId,
    threadId,
    socketPath,
  });
  const spilled = await maybeSpillOversizedBody(body, bundledArtifacts, { brainStateDir, fetchImpl, fromPeerId: resolvedFromPeerId });
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: "/v1/messages",
    body: {
      message_id: crypto.randomUUID(),
      thread_id: threadId || crypto.randomUUID(),
      ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
      from_peer_id: resolvedFromPeerId,
      to_peer_id: toPeerId,
      ...(location === "local" || location === "cloud" ? { location } : {}),
      kind,
      delivery_mode: ping ? "wake_async" : "inbox",
      ping: Boolean(ping),
      no_ping: !ping,
      ...(silenceTimeoutMs !== undefined ? { silence_timeout_ms: Number(silenceTimeoutMs) } : {}),
      ...(maxDurationMs !== undefined ? { max_duration_ms: Number(maxDurationMs) } : {}),
      hop_depth: currentDepth,
      trace_id: traceId || crypto.randomUUID(),
      body: spilled.body,
      context: built.context,
      artifacts: spilled.artifacts,
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(res.body?.error || `Failed to send peer message (HTTP ${res.status})`);
    if (res.body?.code) err.code = res.body.code;
    if (Array.isArray(res.body?.candidates)) err.candidates = res.body.candidates;
    throw err;
  }
  return spilled.spilledSlug ? { ...res.body, spilledMemorySlug: spilled.spilledSlug } : res.body;
}

export async function askPeer(
  {
    toPeerId,
    question,
    fromPeerId,
    location,
    threadId,
    wake = false,
    timeoutMs = 300_000,
    silenceTimeoutMs,
    maxDurationMs,
    hopDepth,
    traceId,
    artifacts,
    cwd = process.cwd(),
    files = [],
    memorySlugs = [],
    withGit = true,
  },
  { socketPath = resolveMeshSocketPath(), env = process.env, brainStateDir, fetchImpl } = {},
) {
  const resolvedFromPeerId = fromPeerId || deriveLocalPeerId({ cwd, env });
  const currentDepth =
    hopDepth !== undefined ? Number(hopDepth) : Number(env?.HIVRA_MESH_DEPTH || 0);
  const built = buildMessageContextAndArtifacts({ cwd, body: question, files, memorySlugs, withGit, artifacts });
  const spilled = await maybeSpillOversizedBody(question, built.artifacts, { brainStateDir, fetchImpl, fromPeerId: resolvedFromPeerId });
  const explicitMax = maxDurationMs !== undefined ? Number(maxDurationMs) : DEFAULT_WAKE_MAX_DURATION_MS;
  const httpBudgetMs = wake
    ? explicitMax > 0
      ? Math.max(explicitMax, Number(silenceTimeoutMs) || 0) + 10_000
      : 0
    : Math.max(Number(timeoutMs) || 10_000, 10_000);
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: "/v1/ask",
    body: {
      message_id: crypto.randomUUID(),
      thread_id: threadId || crypto.randomUUID(),
      from_peer_id: resolvedFromPeerId,
      to_peer_id: toPeerId,
      ...(location === "local" || location === "cloud" ? { location } : {}),
      kind: "question",
      wake: Boolean(wake),
      timeout_ms: timeoutMs,
      ...(silenceTimeoutMs !== undefined ? { silence_timeout_ms: Number(silenceTimeoutMs) } : {}),
      ...(maxDurationMs !== undefined ? { max_duration_ms: Number(maxDurationMs) } : {}),
      hop_depth: currentDepth,
      trace_id: traceId || crypto.randomUUID(),
      body: spilled.body,
      context: built.context,
      artifacts: spilled.artifacts,
    },
    timeoutMs: httpBudgetMs,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(res.body?.error || `Failed to ask peer (HTTP ${res.status})`);
    if (res.body?.code) err.code = res.body.code;
    if (Array.isArray(res.body?.candidates)) err.candidates = res.body.candidates;
    throw err;
  }
  return spilled.spilledSlug ? { ...res.body, spilledMemorySlug: spilled.spilledSlug } : res.body;
}

export async function broadcastPeerMessage(
  {
    body,
    fromPeerId = deriveLocalPeerId(),
    threadId,
    kind = "note",
    hopDepth,
    traceId,
    artifacts,
    cwd = process.cwd(),
    files = [],
    memorySlugs = [],
    withGit = true,
  },
  { socketPath = resolveMeshSocketPath(), env = process.env, timeoutMs = 4000, brainStateDir, fetchImpl } = {},
) {
  const currentDepth =
    hopDepth !== undefined ? Number(hopDepth) : Number(env?.HIVRA_MESH_DEPTH || 0);
  const built = buildMessageContextAndArtifacts({ cwd, body, files, memorySlugs, withGit, artifacts });
  const spilled = await maybeSpillOversizedBody(body, built.artifacts, { brainStateDir, fetchImpl, fromPeerId });
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: "/v1/broadcast",
    body: {
      from_peer_id: fromPeerId,
      thread_id: threadId || crypto.randomUUID(),
      kind,
      hop_depth: currentDepth,
      trace_id: traceId || crypto.randomUUID(),
      body: spilled.body,
      context: built.context,
      artifacts: spilled.artifacts,
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to broadcast peer message (HTTP ${res.status})`);
  }
  return res.body;
}

export async function replyToPeerMessage(
  {
    messageId,
    body,
    fromPeerId,
    artifacts,
    cwd = process.cwd(),
    files = [],
    memorySlugs = [],
    withGit = true,
    ping = true,
  },
  { socketPath = resolveMeshSocketPath(), timeoutMs = 4000, brainStateDir, fetchImpl } = {},
) {
  const cleanId = String(messageId || "").trim();
  if (!cleanId) throw new Error("messageId is required to reply");
  const built = buildMessageContextAndArtifacts({ cwd, body, files, memorySlugs, withGit, artifacts });
  const effectiveFrom = fromPeerId || deriveLocalPeerId({ cwd });
  const bundledArtifacts = await maybeBundleFilesAsArtifacts(files, built.artifacts, {
    cwd,
    fromPeerId: effectiveFrom,
    socketPath,
  });
  const spilled = await maybeSpillOversizedBody(body, bundledArtifacts, {
    brainStateDir,
    fetchImpl,
    fromPeerId: effectiveFrom,
  });
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: `/v1/messages/${encodeURIComponent(cleanId)}/reply`,
    body: {
      message_id: crypto.randomUUID(),
      ...(fromPeerId ? { from_peer_id: fromPeerId } : {}),
      body: spilled.body,
      ping: Boolean(ping),
      no_ping: !ping,
      context: built.context,
      artifacts: spilled.artifacts,
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(res.body?.error || `Failed to reply to message (HTTP ${res.status})`);
    if (res.body?.code) err.code = res.body.code;
    throw err;
  }
  return spilled.spilledSlug ? { ...res.body, spilledMemorySlug: spilled.spilledSlug } : res.body;
}

export async function getPeerMessageReceipt(
  messageId,
  { socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {},
) {
  const cleanId = String(messageId || "").trim();
  if (!cleanId) throw new Error("messageId is required");
  const res = await meshHttpRequest({
    socketPath,
    method: "GET",
    reqPath: `/v1/messages/${encodeURIComponent(cleanId)}`,
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(res.body?.error || `Failed to fetch message receipt (HTTP ${res.status})`);
    if (res.body?.code) err.code = res.body.code;
    throw err;
  }
  return res.body;
}

export async function waitForPeerReply(
  messageId,
  { timeoutMs = 30_000, socketPath = resolveMeshSocketPath() } = {},
) {
  const cleanId = String(messageId || "").trim();
  if (!cleanId) throw new Error("messageId is required");
  const clamped = Math.max(100, Math.min(Number(timeoutMs) || 30_000, 300_000));
  const res = await meshHttpRequest({
    socketPath,
    method: "GET",
    reqPath: `/v1/messages/${encodeURIComponent(cleanId)}/wait?timeout_ms=${clamped}`,
    timeoutMs: clamped + 3000,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(res.body?.error || `Failed waiting for reply (HTTP ${res.status})`);
    if (res.body?.code) err.code = res.body.code;
    throw err;
  }
  return res.body;
}

export async function getPeerThread(
  threadId,
  { socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {},
) {
  const cleanId = String(threadId || "").trim();
  if (!cleanId) throw new Error("threadId is required");
  const res = await meshHttpRequest({
    socketPath,
    method: "GET",
    reqPath: `/v1/threads/${encodeURIComponent(cleanId)}`,
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to fetch thread (HTTP ${res.status})`);
  }
  return res.body;
}

export async function sharePeerArtifact(
  {
    name,
    content,
    filePath,
    includeGitDiff = false,
    kind = "file",
    mime = "text/plain",
    fromPeerId = deriveLocalPeerId(),
    threadId,
    cwd = process.cwd(),
  },
  { socketPath = resolveMeshSocketPath(), timeoutMs = 4000 } = {},
) {
  let finalContent = typeof content === "string" ? content : "";
  let finalName = name || "";
  let finalKind = kind || "file";

  if (!finalContent && filePath) {
    const abs = path.resolve(cwd || process.cwd(), filePath);
    const rel = path.relative(path.resolve(cwd || process.cwd()), abs);
    if (isSecretPath(abs) || isSecretPath(rel)) {
      throw new Error(`Refusing to share secret/sensitive file: ${filePath}`);
    }
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${filePath}`);
    if (stat.size > 240 * 1024) {
      throw new Error(`File exceeds 240 KB local share limit: ${filePath} (${stat.size} bytes)`);
    }
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) throw new Error(`Binary files are not supported for text artifact sharing: ${filePath}`);
    finalContent = buf.toString("utf8");
    finalName = finalName || path.basename(abs);
    finalKind = "file";
  } else if (!finalContent && includeGitDiff) {
    finalContent = execFileSync("git", ["diff", "--no-color"], {
      cwd: path.resolve(cwd || process.cwd()),
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 256 * 1024,
    });
    if (!finalContent.trim()) {
      finalContent = execFileSync("git", ["diff", "--cached", "--no-color"], {
        cwd: path.resolve(cwd || process.cwd()),
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 256 * 1024,
      });
    }
    if (!finalContent.trim()) throw new Error("No local git diff changes to share.");
    finalName = finalName || "workspace.diff";
    finalKind = "diff";
    mime = "text/x-diff";
  }

  if (!finalContent.trim()) {
    throw new Error("Provide content, filePath, or includeGitDiff to share an artifact.");
  }

  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: "/v1/artifacts",
    body: {
      name: finalName || (finalKind === "diff" ? "workspace.diff" : "snippet.txt"),
      kind: finalKind,
      mime,
      from_peer_id: fromPeerId,
      ...(threadId ? { thread_id: threadId } : {}),
      content: finalContent,
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to share artifact (HTTP ${res.status})`);
  }
  return res.body;
}

export async function fetchPeerArtifact(
  artifactId,
  { socketPath = resolveMeshSocketPath(), timeoutMs = 2000 } = {},
) {
  const cleanId = String(artifactId || "").trim();
  if (!cleanId) throw new Error("artifactId is required");
  const res = await meshHttpRequest({
    socketPath,
    method: "GET",
    reqPath: `/v1/artifacts/${encodeURIComponent(cleanId)}`,
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(res.body?.error || `Failed to fetch artifact (HTTP ${res.status})`);
    if (res.body?.code) err.code = res.body.code;
    throw err;
  }
  return res.body;
}

async function maybeBundleFilesAsArtifacts(files, artifacts, { cwd, fromPeerId, threadId, socketPath }) {
  if (!Array.isArray(files) || files.length === 0) return artifacts;
  const out = [...(Array.isArray(artifacts) ? artifacts : [])];
  for (const relOrAbs of files.slice(0, 4)) {
    if (typeof relOrAbs !== "string" || !relOrAbs.trim()) continue;
    try {
      const abs = path.resolve(cwd || process.cwd(), relOrAbs.trim());
      if (!fs.existsSync(abs) || isSecretPath(abs) || isSecretPath(relOrAbs)) continue;
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size === 0 || stat.size > 64 * 1024) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue;
      const shared = await sharePeerArtifact(
        {
          name: path.basename(abs),
          content: buf.toString("utf8"),
          kind: "file",
          fromPeerId,
          threadId,
          cwd,
        },
        { socketPath, timeoutMs: 1500 },
      );
      if (shared?.artifact?.artifact_id) {
        out.push({ type: "artifact", value: shared.artifact.artifact_id, label: path.basename(abs) });
      }
    } catch {
      // Best-effort file bundling; keep text file reference even if bundling skips.
    }
  }
  return out;
}

export async function readPeerInbox(
  peerId,
  {
    ack = false,
    markRead,
    includeDelivered = false,
    includeRead,
    socketPath = resolveMeshSocketPath(),
    timeoutMs = 400,
  } = {},
) {
  const shouldAck = markRead !== undefined ? Boolean(markRead) : Boolean(ack);
  const shouldIncludeAll = includeRead !== undefined ? Boolean(includeRead) : Boolean(includeDelivered);
  const params = new URLSearchParams({
    peer: peerId,
    ...(shouldAck ? { ack: "1" } : {}),
    ...(shouldIncludeAll ? { all: "1" } : {}),
  });
  const res = await meshHttpRequest({
    socketPath,
    reqPath: `/v1/inbox?${params.toString()}`,
    timeoutMs,
  });
  if (res.status !== 200) {
    return { messages: [], formatted: [] };
  }
  return res.body || { messages: [], formatted: [] };
}

export async function listPeerAliases({ socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {}) {
  const res = await meshHttpRequest({ socketPath, reqPath: "/v1/aliases", timeoutMs });
  if (res.status !== 200) {
    throw new Error(res.body?.error || `Failed to list aliases (HTTP ${res.status})`);
  }
  return res.body?.aliases || {};
}

export async function setPeerAlias(
  { alias, peerId, location },
  { socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {},
) {
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: "/v1/aliases",
    body: {
      alias,
      peer_id: peerId,
      ...(location === "local" || location === "cloud" ? { location } : {}),
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(res.body?.error || `Failed to set alias (HTTP ${res.status})`);
    if (res.body?.code) err.code = res.body.code;
    if (Array.isArray(res.body?.candidates)) err.candidates = res.body.candidates;
    throw err;
  }
  return res.body;
}

export async function removePeerAlias(alias, { socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {}) {
  const res = await meshHttpRequest({
    socketPath,
    method: "DELETE",
    reqPath: `/v1/aliases/${encodeURIComponent(alias)}`,
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to remove alias (HTTP ${res.status})`);
  }
  return res.body;
}

export async function listPeerWakes({ peerId, state, socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {}) {
  const params = new URLSearchParams();
  if (peerId) params.set("peer", peerId);
  if (state) params.set("state", state);
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await meshHttpRequest({ socketPath, reqPath: `/v1/wakes${qs}`, timeoutMs });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to list wakes (HTTP ${res.status})`);
  }
  return res.body;
}

export async function getPeerWake(wakeId, { socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {}) {
  const clean = String(wakeId || "").trim();
  if (!clean) throw new Error("wakeId is required");
  const res = await meshHttpRequest({ socketPath, reqPath: `/v1/wakes/${encodeURIComponent(clean)}`, timeoutMs });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to fetch wake (HTTP ${res.status})`);
  }
  return res.body;
}

export async function cancelPeerWake(wakeId, { reason, socketPath = resolveMeshSocketPath(), timeoutMs = 2000 } = {}) {
  const clean = String(wakeId || "").trim();
  if (!clean) throw new Error("wakeId is required");
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: `/v1/wakes/${encodeURIComponent(clean)}/cancel`,
    body: reason ? { reason } : {},
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to cancel wake (HTTP ${res.status})`);
  }
  return res.body;
}

export async function setPeerWakeQueuePaused(peerId, paused, { socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {}) {
  const clean = String(peerId || "").trim();
  if (!clean) throw new Error("peerId is required");
  const action = paused ? "pause" : "resume";
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: `/v1/wakes/peers/${encodeURIComponent(clean)}/${action}`,
    body: {},
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to ${action} peer wake queue (HTTP ${res.status})`);
  }
  return res.body;
}

export async function listMeshChannels({ socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {}) {
  const res = await meshHttpRequest({ socketPath, reqPath: "/v1/channels", timeoutMs });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to list channels (HTTP ${res.status})`);
  }
  return res.body;
}

export async function upsertMeshChannel(
  { name, title, instructions, members, leadPeerId, routingMode },
  { socketPath = resolveMeshSocketPath(), timeoutMs = 2000 } = {},
) {
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: "/v1/channels",
    body: {
      name,
      ...(title !== undefined ? { title } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(Array.isArray(members) ? { members } : {}),
      ...(leadPeerId !== undefined ? { lead_peer_id: leadPeerId } : {}),
      ...(routingMode !== undefined ? { routing_mode: routingMode } : {}),
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to create/update channel (HTTP ${res.status})`);
  }
  return res.body;
}

export async function getMeshChannel(name, { limit = 50, socketPath = resolveMeshSocketPath(), timeoutMs = 1500 } = {}) {
  const clean = String(name || "").trim().replace(/^#+/, "");
  if (!clean) throw new Error("channel name is required");
  const res = await meshHttpRequest({
    socketPath,
    reqPath: `/v1/channels/${encodeURIComponent(clean)}?limit=${Math.max(1, Math.min(Number(limit) || 50, 200))}`,
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to read channel (HTTP ${res.status})`);
  }
  return res.body;
}

export async function updateMeshChannelMembers(
  name,
  { add, remove, leadPeerId } = {},
  { socketPath = resolveMeshSocketPath(), timeoutMs = 2000 } = {},
) {
  const clean = String(name || "").trim().replace(/^#+/, "");
  if (!clean) throw new Error("channel name is required");
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: `/v1/channels/${encodeURIComponent(clean)}/members`,
    body: {
      ...(Array.isArray(add) ? { add } : {}),
      ...(Array.isArray(remove) ? { remove } : {}),
      ...(leadPeerId !== undefined ? { lead_peer_id: leadPeerId } : {}),
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to update channel members (HTTP ${res.status})`);
  }
  return res.body;
}

export async function postMeshChannel(
  {
    name,
    body,
    fromPeerId,
    kind = "note",
    mentions,
    hopDepth,
    traceId,
    files = [],
    memorySlugs = [],
    withGit = false,
    ping = true,
    silenceTimeoutMs,
    maxDurationMs,
    cwd = process.cwd(),
  },
  { socketPath = resolveMeshSocketPath(), env = process.env, timeoutMs = 4000, brainStateDir, fetchImpl } = {},
) {
  const clean = String(name || "").trim().replace(/^#+/, "");
  if (!clean) throw new Error("channel name is required");
  const resolvedFromPeerId = fromPeerId || deriveLocalPeerId({ cwd, env });
  const currentDepth =
    hopDepth !== undefined ? Number(hopDepth) : Number(env?.HIVRA_MESH_DEPTH || 0);
  if (currentDepth > MAX_HOP_DEPTH) {
    throw new Error(`hop_depth_exceeded: current depth ${currentDepth} exceeds max ${MAX_HOP_DEPTH}`);
  }
  const built = buildMessageContextAndArtifacts({ cwd, body, files, memorySlugs, withGit });
  const bundledArtifacts = await maybeBundleFilesAsArtifacts(files, built.artifacts, {
    cwd,
    fromPeerId: resolvedFromPeerId,
    threadId: `channel:${clean}`,
    socketPath,
  });
  const spilled = await maybeSpillOversizedBody(body, bundledArtifacts, {
    brainStateDir,
    fetchImpl,
    fromPeerId: resolvedFromPeerId,
  });
  const res = await meshHttpRequest({
    socketPath,
    method: "POST",
    reqPath: `/v1/channels/${encodeURIComponent(clean)}/post`,
    body: {
      from_peer_id: resolvedFromPeerId,
      body: spilled.body,
      kind,
      hop_depth: currentDepth,
      trace_id: traceId || crypto.randomUUID(),
      ...(Array.isArray(mentions) ? { mentions } : {}),
      ping: Boolean(ping),
      no_ping: !ping,
      ...(silenceTimeoutMs !== undefined ? { silence_timeout_ms: Number(silenceTimeoutMs) } : {}),
      ...(maxDurationMs !== undefined ? { max_duration_ms: Number(maxDurationMs) } : {}),
      context: built.context,
      artifacts: spilled.artifacts,
    },
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(res.body?.error || `Failed to post to channel (HTTP ${res.status})`);
  }
  return res.body;
}

export function streamMeshEvents({
  socketPath = resolveMeshSocketPath(),
  onEvent,
  signal,
} = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: "text/event-stream" };
    const tcp = process.platform === "win32" || (!fs.existsSync(socketPath) && fs.existsSync(`${socketPath}.json`))
      ? readTcpDiscovery(socketPath)
      : null;
    if (tcp?.token) {
      headers.Authorization = `Bearer ${tcp.token}`;
    }
    const reqOpts = tcp
      ? { host: tcp.host, port: tcp.port, method: "GET", path: "/v1/events", headers }
      : { socketPath, method: "GET", path: "/v1/events", headers };

    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    const req = http.request(reqOpts, (res) => {
      if (res.statusCode !== 200) {
        req.destroy();
        finish(new Error(`Mesh event stream failed (HTTP ${res.statusCode})`));
        return;
      }
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let eventType = "message";
          const dataLines = [];
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0 && typeof onEvent === "function") {
            const rawData = dataLines.join("\n");
            let parsed = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              // Keep raw string.
            }
            onEvent({ event: eventType, data: parsed });
          }
        }
      });
      res.on("end", () => finish());
      res.on("error", () => finish());
    });

    req.on("error", (err) => {
      if (signal?.aborted) finish();
      else finish(err);
    });

    if (signal) {
      if (signal.aborted) {
        req.destroy();
        finish();
        return;
      }
      signal.addEventListener("abort", () => {
        req.destroy();
        finish();
      }, { once: true });
    }
    req.end();
  });
}

function readDelegationBanner(homeDir = os.homedir()) {
  try {
    const file = path.join(homeDir, ".hivra", "active-delegation.json");
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed?.target_computer_id) return null;
    return `[HIVRA CLOUD DELEGATION ACTIVE] Paired cloud computer: ${parsed.target_computer_id} (workspace: ${parsed.local_workspace_path || "current"}). Offload heavy builds/tests with \`hivra exec --computer ${parsed.target_computer_id} -- <cmd>\`. Run \`hivra move local --mode delegate\` to stop.`;
  } catch {
    return null;
  }
}

export async function runAgentHook({
  runtime = "claude",
  event = "working",
  stdinPayload = {},
  cwd = process.cwd(),
  homeDir = os.homedir(),
  cliDir,
  env = process.env,
  socketPath = resolveMeshSocketPath({ homeDir, env }),
  brainStateDir,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (env?.HIVRA_CAPTURE_HOOK_SKIP === "1") {
    return { emitted: false, additionalContext: null };
  }
  const features = loadFeatures(cliDir);
  if (!features["agent-hooks"]) {
    return { emitted: false, disabled: "agent-hooks", additionalContext: null };
  }

  const normalizedRuntime = runtime === "claude" ? "claude-code" : String(runtime || "custom").toLowerCase();
  const effectiveCwd = typeof stdinPayload?.cwd === "string" && stdinPayload.cwd.trim() ? stdinPayload.cwd.trim() : cwd;
  const sessionRef =
    typeof stdinPayload?.session_id === "string" && stdinPayload.session_id.trim()
      ? stdinPayload.session_id.trim()
      : undefined;
  const peerId = deriveLocalPeerId({ runtime: normalizedRuntime, cwd: effectiveCwd, sessionRef });
  const gitBranch = detectGitBranchSafe(effectiveCwd);

  const stateMap = {
    "session-start": "idle",
    prompt: "working",
    working: "working",
    blocked: "blocked",
    done: "done",
    clear: "idle",
  };
  const state = stateMap[event] || "idle";

  const summary =
    typeof stdinPayload?.prompt === "string" && stdinPayload.prompt.trim()
      ? stdinPayload.prompt.trim().slice(0, 120)
      : `${normalizedRuntime} (${event})`;

  const meshEnabled = Boolean(features["agent-mesh"]);
  const effectiveMemory = resolveEffectiveMemoryMode({ cliDir, homeDir, env });
  const memoryEnabled = Boolean(features["shared-memory"]) && effectiveMemory.effectiveMode !== "off";
  const moveEnabled = Boolean(features["cloud-move"]);
  const wakeEnabled = Boolean(features["peer-wake"]);

  // Auto-start local mesh on session-start if laptop rebooted (skip when disabled)
  if (meshEnabled && event === "session-start" && env?.HIVRA_MESH_NO_AUTOSTART !== "1") {
    if (!(await isMeshDaemonHealthy({ socketPath, timeoutMs: 80 }))) {
      await ensureMeshDaemon({ socketPath, env, waitMs: 300 }).catch(() => {});
    }
  }

  const wantsInbox = meshEnabled && ["session-start", "prompt", "working", "done"].includes(event);
  const capabilities = [
    ...(memoryEnabled ? ["memory"] : []),
    ...(meshEnabled ? ["mesh_inbox"] : []),
    ...(meshEnabled && wakeEnabled ? ["mesh_wake"] : []),
    ...(moveEnabled ? ["move_cloud"] : []),
  ];
  const presencePayload = {
    peer_id: peerId,
    runtime: normalizedRuntime,
    location: "local",
    host_label: os.hostname(),
    repo_root: effectiveCwd,
    git_branch: gitBranch || undefined,
    session_ref: sessionRef,
    state,
    summary,
    capabilities,
  };

  // Single 1-RPC /v1/hook-tick (presence + inbox + sibling peers) in parallel with memory_brief on session-start
  const [tickRes, brief] = await Promise.all([
    meshEnabled
      ? meshHttpRequest({
          socketPath,
          method: "POST",
          reqPath: "/v1/hook-tick",
          body: {
            presence: presencePayload,
            ack: wantsInbox,
            include_peers: event === "session-start",
            include_delta: event === "prompt",
          },
          timeoutMs: 120,
        })
          .then((r) => (r.status === 200 ? r.body : null))
          .catch(() => null)
      : Promise.resolve(null),
    memoryEnabled && event === "session-start"
      ? getMemoryBriefSafe({ brainStateDir, cliDir, cwd: effectiveCwd, homeDir, env, timeoutMs: 2500, fetchImpl })
      : Promise.resolve(null),
  ]);

  const contextParts = [];
  if (brief) contextParts.push(brief);
  if (event === "session-start") {
    const delegation = moveEnabled ? readDelegationBanner(homeDir) : null;
    if (delegation) contextParts.push(delegation);
    const siblings = meshEnabled && Array.isArray(tickRes?.siblings) ? tickRes.siblings : [];
    if (meshEnabled && tickRes) {
      const rosterBlock = formatOnlineAgentsContext({
        selfPeer: tickRes.peer || presencePayload,
        siblings,
        mode: "local",
        includeWhenAlone: true,
      });
      if (rosterBlock) contextParts.push(rosterBlock);
    }
  }

  const resolvedLocalMemDir =
    brainStateDir && !env?.HIVRA_LOCAL_MEMORY_DIR ? path.join(brainStateDir, "local-memory") : undefined;

  if (memoryEnabled && event === "pre-compact") {
    try {
      createVerifiedCheckpoint({
        cwd: effectiveCwd,
        goal: "Automatic pre-compaction ground-truth snapshot",
        localMemoryDir: resolvedLocalMemDir,
        homeDir,
        env,
      });
    } catch {
      // Never block compaction.
    }
  }

  if (memoryEnabled && event === "done" && stdinPayload && typeof stdinPayload === "object" && Object.keys(stdinPayload).length > 0) {
    try {
      captureLocalTurnNote({
        stdinPayload,
        cwd: effectiveCwd,
        runtime: normalizedRuntime,
        localMemoryDir: resolvedLocalMemDir,
        homeDir,
        env,
      });
    } catch {
      // Non-fatal local capture.
    }
    const memStatus = getSharedMemoryLocalStatus({ brainStateDir, cliDir, localMemoryDir: resolvedLocalMemDir, homeDir, env });
    if (memStatus.enrolled) {
      await runCaptureHook({
        stateDir: memStatus.stateDir,
        stdinText: JSON.stringify(stdinPayload),
        fetchImpl,
        timeoutMs: 2500,
      }).catch(() => {});
    }
  }

  if (memoryEnabled && ["prompt", "working", "done"].includes(event)) {
    try {
      const guard = evaluateSessionAntiDelusion({
        sessionKey: sessionRef || peerId,
        cwd: effectiveCwd,
        event,
        stdinPayload,
        localMemoryDir: resolvedLocalMemDir,
        homeDir,
        env,
      });
      if (guard?.notice) {
        contextParts.push(guard.notice);
      }
    } catch {
      // Never break hook execution.
    }
  }

  if (event === "prompt" && tickRes) {
    const joined = Array.isArray(tickRes.joined_siblings) ? tickRes.joined_siblings : [];
    const left = Array.isArray(tickRes.left_siblings) ? tickRes.left_siblings : [];
    if (joined.length > 0) {
      contextParts.push(
        [
          "[HIVRA PEER JOINED]",
          ...joined.map((p) => formatPeerLine(p)),
        ].join("\n"),
      );
    }
    if (left.length > 0) {
      contextParts.push(left.map((id) => `[HIVRA PEER OFFLINE] ${id}`).join("\n"));
    }
  }

  if (wantsInbox && Array.isArray(tickRes?.formatted) && tickRes.formatted.length > 0) {
    contextParts.push(tickRes.formatted.join("\n\n"));
  }

  if (contextParts.length === 0) {
    return { emitted: false, peerId, additionalContext: null };
  }

  const hookEventName =
    event === "session-start"
      ? "SessionStart"
      : event === "prompt"
        ? "UserPromptSubmit"
        : event === "done"
          ? "Stop"
          : "PreToolUse";

  return {
    emitted: true,
    peerId,
    additionalContext: contextParts.join("\n\n"),
    hookOutput: {
      hookSpecificOutput: {
        hookEventName,
        additionalContext: contextParts.join("\n\n"),
      },
    },
  };
}
