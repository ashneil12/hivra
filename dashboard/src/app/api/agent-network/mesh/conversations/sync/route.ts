export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 60;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { upsertMeshConversation } from "@/lib/agent-network/mesh-conversations-store";
import { authorizeMeshAction } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const MESH_CONVOS_SYNC_RATE_LIMIT = { limit: 180, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.headers.set(k, v);
  }
  return res;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!supabaseAdmin) return jsonNoStore({ error: "Service unavailable" }, 503);

  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing Bearer access token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid or expired access token" }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_convos_sync:${orgId}:${principalId}`, MESH_CONVOS_SYNC_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

  let body: { conversations?: Array<Record<string, unknown>> };
  try {
    const rawText = await req.text();
    if (rawText.length > 4 * 1024 * 1024) {
      return jsonNoStore({ error: "Request body too large (max 4 MB per sync batch)" }, 413);
    }
    body = JSON.parse(rawText) as { conversations?: Array<Record<string, unknown>> };
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
  }

  const items = Array.isArray(body?.conversations) ? body.conversations.slice(0, 50) : [];
  if (items.length === 0) {
    return jsonNoStore({ error: "conversations array is required" }, 400);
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

    const syncedIds: string[] = [];
    const failedItems: Array<{ conversation_id: string; error: string }> = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const conversationId = typeof item.conversation_id === "string" ? item.conversation_id.trim() : "";
      if (!conversationId) continue;

      const rawTurns = Array.isArray(item.turns) ? item.turns : undefined;
      const turns = rawTurns?.map((t: unknown, i: number) => {
        const rec = (t && typeof t === "object" ? t : {}) as Record<string, unknown>;
        const role = String(rec.role || "user");
        const validRole =
          role === "user" || role === "assistant" || role === "system" || role === "tool_summary"
            ? role
            : "user";
        return {
          turnIndex: typeof rec.turn_index === "number" && Number.isInteger(rec.turn_index) ? rec.turn_index : i,
          role: validRole as "user" | "assistant" | "system" | "tool_summary",
          authorLabel: typeof rec.author_label === "string" ? rec.author_label : null,
          bodyMd: typeof rec.body_md === "string" ? rec.body_md : "",
          createdAt: typeof rec.created_at === "string" ? rec.created_at : null,
        };
      });

      try {
      const saved = await upsertMeshConversation(supabaseAdmin, {
        orgId,
        conversationId,
        sourcePeerId: typeof item.source_peer_id === "string" && item.source_peer_id.trim()
          ? item.source_peer_id.trim()
          : `principal:${principalId}`,
        sourcePrincipalId: principalId,
        agentRuntime: typeof item.agent_runtime === "string" && item.agent_runtime.trim()
          ? item.agent_runtime.trim()
          : "custom",
        hostLabel: typeof item.host_label === "string" ? item.host_label : null,
        projectLabel: typeof item.project_label === "string" ? item.project_label : null,
        title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : "Untitled conversation",
        summary: typeof item.summary === "string" ? item.summary : null,
        turnCount: typeof item.turn_count === "number" ? item.turn_count : turns?.length ?? 0,
        firstMessageAt: typeof item.first_message_at === "string" ? item.first_message_at : null,
        lastMessageAt: typeof item.last_message_at === "string" ? item.last_message_at : null,
        contentHash: typeof item.content_hash === "string" ? item.content_hash : null,
        metadata: item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
          ? (item.metadata as Record<string, unknown>)
          : {},
        turns,
      });
      syncedIds.push(saved.conversationId);
      } catch (itemErr) {
        failedItems.push({
          conversation_id: conversationId,
          error: itemErr instanceof Error ? itemErr.message : "sync failed",
        });
      }
    }

    return jsonNoStore(
      { ok: true, synced: syncedIds.length, conversation_ids: syncedIds, failed: failedItems.length, errors: failedItems },
      200,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
