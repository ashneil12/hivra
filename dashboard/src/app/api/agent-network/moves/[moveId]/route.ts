export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  decryptMoveBundle,
  getSessionMoveRow,
  mapSessionMoveRow,
  updateSessionMoveState,
  type MoveState,
} from "@/lib/agent-network/move-store";
import { authorizeNetworkRequest } from "@/lib/agent-network/authorize";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId, type ResolvedHubUser } from "@/lib/infrastructure/cli-auth";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const MAX_MOVE_PATCH_BYTES = 64 * 1024;
const MOVE_ITEM_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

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
  principalId: string | null;
  isCookieSession: boolean;
  hubUser: ResolvedHubUser | null;
} | null> {
  if (!supabaseAdmin) return null;
  const brainToken = extractBearerBrainToken(req.headers.get("authorization"));
  if (brainToken) {
    const verified = verifyBrainAccessToken(brainToken);
    if (!verified.ok) return null;
    const decision = await authorizeNetworkRequest(createSupabaseAuthzStore(supabaseAdmin), {
      orgId: verified.claims.orgId,
      principalId: verified.claims.principalId,
      action: "brain.read",
      source: "org",
    });
    if (!decision.allow) return null;
    return {
      orgId: verified.claims.orgId,
      principalId: verified.claims.principalId,
      isCookieSession: false,
      hubUser: null,
    };
  }
  const resolved = await resolveHubUserId(req);
  if (!resolved) return null;
  const { data: org, error: orgError } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", resolved.userId)
    .maybeSingle();
  if (orgError) throw new Error("Failed to resolve personal organization");
  if (!org?.id) return null;
  return {
    orgId: String(org.id),
    principalId: null,
    isCookieSession: !isDirectCliTokenRequest(req, resolved),
    hubUser: resolved,
  };
}

async function principalOwnsOrTargetsMove(
  orgId: string,
  principalId: string,
  row: { initiated_by_principal_id: string | null; target_computer_id: string },
): Promise<boolean> {
  if (row.initiated_by_principal_id?.toLowerCase() === principalId.toLowerCase()) {
    return true;
  }
  // Never trust self-reported hivra_mesh_presence.computer_id: any joined principal
  // can overwrite its own presence row with an arbitrary computer_id. Only authorize
  // a non-initiating principal when server-authoritative canonical binding proves
  // this principal's agent identity is actively bound to target_computer_id.
  if (!UUID_PATTERN.test(row.target_computer_id)) return false;
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") return false;
  const { data: principalRow, error: principalError } = await supabaseAdmin
    .from("hivra_principals")
    .select("agent_identity_id, owner_user_id")
    .eq("org_id", orgId)
    .eq("id", principalId)
    .eq("state", "joined")
    .maybeSingle();
  if (principalError) throw new Error("Failed to verify move ownership");
  if (!principalRow?.agent_identity_id || !principalRow?.owner_user_id) return false;

  const { data: bindingRow, error: bindingError } = await supabaseAdmin
    .from("hivra_canonical_primary_bindings")
    .select("computer_id")
    .eq("agent_identity_id", principalRow.agent_identity_id)
    .eq("user_id", principalRow.owner_user_id)
    .eq("status", "active")
    .maybeSingle();
  if (bindingError) throw new Error("Failed to verify move ownership");
  if (!bindingRow?.computer_id) return false;

  const canonicalComputerId = String(bindingRow.computer_id);
  if (canonicalComputerId.toLowerCase() === row.target_computer_id.toLowerCase()) {
    return true;
  }

  // CLI move flows record hivra_agents.id (source_id) as target_computer_id,
  // which maps to the active canonical computer via hivra_canonical_source_mappings.
  const { data: sourceMappingRow, error: sourceMappingError } = await supabaseAdmin
    .from("hivra_canonical_source_mappings")
    .select("source_id")
    .eq("computer_id", canonicalComputerId)
    .eq("user_id", principalRow.owner_user_id)
    .eq("source_id", row.target_computer_id)
    .maybeSingle();
  if (sourceMappingError) throw new Error("Failed to verify move ownership");
  return Boolean(sourceMappingRow?.source_id);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ moveId: string }> },
) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  let ctx: Awaited<ReturnType<typeof resolveOrgContext>>;
  try {
    ctx = await resolveOrgContext(req);
  } catch {
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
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

  const rl = enforceRateLimit(`agent_network_move_get:${orgId}:${ctx.principalId ?? ctx.hubUser?.userId ?? "owner"}`, MOVE_ITEM_RATE_LIMIT);
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);

  try {
    const row = await getSessionMoveRow(supabaseAdmin, orgId, moveId);
    if (!row) return jsonNoStore({ error: "Move not found" }, 404);
    if (ctx.principalId && !(await principalOwnsOrTargetsMove(orgId, ctx.principalId, row))) {
      return jsonNoStore({ error: "Forbidden" }, 403);
    }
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
  let ctx: Awaited<ReturnType<typeof resolveOrgContext>>;
  try {
    ctx = await resolveOrgContext(req);
  } catch {
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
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

  const rl = enforceRateLimit(`agent_network_move_patch:${orgId}:${ctx.principalId ?? ctx.hubUser?.userId ?? "owner"}`, MOVE_ITEM_RATE_LIMIT);
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);

  const bounded = await readBoundedText(req, MAX_MOVE_PATCH_BYTES);
  if (!bounded.ok) return jsonNoStore({ error: bounded.error }, bounded.status);

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(bounded.text);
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
    if (ctx.principalId) {
      const existing = await getSessionMoveRow(supabaseAdmin, orgId, moveId);
      if (!existing) return jsonNoStore({ error: "Move not found" }, 404);
      if (!(await principalOwnsOrTargetsMove(orgId, ctx.principalId, existing))) {
        return jsonNoStore({ error: "Forbidden" }, 403);
      }
    }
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
