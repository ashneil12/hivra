export const runtime = "nodejs";
import { readBoundedText } from "@/lib/mcp/bounded-body";
export const dynamic = "force-dynamic";
// A model reply can take a while; the Worker itself gives up after 60 s per model.
export const maxDuration = 120;

import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

import { resolveUserSharedMemoryBackend } from "@/lib/agent-network/lite-brain-bridge";
import { enforceAuthenticatedRouteRateLimit, RATE_LIMIT_PRESETS } from "@/lib/authenticated-rate-limit";
import { isCanonicalGitCanaryDeployment } from "@/lib/hivra/canonical-git-canary";
import { readCanaryLiteManagedQaConfig, readCanaryLiteQaConfig } from "@/lib/lite-agents/canary-qa";
import {
  getByokProviderPreset,
  inferByokPresetFromBaseUrl,
  listOwnerByokVaultKeys,
  readOwnerByokVaultKey,
  upsertOwnerByokVaultKey,
} from "@/lib/lite-agents/byok-providers";
import { callLiteWorker, callLiteWorkerStream, liteWorkerConfig } from "@/lib/lite-agents/client";
import { validateProviderKeyShape } from "@/lib/provider-key-shape";
import { ensureLiteCloudSandbox } from "@/lib/lite-agents/compute-bridge";
import { listLiteComputeTargets } from "@/lib/lite-agents/compute-targets";
import { resolveLiteAgentEntitlement } from "@/lib/lite-agents/entitlement";
import { isFreeCloudAgentEnabled } from "@/lib/lite-agents/flag";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";

/**
 * The browser's only way to the Lite agent Worker. It signs each allow-listed
 * call as the signed-in user, so the Worker never sees a browser and one
 * account can never name another. Access is gated before forwarding.
 */
const MAX_BODY_BYTES = 32 * 1024;
const MAX_AVATAR_PATCH_BYTES = 160 * 1024;
const MAX_MESSAGE_BODY_BYTES = 2 * 1024 * 1024;

type Context = { params: Promise<{ path?: string[] }> };

async function handle(request: Request, context: Context, method: "GET" | "POST" | "PATCH" | "DELETE") {
  const canary = isCanonicalGitCanaryDeployment();
  const workerEnvConfig = liteWorkerConfig();
  const holderOpenOnCanary =
    canary &&
    isFreeCloudAgentEnabled() &&
    process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT === "1" &&
    workerEnvConfig !== null;
  const qaMode = canary && !holderOpenOnCanary;
  const enabled = !qaMode && isFreeCloudAgentEnabled();
  const hidden = () => NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!enabled && !qaMode) return hidden();

  const { userId } = await auth();
  if (!userId) return enabled ? NextResponse.json({ error: "unauthorized" }, { status: 401 }) : hidden();

  const { path = [] } = await context.params;
  const workerPath = `/v1/${path.map((part) => encodeURIComponent(part)).join("/")}`;
  const managed = method === "POST" && workerPath.endsWith("/managed-messages");
  const ownKey = method === "POST" && workerPath.endsWith("/own-key-messages");
  const legacyMessage = method === "POST" && workerPath.endsWith("/messages");
  if ((managed || ownKey) && !qaMode) return hidden();
  const qa = qaMode ? await (managed ? readCanaryLiteManagedQaConfig(userId) : readCanaryLiteQaConfig(userId)) : null;
  if (ownKey && !qa?.explicitInference) return hidden();
  if (legacyMessage && qa?.explicitInference) return NextResponse.json({ error: "inference_selection_required" }, { status: 400 });
  const config = qaMode ? qa : workerEnvConfig;
  if (!config) return enabled ? NextResponse.json({ error: "not_configured" }, { status: 503 }) : hidden();

  const requireEntitlement = !qaMode && process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT === "1";
  const entitlement = requireEntitlement ? await resolveLiteAgentEntitlement(userId) : null;
  if (entitlement && !entitlement.allowed) {
    return NextResponse.json({ error: "holder_or_plan_required" }, { status: 403 });
  }

  const isMessage = managed || ownKey || legacyMessage;
  const isEnsureSandbox = method === "POST" && workerPath === "/v1/ensure-sandbox";

  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: isEnsureSandbox
      ? "lite_agent_ensure_sandbox"
      : isMessage
        ? "lite_agent_message"
        : method === "GET"
          ? "lite_agent_read"
          : "lite_agent_write",
    userId,
    ...(isEnsureSandbox
      ? { limit: 3, windowMs: 60_000 }
      : isMessage
        ? { limit: 20, windowMs: 60_000 }
        : method === "GET"
          ? RATE_LIMIT_PRESETS.messageWrite
          : RATE_LIMIT_PRESETS.settingsWrite),
  });
  if (limited) return limited;

  const isAgentMutation =
    (method === "PATCH" && /^\/v1\/agents\/[^/]+$/.test(workerPath)) ||
    (method === "POST" && workerPath === "/v1/agents");
  const bodyLimit = isMessage
    ? MAX_MESSAGE_BODY_BYTES
    : isAgentMutation
      ? MAX_AVATAR_PATCH_BYTES
      : MAX_BODY_BYTES;

  let body: unknown;
  if (method === "POST" || method === "PATCH") {
    const bounded = await readBoundedText(request, bodyLimit);
    if (!bounded.ok) {
      return NextResponse.json({ error: bounded.status === 413 ? "body_too_large" : "invalid_json" }, { status: bounded.status });
    }
    try {
      body = bounded.text ? JSON.parse(bounded.text) : {};
    } catch {
      return NextResponse.json({ error: "invalid_json" }, { status: 400 });
    }
  }

  if (method === "POST" && workerPath === "/v1/ensure-sandbox") {
    const agentName =
      body && typeof body === "object" && !Array.isArray(body) && typeof (body as Record<string, unknown>).agentName === "string"
        ? ((body as Record<string, unknown>).agentName as string)
        : undefined;
    const ensured = await ensureLiteCloudSandbox(userId, agentName);
    return NextResponse.json(ensured, {
      status: ensured.ok ? 200 : ensured.status,
      headers: { "cache-control": "no-store" },
    });
  }

  if (body && typeof body === "object" && !Array.isArray(body)) {
    const sanitizedBody = { ...(body as Record<string, unknown>) };
    delete sanitizedBody.maxAgents;
    delete sanitizedBody.dailyCronLimit;
    delete sanitizedBody.maxActiveWatches;
    delete sanitizedBody.minWatchIntervalMinutes;

    if (
      method === "PATCH" &&
      /^\/v1\/agents\/[^/]+$/.test(workerPath) &&
      sanitizedBody.ownKey &&
      typeof sanitizedBody.ownKey === "object" &&
      !Array.isArray(sanitizedBody.ownKey)
    ) {
      const ownKeyPatch = { ...(sanitizedBody.ownKey as Record<string, unknown>) };
      const saveToVault = ownKeyPatch.saveToVault === true;
      delete ownKeyPatch.saveToVault;
      const hasApiKey = typeof ownKeyPatch.apiKey === "string" && ownKeyPatch.apiKey.trim().length > 0;
      const rawVaultKeyId =
        typeof ownKeyPatch.vaultKeyId === "string" && ownKeyPatch.vaultKeyId.trim()
          ? ownKeyPatch.vaultKeyId.trim()
          : null;

      if (rawVaultKeyId && !hasApiKey) {
        const saved = await readOwnerByokVaultKey(userId, rawVaultKeyId);
        if (!saved.ok) {
          return NextResponse.json({ error: saved.code, detail: saved.error }, { status: saved.status });
        }
        const preset = getByokProviderPreset(saved.key.providerId);
        if (!preset || preset.id === "custom") {
          return NextResponse.json({ error: "own_key_provider_invalid" }, { status: 400 });
        }
        Object.assign(ownKeyPatch, {
          providerId: preset.id,
          wire: preset.wire,
          baseUrl: preset.baseUrl,
          apiKey: saved.key.headerValue,
          vaultKeyId: saved.key.id,
        });
        if (typeof ownKeyPatch.model !== "string" || !ownKeyPatch.model.trim()) {
          ownKeyPatch.model = preset.defaultModel;
        }
      } else if (hasApiKey) {
        // Never allow client-supplied vaultKeyId to ride along on a pasted key.
        delete ownKeyPatch.vaultKeyId;
        const rawBaseUrl = typeof ownKeyPatch.baseUrl === "string" ? ownKeyPatch.baseUrl : "";
        const explicitPreset = getByokProviderPreset(ownKeyPatch.providerId);
        const preset =
          explicitPreset && explicitPreset.id !== "custom"
            ? explicitPreset
            : (rawBaseUrl ? inferByokPresetFromBaseUrl(rawBaseUrl) : null) ?? explicitPreset;
        const cleanApiKey = (ownKeyPatch.apiKey as string).trim();
        if (preset && preset.id !== "custom") {
          // Lock named presets to their canonical wire & base URL (prevent exfiltration).
          ownKeyPatch.providerId = preset.id;
          ownKeyPatch.wire = preset.wire;
          ownKeyPatch.baseUrl = preset.baseUrl;
          const shapeErr = validateProviderKeyShape(preset.id, cleanApiKey);
          if (shapeErr) {
            return NextResponse.json({ error: "own_key_api_key_invalid", detail: shapeErr.message }, { status: 400 });
          }
          if (saveToVault) {
            const synced = await upsertOwnerByokVaultKey(userId, preset.id, cleanApiKey);
            if (!synced.ok) {
              return NextResponse.json({ error: "vault_unavailable", detail: synced.error }, { status: 503 });
            }
            ownKeyPatch.vaultKeyId = synced.vaultKeyId;
          }
        } else if (saveToVault) {
          return NextResponse.json({ error: "own_key_vault_unsupported_provider", detail: "Saving custom provider keys to the Vault is not supported." }, { status: 400 });
        }
      }
      sanitizedBody.ownKey = ownKeyPatch;
    }

    body = sanitizedBody;
  }

  if (entitlement && method === "POST" && workerPath === "/v1/agents" && body && typeof body === "object" && !Array.isArray(body)) {
    body = { ...(body as Record<string, unknown>), maxAgents: entitlement.maxAgents };
  }
  const watchTierLimits =
    entitlement && (entitlement.tier === "paid" || entitlement.tier === "builder")
      ? { maxActiveWatches: 10, minWatchIntervalMinutes: 60 }
      : { maxActiveWatches: 1, minWatchIntervalMinutes: 1440 };
  const resolvedDailyCronLimit = entitlement ? entitlement.dailyCronQuota : 3;
  if (
    method === "POST" &&
    (workerPath.endsWith("/schedules") || workerPath.endsWith("/run") || workerPath.endsWith("/check")) &&
    body &&
    typeof body === "object" &&
    !Array.isArray(body)
  ) {
    body = { ...(body as Record<string, unknown>), dailyCronLimit: resolvedDailyCronLimit };
  }
  if (
    (method === "POST" || method === "PATCH") &&
    (/^\/v1\/agents\/[^/]+\/watches(?:\/[^/]+)?$/.test(workerPath) || isMessage) &&
    body &&
    typeof body === "object" &&
    !Array.isArray(body)
  ) {
    body = { ...(body as Record<string, unknown>), ...watchTierLimits };
  }

  const wantsMessageStream =
    legacyMessage &&
    ((request.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream") ||
      (body !== null &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        (body as Record<string, unknown>).stream === true));

  try {
    if (wantsMessageStream) {
      const workerRes = await callLiteWorkerStream(
        config,
        userId,
        method,
        workerPath,
        body,
        request.signal,
      );
      const contentType = (
        typeof workerRes.headers?.get === "function" ? (workerRes.headers.get("content-type") ?? "") : ""
      ).toLowerCase();
      if (workerRes.ok && contentType.includes("text/event-stream") && workerRes.body) {
        return new Response(workerRes.body, {
          status: workerRes.status,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store, no-transform",
            "x-accel-buffering": "no",
          },
        });
      }
      let parsed: unknown = null;
      let jsonOk = true;
      try {
        parsed = await workerRes.json();
      } catch {
        jsonOk = false;
        parsed = { error: "bad_worker_response" };
      }
      const responseStatus = workerRes.ok && !jsonOk ? 502 : workerRes.status;
      if (responseStatus >= 500) {
        log.warn("lite agent worker stream error", {
          source: "lite_agent_proxy",
          route: `/api/lite-agents${workerPath.slice(3).replace(/[0-9a-f-]{36}/g, ":id")}`,
          method,
          userId,
          status: responseStatus,
          failureType:
            typeof (parsed as { error?: unknown })?.error === "string"
              ? (parsed as { error: string }).error
              : "worker_error",
        });
      }
      return NextResponse.json(parsed, {
        status: responseStatus,
        headers: { "cache-control": "no-store" },
      });
    }

    const result = await callLiteWorker(config, userId, method, workerPath, body);
    if (result.status >= 500) {
      log.warn("lite agent worker error", {
        source: "lite_agent_proxy",
        route: `/api/lite-agents${workerPath.slice(3).replace(/[0-9a-f-]{36}/g, ":id")}`,
        method,
        userId,
        status: result.status,
        failureType: typeof (result.body as { error?: unknown })?.error === "string" ? (result.body as { error: string }).error : "worker_error",
      });
    }
    let responseBody: unknown =
      entitlement &&
      method === "GET" &&
      workerPath === "/v1/me" &&
      result.status === 200 &&
      result.body &&
      typeof result.body === "object" &&
      !Array.isArray(result.body)
        ? {
            ...(result.body as Record<string, unknown>),
            limits: {
              ...(((result.body as { limits?: Record<string, unknown> }).limits) ?? {}),
              maxAgents: entitlement.maxAgents,
            },
            entitlement,
          }
        : result.body;

    if (
      method === "GET" &&
      /^\/v1\/agents\/[^/]+\/watches$/.test(workerPath) &&
      result.status === 200 &&
      responseBody &&
      typeof responseBody === "object" &&
      !Array.isArray(responseBody)
    ) {
      responseBody = {
        ...(responseBody as Record<string, unknown>),
        limits: {
          maxActive: watchTierLimits.maxActiveWatches,
          minIntervalMinutes: watchTierLimits.minWatchIntervalMinutes,
        },
      };
    }

    if (
      method === "GET" &&
      /^\/v1\/agents\/[^/]+$/.test(workerPath) &&
      result.status === 200 &&
      supabaseAdmin &&
      responseBody &&
      typeof responseBody === "object" &&
      !Array.isArray(responseBody) &&
      "agent" in responseBody &&
      (responseBody as { agent?: unknown }).agent &&
      typeof (responseBody as { agent?: unknown }).agent === "object"
    ) {
      try {
        const agentObj = (responseBody as { agent: Record<string, unknown> }).agent;
        const linkedVaultId =
          typeof agentObj.ownKeyVaultId === "string" && agentObj.ownKeyVaultId ? agentObj.ownKeyVaultId : null;
        const [brainBackend, compute, vaultKeys] = await Promise.all([
          resolveUserSharedMemoryBackend(supabaseAdmin, userId).catch(() => null),
          listLiteComputeTargets(userId).catch(() => null),
          linkedVaultId ? listOwnerByokVaultKeys(userId).catch(() => null) : Promise.resolve(null),
        ]);
        const vaultPatch: Record<string, unknown> = {};
        if (linkedVaultId && Array.isArray(vaultKeys)) {
          const match = vaultKeys.find((vk) => vk.id === linkedVaultId);
          if (!match) {
            vaultPatch.ownKeyVaultId = null;
          } else if (
            typeof agentObj.ownKeyPreview === "string" &&
            agentObj.ownKeyPreview &&
            match.keyPreview !== agentObj.ownKeyPreview
          ) {
            vaultPatch.ownKeyVaultStale = true;
          }
        }
        responseBody = {
          ...(responseBody as Record<string, unknown>),
          agent: {
            ...agentObj,
            ...vaultPatch,
            ...(brainBackend
              ? { sharedMemoryConnected: true, sharedMemoryBackend: brainBackend }
              : { sharedMemoryConnected: false, sharedMemoryBackend: null }),
            ...(compute ? { compute } : {}),
          },
        };
      } catch {
        // Keep worker response if org brain/compute lookup fails.
      }
    }

    return NextResponse.json(responseBody, { status: result.status, headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (request.signal.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    log.error("lite agent worker unreachable", error, {
      source: "lite_agent_proxy",
      method,
      userId,
      failureType: "worker_unreachable",
    });
    return NextResponse.json({ error: "worker_unreachable" }, { status: 502 });
  }
}

export const GET = (request: Request, context: Context) => handle(request, context, "GET");
export const POST = (request: Request, context: Context) => handle(request, context, "POST");
export const PATCH = (request: Request, context: Context) => handle(request, context, "PATCH");
export const DELETE = (request: Request, context: Context) => handle(request, context, "DELETE");
