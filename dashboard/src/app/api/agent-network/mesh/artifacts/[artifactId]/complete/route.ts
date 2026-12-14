export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { authorizeMeshAction, completeMeshArtifact, MESH_MAX_ARTIFACT_BYTES } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const ARTIFACT_ID_RE = /^[a-z0-9_-]{6,64}$/;
const MESH_ARTIFACT_COMPLETE_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.headers.set(k, v);
  }
  return res;
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ artifactId: string }> },
) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_artifact_complete:${orgId}:${principalId}`, MESH_ARTIFACT_COMPLETE_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

  const { artifactId } = await context.params;
  if (!ARTIFACT_ID_RE.test(artifactId)) {
    return jsonNoStore({ error: "Invalid artifactId" }, 400);
  }

  let sha256: string | null = null;
  let sizeBytes: number | null = null;
  try {
    const raw = await req.text();
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.sha256 === "string" && /^[a-fA-F0-9]{64}$/.test(parsed.sha256.trim())) {
        sha256 = parsed.sha256.trim().toLowerCase();
      }
      if (parsed.size_bytes !== undefined) {
        const n = Number(parsed.size_bytes);
        if (!Number.isSafeInteger(n) || n < 1 || n > MESH_MAX_ARTIFACT_BYTES) {
          return jsonNoStore({ error: "Invalid size_bytes" }, 422);
        }
        sizeBytes = n;
      }
    }
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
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
    const artifact = await completeMeshArtifact(supabaseAdmin, {
      orgId,
      artifactId,
      ownerPrincipalId: principalId,
      sha256,
      sizeBytes,
    });
    return jsonNoStore({ ok: true, artifact }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
