import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { callTool } from "./gateway-client.mjs";
import { resolveCanonicalProjectSlug } from "./project-scope.mjs";
import { loadConfig, resolveStateDir } from "./key-store.mjs";
import { RECURSION_GUARD_ENV, spawnDetachedSummarizeWorker } from "./local-cli-summarizer.mjs";

export const DEFAULT_CAPTURE_HOOK_TIMEOUT_MS = 4000;
const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_CONTENT_CHARS = 2000;
const MAX_SUMMARY_CHARS = 140;
const MAX_TRACKED_SESSIONS = 200;
const HOOK_STATE_FILENAME = "hook-state.json";

const TRIVIAL_NOISE_RE = /^(ok|okay|k|thanks|thank you|thx|done|yes|no|sure|got it|sounds good|cool|nice|great|yep|nope|ack)[.!\s]*$/i;
const MISTAKE_SIGNAL_RE = /\b(mistake|regression|rollback|reverted|fixed bug|postmortem|failed test|tests? failed|wrong approach|actually,? don't|stop doing|never do)\b/i;

const SECRET_PATTERNS = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, rep: "[REDACTED]" },
  { re: /\bhvra_(?:brain|otlp)_v1[._][A-Za-z0-9_.-]{8,}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /\b(?:hvu|hvd|hvx|hvo|hvc|hvn|hvb|hvk)_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /\bsk-(?:or-v1-|ant-api\d*-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /\b(?:whsec_|glpat-)[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, rep: "[REDACTED]" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, rep: "[REDACTED]" },
  { re: /\b(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g, rep: "[REDACTED]" },
  { re: /\bAIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /\b(?:npm|hf|sbp)_[A-Za-z0-9]{20,}\b/g, rep: "[REDACTED]" },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g, rep: "[REDACTED]" },
  { re: /("(?:(?:Proxy-)?Authorization|Set-Cookie|Cookie)"\s*:\s*")([^"\r\n]+)(")/gi, rep: "$1[REDACTED]$3" },
  { re: /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie)(\s*[:=]\s*)[^\r\n]+/gi, rep: "$1$2[REDACTED]" },
  { re: /(Bearer\s+|Basic\s+)[A-Za-z0-9._~+/=-]{8,}/gi, rep: "$1[REDACTED]" },
  { re: /\b([a-z][a-z0-9+.-]{1,15}:\/\/[^\s:@/]*:)[^\s@/]+(@)/gi, rep: "$1[REDACTED]$2" },
  { re: /([?&#](?:token|code|api[-_]?key|secret|password|access_token|refresh_token)=)([^&#\s"']+)/gi, rep: "$1[REDACTED]" },
  { re: /\b([A-Za-z0-9_-]*(?:api[-_]?key|secret[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|password|passwd|auth[-_]?token|token|secret|pass|pwd)["']?[\t ]*[:=][\t ]*)(["'])([^"'\r\n]{4,})\2/gi, rep: "$1$2[REDACTED]$2" },
  { re: /\b([A-Za-z0-9_-]*(?:api[-_]?key|secret[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|password|passwd|auth[-_]?token|token|secret|pass|pwd)["']?[\t ]*[:=][\t ]*)([^\s"'\r\n,;)`]{8,})/gi, rep: "$1[REDACTED]" },
];

/**
 * Deterministic local secret scrubber. Redacts credentials, keys, JWTs, and
 * bearer headers BEFORE anything leaves the agent box.
 */
export function scrubSecretsFromText(input) {
  let out = String(input ?? "");
  for (const { re, rep } of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

function sanitizeTag(raw) {
  const normalized = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized.charCodeAt(start) === 45) start += 1;
  while (end > start && normalized.charCodeAt(end - 1) === 45) end -= 1;
  return normalized.slice(start, end).slice(0, 48);
}

function normalizeWhitespace(text) {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractTextFromMessageContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      const target =
        typeof block.input?.file_path === "string"
          ? block.input.file_path
          : typeof block.input?.path === "string"
            ? block.input.path
            : "";
      parts.push(target ? `[tool:${block.name} ${path.basename(target)}]` : `[tool:${block.name}]`);
    }
  }
  return parts.join(" ");
}

function loadHookState(stateDir) {
  const filePath = path.join(stateDir, HOOK_STATE_FILENAME);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
      return parsed;
    }
  } catch {
    // Missing or unreadable state starts fresh.
  }
  return { sessions: {} };
}

function saveHookState(stateDir, state) {
  const filePath = path.join(stateDir, HOOK_STATE_FILENAME);
  const entries = Object.entries(state.sessions ?? {});
  if (entries.length > MAX_TRACKED_SESSIONS) {
    entries.sort((a, b) => String(b[1]?.lastCapturedAt ?? "").localeCompare(String(a[1]?.lastCapturedAt ?? "")));
    state.sessions = Object.fromEntries(entries.slice(0, MAX_TRACKED_SESSIONS));
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function readTranscriptDelta(transcriptPath, fromLineOffset = 0) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const start = fromLineOffset > lines.length ? 0 : Math.max(0, fromLineOffset);
  const slice = lines.slice(start);
  if (slice.length === 0) {
    return { totalLines: lines.length, userTexts: [], assistantTexts: [], tools: [] };
  }

  const userTexts = [];
  const assistantTexts = [];
  const tools = new Set();

  for (const line of slice) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;

    const msg = entry.message && typeof entry.message === "object" ? entry.message : entry;
    const role = String(msg.role ?? entry.type ?? "").toLowerCase();
    const content = msg.content ?? entry.content;

    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === "tool_use" && typeof block.name === "string") {
          const target =
            typeof block.input?.file_path === "string"
              ? path.basename(block.input.file_path)
              : typeof block.input?.path === "string"
                ? path.basename(block.input.path)
                : "";
          tools.add(target ? `${block.name}(${target})` : block.name);
        }
      }
    }

    const extracted = normalizeWhitespace(scrubSecretsFromText(extractTextFromMessageContent(content)));
    if (!extracted) continue;

    if (role === "user" || role === "human") {
      userTexts.push(extracted.slice(0, 400));
    } else if (role === "assistant") {
      assistantTexts.push(extracted.slice(0, 800));
    }
  }

  return {
    totalLines: lines.length,
    userTexts: userTexts.slice(-3),
    assistantTexts: assistantTexts.slice(-3),
    tools: [...tools].slice(0, 8),
  };
}

function readBoundedStdin(maxWaitMs = 1000) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const parts = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      try { process.stdin.pause(); } catch {}
      resolve(total === 0 ? "" : Buffer.concat(parts, total).toString("utf8").trim());
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remaining = MAX_STDIN_BYTES - total;
      if (remaining <= 0) {
        finish();
        return;
      }
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      parts.push(slice);
      total += slice.length;
      if (total >= MAX_STDIN_BYTES) finish();
    };
    const timer = setTimeout(finish, Math.max(50, Math.min(Number(maxWaitMs) || 1000, 2000)));
    timer.unref?.();
    process.stdin.on("data", onData);
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
    try { process.stdin.resume(); } catch { finish(); }
  });
}

export function resolveDefaultCliDir(cliDir) {
  if (typeof cliDir === "string" && cliDir.trim()) return path.resolve(cliDir.trim());
  if (typeof process.env.HIVRA_CLI_DIR === "string" && process.env.HIVRA_CLI_DIR.trim()) {
    return path.resolve(process.env.HIVRA_CLI_DIR.trim());
  }
  return path.join(os.homedir(), ".hivra");
}

export function isCaptureDisabledByCliConfig(cliDir) {
  const effectiveDir = resolveDefaultCliDir(cliDir);
  if (!effectiveDir) return false;
  try {
    const fPath = path.join(effectiveDir, "features.json");
    if (fs.existsSync(fPath)) {
      const parsed = JSON.parse(fs.readFileSync(fPath, "utf8"));
      const map = parsed?.features && typeof parsed.features === "object" ? parsed.features : parsed;
      if (map?.["shared-memory"] === false || map?.["agent-hooks"] === false) return true;
    }
    const ePath = path.join(effectiveDir, "memory-engine.json");
    if (fs.existsSync(ePath)) {
      const eng = JSON.parse(fs.readFileSync(ePath, "utf8"));
      if (eng?.memoryMode === "off") return true;
    }
  } catch {
  }
  return false;
}

/**
 * Deterministic harness-driven episode capture for Claude Code (Stop, PreCompact,
 * SessionEnd) and Codex (notify). Never throws or blocks CLI execution.
 */
export async function runCaptureHook({
  event = "turn-stop",
  stateDir,
  cliDir,
  stdinText,
  payloadArg,
  timeoutMs = DEFAULT_CAPTURE_HOOK_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  spawnWorkerImpl = spawnDetachedSummarizeWorker,
} = {}) {
  try {
    if (process.env[RECURSION_GUARD_ENV] === "1") {
      return { ok: true, captured: false, reason: "recursion_guard" };
    }
    if (isCaptureDisabledByCliConfig(cliDir)) {
      return { ok: true, captured: false, reason: "disabled_by_config" };
    }
    const dir = resolveStateDir(stateDir);
    const cfg = loadConfig(dir);
    if (!cfg) {
      return { ok: false, captured: false, reason: "unconfigured" };
    }

    const rawInput =
      typeof payloadArg === "string" && payloadArg.trim()
        ? payloadArg.trim()
        : typeof stdinText === "string"
          ? stdinText.trim()
          : await readBoundedStdin(Math.min(timeoutMs, 1000));

    if (!rawInput) {
      return { ok: true, captured: false, reason: "empty_input" };
    }

    let payload;
    try {
      payload = JSON.parse(rawInput);
    } catch {
      return { ok: true, captured: false, reason: "invalid_json" };
    }
    if (!payload || typeof payload !== "object") {
      return { ok: true, captured: false, reason: "invalid_payload" };
    }

    // Prevent infinite loops if Claude Code signals a recursive stop hook.
    if (payload.stop_hook_active === true) {
      return { ok: true, captured: false, reason: "stop_hook_active" };
    }

    const runtime = event === "codex-notify" ? "codex" : "claude-code";
    const sessionId = String(
      payload.session_id ?? payload.sessionId ?? payload["thread-id"] ?? payload.thread_id ?? "default",
    ).slice(0, 128);
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    const repoName = cwd ? sanitizeTag(path.basename(cwd)) : "";
    const transcriptPath =
      typeof payload.transcript_path === "string" ? payload.transcript_path : "";

    const hookState = loadHookState(dir);
    const prevSession = hookState.sessions[sessionId] ?? {
      lastLineOffset: 0,
      lastDigestHash: "",
      lastCapturedAt: "",
    };

    let nextLineOffset = prevSession.lastLineOffset ?? 0;
    let userParts = [];
    let assistantParts = [];
    let tools = [];

    if (transcriptPath) {
      const delta = readTranscriptDelta(transcriptPath, prevSession.lastLineOffset ?? 0);
      if (delta) {
        nextLineOffset = delta.totalLines;
        userParts = delta.userTexts;
        assistantParts = delta.assistantTexts;
        tools = delta.tools;
      }
    }

    if (userParts.length === 0 && Array.isArray(payload["input-messages"])) {
      userParts = payload["input-messages"]
        .filter((m) => typeof m === "string" && m.trim())
        .slice(-2)
        .map((m) => normalizeWhitespace(scrubSecretsFromText(m)).slice(0, 400));
    }

    const directAssistant =
      typeof payload.last_assistant_message === "string"
        ? payload.last_assistant_message
        : typeof payload["last-assistant-message"] === "string"
          ? payload["last-assistant-message"]
          : "";
    if (assistantParts.length === 0 && directAssistant.trim()) {
      assistantParts = [normalizeWhitespace(scrubSecretsFromText(directAssistant)).slice(0, 900)];
    }

    const allParts = [...userParts, ...assistantParts].filter(Boolean);
    const allTrivial =
      tools.length === 0 &&
      allParts.length > 0 &&
      allParts.every((part) => TRIVIAL_NOISE_RE.test(part.trim()));

    const sections = [];
    if (repoName) sections.push(`[repo:${repoName}]`);
    if (userParts.length > 0) sections.push(`User: ${userParts.join(" / ")}`);
    if (assistantParts.length > 0) sections.push(`Assistant: ${assistantParts.join(" / ")}`);
    if (tools.length > 0) sections.push(`Tools: ${tools.join(", ")}`);

    const rawDigest = normalizeWhitespace(sections.join("\n"));
    const scrubbed = scrubSecretsFromText(rawDigest).slice(0, MAX_CONTENT_CHARS);

    const substantiveText = scrubbed.replace(/^\[repo:[^\]]+\]\s*/i, "").trim();
    if (allTrivial || substantiveText.length < 24 || TRIVIAL_NOISE_RE.test(substantiveText)) {
      return { ok: true, captured: false, reason: "noise" };
    }

    const digestHash = crypto.createHash("sha256").update(scrubbed).digest("hex");
    if (digestHash === prevSession.lastDigestHash) {
      return { ok: true, captured: false, reason: "duplicate" };
    }

    const summaryBase =
      userParts.length > 0
        ? `${repoName ? `[${repoName}] ` : ""}${scrubSecretsFromText(userParts[userParts.length - 1]).slice(0, 70)} -> ${scrubSecretsFromText(assistantParts[assistantParts.length - 1] ?? "").slice(0, 60)}`
        : `${repoName ? `[${repoName}] ` : ""}${scrubbed}`;
    const summary = normalizeWhitespace(summaryBase).slice(0, MAX_SUMMARY_CHARS);

    const tags = ["auto-capture", runtime, sanitizeTag(event)];
    if (repoName) tags.push(repoName);
    if (MISTAKE_SIGNAL_RE.test(scrubbed)) tags.push("mistake");

    const canonicalProject = resolveCanonicalProjectSlug({ cwd });
    const resp = await callTool({
      stateDir: dir,
      name: "memory_log_episode",
      arguments: {
        content: scrubbed,
        summary,
        ...(canonicalProject ? { project: canonicalProject } : {}),
        tags: [...new Set(tags.filter(Boolean))].slice(0, 8),
        metadata: {
          sessionId,
          ...(cwd ? { cwd } : {}),
          ...(repoName ? { repo: repoName } : {}),
          ...(canonicalProject ? { project_slug: canonicalProject } : {}),
          trigger: event,
          capturedBy: "harness_hook",
        },
      },
      fetchImpl,
      timeoutMs,
    });

    if (!resp || resp.error || !resp.result || resp.result.isError) {
      return { ok: false, captured: false, reason: "gateway_error" };
    }

    const latestHookState = loadHookState(dir);
    latestHookState.sessions[sessionId] = {
      lastLineOffset: nextLineOffset,
      lastDigestHash: digestHash,
      lastCapturedAt: new Date().toISOString(),
    };
    saveHookState(dir, latestHookState);

    const localCliHandoff = resp.result?.structuredContent?.localCliSummarizer;
    let backgroundSummarizeSpawned = false;
    if (
      localCliHandoff &&
      localCliHandoff.enabled === true &&
      Array.isArray(localCliHandoff.pendingParents) &&
      localCliHandoff.pendingParents.length > 0 &&
      typeof spawnWorkerImpl === "function"
    ) {
      const spawned = spawnWorkerImpl({ stateDir: dir, job: localCliHandoff });
      backgroundSummarizeSpawned = Boolean(spawned?.spawned);
    }

    return { ok: true, captured: true, summary, tags, backgroundSummarizeSpawned };
  } catch {
    return { ok: false, captured: false, reason: "exception" };
  }
}

function atomicWrite(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.hivra.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

const CLAUDE_HOOK_SPECS = [
  { event: "SessionStart", subcommand: "hook session-start", timeout: 3 },
  { event: "Stop", subcommand: "hook turn-stop", timeout: 5 },
  { event: "PreCompact", subcommand: "hook pre-compact", timeout: 5 },
  { event: "SessionEnd", subcommand: "hook session-end", timeout: 5 },
];

const CODEX_NOTIFY_BEGIN = "# BEGIN HIVRA_SHARED_MEMORY_NOTIFY";
const CODEX_NOTIFY_END = "# END HIVRA_SHARED_MEMORY_NOTIFY";

function installClaudeHooks(homeDir, linkBinPath, op) {
  const settingsPath = path.join(homeDir, ".claude", "settings.json");
  let settings = {};
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Existing Claude settings at ${settingsPath} is not a JSON object; refusing to overwrite.`);
      }
      settings = parsed;
    }
  } catch (err) {
    if (err?.code === "ENOENT") {
      settings = {};
    } else {
      throw new Error(`Refusing to overwrite unreadable/malformed Claude settings at ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!settings.hooks || typeof settings.hooks !== "object") {
    settings.hooks = {};
  }

  for (const spec of CLAUDE_HOOK_SPECS) {
    const existing = Array.isArray(settings.hooks[spec.event]) ? settings.hooks[spec.event] : [];
    const filtered = existing.filter((entry) => {
      if (!entry || !Array.isArray(entry.hooks)) return true;
      return !entry.hooks.some(
        (h) =>
          h &&
          typeof h.command === "string" &&
          h.command.includes(spec.subcommand) &&
          (h.command.includes("hivra") || h.command.includes(linkBinPath)),
      );
    });
    if (op === "install") {
      if (/[\0\r\n]/.test(String(linkBinPath))) {
        throw new Error("Hook binary path contains invalid control characters.");
      }
      const quotedBin = /^[A-Za-z0-9._/@:-]+$/.test(linkBinPath)
        ? linkBinPath
        : `'${String(linkBinPath).replace(/'/g, "'\\''")}'`;
      filtered.push({
        matcher: "",
        hooks: [
          {
            type: "command",
            command: `${quotedBin} ${spec.subcommand}`,
            timeout: spec.timeout,
          },
        ],
      });
    }
    if (filtered.length > 0) {
      settings.hooks[spec.event] = filtered;
    } else {
      delete settings.hooks[spec.event];
    }
  }

  atomicWrite(settingsPath, JSON.stringify(settings, null, 2) + "\n", 0o600);
  return { runtime: "claude-code", settingsPath, op, hooks: CLAUDE_HOOK_SPECS.map((s) => s.event) };
}

function installCodexNotifyHook(homeDir, linkBinPath, op) {
  const tomlPath = path.join(homeDir, ".codex", "config.toml");
  let text = "";
  try {
    text = fs.readFileSync(tomlPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      text = "";
    } else {
      throw new Error(`Refusing to overwrite unreadable Codex config at ${tomlPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const blockRe = new RegExp("\\n?" + CODEX_NOTIFY_BEGIN + "[\\s\\S]*?" + CODEX_NOTIFY_END + "\\n?", "g");
  text = text.replace(blockRe, "\n").replace(/^\n+/, "");

  if (op === "install") {
    // Only add top-level notify if user has not already configured a custom top-level notify.
    const topSection = text.split(/^\[/m)[0] ?? "";
    const hasCustomNotify = /^\s*notify\s*=/m.test(topSection);
    if (!hasCustomNotify) {
      const notifyBlock = [
        CODEX_NOTIFY_BEGIN,
        `notify = [${JSON.stringify(linkBinPath)}, "hook", "codex-notify"]`,
        CODEX_NOTIFY_END,
        "",
      ].join("\n");
      text = notifyBlock + (text.trim() ? "\n" + text : "");
    }
  }

  atomicWrite(tomlPath, text, 0o600);
  return { runtime: "codex", configPath: tomlPath, op };
}

/**
 * Idempotently installs or removes Hivra Shared Memory harness hooks for local
 * or cloud CLIs (Claude Code and/or Codex).
 */
export function installRuntimeHooks({
  runtime = "auto",
  homeDir = os.homedir(),
  linkBinPath = "hivra-agent-link",
  op = "install",
} = {}) {
  const normalized = String(runtime || "auto").trim().toLowerCase();
  const mode = op === "remove" ? "remove" : "install";
  const applied = [];

  if (normalized === "claude-code" || normalized === "claude") {
    applied.push(installClaudeHooks(homeDir, linkBinPath, mode));
  } else if (normalized === "codex") {
    applied.push(installCodexNotifyHook(homeDir, linkBinPath, mode));
  } else if (normalized === "auto") {
    const hasClaude = fs.existsSync(path.join(homeDir, ".claude")) || fs.existsSync(path.join(homeDir, ".claude.json"));
    const hasCodex = fs.existsSync(path.join(homeDir, ".codex"));
    if (hasClaude) applied.push(installClaudeHooks(homeDir, linkBinPath, mode));
    if (hasCodex) applied.push(installCodexNotifyHook(homeDir, linkBinPath, mode));
    if (applied.length === 0) {
      applied.push(installClaudeHooks(homeDir, linkBinPath, mode));
    }
  } else {
    throw new Error(`Unsupported runtime for install-hooks: ${runtime}`);
  }

  return { ok: true, op: mode, applied };
}
