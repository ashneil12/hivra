export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";

import { isAgentPublicKey, verifyAgentKeyProof } from "@/lib/agent-network/agent-key";
import { grantPersonalAgentOrgWrite } from "@/lib/agent-network/brain-consent";
import { consumeBrainNonce, getOrgBrainConfig } from "@/lib/agent-network/brain-store";
import {
  AgentNetworkError,
  registerPrincipalKey,
  transitionPrincipal,
} from "@/lib/agent-network/store";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(req: NextRequest) {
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

  const { orgId, principalId, publicKey, nonce, signature } = body as Record<string, unknown>;
  if (
    typeof orgId !== "string" ||
    !UUID_PATTERN.test(orgId) ||
    typeof principalId !== "string" ||
    !UUID_PATTERN.test(principalId) ||
    typeof publicKey !== "string" ||
    !publicKey.trim() ||
    typeof nonce !== "string" ||
    !nonce.trim() ||
    typeof signature !== "string" ||
    !signature.trim()
  ) {
    return jsonNoStore(
      { error: "orgId, principalId, publicKey, nonce, and signature are required" },
      400
    );
  }

  try {
    const { data: principal, error } = await supabaseAdmin
      .from("hivra_principals")
      .select("id, org_id, state, owner_user_id")
      .eq("org_id", orgId)
      .eq("id", principalId)
      .maybeSingle();

    if (error) {
      return jsonNoStore({ error: "Failed to verify principal" }, 500);
    }
    if (!principal) {
      return jsonNoStore({ error: "Principal not found" }, 404);
    }
    if (principal.state !== "pending") {
      return jsonNoStore({ error: "Principal is not pending join" }, 409);
    }

    // Validate key format and signature proof BEFORE consuming the single-use join nonce
    // so an attacker or malformed client cannot permanently burn a pending agent's nonce.
    if (!isAgentPublicKey(publicKey)) {
      return jsonNoStore({ error: "The key must be a raw Ed25519 public key" }, 422);
    }
    const proof = verifyAgentKeyProof({ orgId, principalId, publicKey, nonce, signature });
    if (!proof.ok) {
      return jsonNoStore({ error: `Key proof of possession failed (${proof.reason})` }, 422);
    }

    const consumed = await consumeBrainNonce(supabaseAdmin, {
      orgId,
      principalId,
      purpose: "join",
      nonce,
    });
    if (!consumed) {
      return jsonNoStore({ error: "Invalid, expired, or already used join nonce" }, 401);
    }

    const actorUserId = String(principal.owner_user_id);

    await registerPrincipalKey(supabaseAdmin, {
      orgId,
      principalId,
      publicKey,
      nonce,
      signature,
      actorUserId,
    });

    await transitionPrincipal(supabaseAdmin, {
      orgId,
      principalId,
      to: "joined",
      actorUserId,
    });

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id, kind")
      .eq("id", orgId)
      .maybeSingle();
    if (orgError) {
      return jsonNoStore({ error: "Failed to load organization" }, 500);
    }

    if (org?.kind === "personal") {
      const brainConfig = await getOrgBrainConfig(supabaseAdmin, orgId);
      if (brainConfig?.sharedMemoryOptedInAt && !brainConfig.sharedMemoryOptedOutAt) {
        await grantPersonalAgentOrgWrite(supabaseAdmin, {
          orgId,
          principalId,
          actorUserId,
        });
      }
    }

    return jsonNoStore({ joined: true, orgId, principalId }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return jsonNoStore({ error: err.message }, err.status);
    }
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
