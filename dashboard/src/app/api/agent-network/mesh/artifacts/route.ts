export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import { createHash, randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import {
  buildMeshArtifactStorageKey,
  createMeshArtifactUploadUrl,
} from "@/lib/agent-network/mesh-artifact-storage";
import {
  authorizeMeshAction,
  createMeshArtifact,
  getMeshArtifact,
  isBlockedArtifactFilename,
  listMeshArtifacts,
  MESH_DEFAULT_TTL_SECONDS,
  MESH_MAX_ARTIFACT_BYTES,
  MESH_MAX_INLINE_ARTIFACT_BYTES,
  MESH_MAX_TTL_SECONDS,
  MESH_VALID_ARTIFACT_KINDS,
  sanitizeArtifactFilename,
  type MeshArtifactKind,
} from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, createSupabaseAuthzStore } from "@/lib/agent-network/store";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const ARTIFACT_ID_RE = /^[a-z0-9_-]{6,64}$/;
const MESH_ARTIFACTS_GET_RATE_LIMIT = { limit: 120, windowMs: 60_000 };
const MESH_ARTIFACTS_POST_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

function jsonNoStore(body: unknown, status: number, extraHeaders?: Record<string, string>): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.headers.set(k, v);
  }
  return res;
}

function inferKindFromContentType(contentType: string, fallback: MeshArtifactKind = "file"): MeshArtifactKind {
  const ct = contentType.toLowerCase();
  if (ct.startsWith("video/")) return "video";
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("audio/")) return "audio";
  if (ct === "application/zip" || ct === "application/gzip" || ct === "application/x-tar") return "archive";
  if (ct === "text/x-diff") return "diff";
  return fallback;
}

export async function GET(req: NextRequest) {
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);
  const token = extractBearerBrainToken(req.headers.get("authorization"));
  if (!token) return jsonNoStore({ error: "Missing bearer token" }, 401);
  const verified = verifyBrainAccessToken(token);
  if (!verified.ok) return jsonNoStore({ error: "Invalid bearer token", reason: verified.reason }, 401);

  const { orgId, principalId } = verified.claims;
  const rl = enforceRateLimit(`mesh_artifacts_get:${orgId}:${principalId}`, MESH_ARTIFACTS_GET_RATE_LIMIT);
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
    const threadId = req.nextUrl.searchParams.get("thread")?.trim() || null;
    const rawLimit = req.nextUrl.searchParams.get("limit");
    const limit = rawLimit ? Math.max(1, Math.min(Number.parseInt(rawLimit, 10) || 50, 100)) : 50;
    const ownerPrincipalId = decision.orgKind === "personal" ? null : principalId;
    const rawArtifacts = await listMeshArtifacts(supabaseAdmin, {
      orgId,
      threadId,
      limit,
      ownerPrincipalId,
    });
    const artifacts =
      decision.orgKind === "personal"
        ? rawArtifacts
        : rawArtifacts.filter(
            (a) => a.ownerPrincipalId?.toLowerCase() === principalId.toLowerCase(),
          );
    return jsonNoStore({ ok: true, artifacts }, 200);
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
  const rl = enforceRateLimit(`mesh_artifacts_post:${orgId}:${principalId}`, MESH_ARTIFACTS_POST_RATE_LIMIT);
  if (!rl.success) {
    return jsonNoStore({ error: "Too Many Requests" }, 429, {
      "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
    });
  }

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

  try {
    const decision = await authorizeMeshAction(supabaseAdmin, createSupabaseAuthzStore(supabaseAdmin), {
      orgId,
      principalId,
      action: "presence",
    });
    if (!decision.allow) {
      return jsonNoStore({ error: "Forbidden", reason: decision.reason }, 403);
    }

    const rawName = typeof body.name === "string" ? body.name.trim() : "";
    if (!rawName) {
      return jsonNoStore({ error: "name is required" }, 400);
    }
    const cleanName = sanitizeArtifactFilename(rawName);
    if (isBlockedArtifactFilename(cleanName)) {
      return jsonNoStore({ error: `Refused to share sensitive or invalid filename: ${cleanName}` }, 422);
    }

    const contentType =
      typeof body.content_type === "string" && body.content_type.trim()
        ? body.content_type.trim().slice(0, 120)
        : "application/octet-stream";
    const rawKind = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "";
    const kind: MeshArtifactKind = (MESH_VALID_ARTIFACT_KINDS as readonly string[]).includes(rawKind)
      ? (rawKind as MeshArtifactKind)
      : inferKindFromContentType(contentType, "file");

    const fromPeerId =
      typeof body.from_peer_id === "string" && body.from_peer_id.trim()
        ? body.from_peer_id.trim()
        : `principal:${principalId}`;
    const threadId = typeof body.thread_id === "string" && body.thread_id.trim() ? body.thread_id.trim() : null;
    const requestedId = typeof body.artifact_id === "string" ? body.artifact_id.trim().toLowerCase() : "";
    const artifactId = ARTIFACT_ID_RE.test(requestedId)
      ? requestedId
      : `art_${randomBytes(8).toString("hex")}`;
    const ttlSeconds =
      typeof body.ttl_seconds === "number" && Number.isFinite(body.ttl_seconds) && body.ttl_seconds > 0
        ? Math.max(300, Math.min(Math.floor(body.ttl_seconds), MESH_MAX_TTL_SECONDS))
        : MESH_DEFAULT_TTL_SECONDS;

    const inlineText = typeof body.content === "string" ? body.content : null;
    if (inlineText !== null) {
      const byteLen = Buffer.byteLength(inlineText, "utf8");
      if (byteLen < 1 || byteLen > MESH_MAX_INLINE_ARTIFACT_BYTES) {
        return jsonNoStore(
          { error: `Inline content must be 1..${MESH_MAX_INLINE_ARTIFACT_BYTES} bytes; use presigned upload for larger or binary files` },
          422,
        );
      }
      const sha256 = createHash("sha256").update(inlineText, "utf8").digest("hex");
      const artifact = await createMeshArtifact(supabaseAdmin, {
        orgId,
        artifactId,
        ownerPrincipalId: principalId,
        fromPeerId,
        threadId,
        name: cleanName,
        kind,
        contentType: contentType === "application/octet-stream" ? "text/plain" : contentType,
        sizeBytes: byteLen,
        sha256,
        storageBackend: "inline",
        inlineContent: inlineText,
        status: "ready",
        ttlSeconds,
      });
      return jsonNoStore({ ok: true, artifact, upload: null }, 201);
    }

    const sizeBytes = Number(body.size_bytes);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MESH_MAX_ARTIFACT_BYTES) {
      return jsonNoStore(
        { error: `size_bytes must be an integer between 1 and ${MESH_MAX_ARTIFACT_BYTES}` },
        422,
      );
    }
    const sha256 = typeof body.sha256 === "string" && /^[a-fA-F0-9]{64}$/.test(body.sha256.trim())
      ? body.sha256.trim().toLowerCase()
      : null;

    if (ARTIFACT_ID_RE.test(requestedId)) {
      const existing = await getMeshArtifact(supabaseAdmin, {
        orgId,
        artifactId,
        includeInlineContent: false,
      });
      if (existing && existing.ownerPrincipalId?.toLowerCase() !== principalId.toLowerCase()) {
        return jsonNoStore({ error: "artifact_id already owned by another principal" }, 409);
      }
    }

    const storageKey = buildMeshArtifactStorageKey(orgId, artifactId, cleanName);
    const upload = await createMeshArtifactUploadUrl(supabaseAdmin, {
      storageKey,
      contentType,
      sizeBytes,
    });
    const artifact = await createMeshArtifact(supabaseAdmin, {
      orgId,
      artifactId,
      ownerPrincipalId: principalId,
      fromPeerId,
      threadId,
      name: cleanName,
      kind,
      contentType,
      sizeBytes,
      sha256,
      storageBackend: upload.backend,
      storageKey,
      status: "pending",
      ttlSeconds,
    });

    return jsonNoStore({ ok: true, artifact, upload }, 201);
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: err instanceof Error ? err.message : "Internal Server Error" }, 500);
  }
}
