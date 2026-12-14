export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { ackMeshMessage, authorizeMeshAction } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MESH_MSG_ACK_RATE_LIMIT = { limit: 180, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.headers.set(k, v);
  }
  return res;
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ messageId: string }> },
) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_msg_ack:${orgId}:${principalId}`, MESH_MSG_ACK_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

  const { messageId } = await context.params;
  if (!UUID_PATTERN.test(messageId)) {
    return jsonNoStore({ error: "Invalid messageId" }, 400);
  }

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > 8_192) {
    return jsonNoStore({ error: "Request body too large" }, 413);
  }
  let status: "delivered" | "answered" | "rejected" = "delivered";
  try {
    const raw = await req.text();
    if (Buffer.byteLength(raw, "utf8") > 8_192) {
      return jsonNoStore({ error: "Request body too large" }, 413);
    }
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.status === "answered" || parsed.status === "rejected" || parsed.status === "delivered") {
        status = parsed.status;
      }
    }
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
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
    const message = await ackMeshMessage(supabaseAdmin, {
      orgId,
      messageId,
      toPrincipalId: principalId,
      status,
    });
    return jsonNoStore({ ok: true, message }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
