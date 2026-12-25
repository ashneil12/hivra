import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadCliConfig, stripTrailingSlashes } from "./config.mjs";

export const DEFAULT_DESIGN_HUB_URL = "https://hivra.cloud";
export const DEFAULT_DESIGN_TIMEOUT_MS = 30_000;
export const DEFAULT_WATCH_TIMEOUT_SEC = 600;
export const MAX_WATCH_TIMEOUT_SEC = 3600;
export const MIN_POLL_INTERVAL_SEC = 1;
export const MAX_POLL_INTERVAL_SEC = 60;
export const MAX_RELEASE_DOWNLOAD_BYTES = 500 * 1024 * 1024;
const MAX_BRIEF_FILE_BYTES = 64 * 1024;
const TERMINAL_WATCH_PHASES = new Set(["failed", "cancelled"]);

export const DESIGN_MODES = Object.freeze(["standard", "redesign", "artistic"]);
export const DESIGN_SELECTION_MODES = Object.freeze(["manual", "auto"]);
export const DESIGN_PITCH_SCOPES = Object.freeze(["theme", "section", "feature"]);
export const DESIGN_VIDEO_SOURCES = Object.freeze(["api", "manual"]);
export const DESIGN_VIDEO_PROVIDERS = Object.freeze(["openrouter", "fal", "grok", "imagerouter"]);
export const DESIGN_BILLING_PREFERENCES = Object.freeze(["auto", "credits", "byo_model"]);
export const DEFAULT_WATCH_UNTIL_PHASES = Object.freeze([
  "concepts_ready",
  "awaiting_videos",
  "paused_quota",
  "ready",
  "cancelled",
  "failed",
]);

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHECKPOINT_ID_REGEX = /^cp_[a-z0-9_]{2,40}$/;

export const DESIGN_HELP_TEXT = [
  "hivra design — Create, watch, select concepts, steer, and export Hivra Design website builds",
  "",
  "Usage:",
  "  hivra design create <brief> [--mode standard|redesign|artistic] [--selection-mode manual|auto]",
  "                      [--pitch-count 1-3] [--site-type <slug>] [--redesign-url <url>]",
  "                      [--brief-file <path>] [--constraints <text>] [--billing auto|credits|byo_model]",
  "                      [--include-video] [--video-source api|manual]",
  "                      [--video-provider openrouter|fal|grok|imagerouter] [--video-model <slug>]",
  "                      [--idempotency-key <key>] [--watch] [--url <hub-url>] [--json]",
  "  hivra design list [--phase <phase>] [--limit <1-50>] [--cursor <token>] [--url <hub-url>] [--json]",
  "  hivra design status <job-id> [--refresh] [--url <hub-url>] [--json]",
  "  hivra design watch <job-id> [--until <phases>] [--interval <sec>] [--timeout <sec>] [--url <hub-url>] [--json]",
  "  hivra design select <job-id> <pitch-id> [--scope theme|section|feature] [--idempotency-key <key>] [--watch] [--url <hub-url>] [--json]",
  "  hivra design iterate <job-id> [--feedback <text>] [--count 1-3] [--scope theme|section|feature]",
  "                       [--target <slug>] [--parent <pitch-id>] [--idempotency-key <key>] [--url <hub-url>] [--json]",
  "  hivra design steer <job-id> <instruction> [--idempotency-key <key>] [--url <hub-url>] [--json]",
  "  hivra design rollback <job-id> <checkpoint-id> [--idempotency-key <key>] [--url <hub-url>] [--json]",
  "  hivra design resume <job-id> [--idempotency-key <key>] [--url <hub-url>] [--json]",
  "  hivra design export <job-id> [--out <path>] [--refresh] [--idempotency-key <key>] [--url <hub-url>] [--json]",
  "  hivra design cancel <job-id> [--idempotency-key <key>] [--url <hub-url>] [--json]",
  "",
  "Auth & prerequisites:",
  "  - Authenticate via `hivra login` or set `HIVRA_API_KEY` (hvk_live_... with design:read / design:write).",
  "  - Requires Hivra Prime ($19/mo) or higher plus an active AI provider key in Hivra Vault.",
  "  - Global hub override: pass `--url <https://...>` on any subcommand or set `HIVRA_HUB_URL`.",
  "",
  "Watch & exit codes:",
  "  - `watch` / `--watch` pauses and exits 0 on `ready`, `cancelled`, and actionable pause states",
  "    (`concepts_ready`, `awaiting_videos`, `paused_quota`).",
  "  - Exits 1 on terminal `failed` jobs (or `cancelled` when `--until` excludes `cancelled`), watch",
  "    timeouts, validation errors, or API errors (in `--json` mode: `ok: false`, structured `error`,",
  "    plus `job` and `reachedPhase` on terminal watch stops).",
  "  - `--json` writes exactly one JSON object to stdout with zero progress text.",
  "",
  "Examples:",
  '  hivra design create "Editorial landing page for a boutique architecture studio" --watch',
  "  hivra design select <job-id> pitch_1 --watch",
  "  hivra design export <job-id> --out ./studio-site.zip",
  '  hivra design create "B2B analytics SaaS site" --selection-mode auto --watch --json',
].join("\n");

function optionalStringFlag(flags, key) {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (value === true) {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: `--${key} requires a value.`,
      nextStep: `Pass a value after --${key} or run \`hivra design help\` for usage.`,
    });
  }
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      if (typeof value[i] === "string" && value[i].trim()) return value[i];
    }
    return undefined;
  }
  return typeof value === "string" ? value : undefined;
}

function joinRepeatableStringFlag(flags, key) {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (value === true) {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: `--${key} requires a value.`,
      nextStep: `Pass a value after --${key} or run \`hivra design help\` for usage.`,
    });
  }
  if (Array.isArray(value)) {
    const parts = value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function flagBool(value) {
  return value === true || value === "true" || value === "1";
}

function parseIntInRange(raw, fallback, label, { min, max }) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: `--${label} requires a numeric value.`,
      nextStep: `Pass an integer between ${min} and ${max} (e.g. --${label} ${fallback}).`,
    });
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: `Invalid --${label}: expected an integer between ${min} and ${max}.`,
      nextStep: `Retry with --${label} set to a value from ${min} to ${max}.`,
    });
  }
  return num;
}

export function sanitizeUserMessage(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/\r\n/g, "\n");
  // Drop stack trace lines
  text = text.replace(/\n\s+at\s+[^\n]+/g, "");
  // Redact bearer / Hivra API & CLI login tokens
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
  text = text.replace(/\bhvk_(?:live|test)_[A-Za-z0-9_-]{4,}\b/g, "hvk_[redacted]");
  text = text.replace(/\bhvu_[A-Za-z0-9_-]{4,}\b/g, "hvu_[redacted]");
  // Strip local absolute paths (Unix & Windows) without mangling URL path segments
  text = text.replace(/(^|[\s"'([:=])(?:\/(?:Users|home|opt|var|tmp|private|etc|srv|root)\/[^\s"'`),;:]+)/g, "$1[local-path]");
  text = text.replace(/\b[A-Za-z]:\\[^\s"'`),;:]+/g, "[local-path]");
  return text.replace(/\s+/g, " ").trim();
}

export function createDesignCliError({
  code = "design_error",
  status = null,
  message,
  nextStep = null,
  actionUrl = null,
  retryable = false,
  retryAfterSeconds = null,
  requestId = null,
  details = null,
}) {
  const cleanMessage = sanitizeUserMessage(message) || "Hivra Design request failed.";
  const err = new Error(cleanMessage);
  err.isDesignCliError = true;
  err.code = code;
  err.status = status;
  err.nextStep = nextStep ? sanitizeUserMessage(nextStep) : null;
  err.actionUrl = actionUrl || null;
  err.retryable = Boolean(retryable);
  err.retryAfterSeconds =
    typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : null;
  err.requestId = requestId || null;
  err.details = details || null;
  return err;
}

function parseRetryAfterHeader(rawHeader) {
  if (typeof rawHeader !== "string" || !rawHeader.trim()) return null;
  const trimmed = rawHeader.trim();
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) return Math.max(1, Math.ceil((ts - Date.now()) / 1000));
  return null;
}

function resolveActionUrl(hubUrl, candidatePath, fallbackPath) {
  const base = stripTrailingSlashes(hubUrl || DEFAULT_DESIGN_HUB_URL) || DEFAULT_DESIGN_HUB_URL;
  if (typeof candidatePath === "string" && candidatePath.trim()) {
    const trimmed = candidatePath.trim();
    if (trimmed.startsWith("/")) return `${base}${trimmed}`;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
    } catch {
      // fall through to fallback
    }
  }
  return fallbackPath ? `${base}${fallbackPath}` : null;
}

export function normalizeDesignError(err, { hubUrl = DEFAULT_DESIGN_HUB_URL } = {}) {
  if (err && err.isDesignCliError) {
    return {
      code: err.code || "design_error",
      status: err.status ?? null,
      message: sanitizeUserMessage(err.message) || "Hivra Design request failed.",
      nextStep: err.nextStep ? sanitizeUserMessage(err.nextStep) : null,
      actionUrl: err.actionUrl || null,
      retryable: Boolean(err.retryable),
      retryAfterSeconds: err.retryAfterSeconds ?? null,
      requestId: err.requestId || null,
    };
  }

  const status = typeof err?.status === "number" ? err.status : null;
  const rawCode = typeof err?.code === "string" ? err.code.trim().toLowerCase() : "";
  const requestId = typeof err?.requestId === "string" && err.requestId.trim() ? err.requestId.trim() : null;
  const retryAfterSeconds =
    typeof err?.retryAfterSeconds === "number" && Number.isFinite(err.retryAfterSeconds)
      ? Math.max(1, Math.ceil(err.retryAfterSeconds))
      : null;
  const details = err?.details && typeof err.details === "object" ? err.details : {};
  const explicitRetryable = typeof err?.retryable === "boolean" ? err.retryable : null;
  const serverMsg = sanitizeUserMessage(typeof err?.message === "string" ? err.message : "");

  if (err?.name === "TimeoutError" || err?.name === "AbortError") {
    return {
      code: "timeout",
      status: null,
      message: "The request to Hivra Design timed out before the server responded.",
      nextStep: "Check your connection and retry. If you already created a job, run `hivra design list` to check its status.",
      actionUrl: null,
      retryable: true,
      retryAfterSeconds: 5,
      requestId,
    };
  }

  const networkPattern = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ENETUNREACH|socket/i;
  const causeCode = typeof err?.cause?.code === "string" ? err.cause.code : "";
  if (status === null && (networkPattern.test(String(err?.message || "")) || networkPattern.test(causeCode))) {
    return {
      code: "network_error",
      status: null,
      message: `Could not reach Hivra hub at ${stripTrailingSlashes(hubUrl) || DEFAULT_DESIGN_HUB_URL}.`,
      nextStep: "Verify your network connection and hub URL (`--url` or `HIVRA_HUB_URL`), then retry.",
      actionUrl: null,
      retryable: true,
      retryAfterSeconds: 5,
      requestId,
    };
  }

  if (status === 401 || rawCode === "unauthorized" || rawCode === "key_revoked" || rawCode === "key_expired") {
    const keysUrl = resolveActionUrl(hubUrl, null, "/dashboard/settings/api-keys");
    return {
      code: rawCode || "unauthorized",
      status: 401,
      message: serverMsg || "Your Hivra API key or CLI login session is invalid or expired.",
      nextStep: `Run \`hivra login\` or set a valid \`HIVRA_API_KEY\` from ${keysUrl}.`,
      actionUrl: keysUrl,
      retryable: false,
      retryAfterSeconds: null,
      requestId,
    };
  }

  if (status === 402 || rawCode === "plan_required" || rawCode === "quota_exceeded" || rawCode === "insufficient_credits") {
    const code = rawCode || "plan_required";
    const upgradeUrl = resolveActionUrl(hubUrl, details.upgrade_url || details.upgradeUrl, "/dashboard/billing");
    const defaultMsg =
      code === "plan_required"
        ? "Free and Card Trial plans cannot launch live Hivra Design runs. Hivra Prime ($19/mo) or higher is required."
        : "Your included Hivra Design starts for this billing cycle are exhausted.";
    return {
      code,
      status: 402,
      message: serverMsg || defaultMsg,
      nextStep: `Upgrade your plan or manage billing at ${upgradeUrl}.`,
      actionUrl: upgradeUrl,
      retryable: false,
      retryAfterSeconds: null,
      requestId,
    };
  }

  if (rawCode === "missing_byok_key") {
    const vaultUrl = resolveActionUrl(
      hubUrl,
      details.vault_url || details.vaultUrl,
      "/dashboard/vault?returnTo=/dashboard/design",
    );
    const provider =
      typeof details.provider === "string" && details.provider.trim()
        ? sanitizeUserMessage(details.provider.trim())
        : null;
    const fallbackVideoSource =
      typeof details.fallback_video_source === "string"
        ? details.fallback_video_source.trim().toLowerCase()
        : typeof details.fallbackVideoSource === "string"
          ? details.fallbackVideoSource.trim().toLowerCase()
          : null;
    const keyLabel = provider ? `your ${provider} API key` : "your AI provider key";
    const manualHint =
      fallbackVideoSource === "manual"
        ? " Or retry with `--video-source manual` for zero video API spend."
        : "";
    return {
      code: "missing_byok_key",
      status: status || 422,
      message:
        serverMsg ||
        (provider
          ? `No active ${provider} BYOK key is configured in your Hivra Vault.`
          : "No active AI provider BYOK key is configured in your Hivra Vault for this mode."),
      nextStep: `Add ${keyLabel} in Hivra Vault at ${vaultUrl}, then retry.${manualHint}`,
      actionUrl: vaultUrl,
      retryable: false,
      retryAfterSeconds: null,
      requestId,
    };
  }

  if (status === 403 || rawCode === "insufficient_scope" || rawCode === "forbidden") {
    const keysUrl = resolveActionUrl(hubUrl, null, "/dashboard/settings/api-keys");
    const scope = typeof details.required_scope === "string"
      ? details.required_scope
      : typeof details.requiredScope === "string"
        ? details.requiredScope
        : null;
    return {
      code: rawCode || "insufficient_scope",
      status: 403,
      message:
        serverMsg ||
        (scope
          ? `Your API key is missing the required "${scope}" permission scope.`
          : "Your API key or session does not have permission for this Hivra Design action."),
      nextStep: `Create or update an API key with design:read and design:write scopes at ${keysUrl}.`,
      actionUrl: keysUrl,
      retryable: false,
      retryAfterSeconds: null,
      requestId,
    };
  }

  if (status === 404 || rawCode === "not_found") {
    return {
      code: "not_found",
      status: 404,
      message: serverMsg || "Design job not found or Hivra Design is not enabled for this account on this hub.",
      nextStep: "Run `hivra design list` to verify your job ID, or check that Hivra Design is enabled on your target hub.",
      actionUrl: resolveActionUrl(hubUrl, null, "/dashboard/design"),
      retryable: false,
      retryAfterSeconds: null,
      requestId,
    };
  }

  if (status === 409 || rawCode === "not_ready" || rawCode === "conflict" || rawCode === "idempotency_conflict" || rawCode === "invalid_state_transition") {
    const code = rawCode || "conflict";
    const nextStep =
      code === "not_ready"
        ? "Wait for the build to reach `ready` using `hivra design watch <job-id>` before exporting."
        : code === "idempotency_conflict"
          ? "Use a new `--idempotency-key` or omit it if you changed the request parameters."
          : "Run `hivra design status <job-id>` to inspect the current phase and `nextAllowedActions`.";
    return {
      code,
      status: 409,
      message: serverMsg || "This action is not valid for the job's current state.",
      nextStep,
      actionUrl: null,
      retryable: explicitRetryable !== null ? explicitRetryable : code !== "idempotency_conflict",
      retryAfterSeconds: null,
      requestId,
    };
  }

  if (status === 422 || rawCode === "invalid_redesign_url" || rawCode === "validation_error" || status === 400) {
    const code = rawCode || (status === 422 ? "invalid_redesign_url" : "validation_error");
    return {
      code,
      status: status || 400,
      message: serverMsg || "Invalid Hivra Design request parameters.",
      nextStep:
        code === "invalid_redesign_url"
          ? "Provide a publicly reachable http(s) URL without embedded credentials via `--redesign-url https://...`."
          : "Run `hivra design help` to verify required arguments and allowed flag values.",
      actionUrl: null,
      retryable: false,
      retryAfterSeconds: null,
      requestId,
    };
  }

  if (status === 429 || rawCode === "rate_limited" || rawCode === "active_job_limit_exceeded") {
    const code = rawCode || "rate_limited";
    return {
      code,
      status: 429,
      message:
        serverMsg ||
        (code === "active_job_limit_exceeded"
          ? "You have reached your plan's concurrent active Hivra Design job limit."
          : "Too many Hivra Design requests right now."),
      nextStep:
        code === "active_job_limit_exceeded"
          ? "Wait for an active build to finish or cancel one with `hivra design cancel <job-id>`."
          : retryAfterSeconds
            ? `Retry after ${retryAfterSeconds} seconds.`
            : "Wait a few seconds and retry.",
      actionUrl: null,
      retryable: true,
      retryAfterSeconds: retryAfterSeconds || 5,
      requestId,
    };
  }

  if ((status !== null && status >= 500) || rawCode === "harness_unavailable" || rawCode === "host_capacity_unavailable") {
    return {
      code: rawCode || "harness_unavailable",
      status: status || 503,
      message: serverMsg || "Hivra Design control plane is temporarily unavailable.",
      nextStep: retryAfterSeconds ? `Retry in ${retryAfterSeconds} seconds.` : "Wait a moment and retry.",
      actionUrl: null,
      retryable: true,
      retryAfterSeconds: retryAfterSeconds || 10,
      requestId,
    };
  }

  return {
    code: rawCode || "design_error",
    status,
    message: serverMsg || "Hivra Design request failed.",
    nextStep: "Run `hivra design help` or retry with `--json` to inspect structured error fields.",
    actionUrl: null,
    retryable: false,
    retryAfterSeconds,
    requestId,
  };
}

export function resolveDesignConnection({ flags = {}, stateDir, env = process.env } = {}) {
  if (flags.token !== undefined || flags["api-key"] !== undefined) {
    throw createDesignCliError({
      code: "unsafe_secret_flag",
      status: 400,
      message: "Passing API keys via CLI flags is disabled so credentials never leak into shell history or process lists.",
      nextStep: "Set the `HIVRA_API_KEY` environment variable or run `hivra login` instead.",
    });
  }

  const saved = loadCliConfig(stateDir);
  const rawUrl =
    optionalStringFlag(flags, "url") ||
    optionalStringFlag(flags, "hub") ||
    (typeof env.HIVRA_HUB_URL === "string" && env.HIVRA_HUB_URL.trim() ? env.HIVRA_HUB_URL.trim() : "") ||
    (typeof env.HIVRA_URL === "string" && env.HIVRA_URL.trim() ? env.HIVRA_URL.trim() : "") ||
    (typeof saved?.url === "string" && saved.url.trim() ? saved.url.trim() : "") ||
    DEFAULT_DESIGN_HUB_URL;

  const hubUrl = stripTrailingSlashes(rawUrl);
  let parsedUrl;
  try {
    parsedUrl = new URL(hubUrl);
  } catch {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: `Invalid hub URL "${sanitizeUserMessage(rawUrl)}".`,
      nextStep: "Pass a valid http(s) URL via `--url https://hivra.cloud` or `HIVRA_HUB_URL`.",
    });
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: "Hub URL must use http:// or https://.",
      nextStep: "Pass a valid https:// hub URL via `--url` or `HIVRA_HUB_URL`.",
    });
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: "Hub URL must not contain embedded credentials.",
      nextStep: "Remove credentials from the URL and authenticate with `HIVRA_API_KEY` or `hivra login`.",
    });
  }
  if (parsedUrl.protocol === "http:" && !isLoopbackHost(parsedUrl.hostname)) {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: `Refusing to send Hivra credentials over plaintext http:// to non-loopback host "${sanitizeUserMessage(parsedUrl.hostname)}".`,
      nextStep: `Use https://${sanitizeUserMessage(parsedUrl.host)} (plaintext http:// is only allowed for localhost, 127.0.0.1, or ::1).`,
    });
  }

  let token = "";
  let tokenSource = "none";
  if (typeof env.HIVRA_API_KEY === "string" && env.HIVRA_API_KEY.trim()) {
    token = env.HIVRA_API_KEY.trim();
    tokenSource = "env:HIVRA_API_KEY";
  } else if (typeof env.HIVRA_TOKEN === "string" && env.HIVRA_TOKEN.trim()) {
    token = env.HIVRA_TOKEN.trim();
    tokenSource = "env:HIVRA_TOKEN";
  } else if (typeof saved?.token === "string" && saved.token.trim()) {
    token = saved.token.trim();
    tokenSource = "cli_config";
  }

  if (!token) {
    const keysUrl = resolveActionUrl(hubUrl, null, "/dashboard/settings/api-keys");
    throw createDesignCliError({
      code: "missing_auth",
      status: 401,
      message: "No Hivra credentials configured.",
      nextStep: `Run \`hivra login --url ${hubUrl}\` or set \`HIVRA_API_KEY\` (with design:read and design:write scopes from ${keysUrl}).`,
      actionUrl: keysUrl,
    });
  }

  return { hubUrl, token, tokenSource };
}

function validateJobId(jobId) {
  const clean = String(jobId || "").trim();
  if (!clean) {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: "Missing required <job-id> argument.",
      nextStep: "Run `hivra design list` to see your design job IDs.",
    });
  }
  if (!UUID_REGEX.test(clean)) {
    throw createDesignCliError({
      code: "validation_error",
      status: 400,
      message: "Design job ID must be a valid UUID.",
      nextStep: "Copy the full UUID from `hivra design list` or `hivra design create`.",
    });
  }
  return clean;
}

function normalizeHostname(hostname) {
  let host = String(hostname || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0:0:0:0:0:0:0:1";
}

function isBlockedPrivateHost(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    host === "::1" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  // IPv6 ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped (::ffff:...)
  if (host.includes(":")) {
    if (/^(?:fc|fd|fe[89ab]|::ffff:)/i.test(host)) return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b, c, d] = ipv4Match.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function validateDownloadUrl(raw, { hubUrl } = {}) {
  const trimmed = String(raw || "").trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createDesignCliError({
      code: "invalid_download_url",
      status: 502,
      message: "Release manifest contained an invalid download URL.",
      nextStep: "Re-run `hivra design export <job-id> --refresh` or check the hub response.",
    });
  }
  if (parsed.username || parsed.password) {
    throw createDesignCliError({
      code: "invalid_download_url",
      status: 502,
      message: "Refusing to follow a download URL containing embedded credentials.",
      nextStep: "Re-run `hivra design export <job-id> --refresh` or check the hub response.",
    });
  }
  let hubOrigin = null;
  let hubIsHttp = false;
  try {
    const parsedHub = new URL(hubUrl || DEFAULT_DESIGN_HUB_URL);
    hubOrigin = parsedHub.origin;
    hubIsHttp = parsedHub.protocol === "http:";
  } catch {
    // ignore
  }
  const sameHttpOrigin = hubIsHttp && parsed.protocol === "http:" && parsed.origin === hubOrigin;
  if (parsed.protocol !== "https:" && !sameHttpOrigin) {
    throw createDesignCliError({
      code: "invalid_download_url",
      status: 502,
      message: "Release download URL must use https://.",
      nextStep: "Re-run `hivra design export <job-id> --refresh` or check the hub response.",
    });
  }
  if (!sameHttpOrigin && isBlockedPrivateHost(parsed.hostname)) {
    throw createDesignCliError({
      code: "invalid_download_url",
      status: 502,
      message: "Refusing to download release bundle from a private, loopback, or metadata host.",
      nextStep: "Re-run `hivra design export <job-id> --refresh` or check the hub response.",
    });
  }
  return parsed.toString();
}

function validatePublicHttpUrl(raw, flagName) {
  const trimmed = String(raw || "").trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createDesignCliError({
      code: "invalid_redesign_url",
      status: 422,
      message: `--${flagName} must be a valid public http(s) URL.`,
      nextStep: `Pass a full URL such as --${flagName} https://example.com.`,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createDesignCliError({
      code: "invalid_redesign_url",
      status: 422,
      message: `--${flagName} must use http:// or https://.`,
      nextStep: `Pass a public http(s) URL via --${flagName}.`,
    });
  }
  if (parsed.username || parsed.password) {
    throw createDesignCliError({
      code: "invalid_redesign_url",
      status: 422,
      message: `--${flagName} must not contain embedded credentials.`,
      nextStep: `Remove credentials from --${flagName} and retry.`,
    });
  }
  if (isBlockedPrivateHost(parsed.hostname)) {
    throw createDesignCliError({
      code: "invalid_redesign_url",
      status: 422,
      message: `--${flagName} must point to a public host (private, loopback, and metadata addresses are blocked).`,
      nextStep: `Pass a publicly reachable website URL such as --${flagName} https://example.com.`,
    });
  }
  return trimmed;
}

export class DesignClient {
  constructor({ hubUrl, token, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_DESIGN_TIMEOUT_MS }) {
    this.hubUrl = stripTrailingSlashes(hubUrl || DEFAULT_DESIGN_HUB_URL);
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(pathname, { method = "GET", body, idempotencyKey, timeoutMs = this.timeoutMs } = {}) {
    const headers = {
      accept: "application/json",
      authorization: `Bearer ${this.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(idempotencyKey ? { "idempotency-key": String(idempotencyKey).trim() } : {}),
    };

    const response = await this.fetchImpl(`${this.hubUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const requestId =
      response.headers?.get?.("x-request-id") ||
      response.headers?.get?.("x-hivra-request-id") ||
      null;
    const retryAfterHeader = parseRetryAfterHeader(response.headers?.get?.("retry-after"));
    const idempotencyReplayed = response.headers?.get?.("idempotency-replayed") === "true";

    const parsed = await response.json().catch(() => null);
    if (!response.ok) {
      const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
      const code =
        (typeof errObj?.code === "string" && errObj.code) ||
        (typeof parsed?.code === "string" && parsed.code) ||
        null;
      const message =
        (typeof errObj?.message === "string" && errObj.message) ||
        (typeof parsed?.error === "string" && parsed.error) ||
        (typeof parsed?.message === "string" && parsed.message) ||
        `Hivra Design API returned HTTP ${response.status}.`;
      const details =
        (errObj?.details && typeof errObj.details === "object" ? errObj.details : null) ||
        (parsed?.details && typeof parsed.details === "object" ? parsed.details : null) ||
        {};
      const bodyRetry =
        typeof errObj?.retryAfterSeconds === "number"
          ? errObj.retryAfterSeconds
          : typeof parsed?.retry_after_seconds === "number"
            ? parsed.retry_after_seconds
            : typeof parsed?.retryAfterSeconds === "number"
              ? parsed.retryAfterSeconds
              : null;

      const serverRetryable =
        typeof errObj?.retryable === "boolean"
          ? errObj.retryable
          : typeof parsed?.retryable === "boolean"
            ? parsed.retryable
            : undefined;

      const err = new Error(message);
      err.status = response.status;
      err.code = code;
      err.requestId = errObj?.requestId || parsed?.requestId || parsed?.request_id || requestId;
      err.retryAfterSeconds = bodyRetry ?? retryAfterHeader;
      if (serverRetryable !== undefined) err.retryable = serverRetryable;
      err.details = details;
      throw err;
    }

    return {
      status: response.status,
      requestId: parsed?.requestId || requestId,
      idempotencyReplayed,
      data: parsed && typeof parsed === "object" ? parsed : {},
    };
  }

  async createJob(payload, { idempotencyKey } = {}) {
    const res = await this.request("/api/v1/design/jobs", {
      method: "POST",
      body: payload,
      idempotencyKey,
    });
    return {
      job: res.data.job ?? res.data,
      requestId: res.requestId,
      idempotencyReplayed: res.idempotencyReplayed,
    };
  }

  async listJobs({ phase, limit, cursor } = {}) {
    const qs = new URLSearchParams();
    if (phase) qs.set("phase", String(phase).trim());
    if (limit !== undefined && limit !== null) qs.set("limit", String(limit));
    if (cursor) qs.set("cursor", String(cursor).trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.request(`/api/v1/design/jobs${suffix}`);
    return {
      jobs: Array.isArray(res.data.data) ? res.data.data : Array.isArray(res.data.jobs) ? res.data.jobs : [],
      nextCursor: res.data.nextCursor ?? null,
      hasMore: Boolean(res.data.hasMore),
      entitlement: res.data.entitlement ?? null,
      requestId: res.requestId,
    };
  }

  async getJob(jobId, { refresh = false } = {}) {
    const suffix = refresh ? "?refresh=true" : "";
    const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}${suffix}`);
    return {
      job: res.data.job ?? res.data,
      requestId: res.requestId,
    };
  }

  async selectPitch(jobId, { pitchId, scope = "theme" }, { idempotencyKey } = {}) {
    const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}/pitches/select`, {
      method: "POST",
      body: { pitchId, scope },
      idempotencyKey,
    });
    return {
      job: res.data.job ?? res.data,
      requestId: res.requestId,
      idempotencyReplayed: res.idempotencyReplayed,
    };
  }

  async iteratePitches(jobId, { feedback = "", count = 3, scope = "theme", target, parentId }, { idempotencyKey } = {}) {
    const body = {
      count,
      scope,
      feedback,
      ...(target ? { target } : {}),
      ...(parentId ? { parentId } : {}),
    };
    const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}/pitches/iterate`, {
      method: "POST",
      body,
      idempotencyKey,
    });
    return {
      job: res.data.job ?? res.data,
      requestId: res.requestId,
      idempotencyReplayed: res.idempotencyReplayed,
    };
  }

  async steerJob(jobId, { instruction, checkpointId }, { idempotencyKey } = {}) {
    const body = checkpointId ? { checkpointId } : { instruction };
    const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}/steer`, {
      method: "POST",
      body,
      idempotencyKey,
    });
    return {
      job: res.data.job ?? res.data,
      requestId: res.requestId,
      idempotencyReplayed: res.idempotencyReplayed,
    };
  }

  async resumeJob(jobId, { idempotencyKey } = {}) {
    const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}/resume`, {
      method: "POST",
      body: {},
      idempotencyKey,
    });
    return {
      job: res.data.job ?? res.data,
      requestId: res.requestId,
      idempotencyReplayed: res.idempotencyReplayed,
    };
  }

  async exportRelease(jobId, { refresh = false, idempotencyKey } = {}) {
    let get404Err = null;
    if (!refresh) {
      try {
        const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}/export`);
        return {
          release: res.data.release ?? res.data,
          requestId: res.requestId,
          idempotencyReplayed: false,
        };
      } catch (err) {
        if (err?.status !== 404) throw err;
        get404Err = err;
        // No cached release yet; fall through to POST to trigger verified export generation.
      }
    }
    try {
      const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}/export`, {
        method: "POST",
        body: {},
        idempotencyKey,
      });
      return {
        release: res.data.release ?? res.data,
        requestId: res.requestId,
        idempotencyReplayed: res.idempotencyReplayed,
      };
    } catch (postErr) {
      if (get404Err && postErr?.status === 403) {
        throw get404Err;
      }
      throw postErr;
    }
  }

  async downloadRelease(
    downloadUrl,
    outPath,
    { expectedSha256 = null, releaseSlug = "design-release", maxBytes = MAX_RELEASE_DOWNLOAD_BYTES } = {},
  ) {
    let normalizedExpectedSha256 = null;
    if (expectedSha256 !== null && expectedSha256 !== undefined && String(expectedSha256).trim() !== "") {
      const trimmedSha = String(expectedSha256).trim();
      if (!/^[0-9a-f]{64}$/i.test(trimmedSha)) {
        throw createDesignCliError({
          code: "checksum_mismatch",
          status: 502,
          message: "Release manifest contained a malformed SHA-256 checksum.",
          nextStep: "Re-run `hivra design export <job-id> --refresh --out <path>` to fetch a fresh manifest.",
          retryable: true,
        });
      }
      normalizedExpectedSha256 = trimmedSha.toLowerCase();
    }

    let currentUrl = validateDownloadUrl(downloadUrl, { hubUrl: this.hubUrl });
    let response = null;
    const maxRedirects = 3;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      response = await this.fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(this.timeoutMs, 60_000)),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.("location");
        await response.body?.cancel?.().catch(() => {});
        if (!location || hop === maxRedirects) {
          throw createDesignCliError({
            code: "invalid_download_url",
            status: 502,
            message: "Release download exceeded safe redirect limits.",
            nextStep: "Re-run `hivra design export <job-id> --refresh` or check the hub response.",
          });
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw createDesignCliError({
            code: "invalid_download_url",
            status: 502,
            message: "Release download redirect contained an invalid Location header.",
            nextStep: "Re-run `hivra design export <job-id> --refresh` or check the hub response.",
          });
        }
        currentUrl = validateDownloadUrl(nextUrl, { hubUrl: this.hubUrl });
        continue;
      }
      break;
    }
    if (!response || !response.ok) {
      await response?.body?.cancel?.().catch(() => {});
      const err = new Error(`Failed to download release bundle (HTTP ${response?.status ?? "unknown"}).`);
      err.status = response?.status ?? 502;
      err.code = "download_failed";
      throw err;
    }

    const contentLengthHeader = response.headers?.get?.("content-length");
    if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())) {
      const declaredBytes = Number.parseInt(contentLengthHeader.trim(), 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw createDesignCliError({
          code: "download_too_large",
          status: 502,
          message: `Release bundle exceeds the maximum allowed download size (${maxBytes} bytes).`,
          nextStep: "Verify the release manifest or contact support before retrying.",
        });
      }
    }

    let buffer;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw createDesignCliError({
              code: "download_too_large",
              status: 502,
              message: `Release bundle exceeds the maximum allowed download size (${maxBytes} bytes).`,
              nextStep: "Verify the release manifest or contact support before retrying.",
            });
          }
          chunks.push(chunk);
        }
      } finally {
        reader.releaseLock?.();
      }
      buffer = Buffer.concat(chunks, totalBytes);
    } else {
      const arrayBuf = await response.arrayBuffer();
      buffer = Buffer.from(arrayBuf);
      if (buffer.length > maxBytes) {
        throw createDesignCliError({
          code: "download_too_large",
          status: 502,
          message: `Release bundle exceeds the maximum allowed download size (${maxBytes} bytes).`,
          nextStep: "Verify the release manifest or contact support before retrying.",
        });
      }
    }

    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    if (normalizedExpectedSha256 && sha256 !== normalizedExpectedSha256) {
      throw createDesignCliError({
        code: "checksum_mismatch",
        status: 502,
        message: "Downloaded release bundle checksum did not match the signed release manifest.",
        nextStep: "Re-run `hivra design export <job-id> --refresh --out <path>` to fetch a fresh bundle.",
        retryable: true,
      });
    }

    let resolvedOut = path.resolve(outPath);
    if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
      const safeSlug =
        String(releaseSlug || "design-release")
          .replace(/[^A-Za-z0-9._-]/g, "-")
          .replace(/^\.+/, "") || "design-release";
      resolvedOut = path.join(resolvedOut, `${safeSlug}.zip`);
    } else {
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    }

    const tmpPath = `${resolvedOut}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tmpPath, buffer, { mode: 0o644, flag: "wx" });
      fs.renameSync(tmpPath, resolvedOut);
    } catch {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      throw createDesignCliError({
        code: "write_failed",
        status: null,
        message: "Could not write the downloaded release bundle to the requested output location.",
        nextStep: "Verify the target directory exists and is writable, then retry.",
      });
    }

    return {
      savedPath: resolvedOut,
      bytes: buffer.length,
      sha256,
    };
  }

  async cancelJob(jobId, { idempotencyKey } = {}) {
    const res = await this.request(`/api/v1/design/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: {},
      idempotencyKey,
    });
    return {
      job: res.data.job ?? res.data,
      requestId: res.requestId,
      idempotencyReplayed: res.idempotencyReplayed,
    };
  }

  async watchJob(
    jobId,
    {
      untilPhases = DEFAULT_WATCH_UNTIL_PHASES,
      intervalSec = null,
      timeoutSec = DEFAULT_WATCH_TIMEOUT_SEC,
      onUpdate = null,
      sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    } = {},
  ) {
    const targetPhases = new Set(
      (Array.isArray(untilPhases) ? untilPhases : String(untilPhases).split(","))
        .map((p) => String(p || "").trim().toLowerCase())
        .filter(Boolean),
    );
    if (targetPhases.size === 0) {
      for (const p of DEFAULT_WATCH_UNTIL_PHASES) targetPhases.add(p);
    }

    const startedAt = Date.now();
    const deadlineMs = startedAt + timeoutSec * 1000;
    let polls = 0;
    let lastPhase = null;

    while (true) {
      let result;
      try {
        result = await this.getJob(jobId, { refresh: true });
      } catch (err) {
        if (err?.status === 429 && Date.now() < deadlineMs) {
          const waitSec = Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, err.retryAfterSeconds || 5));
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) break;
          await sleepImpl(Math.min(waitSec * 1000, remainingMs));
          continue;
        }
        throw err;
      }

      polls += 1;
      const job = result.job;
      const phase = String(job?.publicPhase || "").toLowerCase();
      if (typeof onUpdate === "function" && phase !== lastPhase) {
        onUpdate({ job, polls, elapsedMs: Date.now() - startedAt });
      }
      lastPhase = phase;

      if (targetPhases.has(phase) || TERMINAL_WATCH_PHASES.has(phase)) {
        return {
          job,
          polls,
          elapsedMs: Date.now() - startedAt,
          reachedPhase: phase,
          unexpectedTerminal: !targetPhases.has(phase),
          requestId: result.requestId,
        };
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw createDesignCliError({
          code: "watch_timeout",
          status: 408,
          message: `Timed out after ${timeoutSec}s while job ${jobId} was still in phase "${phase || "unknown"}".`,
          nextStep: `Continue polling with \`hivra design watch ${jobId}\` or inspect with \`hivra design status ${jobId}\`.`,
          retryable: true,
        });
      }

      const serverSec =
        typeof job?.recommendedPollAfterSeconds === "number" && Number.isFinite(job.recommendedPollAfterSeconds)
          ? job.recommendedPollAfterSeconds
          : 5;
      const effectiveSec = intervalSec !== null ? intervalSec : serverSec;
      const clampedMs = Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, effectiveSec)) * 1000;
      await sleepImpl(Math.min(clampedMs, remainingMs));
    }

    throw createDesignCliError({
      code: "watch_timeout",
      status: 408,
      message: `Timed out after ${timeoutSec}s waiting for job ${jobId}.`,
      nextStep: `Continue polling with \`hivra design watch ${jobId}\`.`,
      retryable: true,
    });
  }
}

export function suggestedNextCommand(job) {
  if (!job || typeof job !== "object") return null;
  const id = job.id;
  const phase = job.publicPhase;
  if (!id) return null;

  switch (phase) {
    case "planning":
    case "building":
    case "finalizing":
      return `hivra design watch ${id}`;
    case "concepts_ready": {
      const firstPitch = Array.isArray(job.pitches) && job.pitches[0]?.pitchId ? job.pitches[0].pitchId : "<pitch-id>";
      return `hivra design select ${id} ${firstPitch}`;
    }
    case "ready":
      return `hivra design export ${id}`;
    case "awaiting_videos":
      return job.videoHandoff?.status === "ready_to_resume" ? `hivra design resume ${id}` : null;
    case "paused_quota":
      return `hivra design resume ${id}`;
    default:
      return null;
  }
}

export function formatJobSummaryLines(job) {
  const lines = [];
  const phaseLabel = job.phaseLabel ? `${job.phaseLabel} (${job.publicPhase})` : job.publicPhase || "unknown";
  const phaseStep = job.phaseIndex ? `Phase ${job.phaseIndex}/4 · ` : "";
  lines.push(`Job:     ${job.id}`);
  lines.push(`Status:  ${phaseStep}${phaseLabel}`);
  lines.push(`Mode:    ${job.mode || "standard"} (selection: ${job.selectionMode || "manual"})`);
  if (job.credits?.startAccountingState) {
    const accounting = String(job.credits.startAccountingState);
    const accountingSummary =
      accounting === "released"
        ? "released (not counted against included starts; BYOK provider usage is billed separately)"
        : accounting === "committed"
          ? "committed (counted against included starts; BYOK provider usage is billed separately)"
          : accounting;
    lines.push(`Starts:  ${accountingSummary}`);
  }
  if (job.previewUrl) lines.push(`Preview: ${job.previewUrl}`);
  if (Array.isArray(job.nextAllowedActions) && job.nextAllowedActions.length > 0) {
    lines.push(`Actions: ${job.nextAllowedActions.join(", ")}`);
  }
  if (job.selectedPitchId) {
    lines.push(`Concept: ${job.selectedPitchId} (selected)`);
  }
  if (Array.isArray(job.pitches) && job.pitches.length > 0) {
    lines.push("");
    lines.push(`Visual concepts (round ${job.pitchRoundsUsed ?? 1}/${job.maxPitchRounds ?? 3}):`);
    for (const pitch of job.pitches) {
      const marker = pitch.pitchId === job.selectedPitchId ? "*" : "-";
      const preview = pitch.previewUrl ? ` — ${pitch.previewUrl}` : "";
      lines.push(`  ${marker} ${pitch.pitchId}: ${pitch.title || "Concept"}${preview}`);
      if (pitch.summary) lines.push(`    ${pitch.summary}`);
    }
  }
  if (job.videoHandoff && typeof job.videoHandoff === "object") {
    const uploaded = job.videoHandoff.uploadedCount ?? 0;
    const total =
      job.videoHandoff.totalCount ??
      (Array.isArray(job.videoHandoff.shots) ? job.videoHandoff.shots.length : 0);
    const vhStatus = job.videoHandoff.status || "awaiting_uploads";
    lines.push("");
    lines.push(`Videos:  ${uploaded}/${total} uploaded (${vhStatus})`);
    if (Array.isArray(job.videoHandoff.shots) && job.videoHandoff.shots.length > 0) {
      const pendingShots = job.videoHandoff.shots.filter(
        (shot) => shot?.uploaded !== true && shot?.status !== "uploaded",
      );
      for (const shot of pendingShots.slice(0, 5)) {
        const shotId = shot.id || shot.shotId || "shot";
        const label = shot.title || shot.label || shot.prompt || "pending upload";
        const stateLabel = shot.uploaded === false ? "pending" : shot.status || "pending";
        lines.push(`  - ${shotId} [${stateLabel}]: ${sanitizeUserMessage(String(label))}`);
      }
    }
  }
  if (Array.isArray(job.checkpoints) && job.checkpoints.length > 0) {
    lines.push("");
    lines.push(`Checkpoints (${job.checkpoints.length}):`);
    for (const cp of job.checkpoints.slice(-5)) {
      lines.push(`  - ${cp.checkpointId} [${cp.phase}]: ${cp.summary || "Checkpoint"}`);
    }
  }
  if (job.pauseRecovery?.message) {
    lines.push("");
    lines.push(`Paused:  ${job.pauseRecovery.message}`);
  } else if (job.resumeGuidance) {
    lines.push("");
    lines.push(`Notice:  ${job.resumeGuidance}`);
  }
  if (job.errorMessage) {
    lines.push(`Error:   ${sanitizeUserMessage(job.errorMessage)}`);
  }
  const nextCmd = suggestedNextCommand(job);
  if (nextCmd) {
    lines.push("");
    lines.push(`Next:    ${nextCmd}`);
  }
  return lines;
}

export function formatJobListLines({ jobs, entitlement, hasMore, nextCursor }) {
  const lines = [];
  if (entitlement) {
    const byok = entitlement.byokConfigured ? "configured" : "missing";
    lines.push(
      `Plan: ${entitlement.planName || entitlement.planKey} | Starts left: ${entitlement.startsRemainingThisCycle ?? "?"}/${entitlement.includedStartsPerCycle ?? "?"} | Active: ${entitlement.activeJobCount ?? 0}/${entitlement.maxActiveJobs ?? "?"} | Vault BYOK: ${byok}`,
    );
    lines.push("");
  }
  if (!jobs || jobs.length === 0) {
    lines.push("No Hivra Design jobs found.");
    lines.push('Start one with: hivra design create "A modern website for ..."');
    return lines;
  }
  for (const job of jobs) {
    const phase = job.publicPhase || "unknown";
    const brief = typeof job.brief === "string"
      ? job.brief.length > 60
        ? `${job.brief.slice(0, 57)}...`
        : job.brief
      : "";
    lines.push(`${job.id}  [${phase}]  (${job.mode || "standard"})  ${brief}`);
  }
  if (hasMore && nextCursor) {
    lines.push("");
    lines.push(`More results available: hivra design list --cursor ${nextCursor}`);
  }
  return lines;
}

export function formatReleaseLines(release, download = null) {
  const lines = [
    `Release: ${release.releaseSlug || release.id}`,
    `Path:    ${release.releasePath || `releases/${release.releaseSlug || "site"}/`}`,
    `Files:   ${release.fileCount ?? (Array.isArray(release.files) ? release.files.length : 0)} (${release.totalBytes ?? 0} bytes)`,
    `SHA-256: ${release.bundleSha256 || "n/a"}`,
  ];
  if (release.downloadUrl) lines.push(`URL:     ${release.downloadUrl}`);
  if (release.expiresAt) lines.push(`Expires: ${release.expiresAt}`);
  if (download) {
    lines.push(`Saved:   ${download.savedPath} (${download.bytes} bytes)`);
  } else if (release.downloadUrl) {
    lines.push("");
    lines.push(`Download: hivra design export ${release.jobId} --out ./${release.releaseSlug || "site"}.zip`);
  }
  return lines;
}

export function formatDesignErrorLines(normalized) {
  const lines = [`Error [${normalized.code}]: ${normalized.message}`];
  if (normalized.nextStep) lines.push(`Next step: ${normalized.nextStep}`);
  if (normalized.requestId) lines.push(`Request ID: ${normalized.requestId}`);
  return lines;
}

function emitOutput(payload, { json, lines, stdout, stderr, isError = false }) {
  if (json) {
    stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  const stream = isError ? stderr : stdout;
  for (const line of lines) {
    stream.write(`${line}\n`);
  }
}

function emitWatchResult({ watched, idempotencyReplayed, json, stdout, stderr, hubUrl }) {
  const basePayload = {
    job: watched.job,
    polls: watched.polls,
    elapsedMs: watched.elapsedMs,
    reachedPhase: watched.reachedPhase,
    ...(idempotencyReplayed !== undefined ? { idempotencyReplayed } : {}),
    ...(watched.requestId ? { requestId: watched.requestId } : {}),
  };

  if (watched.reachedPhase === "failed" || (watched.reachedPhase === "cancelled" && watched.unexpectedTerminal)) {
    const jobId = watched.job?.id || "<job-id>";
    const isCancelled = watched.reachedPhase === "cancelled";
    const normalized = normalizeDesignError(
      createDesignCliError({
        code: isCancelled ? "job_cancelled" : watched.job?.errorCode || "job_failed",
        status: isCancelled ? 409 : 500,
        message: isCancelled
          ? `Hivra Design job ${jobId} was cancelled before reaching the requested phase.`
          : watched.job?.errorMessage || `Hivra Design job ${jobId} failed.`,
        nextStep: `Inspect details with \`hivra design status ${jobId}\` or start a new build with \`hivra design create\`.`,
        requestId: watched.requestId || null,
      }),
      { hubUrl },
    );
    emitOutput(
      { ok: false, error: normalized, ...basePayload },
      {
        json,
        lines: ["", ...formatJobSummaryLines(watched.job), "", ...formatDesignErrorLines(normalized)],
        stdout,
        stderr,
        isError: true,
      },
    );
    return 1;
  }

  emitOutput(
    { ok: true, ...basePayload },
    { json, lines: ["", ...formatJobSummaryLines(watched.job)], stdout, stderr },
  );
  return 0;
}

export async function runDesignCommand({
  positionals = [],
  flags = {},
  json = false,
  stateDir,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = globalThis.fetch,
  env = process.env,
  sleepImpl,
} = {}) {
  const action = String(positionals[1] || "help").trim().toLowerCase();
  if (!action || action === "help" || flagBool(flags.help)) {
    stdout.write(`${DESIGN_HELP_TEXT}\n`);
    return 0;
  }

  let connection;
  try {
    connection = resolveDesignConnection({ flags, stateDir, env });
  } catch (err) {
    const normalized = normalizeDesignError(err, { hubUrl: DEFAULT_DESIGN_HUB_URL });
    emitOutput({ ok: false, error: normalized }, { json, lines: formatDesignErrorLines(normalized), stdout, stderr, isError: true });
    return 1;
  }

  const client = new DesignClient({
    hubUrl: connection.hubUrl,
    token: connection.token,
    fetchImpl,
  });

  try {
    const idempotencyKey = optionalStringFlag(flags, "idempotency-key");

    if (action === "list" || action === "ls") {
      const phase = optionalStringFlag(flags, "phase");
      const limit = flags.limit !== undefined ? parseIntInRange(flags.limit, 20, "limit", { min: 1, max: 50 }) : undefined;
      const cursor = optionalStringFlag(flags, "cursor");
      const res = await client.listJobs({ phase, limit, cursor });
      emitOutput(
        {
          ok: true,
          jobs: res.jobs,
          nextCursor: res.nextCursor,
          hasMore: res.hasMore,
          entitlement: res.entitlement,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobListLines(res), stdout, stderr },
      );
      return 0;
    }

    if (action === "create" || action === "new") {
      const briefFile = optionalStringFlag(flags, "brief-file");
      let brief = optionalStringFlag(flags, "brief") || positionals.slice(2).join(" ").trim();
      if (briefFile) {
        const resolvedBriefFile = path.resolve(briefFile);
        let stat;
        try {
          stat = fs.statSync(resolvedBriefFile);
        } catch {
          throw createDesignCliError({
            code: "validation_error",
            status: 400,
            message: "Could not read the specified --brief-file.",
            nextStep: "Verify the file exists and is readable, or pass the brief directly as an argument.",
          });
        }
        if (!stat.isFile()) {
          throw createDesignCliError({
            code: "validation_error",
            status: 400,
            message: "--brief-file must point to a regular file.",
            nextStep: "Pass a path to a UTF-8 text or Markdown file via --brief-file.",
          });
        }
        if (stat.size > MAX_BRIEF_FILE_BYTES) {
          throw createDesignCliError({
            code: "validation_error",
            status: 400,
            message: `--brief-file exceeds the maximum supported size (${MAX_BRIEF_FILE_BYTES} bytes).`,
            nextStep: "Shorten the brief file to under 64 KiB and retry.",
          });
        }
        try {
          brief = fs.readFileSync(resolvedBriefFile, "utf8").trim();
        } catch {
          throw createDesignCliError({
            code: "validation_error",
            status: 400,
            message: "Could not read the specified --brief-file.",
            nextStep: "Verify the file exists and is readable, or pass the brief directly as an argument.",
          });
        }
      }
      if (!brief) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: "A project brief is required to create a Hivra Design job.",
          nextStep: 'Run `hivra design create "A modern landing page for ..."` or pass `--brief-file <path>`.',
        });
      }

      const mode = String(optionalStringFlag(flags, "mode") || "standard").trim().toLowerCase();
      if (!DESIGN_MODES.includes(mode) && mode !== "functional") {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: `Invalid --mode "${mode}". Allowed values: ${DESIGN_MODES.join(", ")}.`,
          nextStep: `Retry with --mode standard, --mode redesign, or --mode artistic.`,
        });
      }

      const selectionMode = String(optionalStringFlag(flags, "selection-mode") || "manual").trim().toLowerCase();
      if (!DESIGN_SELECTION_MODES.includes(selectionMode)) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: `Invalid --selection-mode "${selectionMode}". Allowed values: ${DESIGN_SELECTION_MODES.join(", ")}.`,
          nextStep: "Retry with --selection-mode manual or --selection-mode auto.",
        });
      }

      const pitchCount = parseIntInRange(flags["pitch-count"], 3, "pitch-count", { min: 1, max: 3 });
      const siteType = optionalStringFlag(flags, "site-type");
      const rawRedesignUrl = optionalStringFlag(flags, "redesign-url");
      const redesignUrl = rawRedesignUrl ? validatePublicHttpUrl(rawRedesignUrl, "redesign-url") : undefined;
      if (mode === "redesign" && !redesignUrl) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: '--redesign-url is required when --mode is "redesign".',
          nextStep: "Pass the existing public website URL via `--redesign-url https://example.com`.",
        });
      }

      const billingPreference = String(optionalStringFlag(flags, "billing") || "auto").trim().toLowerCase();
      if (!DESIGN_BILLING_PREFERENCES.includes(billingPreference)) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: `Invalid --billing "${billingPreference}". Allowed values: ${DESIGN_BILLING_PREFERENCES.join(", ")}.`,
          nextStep: "Retry with --billing auto, --billing credits, or --billing byo_model.",
        });
      }

      const customerConstraints = joinRepeatableStringFlag(flags, "constraints");
      const includeVideo = flagBool(flags["include-video"]);
      const videoSource = optionalStringFlag(flags, "video-source")?.trim().toLowerCase();
      const videoProvider = optionalStringFlag(flags, "video-provider")?.trim().toLowerCase();
      const videoModel = optionalStringFlag(flags, "video-model")?.trim();

      let videoOptions;
      if (includeVideo || videoSource || videoProvider || videoModel) {
        if (videoSource && !DESIGN_VIDEO_SOURCES.includes(videoSource)) {
          throw createDesignCliError({
            code: "validation_error",
            status: 400,
            message: `Invalid --video-source "${videoSource}". Allowed values: ${DESIGN_VIDEO_SOURCES.join(", ")}.`,
            nextStep: "Retry with --video-source api or --video-source manual.",
          });
        }
        if (videoProvider === "useapi") {
          throw createDesignCliError({
            code: "validation_error",
            status: 422,
            message: "The requested video provider is retired and not supported.",
            nextStep: `Choose one of: ${DESIGN_VIDEO_PROVIDERS.join(", ")}.`,
          });
        }
        if (videoProvider && !DESIGN_VIDEO_PROVIDERS.includes(videoProvider)) {
          throw createDesignCliError({
            code: "validation_error",
            status: 400,
            message: `Invalid --video-provider "${videoProvider}". Allowed values: ${DESIGN_VIDEO_PROVIDERS.join(", ")}.`,
            nextStep: `Retry with --video-provider set to one of: ${DESIGN_VIDEO_PROVIDERS.join(", ")}.`,
          });
        }
        videoOptions = {
          includeVideo: includeVideo || Boolean(videoSource || videoProvider || videoModel),
          videoSource: videoSource || "api",
          ...(videoProvider ? { videoProvider } : {}),
          ...(videoModel ? { videoModel } : {}),
        };
      }

      const payload = {
        brief,
        mode,
        selectionMode,
        pitchCount,
        billingPreference,
        ...(siteType ? { siteType } : {}),
        ...(redesignUrl ? { redesignUrl } : {}),
        ...(customerConstraints ? { customerConstraints } : {}),
        ...(videoOptions ? { videoOptions } : {}),
      };

      const created = await client.createJob(payload, { idempotencyKey });
      if (flagBool(flags.watch) && created.job?.id) {
        if (!json) {
          stdout.write(`Created job ${created.job.id} (${created.job.publicPhase}). Watching progress...\n`);
        }
        const until = optionalStringFlag(flags, "until") || DEFAULT_WATCH_UNTIL_PHASES;
        const intervalSec = flags.interval !== undefined
          ? parseIntInRange(flags.interval, 5, "interval", { min: MIN_POLL_INTERVAL_SEC, max: MAX_POLL_INTERVAL_SEC })
          : null;
        const timeoutSec = parseIntInRange(flags.timeout, DEFAULT_WATCH_TIMEOUT_SEC, "timeout", { min: 1, max: MAX_WATCH_TIMEOUT_SEC });
        const watched = await client.watchJob(created.job.id, {
          untilPhases: until,
          intervalSec,
          timeoutSec,
          sleepImpl,
          onUpdate: json
            ? null
            : ({ job }) => {
                stdout.write(`  [${job.publicPhase}] ${job.phaseLabel || job.publicPhase}\n`);
              },
        });
        return emitWatchResult({
          watched,
          idempotencyReplayed: created.idempotencyReplayed,
          json,
          stdout,
          stderr,
          hubUrl: connection.hubUrl,
        });
      }

      emitOutput(
        {
          ok: true,
          job: created.job,
          idempotencyReplayed: created.idempotencyReplayed,
          ...(created.requestId ? { requestId: created.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(created.job), stdout, stderr },
      );
      return 0;
    }

    if (action === "status" || action === "get") {
      const jobId = validateJobId(positionals[2]);
      const refresh = flagBool(flags.refresh);
      const res = await client.getJob(jobId, { refresh });
      emitOutput(
        {
          ok: true,
          job: res.job,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(res.job), stdout, stderr },
      );
      return 0;
    }

    if (action === "watch" || action === "poll") {
      const jobId = validateJobId(positionals[2]);
      const until = optionalStringFlag(flags, "until") || DEFAULT_WATCH_UNTIL_PHASES;
      const intervalSec = flags.interval !== undefined
        ? parseIntInRange(flags.interval, 5, "interval", { min: MIN_POLL_INTERVAL_SEC, max: MAX_POLL_INTERVAL_SEC })
        : null;
      const timeoutSec = parseIntInRange(flags.timeout, DEFAULT_WATCH_TIMEOUT_SEC, "timeout", { min: 1, max: MAX_WATCH_TIMEOUT_SEC });

      const watched = await client.watchJob(jobId, {
        untilPhases: until,
        intervalSec,
        timeoutSec,
        sleepImpl,
        onUpdate: json
          ? null
          : ({ job }) => {
              stdout.write(`[${job.publicPhase}] Phase ${job.phaseIndex || "?"}/4 · ${job.phaseLabel || job.publicPhase}\n`);
            },
      });
      return emitWatchResult({
        watched,
        json,
        stdout,
        stderr,
        hubUrl: connection.hubUrl,
      });
    }

    if (action === "select" || action === "select-pitch") {
      const jobId = validateJobId(positionals[2]);
      const pitchId = String(optionalStringFlag(flags, "pitch") || positionals[3] || "").trim();
      if (!pitchId || !SAFE_ENTITY_ID_REGEX.test(pitchId)) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: "A valid <pitch-id> is required (e.g. `hivra design select <job-id> pitch_1`).",
          nextStep: `Run \`hivra design status ${jobId}\` to view available concept pitch IDs.`,
        });
      }
      const scope = String(optionalStringFlag(flags, "scope") || "theme").trim().toLowerCase();
      if (!DESIGN_PITCH_SCOPES.includes(scope)) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: `Invalid --scope "${scope}". Allowed values: ${DESIGN_PITCH_SCOPES.join(", ")}.`,
          nextStep: "Retry with --scope theme, --scope section, or --scope feature.",
        });
      }

      const res = await client.selectPitch(jobId, { pitchId, scope }, { idempotencyKey });
      if (flagBool(flags.watch)) {
        if (!json) {
          stdout.write(`Selected concept ${pitchId}. Watching build progress...\n`);
        }
        const postSelectUntil = DEFAULT_WATCH_UNTIL_PHASES.filter((p) => p !== "concepts_ready");
        const until = optionalStringFlag(flags, "until") || postSelectUntil;
        const intervalSec = flags.interval !== undefined
          ? parseIntInRange(flags.interval, 5, "interval", { min: MIN_POLL_INTERVAL_SEC, max: MAX_POLL_INTERVAL_SEC })
          : null;
        const timeoutSec = parseIntInRange(flags.timeout, DEFAULT_WATCH_TIMEOUT_SEC, "timeout", { min: 1, max: MAX_WATCH_TIMEOUT_SEC });
        const watched = await client.watchJob(jobId, {
          untilPhases: until,
          intervalSec,
          timeoutSec,
          sleepImpl,
          onUpdate: json
            ? null
            : ({ job }) => {
                stdout.write(`  [${job.publicPhase}] ${job.phaseLabel || job.publicPhase}\n`);
              },
        });
        return emitWatchResult({
          watched,
          idempotencyReplayed: res.idempotencyReplayed,
          json,
          stdout,
          stderr,
          hubUrl: connection.hubUrl,
        });
      }

      emitOutput(
        {
          ok: true,
          job: res.job,
          idempotencyReplayed: res.idempotencyReplayed,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(res.job), stdout, stderr },
      );
      return 0;
    }

    if (action === "iterate" || action === "iterate-pitches") {
      const jobId = validateJobId(positionals[2]);
      const feedback = optionalStringFlag(flags, "feedback") ?? positionals.slice(3).join(" ").trim();
      const count = parseIntInRange(flags.count, 3, "count", { min: 1, max: 3 });
      const scope = String(optionalStringFlag(flags, "scope") || "theme").trim().toLowerCase();
      if (!DESIGN_PITCH_SCOPES.includes(scope)) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: `Invalid --scope "${scope}". Allowed values: ${DESIGN_PITCH_SCOPES.join(", ")}.`,
          nextStep: "Retry with --scope theme, --scope section, or --scope feature.",
        });
      }
      const target = optionalStringFlag(flags, "target");
      const parentId = optionalStringFlag(flags, "parent");
      if (parentId && !SAFE_ENTITY_ID_REGEX.test(parentId)) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: "Invalid --parent pitch ID format.",
          nextStep: `Run \`hivra design status ${jobId}\` to copy a valid pitch ID.`,
        });
      }

      const res = await client.iteratePitches(jobId, { feedback, count, scope, target, parentId }, { idempotencyKey });
      emitOutput(
        {
          ok: true,
          job: res.job,
          idempotencyReplayed: res.idempotencyReplayed,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(res.job), stdout, stderr },
      );
      return 0;
    }

    if (action === "steer") {
      const jobId = validateJobId(positionals[2]);
      const instruction = optionalStringFlag(flags, "instruction") || positionals.slice(3).join(" ").trim();
      if (!instruction) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: "A revision instruction is required for `hivra design steer`.",
          nextStep: `Run \`hivra design steer ${jobId} "Make the hero headline tighter and warmer"\`.`,
        });
      }
      const res = await client.steerJob(jobId, { instruction }, { idempotencyKey });
      emitOutput(
        {
          ok: true,
          job: res.job,
          idempotencyReplayed: res.idempotencyReplayed,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(res.job), stdout, stderr },
      );
      return 0;
    }

    if (action === "rollback") {
      const jobId = validateJobId(positionals[2]);
      const checkpointId = String(optionalStringFlag(flags, "checkpoint-id") || positionals[3] || "").trim();
      if (!checkpointId || !CHECKPOINT_ID_REGEX.test(checkpointId)) {
        throw createDesignCliError({
          code: "validation_error",
          status: 400,
          message: "A valid checkpoint ID (e.g. `cp_...`) is required for `hivra design rollback`.",
          nextStep: `Run \`hivra design status ${jobId}\` to list available immutable checkpoints.`,
        });
      }
      const res = await client.steerJob(jobId, { checkpointId }, { idempotencyKey });
      emitOutput(
        {
          ok: true,
          job: res.job,
          idempotencyReplayed: res.idempotencyReplayed,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(res.job), stdout, stderr },
      );
      return 0;
    }

    if (action === "resume") {
      const jobId = validateJobId(positionals[2]);
      const res = await client.resumeJob(jobId, { idempotencyKey });
      emitOutput(
        {
          ok: true,
          job: res.job,
          idempotencyReplayed: res.idempotencyReplayed,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(res.job), stdout, stderr },
      );
      return 0;
    }

    if (action === "export" || action === "download") {
      const jobId = validateJobId(positionals[2]);
      const refresh = flagBool(flags.refresh);
      const outPath = optionalStringFlag(flags, "out");
      const res = await client.exportRelease(jobId, { refresh, idempotencyKey });
      let download = null;
      if (outPath) {
        if (!res.release?.downloadUrl) {
          throw createDesignCliError({
            code: "download_unavailable",
            status: 404,
            message: "This release manifest does not include a downloadable bundle URL yet.",
            nextStep: `Retry with \`hivra design export ${jobId} --refresh --out ${outPath}\` once the export finishes.`,
            retryable: true,
          });
        }
        download = await client.downloadRelease(res.release.downloadUrl, outPath, {
          expectedSha256: res.release.bundleSha256 || null,
          releaseSlug: res.release.releaseSlug || jobId,
        });
      }
      emitOutput(
        {
          ok: true,
          release: res.release,
          ...(download ? { download } : {}),
          idempotencyReplayed: res.idempotencyReplayed,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatReleaseLines(res.release, download), stdout, stderr },
      );
      return 0;
    }

    if (action === "cancel") {
      const jobId = validateJobId(positionals[2]);
      const res = await client.cancelJob(jobId, { idempotencyKey });
      emitOutput(
        {
          ok: true,
          job: res.job,
          idempotencyReplayed: res.idempotencyReplayed,
          ...(res.requestId ? { requestId: res.requestId } : {}),
        },
        { json, lines: formatJobSummaryLines(res.job), stdout, stderr },
      );
      return 0;
    }

    throw createDesignCliError({
      code: "unknown_subcommand",
      status: 400,
      message: `Unknown \`hivra design\` subcommand: "${sanitizeUserMessage(action)}".`,
      nextStep: "Run `hivra design help` to see available commands (create, list, status, watch, select, iterate, steer, rollback, resume, export, cancel).",
    });
  } catch (err) {
    const normalized = normalizeDesignError(err, { hubUrl: connection.hubUrl });
    emitOutput({ ok: false, error: normalized }, { json, lines: formatDesignErrorLines(normalized), stdout, stderr, isError: true });
    return 1;
  }
}
