import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { getAccessToken } from "../../hivra-agent-link/src/gateway-client.mjs";
import { loadConfig } from "../../hivra-agent-link/src/key-store.mjs";
import { resolveScopedBrainDir } from "./memory-bridge.mjs";
import { stripTrailingSlashes } from "./config.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";

const SYNC_STATE_FILE = "convo-sync-state.json";
const MAX_TURNS_PER_CONVO = 200;
const MAX_TURN_CHARS = 8_000;
const MAX_JSONL_BYTES_TO_READ = 25 * 1024 * 1024;
const SYNC_BATCH_SIZE = 15;

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function humanizeClaudeProjectDir(dirName) {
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
  return clean.replace(/^-+|-+$/g, "") || "general";
}

function extractTextFromContent(content) {
  if (typeof content === "string") {
    const cleaned = content.trim();
    if (
      !cleaned ||
      cleaned.startsWith("<command-") ||
      cleaned.startsWith("<local-command") ||
      cleaned.startsWith("<environment_context>") ||
      cleaned.startsWith("<permissions")
    ) {
      return "";
    }
    return cleaned;
  }
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (
      (item.type === "text" || item.type === "input_text" || item.type === "output_text") &&
      typeof item.text === "string"
    ) {
      const cleaned = item.text.trim();
      if (
        cleaned &&
        !cleaned.startsWith("<environment_context>") &&
        !cleaned.startsWith("<permissions") &&
        !cleaned.startsWith("<command-")
      ) {
        parts.push(cleaned);
      }
    }
  }
  return parts.join("\n").trim();
}

function safeReadDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

export function discoverAllLocalConversations({ homeDir = os.homedir(), runtimes } = {}) {
  const wanted = Array.isArray(runtimes) && runtimes.length > 0
    ? new Set(runtimes.map((r) => String(r).toLowerCase()))
    : null;
  const allow = (rt) => !wanted || wanted.has(rt);
  const discovered = [];

  // 1. Antigravity: ~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl
  if (allow("antigravity")) {
    const brainRoot = path.join(homeDir, ".gemini", "antigravity", "brain");
    for (const entry of safeReadDir(brainRoot)) {
      if (!entry.isDirectory()) continue;
      const convId = entry.name;
      const transcriptPath = path.join(brainRoot, convId, ".system_generated", "logs", "transcript.jsonl");
      const st = safeStat(transcriptPath);
      if (!st || !st.isFile() || st.size === 0) continue;
      discovered.push({
        conversationId: `antigravity--${convId}`.slice(0, 180),
        runtime: "antigravity",
        filePath: transcriptPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        fallbackProject: "antigravity",
      });
    }
  }

  // 2. Claude Code: ~/.claude/projects/<project>/*.jsonl
  if (allow("claude")) {
    const claudeRoot = path.join(homeDir, ".claude", "projects");
    for (const proj of safeReadDir(claudeRoot)) {
      if (!proj.isDirectory()) continue;
      const projDir = path.join(claudeRoot, proj.name);
      const projLabel = humanizeClaudeProjectDir(proj.name);
      for (const file of safeReadDir(projDir)) {
        if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
        const full = path.join(projDir, file.name);
        const st = safeStat(full);
        if (!st || st.size === 0) continue;
        const baseId = file.name.replace(/\.jsonl$/i, "");
        discovered.push({
          conversationId: `claude--${baseId}`.slice(0, 180),
          runtime: "claude",
          filePath: full,
          mtimeMs: st.mtimeMs,
          size: st.size,
          fallbackProject: projLabel,
        });
      }
    }
  }

  // 3. Codex: ~/.codex/sessions/**/*.jsonl (recursive year/month/day)
  if (allow("codex")) {
    const codexRoot = path.join(homeDir, ".codex", "sessions");
    const stack = [codexRoot];
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of safeReadDir(dir)) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          const st = safeStat(full);
          if (!st || st.size === 0) continue;
          const baseId = entry.name.replace(/\.jsonl$/i, "");
          discovered.push({
            conversationId: `codex--${baseId}`.slice(0, 180),
            runtime: "codex",
            filePath: full,
            mtimeMs: st.mtimeMs,
            size: st.size,
            fallbackProject: "codex",
          });
        }
      }
    }
  }

  // 4. Hermes: ~/.hermes/sessions/*.jsonl
  if (allow("hermes")) {
    const hermesRoot = path.join(homeDir, ".hermes", "sessions");
    for (const entry of safeReadDir(hermesRoot)) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const full = path.join(hermesRoot, entry.name);
      const st = safeStat(full);
      if (!st || st.size === 0) continue;
      discovered.push({
        conversationId: `hermes--${entry.name.replace(/\.jsonl$/i, "")}`.slice(0, 180),
        runtime: "hermes",
        filePath: full,
        mtimeMs: st.mtimeMs,
        size: st.size,
        fallbackProject: "hermes",
      });
    }
  }

  // Newest first so recent & active conversations are always indexed first
  discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return discovered;
}

export function parseLocalConversationFile(meta, { hostLabel = os.hostname() } = {}) {
  let raw = "";
  try {
    if (meta.size > MAX_JSONL_BYTES_TO_READ) {
      // For huge >25 MB transcripts, read first 2 MB + last 8 MB so we capture opening goal and latest turns cleanly.
      const fd = fs.openSync(meta.filePath, "r");
      try {
        const headBuf = Buffer.alloc(2 * 1024 * 1024);
        const headRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
        const tailSize = Math.min(8 * 1024 * 1024, meta.size - headRead);
        const tailBuf = Buffer.alloc(tailSize);
        const tailRead = fs.readSync(fd, tailBuf, 0, tailSize, meta.size - tailSize);
        raw = headBuf.subarray(0, headRead).toString("utf8") + "\n" + tailBuf.subarray(0, tailRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(meta.filePath, "utf8");
    }
  } catch {
    return null;
  }

  const allTurns = [];
  let cwd = "";
  let firstTs = null;
  let lastTs = null;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
    if (!cwd && typeof obj.payload?.cwd === "string" && obj.payload.cwd.trim()) cwd = obj.payload.cwd.trim();

    let role = null;
    let rawContent = null;
    const rawTs =
      (typeof obj.created_at === "string" && obj.created_at) ||
      (typeof obj.timestamp === "string" && obj.timestamp) ||
      null;
    const ts = rawTs && Number.isFinite(Date.parse(rawTs)) ? new Date(rawTs).toISOString() : null;

    if (meta.runtime === "antigravity") {
      const t = String(obj.type || obj.role || "").toUpperCase();
      if (t === "USER_INPUT" || t === "USER") {
        role = "user";
        rawContent = obj.content ?? obj.text ?? obj.message?.content;
      } else if (t === "PLANNER_RESPONSE" || t === "ASSISTANT" || t === "MODEL") {
        role = "assistant";
        rawContent = obj.content ?? obj.response ?? obj.text ?? obj.message?.content;
      }
    } else if (meta.runtime === "claude") {
      if ((obj.type === "user" || obj.type === "assistant") && !obj.isMeta) {
        role = obj.type;
        rawContent = obj.message?.content ?? obj.content;
      }
    } else if (meta.runtime === "codex") {
      const payloadType = obj.payload?.type || obj.type;
      if (payloadType === "message" || obj.role) {
        const r = obj.payload?.role || obj.role;
        if (r === "user" || r === "assistant") {
          role = r;
          rawContent = obj.payload?.content ?? obj.content;
        }
      }
    } else {
      const r = String(obj.role || obj.type || "").toLowerCase();
      if (r === "user" || r === "assistant") {
        role = r;
        rawContent = obj.content ?? obj.text ?? obj.message?.content;
      }
    }

    if (!role) continue;
    const text = extractTextFromContent(rawContent);
    if (!text) continue;
    const scrubbed = scrubSecretsFromText(text).slice(0, MAX_TURN_CHARS).trim();
    if (!scrubbed) continue;

    if (ts && !firstTs) firstTs = ts;
    if (ts) lastTs = ts;

    allTurns.push({
      role,
      author_label: role === "user" ? "user" : meta.runtime,
      body_md: scrubbed,
      created_at: ts,
    });
  }

  if (allTurns.length === 0) return null;

  // Keep up to MAX_TURNS_PER_CONVO: if longer, preserve first 20 opening turns + last 180 most recent turns
  const selected =
    allTurns.length <= MAX_TURNS_PER_CONVO
      ? allTurns
      : [...allTurns.slice(0, 20), ...allTurns.slice(-(MAX_TURNS_PER_CONVO - 20))];

  const indexedTurns = selected.map((t, i) => ({
    turn_index: i,
    role: t.role,
    author_label: t.author_label,
    body_md: t.body_md,
    created_at: t.created_at,
  }));

  const firstUser = allTurns.find((t) => t.role === "user");
  const lastTurn = allTurns[allTurns.length - 1];
  const rawTitle = (firstUser?.body_md || lastTurn?.body_md || "Untitled conversation")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  const summaryParts = [];
  if (firstUser) summaryParts.push(`Start: ${firstUser.body_md.replace(/\s+/g, " ").slice(0, 300)}`);
  if (lastTurn && lastTurn !== firstUser) {
    summaryParts.push(`Latest (${lastTurn.role}): ${lastTurn.body_md.replace(/\s+/g, " ").slice(0, 300)}`);
  }
  const projectLabel = cwd ? path.basename(cwd) : meta.fallbackProject || meta.runtime;
  const fallbackIso = new Date(meta.mtimeMs).toISOString();

  return {
    conversation_id: meta.conversationId,
    source_peer_id: `local:${meta.runtime}:${projectLabel}`.slice(0, 180),
    agent_runtime: meta.runtime,
    host_label: hostLabel,
    project_label: projectLabel,
    title: rawTitle || `${meta.runtime} session (${fallbackIso.slice(0, 10)})`,
    summary: summaryParts.join(" | ").slice(0, 1000) || null,
    turn_count: allTurns.length,
    first_message_at: firstTs || fallbackIso,
    last_message_at: lastTs || fallbackIso,
    content_hash: sha256Hex(`${meta.size}:${Math.floor(meta.mtimeMs)}:${allTurns.length}`).slice(0, 32),
    metadata: {
      total_turns: allTurns.length,
      synced_turns: indexedTurns.length,
      source_runtime: meta.runtime,
    },
    turns: indexedTurns,
  };
}

function loadSyncState(cliDir) {
  const filePath = path.join(cliDir, SYNC_STATE_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : { synced: {} };
  } catch {
    return { synced: {} };
  }
}

function saveSyncState(cliDir, state) {
  const filePath = path.join(cliDir, SYNC_STATE_FILE);
  try {
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  } catch {
    // Non-fatal
  }
}

export async function syncLocalConversationsToCloud({
  cliDir,
  brainStateDir,
  homeDir = os.homedir(),
  env = process.env,
  fetchImpl = fetch,
  runtimes,
  maxConversations = 0,
  force = false,
  onProgress,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const effectiveBrainDir = resolveScopedBrainDir(brainStateDir, homeDir, env);
  const cfg = loadConfig(effectiveBrainDir);
  if (!cfg?.gatewayUrl || !cfg?.orgId || !cfg?.principalId) {
    return { ok: false, skipped: true, reason: "Shared Memory not enrolled", discovered: 0, synced: 0 };
  }

  const all = discoverAllLocalConversations({ homeDir, runtimes });
  const state = loadSyncState(effectiveCliDir);
  if (!state.synced || typeof state.synced !== "object") state.synced = {};

  const pending = [];
  for (const meta of all) {
    const prev = state.synced[meta.conversationId];
    if (!force && prev && prev.size === meta.size && Math.floor(prev.mtimeMs) === Math.floor(meta.mtimeMs)) {
      continue;
    }
    pending.push(meta);
    if (maxConversations > 0 && pending.length >= maxConversations) break;
  }

  if (pending.length === 0) {
    return { ok: true, discovered: all.length, pending: 0, synced: 0, skippedUnchanged: all.length };
  }

  const base = stripTrailingSlashes(cfg.gatewayUrl);
  let accessToken = await getAccessToken({ stateDir: effectiveBrainDir, fetchImpl, timeoutMs: 10_000 });
  const hostLabel = os.hostname();

  let synced = 0;
  let emptySkipped = 0;
  let errors = 0;
  let batch = [];
  let batchMetas = [];
  let batchBytes = 0;
  const MAX_BATCH_BYTES = 2_500_000;

  async function flushBatch() {
    if (batch.length === 0) return;
    const payload = { conversations: batch };
    try {
      let res = await fetchImpl(`${base}/api/agent-network/mesh/conversations/sync`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(45_000),
      });
      if (res.status === 401) {
        accessToken = await getAccessToken({ stateDir: effectiveBrainDir, fetchImpl, timeoutMs: 10_000, forceRefresh: true });
        res = await fetchImpl(`${base}/api/agent-network/mesh/conversations/sync`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(45_000),
        });
      }
      if (res.ok) {
        const resJson = await res.json().catch(() => ({}));
        const confirmed = new Set(Array.isArray(resJson?.conversation_ids) ? resJson.conversation_ids : batchMetas.map((m) => m.conversationId));
        for (const m of batchMetas) {
          if (confirmed.has(m.conversationId)) {
            state.synced[m.conversationId] = { mtimeMs: m.mtimeMs, size: m.size };
            synced += 1;
          } else {
            errors += 1;
          }
        }
        saveSyncState(effectiveCliDir, state);
        if (typeof onProgress === "function") {
          onProgress({ synced, total: pending.length, discovered: all.length });
        }
      } else {
        errors += batch.length;
      }
    } catch {
      errors += batch.length;
    }
    batch = [];
    batchMetas = [];
    batchBytes = 0;
  }

  for (const meta of pending) {
    await new Promise((r) => setImmediate(r));
    const parsed = parseLocalConversationFile(meta, { hostLabel });
    if (!parsed) {
      state.synced[meta.conversationId] = { mtimeMs: meta.mtimeMs, size: meta.size, empty: true };
      emptySkipped += 1;
      continue;
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
    if (batch.length > 0 && batchBytes + itemBytes > MAX_BATCH_BYTES) {
      await flushBatch();
    }
    batch.push(parsed);
    batchMetas.push(meta);
    batchBytes += itemBytes;
    if (batch.length >= SYNC_BATCH_SIZE || batchBytes >= MAX_BATCH_BYTES) {
      await flushBatch();
    }
  }
  await flushBatch();
  saveSyncState(effectiveCliDir, state);

  return {
    ok: errors === 0,
    discovered: all.length,
    pending: pending.length,
    synced,
    emptySkipped,
    errors,
  };
}
