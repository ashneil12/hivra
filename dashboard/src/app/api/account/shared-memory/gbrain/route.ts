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
  getOrgBrainConfig,
  setOrgBrainBackend,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { isLocalAuthMode } from "@/lib/self-host/config";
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
            "Managed gbrain spin-up inside your workspace pool requires Power ($19.99/mo), Command ($49/mo), or a self-hosted deployment. You can still connect your own self-hosted gbrain endpoint on any plan.",
          403,
          undefined,
          {
            planKey: plan.planKey,
            eligibility,
            byoSelfHostedAllowed: true,
          }
        );
      }
      return apiSuccess({
        action: "plan",
        eligible: true,
        planKey: plan.planKey,
        isSelfHosted,
        poolProfile: eligibility.poolProfile,
        poolAccounting: eligibility.poolAccounting ?? null,
      });
    }

    const managedOrigin = (() => {
      const raw = process.env.HIVRA_GBRAIN_MANAGED_ENDPOINT?.trim();
      if (!raw) return null;
      try {
        return new URL(raw).origin;
      } catch {
        return null;
      }
    })();
    const resolveHostingMode = (targetEndpoint: string): "managed_pool" | "byo_self_hosted" => {
      if (!eligibility.eligible || !managedOrigin) return "byo_self_hosted";
      try {
        return new URL(targetEndpoint).origin === managedOrigin ? "managed_pool" : "byo_self_hosted";
      } catch {
        return "byo_self_hosted";
      }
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
      const config = await setOrgBrainBackend(db, {
        orgId,
        backend: "gbrain",
        migrationState: "idle",
        gbrainEndpoint: validatedEndpoint,
        gbrainInstanceId: instanceId,
        gbrainPoolProfile: { ...eligibility.poolProfile, hostingMode: resolveHostingMode(validatedEndpoint) },
        actorUserId: userId,
      });
      return apiSuccess({ action, config });
    }

    if (action === "migrate_to_gbrain") {
      if (!endpoint || !bearerToken) {
        return apiError("`endpoint` and `bearerToken` are required to migrate to gbrain", 400);
      }
      let validatedEndpoint: string;
      try {
        validatedEndpoint = validateGbrainEndpoint(endpoint);
      } catch (err) {
        return apiError(err instanceof Error ? err.message : "Invalid gbrain endpoint", 400);
      }
      const sourceAdapter = createHivraPostgresBrainAdapter(db);
      const targetAdapter = createGbrainHttpBrainAdapter({ endpoint: validatedEndpoint, bearerToken });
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
            gbrainPoolProfile: { ...eligibility.poolProfile, hostingMode: resolveHostingMode(validatedEndpoint) },
            actorUserId: userId,
          });
        },
      });
      const config = await getOrgBrainConfig(db, orgId);
      return apiSuccess({ action, migrated, config });
    }

    if (action === "migrate_to_hivra_pg") {
      const existingConfig = currentBrainConfig;
      const effectiveEndpoint = endpoint || existingConfig?.gbrainEndpoint || "";
      if (!effectiveEndpoint || !bearerToken) {
        return apiError(
          "`endpoint` (or configured gbrainEndpoint) and `bearerToken` are required to migrate back to hivra_pg",
          400
        );
      }
      let validatedEndpoint: string;
      try {
        validatedEndpoint = validateGbrainEndpoint(effectiveEndpoint);
      } catch (err) {
        return apiError(err instanceof Error ? err.message : "Invalid gbrain endpoint", 400);
      }
      const sourceAdapter = createGbrainHttpBrainAdapter({
        endpoint: validatedEndpoint,
        bearerToken,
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
            gbrainPoolProfile: { ...eligibility.poolProfile, hostingMode: resolveHostingMode(validatedEndpoint) },
            actorUserId: userId,
          });
        },
      });
      const config = await getOrgBrainConfig(db, orgId);
      return apiSuccess({ action, migrated, config });
    }

    return apiError(
      "Invalid action. Expected 'plan', 'connect', 'migrate_to_gbrain', or 'migrate_to_hivra_pg'.",
      400
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
