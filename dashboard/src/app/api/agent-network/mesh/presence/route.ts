export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  authorizeMeshAction,
  listMeshPresence,
  MESH_VALID_STATES,
  upsertMeshPresence,
  type MeshPeerState,
} from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { supabaseAdmin } from "@/lib/supabase";

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function GET(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

  const { orgId, principalId } = verified.claims;
  try {
    const decision = await authorizeMeshAction(supabaseAdmin, createSupabaseAuthzStore(supabaseAdmin), {
      orgId,
      principalId,
      action: "presence",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }
    const peers = await listMeshPresence(supabaseAdmin, orgId);
    return jsonNoStore({ ok: true, peers }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}

export async function POST(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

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

  const { orgId, principalId } = verified.claims;
  try {
    const decision = await authorizeMeshAction(supabaseAdmin, createSupabaseAuthzStore(supabaseAdmin), {
      orgId,
      principalId,
      action: "presence",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }

    const peerId = typeof body.peer_id === "string" ? body.peer_id.trim() : "";
    if (!peerId || peerId.length > 160) {
      return jsonNoStore({ error: "peer_id is required (1..160 chars)" }, 400);
    }
    const location = body.location === "cloud" ? "cloud" : "local";
    const rawState = typeof body.state === "string" ? body.state : "idle";
    const state: MeshPeerState = (MESH_VALID_STATES as readonly string[]).includes(rawState)
      ? (rawState as MeshPeerState)
      : "idle";

    const peer = await upsertMeshPresence(supabaseAdmin, {
      orgId,
      principalId, // Strictly stamped from verified token (SM-M7)
      peerId,
      runtime: typeof body.runtime === "string" ? body.runtime : "custom",
      location,
      hostLabel: typeof body.host_label === "string" ? body.host_label : location,
      computerId: typeof body.computer_id === "string" ? body.computer_id : null,
      repoLabel: typeof body.repo_label === "string" ? body.repo_label : null,
      gitBranch: typeof body.git_branch === "string" ? body.git_branch : null,
      state,
      summary: typeof body.summary === "string" ? body.summary : "",
      capabilities: Array.isArray(body.capabilities)
        ? body.capabilities.filter((c): c is string => typeof c === "string").slice(0, 12)
        : [],
      ttlSeconds: typeof body.ttl_seconds === "number" ? body.ttl_seconds : 90,
    });
    return jsonNoStore({ ok: true, peer }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
