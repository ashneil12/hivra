export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";

import { listMeshPresence } from "@/lib/agent-network/mesh-store";
import { listSessionMoves } from "@/lib/agent-network/move-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { supabaseAdmin } from "@/lib/supabase";

export async function GET(req: NextRequest) {
  try {
    const resolved = await resolveHubUserId(req);
    if (!resolved) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", resolved.userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) {
      return apiSuccess({ peers: [], recentMessages: [], moves: [] });
    }

    const orgId = String(org.id);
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
