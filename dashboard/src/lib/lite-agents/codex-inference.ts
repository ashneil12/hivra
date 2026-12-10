import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import {
  CODEX_VAULT_KEY_NAME,
  CODEX_VAULT_KEY_PREVIEW,
  serializeCodexVaultBundle,
  type CodexVaultBundle,
} from "@/lib/codex-oauth";
import { encryptApiKey } from "@/lib/crypto";
import { log } from "@/lib/logger";
import { loadUserCodexVaultBundle } from "@/lib/services/codex-runtime-auth";
import { supabaseAdmin } from "@/lib/supabase";
import {
  MAX_CODEX_RESPONSE_BYTES,
  parseCodexResponsesBody,
  readBoundedText,
  readCodexResponsesStream,
  type ParsedCodexToolCall,
} from "./codex-sse";

const CODEX_OAUTH_CLIENT_ID_FALLBACK = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_DEVICE_USERCODE_URL = "https://auth.openai.com/api/accounts/deviceauth/usercode";
const CODEX_DEVICE_POLL_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_DEVICE_CALLBACK_URI = "https://auth.openai.com/deviceauth/callback";
export const CODEX_DEVICE_VERIFY_URL = "https://auth.openai.com/codex/device";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models?client_version=0.122.0";
const CODEX_USER_AGENT = "codex_cli_rs/0.122.0";
const SAFE_UPSTREAM_ERROR_PATTERN = /^[a-z][a-z0-9_.-]{0,47}$/i;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_LIVE_MODELS_CACHE_ENTRIES = 256;
const DEVICE_FLOW_TTL_MS = 15 * 60 * 1000;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 55_000;
const AUTH_TIMEOUT_MS = 12_000;
const MODELS_TIMEOUT_MS = 5_000;
const MODEL_SLUG_PATTERN = /^[a-zA-Z0-9._:-]{1,120}$/;

export const LITE_CODEX_DEFAULT_MODEL = "gpt-6.2-sol";

export interface LiteCodexModelOption {
  id: string;
  label: string;
  badge?: string;
  summary?: string;
}

export const CURATED_LITE_CODEX_MODELS: readonly LiteCodexModelOption[] = [
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    badge: "Default",
    summary: "Fast everyday GPT-6.2 for chat, writing, and coding.",
  },
  {
    id: "gpt-6.2-astra",
    label: "GPT-6.2 Astra",
    badge: "Flagship",
    summary: "Deep reasoning, architecture, and hard multi-step work.",
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    badge: "Fast",
    summary: "Lightweight low-latency ChatGPT tier.",
  },
] as const;

const liveCodexModelsCache = new Map<
  string,
  { models: LiteCodexModelOption[]; source: "live" | "curated"; expiresAt: number }
>();

type RefreshCodexResult =
  | { status: "ok"; bundle: CodexVaultBundle }
  | { status: "expired" }
  | { status: "transient_error" };

const inFlightCodexRefreshes = new Map<string, Promise<RefreshCodexResult>>();

function resolveCodexClientId(): string {
  return process.env.CODEX_OAUTH_CLIENT_ID?.trim() || CODEX_OAUTH_CLIENT_ID_FALLBACK;
}

function resolveDeviceStateSecret(): string | null {
  const direct = process.env.HIVRA_LITE_AGENT_SECRET?.trim() || "";
  if (direct.length >= 16) return direct;
  const encKey = process.env.ENCRYPTION_KEY?.trim() || "";
  if (encKey.length >= 16) {
    return createHmac("sha256", encKey)
      .update("hivra:lite-codex-device-state:v1")
      .digest("hex");
  }
  return null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractChatGptAccountId(accessToken: string): string | null {
  const payload = decodeJwtPayload(accessToken);
  if (!payload) return null;
  const authClaim = payload["https://api.openai.com/auth"];
  if (authClaim && typeof authClaim === "object" && !Array.isArray(authClaim)) {
    const id = (authClaim as Record<string, unknown>).chatgpt_account_id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  const direct = payload.chatgpt_account_id;
  return typeof direct === "string" && direct.trim() ? direct.trim() : null;
}

export function isJwtExpiringSoon(
  accessToken: string,
  nowMs = Date.now(),
  marginMs = 90_000,
): boolean {
  const payload = decodeJwtPayload(accessToken);
  if (!payload || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return false;
  }
  return payload.exp * 1000 <= nowMs + marginMs;
}

interface SignedDeviceStatePayload {
  uid: string;
  did: string;
  code: string;
  exp: number;
}

export function signCodexDeviceState(
  payload: SignedDeviceStatePayload,
  secret: string,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret)
    .update(`lite-codex-device|v1|${encoded}`)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyCodexDeviceState(
  token: string,
  expectedUserId: string,
  secret: string,
  nowMs = Date.now(),
): { did: string; code: string; expired: boolean } | null {
  if (typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const encoded = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  if (!encoded || !providedSig) return null;
  const expectedSig = createHmac("sha256", secret)
    .update(`lite-codex-device|v1|${encoded}`)
    .digest("base64url");
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (
    rec.uid !== expectedUserId ||
    typeof rec.did !== "string" ||
    !rec.did ||
    typeof rec.code !== "string" ||
    !rec.code ||
    typeof rec.exp !== "number"
  ) {
    return null;
  }
  return { did: rec.did, code: rec.code, expired: rec.exp <= nowMs };
}

export function normalizeCodexModelId(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed === "auto" || !MODEL_SLUG_PATTERN.test(trimmed)) {
    return LITE_CODEX_DEFAULT_MODEL;
  }
  return trimmed;
}

function humanizeCodexModelLabel(slug: string): string {
  const known = CURATED_LITE_CODEX_MODELS.find((m) => m.id === slug);
  if (known) return known.label;
  return slug
    .split("-")
    .map((part) => (part.toLowerCase() === "gpt" ? "GPT" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ")
    .replace(/^GPT /, "GPT-");
}

export interface LiteCodexAuthDeps {
  fetchFn: typeof fetch;
  now: () => Date;
  loadBundle: typeof loadUserCodexVaultBundle;
  saveBundle: (
    userId: string,
    bundle: CodexVaultBundle,
    existingVaultKeyId?: string | null,
    options?: { updateOnly?: boolean },
  ) => Promise<void>;
  deactivateBundle: (userId: string) => Promise<void>;
  stateSecret: () => string | null;
}

async function defaultSaveUserCodexVaultBundle(
  userId: string,
  bundle: CodexVaultBundle,
  existingVaultKeyId?: string | null,
  options?: { updateOnly?: boolean },
): Promise<void> {
  if (!supabaseAdmin) throw new Error("Database not configured");
  const encryptedKey = encryptApiKey(serializeCodexVaultBundle(bundle));
  const nowIso = new Date().toISOString();
  const updatePayload = {
    encrypted_key: encryptedKey,
    key_preview: CODEX_VAULT_KEY_PREVIEW,
    is_active: true,
    updated_at: nowIso,
  };

  if (existingVaultKeyId) {
    const { data, error } = await supabaseAdmin
      .from("user_api_keys")
      .update(updatePayload)
      .eq("id", existingVaultKeyId)
      .eq("user_id", userId)
      .eq("provider", "codex")
      .select("id")
      .maybeSingle();
    if (!error && data?.id) return;
    if (error && options?.updateOnly) {
      throw new Error(`Failed to update ChatGPT session: ${error.message}`);
    }
  }

  if (options?.updateOnly) {
    const { error: updateByProviderError } = await supabaseAdmin
      .from("user_api_keys")
      .update(updatePayload)
      .eq("user_id", userId)
      .eq("provider", "codex")
      .select("id")
      .maybeSingle();
    if (updateByProviderError) {
      throw new Error(`Failed to update ChatGPT session: ${updateByProviderError.message}`);
    }
    return;
  }

  const sessionName = `${CODEX_VAULT_KEY_NAME} ${nowIso.replace(/\.\d{3}Z$/, "Z")}`;
  const { error: upsertError } = await supabaseAdmin.from("user_api_keys").upsert(
    {
      user_id: userId,
      name: sessionName,
      provider: "codex",
      ...updatePayload,
    },
    { onConflict: "user_id,provider" },
  );
  if (upsertError) {
    throw new Error(`Failed to store ChatGPT session: ${upsertError.message}`);
  }
}

async function defaultDeactivateUserCodexVaultBundle(userId: string): Promise<void> {
  if (!supabaseAdmin) throw new Error("Database not configured");
  const { error } = await supabaseAdmin
    .from("user_api_keys")
    .delete()
    .eq("user_id", userId)
    .eq("provider", "codex");
  if (error) {
    throw new Error(`Failed to disconnect ChatGPT session: ${error.message}`);
  }
}

function defaultDeps(overrides: Partial<LiteCodexAuthDeps> = {}): LiteCodexAuthDeps {
  return {
    fetchFn: fetch,
    now: () => new Date(),
    loadBundle: loadUserCodexVaultBundle,
    saveBundle: defaultSaveUserCodexVaultBundle,
    deactivateBundle: defaultDeactivateUserCodexVaultBundle,
    stateSecret: resolveDeviceStateSecret,
    ...overrides,
  };
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const remaining = maxBytes - total;
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
        total += Math.min(value.byteLength, remaining);
        if (total >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  return (await res.text()).slice(0, maxBytes);
}

async function extractSafeUpstreamErrorCode(res: Response): Promise<string | undefined> {
  try {
    const raw = await readBoundedResponseText(res, MAX_ERROR_BODY_BYTES);
    const parsed = JSON.parse(raw) as {
      error?: unknown;
      error_code?: unknown;
      code?: unknown;
    };
    const candidates: unknown[] = [
      typeof parsed.error === "string" ? parsed.error : undefined,
      parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>).code
        : undefined,
      parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>).type
        : undefined,
      parsed.error_code,
      parsed.code,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string") {
        const trimmed = candidate.trim();
        if (SAFE_UPSTREAM_ERROR_PATTERN.test(trimmed)) return trimmed;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function pickDefaultCodexModel(models: readonly LiteCodexModelOption[]): string {
  if (models.some((m) => m.id === LITE_CODEX_DEFAULT_MODEL)) {
    return LITE_CODEX_DEFAULT_MODEL;
  }
  return models[0]?.id ?? LITE_CODEX_DEFAULT_MODEL;
}

async function refreshCodexVaultBundle(
  bundle: CodexVaultBundle,
  overrides: Partial<Pick<LiteCodexAuthDeps, "fetchFn" | "now">> = {},
): Promise<RefreshCodexResult> {
  const fetchFn = overrides.fetchFn ?? fetch;
  const now = overrides.now ?? (() => new Date());
  if (!bundle.refreshToken) return { status: "expired" };

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: bundle.refreshToken,
    client_id: resolveCodexClientId(),
  });

  try {
    const res = await fetchFn(CODEX_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": CODEX_USER_AGENT,
      },
      body: form.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const upstreamError = await extractSafeUpstreamErrorCode(res);
      log.warn("ChatGPT Codex token refresh rejected", {
        source: "lite_codex_auth",
        status: res.status,
        ...(upstreamError ? { upstreamError } : {}),
      });
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        return { status: "expired" };
      }
      return { status: "transient_error" };
    }
    const parsed = (await res.json().catch(() => null)) as {
      access_token?: unknown;
      refresh_token?: unknown;
    } | null;
    const accessToken = typeof parsed?.access_token === "string" ? parsed.access_token.trim() : "";
    const refreshToken =
      typeof parsed?.refresh_token === "string" && parsed.refresh_token.trim()
        ? parsed.refresh_token.trim()
        : bundle.refreshToken;
    if (!accessToken) return { status: "transient_error" };
    return {
      status: "ok",
      bundle: {
        accessToken,
        refreshToken,
        lastRefresh: now().toISOString(),
        source: bundle.source ?? "hivra-personal-agent",
      },
    };
  } catch (error) {
    log.warn("ChatGPT Codex token refresh error", { source: "lite_codex_auth" }, error);
    return { status: "transient_error" };
  }
}

export async function fetchLiveCodexModels(
  bundle: CodexVaultBundle,
  overrides: Partial<Pick<LiteCodexAuthDeps, "fetchFn" | "now">> = {},
): Promise<{ models: LiteCodexModelOption[]; source: "live" | "curated" }> {
  const fetchFn = overrides.fetchFn ?? fetch;
  const nowMs = (overrides.now ?? (() => new Date()))().getTime();
  const accountId = extractChatGptAccountId(bundle.accessToken);
  const cacheKey =
    accountId ?? createHash("sha256").update(bundle.accessToken).digest("hex").slice(0, 16);
  const cached = liveCodexModelsCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) {
    return { models: cached.models, source: cached.source };
  }

  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${bundle.accessToken}`,
      originator: "codex_cli_rs",
      "user-agent": CODEX_USER_AGENT,
      accept: "application/json",
    };
    if (accountId) headers["chatgpt-account-id"] = accountId;

    const res = await fetchFn(CODEX_MODELS_URL, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
    }
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as {
        models?: unknown;
        data?: unknown;
      } | null;
      const rawList = Array.isArray(body?.models)
        ? body.models
        : Array.isArray(body?.data)
          ? body.data
          : [];
      const seen = new Set<string>();
      const merged: LiteCodexModelOption[] = [];

      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const slug =
          typeof rec.slug === "string"
            ? rec.slug.trim()
            : typeof rec.id === "string"
              ? rec.id.trim()
              : "";
        if (!slug || !MODEL_SLUG_PATTERN.test(slug) || seen.has(slug)) continue;
        if (rec.supported_in_api === false && rec.visibility === "hide") continue;
        seen.add(slug);
        const curated = CURATED_LITE_CODEX_MODELS.find((m) => m.id === slug);
        const displayName =
          typeof rec.display_name === "string" && rec.display_name.trim()
            ? rec.display_name.trim()
            : curated?.label ?? humanizeCodexModelLabel(slug);
        const description =
          typeof rec.description === "string" && rec.description.trim()
            ? rec.description.trim().slice(0, 160)
            : curated?.summary;
        merged.push({
          id: slug,
          label: displayName,
          ...(curated?.badge ? { badge: curated.badge } : {}),
          ...(description ? { summary: description } : {}),
        });
      }

      if (merged.length > 0) {
        for (const fallback of CURATED_LITE_CODEX_MODELS) {
          if (!seen.has(fallback.id)) merged.push(fallback);
        }
        const entry = {
          models: merged,
          source: "live" as const,
          expiresAt: nowMs + MODELS_CACHE_TTL_MS,
        };
        if (liveCodexModelsCache.size >= MAX_LIVE_MODELS_CACHE_ENTRIES) {
          const oldestKey = liveCodexModelsCache.keys().next().value;
          if (oldestKey) liveCodexModelsCache.delete(oldestKey);
        }
        liveCodexModelsCache.set(cacheKey, entry);
        return { models: entry.models, source: entry.source };
      }
    } else {
      const upstreamError = await extractSafeUpstreamErrorCode(res);
      log.warn("ChatGPT Codex live models fetch fell back to curated list", {
        source: "lite_codex_models",
        status: res.status,
        ...(upstreamError ? { upstreamError } : {}),
      });
    }
  } catch (error) {
    log.warn("ChatGPT Codex live models fetch error", { source: "lite_codex_models" }, error);
  }

  return { models: [...CURATED_LITE_CODEX_MODELS], source: "curated" };
}

export type StartCodexDeviceAuthResult =
  | {
      ok: true;
      verificationUrl: string;
      userCode: string;
      stateToken: string;
      intervalSeconds: number;
      expiresInSeconds: number;
    }
  | { ok: false; status: 502 | 503; error: string };

export async function startLiteCodexDeviceAuth(
  userId: string,
  overrides: Partial<LiteCodexAuthDeps> = {},
): Promise<StartCodexDeviceAuthResult> {
  const deps = defaultDeps(overrides);
  const secret = deps.stateSecret();
  if (!secret) {
    return { ok: false, status: 503, error: "codex_auth_not_configured" };
  }

  try {
    const res = await deps.fetchFn(CODEX_DEVICE_USERCODE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": CODEX_USER_AGENT,
      },
      body: JSON.stringify({ client_id: resolveCodexClientId() }),
      redirect: "error",
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: 502, error: "chatgpt_device_start_failed" };
    }
    const data = (await res.json().catch(() => null)) as {
      device_auth_id?: unknown;
      user_code?: unknown;
      usercode?: unknown;
      interval?: unknown;
    } | null;
    const did = typeof data?.device_auth_id === "string" ? data.device_auth_id.trim() : "";
    const code =
      typeof data?.user_code === "string"
        ? data.user_code.trim()
        : typeof data?.usercode === "string"
          ? data.usercode.trim()
          : "";
    if (!did || !code) {
      return { ok: false, status: 502, error: "chatgpt_device_start_failed" };
    }
    const rawInterval = Number(data?.interval);
    const intervalSeconds =
      Number.isFinite(rawInterval) && rawInterval >= 2 ? Math.min(15, Math.ceil(rawInterval)) : 5;
    const exp = deps.now().getTime() + DEVICE_FLOW_TTL_MS;
    const stateToken = signCodexDeviceState({ uid: userId, did, code, exp }, secret);
    return {
      ok: true,
      verificationUrl: CODEX_DEVICE_VERIFY_URL,
      userCode: code,
      stateToken,
      intervalSeconds,
      expiresInSeconds: Math.floor(DEVICE_FLOW_TTL_MS / 1000),
    };
  } catch {
    return { ok: false, status: 502, error: "chatgpt_device_start_failed" };
  }
}

export type PollCodexDeviceAuthResult =
  | { ok: true; status: "pending" }
  | { ok: true; status: "expired" }
  | {
      ok: true;
      status: "connected";
      defaultModel: string;
      models: LiteCodexModelOption[];
      source: "live" | "curated";
    }
  | { ok: false; status: 400 | 502 | 503; error: string };

export async function pollLiteCodexDeviceAuth(
  userId: string,
  stateToken: string,
  overrides: Partial<LiteCodexAuthDeps> = {},
): Promise<PollCodexDeviceAuthResult> {
  const deps = defaultDeps(overrides);
  const secret = deps.stateSecret();
  if (!secret) {
    return { ok: false, status: 503, error: "codex_auth_not_configured" };
  }
  const verified = verifyCodexDeviceState(stateToken, userId, secret, deps.now().getTime());
  if (!verified) {
    return { ok: false, status: 400, error: "invalid_auth_state" };
  }
  if (verified.expired) {
    return { ok: true, status: "expired" };
  }

  try {
    const pollRes = await deps.fetchFn(CODEX_DEVICE_POLL_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": CODEX_USER_AGENT,
      },
      body: JSON.stringify({
        device_auth_id: verified.did,
        user_code: verified.code,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (pollRes.status === 403 || pollRes.status === 404) {
      await pollRes.body?.cancel().catch(() => {});
      return { ok: true, status: "pending" };
    }
    if (!pollRes.ok) {
      await pollRes.body?.cancel().catch(() => {});
      return { ok: false, status: 502, error: "chatgpt_device_poll_failed" };
    }

    const pollData = (await pollRes.json().catch(() => null)) as {
      authorization_code?: unknown;
      code_verifier?: unknown;
    } | null;
    const authorizationCode =
      typeof pollData?.authorization_code === "string" ? pollData.authorization_code.trim() : "";
    const codeVerifier =
      typeof pollData?.code_verifier === "string" ? pollData.code_verifier.trim() : "";
    if (!authorizationCode || !codeVerifier) {
      return { ok: false, status: 502, error: "chatgpt_device_poll_failed" };
    }

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: authorizationCode,
      redirect_uri: CODEX_DEVICE_CALLBACK_URI,
      client_id: resolveCodexClientId(),
      code_verifier: codeVerifier,
    });
    const tokenRes = await deps.fetchFn(CODEX_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": CODEX_USER_AGENT,
      },
      body: form.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (!tokenRes.ok) {
      await tokenRes.body?.cancel().catch(() => {});
      return { ok: false, status: 502, error: "chatgpt_token_exchange_failed" };
    }

    const tokenData = (await tokenRes.json().catch(() => null)) as {
      access_token?: unknown;
      refresh_token?: unknown;
    } | null;
    const accessToken =
      typeof tokenData?.access_token === "string" ? tokenData.access_token.trim() : "";
    const refreshToken =
      typeof tokenData?.refresh_token === "string" ? tokenData.refresh_token.trim() : "";
    if (!accessToken || !refreshToken) {
      return { ok: false, status: 502, error: "chatgpt_token_exchange_failed" };
    }

    const bundle: CodexVaultBundle = {
      accessToken,
      refreshToken,
      lastRefresh: deps.now().toISOString(),
      source: "hivra-personal-agent",
    };
    await deps.saveBundle(userId, bundle);

    const live = await fetchLiveCodexModels(bundle, { fetchFn: deps.fetchFn, now: deps.now });
    return {
      ok: true,
      status: "connected",
      defaultModel: pickDefaultCodexModel(live.models),
      models: live.models,
      source: live.source,
    };
  } catch (error) {
    log.warn("ChatGPT device auth poll failed", {
      source: "lite_codex_auth",
      userId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 502, error: "chatgpt_device_poll_failed" };
  }
}

export async function disconnectLiteCodexAuth(
  userId: string,
  overrides: Partial<Pick<LiteCodexAuthDeps, "deactivateBundle">> = {},
): Promise<void> {
  const deactivate = overrides.deactivateBundle ?? defaultDeactivateUserCodexVaultBundle;
  await deactivate(userId);
}

export function convertChatMessagesToResponsesInput(
  messages: Array<Record<string, unknown>>,
): { instructions: string; input: Array<Record<string, unknown>> } {
  const systemParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    const role = msg.role;
    if (role === "system") {
      if (typeof msg.content === "string" && msg.content.trim()) {
        systemParts.push(msg.content.trim());
      }
      continue;
    }
    if (role === "user") {
      if (typeof msg.content === "string") {
        input.push({
          role: "user",
          content: [{ type: "input_text", text: msg.content }],
        });
      } else if (Array.isArray(msg.content)) {
        const parts: Array<Record<string, unknown>> = [];
        for (const p of msg.content) {
          if (!p || typeof p !== "object") continue;
          const part = p as Record<string, unknown>;
          if (part.type === "text" && typeof part.text === "string") {
            parts.push({ type: "input_text", text: part.text });
          } else if (
            part.type === "image_url" &&
            part.image_url &&
            typeof part.image_url === "object"
          ) {
            const url = (part.image_url as Record<string, unknown>).url;
            if (typeof url === "string" && url) {
              parts.push({ type: "input_image", image_url: url });
            }
          }
        }
        if (parts.length > 0) {
          input.push({ role: "user", content: parts });
        }
      }
      continue;
    }
    if (role === "assistant") {
      if (typeof msg.content === "string" && msg.content.trim()) {
        input.push({
          role: "assistant",
          content: [{ type: "output_text", text: msg.content }],
        });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const rawTc of msg.tool_calls) {
          if (!rawTc || typeof rawTc !== "object") continue;
          const tc = rawTc as {
            id?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          };
          const callId = typeof tc.id === "string" && tc.id ? tc.id : "";
          const name = typeof tc.function?.name === "string" ? tc.function.name : "";
          const args =
            typeof tc.function?.arguments === "string" ? tc.function.arguments : "{}";
          if (callId && name) {
            input.push({
              type: "function_call",
              call_id: callId,
              name,
              arguments: args,
            });
          }
        }
      }
      continue;
    }
    if (role === "tool") {
      const callId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
      if (callId) {
        const output =
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content ?? "");
        input.push({
          type: "function_call_output",
          call_id: callId,
          output,
        });
      }
    }
  }

  return {
    instructions: systemParts.join("\n\n") || "You are a helpful personal assistant.",
    input,
  };
}

export function convertToolsToResponsesTools(
  tools: unknown[] | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const rec = tool as {
      type?: unknown;
      function?: { name?: unknown; description?: unknown; parameters?: unknown };
    };
    if (rec.type !== "function" || !rec.function || typeof rec.function.name !== "string") {
      continue;
    }
    out.push({
      type: "function",
      name: rec.function.name,
      ...(typeof rec.function.description === "string"
        ? { description: rec.function.description }
        : {}),
      ...(rec.function.parameters && typeof rec.function.parameters === "object"
        ? { parameters: rec.function.parameters }
        : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export {
  parseCodexResponsesBody,
  type ParsedCodexResponse,
  type ParsedCodexToolCall,
} from "./codex-sse";

export interface LiteCodexInferenceInput {
  userId: string;
  model?: string | null;
  messages: Array<Record<string, unknown>>;
  tools?: unknown[];
  toolChoice?: "auto" | "none";
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export type LiteCodexInferenceResult =
  | {
      ok: true;
      status: 200;
      body: {
        model: string;
        choices: Array<{
          message: {
            role: "assistant";
            content: string | null;
            tool_calls?: ParsedCodexToolCall[];
          };
        }>;
        usage?: Record<string, unknown>;
        billing: {
          source: "chatgpt_codex";
          model: string;
          costMicroUsd: number;
        };
      };
    }
  | {
      ok: false;
      status: 401 | 429 | 502;
      body: { error: string };
    };

async function persistRefreshedCodexBundle(
  userId: string,
  bundle: CodexVaultBundle,
  vaultKeyId: string | null,
  deps: LiteCodexAuthDeps,
): Promise<void> {
  try {
    await deps.saveBundle(userId, bundle, vaultKeyId, { updateOnly: true });
  } catch (firstErr) {
    try {
      await deps.saveBundle(userId, bundle, null, { updateOnly: true });
    } catch (retryErr) {
      log.error("Failed to persist refreshed ChatGPT Codex bundle", retryErr, {
        source: "lite_codex_auth",
        userId,
        firstError: firstErr instanceof Error ? firstErr.message : String(firstErr),
      });
    }
  }
}

export async function refreshUserCodexBundleSingleflight(
  userId: string,
  staleBundle: CodexVaultBundle,
  vaultKeyId: string | null,
  deps: LiteCodexAuthDeps,
): Promise<RefreshCodexResult> {
  const existingFlight = inFlightCodexRefreshes.get(userId);
  if (existingFlight) return existingFlight;

  const flight = (async (): Promise<RefreshCodexResult> => {
    const reloaded = await deps.loadBundle(userId).catch(() => ({
      bundle: null,
      encryptedKey: null,
      vaultKeyId: null,
    }));
    if (
      reloaded.bundle &&
      reloaded.bundle.accessToken !== staleBundle.accessToken &&
      !isJwtExpiringSoon(reloaded.bundle.accessToken, deps.now().getTime())
    ) {
      return { status: "ok", bundle: reloaded.bundle };
    }
    const sourceBundle = reloaded.bundle ?? staleBundle;
    const activeVaultKeyId = reloaded.vaultKeyId ?? vaultKeyId;
    const refreshed = await refreshCodexVaultBundle(sourceBundle, {
      fetchFn: deps.fetchFn,
      now: deps.now,
    });
    if (refreshed.status !== "ok") {
      const afterRace = await deps.loadBundle(userId).catch(() => ({
        bundle: null,
        encryptedKey: null,
        vaultKeyId: null,
      }));
      if (
        afterRace.bundle &&
        afterRace.bundle.accessToken !== sourceBundle.accessToken &&
        !isJwtExpiringSoon(afterRace.bundle.accessToken, deps.now().getTime())
      ) {
        return { status: "ok", bundle: afterRace.bundle };
      }
      return refreshed;
    }
    await persistRefreshedCodexBundle(userId, refreshed.bundle, activeVaultKeyId, deps);
    return refreshed;
  })().finally(() => {
    if (inFlightCodexRefreshes.get(userId) === flight) {
      inFlightCodexRefreshes.delete(userId);
    }
  });

  inFlightCodexRefreshes.set(userId, flight);
  return flight;
}

export type ResolvedCodexBundle =
  | { status: "missing" }
  | { status: "expired" }
  | { status: "transient_error" }
  | { status: "ready"; bundle: CodexVaultBundle };

export async function ensureFreshCodexVaultBundle(
  userId: string,
  loaded: { bundle: CodexVaultBundle | null; vaultKeyId: string | null },
  overrides: Partial<LiteCodexAuthDeps> = {},
): Promise<ResolvedCodexBundle> {
  if (!loaded.bundle) return { status: "missing" };
  const deps = defaultDeps(overrides);
  if (!isJwtExpiringSoon(loaded.bundle.accessToken, deps.now().getTime())) {
    return { status: "ready", bundle: loaded.bundle };
  }
  const refreshed = await refreshUserCodexBundleSingleflight(
    userId,
    loaded.bundle,
    loaded.vaultKeyId,
    deps,
  );
  if (refreshed.status === "expired") return { status: "expired" };
  if (refreshed.status === "transient_error") return { status: "transient_error" };
  return { status: "ready", bundle: refreshed.bundle };
}

export async function runLiteCodexInference(
  input: LiteCodexInferenceInput,
  overrides: Partial<LiteCodexAuthDeps> = {},
): Promise<LiteCodexInferenceResult> {
  const deps = defaultDeps(overrides);
  const loaded = await deps.loadBundle(input.userId).catch(() => ({
    bundle: null,
    encryptedKey: null,
    vaultKeyId: null,
  }));
  const resolved = await ensureFreshCodexVaultBundle(input.userId, loaded, deps);
  if (resolved.status === "missing") {
    return { ok: false, status: 401, body: { error: "codex_auth_required" } };
  }
  if (resolved.status === "expired") {
    return { ok: false, status: 401, body: { error: "codex_reauth_required" } };
  }
  if (resolved.status === "transient_error") {
    return { ok: false, status: 502, body: { error: "codex_reply_failed" } };
  }
  let bundle = resolved.bundle;

  const model = normalizeCodexModelId(input.model);

  const { instructions, input: responsesInput } = convertChatMessagesToResponsesInput(
    input.messages,
  );
  const responsesTools = convertToolsToResponsesTools(input.tools);
  const requestBody = JSON.stringify({
    model,
    instructions,
    input: responsesInput,
    ...(responsesTools
      ? { tools: responsesTools, tool_choice: input.toolChoice ?? "auto" }
      : {}),
    stream: true,
    store: false,
  });

  const executeAttempt = async (activeBundle: CodexVaultBundle) => {
    const accountId = extractChatGptAccountId(activeBundle.accessToken);
    const headers: Record<string, string> = {
      authorization: `Bearer ${activeBundle.accessToken}`,
      "content-type": "application/json",
      accept: "text/event-stream",
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
      "user-agent": CODEX_USER_AGENT,
    };
    if (accountId) headers["chatgpt-account-id"] = accountId;

    const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    const requestSignal = input.signal
      ? AbortSignal.any([timeoutSignal, input.signal])
      : timeoutSignal;

    return deps.fetchFn(CODEX_RESPONSES_URL, {
      method: "POST",
      headers,
      body: requestBody,
      redirect: "error",
      signal: requestSignal,
    });
  };

  try {
    let response = await executeAttempt(bundle);
    if (response.status === 401 && bundle.refreshToken) {
      await response.body?.cancel().catch(() => {});
      const refreshed = await refreshUserCodexBundleSingleflight(
        input.userId,
        bundle,
        loaded.vaultKeyId,
        deps,
      );
      if (refreshed.status === "expired") {
        return { ok: false, status: 401, body: { error: "codex_reauth_required" } };
      }
      if (refreshed.status === "transient_error") {
        return { ok: false, status: 502, body: { error: "codex_reply_failed" } };
      }
      bundle = refreshed.bundle;
      response = await executeAttempt(bundle);
    }

    if (!response.ok) {
      const upstreamError = await extractSafeUpstreamErrorCode(response);
      log.warn("ChatGPT Codex responses request rejected", {
        source: "lite_codex_inference",
        userId: input.userId,
        model,
        status: response.status,
        ...(upstreamError ? { upstreamError } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        return { ok: false, status: 401, body: { error: "codex_reauth_required" } };
      }
      if (response.status === 429) {
        return { ok: false, status: 429, body: { error: "codex_rate_limited" } };
      }
      return { ok: false, status: 502, body: { error: "codex_reply_failed" } };
    }

    const parsed = input.onDelta
      ? await readCodexResponsesStream(response, model, input.onDelta, input.signal)
      : await (async () => {
          const { text, truncated } = await readBoundedText(response, MAX_CODEX_RESPONSE_BYTES);
          if (truncated) return { ok: false as const, error: "response_too_large" };
          return parseCodexResponsesBody(text, response.headers.get("content-type") ?? "", model);
        })();
    if (!parsed.ok) {
      if (parsed.error === "stream_aborted") {
        return { ok: false, status: 502, body: { error: "codex_reply_failed" } };
      }
      log.warn("ChatGPT Codex responses body parse failed", {
        source: "lite_codex_inference",
        userId: input.userId,
        model,
        parseError: parsed.error,
      });
      return { ok: false, status: 502, body: { error: "codex_reply_failed" } };
    }

    return {
      ok: true,
      status: 200,
      body: {
        model: parsed.model,
        choices: [
          {
            message: {
              role: "assistant",
              content: parsed.content,
              ...(parsed.toolCalls.length > 0 ? { tool_calls: parsed.toolCalls } : {}),
            },
          },
        ],
        ...(parsed.usage ? { usage: parsed.usage } : {}),
        billing: {
          source: "chatgpt_codex",
          model: parsed.model,
          costMicroUsd: 0,
        },
      },
    };
  } catch (error) {
    log.warn(
      "ChatGPT Codex inference failed",
      { source: "lite_codex_inference", userId: input.userId, model },
      error,
    );
    return { ok: false, status: 502, body: { error: "codex_reply_failed" } };
  }
}
