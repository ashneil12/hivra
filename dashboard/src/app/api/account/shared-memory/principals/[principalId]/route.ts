export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { AgentNetworkError, transitionPrincipal } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_STATES = new Set(["suspended", "joined", "left"] as const);
type TargetState = "suspended" | "joined" | "left";

async function handlePATCH(
  req: NextRequest,
  context: { params: Promise<{ principalId: string }> }
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const { principalId } = await context.params;
    if (!UUID_RE.test(principalId)) return apiError("Invalid principal identifier", 400);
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
    const state = record.state;
    if (typeof state !== "string" || !ALLOWED_STATES.has(state as TargetState)) {
      return apiError("`state` must be 'suspended', 'joined', or 'left'", 400);
    }
    const reason =
      typeof record.reason === "string" && record.reason.trim()
        ? record.reason.trim()
        : undefined;

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) return apiError("Principal not found", 404);

    const orgId = String(org.id);
    const { data: principal, error: principalError } = await supabaseAdmin
      .from("hivra_principals")
      .select("id, org_id, state")
      .eq("org_id", orgId)
      .eq("id", principalId)
      .maybeSingle();

    if (principalError) return apiError("Failed to look up principal", 500);
    if (!principal) return apiError("Principal not found", 404);

    await transitionPrincipal(supabaseAdmin, {
      orgId,
      principalId,
      to: state as TargetState,
      actorUserId: userId,
      reason,
    });

    return apiSuccess({ principalId, orgId, state });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

export async function PATCH(request: NextRequest, context: { params: Promise<{ principalId: string }> }) {
  const res = await handlePATCH(request, context);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
