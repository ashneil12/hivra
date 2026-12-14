export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  authorizeMeshAction,
  enqueueMeshMessage,
  listMeshHistory,
  listMeshInbox,
  MESH_DEFAULT_TTL_SECONDS,
  MESH_MAX_TTL_SECONDS,
  MESH_VALID_DELIVERY_MODES,
  MESH_VALID_KINDS,
  targetPeerSupportsCloudWake,
  type MeshDeliveryMode,
  type MeshMessageKind,
} from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_MESH_MESSAGE_BYTES = 64 * 1024;
const MESH_MESSAGE_GET_RATE_LIMIT = { limit: 120, windowMs: 60_000 };
const MESH_MESSAGE_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.headers.set(k, v);
    }
  }
  return res;
}

export async function GET(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_msg_get:${orgId}:${principalId}`, MESH_MESSAGE_GET_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }
  try {
    const decision = await authorizeMeshAction(supabaseAdmin, createSupabaseAuthzStore(supabaseAdmin), {
      orgId,
      principalId,
      action: "presence",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }

    const params = req.nextUrl.searchParams;
    const threadId = params.get("thread")?.trim() || null;
    const wantsHistory = params.get("history") === "1" || params.get("history") === "true" || Boolean(threadId);
    const peerId = params.get("peer")?.trim() || null;
    const rawLimit = params.get("limit");
    const limit = rawLimit ? Math.max(1, Math.min(Number.parseInt(rawLimit, 10) || 50, 200)) : 50;

    if (wantsHistory) {
      const query = params.get("q")?.trim() || null;
      const before = params.get("before")?.trim() || null;
      const messages = await listMeshHistory(supabaseAdmin, {
        orgId,
        principalId,
        orgWide: decision.orgKind === "personal",
        peerId,
        threadId,
        query,
        before,
        limit,
      });
      return jsonNoStore({ ok: true, history: true, threadId, messages }, 200);
    }

    const includeDelivered = params.get("all") === "1";
    const messages = await listMeshInbox(supabaseAdmin, {
      orgId,
      toPrincipalId: principalId,
      toPeerId: peerId,
      includeDelivered,
      limit: Math.min(limit, 100),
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
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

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
    // SM-M6 defense in depth: cloud -> local wake requires personal org AND explicit target cloud_wake opt-in capability.
    // Derive sender locality from server-side presence/principal records rather than trusting from_peer_id alone.
    let senderIsCloud = fromPeerId.toLowerCase().startsWith("cloud:");
    if (
      deliveryMode !== "inbox" &&
      !senderIsCloud &&
      toPeerId.toLowerCase().startsWith("local:") &&
      typeof supabaseAdmin.from === "function"
    ) {
      try {
        const { data: presenceRow, error: presenceError } = await supabaseAdmin
          .from("hivra_mesh_presence")
          .select("location")
          .eq("org_id", orgId)
          .eq("principal_id", principalId)
          .eq("peer_id", fromPeerId)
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
    if (deliveryMode !== "inbox" && senderIsCloud && toPeerId.toLowerCase().startsWith("local:")) {
      const canWake =
        decision.orgKind === "personal" &&
        (await targetPeerSupportsCloudWake(supabaseAdmin, {
          orgId,
          toPeerId,
          toPrincipalId,
        }).catch(() => false));
      if (!canWake) {
        deliveryMode = "inbox";
      }
    }

    const rawMsgId = typeof body.message_id === "string" && UUID_PATTERN.test(body.message_id)
      ? body.message_id
      : randomUUID();
    const threadId = typeof body.thread_id === "string" && body.thread_id.trim()
      ? body.thread_id.trim()
      : randomUUID();
    const inReplyTo = typeof body.in_reply_to === "string" && UUID_PATTERN.test(body.in_reply_to.trim())
      ? body.in_reply_to.trim()
      : null;
    const traceId = typeof body.trace_id === "string" && body.trace_id.trim()
      ? body.trace_id.trim()
      : randomUUID();
    const hopDepth = typeof body.hop_depth === "number" ? body.hop_depth : 0;
    const ttlSeconds =
      typeof body.ttl_seconds === "number" && Number.isFinite(body.ttl_seconds) && body.ttl_seconds > 0
        ? Math.max(60, Math.min(Math.floor(body.ttl_seconds), MESH_MAX_TTL_SECONDS))
        : MESH_DEFAULT_TTL_SECONDS;

    const message = await enqueueMeshMessage(supabaseAdmin, {
      orgId,
      messageId: rawMsgId,
      threadId,
      inReplyTo,
      fromPrincipalId: principalId,
      toPrincipalId,
      fromPeerId,
      toPeerId,
      kind,
      deliveryMode,
      hopDepth,
      traceId,
      bodyMd,
      artifacts: Array.isArray(body.artifacts) ? body.artifacts.slice(0, 10) : [],
      ttlSeconds,
    });

    return jsonNoStore({ ok: true, message }, 201);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
