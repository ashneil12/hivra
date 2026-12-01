export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { auth } from "@clerk/nextjs/server";

import {
  getBrainMorningBrief,
  getOrgBrainConfig,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";

async function resolveOptedInPersonalOrg(userId: string): Promise<{ orgId: string } | null> {
  if (!supabaseAdmin) return null;
  const { data: org, error: orgError } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", userId)
    .maybeSingle();

  if (orgError) {
    throw new AgentNetworkError("Failed to look up personal organization", 500);
  }
  if (!org?.id) return null;

  const orgId = String(org.id);
  const config = await getOrgBrainConfig(supabaseAdmin, orgId);
  if (!config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt) {
    return null;
  }
  return { orgId };
}

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const optedInOrg = await resolveOptedInPersonalOrg(userId);
    if (!optedInOrg) {
      return apiSuccess({ brief: null });
    }

    const brief = await getBrainMorningBrief(supabaseAdmin, {
      orgId: optedInOrg.orgId,
    });
    return apiSuccess({ brief });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
