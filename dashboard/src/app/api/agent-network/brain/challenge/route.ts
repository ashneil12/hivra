export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";

import { isAgentNetworkEnabled } from "@/lib/agent-network/flag";
import { issueBrainNonce } from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(req: NextRequest) {
  if (!isAgentNetworkEnabled()) {
    return jsonNoStore({ error: "Not found" }, 404);
  }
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

  const { orgId, principalId } = body as Record<string, unknown>;
  if (
    typeof orgId !== "string" ||
    !UUID_PATTERN.test(orgId) ||
    typeof principalId !== "string" ||
    !UUID_PATTERN.test(principalId)
  ) {
    return jsonNoStore({ error: "orgId and principalId must be valid UUIDs" }, 400);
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
    if (!principal) {
      return jsonNoStore({ error: "Principal not found" }, 404);
    }
    if (principal.state !== "joined") {
      return jsonNoStore({ error: "Principal is not joined" }, 403);
    }

    const issued = await issueBrainNonce(supabaseAdmin, {
      orgId,
      principalId,
      purpose: "token",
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
