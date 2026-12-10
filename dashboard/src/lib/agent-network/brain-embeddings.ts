// Deterministic local semantic trigram+token embedding (`local-trigram-v1`)
// with optional per-org BYO embedding provider (OpenRouter, trusted
// OpenAI-compatible endpoints, or self-hosted loopback Ollama) and env fallback.

import type { SupabaseClient } from "@supabase/supabase-js";

import { decryptSecret } from "@/lib/crypto";
import { log } from "@/lib/logger";

import {
  getOrgBrainEmbeddingSecretConfig,
  listBrainPages,
  upsertBrainPageEmbedding,
} from "./brain-store";
import type { BrainEmbeddingProvider } from "./brain-types";

const SOURCE = "agent-network-brain-embeddings";

export const EMBEDDING_DIMS = 64;
export const LOCAL_EMBEDDING_MODEL = "local-trigram-v1";
const OPENROUTER_EMBEDDINGS_URL = "https://openrouter.ai/api/v1/embeddings";
const DEFAULT_OPENAI_EMBEDDINGS_BASE = "https://api.openai.com/v1";

export const EMBEDDING_MODEL_PRESETS: Record<
  Exclude<BrainEmbeddingProvider, "local">,
  readonly { id: string; label: string }[]
> = {
  openrouter: [
    { id: "openai/text-embedding-3-small", label: "OpenAI text-embedding-3-small" },
    { id: "qwen/qwen3-embedding-8b", label: "Qwen3 Embedding 8B" },
    { id: "mistralai/mistral-embed", label: "Mistral Embed" },
  ],
  openai_compatible: [
    { id: "text-embedding-3-small", label: "OpenAI text-embedding-3-small" },
    { id: "text-embedding-3-large", label: "OpenAI text-embedding-3-large" },
    { id: "nomic-embed-text", label: "nomic-embed-text (local Ollama)" },
  ],
};

/**
 * Static allowlist of trusted embedding provider base URLs mapped strictly to
 * hardcoded constant /embeddings URLs (prevents SSRF).
 */
export const ALLOWED_EMBEDDING_ENDPOINTS: Readonly<Record<string, string>> = {
  "https://api.openai.com/v1": "https://api.openai.com/v1/embeddings",
  "https://openrouter.ai/api/v1": OPENROUTER_EMBEDDINGS_URL,
  "https://api.together.xyz/v1": "https://api.together.xyz/v1/embeddings",
  "https://api.fireworks.ai/inference/v1": "https://api.fireworks.ai/inference/v1/embeddings",
  "https://api.venice.ai/api/v1": "https://api.venice.ai/api/v1/embeddings",
  "https://api.mistral.ai/v1": "https://api.mistral.ai/v1/embeddings",
  "https://generativelanguage.googleapis.com/v1beta/openai":
    "https://generativelanguage.googleapis.com/v1beta/openai/embeddings",
};

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function isEmbeddingLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function resolveAllowedEmbeddingEndpoint(
  provider: BrainEmbeddingProvider,
  rawBaseUrl: string | null | undefined,
  options: { allowLoopback?: boolean } = {}
): { ok: true; normalizedBaseUrl: string; embeddingsUrl: string; isLoopback: boolean } | { ok: false; error: string } {
  if (provider === "openrouter") {
    return {
      ok: true,
      normalizedBaseUrl: "https://openrouter.ai/api/v1",
      embeddingsUrl: OPENROUTER_EMBEDDINGS_URL,
      isLoopback: false,
    };
  }

  const trimmed = typeof rawBaseUrl === "string" ? rawBaseUrl.trim() : "";
  if (!trimmed) {
    return {
      ok: true,
      normalizedBaseUrl: DEFAULT_OPENAI_EMBEDDINGS_BASE,
      embeddingsUrl: ALLOWED_EMBEDDING_ENDPOINTS[DEFAULT_OPENAI_EMBEDDINGS_BASE],
      isLoopback: false,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Embedding base URL must be a valid URL." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "Embedding base URL cannot contain embedded credentials." };
  }

  const host = parsed.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "127.0.0.1";
  if (loopback) {
    if (!options.allowLoopback) {
      return { ok: false, error: "Loopback embedding URLs are only allowed in self-hosted mode." };
    }
    if (parsed.protocol !== "http:") {
      return { ok: false, error: "Self-hosted loopback embedding URL must use http://." };
    }
    const portNum = parsed.port ? Number.parseInt(parsed.port, 10) : 11434;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: "Loopback embedding port must be between 1 and 65535." };
    }
    const safePort = String(portNum);
    return {
      ok: true,
      normalizedBaseUrl: "http://127.0.0.1:" + safePort + "/v1",
      embeddingsUrl: "http://127.0.0.1:" + safePort + "/v1/embeddings",
      isLoopback: true,
    };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Remote embedding base URL must use https://." };
  }

  const canonicalKey = stripTrailingSlashes(
    "https://" + host + (parsed.port ? ":" + parsed.port : "") + parsed.pathname
  );
  const allowedEndpoint = Object.prototype.hasOwnProperty.call(
    ALLOWED_EMBEDDING_ENDPOINTS,
    canonicalKey
  )
    ? ALLOWED_EMBEDDING_ENDPOINTS[canonicalKey]
    : undefined;

  if (!allowedEndpoint) {
    return {
      ok: false,
      error:
        "Unsupported remote embedding URL. Use OpenAI, OpenRouter, Together, Fireworks, Venice, Mistral, Gemini OpenAI-compatible, or local Ollama in self-hosted mode.",
    };
  }

  return {
    ok: true,
    normalizedBaseUrl: canonicalKey,
    embeddingsUrl: allowedEndpoint,
    isLoopback: false,
  };
}

export function validateEmbeddingBaseUrl(
  rawUrl: string | null | undefined,
  options: { allowLoopback?: boolean } = {}
): { ok: true; normalized: string } | { ok: false; error: string } {
  const resolved = resolveAllowedEmbeddingEndpoint("openai_compatible", rawUrl, options);
  if (!resolved.ok) return resolved;
  return { ok: true, normalized: resolved.normalizedBaseUrl };
}

export interface EmbeddingRuntimeOverride {
  provider: BrainEmbeddingProvider;
  model: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  strict?: boolean;
}

function fnv1aHash(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function l2Normalize(vec: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    normSq += vec[i] * vec[i];
  }
  if (normSq <= 0) return vec;
  const inv = 1 / Math.sqrt(normSq);
  return vec.map((v) => Math.round(v * inv * 1e6) / 1e6);
}

function computeLocalTrigramEmbedding(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMS).fill(0);
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s/_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return vec;

  const tokens = normalized.split(" ").filter((t) => t.length >= 2);
  for (const token of tokens) {
    const tokHash = fnv1aHash(`tok:${token}`);
    const tokIdx = tokHash % EMBEDDING_DIMS;
    const tokSign = (tokHash & 1) === 0 ? 1 : -1;
    vec[tokIdx] += tokSign * 2.0;

    const tokHash2 = fnv1aHash(`tok2:${token}`, 0x811c9dc5 ^ 0x9e3779b9);
    const tokIdx2 = tokHash2 % EMBEDDING_DIMS;
    const tokSign2 = (tokHash2 & 1) === 0 ? 1 : -1;
    vec[tokIdx2] += tokSign2 * 1.0;

    const padded = `^${token}$`;
    for (let i = 0; i <= padded.length - 3; i += 1) {
      const tri = padded.slice(i, i + 3);
      const triHash = fnv1aHash(`tri:${tri}`);
      const triIdx = triHash % EMBEDDING_DIMS;
      const triSign = (triHash & 1) === 0 ? 1 : -1;
      vec[triIdx] += triSign * 0.5;
    }
  }

  return l2Normalize(vec);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = Number.isFinite(a[i]) ? a[i] : 0;
    const bv = Number.isFinite(b[i]) ? b[i] : 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function fetchRemoteEmbedding(
  endpointUrl: string,
  model: string,
  input: string,
  opts: { apiKey?: string | null; isOpenRouter?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<{ model: string; vector: number[] } | null> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
    if (opts.isOpenRouter) {
      headers["HTTP-Referer"] = "https://hivra.cloud";
      headers["X-Title"] = "Hivra Shared Memory";
    }
    const res = await fetchImpl(endpointUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, input: input.slice(0, 8000) }),
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const json = (await res.json()) as {
      model?: string;
      data?: Array<{ embedding?: number[] }>;
    };
    const embedding = json?.data?.[0]?.embedding;
    if (
      Array.isArray(embedding) &&
      embedding.length > 0 &&
      embedding.length <= 4096 &&
      embedding.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      return {
        model: typeof json.model === "string" && json.model ? json.model : model,
        vector: l2Normalize(embedding),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function generateTextEmbedding(
  text: string,
  override?: EmbeddingRuntimeOverride | null
): Promise<{ model: string; vector: number[] }> {
  const input = typeof text === "string" ? text.trim() : "";

  if (override && override.provider !== "local" && override.model.trim() && input.length > 0) {
    const resolved = resolveAllowedEmbeddingEndpoint(override.provider, override.baseUrl, {
      allowLoopback: override.allowLoopback,
    });
    if (resolved.ok && (override.apiKey || resolved.isLoopback)) {
      const remote = await fetchRemoteEmbedding(resolved.embeddingsUrl, override.model.trim(), input, {
        apiKey: override.apiKey,
        isOpenRouter: override.provider === "openrouter",
        fetchImpl: override.fetchImpl,
        timeoutMs: override.timeoutMs,
      });
      if (remote) return remote;
      if (override.strict) {
        throw new Error(`Embedding provider "${override.provider}" failed to return a valid embedding vector.`);
      }
    } else if (override.strict) {
      throw new Error(resolved.ok ? "Embedding provider requires an API key." : resolved.error);
    }
  }

  const apiKey = process.env.HIVRA_BRAIN_EMBEDDING_API_KEY?.trim();
  const apiUrl = process.env.HIVRA_BRAIN_EMBEDDING_URL?.trim();
  const remoteModel = process.env.HIVRA_BRAIN_EMBEDDING_MODEL?.trim() || "text-embedding-3-small";

  if (!override && apiKey && apiUrl && input.length > 0) {
    const baseCandidate = stripTrailingSlashes(apiUrl).replace(/\/embeddings$/i, "");
    const resolvedEnv = resolveAllowedEmbeddingEndpoint("openai_compatible", baseCandidate, {
      allowLoopback: process.env.HIVRA_AUTH_MODE === "local",
    });
    if (resolvedEnv.ok) {
      const remote = await fetchRemoteEmbedding(resolvedEnv.embeddingsUrl, remoteModel, input, { apiKey, timeoutMs: 4000 });
      if (remote) return remote;
    }
  }

  return {
    model: LOCAL_EMBEDDING_MODEL,
    vector: computeLocalTrigramEmbedding(input),
  };
}

export async function resolveOrgEmbeddingRuntimeConfig(
  db: SupabaseClient,
  orgId: string,
  options: { allowLoopback?: boolean } = {}
): Promise<EmbeddingRuntimeOverride | null> {
  const rec = await getOrgBrainEmbeddingSecretConfig(db, orgId);
  if (rec.provider === "local" || !rec.model) return null;

  let apiKey: string | null = null;
  if (rec.apiKeyEncrypted) {
    try {
      apiKey = decryptSecret(rec.apiKeyEncrypted);
    } catch {
      log.warn("Failed to decrypt org embedding key", { source: SOURCE, orgId });
      return null;
    }
  }

  const resolved = resolveAllowedEmbeddingEndpoint(rec.provider, rec.baseUrl, options);
  if (!resolved.ok) return null;
  if (!apiKey && !resolved.isLoopback) return null;

  return {
    provider: rec.provider,
    model: rec.model,
    baseUrl: resolved.normalizedBaseUrl,
    apiKey,
    allowLoopback: options.allowLoopback,
  };
}

export async function reindexOrgBrainEmbeddings(
  db: SupabaseClient,
  orgId: string,
  options: { allowLoopback?: boolean; maxPages?: number; fetchImpl?: typeof fetch } = {}
): Promise<{ reindexedCount: number; scannedCount: number; model: string }> {
  const override = await resolveOrgEmbeddingRuntimeConfig(db, orgId, {
    allowLoopback: options.allowLoopback,
  }).catch(() => null);

  const sources = ["org"];
  try {
    const { data: principals } = await db
      .from("hivra_principals")
      .select("id")
      .eq("org_id", orgId);
    if (Array.isArray(principals)) {
      for (const p of principals as Array<{ id?: string }>) {
        if (typeof p?.id === "string" && p.id) {
          sources.push(`agent/${p.id}`);
        }
      }
    }
  } catch {
    // Fall back to org source if principal lookup is unavailable.
  }

  const pages = await listBrainPages(db, {
    orgId,
    sources,
    includeArchived: false,
    limit: Math.max(1, Math.min(options.maxPages ?? 50, 200)),
  });

  let reindexedCount = 0;
  let lastModel = override?.model || LOCAL_EMBEDDING_MODEL;

  for (const page of pages) {
    try {
      const emb = await generateTextEmbedding(
        `${page.title}\n${page.bodyMd}`,
        override ? { ...override, fetchImpl: options.fetchImpl } : null
      );
      lastModel = emb.model;
      await upsertBrainPageEmbedding(db, {
        orgId,
        pageId: page.id,
        model: emb.model,
        embedding: emb.vector,
      });
      reindexedCount += 1;
    } catch {
      // Best-effort per page.
    }
  }

  return { reindexedCount, scannedCount: pages.length, model: lastModel };
}
