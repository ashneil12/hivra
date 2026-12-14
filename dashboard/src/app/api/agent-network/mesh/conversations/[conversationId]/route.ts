export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 20;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { getMeshConversation } from "@/lib/agent-network/mesh-conversations-store";
import { authorizeMeshAction } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const MESH_CONVO_GET_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.headers.set(k, v);
  }
  return res;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ conversationId: string }> },
): Promise<NextResponse> {
  if (!supabaseAdmin) return jsonNoStore({ error: "Service unavailable" }, 503);

  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing Bearer access token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid or expired access token" }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_convo_get:${orgId}:${principalId}`, MESH_CONVO_GET_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

  const { conversationId: rawId } = await context.params;
  let conversationId = rawId;
  try {
    conversationId = decodeURIComponent(rawId);
  } catch {
    return jsonNoStore({ error: "Invalid conversation_id" }, 400);
  }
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
    const rawOffset = Number(sp.get("offset") || "0");
    const rawLimit = Number(sp.get("limit") || "100");
    const order = sp.get("order") === "desc" ? "desc" : "asc";

    const result = await getMeshConversation(supabaseAdmin, {
      orgId,
      principalId,
      orgWide: decision.orgKind === "personal",
      conversationId,
      offset: Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0,
      limit: Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 300)) : 100,
      order,
    });
    if (!result) return jsonNoStore({ error: "Conversation not found" }, 404);

    return jsonNoStore(
      {
        ok: true,
        conversation: result.conversation,
        turn_count: result.turns.length,
        turns: result.turns,
      },
      200,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
