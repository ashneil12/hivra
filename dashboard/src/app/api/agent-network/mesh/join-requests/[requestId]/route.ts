export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

import { pollMeshJoinRequest } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { trimTrailingSlashes } from "@/lib/string-utils";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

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

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ requestId: string }> },
) {
  const rl = enforceRateLimit(`mesh_join_poll_${getIP(req)}`, { limit: 120, windowMs: 60_000 });
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);

  const { requestId } = await context.params;
  if (!UUID_PATTERN.test(requestId)) {
    return jsonNoStore({ error: "Invalid requestId" }, 400);
  }
  const pollToken =
    req.headers.get("x-hivra-poll-token")?.trim() ||
    req.nextUrl.searchParams.get("poll_token")?.trim() ||
    "";
  if (pollToken.length < 32) {
    return jsonNoStore({ error: "Missing poll_token" }, 401);
  }

  try {
    const pollTokenHash = createHash("sha256").update(pollToken, "utf8").digest("hex");
    const result = await pollMeshJoinRequest(supabaseAdmin, { requestId, pollTokenHash });
    const origin = resolveOrigin(req);

    if (result.status === "approved" && result.orgId && result.principalId && result.joinNonce) {
      return jsonNoStore(
        {
          ok: true,
          status: "approved",
          org_id: result.orgId,
          principal_id: result.principalId,
          nonce: result.joinNonce,
          peer_id: result.peerId,
          alias: result.alias,
          name: result.name,
          runtime: result.runtime,
          location: result.location,
          gateway_url: origin,
        },
        200,
      );
    }

    return jsonNoStore(
      {
        ok: true,
        status: result.status,
        expires_at: result.expiresAt,
      },
      200,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
