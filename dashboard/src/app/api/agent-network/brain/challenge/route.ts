export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { NextResponse, type NextRequest } from "next/server";

import { issueBrainNonce } from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CHALLENGE_PURPOSE = "token" as const;
const IP_RATE_LIMIT = { limit: 20, windowMs: 60_000 };
const PRINCIPAL_RATE_LIMIT = { limit: 10, windowMs: 60_000 };
const MAX_ACTIVE_CHALLENGES_PER_PRINCIPAL = 5;
const ACTIVE_CHALLENGE_CAP_RETRY_AFTER_SECONDS = 60;

function jsonNoStore(body: unknown, status: number, retryAfter?: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (retryAfter !== undefined) {
    res.headers.set("Retry-After", String(retryAfter));
  }
  return res;
}

export async function POST(req: NextRequest) {
  if (!supabaseAdmin) {
    return jsonNoStore({ error: "Database not configured" }, 503);
  }

  const ipLimit = enforceRateLimit(`brain_challenge_ip:${getIP(req)}`, IP_RATE_LIMIT);
  if (!ipLimit.success) {
    return jsonNoStore(
      { error: "Too Many Requests" },
      429,
      retryAfterSeconds(ipLimit.retryAfterMs),
    );
  }

  const bounded = await readBoundedText(req, 16 * 1024);
  if (!bounded.ok) {
    return jsonNoStore({ error: bounded.error }, bounded.status);
  }
  let body: unknown;
  try {
    body = JSON.parse(bounded.text);
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonNoStore({ error: "Request body must be a JSON object" }, 400);
  }

  const { orgId, principalId } = body as Record<string, unknown>;
  if (
    typeof orgId !== "string" ||
    !UUID_PATTERN.test(orgId) ||
    typeof principalId !== "string" ||
    !UUID_PATTERN.test(principalId)
  ) {
    return jsonNoStore({ error: "orgId and principalId must be valid UUIDs" }, 400);
  }

  const principalLimit = enforceRateLimit(
    `brain_challenge_principal:${orgId}:${principalId}`,
    PRINCIPAL_RATE_LIMIT,
  );
  if (!principalLimit.success) {
    return jsonNoStore(
      { error: "Too Many Requests" },
      429,
      retryAfterSeconds(principalLimit.retryAfterMs),
    );
  }

  try {
    const { data: principal, error } = await supabaseAdmin
      .from("hivra_principals")
      .select("id, org_id, state")
      .eq("org_id", orgId)
      .eq("id", principalId)
      .maybeSingle();

    if (error) {
      return jsonNoStore({ error: "Failed to verify principal" }, 500);
    }
    if (!principal || principal.state !== "joined") {
      return jsonNoStore({ error: "Principal is not eligible for challenge" }, 403);
    }

    const { count: activeCount, error: countError } = await supabaseAdmin
      .from("hivra_brain_join_nonces")
      .select("nonce", { count: "exact", head: true })
      .eq("org_id", orgId)
      .eq("principal_id", principalId)
      .eq("purpose", CHALLENGE_PURPOSE)
      .is("consumed_at", null)
      .gt("expires_at", new Date().toISOString());

    if (countError) {
      return jsonNoStore({ error: "Failed to verify active challenges" }, 500);
    }
    if ((activeCount ?? 0) >= MAX_ACTIVE_CHALLENGES_PER_PRINCIPAL) {
      return jsonNoStore(
        { error: "Too many active challenges for this principal" },
        429,
        ACTIVE_CHALLENGE_CAP_RETRY_AFTER_SECONDS,
      );
    }

    const issued = await issueBrainNonce(supabaseAdmin, {
      orgId,
      principalId,
      purpose: CHALLENGE_PURPOSE,
      ttlSeconds: 300,
    });

    return jsonNoStore({ nonce: issued.nonce, expiresAt: issued.expiresAt }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return jsonNoStore({ error: err.message }, err.status);
    }
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
