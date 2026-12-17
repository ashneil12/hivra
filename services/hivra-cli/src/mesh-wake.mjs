import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";

// Learned from Agentes (brain-silence.ts) and CopilotKit OpenBot (v1.2.3):
// Measure silence since the last real sign of life — never cut off active long-running work by default.
export const DEFAULT_WAKE_SILENCE_MS = 300_000; // 5 minutes of inactivity (0 = unlimited)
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
      return { activity: true, structured: true, phase: "starting", sessionRef: convId };
    }
    if (parsed.event === "step_update" && parsed.step_update && typeof parsed.step_update === "object") {
      const step = parsed.step_update;
      const isTool = step.step_type && !["user_input", "agent_response", "planner_response"].includes(step.step_type);
      const deltaText = typeof step.text_delta === "string" ? step.text_delta : undefined;
      return {
        activity: true,
        structured: true,
        phase: isTool ? "tool" : "model",
        sessionRef: convId,
        ...(deltaText ? { deltaText } : {}),
      };
    }
    if (parsed.event === "error") {
      const errMsg = parsed.error?.message || parsed.message || "agy_stream_error";
      return { activity: true, structured: true, phase: "done", sessionRef: convId, errorText: String(errMsg) };
    }
    if (parsed.event === "result" && parsed.result && typeof parsed.result === "object") {
      const status = String(parsed.result.status || "").toUpperCase();
      const response = typeof parsed.result.response === "string" ? parsed.result.response : undefined;
      const errorText = status && status !== "SUCCESS" ? (parsed.result.error || status) : undefined;
      return { activity: true, structured: true, phase: "done", sessionRef: convId, finalText: errorText ? undefined : response, errorText };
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

function buildChildEnv({ env = process.env, homeDir, hopDepth = 0, traceId = null }) {
  const pathSep = process.platform === "win32" ? ";" : ":";
  const existingParts = String(env?.PATH || "")
    .split(pathSep)
    .filter(Boolean);
  const extraBins =
    process.platform === "win32"
      ? [path.dirname(process.execPath)]
      : [
          path.join(homeDir, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.dirname(process.execPath),
        ];
  for (const dir of extraBins) {
    if (dir && !existingParts.includes(dir)) existingParts.push(dir);
  }
  return {
    ...env,
    PATH: existingParts.join(pathSep),
    HIVRA_MESH_DEPTH: String(Number(hopDepth || 0) + 1),
    ...(traceId ? { HIVRA_MESH_TRACE_ID: String(traceId) } : {}),
    HIVRA_CAPTURE_HOOK_SKIP: "1",
  };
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
    homeDir,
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
    this.homeDir = homeDir;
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
    const job = this.jobsById.get(String(wakeId || "").trim());
    if (!job) return { found: false };
    if (job.state === "queued") {
      const q = this.queuesByPeer.get(job.peer_id) || [];
      const nextQ = q.filter((item) => item.wake_id !== job.wake_id);
      if (nextQ.length > 0) this.queuesByPeer.set(job.peer_id, nextQ);
      else this.queuesByPeer.delete(job.peer_id);
      job.state = "cancelled";
      job.phase = "cancelled";
      job.error = reason;
      job.finished_at_ms = this.now();
      this.onQueueDirty?.();
      this.onStateChange?.("peer_wake_cancelled", this.publicJob(job));
      this._settleCancelledWaiters(job, reason);
      return { found: true, cancelled: true, wake: this.publicJob(job) };
    }
    if (job.state === "running") {
      job._cancelReason = reason;
      job._cancelled = true;
      if (typeof job._abort === "function") {
        job._abort(reason);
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
      tier_override: (() => {
        const t = typeof tierOverride === "string" ? tierOverride.trim().toLowerCase() : "";
        return ["observe", "workspace-coop", "fleet-operator"].includes(t) ? t : null;
      })(),
      silence_ms: silenceMs,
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
    primary.silence_ms = batch.some((b) => b.silence_ms === 0) ? 0 : Math.max(...batch.map((b) => b.silence_ms));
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
        reason: err instanceof Error ? err.message : String(err),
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
          primary.error = cbErr instanceof Error ? cbErr.message : String(cbErr);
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

    const cwd = built.cwd && fs.existsSync(built.cwd) ? built.cwd : process.cwd();
    const childEnv = buildChildEnv({
      env: this.env,
      homeDir: this.homeDir,
      hopDepth: job.envelope?.hop_depth || 0,
      traceId: job.envelope?.trace_id || null,
    });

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
          finish({ woken: false, cancelled: true, reason });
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
                reason: err.message || "Peer wake failed",
                stderr: scrubSecretsFromText(String(stderr || "").slice(0, 600)),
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

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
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
        if (ev.phase) job.phase = ev.phase;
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
          streamErrorText = ev.errorText;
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
      const watchdog = setInterval(() => {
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
        const silenceThresholdMs =
          job.bytes_received === 0 && job.silence_ms > 0
            ? Math.max(1500, job.silence_ms)
            : job.silence_ms;
        if (silenceThresholdMs > 0 && silentFor >= silenceThresholdMs) {
          terminateChild(
            `Wake stalled after ${Math.round(silentFor / 1000)}s of silence (phase: ${job.phase || "unknown"})`,
            true,
          );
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
          tier_override: (() => {
            const t = typeof item.tier_override === "string" ? item.tier_override.trim().toLowerCase() : "";
            return ["observe", "workspace-coop", "fleet-operator"].includes(t) ? t : null;
          })(),
          silence_ms: clampOrZero(item.silence_ms, DEFAULT_WAKE_SILENCE_MS, MIN_WAKE_SILENCE_MS, MAX_WAKE_SILENCE_MS),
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
