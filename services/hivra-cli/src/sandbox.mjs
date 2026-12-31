import { loadCliConfig, stripTrailingSlashes } from "./config.mjs";
import { tryOpenBrowserUrl } from "./hub-client.mjs";

export const DEFAULT_SANDBOX_HUB_URL = "https://hivra.cloud";
export const DEFAULT_SANDBOX_TIMEOUT_MS = 60_000;
export const DEFAULT_SANDBOX_EXEC_TIMEOUT_MS = 90_000;
export const MAX_EXEC_TIMEOUT_SECONDS = 60;
export const MAX_IDLE_TIMEOUT_SECONDS = 43_200;

export const SANDBOX_PRESETS = Object.freeze([
  "claude-code",
  "codex",
  "hermes",
  "ubuntu-dev",
  "python-3.13",
]);

export const SANDBOX_SIZES = Object.freeze(["micro", "small", "medium", "large"]);

export const SANDBOX_LISTABLE_STATUSES = Object.freeze([
  "creating",
  "starting",
  "running",
  "stopping",
  "stopped",
  "error",
]);

export const SANDBOX_STATUSES = Object.freeze([
  ...SANDBOX_LISTABLE_STATUSES,
  "deleted",
]);

export const SANDBOX_ALLOWED_EXPOSE_PORTS = Object.freeze([
  3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888,
]);

const ALLOWED_EXPOSE_PORT_SET = new Set(SANDBOX_ALLOWED_EXPOSE_PORTS);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PREFIX_REGEX = /^[0-9a-f-]{8,}$/i;
const GITHUB_SHORTHAND_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const PUBLIC_GIT_HOSTNAME_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const BLOCKED_GIT_HOST_SUFFIXES = Object.freeze([
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".arpa",
  ".corp",
  ".localhost",
  ".localdomain",
  ".home.arpa",
]);
const GIT_REF_REGEX = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export const SANDBOX_HELP_TEXT = [
  "hivra sandbox — Launch, inspect, exec, attach, and manage isolated cloud sandboxes",
  "                (alias: hivra sandboxes)",
  "",
  "Usage:",
  "  hivra sandbox new [--claude | --codex | --preset <preset>]",
  "                    [--repo <owner/repo|https://...>] [--ref <branch|tag|sha>] [--no-shallow]",
  "                    [--size micro|small|medium|large] [--name <name>]",
  "                    [--expose <port> | --ports <p1,p2>] [--target <uuid>]",
  "                    [--idle-timeout <sec>] [--idempotency-key <key>] [--attach]",
  "                    [--url <hub-url>] [--json]",
  "  hivra sandbox ls [--status <s1,s2>] [--limit <1-100>] [--cursor <token>] [--url <hub-url>] [--json]",
  "  hivra sandbox inspect <sandbox-id-or-name> [--no-refresh] [--url <hub-url>] [--json]",
  "  hivra sandbox attach <sandbox-id-or-name> [--no-browser] [--url <hub-url>] [--json]",
  "  hivra sandbox exec <sandbox-id-or-name> [--cwd <path>] [--timeout <1-60>] [--stdin <text>]",
  "                     [--env <KEY=VALUE>]... [--command <shell-cmd>] [--url <hub-url>] [--json] [--] <cmd...>",
  "  hivra sandbox ports <sandbox-id-or-name> [--url <hub-url>] [--json]",
  "  hivra sandbox start <sandbox-id-or-name> [--url <hub-url>] [--json]",
  "  hivra sandbox stop <sandbox-id-or-name> [--url <hub-url>] [--json]",
  "  hivra sandbox rm <sandbox-id-or-name> [--dry-run] [--yes] [--url <hub-url>] [--json]",
  "",
  "Aliases:",
  "  hivra sandboxes <verb>   Fully compatible alias (create -> new, list -> ls, delete -> rm)",
  "",
  "Presets:",
  `  ${SANDBOX_PRESETS.join(" | ")}`,
  "  --claude is shorthand for --preset claude-code; --codex is shorthand for --preset codex.",
  "",
  "Preview ports (--expose / --ports):",
  `  Allowlisted ports: ${SANDBOX_ALLOWED_EXPOSE_PORTS.join(", ")} (up to 8 per sandbox).`,
  "",
  "Auth:",
  "  - Authenticate via `hivra login` or set `HIVRA_API_KEY` (hvk_live_... with sandboxes:read / sandboxes:write / sandboxes:exec).",
  "  - Override hub URL with `--url <https://...>` or `HIVRA_HUB_URL`.",
  "",
  "Examples:",
  "  hivra sandbox new --preset ubuntu-dev --name dev-sandbox --size small",
  "  hivra sandbox new --claude --repo owner/repo --expose 3000 --attach",
  "  hivra sandbox ls --status running --json",
  "  hivra sandbox exec dev-sandbox --cwd /workspace -- python3 --version",
  "  hivra sandbox ports dev-sandbox --json",
  "  hivra sandbox stop dev-sandbox && hivra sandbox rm dev-sandbox",
].join("\n");

function sanitizeSandboxMessage(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/\r\n/g, "\n");
  text = text.replace(/\n\s+at\s+[^\n]+/g, "");
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
  text = text.replace(/\bhvk_(?:live|test)_[A-Za-z0-9_-]{4,}\b/g, "hvk_[redacted]");
  text = text.replace(/\bhvu_[A-Za-z0-9_-]{4,}\b/g, "hvu_[redacted]");
  text = text.replace(
    /(^|[\s"'([:=])(?:\/(?:Users|home|opt|var|tmp|private|etc|srv|root)\/[^\s"'`),;:]+)/g,
    "$1[local-path]",
  );
  text = text.replace(/\b[A-Za-z]:\\[^\s"'`),;:]+/g, "[local-path]");
  return text.replace(/\s+/g, " ").trim();
}

function isLoopbackHost(hostname) {
  const normalized = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function createSandboxCliError({
  code = "sandbox_error",
  status = 400,
  message,
  retryable = false,
  requestId = null,
  retryAfterSeconds = null,
  details = null,
  supportedPresets = null,
  nextStep = null,
}) {
  const err = new Error(sanitizeSandboxMessage(message) || "Sandbox request failed.");
  err.isSandboxCliError = true;
  err.code = code;
  err.status = status;
  err.retryable = Boolean(retryable);
  err.requestId = requestId;
  err.retryAfterSeconds = retryAfterSeconds;
  err.details = details;
  if (Array.isArray(supportedPresets) && supportedPresets.length > 0) {
    err.supportedPresets = supportedPresets;
  }
  err.nextStep = nextStep ? sanitizeSandboxMessage(nextStep) : null;
  return err;
}

function optionalStringFlag(flags, key) {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (value === true) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `--${key} requires a value.`,
      nextStep: `Pass a value after --${key} or run \`hivra sandbox help\` for usage.`,
    });
  }
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      if (typeof value[i] === "string" && value[i].trim()) return value[i].trim();
    }
    return undefined;
  }
  return typeof value === "string" ? value.trim() : undefined;
}

function optionalRawStringFlag(flags, key) {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (value === true) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `--${key} requires a value.`,
      nextStep: `Pass a value after --${key} or run \`hivra sandbox help\` for usage.`,
    });
  }
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      if (typeof value[i] === "string") return value[i];
    }
    return undefined;
  }
  return typeof value === "string" ? value : undefined;
}

function resolveSafeAttachWebUrl(rawUrl, hubUrl, sandboxId) {
  const fallback =
    hubUrl && sandboxId
      ? `${hubUrl}/dashboard/sandboxes/${encodeURIComponent(String(sandboxId))}`
      : null;
  if (!rawUrl || typeof rawUrl !== "string") return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return fallback;
    if (parsed.username || parsed.password) return fallback;
    if (hubUrl) {
      const hubOrigin = new URL(hubUrl).origin;
      if (parsed.origin !== hubOrigin) return fallback;
    }
    return parsed.toString();
  } catch {
    return fallback;
  }
}

function safeOpenBrowser(openBrowserImpl, webUrl, hubUrl) {
  if (typeof openBrowserImpl !== "function" || !webUrl) return false;
  try {
    const parsed = new URL(webUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (hubUrl && parsed.origin !== new URL(hubUrl).origin) return false;
    return Boolean(openBrowserImpl(parsed.toString()));
  } catch {
    return false;
  }
}

function flagBool(value, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (s === "false" || s === "0" || s === "no" || s === "off" || s === "") return false;
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
  return Boolean(value);
}

function parseIntInRange(raw, label, { min, max }) {
  if (raw === undefined) return undefined;
  if (raw === true || typeof raw === "boolean") {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `--${label} requires an integer between ${min} and ${max}.`,
    });
  }
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `Invalid --${label}: expected an integer between ${min} and ${max}.`,
    });
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `Invalid --${label}: must be between ${min} and ${max}.`,
    });
  }
  return n;
}

function parseRetryAfterHeader(rawHeader) {
  if (typeof rawHeader !== "string" || !rawHeader.trim()) return null;
  const trimmed = rawHeader.trim();
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) return Math.max(1, Math.ceil((ts - Date.now()) / 1000));
  return null;
}

function validateHubUrl(rawUrl) {
  const cleaned = stripTrailingSlashes(rawUrl || "");
  if (!cleaned) return "";
  if (/[\0\r\n\t\s]/.test(cleaned)) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "Hub URL must not contain whitespace or control characters.",
    });
  }
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `Invalid hub URL "${cleaned}". Expected https://...`,
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `Hub URL must use https:// or http:// (got ${parsed.protocol}).`,
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "Hub URL must not contain credentials, query parameters, or fragments.",
    });
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: `Refusing to send Hivra credentials over plaintext http:// to non-loopback host "${parsed.hostname}".`,
      nextStep: `Use https://${parsed.host} (plaintext http:// is only allowed for localhost, 127.0.0.1, or ::1).`,
    });
  }
  return stripTrailingSlashes(parsed.toString());
}

export function resolveSandboxHubConnection({ flags = {}, stateDir, env = process.env } = {}) {
  if (flags.token !== undefined || flags["api-key"] !== undefined) {
    throw createSandboxCliError({
      code: "unsafe_secret_flag",
      status: 400,
      message:
        "Passing API keys via CLI flags is disabled so credentials never leak into shell history or process lists.",
      nextStep: "Set the `HIVRA_API_KEY` environment variable or run `hivra login` instead.",
    });
  }

  const saved = loadCliConfig(stateDir);
  const explicitUrl = optionalStringFlag(flags, "url") || "";
  const envApiUrl =
    (typeof env?.HIVRA_API_URL === "string" && env.HIVRA_API_URL.trim()) || "";
  const envHubUrl =
    (typeof env?.HIVRA_HUB_URL === "string" && env.HIVRA_HUB_URL.trim()) ||
    (typeof env?.HIVRA_URL === "string" && env.HIVRA_URL.trim()) ||
    "";
  const savedUrl = typeof saved?.url === "string" ? saved.url.trim() : "";

  const envToken =
    (typeof env?.HIVRA_API_KEY === "string" && env.HIVRA_API_KEY.trim()) ||
    (typeof env?.HIVRA_TOKEN === "string" && env.HIVRA_TOKEN.trim()) ||
    "";
  const savedToken = typeof saved?.token === "string" ? saved.token.trim() : "";

  const resolvedUrl = validateHubUrl(
    envToken
      ? explicitUrl || envApiUrl || envHubUrl || DEFAULT_SANDBOX_HUB_URL
      : explicitUrl || envApiUrl || envHubUrl || savedUrl || "",
  );

  let sameHubAsSaved = false;
  if (savedUrl && resolvedUrl) {
    try {
      const a = new URL(resolvedUrl).origin;
      const b = new URL(stripTrailingSlashes(savedUrl)).origin;
      sameHubAsSaved = a !== "null" && a === b;
    } catch {
      sameHubAsSaved = false;
    }
  }

  const token = envToken || (sameHubAsSaved ? savedToken : "");
  return { url: resolvedUrl, token };
}

export function normalizeSandboxRepoFlag(rawRepo, rawRef, { shallow = true } = {}) {
  if (!rawRepo) {
    if (rawRef) {
      throw createSandboxCliError({
        code: "validation_error",
        status: 400,
        message: "--ref requires --repo <owner/repo|https://...>.",
      });
    }
    return undefined;
  }

  const trimmed = String(rawRepo).trim();
  if (!trimmed || trimmed.length > 512) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must be a non-empty owner/repo or HTTPS Git URL up to 512 characters.",
    });
  }
  if (/[\0\r\n\t\s]/.test(trimmed)) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must not contain whitespace or control characters.",
    });
  }

  let candidateUrl = trimmed;
  if (!trimmed.includes("://") && GITHUB_SHORTHAND_REGEX.test(trimmed)) {
    candidateUrl = `https://github.com/${trimmed}`;
  }

  let parsed;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must be a valid owner/repo or public HTTPS Git URL.",
    });
  }
  if (parsed.protocol !== "https:") {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must use the https:// scheme (or owner/repo shorthand).",
    });
  }
  if (parsed.username || parsed.password) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must not embed credentials.",
    });
  }
  if (parsed.port && parsed.port !== "443") {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must use standard HTTPS port 443.",
    });
  }
  if (parsed.search || parsed.hash) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must not contain query parameters or fragments.",
    });
  }

  let host = parsed.hostname.toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (
    !PUBLIC_GIT_HOSTNAME_REGEX.test(host) ||
    BLOCKED_GIT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must target a public HTTPS Git hostname.",
    });
  }

  const pathname = parsed.pathname;
  if (
    pathname.length < 2 ||
    pathname.includes("..") ||
    pathname.includes("\\") ||
    pathname.includes("//") ||
    !/^\/[A-Za-z0-9._~/@+-]+$/.test(pathname)
  ) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must include a valid repository path.",
    });
  }
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "--repo must include an owner and repository path.",
    });
  }

  let cleanPath = pathname;
  while (cleanPath.length > 1 && cleanPath.endsWith("/")) {
    cleanPath = cleanPath.slice(0, -1);
  }

  const repo = {
    url: `https://${host}${cleanPath}`,
    shallow: Boolean(shallow),
  };

  if (rawRef) {
    const cleanRef = String(rawRef).trim();
    if (
      !GIT_REF_REGEX.test(cleanRef) ||
      cleanRef.includes("..") ||
      cleanRef.includes("//") ||
      cleanRef.includes("@{") ||
      cleanRef.includes("\\") ||
      cleanRef.endsWith("/") ||
      cleanRef.endsWith(".") ||
      cleanRef.endsWith(".lock")
    ) {
      throw createSandboxCliError({
        code: "validation_error",
        status: 400,
        message: "--ref must be a valid Git branch, tag, or commit ref.",
      });
    }
    repo.ref = cleanRef;
  }

  return repo;
}

export function parseExposePortsFlags(flags) {
  const rawValues = [];
  for (const key of ["expose", "ports"]) {
    const val = flags[key];
    if (val === undefined) continue;
    if (val === true) {
      throw createSandboxCliError({
        code: "validation_error",
        status: 400,
        message: `--${key} requires one or more preview port numbers (${SANDBOX_ALLOWED_EXPOSE_PORTS.join(", ")}).`,
      });
    }
    if (Array.isArray(val)) {
      for (const item of val) rawValues.push(String(item));
    } else {
      rawValues.push(String(val));
    }
  }
  if (rawValues.length === 0) return undefined;

  const ports = [];
  const seen = new Set();
  for (const entry of rawValues) {
    const parts = entry
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      throw createSandboxCliError({
        code: "validation_error",
        status: 400,
        message: `Preview ports must be integers from: ${SANDBOX_ALLOWED_EXPOSE_PORTS.join(", ")}.`,
      });
    }
    for (const part of parts) {
      if (!/^\d+$/.test(part)) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: `Invalid preview port "${part}". Allowed ports: ${SANDBOX_ALLOWED_EXPOSE_PORTS.join(", ")}.`,
        });
      }
      const port = Number.parseInt(part, 10);
      if (!ALLOWED_EXPOSE_PORT_SET.has(port)) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: `Port ${port} is not an allowlisted preview port. Allowed ports: ${SANDBOX_ALLOWED_EXPOSE_PORTS.join(", ")}.`,
        });
      }
      if (!seen.has(port)) {
        seen.add(port);
        ports.push(port);
      }
    }
  }

  if (ports.length > 8) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "At most 8 preview ports can be exposed per sandbox.",
    });
  }

  ports.sort((a, b) => a - b);
  return ports;
}

export function resolveCreatePreset(flags) {
  const wantsClaude = flagBool(flags.claude, false);
  const wantsCodex = flagBool(flags.codex, false);
  const explicitPreset = optionalStringFlag(flags, "preset");

  if (wantsClaude && wantsCodex) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "Pass either --claude or --codex, not both.",
    });
  }

  let shorthandPreset = null;
  if (wantsClaude) shorthandPreset = "claude-code";
  if (wantsCodex) shorthandPreset = "codex";

  if (explicitPreset) {
    const normalized = explicitPreset.toLowerCase();
    if (!SANDBOX_PRESETS.includes(normalized)) {
      throw createSandboxCliError({
        code: "validation_error",
        status: 400,
        message: `Unknown --preset "${explicitPreset}". Expected one of: ${SANDBOX_PRESETS.join(", ")}.`,
      });
    }
    if (shorthandPreset && shorthandPreset !== normalized) {
      throw createSandboxCliError({
        code: "validation_error",
        status: 400,
        message: `Conflicting preset flags: --${wantsClaude ? "claude" : "codex"} conflicts with --preset ${normalized}.`,
      });
    }
    return normalized;
  }

  return shorthandPreset || undefined;
}

function buildErrorGuidance(status, code, details, hubUrl) {
  if (status === 409 && code === "capability_unsupported") {
    const supported = Array.isArray(details?.supportedPresets)
      ? details.supportedPresets.filter((item) => typeof item === "string" && item.trim())
      : [];
    if (supported.length > 0) {
      const preferred = supported.includes("ubuntu-dev")
        ? "ubuntu-dev"
        : supported[0];
      return {
        supportedPresets: supported,
        nextStep: `Supported presets on this target: ${supported.join(", ")}. Try: hivra sandbox new --preset ${preferred}`,
      };
    }
    return {
      supportedPresets: null,
      nextStep: "Try a supported preset such as `hivra sandbox new --preset ubuntu-dev` or `hivra sandbox new --preset python-3.13`.",
    };
  }
  if (status === 401) {
    const apiKeysUrl = typeof details?.apiKeysUrl === "string" ? details.apiKeysUrl : `${hubUrl}/dashboard/settings/api-keys`;
    return {
      supportedPresets: null,
      nextStep: `Run \`hivra login --url ${hubUrl}\` or set HIVRA_API_KEY (create a key at ${apiKeysUrl}).`,
    };
  }
  if (status === 402) {
    const upgradeUrl = typeof details?.upgradeUrl === "string" ? details.upgradeUrl : `${hubUrl}/dashboard/billing`;
    return {
      supportedPresets: null,
      nextStep: `Upgrade your plan or add compute balance at ${upgradeUrl}.`,
    };
  }
  if (status === 403) {
    const scope = typeof details?.requiredScope === "string" ? details.requiredScope : null;
    return {
      supportedPresets: null,
      nextStep: scope
        ? `Use an API key with the \`${scope}\` scope.`
        : "Check that your API key has the required `sandboxes:*` scope.",
    };
  }
  if (status === 429) {
    return {
      supportedPresets: null,
      nextStep: "Rate limited. Retry after the backoff window.",
    };
  }
  return { supportedPresets: null, nextStep: null };
}

async function sandboxApiRequest({
  hubUrl,
  token,
  pathname,
  method = "GET",
  body,
  headers: extraHeaders = {},
  timeoutMs = DEFAULT_SANDBOX_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
}) {
  if (!hubUrl) {
    throw createSandboxCliError({
      code: "not_configured",
      status: 401,
      message: "No Hivra hub configured.",
      nextStep: "Run `hivra login` or set `HIVRA_API_KEY` (and optional `HIVRA_HUB_URL`).",
    });
  }
  if (!token) {
    throw createSandboxCliError({
      code: "unauthorized",
      status: 401,
      message: `No credentials found for ${hubUrl}.`,
      nextStep: `Run \`hivra login --url ${hubUrl}\` or set \`HIVRA_API_KEY\`.`,
    });
  }

  const headers = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
    ...extraHeaders,
  };

  let response;
  try {
    response = await fetchImpl(`${hubUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw createSandboxCliError({
      code: isTimeout ? "request_timeout" : "network_error",
      status: isTimeout ? 504 : 503,
      message: isTimeout
        ? `Request ${method} ${pathname} timed out after ${Math.round(timeoutMs / 1000)}s.`
        : `Could not reach ${hubUrl}${pathname}: ${err instanceof Error ? err.message : String(err)}`,
      retryable: true,
    });
  }

  const parsed = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
    const message =
      (typeof errObj?.message === "string" && errObj.message.trim()) ||
      (typeof parsed?.error === "string" && parsed.error.trim()) ||
      (typeof parsed?.message === "string" && parsed.message.trim()) ||
      `Sandbox API ${method} ${pathname} failed (${response.status}).`;
    const code =
      (typeof errObj?.code === "string" && errObj.code.trim()) ||
      (typeof parsed?.code === "string" && parsed.code.trim()) ||
      "api_error";
    const requestId =
      (typeof errObj?.requestId === "string" && errObj.requestId) ||
      (typeof parsed?.requestId === "string" && parsed.requestId) ||
      response.headers?.get?.("x-request-id") ||
      null;
    const details =
      (errObj?.details && typeof errObj.details === "object" ? errObj.details : null) ||
      (parsed?.details && typeof parsed.details === "object" ? parsed.details : null) ||
      null;
    const retryAfterSeconds =
      (typeof errObj?.retryAfterSeconds === "number" ? errObj.retryAfterSeconds : null) ??
      (typeof details?.retryAfterSeconds === "number" ? details.retryAfterSeconds : null) ??
      parseRetryAfterHeader(response.headers?.get?.("retry-after"));
    const retryable = Boolean(errObj?.retryable ?? parsed?.retryable ?? (response.status >= 500 || response.status === 429));
    const { supportedPresets, nextStep } = buildErrorGuidance(response.status, code, details, hubUrl);

    throw createSandboxCliError({
      code,
      status: response.status,
      message,
      retryable,
      requestId,
      retryAfterSeconds,
      details,
      supportedPresets,
      nextStep,
    });
  }

  return {
    status: response.status,
    data: parsed,
    requestId: response.headers?.get?.("x-request-id") || null,
    idempotencyReplayed: response.headers?.get?.("idempotency-replayed") === "true",
  };
}

async function resolveSandboxIdOrThrow({ hubUrl, token, idOrName, fetchImpl }) {
  const needle = String(idOrName || "").trim();
  if (!needle) {
    throw createSandboxCliError({
      code: "validation_error",
      status: 400,
      message: "Sandbox ID or name is required.",
    });
  }
  if (UUID_REGEX.test(needle)) {
    return needle;
  }

  const lower = needle.toLowerCase();
  const allowUuidPrefix = UUID_PREFIX_REGEX.test(lower);
  const exactNameMatches = [];
  const uuidPrefixMatches = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const qs = new URLSearchParams({ limit: "100" });
    if (cursor) qs.set("cursor", cursor);
    const res = await sandboxApiRequest({
      hubUrl,
      token,
      pathname: `/api/v1/sandboxes?${qs.toString()}`,
      fetchImpl,
    });
    const list = Array.isArray(res.data?.data) ? res.data.data : [];
    for (const item of list) {
      if (!item || typeof item.id !== "string") continue;
      if (typeof item.name === "string" && item.name.toLowerCase() === lower) {
        exactNameMatches.push(item);
      } else if (allowUuidPrefix && item.id.toLowerCase().startsWith(lower)) {
        uuidPrefixMatches.push(item);
      }
    }
    if (!res.data?.hasMore || !res.data?.nextCursor) break;
    cursor = String(res.data.nextCursor);
  }

  const matches = exactNameMatches.length > 0 ? exactNameMatches : uuidPrefixMatches;

  if (matches.length === 0) {
    throw createSandboxCliError({
      code: "not_found",
      status: 404,
      message: `No sandbox matched "${needle}".`,
      nextStep: "Run `hivra sandbox ls` to view your sandboxes.",
    });
  }
  if (matches.length > 1) {
    const ids = matches.slice(0, 5).map((m) => `${m.name} (${m.id})`).join(", ");
    throw createSandboxCliError({
      code: "ambiguous_sandbox",
      status: 409,
      message: `Multiple sandboxes matched "${needle}": ${ids}.`,
      nextStep: "Specify the full sandbox UUID.",
    });
  }
  return matches[0].id;
}

function formatSandboxSummaryLines(sandbox, { heading = null } = {}) {
  const lines = [];
  if (heading) lines.push(heading);
  const res = sandbox?.resources
    ? `${sandbox.resources.cpu} vCPU / ${sandbox.resources.ramGb} GB`
    : sandbox?.size || "unknown";
  const boot =
    typeof sandbox?.bootMs === "number"
      ? `${sandbox.bootMs}ms${sandbox.warmPoolHit ? " (warm pool)" : ""}`
      : null;
  lines.push(`  ID        : ${sandbox.id}`);
  lines.push(`  Name      : ${sandbox.name}`);
  lines.push(`  Status    : ${sandbox.status}`);
  lines.push(`  Preset    : ${sandbox.preset || sandbox.image || "python-3.13"}`);
  lines.push(`  Size      : ${sandbox.size || "small"} (${res})`);
  if (boot) lines.push(`  Boot      : ${boot}`);
  if (Array.isArray(sandbox.exposedPorts) && sandbox.exposedPorts.length > 0) {
    lines.push(`  Ports     : ${sandbox.exposedPorts.join(", ")}`);
  }
  const webUrl = sandbox?.attach?.webUrl || sandbox?.dashboardUrl;
  if (webUrl) lines.push(`  Web URL   : ${webUrl}`);
  lines.push(`  Exec      : hivra sandbox exec ${sandbox.id} -- <command>`);
  return lines;
}

function formatSandboxError(err, { json, stdout, stderr }) {
  const cleanMessage = sanitizeSandboxMessage(err?.message || String(err)) || "Sandbox request failed.";
  const cleanNextStep = err?.nextStep ? sanitizeSandboxMessage(err.nextStep) : null;
  const payload = {
    ok: false,
    error: {
      status: err.status ?? 1,
      code: err.code || "sandbox_error",
      message: cleanMessage,
      retryable: Boolean(err.retryable),
      ...(err.requestId ? { requestId: err.requestId } : {}),
      ...(err.retryAfterSeconds != null ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      ...(err.supportedPresets ? { supportedPresets: err.supportedPresets } : {}),
      ...(err.details ? { details: err.details } : {}),
      ...(cleanNextStep ? { nextStep: cleanNextStep } : {}),
    },
  };
  if (json) {
    stdout.write(`${JSON.stringify(payload)}\n`);
    return 1;
  }
  stderr.write(`Error (${payload.error.code}): ${payload.error.message}\n`);
  if (Array.isArray(err.supportedPresets) && err.supportedPresets.length > 0) {
    stderr.write(`Supported presets: ${err.supportedPresets.join(", ")}\n`);
  }
  if (cleanNextStep) {
    stderr.write(`Next step: ${cleanNextStep}\n`);
  }
  if (err.requestId) {
    stderr.write(`Request ID: ${err.requestId}\n`);
  }
  return 1;
}

function writeOut(payload, { json, lines, stdout }) {
  if (json) {
    stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  for (const line of lines) {
    stdout.write(`${line}\n`);
  }
}

export async function runSandboxCommand({
  positionals = [],
  flags = {},
  json = false,
  stateDir,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = globalThis.fetch,
  env = process.env,
  openBrowserImpl = tryOpenBrowserUrl,
} = {}) {
  const rawAction = String(positionals[1] || "help").trim().toLowerCase();
  const actionMap = {
    create: "new",
    list: "ls",
    delete: "rm",
    status: "inspect",
    get: "inspect",
  };
  const action = actionMap[rawAction] || rawAction;

  if (action === "help" || flags.help || !positionals[1]) {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: true, help: SANDBOX_HELP_TEXT })}\n`);
    } else {
      stdout.write(`${SANDBOX_HELP_TEXT}\n`);
    }
    return 0;
  }

  try {
    const { url: hubUrl, token } = resolveSandboxHubConnection({ flags, stateDir, env });

    if (action === "new") {
      const preset = resolveCreatePreset(flags);
      const name = optionalStringFlag(flags, "name");
      if (name !== undefined && (name.length === 0 || name.length > 60 || name.includes("\0"))) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: "--name must be 1–60 characters without NUL bytes.",
        });
      }

      const size = optionalStringFlag(flags, "size")?.toLowerCase();
      if (size !== undefined && !SANDBOX_SIZES.includes(size)) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: `Invalid --size "${size}". Expected one of: ${SANDBOX_SIZES.join(", ")}.`,
        });
      }

      const rawRepo = optionalStringFlag(flags, "repo");
      const rawRef = optionalStringFlag(flags, "ref");
      const shallow = !flagBool(flags["no-shallow"], false);
      const repo = normalizeSandboxRepoFlag(rawRepo, rawRef, { shallow });

      const exposePorts = parseExposePortsFlags(flags);

      const targetId = optionalStringFlag(flags, "target") || optionalStringFlag(flags, "target-id");
      if (targetId !== undefined && !UUID_REGEX.test(targetId)) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: "--target must be a valid UUID.",
        });
      }

      const idleTimeoutSeconds = parseIntInRange(
        flags["idle-timeout"],
        "idle-timeout",
        { min: 60, max: MAX_IDLE_TIMEOUT_SECONDS },
      );

      const idempotencyKey = optionalRawStringFlag(flags, "idempotency-key");
      if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message:
            "--idempotency-key must be 1–128 safe ASCII characters (letters, digits, '.', '_', ':', '-').",
        });
      }
      const wantsAttach = flagBool(flags.attach, false);

      const body = {
        ...(name ? { name } : {}),
        ...(preset ? { preset } : {}),
        ...(repo ? { repo } : {}),
        ...(exposePorts ? { exposePorts } : {}),
        ...(size ? { size } : {}),
        ...(targetId ? { targetId } : {}),
        ...(idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds } : {}),
      };

      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: "/api/v1/sandboxes",
        method: "POST",
        body,
        headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
        fetchImpl,
      });

      const sandbox = res.data?.sandbox ?? res.data;
      const webUrl = resolveSafeAttachWebUrl(
        sandbox?.attach?.webUrl || sandbox?.dashboardUrl,
        hubUrl,
        sandbox?.id,
      );
      let browserOpened = false;
      if (wantsAttach && !json && webUrl && !flagBool(flags["no-browser"], false)) {
        browserOpened = safeOpenBrowser(openBrowserImpl, webUrl, hubUrl);
      }

      const payload = {
        ok: true,
        sandbox,
        ...(res.idempotencyReplayed ? { idempotencyReplayed: true } : {}),
        ...(wantsAttach
          ? {
              attach: {
                cliCommand: sandbox?.attach?.cliCommand || `hivra sandbox attach ${sandbox?.id}`,
                webUrl,
                mcpTool: sandbox?.attach?.mcpTool || "hivra_sandbox_exec",
                browserOpened,
              },
            }
          : {}),
      };

      const lines = formatSandboxSummaryLines(sandbox, {
        heading: res.idempotencyReplayed ? "Sandbox ready (idempotent replay):" : "Sandbox created:",
      });
      if (wantsAttach) {
        if (browserOpened && webUrl) {
          lines.push(`  Attach    : Opened live workspace in browser (${webUrl})`);
        } else if (webUrl) {
          lines.push(`  Attach    : Open ${webUrl} or run \`hivra sandbox exec ${sandbox.id} -- <cmd>\``);
        }
      }
      writeOut(payload, { json, lines, stdout });
      return 0;
    }

    if (action === "ls") {
      const rawStatus = optionalStringFlag(flags, "status");
      let status;
      if (rawStatus !== undefined) {
        const tokens = rawStatus
          .split(",")
          .map((part) => part.trim().toLowerCase())
          .filter(Boolean);
        if (tokens.length === 0) {
          throw createSandboxCliError({
            code: "validation_error",
            status: 400,
            message: `Invalid --status "${rawStatus}". Expected one or more of: ${SANDBOX_LISTABLE_STATUSES.join(", ")}.`,
          });
        }
        const unique = [];
        for (const tokenStatus of tokens) {
          if (!SANDBOX_LISTABLE_STATUSES.includes(tokenStatus)) {
            throw createSandboxCliError({
              code: "validation_error",
              status: 400,
              message: `Invalid --status "${tokenStatus}". Expected one or more of: ${SANDBOX_LISTABLE_STATUSES.join(", ")}.`,
            });
          }
          if (!unique.includes(tokenStatus)) unique.push(tokenStatus);
        }
        status = unique.join(",");
      }
      const limit = parseIntInRange(flags.limit, "limit", { min: 1, max: 100 });
      const cursor = optionalStringFlag(flags, "cursor");

      const qs = new URLSearchParams();
      if (status) qs.set("status", status);
      if (limit !== undefined) qs.set("limit", String(limit));
      if (cursor) qs.set("cursor", cursor);
      const querySuffix = qs.toString() ? `?${qs.toString()}` : "";

      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: `/api/v1/sandboxes${querySuffix}`,
        fetchImpl,
      });

      const sandboxes = Array.isArray(res.data?.data) ? res.data.data : [];
      const payload = {
        ok: true,
        sandboxes,
        count: sandboxes.length,
        hasMore: Boolean(res.data?.hasMore),
        nextCursor: res.data?.nextCursor ?? null,
      };
      const lines =
        sandboxes.length === 0
          ? ["No cloud sandboxes found. Launch one with `hivra sandbox new --preset ubuntu-dev`."]
          : [
              `Sandboxes (${sandboxes.length}):`,
              ...sandboxes.map((s) => {
                const preset = s.preset || s.image || "python-3.13";
                const size = s.size || "small";
                const ports =
                  Array.isArray(s.exposedPorts) && s.exposedPorts.length > 0
                    ? ` ports=[${s.exposedPorts.join(",")}]`
                    : "";
                return `  ${s.id}  ${String(s.status || "").padEnd(9)}  ${String(preset).padEnd(11)}  ${String(size).padEnd(6)}  ${s.name}${ports}`;
              }),
            ];
      writeOut(payload, { json, lines, stdout });
      return 0;
    }

    if (action === "inspect") {
      const id = await resolveSandboxIdOrThrow({
        hubUrl,
        token,
        idOrName: positionals[2],
        fetchImpl,
      });
      const refresh = !flagBool(flags["no-refresh"], false);
      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: `/api/v1/sandboxes/${encodeURIComponent(id)}?refresh=${refresh ? "true" : "false"}`,
        fetchImpl,
      });
      const sandbox = res.data?.sandbox ?? res.data;
      writeOut(
        { ok: true, sandbox },
        { json, lines: formatSandboxSummaryLines(sandbox, { heading: "Sandbox:" }), stdout },
      );
      return 0;
    }

    if (action === "attach") {
      const id = await resolveSandboxIdOrThrow({
        hubUrl,
        token,
        idOrName: positionals[2],
        fetchImpl,
      });
      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: `/api/v1/sandboxes/${encodeURIComponent(id)}?refresh=true`,
        fetchImpl,
      });
      const sandbox = res.data?.sandbox ?? res.data;
      if (sandbox?.status !== "running") {
        throw createSandboxCliError({
          code: "sandbox_not_running",
          status: 409,
          message: `Sandbox "${sandbox?.name || id}" is currently ${sandbox?.status || "not running"}.`,
          nextStep:
            sandbox?.status === "stopped"
              ? `Start it first: hivra sandbox start ${sandbox.id}`
              : `Inspect its state: hivra sandbox inspect ${sandbox?.id || id}`,
        });
      }

      const webUrl = resolveSafeAttachWebUrl(
        sandbox?.attach?.webUrl || sandbox?.dashboardUrl,
        hubUrl,
        sandbox?.id,
      );
      const cliCommand = sandbox?.attach?.cliCommand || `hivra sandbox attach ${sandbox.id}`;
      const mcpTool = sandbox?.attach?.mcpTool || "hivra_sandbox_exec";
      const execCommand = `hivra sandbox exec ${sandbox.id} -- <command>`;
      const browserOpened =
        !json && !flagBool(flags["no-browser"], false)
          ? safeOpenBrowser(openBrowserImpl, webUrl, hubUrl)
          : false;

      const payload = {
        ok: true,
        sandbox,
        attach: {
          cliCommand,
          webUrl,
          mcpTool,
          execCommand,
          canStream: Boolean(sandbox?.capabilities?.canStream),
          browserOpened,
        },
      };
      const lines = [
        ...formatSandboxSummaryLines(sandbox, { heading: `Attach to sandbox "${sandbox.name}":` }),
        `  MCP Tool  : ${mcpTool}`,
        browserOpened
          ? `  Browser   : Opened ${webUrl}`
          : `  Browser   : Open ${webUrl} for the live interactive terminal`,
      ];
      writeOut(payload, { json, lines, stdout });
      return 0;
    }

    if (action === "ports") {
      const id = await resolveSandboxIdOrThrow({
        hubUrl,
        token,
        idOrName: positionals[2],
        fetchImpl,
      });
      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: `/api/v1/sandboxes/${encodeURIComponent(id)}?refresh=true`,
        fetchImpl,
      });
      const sandbox = res.data?.sandbox ?? res.data;
      const exposedPorts = Array.isArray(sandbox?.exposedPorts) ? sandbox.exposedPorts : [];
      const payload = {
        ok: true,
        sandboxId: sandbox.id,
        name: sandbox.name,
        status: sandbox.status,
        exposedPorts,
        canExposePorts: Boolean(sandbox?.capabilities?.canExposePorts),
        allowedPorts: [...SANDBOX_ALLOWED_EXPOSE_PORTS],
        dashboardUrl: sandbox?.dashboardUrl || null,
      };
      const lines =
        exposedPorts.length === 0
          ? [
              `Sandbox ${sandbox.name} (${sandbox.id}) has no exposed preview ports.`,
              `Allowed preview ports: ${SANDBOX_ALLOWED_EXPOSE_PORTS.join(", ")}`,
              `Expose ports at launch with: hivra sandbox new --preset ${sandbox.preset || "ubuntu-dev"} --expose 3000`,
            ]
          : [
              `Exposed ports for ${sandbox.name} (${sandbox.id}):`,
              ...exposedPorts.map((p) => `  :${p}  (preview port)`),
              ...(sandbox.dashboardUrl ? [`  Dashboard : ${sandbox.dashboardUrl}`] : []),
            ];
      writeOut(payload, { json, lines, stdout });
      return 0;
    }

    if (action === "exec") {
      const id = await resolveSandboxIdOrThrow({
        hubUrl,
        token,
        idOrName: positionals[2],
        fetchImpl,
      });
      const explicitCommand = optionalStringFlag(flags, "command");
      const cmdTokens = positionals.slice(3);
      if (!explicitCommand && cmdTokens.length === 0) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: "Provide a command to execute (e.g. `hivra sandbox exec <id> -- ls -la`).",
        });
      }
      if (explicitCommand && cmdTokens.length > 0) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: "Provide either --command or positional command arguments, not both.",
        });
      }

      const cwd = optionalStringFlag(flags, "cwd");
      const timeoutSeconds = parseIntInRange(flags.timeout, "timeout", {
        min: 1,
        max: MAX_EXEC_TIMEOUT_SECONDS,
      });
      const stdin = optionalRawStringFlag(flags, "stdin");

      let envMap;
      if (flags.env !== undefined) {
        if (flags.env === true) {
          throw createSandboxCliError({
            code: "validation_error",
            status: 400,
            message: "--env requires a KEY=VALUE pair.",
          });
        }
        const rawEnvs = Array.isArray(flags.env) ? flags.env : [flags.env];
        envMap = {};
        for (const item of rawEnvs) {
          const str = String(item);
          const eqIdx = str.indexOf("=");
          if (eqIdx <= 0) {
            throw createSandboxCliError({
              code: "validation_error",
              status: 400,
              message: `Invalid --env "${str}". Expected KEY=VALUE.`,
            });
          }
          const k = str.slice(0, eqIdx);
          const v = str.slice(eqIdx + 1);
          if (!ENV_KEY_REGEX.test(k)) {
            throw createSandboxCliError({
              code: "validation_error",
              status: 400,
              message: `Invalid environment variable name "${k}".`,
            });
          }
          envMap[k] = v;
        }
      }

      let execTarget;
      if (explicitCommand) {
        execTarget = { command: explicitCommand };
      } else if (cmdTokens.length === 1 && /[\s|&;<>()$`"']/.test(cmdTokens[0])) {
        execTarget = { command: cmdTokens[0] };
      } else {
        execTarget = { argv: cmdTokens };
      }

      const body = {
        ...execTarget,
        ...(cwd ? { cwd } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        ...(stdin !== undefined ? { stdin } : {}),
        ...(envMap ? { env: envMap } : {}),
      };

      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: `/api/v1/sandboxes/${encodeURIComponent(id)}/exec`,
        method: "POST",
        body,
        timeoutMs: Math.max(DEFAULT_SANDBOX_EXEC_TIMEOUT_MS, ((timeoutSeconds ?? MAX_EXEC_TIMEOUT_SECONDS) + 15) * 1000),
        fetchImpl,
      });

      const result = res.data || {};
      const exitCode = typeof result.exitCode === "number" ? result.exitCode : 0;
      const timedOut = Boolean(result.timedOut);

      if (json) {
        stdout.write(`${JSON.stringify({ ...result, ok: exitCode === 0 && !timedOut, sandboxId: id })}\n`);
      } else {
        if (typeof result.stdout === "string" && result.stdout.length > 0) {
          stdout.write(result.stdout);
        }
        if (typeof result.stderr === "string" && result.stderr.length > 0) {
          stderr.write(result.stderr);
        }
        const truncStreams = [];
        if (result.truncated?.stdout) truncStreams.push("stdout");
        if (result.truncated?.stderr) truncStreams.push("stderr");
        if (truncStreams.length > 0) {
          stderr.write(`[hivra] Warning: command ${truncStreams.join(" and ")} output was truncated.\n`);
        }
        if (timedOut) {
          stderr.write(`Command timed out.\n`);
        }
      }
      if (timedOut && exitCode === 0) return 124;
      return exitCode;
    }

    if (action === "start" || action === "stop") {
      const id = await resolveSandboxIdOrThrow({
        hubUrl,
        token,
        idOrName: positionals[2],
        fetchImpl,
      });
      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: `/api/v1/sandboxes/${encodeURIComponent(id)}/${action}`,
        method: "POST",
        fetchImpl,
      });
      const sandbox = res.data?.sandbox ?? res.data;
      writeOut(
        { ok: true, sandbox },
        {
          json,
          lines: formatSandboxSummaryLines(sandbox, {
            heading: action === "start" ? "Sandbox started:" : "Sandbox stopped:",
          }),
          stdout,
        },
      );
      return 0;
    }

    if (action === "rm") {
      const targetRef = String(positionals[2] || "").trim();
      if (!targetRef) {
        throw createSandboxCliError({
          code: "validation_error",
          status: 400,
          message: "Sandbox ID or name is required.",
          nextStep: "Run `hivra sandbox rm <sandbox-id-or-name> --dry-run` to preview or `--yes` to confirm deletion.",
        });
      }
      const dryRun = flagBool(flags["dry-run"], false);
      const confirmed = flagBool(flags.yes, false) || flagBool(flags.force, false);
      if (dryRun) {
        let resolvedId = UUID_REGEX.test(targetRef) ? targetRef : null;
        if (!resolvedId && hubUrl && token) {
          resolvedId = await resolveSandboxIdOrThrow({
            hubUrl,
            token,
            idOrName: targetRef,
            fetchImpl,
          });
        }
        const dryPayload = {
          ok: true,
          dryRun: true,
          deleted: false,
          action: "rm",
          target: targetRef,
          ...(resolvedId ? { id: resolvedId } : {}),
        };
        writeOut(dryPayload, {
          json,
          lines: [`DRY RUN  Would delete sandbox: ${resolvedId || targetRef}`],
          stdout,
        });
        return 0;
      }
      const id = await resolveSandboxIdOrThrow({
        hubUrl,
        token,
        idOrName: targetRef,
        fetchImpl,
      });
      const res = await sandboxApiRequest({
        hubUrl,
        token,
        pathname: `/api/v1/sandboxes/${encodeURIComponent(id)}`,
        method: "DELETE",
        fetchImpl,
      });
      const result = res.data || { id, deleted: true, status: "deleted" };
      writeOut(
        { ok: true, ...(confirmed ? { confirmed: true } : {}), ...result },
        { json, lines: [`Sandbox deleted: ${result.id || id}`], stdout },
      );
      return 0;
    }

    throw createSandboxCliError({
      code: "unknown_subcommand",
      status: 400,
      message: `Unknown sandbox subcommand "${rawAction}".`,
      nextStep: "Run `hivra sandbox help` for valid subcommands (new, ls, inspect, attach, exec, ports, start, stop, rm).",
    });
  } catch (err) {
    return formatSandboxError(err, { json, stdout, stderr });
  }
}
