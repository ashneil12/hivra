export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { restoreBrainPageRevision } from "@/lib/agent-network/brain-store";
import { isAgentNetworkEnabled } from "@/lib/agent-network/flag";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";

export async function POST(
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
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Invalid JSON body", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError("Request body must be a JSON object", 400);
    }

    const targetRevision = (body as Record<string, unknown>).targetRevision;
    if (
      typeof targetRevision !== "number" ||
      !Number.isInteger(targetRevision) ||
      targetRevision < 1
    ) {
      return apiError("`targetRevision` must be a positive integer", 400);
    }

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) return apiError("Shared memory page not found", 404);

    const restored = await restoreBrainPageRevision(supabaseAdmin, {
      orgId: String(org.id),
      pageId,
      targetRevision,
      actorUserId: userId,
    });

    return apiSuccess({ page: restored });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
