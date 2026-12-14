export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

import {
  createMeshJoinRequest,
  generateMeshJoinUserCode,
} from "@/lib/agent-network/mesh-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { trimTrailingSlashes } from "@/lib/string-utils";
import { supabaseAdmin } from "@/lib/supabase";

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

function resolveOrigin(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return trimTrailingSlashes(configured);
  return trimTrailingSlashes(req.nextUrl.origin);
}

export async function POST(req: NextRequest) {
  const rl = enforceRateLimit(`mesh_join_start_${getIP(req)}`, { limit: 20, windowMs: 60_000 });
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonNoStore({ error: "Request body must be a JSON object" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
  }

  const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
  if (!name) {
    return jsonNoStore({ error: "name is required (1..120 chars)" }, 400);
  }
  const runtime =
    typeof body.runtime === "string" && body.runtime.trim()
      ? body.runtime.trim().toLowerCase().slice(0, 64)
      : "custom";
  const alias =
    typeof body.alias === "string" && body.alias.trim()
      ? body.alias.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 64)
      : null;
  const location = body.location === "local" ? "local" : "cloud";

  try {
    const requestId = randomUUID();
    const userCode = generateMeshJoinUserCode();
    const pollToken = randomBytes(32).toString("hex");
    const pollTokenHash = createHash("sha256").update(pollToken, "utf8").digest("hex");

    const created = await createMeshJoinRequest(supabaseAdmin, {
      requestId,
      userCode,
      pollTokenHash,
      name,
      runtime,
      alias,
      location,
      ttlSeconds: 600,
    });

    const origin = resolveOrigin(req);
    return jsonNoStore(
      {
        ok: true,
        request_id: created.requestId,
        user_code: created.userCode,
        poll_token: pollToken,
        approve_url: `${origin}/dashboard/mesh-join?code=${encodeURIComponent(created.userCode)}`,
        expires_at: created.expiresAt,
        poll_interval_ms: 2000,
      },
      201,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
