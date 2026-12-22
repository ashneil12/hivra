export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import { NextResponse, type NextRequest } from "next/server";

import { authorizeNetworkRequest } from "@/lib/agent-network/authorize";
import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { createMeshArtifactDownloadUrl } from "@/lib/agent-network/mesh-artifact-storage";
import { authorizeMeshAction, getMeshArtifact } from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const ARTIFACT_ID_RE = /^[a-z0-9_-]{6,64}$/;
const MESH_ARTIFACT_GET_RATE_LIMIT = { limit: 120, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.headers.set(k, v);
  }
  return res;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ artifactId: string }> },
) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_artifact_get:${orgId}:${principalId}`, MESH_ARTIFACT_GET_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

  const { artifactId } = await context.params;
  if (!ARTIFACT_ID_RE.test(artifactId)) {
    return jsonNoStore({ error: "Invalid artifactId" }, 400);
  }
  try {
    const authzStore = createSupabaseAuthzStore(supabaseAdmin);
    const decision = await authorizeMeshAction(supabaseAdmin, authzStore, {
      orgId,
      principalId,
      action: "presence",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }

    const artifact = await getMeshArtifact(supabaseAdmin, {
      orgId,
      artifactId,
      includeInlineContent: true,
    });
    if (!artifact) {
      return jsonNoStore({ error: "Artifact not found or expired", code: "artifact_not_found" }, 404);
    }

    if (decision.orgKind !== "personal") {
      const ownerId = artifact.ownerPrincipalId?.toLowerCase();
      if (!ownerId) {
        return jsonNoStore({ error: "Artifact not found or expired", code: "artifact_not_found" }, 404);
      }
      if (ownerId !== principalId.toLowerCase()) {
        const shareDecision = await authorizeNetworkRequest(authzStore, {
          orgId,
          principalId: ownerId,
          action: "a2a.send",
          peerPrincipalId: principalId,
        });
        if (!shareDecision.allow) {
          return jsonNoStore({ error: "Artifact not found or expired", code: "artifact_not_found" }, 404);
        }
      }
    }

    if (artifact.storageBackend === "inline") {
      return jsonNoStore({ ok: true, artifact, download: null }, 200);
    }

    if (!artifact.storageKey) {
      return jsonNoStore({ error: "Artifact storage key missing" }, 500);
    }

    const download = await createMeshArtifactDownloadUrl(supabaseAdmin, {
      storageBackend: artifact.storageBackend,
      storageKey: artifact.storageKey,
    });
    return jsonNoStore({ ok: true, artifact, download }, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: err instanceof Error ? err.message : "Internal Server Error" }, 500);
  }
}
