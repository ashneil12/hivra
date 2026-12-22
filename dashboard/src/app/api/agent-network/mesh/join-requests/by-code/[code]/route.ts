export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { NextResponse, type NextRequest } from "next/server";

import { lookupMeshJoinRequestByCode } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const MESH_JOIN_BY_CODE_RATE_LIMIT = { limit: 30, windowMs: 60_000 };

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
  context: { params: Promise<{ code: string }> },
) {
  const resolved = await resolveHubUserId(req);
  if (!resolved) return jsonNoStore({ error: "Unauthorized" }, 401);
  if (!hasCliScope(resolved, "hosts:read")) {
    return jsonNoStore({ error: "Token lacks hosts:read scope" }, 403);
  }
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const rl = enforceRateLimit(`mesh_join_by_code:${resolved.userId}`, MESH_JOIN_BY_CODE_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

  const { code } = await context.params;
  try {
    const preview = await lookupMeshJoinRequestByCode(supabaseAdmin, code);
    if (!preview) {
      return jsonNoStore({ error: "Join code not found" }, 404);
    }
    return jsonNoStore({ ok: true, request: preview }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
