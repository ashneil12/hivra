export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  getMeshConversationsStats,
  listMeshConversations,
} from "@/lib/agent-network/mesh-conversations-store";
import { authorizeMeshAction } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { supabaseAdmin } from "@/lib/supabase";

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!supabaseAdmin) return jsonNoStore({ error: "Service unavailable" }, 503);

  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing Bearer access token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid or expired access token" }, 401);

  const { orgId, principalId } = verified.claims;
  try {
    const decision = await authorizeMeshAction(supabaseAdmin, createSupabaseAuthzStore(supabaseAdmin), {
      orgId,
      principalId,
      action: "presence",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }

    const sp = req.nextUrl.searchParams;
    const rawLimit = Number(sp.get("limit") || "50");
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 199)) : 50;

    const filter = {
      orgId,
      principalId,
      orgWide: decision.orgKind === "personal",
      query: sp.get("q") || sp.get("query"),
      runtime: sp.get("runtime"),
      project: sp.get("project"),
      peerId: sp.get("peer") || sp.get("peer_id"),
    };
    const [rawConversations, stats] = await Promise.all([
      listMeshConversations(supabaseAdmin, {
        ...filter,
        before: sp.get("before"),
        limit: Math.min(limit + 1, 200),
      }),
      getMeshConversationsStats(supabaseAdmin, filter).catch(() => ({ totalCount: 0, projects: [] })),
    ]);
    const hasMore = rawConversations.length > limit;
    const conversations = hasMore ? rawConversations.slice(0, limit) : rawConversations;
    const totalCount = Math.max(stats.totalCount, conversations.length);
    const nextBefore =
      hasMore && conversations.length > 0
        ? conversations[conversations.length - 1]?.lastMessageAt ?? null
        : null;

    return jsonNoStore(
      {
        ok: true,
        count: conversations.length,
        total_count: totalCount,
        has_more: hasMore,
        next_before: nextBefore,
        projects: stats.projects,
        conversations,
      },
      200,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
