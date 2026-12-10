export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  authorizeMeshAction,
  enqueueMeshMessage,
  listMeshInbox,
  MESH_VALID_DELIVERY_MODES,
  MESH_VALID_KINDS,
  type MeshDeliveryMode,
  type MeshMessageKind,
} from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_MESH_MESSAGE_BYTES = 64 * 1024;
const MESH_MESSAGE_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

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
    const toPeerId = req.nextUrl.searchParams.get("peer");
    const includeDelivered = req.nextUrl.searchParams.get("all") === "1";
    const messages = await listMeshInbox(supabaseAdmin, {
      orgId,
      toPrincipalId: principalId,
      toPeerId,
      includeDelivered,
    });
    return jsonNoStore({ ok: true, messages }, 200);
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

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_msg_post:${orgId}:${principalId}`, MESH_MESSAGE_RATE_LIMIT);
  if (!rl.success) return jsonNoStore({ error: "Too Many Requests" }, 429);

  const bounded = await readBoundedText(req, MAX_MESH_MESSAGE_BYTES);
  if (!bounded.ok) return jsonNoStore({ error: bounded.error }, bounded.status);

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(bounded.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonNoStore({ error: "Request body must be a JSON object" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
  }
  const toPrincipalId = typeof body.to_principal_id === "string" ? body.to_principal_id.trim() : "";
  const fromPeerId = typeof body.from_peer_id === "string" ? body.from_peer_id.trim() : "";
  const toPeerId = typeof body.to_peer_id === "string" ? body.to_peer_id.trim() : "";
  const bodyMd = typeof body.body === "string" ? body.body : "";

  if (!UUID_PATTERN.test(toPrincipalId)) {
    return jsonNoStore({ error: "to_principal_id must be a valid UUID" }, 400);
  }
  if (!fromPeerId || !toPeerId || !bodyMd.trim()) {
    return jsonNoStore({ error: "from_peer_id, to_peer_id, and body are required" }, 400);
  }

  try {
    const decision = await authorizeMeshAction(supabaseAdmin, createSupabaseAuthzStore(supabaseAdmin), {
      orgId,
      principalId,
      peerPrincipalId: toPrincipalId,
      action: "send",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }

    const rawKind = typeof body.kind === "string" ? body.kind : "note";
    const kind: MeshMessageKind = (MESH_VALID_KINDS as readonly string[]).includes(rawKind)
      ? (rawKind as MeshMessageKind)
      : "note";
    const rawDelivery = typeof body.delivery_mode === "string" ? body.delivery_mode : "inbox";
    let deliveryMode: MeshDeliveryMode = (MESH_VALID_DELIVERY_MODES as readonly string[]).includes(rawDelivery)
      ? (rawDelivery as MeshDeliveryMode)
      : "inbox";
    // SM-M6 defense in depth: cloud peers cannot request remote wake on a local laptop.
    // Derive sender locality from server-side presence/principal records rather than trusting from_peer_id alone.
    let senderIsCloud = fromPeerId.toLowerCase().startsWith("cloud:");
    if (!senderIsCloud && toPeerId.toLowerCase().startsWith("local:") && typeof supabaseAdmin.from === "function") {
      try {
        const { data: presenceRow, error: presenceError } = await supabaseAdmin
          .from("hivra_mesh_presence")
          .select("location")
          .eq("org_id", orgId)
          .eq("principal_id", principalId)
          .maybeSingle();
        if (presenceError || presenceRow?.location === "cloud") {
          senderIsCloud = true;
        } else if (!presenceRow) {
          const { data: principalRow, error: principalError } = await supabaseAdmin
            .from("hivra_principals")
            .select("kind")
            .eq("org_id", orgId)
            .eq("id", principalId)
            .maybeSingle();
          if (principalError || principalRow?.kind === "agent" || principalRow?.kind === "cloud") {
            senderIsCloud = true;
          }
        }
      } catch {
        // Fail closed on wake downgrade if locality lookup fails.
        senderIsCloud = true;
      }
    }
    if (senderIsCloud && toPeerId.toLowerCase().startsWith("local:")) {
      deliveryMode = "inbox";
    }

    const rawMsgId = typeof body.message_id === "string" && UUID_PATTERN.test(body.message_id)
      ? body.message_id
      : randomUUID();
    const threadId = typeof body.thread_id === "string" && body.thread_id.trim()
      ? body.thread_id.trim()
      : randomUUID();
    const traceId = typeof body.trace_id === "string" && body.trace_id.trim()
      ? body.trace_id.trim()
      : randomUUID();
    const hopDepth = typeof body.hop_depth === "number" ? body.hop_depth : 0;

    const message = await enqueueMeshMessage(supabaseAdmin, {
      orgId,
      messageId: rawMsgId,
      threadId,
      fromPrincipalId: principalId, // Strictly stamped from verified token (SM-M7)
      toPrincipalId,
      fromPeerId,
      toPeerId,
      kind,
      deliveryMode,
      hopDepth,
      traceId,
      bodyMd,
      artifacts: Array.isArray(body.artifacts) ? body.artifacts.slice(0, 10) : [],
    });

    return jsonNoStore({ ok: true, message }, 201);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
