/**
 * BYOK (Bring Your Own Key) inference, encryption-at-rest, and SSRF protection
 * for `services/lite-agent-worker`.
 *
 * Supports two native wire protocols:
 * - `"openai"`    — OpenAI Chat Completions (`POST ${baseUrl}/chat/completions`, Bearer auth)
 * - `"anthropic"` — Anthropic Messages API (`POST ${baseUrl}/messages`, x-api-key + anthropic-version)
 */

export type ByokWire = "openai" | "anthropic";

export type ByokProviderId =
  | "anthropic"
  | "openai"
  | "openrouter"
  | "gemini"
  | "venice"
  | "deepseek"
  | "xai"
  | "groq"
  | "custom";

export interface OwnKey {
  providerId: ByokProviderId;
  wire: ByokWire;
  baseUrl: string;
  model: string;
  apiKey: string;
  keyPreview: string;
  vaultKeyId?: string | null;
  allowManagedSearch?: boolean;
}

export interface OwnKeyModelPatch {
  modelOnly: true;
  model?: string;
  allowManagedSearch?: boolean;
}

export interface ByokProviderSpec {
  id: ByokProviderId;
  wire: ByokWire;
  baseUrl: string;
}

export const BYOK_PROVIDER_SPECS: Record<Exclude<ByokProviderId, "custom">, ByokProviderSpec> = {
  anthropic: { id: "anthropic", wire: "anthropic", baseUrl: "https://api.anthropic.com/v1" },
  openai: { id: "openai", wire: "openai", baseUrl: "https://api.openai.com/v1" },
  openrouter: { id: "openrouter", wire: "openai", baseUrl: "https://openrouter.ai/api/v1" },
  gemini: { id: "gemini", wire: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  venice: { id: "venice", wire: "openai", baseUrl: "https://api.venice.ai/api/v1" },
  deepseek: { id: "deepseek", wire: "openai", baseUrl: "https://api.deepseek.com/v1" },
  xai: { id: "xai", wire: "openai", baseUrl: "https://api.x.ai/v1" },
  groq: { id: "groq", wire: "openai", baseUrl: "https://api.groq.com/openai/v1" },
};

const VALID_PROVIDER_IDS = new Set<string>([...Object.keys(BYOK_PROVIDER_SPECS), "custom"]);
const MODEL_ONLY_ALLOWED_KEYS = new Set<string>(["model", "allowManagedSearch"]);
const ANTHROPIC_API_VERSION = "2023-06-01";
const ENC_PREFIX = "enc:v1:";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INLINE_IMAGE_DATA_URL_CAPTURE = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const HEADER_UNSAFE_CHARS = /[\r\n\u0000]/;
const UNSAFE_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".arpa",
  ".lan",
  ".home",
  ".corp",
  ".intranet",
  ".private",
  ".svc",
  ".cluster.local",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".localtest.me",
  ".lvh.me",
  ".vcap.me",
  ".traefik.me",
] as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type ByokUserContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type AnthropicEffort = "low" | "medium" | "high" | "max";

export type AnthropicThinkingBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

export interface AnthropicModelCapabilities {
  supportsTemperature: boolean;
  alwaysOnThinking: boolean;
  supportsEffort: boolean;
  minThinkingMaxTokens: number;
}

export interface OpenAiWireCapabilities {
  useMaxCompletionTokens: boolean;
  supportsTemperature: boolean;
  supportsReasoningEffort: boolean;
  minReasoningMaxTokens: number;
  preserveToolExtraContent: boolean;
  preserveAssistantReasoningContent: boolean;
}

export interface ByokToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  extra_content?: Record<string, unknown>;
}

export type ByokChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ByokUserContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ByokToolCall[];
      anthropic_thinking?: AnthropicThinkingBlock[];
      reasoning_content?: string;
      extra_content?: Record<string, unknown>;
    }
  | { role: "tool"; content: string; tool_call_id: string };

export interface ByokCompletionResult {
  content: string | null;
  toolCalls: ByokToolCall[];
  thinkingBlocks?: AnthropicThinkingBlock[];
  stopReason?: string | null;
  returnedModel?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  cacheReadInputTokens?: number | null;
}

export type ByokUpstreamErrorCode =
  | "own_key_auth_failed"
  | "own_key_quota_exceeded"
  | "own_key_model_not_found"
  | "own_key_bad_request"
  | "own_key_failed";

export class ByokUpstreamError extends Error {
  readonly status: number;
  readonly code: ByokUpstreamErrorCode;
  readonly upstreamStatus: number;
  readonly providerMessage?: string;

  constructor(
    status: number,
    code: ByokUpstreamErrorCode,
    upstreamStatus: number,
    message: string,
    providerMessage?: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.upstreamStatus = upstreamStatus;
    this.providerMessage = providerMessage;
  }
}

export function trimSlashesLinear(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function looksLikeNumericOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host || host.startsWith("[") || host.includes(":")) return true;
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return true;
  if (
    host === "localhost" ||
    host === "metadata" ||
    host === "instance-data" ||
    host === "metadata.google.internal" ||
    UNSAFE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return true;
  }
  if (!host.includes(".")) return true;
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) return true;
  const labels = host.split(".");
  if (labels.some((label) => !label)) return true;
  if (labels.length === 4 && labels.every((part) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(part))) {
    const nums = labels.map((part) => {
      if (part.startsWith("0x")) return Number.parseInt(part, 16);
      if (part.length > 1 && part.startsWith("0")) return Number.parseInt(part, 8);
      return Number.parseInt(part, 10);
    });
    return isPrivateIpv4Octets(nums[0], nums[1], nums[2], nums[3]);
  }
  return false;
}

function hasUnsafeRawPath(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return false;
  const rawPath = rawUrl.slice(pathStart);
  if (rawPath.includes("\\")) return true;
  const segments = rawPath.split("/");
  return segments.some((seg) => {
    const lower = seg.toLowerCase();
    return seg === "." || seg === ".." || lower.includes("%2e") || lower.includes("%5c");
  });
}

/**
 * Validates and normalizes a user-supplied BYOK base URL or outbound webhook URL
 * to a public HTTPS endpoint on standard port 443 with no credentials, query,
 * fragment, trailing-dot DNS, wildcard private DNS, or traversal segments.
 */
export function parseSafePublicHttpsUrl(value: string): URL | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.port && url.port !== "443") return null;
    if (url.search || url.hash) return null;
    if (looksLikeNumericOrPrivateHost(url.hostname)) return null;
    if (hasUnsafeRawPath(trimmed)) return null;
    return url;
  } catch {
    return null;
  }
}

export function isSafePublicHttpsUrl(value: string): boolean {
  return parseSafePublicHttpsUrl(value) !== null;
}

export function resolveOpenAiChatEndpoint(baseUrl: string): string {
  const parsed = parseSafePublicHttpsUrl(baseUrl);
  if (!parsed) {
    throw new ByokUpstreamError(400, "own_key_bad_request", 400, "invalid provider base URL");
  }
  const clean = `${parsed.origin}${trimSlashesLinear(parsed.pathname)}`;
  return new URL(`${clean}/chat/completions`).toString();
}

const OPENAI_REASONING_MODEL_RE = /^(?:o[134](?:$|[-.])|gpt-[56](?:$|[-.]))/i;
const GEMINI_THINKING_MODEL_RE = /^gemini-(?:2\.5|[3-9]\d*)(?:$|[-.])/i;
const GEMINI_3PLUS_MODEL_RE = /^gemini-[3-9]\d*(?:$|[-.])/i;
const GROK_4_MODEL_RE = /^grok-4(?:$|[-.])/i;

export function resolveOpenAiWireCapabilities(
  model: string,
  providerId?: ByokProviderId,
): OpenAiWireCapabilities {
  const lower = model.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  const isOpenAiReasoning = OPENAI_REASONING_MODEL_RE.test(base);
  const isGeminiThinking = GEMINI_THINKING_MODEL_RE.test(base);
  const isGemini3Plus = GEMINI_3PLUS_MODEL_RE.test(base);
  const isDeepSeekReasoner = base === "deepseek-reasoner" || base.startsWith("deepseek-r1");
  const isDeepSeekThinking = isDeepSeekReasoner || base.startsWith("deepseek-v4-pro");
  const isGrokReasoning = GROK_4_MODEL_RE.test(base) && !base.includes("non-reasoning");
  const anthCaps = base.startsWith("claude-") ? resolveAnthropicModelCapabilities(base) : null;

  const supportsTemperature = !(
    isOpenAiReasoning ||
    isGemini3Plus ||
    isDeepSeekReasoner ||
    (anthCaps !== null && !anthCaps.supportsTemperature)
  );
  const supportsReasoningEffort =
    (isOpenAiReasoning && (providerId === undefined || providerId === "openai")) ||
    (isGeminiThinking && providerId === "gemini");
  const minReasoningMaxTokens =
    isOpenAiReasoning || isGeminiThinking || isDeepSeekThinking || isGrokReasoning
      ? 16_000
      : anthCaps && anthCaps.minThinkingMaxTokens > 0
        ? anthCaps.minThinkingMaxTokens
        : 0;

  return {
    useMaxCompletionTokens: isOpenAiReasoning,
    supportsTemperature,
    supportsReasoningEffort,
    minReasoningMaxTokens,
    preserveToolExtraContent: providerId === "gemini",
    preserveAssistantReasoningContent: providerId === "deepseek" || isDeepSeekThinking,
  };
}

export function shouldUseOpenAiMaxCompletionTokens(model: string): boolean {
  return resolveOpenAiWireCapabilities(model).useMaxCompletionTokens;
}

export function supportsOpenAiTemperature(model: string): boolean {
  return resolveOpenAiWireCapabilities(model).supportsTemperature;
}

const CLAUDE_VERSION_RE =
  /^claude-(?:(opus|sonnet|haiku|fable|mythos)-)?(\d{1,2})(?:[-.](\d{1,2})(?!\d))?(?:$|[-.\[@:])/i;
const CLAUDE_NEXTGEN_FAMILY_RE = /^claude-(fable|mythos)(?:$|[-.\[@:])/i;

export function resolveAnthropicModelCapabilities(model: string): AnthropicModelCapabilities {
  const trimmed = model.trim().toLowerCase();
  const base = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  const match = CLAUDE_VERSION_RE.exec(base);
  if (!match) {
    if (CLAUDE_NEXTGEN_FAMILY_RE.test(base)) {
      return {
        supportsTemperature: false,
        alwaysOnThinking: true,
        supportsEffort: true,
        minThinkingMaxTokens: 16_000,
      };
    }
    return {
      supportsTemperature: true,
      alwaysOnThinking: false,
      supportsEffort: false,
      minThinkingMaxTokens: 0,
    };
  }
  const family = (match[1] ?? "").toLowerCase();
  const major = Number.parseInt(match[2] ?? "0", 10);
  const minor = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;

  const isGen5Plus = major >= 5 || family === "fable" || family === "mythos";
  const isOpus47Plus = family === "opus" && major === 4 && minor >= 7;
  const supportsTemperature = !(isGen5Plus || isOpus47Plus);
  const alwaysOnThinking = isGen5Plus;
  const supportsEffort =
    isGen5Plus ||
    (major === 4 && minor >= 6 && (family === "opus" || family === "sonnet"));

  return {
    supportsTemperature,
    alwaysOnThinking,
    supportsEffort,
    minThinkingMaxTokens: alwaysOnThinking ? 16_000 : isOpus47Plus ? 8_000 : 0,
  };
}

export function supportsAnthropicTemperature(model: string): boolean {
  return resolveAnthropicModelCapabilities(model).supportsTemperature;
}

export function formatByokKeyPreview(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 10) return "••••";
  const prefixLen = trimmed.startsWith("sk-ant-") ? 7 : trimmed.startsWith("sk-or-") ? 6 : 4;
  return `${trimmed.slice(0, prefixLen)}...${trimmed.slice(-4)}`;
}

export function inferByokProviderFromBaseUrl(baseUrl: string): ByokProviderId {
  const normalized = trimSlashesLinear(baseUrl.trim()).toLowerCase();
  for (const spec of Object.values(BYOK_PROVIDER_SPECS)) {
    if (normalized === spec.baseUrl.toLowerCase()) return spec.id;
  }
  try {
    const host = new URL(normalized).hostname.toLowerCase();
    if (host === "api.anthropic.com") return "anthropic";
    if (host === "api.openai.com") return "openai";
    if (host === "openrouter.ai") return "openrouter";
    if (host === "generativelanguage.googleapis.com") return "gemini";
    if (host === "api.venice.ai") return "venice";
    if (host === "api.deepseek.com") return "deepseek";
    if (host === "api.x.ai") return "xai";
    if (host === "api.groq.com") return "groq";
  } catch {
    // Fall through to custom
  }
  return "custom";
}

export function normalizeStoredOwnKey(raw: unknown): OwnKey | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawBaseUrl = typeof rec.baseUrl === "string" ? rec.baseUrl.trim() : "";
  const parsedUrl = parseSafePublicHttpsUrl(rawBaseUrl);
  const baseUrl = parsedUrl ? `${parsedUrl.origin}${trimSlashesLinear(parsedUrl.pathname)}` : "";
  const model = typeof rec.model === "string" ? rec.model.trim() : "";
  const apiKey = typeof rec.apiKey === "string" ? rec.apiKey.trim() : "";
  if (!baseUrl || !model || !apiKey || HEADER_UNSAFE_CHARS.test(apiKey) || HEADER_UNSAFE_CHARS.test(model)) {
    return null;
  }
  const rawProvider = typeof rec.providerId === "string" ? rec.providerId.trim().toLowerCase() : "";
  const providerId: ByokProviderId = VALID_PROVIDER_IDS.has(rawProvider)
    ? (rawProvider as ByokProviderId)
    : inferByokProviderFromBaseUrl(baseUrl);
  const wire: ByokWire =
    rec.wire === "anthropic" || (rec.wire !== "openai" && providerId === "anthropic")
      ? "anthropic"
      : "openai";
  const keyPreview =
    typeof rec.keyPreview === "string" && rec.keyPreview.trim()
      ? rec.keyPreview.trim().slice(0, 32)
      : formatByokKeyPreview(apiKey);
  const vaultKeyId =
    typeof rec.vaultKeyId === "string" && UUID_PATTERN.test(rec.vaultKeyId.trim())
      ? rec.vaultKeyId.trim()
      : null;
  const allowManagedSearch = rec.allowManagedSearch === true;
  return {
    providerId,
    wire,
    baseUrl,
    model,
    apiKey,
    keyPreview,
    ...(vaultKeyId ? { vaultKeyId } : {}),
    ...(allowManagedSearch ? { allowManagedSearch: true } : {}),
  };
}

export function parseOwnKeyInput(
  value: unknown,
): { ok: true; value: OwnKey | OwnKeyModelPatch | null } | { ok: false; code: string } {
  if (value === null) return { ok: true, value: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, code: "own_key_invalid" };
  }
  const rec = value as Record<string, unknown>;

  // Keyless update on an already-saved BYOK key: ONLY { model?, allowManagedSearch? }
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
  if (keys.length > 0 && keys.every((k) => MODEL_ONLY_ALLOWED_KEYS.has(k))) {
    const patch: OwnKeyModelPatch = { modelOnly: true };
    if ("model" in rec && rec.model !== undefined) {
      if (
        typeof rec.model !== "string" ||
        !rec.model.trim() ||
        rec.model.trim().length > 200 ||
        HEADER_UNSAFE_CHARS.test(rec.model)
      ) {
        return { ok: false, code: "own_key_model_invalid" };
      }
      patch.model = rec.model.trim();
    }
    if ("allowManagedSearch" in rec && rec.allowManagedSearch !== undefined) {
      if (typeof rec.allowManagedSearch !== "boolean") {
        return { ok: false, code: "own_key_invalid" };
      }
      patch.allowManagedSearch = rec.allowManagedSearch;
    }
    return { ok: true, value: patch };
  }

  let providerId: ByokProviderId | null = null;
  if (rec.providerId !== undefined && rec.providerId !== null && rec.providerId !== "") {
    if (typeof rec.providerId !== "string") return { ok: false, code: "own_key_provider_invalid" };
    const candidate = rec.providerId.trim().toLowerCase();
    if (!VALID_PROVIDER_IDS.has(candidate)) return { ok: false, code: "own_key_provider_invalid" };
    providerId = candidate as ByokProviderId;
  }

  const preset = providerId && providerId !== "custom" ? BYOK_PROVIDER_SPECS[providerId] : null;
  const rawBaseUrl = preset
    ? preset.baseUrl
    : typeof rec.baseUrl === "string" && rec.baseUrl.trim()
      ? rec.baseUrl.trim()
      : "";
  if (!rawBaseUrl) return { ok: false, code: "own_key_base_url_invalid" };
  const parsedUrl = parseSafePublicHttpsUrl(rawBaseUrl);
  if (!parsedUrl) {
    try {
      const candidate = new URL(rawBaseUrl.trim());
      return {
        ok: false,
        code: candidate.protocol === "https:" ? "own_key_base_url_unsafe" : "own_key_base_url_invalid",
      };
    } catch {
      return { ok: false, code: "own_key_base_url_invalid" };
    }
  }
  const cleanBaseUrl = `${parsedUrl.origin}${trimSlashesLinear(parsedUrl.pathname)}`;
  const resolvedProviderId = providerId ?? inferByokProviderFromBaseUrl(cleanBaseUrl);

  let wire: ByokWire;
  if (preset) {
    wire = preset.wire;
  } else if (rec.wire === "anthropic" || rec.wire === "openai") {
    wire = rec.wire;
  } else if (rec.wire === undefined || rec.wire === null || rec.wire === "") {
    wire = resolvedProviderId === "anthropic" ? "anthropic" : "openai";
  } else {
    return { ok: false, code: "own_key_provider_invalid" };
  }

  if (
    typeof rec.model !== "string" ||
    !rec.model.trim() ||
    rec.model.trim().length > 200 ||
    HEADER_UNSAFE_CHARS.test(rec.model)
  ) {
    return { ok: false, code: "own_key_model_invalid" };
  }
  if (
    typeof rec.apiKey !== "string" ||
    !rec.apiKey.trim() ||
    rec.apiKey.trim().length > 500 ||
    HEADER_UNSAFE_CHARS.test(rec.apiKey)
  ) {
    return { ok: false, code: "own_key_api_key_invalid" };
  }
  const cleanApiKey = rec.apiKey.trim();
  if (resolvedProviderId === "anthropic" && cleanApiKey.startsWith("sk-ant-oat")) {
    return { ok: false, code: "own_key_api_key_invalid" };
  }
  const vaultKeyId =
    typeof rec.vaultKeyId === "string" && UUID_PATTERN.test(rec.vaultKeyId.trim())
      ? rec.vaultKeyId.trim()
      : null;
  const allowManagedSearch = rec.allowManagedSearch === true;

  return {
    ok: true,
    value: {
      providerId: resolvedProviderId,
      wire,
      baseUrl: cleanBaseUrl,
      model: rec.model.trim(),
      apiKey: cleanApiKey,
      keyPreview: formatByokKeyPreview(cleanApiKey),
      ...(vaultKeyId ? { vaultKeyId } : {}),
      ...(allowManagedSearch ? { allowManagedSearch: true } : {}),
    },
  };
}

// ── Encryption at Rest (AES-256-GCM via Web Crypto) ──────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function deriveOwnKeyAesKey(secret: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const material = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`hivra-lite-own-key|v1|${secret}`),
  );
  return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [usage]);
}

export async function serializeOwnKeyForStorage(
  ownKey: OwnKey,
  secret: string | undefined,
): Promise<string> {
  const plaintext = JSON.stringify(ownKey);
  const trimmedSecret = secret?.trim();
  if (!trimmedSecret || trimmedSecret.length < 32) {
    throw new Error("own_key_encryption_unavailable");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveOwnKeyAesKey(trimmedSecret, "encrypt");
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, encoder.encode(plaintext)),
  );
  return `${ENC_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(encrypted)}`;
}

export type StoredOwnKeyReadResult =
  | { state: "unset" }
  | { state: "ok"; key: OwnKey }
  | { state: "corrupt" };

export async function inspectOwnKeyFromStorage(
  raw: string | null,
  secret: string | undefined,
  legacySecret?: string | undefined,
): Promise<StoredOwnKeyReadResult> {
  if (!raw) return { state: "unset" };
  if (raw.startsWith(ENC_PREFIX)) {
    const payload = raw.slice(ENC_PREFIX.length);
    const sep = payload.indexOf(":");
    if (sep <= 0) return { state: "corrupt" };
    let iv: Uint8Array;
    let ciphertext: Uint8Array;
    try {
      iv = base64ToBytes(payload.slice(0, sep));
      ciphertext = base64ToBytes(payload.slice(sep + 1));
    } catch {
      return { state: "corrupt" };
    }
    if (iv.length !== 12 || ciphertext.length < 16) return { state: "corrupt" };

    const candidates = [secret?.trim(), legacySecret?.trim()].filter(
      (s): s is string => typeof s === "string" && s.length >= 32,
    );
    for (const candidate of candidates) {
      try {
        const aesKey = await deriveOwnKeyAesKey(candidate, "decrypt");
        const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ciphertext);
        const normalized = normalizeStoredOwnKey(JSON.parse(decoder.decode(decrypted)));
        if (normalized) return { state: "ok", key: normalized };
      } catch {
        // Try next secret candidate
      }
    }
    return { state: "corrupt" };
  }
  // Transparent read of legacy plaintext JSON own_key rows.
  try {
    const normalized = normalizeStoredOwnKey(JSON.parse(raw));
    return normalized ? { state: "ok", key: normalized } : { state: "corrupt" };
  } catch {
    return { state: "corrupt" };
  }
}

export async function readOwnKeyFromStorage(
  raw: string | null,
  secret: string | undefined,
  legacySecret?: string | undefined,
): Promise<OwnKey | null> {
  const result = await inspectOwnKeyFromStorage(raw, secret, legacySecret);
  return result.state === "ok" ? result.key : null;
}

// ── Upstream Error Classification ────────────────────────────────────────────

function scrubSecretsFromText(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-or-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,})\b/g, "[redacted]");
}

function extractUpstreamErrorMessage(bodyText: string): string | undefined {
  if (!bodyText) return undefined;
  let extracted: string | undefined;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: unknown; type?: unknown; code?: unknown } | string;
      message?: unknown;
    };
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      extracted = parsed.error.trim();
    } else if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      extracted = parsed.error.message.trim();
    } else if (typeof parsed.message === "string" && parsed.message.trim()) {
      extracted = parsed.message.trim();
    }
  } catch {
    // Plain-text error body
  }
  const clean = scrubSecretsFromText((extracted ?? bodyText).replace(/\s+/g, " ").trim());
  return clean ? clean.slice(0, 200) : undefined;
}

export function classifyByokUpstreamError(
  providerId: string,
  upstreamStatus: number,
  bodyText: string,
): ByokUpstreamError {
  const providerMessage = extractUpstreamErrorMessage(bodyText);
  const lower = (providerMessage ?? bodyText ?? "").toLowerCase();

  // Never reflect raw provider body on 401/403 (some proxies echo the rejected secret)
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return new ByokUpstreamError(
      401,
      "own_key_auth_failed",
      upstreamStatus,
      `model ${providerId} rejected credentials (${upstreamStatus})`,
    );
  }
  if (
    upstreamStatus === 402 ||
    upstreamStatus === 429 ||
    lower.includes("insufficient_quota") ||
    lower.includes("credit balance is too low") ||
    lower.includes("rate_limit")
  ) {
    return new ByokUpstreamError(
      429,
      "own_key_quota_exceeded",
      upstreamStatus,
      `model ${providerId} quota or rate limit exceeded (${upstreamStatus})`,
      providerMessage,
    );
  }
  if (
    upstreamStatus === 404 ||
    lower.includes("model_not_found") ||
    lower.includes("not_found_error") ||
    (lower.includes("model") && (lower.includes("does not exist") || lower.includes("not found")))
  ) {
    return new ByokUpstreamError(
      400,
      "own_key_model_not_found",
      upstreamStatus,
      `model ${providerId} model not found (${upstreamStatus})`,
      providerMessage,
    );
  }
  if (upstreamStatus === 400 || upstreamStatus === 422) {
    return new ByokUpstreamError(
      400,
      "own_key_bad_request",
      upstreamStatus,
      `model ${providerId} rejected request (${upstreamStatus})`,
      providerMessage,
    );
  }
  return new ByokUpstreamError(
    502,
    "own_key_failed",
    upstreamStatus,
    `model ${providerId} answered ${upstreamStatus}`,
    providerMessage,
  );
}

function mapAnthropicErrorTypeToStatus(errType: string | undefined): number {
  switch ((errType ?? "").toLowerCase()) {
    case "authentication_error":
      return 401;
    case "permission_error":
      return 403;
    case "rate_limit_error":
      return 429;
    case "not_found_error":
      return 404;
    case "invalid_request_error":
    case "request_too_large":
      return 400;
    case "overloaded_error":
      return 529;
    default:
      return 502;
  }
}

// ── Anthropic Messages API Translation & Execution ───────────────────────────

type AnthropicContentBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to empty object
  }
  return {};
}

function sanitizeAnthropicToolId(rawId: string, fallbackIndex: number): string {
  const cleaned = rawId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return cleaned.length > 0 ? cleaned : `toolu_${fallbackIndex}`;
}

function userPartsToAnthropicBlocks(content: string | ByokUserContentPart[]): AnthropicContentBlock[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content || " " }];
  }
  const blocks: AnthropicContentBlock[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) blocks.push({ type: "text", text: part.text });
      continue;
    }
    const url = part.image_url?.url ?? "";
    const match = INLINE_IMAGE_DATA_URL_CAPTURE.exec(url);
    if (match) {
      const rawMime = match[1].toLowerCase();
      const mediaType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
      const data = match[2].replace(/\s+/g, "");
      if (data.length > 0) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: mediaType, data },
        });
      }
    } else if (url.startsWith("https://") && isSafePublicHttpsUrl(url)) {
      blocks.push({
        type: "image",
        source: { type: "url", url },
      });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: "text", text: " " }];
}

function pushMergedAnthropicMessage(
  out: AnthropicMessage[],
  role: "user" | "assistant",
  blocks: AnthropicContentBlock[],
): void {
  if (blocks.length === 0) return;
  const prev = out[out.length - 1];
  if (prev && prev.role === role) {
    prev.content.push(...blocks);
  } else {
    out.push({ role, content: [...blocks] });
  }
}

export function buildAnthropicMessagesPayload(input: {
  model: string;
  messages: ByokChatMessage[];
  withTools: boolean;
  toolDefs?: readonly unknown[];
  temperature?: number;
  maxTokens: number;
  stream: boolean;
  effort?: AnthropicEffort;
  enableCaching?: boolean;
  preserveToolsWhenDisabled?: boolean;
  qa?: boolean;
}): Record<string, unknown> {
  const caps = resolveAnthropicModelCapabilities(input.model);
  const systemParts: string[] = [];
  const converted: AnthropicMessage[] = [];
  const toolIdMap = new Map<string, string>();
  let toolIdSeq = 0;

  const mapToolId = (rawId: string): string => {
    const existing = toolIdMap.get(rawId);
    if (existing) return existing;
    toolIdSeq += 1;
    const mapped = sanitizeAnthropicToolId(rawId, toolIdSeq);
    toolIdMap.set(rawId, mapped);
    return mapped;
  };

  for (const msg of input.messages) {
    if (msg.role === "system") {
      if (msg.content.trim()) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "user") {
      pushMergedAnthropicMessage(converted, "user", userPartsToAnthropicBlocks(msg.content));
      continue;
    }
    if (msg.role === "tool") {
      const mappedId = mapToolId(msg.tool_call_id);
      const prevAssistant = converted.length > 0
        ? converted[converted.length - 1].role === "assistant"
          ? converted[converted.length - 1]
          : converted.length >= 2 && converted[converted.length - 1].role === "user" && converted[converted.length - 2].role === "assistant"
            ? converted[converted.length - 2]
            : null
        : null;
      const matchesPriorToolUse = Boolean(
        prevAssistant?.content.some((b) => b.type === "tool_use" && b.id === mappedId),
      );
      const isError = typeof msg.content === "string" && msg.content.trimStart().toLowerCase().startsWith("error:");
      if (matchesPriorToolUse) {
        pushMergedAnthropicMessage(converted, "user", [
          {
            type: "tool_result",
            tool_use_id: mappedId,
            content: msg.content,
            ...(isError ? { is_error: true } : {}),
          },
        ]);
      } else {
        pushMergedAnthropicMessage(converted, "user", [
          { type: "text", text: `[Tool result]\n${msg.content}` },
        ]);
      }
      continue;
    }
    // assistant: replay preserved thinking blocks unmodified ahead of text/tool_use
    const blocks: AnthropicContentBlock[] = [];
    if (Array.isArray(msg.anthropic_thinking)) {
      for (const tb of msg.anthropic_thinking) {
        if (tb.type === "thinking" && typeof tb.signature === "string" && tb.signature.length > 0) {
          blocks.push({ type: "thinking", thinking: tb.thinking, signature: tb.signature });
        } else if (tb.type === "redacted_thinking" && typeof tb.data === "string" && tb.data.length > 0) {
          blocks.push({ type: "redacted_thinking", data: tb.data });
        }
      }
    }
    if (typeof msg.content === "string" && msg.content.length > 0) {
      blocks.push({ type: "text", text: msg.content });
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        blocks.push({
          type: "tool_use",
          id: mapToolId(tc.id),
          name: tc.function.name,
          input: parseJsonObjectSafe(tc.function.arguments),
        });
      }
    }
    if (blocks.length === 0) {
      blocks.push({ type: "text", text: " " });
    }
    pushMergedAnthropicMessage(converted, "assistant", blocks);
  }

  if (converted.length === 0 || converted[0].role !== "user") {
    converted.unshift({ role: "user", content: [{ type: "text", text: "Continue." }] });
  }

  // Keep tools stable at position 0 when disabling tools on a wrap-up round so
  // prompt caches and preserved-thinking prefixes stay valid.
  const shouldEmitTools =
    Array.isArray(input.toolDefs) &&
    input.toolDefs.length > 0 &&
    (input.withTools || input.preserveToolsWhenDisabled === true);
  const anthropicTools: Array<{
    name: string;
    description: string;
    input_schema: unknown;
    cache_control?: { type: "ephemeral" };
  }> = [];
  if (shouldEmitTools && Array.isArray(input.toolDefs)) {
    for (const rawTool of input.toolDefs) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const fn = (rawTool as { function?: Record<string, unknown> }).function;
      if (!fn || typeof fn.name !== "string") continue;
      anthropicTools.push({
        name: fn.name,
        description: typeof fn.description === "string" ? fn.description : "",
        input_schema: fn.parameters ?? { type: "object", properties: {} },
      });
    }
  }

  const baseMaxTokens =
    Number.isFinite(input.maxTokens) && input.maxTokens >= 1 ? Math.trunc(input.maxTokens) : 1500;
  // Thinking tokens count toward max_tokens; give always-on thinking models headroom
  // unless running a tiny QA probe.
  const safeMaxTokens =
    !input.qa && caps.minThinkingMaxTokens > 0
      ? Math.max(baseMaxTokens, caps.minThinkingMaxTokens)
      : baseMaxTokens;
  const includeTemp =
    typeof input.temperature === "number" &&
    Number.isFinite(input.temperature) &&
    caps.supportsTemperature;
  const enableCaching = input.enableCaching !== false && !input.qa;
  if (enableCaching && anthropicTools.length > 0) {
    anthropicTools[anthropicTools.length - 1].cache_control = { type: "ephemeral" };
  }

  return {
    model: input.model,
    max_tokens: safeMaxTokens,
    ...(enableCaching ? { cache_control: { type: "ephemeral" } } : {}),
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    messages: converted,
    ...(anthropicTools.length > 0
      ? {
          tools: anthropicTools,
          tool_choice: input.withTools ? { type: "auto" } : { type: "none" },
        }
      : {}),
    ...(includeTemp
      ? { temperature: Math.min(1, Math.max(0, input.temperature as number)) }
      : {}),
    ...(input.effort && caps.supportsEffort && !input.qa
      ? { output_config: { effort: input.effort } }
      : {}),
    stream: input.stream,
  };
}

function resolveMessagesEndpoint(baseUrl: string): string {
  const parsed = parseSafePublicHttpsUrl(baseUrl);
  if (!parsed) {
    throw new ByokUpstreamError(400, "own_key_bad_request", 400, "invalid provider base URL");
  }
  const clean = `${parsed.origin}${trimSlashesLinear(parsed.pathname)}`;
  return new URL(`${clean}/messages`).toString();
}

export async function callAnthropicMessages(input: {
  id: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  messages: ByokChatMessage[];
  withTools: boolean;
  toolDefs?: readonly unknown[];
  temperature?: number;
  maxTokens: number;
  timeoutMs: number;
  effort?: AnthropicEffort;
  preserveToolsWhenDisabled?: boolean;
  qa?: boolean;
}): Promise<ByokCompletionResult> {
  const endpoint = resolveMessagesEndpoint(input.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "x-api-key": input.apiKey,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify(
        buildAnthropicMessagesPayload({
          model: input.model,
          messages: input.messages,
          withTools: input.withTools,
          toolDefs: input.toolDefs,
          ...(typeof input.temperature === "number" && !input.qa ? { temperature: input.temperature } : {}),
          maxTokens: input.maxTokens,
          stream: false,
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.preserveToolsWhenDisabled ? { preserveToolsWhenDisabled: true } : {}),
          ...(input.qa ? { qa: true } : {}),
        }),
      ),
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw classifyByokUpstreamError(input.id, response.status, errText);
    }
    const rawBody = await response.text().catch(() => "");
    let body: {
      type?: unknown;
      error?: { type?: unknown; message?: unknown };
      model?: unknown;
      stop_reason?: unknown;
      usage?: {
        input_tokens?: unknown;
        output_tokens?: unknown;
        cache_creation_input_tokens?: unknown;
        cache_read_input_tokens?: unknown;
      };
      content?: Array<{
        type?: unknown;
        text?: unknown;
        thinking?: unknown;
        signature?: unknown;
        data?: unknown;
        id?: unknown;
        name?: unknown;
        input?: unknown;
      }>;
    };
    try {
      body = JSON.parse(rawBody) as typeof body;
    } catch {
      throw classifyByokUpstreamError(input.id, 502, "Upstream returned non-JSON response");
    }
    if (body.type === "error") {
      const status = mapAnthropicErrorTypeToStatus(
        typeof body.error?.type === "string" ? body.error.type : undefined,
      );
      throw classifyByokUpstreamError(input.id, status, rawBody);
    }
    const blocks = Array.isArray(body.content) ? body.content : [];
    const textParts: string[] = [];
    const toolCalls: ByokToolCall[] = [];
    const thinkingBlocks: AnthropicThinkingBlock[] = [];
    for (const block of blocks) {
      if (block.type === "thinking" && typeof block.signature === "string" && block.signature.length > 0) {
        thinkingBlocks.push({
          type: "thinking",
          thinking: typeof block.thinking === "string" ? block.thinking : "",
          signature: block.signature,
        });
      } else if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data.length > 0) {
        thinkingBlocks.push({ type: "redacted_thinking", data: block.data });
      } else if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        const id = typeof block.id === "string" && block.id ? block.id : `toolu_${toolCalls.length}`;
        const inputObj =
          block.input && typeof block.input === "object" && !Array.isArray(block.input)
            ? block.input
            : {};
        toolCalls.push({
          id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(inputObj),
          },
        });
      }
    }
    const stopReason = typeof body.stop_reason === "string" ? body.stop_reason : null;
    if (textParts.length === 0 && toolCalls.length === 0 && stopReason !== "refusal") {
      throw new Error(`model ${input.id} sent no message`);
    }
    return {
      content: textParts.length > 0 ? textParts.join("") : null,
      toolCalls,
      ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
      stopReason,
      returnedModel: typeof body.model === "string" ? body.model : null,
      inputTokens: typeof body.usage?.input_tokens === "number" ? body.usage.input_tokens : null,
      outputTokens: typeof body.usage?.output_tokens === "number" ? body.usage.output_tokens : null,
      cacheCreationInputTokens:
        typeof body.usage?.cache_creation_input_tokens === "number"
          ? body.usage.cache_creation_input_tokens
          : null,
      cacheReadInputTokens:
        typeof body.usage?.cache_read_input_tokens === "number"
          ? body.usage.cache_read_input_tokens
          : null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function callAnthropicMessagesStream(input: {
  id: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  messages: ByokChatMessage[];
  withTools: boolean;
  toolDefs?: readonly unknown[];
  temperature?: number;
  maxTokens: number;
  timeoutMs: number;
  effort?: AnthropicEffort;
  preserveToolsWhenDisabled?: boolean;
  onDelta: (delta: string) => void;
  signal?: AbortSignal;
}): Promise<ByokCompletionResult> {
  if (input.signal?.aborted) throw new Error("stream_aborted");
  const endpoint = resolveMessagesEndpoint(input.baseUrl);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal) input.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "x-api-key": input.apiKey,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify(
        buildAnthropicMessagesPayload({
          model: input.model,
          messages: input.messages,
          withTools: input.withTools,
          toolDefs: input.toolDefs,
          ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
          maxTokens: input.maxTokens,
          stream: true,
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.preserveToolsWhenDisabled ? { preserveToolsWhenDisabled: true } : {}),
        }),
      ),
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw classifyByokUpstreamError(input.id, response.status, errText);
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !response.body) {
      const rawBody = await response.text().catch(() => "");
      let body: {
        type?: unknown;
        model?: unknown;
        stop_reason?: unknown;
        usage?: {
          input_tokens?: unknown;
          output_tokens?: unknown;
          cache_creation_input_tokens?: unknown;
          cache_read_input_tokens?: unknown;
        };
        error?: { type?: unknown; message?: unknown };
        content?: Array<{
          type?: unknown;
          text?: unknown;
          thinking?: unknown;
          signature?: unknown;
          data?: unknown;
          id?: unknown;
          name?: unknown;
          input?: unknown;
        }>;
      };
      try {
        body = JSON.parse(rawBody) as typeof body;
      } catch {
        throw classifyByokUpstreamError(input.id, 502, "Upstream returned non-JSON response");
      }
      if (body.type === "error") {
        const status = mapAnthropicErrorTypeToStatus(
          typeof body.error?.type === "string" ? body.error.type : undefined,
        );
        throw classifyByokUpstreamError(input.id, status, rawBody);
      }
      const blocks = Array.isArray(body.content) ? body.content : [];
      const textParts: string[] = [];
      const toolCalls: ByokToolCall[] = [];
      const thinkingBlocks: AnthropicThinkingBlock[] = [];
      for (const block of blocks) {
        if (block.type === "thinking" && typeof block.signature === "string" && block.signature.length > 0) {
          thinkingBlocks.push({
            type: "thinking",
            thinking: typeof block.thinking === "string" ? block.thinking : "",
            signature: block.signature,
          });
        } else if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data.length > 0) {
          thinkingBlocks.push({ type: "redacted_thinking", data: block.data });
        } else if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          toolCalls.push({
            id: typeof block.id === "string" && block.id ? block.id : `toolu_${toolCalls.length}`,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(
                block.input && typeof block.input === "object" && !Array.isArray(block.input) ? block.input : {},
              ),
            },
          });
        }
      }
      const joined = textParts.join("");
      if (toolCalls.length === 0 && joined) input.onDelta(joined);
      return {
        content: joined || null,
        toolCalls,
        ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
        stopReason: typeof body.stop_reason === "string" ? body.stop_reason : null,
        returnedModel: typeof body.model === "string" ? body.model : null,
        inputTokens: typeof body.usage?.input_tokens === "number" ? body.usage.input_tokens : null,
        outputTokens: typeof body.usage?.output_tokens === "number" ? body.usage.output_tokens : null,
        cacheCreationInputTokens:
          typeof body.usage?.cache_creation_input_tokens === "number"
            ? body.usage.cache_creation_input_tokens
            : null,
        cacheReadInputTokens:
          typeof body.usage?.cache_read_input_tokens === "number"
            ? body.usage.cache_read_input_tokens
            : null,
      };
    }

    reader = response.body.getReader();
    const streamDecoder = new TextDecoder();
    const MAX_SSE_STREAM_BYTES = 4 * 1024 * 1024;
    const MAX_SSE_BUFFER_CHARS = 512 * 1024;
    let totalStreamBytes = 0;
    let buffer = "";
    let fullContent = "";
    let sawTerminal = false;
    let stopReason: string | null = null;
    let returnedModel: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let cacheCreationInputTokens: number | null = null;
    let cacheReadInputTokens: number | null = null;
    const toolAcc = new Map<
      number,
      { id: string; name: string; rawArgs: string; initialInput?: Record<string, unknown> }
    >();
    const thinkingAcc = new Map<
      number,
      | { type: "thinking"; thinking: string; signature: string }
      | { type: "redacted_thinking"; data: string }
    >();

    const handleEventPayload = (payload: string) => {
      if (!payload || payload === "[DONE]") return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      const eventType = typeof parsed.type === "string" ? parsed.type : "";
      if (eventType === "error") {
        const errRec = parsed.error as { message?: unknown; type?: unknown } | undefined;
        const msg = typeof errRec?.message === "string" ? errRec.message : "Anthropic stream error";
        const mappedStatus = mapAnthropicErrorTypeToStatus(
          typeof errRec?.type === "string" ? errRec.type : undefined,
        );
        throw classifyByokUpstreamError(input.id, mappedStatus, JSON.stringify({ error: { message: msg } }));
      }
      if (eventType === "message_start") {
        const msgRec = parsed.message as
          | {
              model?: unknown;
              usage?: {
                input_tokens?: unknown;
                output_tokens?: unknown;
                cache_creation_input_tokens?: unknown;
                cache_read_input_tokens?: unknown;
              };
            }
          | undefined;
        if (typeof msgRec?.model === "string") returnedModel = msgRec.model;
        if (typeof msgRec?.usage?.input_tokens === "number") inputTokens = msgRec.usage.input_tokens;
        if (typeof msgRec?.usage?.output_tokens === "number") outputTokens = msgRec.usage.output_tokens;
        if (typeof msgRec?.usage?.cache_creation_input_tokens === "number") {
          cacheCreationInputTokens = msgRec.usage.cache_creation_input_tokens;
        }
        if (typeof msgRec?.usage?.cache_read_input_tokens === "number") {
          cacheReadInputTokens = msgRec.usage.cache_read_input_tokens;
        }
        return;
      }
      if (eventType === "content_block_start") {
        const idx = typeof parsed.index === "number" ? parsed.index : 0;
        const block = parsed.content_block as
          | {
              type?: unknown;
              id?: unknown;
              name?: unknown;
              input?: unknown;
              thinking?: unknown;
              signature?: unknown;
              data?: unknown;
            }
          | undefined;
        if (block?.type === "thinking") {
          thinkingAcc.set(idx, {
            type: "thinking",
            thinking: typeof block.thinking === "string" ? block.thinking : "",
            signature: typeof block.signature === "string" ? block.signature : "",
          });
        } else if (block?.type === "redacted_thinking" && typeof block.data === "string" && block.data.length > 0) {
          thinkingAcc.set(idx, { type: "redacted_thinking", data: block.data });
        } else if (block?.type === "tool_use" && typeof block.name === "string") {
          const initialInput =
            block.input &&
            typeof block.input === "object" &&
            !Array.isArray(block.input) &&
            Object.keys(block.input as Record<string, unknown>).length > 0
              ? (block.input as Record<string, unknown>)
              : undefined;
          toolAcc.set(idx, {
            id: typeof block.id === "string" && block.id ? block.id : `toolu_${idx}`,
            name: block.name,
            rawArgs: "",
            ...(initialInput ? { initialInput } : {}),
          });
        }
        return;
      }
      if (eventType === "content_block_delta") {
        const idx = typeof parsed.index === "number" ? parsed.index : 0;
        const delta = parsed.delta as
          | { type?: unknown; text?: unknown; partial_json?: unknown; thinking?: unknown; signature?: unknown }
          | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
          fullContent += delta.text;
          if (toolAcc.size === 0) input.onDelta(delta.text);
        } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const slot = toolAcc.get(idx);
          if (slot) slot.rawArgs += delta.partial_json;
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
          const slot = thinkingAcc.get(idx);
          if (slot && slot.type === "thinking") slot.thinking += delta.thinking;
        } else if (delta?.type === "signature_delta" && typeof delta.signature === "string") {
          const slot = thinkingAcc.get(idx);
          if (slot && slot.type === "thinking") slot.signature += delta.signature;
        }
        return;
      }
      if (eventType === "message_delta") {
        const delta = parsed.delta as { stop_reason?: unknown } | undefined;
        if (typeof delta?.stop_reason === "string" && delta.stop_reason.length > 0) {
          stopReason = delta.stop_reason;
          sawTerminal = true;
        }
        const usage = parsed.usage as
          | {
              output_tokens?: unknown;
              input_tokens?: unknown;
              cache_creation_input_tokens?: unknown;
              cache_read_input_tokens?: unknown;
            }
          | undefined;
        if (typeof usage?.output_tokens === "number") outputTokens = usage.output_tokens;
        if (typeof usage?.input_tokens === "number") inputTokens = usage.input_tokens;
        if (typeof usage?.cache_creation_input_tokens === "number") {
          cacheCreationInputTokens = usage.cache_creation_input_tokens;
        }
        if (typeof usage?.cache_read_input_tokens === "number") {
          cacheReadInputTokens = usage.cache_read_input_tokens;
        }
        return;
      }
      if (eventType === "message_stop") {
        sawTerminal = true;
      }
    };

    let pendingDataLines: string[] = [];
    const flushEvent = () => {
      if (pendingDataLines.length === 0) return;
      const joined = pendingDataLines.join("\n").trim();
      pendingDataLines = [];
      handleEventPayload(joined);
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "") {
        flushEvent();
        return;
      }
      if (line.startsWith("data:")) {
        pendingDataLines.push(line.slice(5).trimStart());
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        totalStreamBytes += value.byteLength;
        if (totalStreamBytes > MAX_SSE_STREAM_BYTES) {
          throw new Error(`model ${input.id} stream exceeded byte limit`);
        }
        buffer += streamDecoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          throw new Error(`model ${input.id} stream line exceeded limit`);
        }
      }
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    }
    buffer += streamDecoder.decode();
    if (buffer) {
      for (const tailLine of buffer.split("\n")) handleLine(tailLine);
    }
    flushEvent();

    if (!sawTerminal) {
      throw new Error(`model ${input.id} stream truncated before completion`);
    }

    const toolCalls: ByokToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, slot]) => ({
        id: slot.id,
        type: "function",
        function: {
          name: slot.name,
          arguments:
            slot.rawArgs.trim() ||
            (slot.initialInput ? JSON.stringify(slot.initialInput) : "{}"),
        },
      }));

    const thinkingBlocks: AnthropicThinkingBlock[] = [...thinkingAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, slot]) => slot)
      .filter((slot) =>
        slot.type === "redacted_thinking" ? slot.data.length > 0 : slot.signature.length > 0,
      );

    return {
      content: fullContent || null,
      toolCalls,
      ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
      stopReason,
      returnedModel,
      inputTokens,
      outputTokens,
      cacheCreationInputTokens,
      cacheReadInputTokens,
    };
  } finally {
    clearTimeout(timer);
    if (input.signal) input.signal.removeEventListener("abort", onAbort);
    if (reader) {
      await reader.cancel().catch(() => {});
    }
  }
}

export interface VerifiedOwnKeyResult {
  ok: true;
  providerId: ByokProviderId;
  wire: ByokWire;
  baseUrl: string;
  keyPreview: string;
  models: Array<{ id: string; label: string }>;
  source: "live" | "curated";
}

function keepDiscoveredWorkerModel(providerId: ByokProviderId, id: string): boolean {
  const lower = id.toLowerCase();
  if (!lower || lower.length > 140) return false;
  if (providerId === "anthropic") return lower.startsWith("claude-");
  if (providerId === "gemini") {
    const base = lower.startsWith("models/") ? lower.slice(7) : lower;
    if (!base.startsWith("gemini-")) return false;
    if (
      base.includes("embedding") ||
      base.includes("imagen") ||
      base.includes("veo") ||
      base.includes("tts") ||
      base.includes("aqa") ||
      base.includes("audio") ||
      base.includes("robotics")
    ) {
      return false;
    }
    return true;
  }
  if (providerId === "openai") {
    if (
      lower.includes("embedding") ||
      lower.includes("whisper") ||
      lower.includes("tts") ||
      lower.includes("dall-e") ||
      lower.includes("moderation") ||
      lower.includes("babbage") ||
      lower.includes("davinci") ||
      lower.includes("audio") ||
      lower.includes("realtime") ||
      lower.includes("transcribe") ||
      lower.includes("image") ||
      lower.includes("sora")
    ) {
      return false;
    }
    return lower.startsWith("gpt-") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4") || lower.startsWith("chatgpt-");
  }
  return true;
}

export async function verifyStoredOwnKey(
  ownKey: OwnKey,
  timeoutMs = 10_000,
): Promise<VerifiedOwnKeyResult> {
  const parsedBase = parseSafePublicHttpsUrl(ownKey.baseUrl);
  if (!parsedBase) {
    throw new ByokUpstreamError(400, "own_key_bad_request", 400, "unsafe provider base URL");
  }
  const cleanBase = `${parsedBase.origin}${trimSlashesLinear(parsedBase.pathname)}`;
  const modelsEndpoint = new URL(`${cleanBase}/models`).toString();
  const headers: Record<string, string> =
    ownKey.wire === "anthropic"
      ? { "x-api-key": ownKey.apiKey, "anthropic-version": ANTHROPIC_API_VERSION, accept: "application/json" }
      : { authorization: `Bearer ${ownKey.apiKey}`, accept: "application/json" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(modelsEndpoint, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.ok) {
      const parsed = (await res.json().catch(() => null)) as { data?: unknown } | null;
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.data)) {
        const seen = new Set<string>();
        const models: Array<{ id: string; label: string }> = [];
        for (const item of parsed.data) {
          if (!item || typeof item !== "object") continue;
          const rec = item as { id?: unknown; display_name?: unknown; name?: unknown };
          const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
          const id =
            ownKey.providerId === "gemini" && rawId.toLowerCase().startsWith("models/")
              ? rawId.slice(7)
              : rawId;
          if (!id || seen.has(id) || !keepDiscoveredWorkerModel(ownKey.providerId, id)) continue;
          seen.add(id);
          const label =
            typeof rec.display_name === "string" && rec.display_name.trim()
              ? rec.display_name.trim()
              : typeof rec.name === "string" && rec.name.trim()
                ? rec.name.trim()
                : id;
          models.push({ id, label });
          if (models.length >= 60) break;
        }
        return {
          ok: true,
          providerId: ownKey.providerId,
          wire: ownKey.wire,
          baseUrl: cleanBase,
          keyPreview: ownKey.keyPreview,
          models,
          source: models.length > 0 ? "live" : "curated",
        };
      }
      // 200 non-JSON / HTML (misconfigured URL) — fall through to completion probe
    }
    if (res.ok || res.status === 404 || res.status === 405) {
      const probeEndpoint = new URL(
        ownKey.wire === "anthropic" ? `${cleanBase}/messages` : `${cleanBase}/chat/completions`,
      ).toString();
      const openAiProbeCaps =
        ownKey.wire === "openai"
          ? resolveOpenAiWireCapabilities(ownKey.model, ownKey.providerId)
          : null;
      const anthProbeCaps =
        ownKey.wire === "anthropic" ? resolveAnthropicModelCapabilities(ownKey.model) : null;
      const openAiProbeMaxTokens =
        openAiProbeCaps && openAiProbeCaps.minReasoningMaxTokens > 0 ? 16 : 1;
      const probeBody =
        ownKey.wire === "anthropic"
          ? {
              model: ownKey.model,
              max_tokens: anthProbeCaps && anthProbeCaps.minThinkingMaxTokens > 0 ? 16 : 1,
              ...(anthProbeCaps?.supportsEffort ? { output_config: { effort: "low" } } : {}),
              messages: [{ role: "user", content: "hi" }],
            }
          : {
              model: ownKey.model,
              ...(openAiProbeCaps?.useMaxCompletionTokens
                ? { max_completion_tokens: openAiProbeMaxTokens }
                : { max_tokens: openAiProbeMaxTokens }),
              ...(openAiProbeCaps?.supportsReasoningEffort ? { reasoning_effort: "low" } : {}),
              messages: [{ role: "user", content: "hi" }],
              stream: false,
            };
      const probeRes = await fetch(probeEndpoint, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(probeBody),
        redirect: "manual",
        signal: controller.signal,
      });
      if (probeRes.ok) {
        const probeJson = (await probeRes.json().catch(() => null)) as Record<string, unknown> | null;
        const looksValid =
          ownKey.wire === "anthropic"
            ? Boolean(probeJson && Array.isArray(probeJson.content))
            : Boolean(probeJson && Array.isArray(probeJson.choices));
        if (looksValid) {
          return {
            ok: true,
            providerId: ownKey.providerId,
            wire: ownKey.wire,
            baseUrl: cleanBase,
            keyPreview: ownKey.keyPreview,
            models: [{ id: ownKey.model, label: ownKey.model }],
            source: "curated",
          };
        }
        throw new ByokUpstreamError(400, "own_key_failed", 502, "Endpoint did not return a valid model response");
      }
      throw classifyByokUpstreamError("own-key", probeRes.status, await probeRes.text().catch(() => ""));
    }
    throw classifyByokUpstreamError("own-key", res.status, await res.text().catch(() => ""));
  } finally {
    clearTimeout(timer);
  }
}
