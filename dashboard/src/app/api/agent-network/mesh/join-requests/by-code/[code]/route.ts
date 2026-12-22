export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";

import { lookupMeshJoinRequestByCode } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { supabaseAdmin } from "@/lib/supabase";

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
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
