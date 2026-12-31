export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  createGbrainHttpBrainAdapter,
  createHivraPostgresBrainAdapter,
  evaluateGbrainPlanEligibility,
  migrateBrainBackend,
  validateGbrainEndpoint,
} from "@/lib/agent-network/brain-adapter";
import {
  encryptGbrainBearerToken,
  isExactManagedGbrainEndpointForOrg,
  isManagedGbrainPoolConfigured,
  resolveManagedGbrainEndpointsForOrg,
  resolveStoredGbrainBearerToken,
  sanitizeOrgBrainConfigForClient,
} from "@/lib/agent-network/brain-gbrain-credentials";
import {
  getOrgBrainConfig,
  setOrgBrainBackend,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { supabaseAdmin } from "@/lib/supabase";

async function resolveUserPlan(userId: string): Promise<{
  planKey: string;
  poolCpuTotal?: number;
  poolRamMbTotal?: number;
}> {
  try {
    const effective = await resolveEffectiveSubscription(userId);
    if (effective?.plan) {
      return {
        planKey: effective.plan,
        poolCpuTotal: effective.total_cpu_budget,
        poolRamMbTotal: effective.total_ram_budget,
      };
    }
  } catch {
    // Fall back to free plan when subscription lookup is unavailable.
  }
  return { planKey: "free" };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolvePersonalOrgSources(orgId: string): Promise<string[]> {
  const sources = ["org"];
  if (!supabaseAdmin) return sources;
  const { data: principals, error: principalsError } = await supabaseAdmin
    .from("hivra_principals")
    .select("id")
    .eq("org_id", orgId);
  if (principalsError) {
    throw new AgentNetworkError("Failed to load shared memory principals", 500);
  }
  if (Array.isArray(principals)) {
    for (const p of principals) {
      if (typeof p?.id === "string" && p.id) {
        sources.push(`agent/${p.id}`);
      }
    }
  }
  return sources;
}

function buildGbrainPoolProfile(input: {
  baseProfile: Record<string, unknown>;
  hostingMode: "managed_pool" | "byo_self_hosted";
  existingProfile: Record<string, unknown> | null | undefined;
  sameEndpoint: boolean;
  newBearerToken: string;
  clearBearerToken: boolean;
}): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...input.baseProfile,
    hostingMode: input.hostingMode,
  };
  delete next.bearerToken;
  delete next.bearerTokenEncrypted;

  if (input.hostingMode === "managed_pool") {
    return next;
  }

  if (input.newBearerToken) {
    next.bearerTokenEncrypted = encryptGbrainBearerToken(input.newBearerToken);
  } else if (
    input.sameEndpoint &&
    !input.clearBearerToken &&
    typeof input.existingProfile?.bearerTokenEncrypted === "string" &&
    input.existingProfile.bearerTokenEncrypted.trim().length > 0
  ) {
    next.bearerTokenEncrypted = input.existingProfile.bearerTokenEncrypted.trim();
  }
  return next;
}

async function wakeManagedRunnerOrg(input: {
  wakeEndpoint: string;
  bearerToken: string;
  allowPrivateNetwork: boolean;
}): Promise<void> {
  const validatedWake = validateGbrainEndpoint(input.wakeEndpoint);
  const res = await ssrfSafeFetch(
    validatedWake,
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${input.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
    { allowPrivateNetwork: input.allowPrivateNetwork },
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new AgentNetworkError(`Managed gbrain runner wake failed (HTTP ${res.status})`, 502);
  }
  await res.body?.cancel().catch(() => undefined);
}

export async function POST(req: NextRequest) {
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

    const record = body as Record<string, unknown>;
    const action = record.action;
    const endpoint = typeof record.endpoint === "string" ? record.endpoint.trim() : "";
    const bearerToken = typeof record.bearerToken === "string" ? record.bearerToken.trim() : "";
    const clearBearerToken = record.clearBearerToken === true;
    const useManaged = record.useManaged === true;
    const instanceId =
      typeof record.instanceId === "string" && record.instanceId.trim()
        ? record.instanceId.trim()
        : null;

    const isSelfHosted = isLocalAuthMode();
    const plan = await resolveUserPlan(userId);
    const eligibility = evaluateGbrainPlanEligibility({
      planKey: plan.planKey,
      isSelfHosted,
      poolCpuTotal: plan.poolCpuTotal,
      poolRamMbTotal: plan.poolRamMbTotal,
    });

    if (action === "plan") {
      if (!eligibility.eligible) {
        return apiError(
          eligibility.reason ??
            "Managed gbrain spin-up inside your workspace pool requires Hivra Prime ($19.99/mo), Pro ($39/mo), Max ($99/mo), or a self-hosted deployment ($0). You can still connect your own self-hosted gbrain endpoint for free ($0) on any plan.",
          403,
          undefined,
          {
            planKey: plan.planKey,
            eligibility,
            byoSelfHostedAllowed: true,
          },
        );
      }
      return apiSuccess({
        action: "plan",
        eligible: true,
        managedGbrainAvailable: isManagedGbrainPoolConfigured(),
        planKey: plan.planKey,
        isSelfHosted,
        poolProfile: eligibility.poolProfile,
        poolAccounting: eligibility.poolAccounting ?? null,
      });
    }

    const resolveHostingMode = (
      targetEndpoint: string,
      targetOrgId: string,
    ): "managed_pool" | "byo_self_hosted" => {
      if (!eligibility.eligible) return "byo_self_hosted";
      return isExactManagedGbrainEndpointForOrg(targetEndpoint, targetOrgId)
        ? "managed_pool"
        : "byo_self_hosted";
    };

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) {
      return apiError("Enable Shared Memory before configuring gbrain.", 404);
    }

    const orgId = String(org.id);
    const db = supabaseAdmin;

    const currentBrainConfig = await getOrgBrainConfig(db, orgId);
    if (!currentBrainConfig?.sharedMemoryOptedInAt || currentBrainConfig.sharedMemoryOptedOutAt) {
      return apiError("Enable Shared Memory before configuring gbrain.", 409);
    }

    if (instanceId !== null) {
      if (!UUID_RE.test(instanceId)) {
        return apiError("Invalid `instanceId`.", 400);
      }
      const { data: ownedInstance, error: ownedErr } = await db
        .from("hivra_agents")
        .select("id")
        .eq("id", instanceId)
        .eq("user_id", userId)
        .maybeSingle();
      if (ownedErr) {
        return apiError("Failed to verify gbrain instance ownership", 500);
      }
      if (!ownedInstance) {
        return apiError("Referenced gbrain instance was not found.", 404);
      }
    }

    if (action === "connect") {
      if (!endpoint) {
        return apiError("`endpoint` is required to connect gbrain", 400);
      }
      let validatedEndpoint: string;
      try {
        validatedEndpoint = validateGbrainEndpoint(endpoint);
      } catch (err) {
        return apiError(err instanceof Error ? err.message : "Invalid gbrain endpoint", 400);
      }
      const hostingMode = resolveHostingMode(validatedEndpoint, orgId);
      const sameEndpoint =
        typeof currentBrainConfig.gbrainEndpoint === "string" &&
        currentBrainConfig.gbrainEndpoint.trim() === validatedEndpoint;
      const poolProfile = buildGbrainPoolProfile({
        baseProfile: { ...eligibility.poolProfile },
        hostingMode,
        existingProfile: currentBrainConfig.gbrainPoolProfile,
        sameEndpoint,
        newBearerToken: bearerToken,
        clearBearerToken,
      });
      const config = await setOrgBrainBackend(db, {
        orgId,
        backend: "gbrain",
        migrationState: "idle",
        gbrainEndpoint: validatedEndpoint,
        gbrainInstanceId: instanceId,
        gbrainPoolProfile: poolProfile,
        actorUserId: userId,
      });
      return apiSuccess({ action, config: sanitizeOrgBrainConfigForClient(config) });
    }

    if (action === "provision_managed" || (action === "migrate_to_gbrain" && useManaged)) {
      if (!eligibility.eligible) {
        return apiError(
          eligibility.reason ??
            "Managed gbrain requires Hivra Prime ($19.99/mo), Pro ($39/mo), Max ($99/mo), or a self-hosted deployment ($0).",
          403,
          undefined,
          { planKey: plan.planKey, eligibility },
        );
      }
      if (!isManagedGbrainPoolConfigured()) {
        return apiError(
          "Managed gbrain pool is not configured on this deployment yet. You can still connect a self-hosted gbrain endpoint.",
          503,
        );
      }
      const managedEndpoints = resolveManagedGbrainEndpointsForOrg(orgId);
      const managedToken = process.env.HIVRA_GBRAIN_BEARER_TOKEN?.trim() ?? "";
      if (!managedEndpoints || !managedToken) {
        return apiError("Managed gbrain pool credentials are not configured.", 503);
      }
      let validatedMcpEndpoint: string;
      try {
        validatedMcpEndpoint = validateGbrainEndpoint(managedEndpoints.mcpEndpoint);
      } catch (err) {
        return apiError(err instanceof Error ? err.message : "Invalid managed gbrain endpoint", 500);
      }
      await wakeManagedRunnerOrg({
        wakeEndpoint: managedEndpoints.wakeEndpoint,
        bearerToken: managedToken,
        allowPrivateNetwork: isSelfHosted,
      });

      const sourceAdapter = createHivraPostgresBrainAdapter(db);
      const targetAdapter = createGbrainHttpBrainAdapter({
        endpoint: validatedMcpEndpoint,
        bearerToken: managedToken,
      });
      const sources = await resolvePersonalOrgSources(orgId);
      const poolProfile = buildGbrainPoolProfile({
        baseProfile: { ...eligibility.poolProfile },
        hostingMode: "managed_pool",
        existingProfile: currentBrainConfig.gbrainPoolProfile,
        sameEndpoint: false,
        newBearerToken: "",
        clearBearerToken: true,
      });

      const migrated = await migrateBrainBackend({
        sourceAdapter,
        targetAdapter,
        orgId,
        sources,
        actorUserId: userId,
        onStateChange: async (state) => {
          await setOrgBrainBackend(db, {
            orgId,
            backend: state === "idle" ? "gbrain" : "hivra_pg",
            migrationState: state,
            gbrainEndpoint: validatedMcpEndpoint,
            gbrainInstanceId: instanceId,
            gbrainPoolProfile: poolProfile,
            actorUserId: userId,
          });
        },
      });
      const config = await getOrgBrainConfig(db, orgId);
      return apiSuccess({
        action,
        hostingMode: "managed_pool",
        migrated,
        config: sanitizeOrgBrainConfigForClient(config),
      });
    }

    if (action === "migrate_to_gbrain") {
      const effectiveEndpoint = endpoint || currentBrainConfig?.gbrainEndpoint || "";
      if (!effectiveEndpoint) {
        return apiError("`endpoint` and `bearerToken` are required to migrate to gbrain", 400);
      }
      let validatedEndpoint: string;
      try {
        validatedEndpoint = validateGbrainEndpoint(effectiveEndpoint);
      } catch (err) {
        return apiError(err instanceof Error ? err.message : "Invalid gbrain endpoint", 400);
      }
      const hostingMode = resolveHostingMode(validatedEndpoint, orgId);
      const sameEndpoint =
        typeof currentBrainConfig.gbrainEndpoint === "string" &&
        currentBrainConfig.gbrainEndpoint.trim() === validatedEndpoint;
      const effectiveToken =
        bearerToken ||
        (hostingMode === "managed_pool" && isManagedGbrainPoolConfigured()
          ? (process.env.HIVRA_GBRAIN_BEARER_TOKEN?.trim() ?? "")
          : sameEndpoint
            ? resolveStoredGbrainBearerToken(currentBrainConfig.gbrainPoolProfile)
            : "");
      if (!effectiveToken) {
        return apiError("`endpoint` and `bearerToken` are required to migrate to gbrain", 400);
      }

      const poolProfile = buildGbrainPoolProfile({
        baseProfile: { ...eligibility.poolProfile },
        hostingMode,
        existingProfile: currentBrainConfig.gbrainPoolProfile,
        sameEndpoint,
        newBearerToken: bearerToken,
        clearBearerToken: false,
      });

      const sourceAdapter = createHivraPostgresBrainAdapter(db);
      const targetAdapter = createGbrainHttpBrainAdapter({
        endpoint: validatedEndpoint,
        bearerToken: effectiveToken,
      });
      const sources = await resolvePersonalOrgSources(orgId);

      const migrated = await migrateBrainBackend({
        sourceAdapter,
        targetAdapter,
        orgId,
        sources,
        actorUserId: userId,
        onStateChange: async (state) => {
          await setOrgBrainBackend(db, {
            orgId,
            backend: state === "idle" ? "gbrain" : "hivra_pg",
            migrationState: state,
            gbrainEndpoint: validatedEndpoint,
            gbrainInstanceId: instanceId,
            gbrainPoolProfile: poolProfile,
            actorUserId: userId,
          });
        },
      });
      const config = await getOrgBrainConfig(db, orgId);
      return apiSuccess({
        action,
        migrated,
        config: sanitizeOrgBrainConfigForClient(config),
      });
    }

    if (action === "migrate_to_hivra_pg") {
      const existingConfig = currentBrainConfig;
      const effectiveEndpoint = endpoint || existingConfig?.gbrainEndpoint || "";
      if (!effectiveEndpoint) {
        return apiError(
          "`endpoint` (or configured gbrainEndpoint) and `bearerToken` are required to migrate back to hivra_pg",
          400,
        );
      }
      let validatedEndpoint: string;
      try {
        validatedEndpoint = validateGbrainEndpoint(effectiveEndpoint);
      } catch (err) {
        return apiError(err instanceof Error ? err.message : "Invalid gbrain endpoint", 400);
      }
      const hostingMode = resolveHostingMode(validatedEndpoint, orgId);
      const sameEndpoint =
        typeof existingConfig.gbrainEndpoint === "string" &&
        existingConfig.gbrainEndpoint.trim() === validatedEndpoint;
      const effectiveToken =
        bearerToken ||
        (hostingMode === "managed_pool" && isManagedGbrainPoolConfigured()
          ? (process.env.HIVRA_GBRAIN_BEARER_TOKEN?.trim() ?? "")
          : sameEndpoint
            ? resolveStoredGbrainBearerToken(existingConfig.gbrainPoolProfile)
            : "");
      if (!effectiveToken) {
        return apiError(
          "`endpoint` (or configured gbrainEndpoint) and `bearerToken` are required to migrate back to hivra_pg",
          400,
        );
      }

      const poolProfile = buildGbrainPoolProfile({
        baseProfile: { ...eligibility.poolProfile },
        hostingMode,
        existingProfile: existingConfig.gbrainPoolProfile,
        sameEndpoint,
        newBearerToken: bearerToken,
        clearBearerToken: false,
      });

      const sourceAdapter = createGbrainHttpBrainAdapter({
        endpoint: validatedEndpoint,
        bearerToken: effectiveToken,
      });
      const targetAdapter = createHivraPostgresBrainAdapter(db);
      const sources = await resolvePersonalOrgSources(orgId);

      const migrated = await migrateBrainBackend({
        sourceAdapter,
        targetAdapter,
        orgId,
        sources,
        actorUserId: userId,
        onStateChange: async (state) => {
          await setOrgBrainBackend(db, {
            orgId,
            backend:
              state === "idle"
                ? "hivra_pg"
                : state === "failed"
                  ? (existingConfig?.backend ?? "hivra_pg")
                  : (existingConfig?.backend ?? "gbrain"),
            migrationState: state,
            gbrainEndpoint: validatedEndpoint,
            gbrainInstanceId: existingConfig?.gbrainInstanceId ?? instanceId,
            gbrainPoolProfile: poolProfile,
            actorUserId: userId,
          });
        },
      });
      const config = await getOrgBrainConfig(db, orgId);
      return apiSuccess({
        action,
        migrated,
        config: sanitizeOrgBrainConfigForClient(config),
      });
    }

    return apiError(
      "Invalid action. Expected 'plan', 'provision_managed', 'connect', 'migrate_to_gbrain', or 'migrate_to_hivra_pg'.",
      400,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
