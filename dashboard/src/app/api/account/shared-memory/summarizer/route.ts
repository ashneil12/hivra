export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  EMBEDDING_MODEL_PRESETS,
  generateTextEmbedding,
  isEmbeddingLoopbackUrl,
  reindexOrgBrainEmbeddings,
  validateEmbeddingBaseUrl,
} from "@/lib/agent-network/brain-embeddings";
import {
  getOrgBrainEmbeddingSecretConfig,
  getOrgBrainSummarizerSecretConfig,
  setOrgBrainEmbeddingConfig,
  setOrgBrainSummarizerConfig,
} from "@/lib/agent-network/brain-store";
import {
  isLoopbackUrl,
  summarizeMergedEpisodeWithLlm,
  SUMMARIZER_MODEL_PRESETS,
  upgradeUnsummarizedParentEpisodes,
  validateSummarizerBaseUrl,
} from "@/lib/agent-network/brain-summarizer";
import type {
  BrainEmbeddingProvider,
  BrainSummarizerProvider,
} from "@/lib/agent-network/brain-types";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { supabaseAdmin } from "@/lib/supabase";

const VALID_PROVIDERS = new Set<BrainSummarizerProvider>([
  "off",
  "local_cli",
  "openrouter",
  "openai_compatible",
  "anthropic",
]);

const VALID_EMBEDDING_PROVIDERS = new Set<BrainEmbeddingProvider>([
  "local",
  "openrouter",
  "openai_compatible",
]);

async function resolvePersonalOrgId(userId: string): Promise<string | null> {
  if (!supabaseAdmin) return null;
  const { data, error } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", userId)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to look up personal organization: ${error.message}`);
  }
  return typeof data?.id === "string" ? data.id : null;
}

async function handleGET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const orgId = await resolvePersonalOrgId(userId);
    const allowLoopback = isLocalAuthMode();
    if (!orgId) {
      return apiSuccess({
        summarizer: {
          provider: "local_cli" as BrainSummarizerProvider,
          model: "auto",
          baseUrl: null,
          hasApiKey: false,
          updatedAt: null,
        },
        embedding: {
          provider: "local" as BrainEmbeddingProvider,
          model: null,
          baseUrl: null,
          hasApiKey: false,
          updatedAt: null,
        },
        presets: SUMMARIZER_MODEL_PRESETS,
        embeddingPresets: EMBEDDING_MODEL_PRESETS,
        allowLoopback,
      });
    }

    const [secretRec, embRec] = await Promise.all([
      getOrgBrainSummarizerSecretConfig(supabaseAdmin, orgId),
      getOrgBrainEmbeddingSecretConfig(supabaseAdmin, orgId),
    ]);
    return apiSuccess({
      summarizer: {
        provider: secretRec.provider,
        model: secretRec.model,
        baseUrl: secretRec.baseUrl,
        hasApiKey: secretRec.hasApiKey,
        updatedAt: secretRec.updatedAt,
      },
      embedding: {
        provider: embRec.provider,
        model: embRec.model,
        baseUrl: embRec.baseUrl,
        hasApiKey: embRec.hasApiKey,
        updatedAt: embRec.updatedAt,
      },
      presets: SUMMARIZER_MODEL_PRESETS,
      embeddingPresets: EMBEDDING_MODEL_PRESETS,
      allowLoopback,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

async function handlePOST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Invalid JSON body", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError("Request body must be a JSON object", 400);
    }

    const orgId = await resolvePersonalOrgId(userId);
    if (!orgId) {
      return apiError("Enable Shared Memory before configuring a summarizer.", 404);
    }

    const record = body as Record<string, unknown>;
    const action = typeof record.action === "string" ? record.action : "save";
    const allowLoopback = isLocalAuthMode();

    if (action === "upgrade_tree") {
      const result = await upgradeUnsummarizedParentEpisodes(supabaseAdmin, orgId, {
        maxNodes: 10,
        allowLoopback,
      });
      return apiSuccess({ action, ...result });
    }

    if (action === "reindex_embeddings") {
      const result = await reindexOrgBrainEmbeddings(supabaseAdmin, orgId, {
        maxPages: 50,
        allowLoopback,
      });
      return apiSuccess({ action, ...result });
    }

    if (action === "save_embedding" || action === "test_embedding") {
      const rawEmbProvider =
        typeof record.provider === "string" ? record.provider.trim().toLowerCase() : "local";
      if (!VALID_EMBEDDING_PROVIDERS.has(rawEmbProvider as BrainEmbeddingProvider)) {
        return apiError("Invalid embedding provider", 400);
      }
      const embProvider = rawEmbProvider as BrainEmbeddingProvider;
      const embModel = typeof record.model === "string" ? record.model.trim().slice(0, 160) : "";
      const rawEmbBaseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
      const rawEmbApiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : "";
      const clearEmbKey = record.clearApiKey === true;

      let normalizedEmbBaseUrl: string | null = null;
      if (embProvider === "openai_compatible") {
        const urlCheck = validateEmbeddingBaseUrl(rawEmbBaseUrl, { allowLoopback });
        if (!urlCheck.ok) return apiError(urlCheck.error, 400);
        normalizedEmbBaseUrl = urlCheck.normalized;
      }

      if (action === "save_embedding") {
        if (embProvider !== "local" && !embModel) {
          return apiError("Choose or enter an embedding model ID.", 400);
        }
        const apiKeyEncrypted =
          embProvider !== "local" && !clearEmbKey && rawEmbApiKey ? encryptSecret(rawEmbApiKey) : null;
        const saved = await setOrgBrainEmbeddingConfig(supabaseAdmin, {
          orgId,
          provider: embProvider,
          model: embProvider === "local" ? null : embModel,
          baseUrl: embProvider === "openai_compatible" ? normalizedEmbBaseUrl : null,
          apiKeyEncrypted,
          clearApiKey: clearEmbKey,
          actorUserId: userId,
        });
        return apiSuccess({ action, embedding: saved });
      }

      // action === "test_embedding"
      const startedAt = Date.now();
      if (embProvider === "local") {
        const local = await generateTextEmbedding("Shared memory hybrid search connectivity check.");
        return apiSuccess({
          action,
          ok: true,
          provider: embProvider,
          model: local.model,
          dimensions: local.vector.length,
          latencyMs: Date.now() - startedAt,
        });
      }
      if (!embModel) {
        return apiError("Model ID is required to test embeddings.", 400);
      }
      let effectiveKey: string | null = rawEmbApiKey || null;
      if (!effectiveKey && !clearEmbKey) {
        const stored = await getOrgBrainEmbeddingSecretConfig(supabaseAdmin, orgId);
        const matchesStoredTarget =
          stored.provider === embProvider &&
          (embProvider !== "openai_compatible" || stored.baseUrl === normalizedEmbBaseUrl);
        if (stored.apiKeyEncrypted && matchesStoredTarget) {
          effectiveKey = decryptSecret(stored.apiKeyEncrypted);
        }
      }
      const loopback =
        embProvider === "openai_compatible" &&
        Boolean(normalizedEmbBaseUrl && isEmbeddingLoopbackUrl(normalizedEmbBaseUrl));
      if (!effectiveKey && !loopback) {
        return apiError("Provide or save an API key before testing this embedding provider.", 400);
      }
      let resEmb: { model: string; vector: number[] };
      try {
        resEmb = await generateTextEmbedding("Shared memory hybrid search connectivity check.", {
          provider: embProvider,
          model: embModel,
          baseUrl: normalizedEmbBaseUrl,
          apiKey: effectiveKey,
          allowLoopback,
          timeoutMs: 8_000,
          strict: true,
        });
      } catch (embErr) {
        return apiError(
          embErr instanceof Error ? embErr.message : "Embedding provider connectivity check failed.",
          502,
        );
      }
      return apiSuccess({
        action,
        ok: true,
        provider: embProvider,
        model: resEmb.model,
        dimensions: resEmb.vector.length,
        latencyMs: Date.now() - startedAt,
      });
    }

    const rawProvider = typeof record.provider === "string" ? record.provider.trim().toLowerCase() : "off";
    if (!VALID_PROVIDERS.has(rawProvider as BrainSummarizerProvider)) {
      return apiError("Invalid summarizer provider", 400);
    }
    const provider = rawProvider as BrainSummarizerProvider;
    const model = typeof record.model === "string" ? record.model.trim().slice(0, 160) : "";
    const rawBaseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
    const rawApiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : "";
    const clearApiKey = record.clearApiKey === true;

    let normalizedBaseUrl: string | null = null;
    if (provider === "openai_compatible") {
      const urlCheck = validateSummarizerBaseUrl(rawBaseUrl, { allowLoopback });
      if (!urlCheck.ok) {
        return apiError(urlCheck.error, 400);
      }
      normalizedBaseUrl = urlCheck.normalized;
    }

    if (action === "save") {
      const effectiveModel = provider === "local_cli" ? (model || "auto") : model;
      if (provider !== "off" && !effectiveModel) {
        return apiError("Choose or enter a model ID when enabling a summarizer.", 400);
      }

      const apiKeyEncrypted =
        provider !== "local_cli" && !clearApiKey && rawApiKey ? encryptSecret(rawApiKey) : null;

      const saved = await setOrgBrainSummarizerConfig(supabaseAdmin, {
        orgId,
        provider,
        model: provider === "off" ? null : effectiveModel,
        baseUrl: provider === "openai_compatible" ? normalizedBaseUrl : null,
        apiKeyEncrypted,
        clearApiKey: provider === "local_cli" ? clearApiKey : clearApiKey,
        actorUserId: userId,
      });

      return apiSuccess({
        action: "save",
        summarizer: saved,
      });
    }

    if (action === "test") {
      if (provider === "off") {
        return apiError("Select a provider and model to test.", 400);
      }
      if (provider === "local_cli") {
        const pref = model || "auto";
        return apiSuccess({
          action: "test",
          ok: true,
          provider,
          model: pref,
          preview:
            "Local CLI Subscription mode ready (" +
            pref +
            "). Background compression runs directly on your connected Claude Code or Codex box using your existing login — no API key required.",
          latencyMs: 0,
        });
      }
      if (!model) {
        return apiError("Model ID is required to test.", 400);
      }

      let effectiveKey: string | null = rawApiKey || null;
      if (!effectiveKey && !clearApiKey) {
        const stored = await getOrgBrainSummarizerSecretConfig(supabaseAdmin, orgId);
        const matchesStoredTarget =
          stored.provider === provider &&
          (provider !== "openai_compatible" || stored.baseUrl === normalizedBaseUrl);
        if (stored.apiKeyEncrypted && matchesStoredTarget) {
          effectiveKey = decryptSecret(stored.apiKeyEncrypted);
        }
      }

      const loopback =
        provider === "openai_compatible" &&
        Boolean(normalizedBaseUrl && isLoopbackUrl(normalizedBaseUrl));
      if (!effectiveKey && !loopback) {
        return apiError("Provide or save an API key before testing this provider.", 400);
      }

      const startedAt = Date.now();
      const preview = await summarizeMergedEpisodeWithLlm(
        {
          provider,
          model,
          baseUrl: normalizedBaseUrl,
          apiKey: effectiveKey,
        },
        {
          child1Summary: "Fixed capability bearer auth bypass in middleware matcher",
          child2Summary: "Added unit tests and verified live MCP tool calls",
          level: 1,
          tags: ["auto-capture", "test"],
        },
        { timeoutMs: 10_000 }
      );
      const latencyMs = Date.now() - startedAt;
      if (!preview) {
        return apiError("Model returned an empty or filtered summary.", 502);
      }
      return apiSuccess({
        action: "test",
        ok: true,
        provider,
        model,
        preview,
        latencyMs,
      });
    }

    return apiError("Unsupported summarizer action", 400);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function GET() {
  const res = await handleGET();
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest) {
  const res = await handlePOST(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
