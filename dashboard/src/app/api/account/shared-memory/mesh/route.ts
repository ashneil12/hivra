export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { enqueueMeshMessage, listMeshPresence } from "@/lib/agent-network/mesh-store";
import { listSessionMoves, updateSessionMoveState } from "@/lib/agent-network/move-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { supabaseAdmin } from "@/lib/supabase";

async function lookupPersonalOrgId(userId: string): Promise<string | null> {
  if (!supabaseAdmin) return null;
  const { data: org, error } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", userId)
    .maybeSingle();
  if (error) {
    throw new AgentNetworkError("Failed to look up personal organization", 500);
  }
  return org?.id ? String(org.id) : null;
}

export async function GET(req: NextRequest) {
  try {
    const resolved = await resolveHubUserId(req);
    if (!resolved) return apiError("Unauthorized", 401);
    if (!hasCliScope(resolved, "hosts:read")) {
      return apiError("Token lacks hosts:read scope.", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const orgId = await lookupPersonalOrgId(resolved.userId);
    if (!orgId) {
      return apiSuccess({ peers: [], recentMessages: [], moves: [] });
    }

    const [peers, moves, messagesRes] = await Promise.all([
      listMeshPresence(supabaseAdmin, orgId),
      listSessionMoves(supabaseAdmin, orgId, 15),
      supabaseAdmin
        .from("hivra_mesh_messages")
        .select(
          "message_id, thread_id, from_peer_id, to_peer_id, kind, status, hop_depth, body_md, created_at",
        )
        .eq("org_id", orgId)
        .order("created_at", { ascending: false })
        .limit(20),
    ]);

    const recentMessages = Array.isArray(messagesRes.data)
      ? messagesRes.data.map((m) => ({
          messageId: m.message_id,
          threadId: m.thread_id,
          fromPeerId: m.from_peer_id,
          toPeerId: m.to_peer_id,
          kind: m.kind,
          status: m.status,
          hopDepth: m.hop_depth,
          bodyPreview: String(m.body_md ?? "").slice(0, 280),
          createdAt: m.created_at,
        }))
      : [];

    return apiSuccess({ peers, recentMessages, moves });
  } catch (err) {
    if (err instanceof AgentNetworkError) return apiError(err.message, err.status);
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const resolved = await resolveHubUserId(req);
    if (!resolved) return apiError("Unauthorized", 401);
    if (!hasCliScope(resolved, "hosts:write")) {
      return apiError("Token lacks hosts:write scope.", 403);
    }
    if (!isDirectCliTokenRequest(req, resolved) && !isSameOriginMutationRequest(req)) {
      return apiError("Forbidden", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 503);
    const db = supabaseAdmin;

    const orgId = await lookupPersonalOrgId(resolved.userId);
    if (!orgId) return apiError("Personal Shared Memory organization is not enabled yet.", 404);

    const rawBody = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!rawBody || typeof rawBody !== "object") {
      return apiError("Invalid JSON body", 400);
    }

    const action = typeof rawBody.action === "string" ? rawBody.action.trim().toLowerCase() : "";

    if (action === "send") {
      const toPeerId = typeof rawBody.toPeerId === "string" ? rawBody.toPeerId.trim() : "";
      const bodyMd = typeof rawBody.body === "string" ? rawBody.body.trim() : "";
      if (!toPeerId || !bodyMd) {
        return apiError("toPeerId and body are required", 400);
      }
      const peers = await listMeshPresence(db, orgId);
      const target = peers.find((p) => p.peerId === toPeerId);
      if (!target) {
        return apiError(`Peer "${toPeerId}" is not online.`, 404);
      }
      const message = await enqueueMeshMessage(db, {
        orgId,
        messageId: randomUUID(),
        threadId: randomUUID(),
        fromPrincipalId: target.principalId,
        toPrincipalId: target.principalId,
        fromPeerId: "cloud:web:dashboard",
        toPeerId: target.peerId,
        kind: "note",
        deliveryMode: "inbox",
        hopDepth: 0,
        traceId: randomUUID(),
        bodyMd,
      });
      return apiSuccess({ ok: true, message }, 201);
    }

    if (action === "broadcast") {
      const bodyMd = typeof rawBody.body === "string" ? rawBody.body.trim() : "";
      if (!bodyMd) {
        return apiError("body is required", 400);
      }
      const peers = await listMeshPresence(db, orgId);
      if (peers.length === 0) {
        return apiSuccess({ ok: true, deliveredCount: 0, delivered: [] });
      }
      const threadId = randomUUID();
      const traceId = randomUUID();
      const delivered = await Promise.all(
        peers.map((target) =>
          enqueueMeshMessage(db, {
            orgId,
            messageId: randomUUID(),
            threadId,
            fromPrincipalId: target.principalId,
            toPrincipalId: target.principalId,
            fromPeerId: "cloud:web:dashboard",
            toPeerId: target.peerId,
            kind: "note",
            deliveryMode: "inbox",
            hopDepth: 0,
            traceId,
            bodyMd,
          }).then((m) => ({ peerId: target.peerId, messageId: m.messageId })),
        ),
      );
      return apiSuccess({ ok: true, deliveredCount: delivered.length, delivered }, 201);
    }

    if (action === "rollback_move") {
      const moveId = typeof rawBody.moveId === "string" ? rawBody.moveId.trim() : "";
      if (!moveId) {
        return apiError("moveId is required", 400);
      }
      const move = await updateSessionMoveState(db, {
        orgId,
        moveId,
        state: "rolled_back",
        purgeBundle: true,
      });
      return apiSuccess({ ok: true, move });
    }

    return apiError('Invalid action (expected "send", "broadcast", or "rollback_move")', 400);
  } catch (err) {
    if (err instanceof AgentNetworkError) return apiError(err.message, err.status);
    return handleApiError(err);
  }
}
