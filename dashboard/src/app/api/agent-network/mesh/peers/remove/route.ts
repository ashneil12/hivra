export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { NextResponse, type NextRequest } from "next/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { authorizeMeshAction, listMeshPresence, removeMeshPresence } from "@/lib/agent-network/mesh-store";
import {
  AgentNetworkError,
  appendAudit,
  createSupabaseAuthzStore,
  transitionPrincipal,
} from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_PEER_REMOVE_BYTES = 16 * 1024;
const MESH_PEER_REMOVE_RATE_LIMIT = { limit: 30, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.headers.set(k, v);
  }
  return res;
}

export async function POST(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);

  let orgId: string | null = null;
  let orgKind = "personal";
  let actorUserId: string | null = null;
  let actorPrincipalId: string | null = null;

  const brainToken = extractBearerBrainToken(req.headers.get("authorization"));
  const verifiedBrain = brainToken ? verifyBrainAccessToken(brainToken) : null;

  if (verifiedBrain && !verifiedBrain.ok) {
    return jsonNoStore({ error: "Invalid or expired brain access token" }, 401);
  }
  if (verifiedBrain?.ok) {
    orgId = verifiedBrain.claims.orgId;
    actorPrincipalId = verifiedBrain.claims.principalId;
    const rl = enforceRateLimit(`mesh_peer_remove:${orgId}:${actorPrincipalId}`, MESH_PEER_REMOVE_RATE_LIMIT);
    if (!rl.success) {
      return jsonNoStore({ error: "Too Many Requests" }, 429, {
        "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
      });
    }
    const decision = await authorizeMeshAction(supabaseAdmin, createSupabaseAuthzStore(supabaseAdmin), {
      orgId,
      principalId: actorPrincipalId,
      action: "presence",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }
    orgKind = decision.orgKind;
    const { data: orgRow } = await supabaseAdmin
      .from("hivra_orgs")
      .select("personal_owner_user_id")
      .eq("id", orgId)
      .maybeSingle();
    actorUserId = orgRow?.personal_owner_user_id ? String(orgRow.personal_owner_user_id) : null;
  } else {
    let resolved = null;
    try {
      resolved = await resolveHubUserId(req);
    } catch {
      return jsonNoStore({ error: "Unauthorized" }, 401);
    }
    if (!resolved) return jsonNoStore({ error: "Unauthorized" }, 401);
    if (!hasCliScope(resolved, "hosts:write")) {
      return jsonNoStore({ error: "Token lacks hosts:write scope" }, 403);
    }
    if (!isDirectCliTokenRequest(req, resolved) && !isSameOriginMutationRequest(req)) {
      return jsonNoStore({ error: "Forbidden" }, 403);
    }
    actorUserId = resolved.userId;
    const rl = enforceRateLimit(`mesh_peer_remove:user:${actorUserId}`, MESH_PEER_REMOVE_RATE_LIMIT);
    if (!rl.success) {
      return jsonNoStore({ error: "Too Many Requests" }, 429, {
        "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
      });
    }
    const { data: orgRow } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id, kind")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", resolved.userId)
      .maybeSingle();
    if (!orgRow?.id) {
      return jsonNoStore({ error: "Personal mesh organization not found" }, 404);
    }
    orgId = String(orgRow.id);
    orgKind = String(orgRow.kind || "personal");
  }

  const bounded = await readBoundedText(req, MAX_PEER_REMOVE_BYTES);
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

  const rawPeerId = typeof body.peer_id === "string" ? body.peer_id.trim() : "";
  const rawPrincipalId = typeof body.principal_id === "string" ? body.principal_id.trim() : "";
  const wantRevoke = body.revoke !== false;
  const reason =
    typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim().slice(0, 200)
      : "Removed from agent mesh";

  const targetPeerId = rawPeerId || null;
  let targetPrincipalId = UUID_PATTERN.test(rawPrincipalId) ? rawPrincipalId.toLowerCase() : null;

  if (!targetPeerId && !targetPrincipalId) {
    return jsonNoStore({ error: "peer_id or principal_id is required" }, 400);
  }

  try {
    if (!targetPrincipalId && targetPeerId) {
      const peers = await listMeshPresence(supabaseAdmin, orgId);
      const match = peers.find((p) => p.peerId === targetPeerId);
      if (match) {
        targetPrincipalId = match.principalId.toLowerCase();
      }
    }

    // In multi-user team orgs, an agent can only remove its own presence/principal (never another principal).
    if (actorPrincipalId && orgKind !== "personal") {
      if (targetPrincipalId && targetPrincipalId !== actorPrincipalId.toLowerCase()) {
        return jsonNoStore(
          { error: "Only organization owners can remove other principals in team organizations" },
          403,
        );
      }
      targetPrincipalId = actorPrincipalId.toLowerCase();
    }

    const removedPresenceCount = await removeMeshPresence(supabaseAdmin, {
      orgId,
      principalId: targetPrincipalId,
      peerId: targetPeerId,
    });

    let revoked = false;
    if (wantRevoke && targetPrincipalId && actorUserId) {
      try {
        await transitionPrincipal(supabaseAdmin, {
          orgId,
          principalId: targetPrincipalId,
          to: "left",
          actorUserId,
          reason,
        });
        revoked = true;
      } catch (err) {
        if (!(err instanceof AgentNetworkError && (err.status === 404 || err.status === 409))) {
          throw err;
        }
      }
    }

    await appendAudit(supabaseAdmin, {
      orgId,
      action: "mesh.peer.remove",
      actorUserId: actorPrincipalId ? undefined : (actorUserId ?? undefined),
      actorPrincipalId: actorPrincipalId ?? undefined,
      subjectPrincipalId: targetPrincipalId ?? undefined,
      resource: `peer:${targetPeerId || targetPrincipalId}`.slice(0, 256),
      decision: "allow",
      rule: actorPrincipalId ? "mesh:peer_remove_agent" : "mesh:peer_remove_owner",
      detail: { peerId: targetPeerId, principalId: targetPrincipalId, revoked, removedPresenceCount, reason },
    }).catch(() => {});

    return jsonNoStore(
      {
        ok: true,
        removed: true,
        revoked,
        removed_presence_count: removedPresenceCount,
        peer_id: targetPeerId,
        principal_id: targetPrincipalId,
      },
      200,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
