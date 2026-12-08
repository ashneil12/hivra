import { NextRequest } from "next/server";
import { z } from "zod";
import { auth } from "@clerk/nextjs/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";
import { decryptApiKey } from "@/lib/crypto";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { fetchLiveProviderModels, normalizeProviderKey, supportsPublicLiveModelDiscovery } from "@/lib/provider-models";
import { readCachedProviderModels } from "@/lib/services/provider-model-sync";

const BodySchema = z.object({
  provider: z.string().min(1),
  apiKey: z.string().optional(),
  vaultKeyId: z.string().optional(),
  instanceId: z.string().optional(),
});

async function resolveApiKeyForUser(
  userId: string,
  body: z.infer<typeof BodySchema>
): Promise<string | null> {
  if (body.apiKey?.trim()) {
    return body.apiKey.trim();
  }

  if (body.vaultKeyId) {
    if (!supabaseAdmin) {
      throw new Error("Database not configured");
    }

    const { data, error } = await supabaseAdmin
      .from("user_api_keys")
      .select("provider, encrypted_key")
      .eq("id", body.vaultKeyId)
      .eq("user_id", userId)
      .single();

    if (error || !data?.encrypted_key) {
      throw new Error("Vault key not found");
    }
    const norm = (v: string) => (typeof normalizeProviderKey === "function" ? normalizeProviderKey(v) : v.trim().toLowerCase());
    if (typeof data.provider === "string" && data.provider.trim() && norm(data.provider) !== norm(body.provider)) {
      throw new Error("Vault key provider mismatch");
    }

    return decryptApiKey(data.encrypted_key);
  }

  if (body.instanceId) {
    if (!supabaseAdmin) {
      throw new Error("Database not configured");
    }

    const { data, error } = await supabaseAdmin
      .from("hermes_instances")
      .select("provider, api_key_encrypted")
      .eq("id", body.instanceId)
      .eq("user_id", userId)
      .single();

    if (error || !data?.api_key_encrypted) {
      throw new Error("Instance API key not found");
    }
    const norm = (v: string) => (typeof normalizeProviderKey === "function" ? normalizeProviderKey(v) : v.trim().toLowerCase());
    if (typeof data.provider === "string" && data.provider.trim() && norm(data.provider) !== norm(body.provider)) {
      throw new Error("Instance API key provider mismatch");
    }

    return decryptApiKey(data.api_key_encrypted);
  }

  if (supportsPublicLiveModelDiscovery(body.provider)) {
    return null;
  }

  throw new Error("No provider API key available");
}

function buildSafeProviderDiscoveryError(err: unknown): {
  message: string;
  details: Record<string, unknown>;
} {
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (
    rawMessage === "Vault key not found" ||
    rawMessage === "Vault key provider mismatch" ||
    rawMessage === "Instance API key not found" ||
    rawMessage === "Instance API key provider mismatch" ||
    rawMessage === "No provider API key available"
  ) {
    return {
      message: rawMessage,
      details: {
        failureType: "provider_model_lookup_expected_error",
        errorName: err instanceof Error ? err.name : typeof err,
      },
    };
  }

  return {
    message: "Unable to discover provider models.",
    details: {
      failureType: "provider_model_lookup_failed",
      errorName: err instanceof Error ? err.name : typeof err,
    },
  };
}

export async function POST(request: NextRequest) {
  let requestedProvider = "";
  let keyResolved = false;

  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    const limited = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "models_provider_post",
      userId,
      limit: 30,
      windowMs: 60_000,
    });
    if (limited) return limited;

    const bounded = await readBoundedText(request, 16 * 1024);
    if (!bounded.ok) return apiError(bounded.error, bounded.status);
    let json: unknown;
    try {
      json = JSON.parse(bounded.text);
    } catch {
      return apiError("Invalid JSON payload", 400);
    }
    const parsed = BodySchema.safeParse(json);
    if (!parsed.success) return apiError(parsed.error.issues[0]?.message || "Invalid payload", 400);

    requestedProvider = parsed.data.provider;
    const apiKey = await resolveApiKeyForUser(userId, parsed.data);
    keyResolved = true;
    const models = await fetchLiveProviderModels(parsed.data.provider, apiKey);

    return apiSuccess({ models, source: "live" });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "";
    const isExplicitKeyError =
      errMsg === "Vault key not found" ||
      errMsg === "Vault key provider mismatch" ||
      errMsg === "Instance API key not found" ||
      errMsg === "Instance API key provider mismatch";
    if (!isExplicitKeyError && (keyResolved || errMsg === "No provider API key available") && requestedProvider) {
      const cachedModels = await readCachedProviderModels(requestedProvider);
      if (cachedModels) {
        return apiSuccess({ models: cachedModels, source: "cache" });
      }
    }

    const safeError = buildSafeProviderDiscoveryError(err);
    return apiError(safeError.message, 400, safeError.details);
  }
}
