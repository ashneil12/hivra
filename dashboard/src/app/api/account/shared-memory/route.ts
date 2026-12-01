export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { evaluateGbrainPlanEligibility } from "@/lib/agent-network/brain-adapter";
import {
  optInPersonalSharedMemory,
  optOutPersonalSharedMemory,
} from "@/lib/agent-network/brain-consent";
import {
  eraseAllBrainPages,
  getOrgBrainConfig,
} from "@/lib/agent-network/brain-store";
import { isAgentNetworkEnabled } from "@/lib/agent-network/flag";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { supabaseAdmin } from "@/lib/supabase";

async function resolveUserPlanForGbrain(userId: string): Promise<{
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

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const isSelfHosted = isLocalAuthMode();
    if (!isAgentNetworkEnabled()) {
      return apiSuccess({
        enabled: false,
        optedIn: false,
        orgId: null,
        config: null,
        policySettings: null,
        principals: [],
        gbrainEligibility: null,
        isSelfHosted,
      });
    }

    if (!supabaseAdmin) {
      return apiError("Database not configured", 503);
    }

    const plan = await resolveUserPlanForGbrain(userId);
    const gbrainEligibility = evaluateGbrainPlanEligibility({
      planKey: plan.planKey,
      isSelfHosted,
      poolCpuTotal: plan.poolCpuTotal,
      poolRamMbTotal: plan.poolRamMbTotal,
    });

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) {
      return apiError("Failed to load shared memory organization", 500);
    }

    if (!org?.id) {
      return apiSuccess({
        enabled: true,
        optedIn: false,
        orgId: null,
        config: null,
        policySettings: null,
        principals: [],
        gbrainEligibility,
        isSelfHosted,
      });
    }

    const orgId = String(org.id);
    const [config, settingsRes, principalsRes] = await Promise.all([
      getOrgBrainConfig(supabaseAdmin, orgId),
      supabaseAdmin
        .from("hivra_org_settings")
        .select("network_enabled, paused, buzz_binding_default, max_hop_depth")
        .eq("org_id", orgId)
        .is("valid_to_revision", null)
        .maybeSingle(),
      supabaseAdmin
        .from("hivra_principals")
        .select(
          "id, agent_identity_id, owner_user_id, state, key_version, key_registered_at, state_reason, joined_at, suspended_at, left_at, created_at, updated_at"
        )
        .eq("org_id", orgId)
        .order("created_at", { ascending: false }),
    ]);

    const settingsRow = settingsRes.data as {
      network_enabled?: boolean;
      paused?: boolean;
      buzz_binding_default?: string;
      max_hop_depth?: number;
    } | null;

    const policySettings = settingsRow
      ? {
          networkEnabled: Boolean(settingsRow.network_enabled),
          paused: Boolean(settingsRow.paused),
          buzzBindingDefault: settingsRow.buzz_binding_default ?? "forbidden",
          maxHopDepth: Number(settingsRow.max_hop_depth ?? 3),
        }
      : null;

    const optedIn = Boolean(
      config?.sharedMemoryOptedInAt &&
        !config.sharedMemoryOptedOutAt &&
        (policySettings ? policySettings.networkEnabled : true)
    );

    return apiSuccess({
      enabled: true,
      optedIn,
      orgId,
      config,
      policySettings,
      principals: principalsRes.data ?? [],
      gbrainEligibility,
      isSelfHosted,
    });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!isAgentNetworkEnabled()) {
      return apiError("Shared Memory is not enabled on this deployment.", 403);
    }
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

    if (action === "opt_in") {
      const autoJoin = typeof record.autoJoin === "boolean" ? record.autoJoin : true;
      const consentVersion =
        typeof record.consentVersion === "string" && record.consentVersion.trim()
          ? record.consentVersion.trim()
          : undefined;
      const orgId = await optInPersonalSharedMemory(supabaseAdmin, {
        userId,
        autoJoin,
        consentVersion,
      });
      const config = await getOrgBrainConfig(supabaseAdmin, orgId);
      return apiSuccess({ action, orgId, optedIn: true, config });
    }

    if (action === "opt_out") {
      const pauseOnly = record.pauseOnly === true;
      const orgId = await optOutPersonalSharedMemory(supabaseAdmin, {
        userId,
        pauseOnly,
      });
      const config = orgId ? await getOrgBrainConfig(supabaseAdmin, orgId) : null;
      return apiSuccess({ action, orgId, optedIn: false, config });
    }

    if (action === "set_auto_join") {
      if (typeof record.autoJoin !== "boolean") {
        return apiError("`autoJoin` must be a boolean", 400);
      }
      const orgId = await optInPersonalSharedMemory(supabaseAdmin, {
        userId,
        autoJoin: record.autoJoin,
      });
      const config = await getOrgBrainConfig(supabaseAdmin, orgId);
      return apiSuccess({ action, orgId, config });
    }

    return apiError("Invalid action. Expected 'opt_in', 'opt_out', or 'set_auto_join'.", 400);
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!isAgentNetworkEnabled()) {
      return apiError("Shared Memory is not enabled on this deployment.", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Invalid JSON body", 400);
    }
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      (body as Record<string, unknown>).confirm !== "ERASE SHARED MEMORY"
    ) {
      return apiError('Confirmation required: pass { "confirm": "ERASE SHARED MEMORY" }', 400);
    }

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) {
      return apiError("Failed to look up personal organization", 500);
    }
    if (!org?.id) {
      return apiSuccess({ deletedPages: 0 });
    }

    const deletedPages = await eraseAllBrainPages(supabaseAdmin, {
      orgId: String(org.id),
      actorUserId: userId,
    });
    return apiSuccess({ deletedPages });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
