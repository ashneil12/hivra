export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  createSessionMove,
  listSessionMoves,
  type MoveDirection,
  type MoveMode,
  type SessionStrategy,
  type WorkspaceStrategy,
} from "@/lib/agent-network/move-store";
import { authorizeNetworkRequest } from "@/lib/agent-network/authorize";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId, type ResolvedHubUser } from "@/lib/infrastructure/cli-auth";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const MAX_MOVE_POST_BYTES = 10 * 1024 * 1024;
const MOVE_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

async function resolveMoveActor(req: NextRequest): Promise<{
  orgId: string;
  userId: string;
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
    const { data: orgRow } = await supabaseAdmin
      .from("hivra_orgs")
      .select("personal_owner_user_id")
      .eq("id", verified.claims.orgId)
      .maybeSingle();
    return {
      orgId: verified.claims.orgId,
      userId: String(orgRow?.personal_owner_user_id ?? "principal"),
      principalId: verified.claims.principalId,
      isCookieSession: false,
      hubUser: null,
    };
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
    userId: resolved.userId,
    principalId: null,
    isCookieSession: !isDirectCliTokenRequest(req, resolved),
    hubUser: resolved,
  };
}

export async function GET(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const actor = await resolveMoveActor(req);
  if (!actor) return jsonNoStore({ error: "Unauthorized" }, 401);
  if (actor.hubUser && !hasCliScope(actor.hubUser, "computers:read")) {
    return jsonNoStore({ error: "Token lacks computers:read scope." }, 403);
  }
  const rl = enforceRateLimit(`agent_network_moves_get:${actor.orgId}:${actor.principalId ?? actor.userId}`, MOVE_RATE_LIMIT);
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);
  try {
    const limit = Math.max(1, Math.min(Number(req.nextUrl.searchParams.get("limit")) || 25, 100));
    const allMoves = await listSessionMoves(supabaseAdmin, actor.orgId, limit);
    const moves = actor.principalId
      ? allMoves.filter(
          (m) => m.initiatedByPrincipalId?.toLowerCase() === actor.principalId?.toLowerCase(),
        )
      : allMoves;
    return jsonNoStore({ ok: true, moves }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}

export async function POST(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const actor = await resolveMoveActor(req);
  if (!actor) return jsonNoStore({ error: "Unauthorized" }, 401);
  if (actor.hubUser && !hasCliScope(actor.hubUser, "computers:manage")) {
    return jsonNoStore({ error: "Token lacks computers:manage scope." }, 403);
  }
  if (actor.isCookieSession && !isSameOriginMutationRequest(req)) {
    return jsonNoStore({ error: "Forbidden" }, 403);
  }

  const rl = enforceRateLimit(`agent_network_moves_post:${actor.orgId}:${actor.principalId ?? actor.userId}`, MOVE_RATE_LIMIT);
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);

  const bounded = await readBoundedText(req, MAX_MOVE_POST_BYTES);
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

  const direction: MoveDirection = body.direction === "cloud_to_local" ? "cloud_to_local" : "local_to_cloud";
  const mode: MoveMode = body.mode === "delegate" ? "delegate" : "transfer";
  const runtime = typeof body.runtime === "string" && body.runtime.trim() ? body.runtime.trim() : "claude-code";
  const targetComputerId =
    typeof body.target_computer_id === "string" ? body.target_computer_id.trim() : "";
  if (!targetComputerId) {
    return jsonNoStore({ error: "target_computer_id is required" }, 400);
  }

  const workspaceStrategy: WorkspaceStrategy =
    body.workspace_strategy === "mutagen_sync" ? "mutagen_sync" : "git_patch_bundle";
  const sessionStrategy: SessionStrategy =
    body.session_strategy === "shared_memory_handoff" ? "shared_memory_handoff" : "native_resume";
  const moveId =
    typeof body.move_id === "string" && UUID_PATTERN.test(body.move_id) ? body.move_id : randomUUID();
  const manifest =
    body.manifest && typeof body.manifest === "object" && !Array.isArray(body.manifest)
      ? (body.manifest as Record<string, unknown>)
      : {};
  const bundlePlaintext = typeof body.bundle === "string" ? body.bundle : null;

  try {
    const move = await createSessionMove(supabaseAdmin, {
      orgId: actor.orgId,
      moveId,
      userId: actor.userId,
      initiatedByPrincipalId: actor.principalId,
      direction,
      mode,
      runtime,
      targetComputerId,
      workspaceStrategy,
      sessionStrategy,
      manifest,
      bundlePlaintext,
    });
    return jsonNoStore({ ok: true, move }, 201);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
