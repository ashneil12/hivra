import "server-only";

import { isIP } from "node:net";

import { decryptApiKey, encryptApiKey, formatKeyPreview } from "@/lib/crypto";
import { validateProviderKeyShape } from "@/lib/provider-key-shape";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { supabaseAdmin } from "@/lib/supabase";
import { checkOutboundUrlSafety } from "@/lib/url-safety";
import {
  LITE_BYOK_PROVIDER_PRESETS,
  getByokProviderPreset,
  type LiteByokModelOption,
  type LiteByokProviderId,
  type LiteByokProviderPreset,
  type LiteByokVaultKeySummary,
  type LiteByokWire,
} from "./byok-presets";

export {
  LITE_BYOK_PROVIDER_PRESETS,
  getByokProviderPreset,
  type LiteByokModelOption,
  type LiteByokProviderId,
  type LiteByokProviderPreset,
  type LiteByokVaultKeySummary,
  type LiteByokWire,
};

const PRESET_BY_ID = new Map<LiteByokProviderId, LiteByokProviderPreset>(
  LITE_BYOK_PROVIDER_PRESETS.map((p) => [p.id, p]),
);

const VAULT_SUPPORTED_PROVIDERS = new Set<string>(
  LITE_BYOK_PROVIDER_PRESETS.filter((p) => p.id !== "custom").map((p) => p.id),
);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADER_UNSAFE_RE = /[\r\n\u0000]/;
const ANTHROPIC_API_VERSION = "2023-06-01";
const VERIFY_TIMEOUT_MS = 10_000;
const MAX_RETURNED_MODELS = 60;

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

export function trimSlashesLinear(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function isPrivateIpv4(a: number, b: number, c: number, d: number): boolean {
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

export function isPrivateIpAddress(address: string): boolean {
  const clean = address.trim().toLowerCase();
  const kind = isIP(clean);
  if (kind === 4) {
    const parts = clean.split(".").map((n) => Number.parseInt(n, 10));
    return isPrivateIpv4(parts[0], parts[1], parts[2], parts[3]);
  }
  if (kind === 6) {
    if (clean === "::" || clean === "::1") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true;
    if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) {
      return true;
    }
    if (clean.startsWith("ff")) return true;
    if (clean.startsWith("::ffff:")) {
      const mapped = clean.slice(7);
      if (isIP(mapped) === 4) return isPrivateIpAddress(mapped);
      return true;
    }
    return false;
  }
  return true;
}

function isUnsafeHostname(hostname: string): boolean {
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
  const parts = host.split(".");
  if (parts.some((p) => !p)) return true;
  if (parts.length === 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    const nums = parts.map((p) =>
      p.startsWith("0x")
        ? Number.parseInt(p, 16)
        : p.length > 1 && p.startsWith("0")
          ? Number.parseInt(p, 8)
          : Number.parseInt(p, 10),
    );
    return isPrivateIpv4(nums[0], nums[1], nums[2], nums[3]);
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

export function parseSafePublicByokBaseUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.port && url.port !== "443") return null;
    if (url.search || url.hash) return null;
    if (isUnsafeHostname(url.hostname)) return null;
    if (hasUnsafeRawPath(trimmed)) return null;
    return url;
  } catch {
    return null;
  }
}

export function inferByokPresetFromBaseUrl(baseUrl: string): LiteByokProviderPreset | null {
  const parsed = parseSafePublicByokBaseUrl(baseUrl);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  for (const preset of LITE_BYOK_PROVIDER_PRESETS) {
    if (!preset.baseUrl) continue;
    try {
      if (new URL(preset.baseUrl).hostname.toLowerCase() === host) return preset;
    } catch {
      // ignore
    }
  }
  return null;
}

export async function listOwnerByokVaultKeys(
  userId: string,
  db = supabaseAdmin,
): Promise<LiteByokVaultKeySummary[]> {
  if (!db) return [];
  const { data, error } = await db
    .from("user_api_keys")
    .select("id, name, provider, key_preview, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false });
  if (error || !Array.isArray(data)) return [];

  const out: LiteByokVaultKeySummary[] = [];
  for (const row of data) {
    const rec = row as {
      id?: unknown;
      name?: unknown;
      provider?: unknown;
      key_preview?: unknown;
      updated_at?: unknown;
    };
    const id = typeof rec.id === "string" ? rec.id : "";
    const provider = typeof rec.provider === "string" ? rec.provider.trim().toLowerCase() : "";
    if (!UUID_RE.test(id) || !VAULT_SUPPORTED_PROVIDERS.has(provider)) continue;
    const preset = PRESET_BY_ID.get(provider as LiteByokProviderId);
    out.push({
      id,
      providerId: provider as Exclude<LiteByokProviderId, "custom">,
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : preset?.label ?? provider,
      keyPreview: typeof rec.key_preview === "string" && rec.key_preview.trim() ? rec.key_preview.trim() : "••••",
      updatedAt: typeof rec.updated_at === "string" ? rec.updated_at : null,
    });
  }
  return out;
}

export interface DecryptedByokVaultKey {
  id: string;
  providerId: Exclude<LiteByokProviderId, "custom">;
  headerValue: string;
  keyPreview: string;
}

export async function readOwnerByokVaultKey(
  userId: string,
  vaultKeyId: string,
  db = supabaseAdmin,
): Promise<{ ok: true; key: DecryptedByokVaultKey } | { ok: false; status: number; code: string; error: string }> {
  if (!UUID_RE.test(vaultKeyId)) {
    return { ok: false, status: 400, code: "vault_key_invalid", error: "Invalid saved Vault key ID." };
  }
  if (!db) {
    return { ok: false, status: 503, code: "vault_unavailable", error: "Vault storage is not available right now." };
  }
  // Query only live columns (key_encrypted was dropped in migration 20260405000000).
  const { data, error } = await db
    .from("user_api_keys")
    .select("id, provider, encrypted_key, key_preview")
    .eq("id", vaultKeyId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    return { ok: false, status: 503, code: "vault_unavailable", error: "Could not read your saved Vault key right now." };
  }
  if (!data) {
    return { ok: false, status: 404, code: "vault_key_not_found", error: "That saved key is no longer in your Hivra Vault." };
  }
  const row = data as {
    id?: unknown;
    provider?: unknown;
    encrypted_key?: unknown;
    key_preview?: unknown;
  };
  const provider = typeof row.provider === "string" ? row.provider.trim().toLowerCase() : "";
  if (!VAULT_SUPPORTED_PROVIDERS.has(provider)) {
    return { ok: false, status: 400, code: "own_key_provider_invalid", error: "That Vault key is not a supported LLM provider." };
  }
  const encrypted = typeof row.encrypted_key === "string" && row.encrypted_key ? row.encrypted_key : null;
  if (!encrypted) {
    return { ok: false, status: 404, code: "vault_key_not_found", error: "That saved key has no stored secret. Re-save it in Vault." };
  }
  try {
    const headerValue = decryptApiKey(encrypted).trim();
    if (!headerValue) {
      return { ok: false, status: 404, code: "vault_key_not_found", error: "That saved key is empty. Re-save it in Vault." };
    }
    return {
      ok: true,
      key: {
        id: String(row.id),
        providerId: provider as Exclude<LiteByokProviderId, "custom">,
        headerValue,
        keyPreview:
          typeof row.key_preview === "string" && row.key_preview.trim()
            ? row.key_preview.trim()
            : formatKeyPreview(headerValue),
      },
    };
  } catch {
    return { ok: false, status: 503, code: "vault_unavailable", error: "Could not decrypt that saved Vault key right now." };
  }
}

export async function upsertOwnerByokVaultKey(
  userId: string,
  providerId: Exclude<LiteByokProviderId, "custom">,
  apiKey: string,
  db = supabaseAdmin,
): Promise<{ ok: true; vaultKeyId: string; keyPreview: string } | { ok: false; error: string }> {
  if (!db) return { ok: false, error: "Vault storage is not available right now." };
  const preset = PRESET_BY_ID.get(providerId);
  if (!preset || preset.id === "custom") return { ok: false, error: "Unsupported provider for Vault sync." };
  const cleanKey = apiKey.trim();
  const shapeError = validateProviderKeyShape(providerId, cleanKey);
  if (shapeError) return { ok: false, error: shapeError.message };
  let encrypted: string;
  try {
    encrypted = encryptApiKey(cleanKey);
  } catch {
    return { ok: false, error: "Vault encryption is not configured on this server." };
  }
  const keyPreview = formatKeyPreview(cleanKey);
  const { data, error } = await db
    .from("user_api_keys")
    .upsert(
      {
        user_id: userId,
        name: preset.label,
        provider: providerId.toLowerCase(),
        encrypted_key: encrypted,
        key_preview: keyPreview,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id,provider" },
    )
    .select("id")
    .single();
  if (error || !data || typeof (data as { id?: unknown }).id !== "string") {
    return { ok: false, error: "Could not save key to Hivra Vault." };
  }
  return { ok: true, vaultKeyId: (data as { id: string }).id, keyPreview };
}

const OPENAI_MAX_COMPLETION_RE = /^(?:o[134](?:$|[-.])|gpt-[56](?:$|[-.]))/i;
const GEMINI_THINKING_RE = /^gemini-(?:2\.5|[3-9]\d*)(?:$|[-.])/i;

function shouldUseOpenAiMaxCompletionTokens(model: string): boolean {
  const lower = model.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  return OPENAI_MAX_COMPLETION_RE.test(base);
}

function resolveOpenAiProbeOptions(
  providerId: LiteByokProviderId,
  model: string,
): { tokenCap: number; reasoningEffort?: "low" } {
  const lower = model.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (providerId === "gemini" && GEMINI_THINKING_RE.test(base)) {
    return { tokenCap: 16, reasoningEffort: "low" };
  }
  if (providerId === "openai" && OPENAI_MAX_COMPLETION_RE.test(base)) {
    return { tokenCap: 16, reasoningEffort: "low" };
  }
  if (
    providerId === "deepseek" &&
    (base === "deepseek-reasoner" || base.startsWith("deepseek-r1") || base.startsWith("deepseek-v4-pro"))
  ) {
    return { tokenCap: 16 };
  }
  if (
    (providerId === "openrouter" || providerId === "xai" || providerId === "venice") &&
    (GEMINI_THINKING_RE.test(base) ||
      OPENAI_MAX_COMPLETION_RE.test(base) ||
      base === "deepseek-reasoner" ||
      base.startsWith("deepseek-r1") ||
      base.startsWith("deepseek-v4-pro") ||
      /^grok-4(?:$|[.-])/.test(base) ||
      isAlwaysOnThinkingAnthropicModel(base))
  ) {
    return { tokenCap: 16 };
  }
  return { tokenCap: 1 };
}

const ANTHROPIC_VERSION_RE =
  /^claude-(?:(opus|sonnet|haiku|fable|mythos)-)?(\d{1,2})(?:[-.](\d{1,2})(?!\d))?(?:$|[-.\[@:])/i;
const ANTHROPIC_NEXTGEN_FAMILY_RE = /^claude-(fable|mythos)(?:$|[-.\[@:])/i;

function isAlwaysOnThinkingAnthropicModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  const match = ANTHROPIC_VERSION_RE.exec(base);
  if (!match) return ANTHROPIC_NEXTGEN_FAMILY_RE.test(base);
  const family = (match[1] ?? "").toLowerCase();
  const major = Number.parseInt(match[2] ?? "0", 10);
  const minor = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  return (
    major >= 5 ||
    family === "fable" ||
    family === "mythos" ||
    (family === "opus" && major === 4 && minor >= 7)
  );
}

function shouldKeepDiscoveredModel(providerId: LiteByokProviderId, id: string): boolean {
  const lower = id.toLowerCase();
  if (!lower || lower.length > 140) return false;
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
  if (providerId === "anthropic") {
    return lower.startsWith("claude-");
  }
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
  return true;
}

function mergeCuratedAndLiveModels(
  preset: LiteByokProviderPreset,
  liveModels: LiteByokModelOption[],
): LiteByokModelOption[] {
  const seen = new Set<string>();
  const merged: LiteByokModelOption[] = [];
  const liveById = new Map(liveModels.map((m) => [m.id, m]));

  for (const curated of preset.models) {
    if (seen.has(curated.id)) continue;
    seen.add(curated.id);
    const live = liveById.get(curated.id);
    merged.push({
      id: curated.id,
      label: curated.label || live?.label || curated.id,
      ...(curated.badge ? { badge: curated.badge } : {}),
    });
  }

  for (const live of liveModels) {
    if (seen.has(live.id)) continue;
    seen.add(live.id);
    merged.push(live);
    if (merged.length >= MAX_RETURNED_MODELS) break;
  }

  return merged;
}

function parseModelsListPayload(
  providerId: LiteByokProviderId,
  payload: unknown,
): { valid: boolean; models: LiteByokModelOption[] } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: false, models: [] };
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return { valid: false, models: [] };
  const out: LiteByokModelOption[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; display_name?: unknown; name?: unknown };
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const id =
      providerId === "gemini" && rawId.toLowerCase().startsWith("models/")
        ? rawId.slice(7)
        : rawId;
    if (!id || seen.has(id) || !shouldKeepDiscoveredModel(providerId, id)) continue;
    seen.add(id);
    const label =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim()
          : id;
    out.push({ id, label });
    if (out.length >= MAX_RETURNED_MODELS) break;
  }
  return { valid: true, models: out };
}

function scrubSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-or-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,})\b/g, "[redacted]");
}

function extractProviderErrorDetail(rawText: string): string | null {
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return scrubSecrets(parsed.error.trim()).slice(0, 180);
    }
    if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return scrubSecrets(parsed.error.message.trim()).slice(0, 180);
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return scrubSecrets(parsed.message.trim()).slice(0, 180);
    }
  } catch {
    // Plain text
  }
  return null;
}

export type VerifyLiteByokResult =
  | {
      ok: true;
      providerId: LiteByokProviderId;
      wire: LiteByokWire;
      baseUrl: string;
      keyPreview: string;
      models: LiteByokModelOption[];
      defaultModel: string;
      source: "live" | "curated";
    }
  | {
      ok: false;
      status: 400 | 401 | 404 | 429 | 502;
      code: string;
      error: string;
    };

export async function verifyLiteByokCredentials(
  input: {
    providerId: LiteByokProviderId;
    wire?: LiteByokWire;
    baseUrl?: string;
    apiKey: string;
    model?: string;
  },
  deps: {
    fetchFn?: typeof ssrfSafeFetch;
  } = {},
): Promise<VerifyLiteByokResult> {
  const fetchFn = deps.fetchFn ?? ssrfSafeFetch;
  const preset = PRESET_BY_ID.get(input.providerId);
  if (!preset) {
    return { ok: false, status: 400, code: "own_key_provider_invalid", error: "Choose a supported model provider." };
  }

  const cleanKey = input.apiKey.trim();
  if (!cleanKey || cleanKey.length > 500 || HEADER_UNSAFE_RE.test(cleanKey)) {
    return { ok: false, status: 400, code: "own_key_api_key_invalid", error: "Paste a valid API key." };
  }

  const requestedModel = typeof input.model === "string" ? input.model.trim() : "";
  if (requestedModel && (requestedModel.length > 200 || HEADER_UNSAFE_RE.test(requestedModel))) {
    return { ok: false, status: 400, code: "own_key_model_invalid", error: "Enter a valid model ID." };
  }

  if (preset.id !== "custom") {
    const shapeErr = validateProviderKeyShape(preset.id, cleanKey);
    if (shapeErr) {
      return { ok: false, status: 400, code: "own_key_api_key_invalid", error: shapeErr.message };
    }
  }

  const wire: LiteByokWire =
    preset.id === "custom" ? (input.wire === "anthropic" ? "anthropic" : "openai") : preset.wire;

  const rawBaseUrl = preset.id === "custom" ? (input.baseUrl ?? "").trim() : preset.baseUrl;
  const parsedBase = parseSafePublicByokBaseUrl(rawBaseUrl);
  if (!parsedBase) {
    const looksHttps = rawBaseUrl.toLowerCase().startsWith("https://");
    return {
      ok: false,
      status: 400,
      code: looksHttps ? "own_key_base_url_unsafe" : "own_key_base_url_invalid",
      error: looksHttps
        ? "Provider URL must be a public HTTPS host on port 443 (no localhost or private network addresses)."
        : "Provider base URL must be a valid https:// URL.",
    };
  }

  const cleanBaseUrl =
    preset.id === "custom"
      ? `${parsedBase.origin}${trimSlashesLinear(parsedBase.pathname)}`
      : preset.baseUrl;
  const outboundSafety = checkOutboundUrlSafety(cleanBaseUrl);
  if (!outboundSafety.ok) {
    return {
      ok: false,
      status: 400,
      code: "own_key_base_url_unsafe",
      error: "Provider URL must be a public HTTPS host on port 443 (no localhost or private network addresses).",
    };
  }
  const modelsUrl = new URL(`${cleanBaseUrl}/models`);

  const headers: Record<string, string> =
    wire === "anthropic"
      ? {
          "x-api-key": cleanKey,
          "anthropic-version": ANTHROPIC_API_VERSION,
          accept: "application/json",
        }
      : {
          authorization: `Bearer ${cleanKey}`,
          accept: "application/json",
        };

  let modelsRes: Response;
  try {
    modelsRes = await fetchFn(modelsUrl.toString(), {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("ssrf_blocked:")) {
      return {
        ok: false,
        status: 400,
        code: "own_key_base_url_unsafe",
        error: "Provider URL resolved to a private or non-public network address.",
      };
    }
    return {
      ok: false,
      status: 502,
      code: "own_key_verify_failed",
      error: `Couldn't reach ${preset.label} right now. Check the URL and try again.`,
    };
  }

  const readBoundedUpstreamText = async (res: Response, maxBytes: number): Promise<string | null> => {
    if (!res.body || typeof res.body.getReader !== "function") {
      const txt = await res.text().catch(() => "");
      return Buffer.byteLength(txt, "utf8") > maxBytes ? null : txt;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } catch {
      return null;
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  if (modelsRes.status >= 300 && modelsRes.status < 400) {
    await modelsRes.body?.cancel().catch(() => {});
    return {
      ok: false,
      status: 400,
      code: "own_key_base_url_unsafe",
      error: `${preset.label} returned a redirect. Use the direct API base URL.`,
    };
  }

  if (modelsRes.status === 401 || modelsRes.status === 403) {
    await modelsRes.body?.cancel().catch(() => {});
    return {
      ok: false,
      status: 401,
      code: "own_key_auth_failed",
      error: `${preset.label} rejected this API key. Double-check that it is active and copied completely.`,
    };
  }

  if (modelsRes.status === 402 || modelsRes.status === 429) {
    await modelsRes.body?.cancel().catch(() => {});
    return {
      ok: false,
      status: 429,
      code: "own_key_quota_exceeded",
      error: `${preset.label} reported no remaining credits or a rate limit on this key.`,
    };
  }

  let modelsBodyConsumed = false;
  if (modelsRes.ok) {
    modelsBodyConsumed = true;
    const rawModels = await readBoundedUpstreamText(modelsRes, 512 * 1024);
    let payload: unknown = null;
    if (rawModels) {
      try { payload = JSON.parse(rawModels); } catch { payload = null; }
    }
    const parsedList = parseModelsListPayload(preset.id, payload);
    if (parsedList.valid) {
      const merged = mergeCuratedAndLiveModels(preset, parsedList.models);
      const defaultModel =
        requestedModel ||
        (merged.some((m) => m.id === preset.defaultModel) ? preset.defaultModel : merged[0]?.id || preset.defaultModel);

      return {
        ok: true,
        providerId: preset.id,
        wire,
        baseUrl: cleanBaseUrl,
        keyPreview: formatKeyPreview(cleanKey),
        models: merged,
        defaultModel,
        source: parsedList.models.length > 0 ? "live" : "curated",
      };
    }
    // 200 non-JSON / non-API page — fall through to completion probe if model provided
  }

  const probeModel = requestedModel || preset.defaultModel;
  if ((modelsRes.ok || modelsRes.status === 404 || modelsRes.status === 405) && probeModel) {
    if (!modelsBodyConsumed) await modelsRes.body?.cancel().catch(() => {});
    const probeUrl = new URL(
      wire === "anthropic" ? `${cleanBaseUrl}/messages` : `${cleanBaseUrl}/chat/completions`,
    );
    const useMaxCompletion = wire === "openai" && shouldUseOpenAiMaxCompletionTokens(probeModel);
    const openAiProbe = wire === "openai" ? resolveOpenAiProbeOptions(preset.id, probeModel) : null;
    const probeBody =
      wire === "anthropic"
        ? isAlwaysOnThinkingAnthropicModel(probeModel)
          ? {
              model: probeModel,
              max_tokens: 16,
              output_config: { effort: "low" },
              messages: [{ role: "user", content: "hi" }],
            }
          : { model: probeModel, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }
        : {
            model: probeModel,
            ...(useMaxCompletion
              ? { max_completion_tokens: openAiProbe?.tokenCap ?? 1 }
              : { max_tokens: openAiProbe?.tokenCap ?? 1 }),
            ...(openAiProbe?.reasoningEffort ? { reasoning_effort: openAiProbe.reasoningEffort } : {}),
            messages: [{ role: "user", content: "hi" }],
            stream: false,
          };
    let probeRes: Response;
    try {
      probeRes = await fetchFn(probeUrl.toString(), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(probeBody),
        redirect: "manual",
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("ssrf_blocked:")) {
        return {
          ok: false,
          status: 400,
          code: "own_key_base_url_unsafe",
          error: "Provider URL resolved to a private or non-public network address.",
        };
      }
      return {
        ok: false,
        status: 502,
        code: "own_key_verify_failed",
        error: `Couldn't reach ${preset.label} right now. Check the URL and try again.`,
      };
    }
    if (probeRes.ok) {
      const rawProbe = await readBoundedUpstreamText(probeRes, 256 * 1024);
      let probeJson: Record<string, unknown> | null = null;
      if (rawProbe) {
        try { probeJson = JSON.parse(rawProbe) as Record<string, unknown>; } catch { probeJson = null; }
      }
      const validReply =
        wire === "anthropic"
          ? Boolean(probeJson && Array.isArray(probeJson.content))
          : Boolean(probeJson && Array.isArray(probeJson.choices));
      if (!validReply) {
        return {
          ok: false,
          status: 400,
          code: "own_key_verify_failed",
          error: `That endpoint did not return a valid ${wire === "anthropic" ? "Anthropic Messages" : "OpenAI Chat"} response. Double-check the base URL.`,
        };
      }
      const models = mergeCuratedAndLiveModels(preset, [{ id: probeModel, label: probeModel }]);
      return {
        ok: true,
        providerId: preset.id,
        wire,
        baseUrl: cleanBaseUrl,
        keyPreview: formatKeyPreview(cleanKey),
        models,
        defaultModel: probeModel,
        source: "curated",
      };
    }
    const errDetail = extractProviderErrorDetail((await readBoundedUpstreamText(probeRes, 64 * 1024)) ?? "");
    if (probeRes.status === 401 || probeRes.status === 403) {
      return {
        ok: false,
        status: 401,
        code: "own_key_auth_failed",
        error: `${preset.label} rejected this API key.`,
      };
    }
    if (probeRes.status === 402 || probeRes.status === 429) {
      return {
        ok: false,
        status: 429,
        code: "own_key_quota_exceeded",
        error: `${preset.label} reported no remaining credits or a rate limit on this key.`,
      };
    }
    if (probeRes.status === 404) {
      return {
        ok: false,
        status: 404,
        code: "own_key_model_not_found",
        error: errDetail || `Model "${probeModel}" was not found on ${preset.label}.`,
      };
    }
    return {
      ok: false,
      status: 400,
      code: "own_key_verify_failed",
      error: errDetail || `${preset.label} returned HTTP ${probeRes.status}. Check your URL, model ID, and key.`,
    };
  }

  const errDetail = extractProviderErrorDetail(
    modelsBodyConsumed ? "" : ((await readBoundedUpstreamText(modelsRes, 64 * 1024)) ?? ""),
  );
  return {
    ok: false,
    status: modelsRes.status >= 500 ? 502 : 400,
    code: "own_key_verify_failed",
    error: errDetail || `${preset.label} did not return a valid model list (HTTP ${modelsRes.status}). Check your key and base URL.`,
  };
}
