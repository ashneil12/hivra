export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  forgetBrainPage,
  getBrainPageById,
  getBrainPageRevisions,
} from "@/lib/agent-network/brain-store";
import { isAgentNetworkEnabled } from "@/lib/agent-network/flag";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ pageId: string }> }
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isAgentNetworkEnabled()) {
      return apiError("Shared Memory is not enabled on this deployment.", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const { pageId } = await context.params;
    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) return apiError("Shared memory page not found", 404);

    const orgId = String(org.id);
    const page = await getBrainPageById(supabaseAdmin, { orgId, pageId });
    if (!page) return apiError("Shared memory page not found", 404);

    const revisions = await getBrainPageRevisions(supabaseAdmin, { orgId, pageId });
    return apiSuccess({ page, revisions });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ pageId: string }> }
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!isAgentNetworkEnabled()) {
      return apiError("Shared Memory is not enabled on this deployment.", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const { pageId } = await context.params;
    let reason: string | null = null;
    try {
      const body = (await req.json()) as Record<string, unknown> | null;
      if (body && typeof body.reason === "string" && body.reason.trim()) {
        reason = body.reason.trim();
      }
    } catch {
      // Optional JSON body on DELETE.
    }

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) return apiError("Shared memory page not found", 404);

    const orgId = String(org.id);
    const existing = await getBrainPageById(supabaseAdmin, { orgId, pageId });
    if (!existing) return apiError("Shared memory page not found", 404);

    const archived = await forgetBrainPage(supabaseAdmin, {
      orgId,
      source: existing.source,
      slug: existing.slug,
      reason,
      actorUserId: userId,
    });

    return apiSuccess({ page: archived });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
