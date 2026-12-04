export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import {
  getBrainEpisodeView,
  getOrgBrainConfig,
  listBrainEpisodePrincipals,
  zoomBrainEpisode,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export async function GET(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const nodeId = req.nextUrl.searchParams.get("nodeId")?.trim() || null;
    const principalId = req.nextUrl.searchParams.get("principalId")?.trim() || null;
    const limitParam = req.nextUrl.searchParams.get("limit")?.trim() || null;

    if (nodeId && !UUID_RE.test(nodeId)) {
      return apiError("`nodeId` must be a valid UUID.", 400);
    }
    if (principalId && !UUID_RE.test(principalId)) {
      return apiError("`principalId` must be a valid UUID.", 400);
    }

    let limit: number | undefined;
    if (limitParam) {
      const parsed = Number.parseInt(limitParam, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        return apiError("`limit` must be an integer between 1 and 100.", 400);
      }
      limit = parsed;
    }

    const optedInOrg = await resolveOptedInPersonalOrg(userId);
    if (!optedInOrg) {
      if (nodeId) {
        return apiError("Enable Shared Memory before inspecting episodes.", 400);
      }
      if (principalId) {
        return apiSuccess({ principalId, nodes: [] });
      }
      return apiSuccess({ principals: [] });
    }

    const { orgId } = optedInOrg;

    if (nodeId) {
      const zoom = await zoomBrainEpisode(supabaseAdmin, { orgId, nodeId });
      return apiSuccess({ zoom });
    }

    if (principalId) {
      const nodes = await getBrainEpisodeView(supabaseAdmin, {
        orgId,
        principalId,
        limit,
      });
      return apiSuccess({ principalId, nodes });
    }

    const principals = await listBrainEpisodePrincipals(supabaseAdmin, { orgId });
    return apiSuccess({ principals });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
