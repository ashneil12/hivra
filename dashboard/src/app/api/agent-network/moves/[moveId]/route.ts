export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  decryptMoveBundle,
  getSessionMoveRow,
  mapSessionMoveRow,
  updateSessionMoveState,
  type MoveState,
} from "@/lib/agent-network/move-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId, type ResolvedHubUser } from "@/lib/infrastructure/cli-auth";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const VALID_STATES = new Set<MoveState>([
  "preparing",
  "syncing_workspace",
  "transferring_session",
  "resuming",
  "active",
  "failed",
  "rolled_back",
]);

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

async function resolveOrgContext(req: NextRequest): Promise<{
  orgId: string;
  isCookieSession: boolean;
  hubUser: ResolvedHubUser | null;
} | null> {
  if (!supabaseAdmin) return null;
  const brainToken = extractBearerBrainToken(req.headers.get("authorization"));
  if (brainToken) {
    const verified = verifyBrainAccessToken(brainToken);
    if (!verified.ok) return null;
    const { data: principalRow } = await supabaseAdmin
      .from("hivra_principals")
      .select("state")
      .eq("org_id", verified.claims.orgId)
      .eq("id", verified.claims.principalId)
      .maybeSingle();
    if (!principalRow || principalRow.state !== "joined") return null;
    return { orgId: verified.claims.orgId, isCookieSession: false, hubUser: null };
  }
  const resolved = await resolveHubUserId(req);
  if (!resolved) return null;
  const { data: org } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", resolved.userId)
    .maybeSingle();
  if (!org?.id) return null;
  return {
    orgId: String(org.id),
    isCookieSession: !isDirectCliTokenRequest(req, resolved),
    hubUser: resolved,
  };
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ moveId: string }> },
) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const ctx = await resolveOrgContext(req);
  if (!ctx) return jsonNoStore({ error: "Unauthorized" }, 401);
  const { orgId } = ctx;

  const { moveId } = await context.params;
  if (!UUID_PATTERN.test(moveId)) return jsonNoStore({ error: "Invalid moveId" }, 400);

  const includeBundle = req.nextUrl.searchParams.get("includeBundle") === "1";
  if (ctx.hubUser) {
    const requiredScope = includeBundle ? "computers:manage" : "computers:read";
    if (!hasCliScope(ctx.hubUser, requiredScope)) {
      return jsonNoStore({ error: `Token lacks ${requiredScope} scope.` }, 403);
    }
  }

  try {
    const row = await getSessionMoveRow(supabaseAdmin, orgId, moveId);
    if (!row) return jsonNoStore({ error: "Move not found" }, 404);
    const move = mapSessionMoveRow(row);

    if (includeBundle) {
      if (row.bundle_purged_at || !row.encrypted_bundle) {
        return jsonNoStore({ error: "Move bundle has already been purged", move }, 410);
      }
      if (row.bundle_expires_at && Date.parse(row.bundle_expires_at) <= Date.now()) {
        return jsonNoStore({ error: "Move bundle has expired", move }, 410);
      }
      const bundle = decryptMoveBundle(row.encrypted_bundle);
      return jsonNoStore({ ok: true, move, bundle }, 200);
    }

    return jsonNoStore({ ok: true, move }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ moveId: string }> },
) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const ctx = await resolveOrgContext(req);
  if (!ctx) return jsonNoStore({ error: "Unauthorized" }, 401);
  if (ctx.hubUser && !hasCliScope(ctx.hubUser, "computers:manage")) {
    return jsonNoStore({ error: "Token lacks computers:manage scope." }, 403);
  }
  if (ctx.isCookieSession && !isSameOriginMutationRequest(req)) {
    return jsonNoStore({ error: "Forbidden" }, 403);
  }
  const { orgId } = ctx;

  const { moveId } = await context.params;
  if (!UUID_PATTERN.test(moveId)) return jsonNoStore({ error: "Invalid moveId" }, 400);

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonNoStore({ error: "Request body must be a JSON object" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
  }

  const state = typeof body.state === "string" ? (body.state as MoveState) : null;
  if (!state || !VALID_STATES.has(state)) {
    return jsonNoStore({ error: "Valid state is required" }, 400);
  }

  try {
    const move = await updateSessionMoveState(supabaseAdmin, {
      orgId,
      moveId,
      state,
      resumeCommand: typeof body.resume_command === "string" ? body.resume_command : null,
      errorMessage: typeof body.error_message === "string" ? body.error_message : null,
      purgeBundle: body.purge_bundle === true,
    });
    return jsonNoStore({ ok: true, move }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
