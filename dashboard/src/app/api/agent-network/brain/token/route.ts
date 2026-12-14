export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { NextResponse, type NextRequest } from "next/server";

import { consumeBrainNonce } from "@/lib/agent-network/brain-store";
import {
  BRAIN_TOKEN_AUDIENCE,
  issueBrainAccessToken,
  verifyBrainTokenChallenge,
} from "@/lib/agent-network/brain-token";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { ACCESS_TOKEN_TTL_SECONDS } from "@/lib/agent-network/types";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(req: NextRequest) {
  const rl = enforceRateLimit(`brain_token_${getIP(req)}`, { limit: 60, windowMs: 60_000 });
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);
  if (!supabaseAdmin) {
    return jsonNoStore({ error: "Database not configured" }, 503);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonNoStore({ error: "Request body must be a JSON object" }, 400);
  }

  const { orgId, principalId, nonce, signature } = body as Record<string, unknown>;
  if (
    typeof orgId !== "string" ||
    !UUID_PATTERN.test(orgId) ||
    typeof principalId !== "string" ||
    !UUID_PATTERN.test(principalId) ||
    typeof nonce !== "string" ||
    !nonce.trim() ||
    typeof signature !== "string" ||
    !signature.trim()
  ) {
    return jsonNoStore({ error: "orgId, principalId, nonce, and signature are required" }, 400);
  }

  try {
    const { data: principal, error } = await supabaseAdmin
      .from("hivra_principals")
      .select("id, org_id, state, public_key")
      .eq("org_id", orgId)
      .eq("id", principalId)
      .maybeSingle();

    if (error) {
      return jsonNoStore({ error: "Failed to verify principal" }, 500);
    }
    if (!principal) {
      return jsonNoStore({ error: "Principal not found" }, 404);
    }
    if (principal.state !== "joined" || typeof principal.public_key !== "string" || !principal.public_key) {
      return jsonNoStore({ error: "Principal is not joined" }, 403);
    }

    const proof = verifyBrainTokenChallenge({
      publicKey: principal.public_key,
      orgId,
      principalId,
      nonce,
      signature,
    });
    if (!proof.ok) {
      return jsonNoStore({ error: "Invalid challenge signature", reason: proof.reason }, 401);
    }

    const consumed = await consumeBrainNonce(supabaseAdmin, {
      orgId,
      principalId,
      purpose: "token",
      nonce,
    });
    if (!consumed) {
      return jsonNoStore({ error: "Invalid, expired, or already used nonce" }, 401);
    }

    let token: string;
    try {
      token = issueBrainAccessToken({ orgId, principalId });
    } catch {
      return jsonNoStore({ error: "Brain token signing is not configured" }, 503);
    }

    return jsonNoStore(
      {
        token,
        tokenType: "Bearer",
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        audience: BRAIN_TOKEN_AUDIENCE,
      },
      200
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return jsonNoStore({ error: err.message }, err.status);
    }
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
