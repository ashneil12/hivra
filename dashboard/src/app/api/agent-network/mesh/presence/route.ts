export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  authorizeMeshAction,
  listMeshPresence,
  MESH_VALID_STATES,
  upsertMeshPresence,
  type MeshPeerState,
  type MeshPresenceRecord,
} from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const MAX_MESH_PRESENCE_BYTES = 64 * 1024;
const MAX_MESH_PRESENCE_BATCH = 25;
const PRESENCE_UPSERT_CONCURRENCY = 4;
const MESH_PRESENCE_GET_RATE_LIMIT = { limit: 120, windowMs: 60_000 };
const MESH_PRESENCE_POST_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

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

interface ParsedPresenceItem {
  peerId: string;
  runtime: string;
  location: "local" | "cloud";
  hostLabel: string;
  computerId: string | null;
  repoLabel: string | null;
  gitBranch: string | null;
  state: MeshPeerState;
  summary: string;
  capabilities: string[];
  ttlSeconds: number;
}

function parsePresenceItem(raw: unknown): { ok: true; item: ParsedPresenceItem } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Each presence entry must be a JSON object" };
  }
  const entry = raw as Record<string, unknown>;
  const peerId = typeof entry.peer_id === "string" ? entry.peer_id.trim() : "";
  if (!peerId || peerId.length > 160) {
    return { ok: false, error: "peer_id is required (1..160 chars)" };
  }
  const location = entry.location === "cloud" ? "cloud" : "local";
  const rawState = typeof entry.state === "string" ? entry.state : "idle";
  const state: MeshPeerState = (MESH_VALID_STATES as readonly string[]).includes(rawState)
    ? (rawState as MeshPeerState)
    : "idle";
  const rawTtl = typeof entry.ttl_seconds === "number" && Number.isFinite(entry.ttl_seconds) ? entry.ttl_seconds : 90;
  const ttlSeconds = Math.max(15, Math.min(300, Math.round(rawTtl)));

  const runtime = typeof entry.runtime === "string" ? entry.runtime.trim().slice(0, 64) : "";
  const hostLabel = typeof entry.host_label === "string" ? entry.host_label.trim().slice(0, 120) : "";
  const computerId = typeof entry.computer_id === "string" ? entry.computer_id.trim().slice(0, 120) : "";
  return {
    ok: true,
    item: {
      peerId,
      runtime: runtime || "custom",
      location,
      hostLabel: hostLabel || location,
      computerId: computerId || null,
      repoLabel: typeof entry.repo_label === "string" ? entry.repo_label.slice(0, 160) : null,
      gitBranch: typeof entry.git_branch === "string" ? entry.git_branch.slice(0, 120) : null,
      state,
      summary: typeof entry.summary === "string" ? entry.summary.slice(0, 240) : "",
      capabilities: Array.isArray(entry.capabilities)
        ? entry.capabilities
            .filter((c): c is string => typeof c === "string")
            .map((c) => c.trim().slice(0, 40))
            .filter(Boolean)
            .slice(0, 12)
        : [],
      ttlSeconds,
    },
  };
}

export async function GET(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_presence_get:${orgId}:${principalId}`, MESH_PRESENCE_GET_RATE_LIMIT);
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

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_presence_post:${orgId}:${principalId}`, MESH_PRESENCE_POST_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

  const bounded = await readBoundedText(req, MAX_MESH_PRESENCE_BYTES);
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

  const isBatch = Array.isArray(body.peers);
  const parsedItems: ParsedPresenceItem[] = [];
  if (isBatch) {
    const rawPeers = body.peers as unknown[];
    if (rawPeers.length === 0 || rawPeers.length > MAX_MESH_PRESENCE_BATCH) {
      return jsonNoStore(
        { error: `peers must contain between 1 and ${MAX_MESH_PRESENCE_BATCH} entries` },
        400,
      );
    }
    const deduped = new Map<string, ParsedPresenceItem>();
    for (const raw of rawPeers) {
      const parsed = parsePresenceItem(raw);
      if (!parsed.ok) return jsonNoStore({ error: parsed.error }, 400);
      deduped.set(parsed.item.peerId, parsed.item);
    }
    parsedItems.push(...deduped.values());
  } else {
    const parsed = parsePresenceItem(body);
    if (!parsed.ok) return jsonNoStore({ error: parsed.error }, 400);
    parsedItems.push(parsed.item);
  }

  if (req.signal?.aborted) {
    return new NextResponse(null, { status: 499 });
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
    if (req.signal?.aborted) {
      return new NextResponse(null, { status: 499 });
    }

    const db = supabaseAdmin;
    if (!isBatch) {
      const item = parsedItems[0];
      const peer = await upsertMeshPresence(db, {
        orgId,
        principalId, // Strictly stamped from verified token (SM-M7)
        ...item,
      });
      return jsonNoStore({ ok: true, peer }, 200);
    }

    const peers: MeshPresenceRecord[] = [];
    for (let i = 0; i < parsedItems.length; i += PRESENCE_UPSERT_CONCURRENCY) {
      if (req.signal?.aborted) {
        return new NextResponse(null, { status: 499 });
      }
      const chunk = parsedItems.slice(i, i + PRESENCE_UPSERT_CONCURRENCY);
      const saved = await Promise.all(
        chunk.map((item) =>
          upsertMeshPresence(db, {
            orgId,
            principalId, // Strictly stamped from verified token (SM-M7)
            ...item,
          }),
        ),
      );
      peers.push(...saved);
    }
    return jsonNoStore({ ok: true, peers }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
