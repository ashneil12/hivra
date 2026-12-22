export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 15;

import { NextResponse, type NextRequest } from "next/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  optInPersonalSharedMemory,
  SHARED_MEMORY_CONSENT_VERSION,
} from "@/lib/agent-network/brain-consent";
import { isExternalClientKind } from "@/lib/agent-network/brain-port-prompt";
import { getOrgBrainConfig, registerExternalBrainClient } from "@/lib/agent-network/brain-store";
import type { ExternalClientKind } from "@/lib/agent-network/brain-types";
import {
  lookupMeshJoinRequestByCode,
  normalizeMeshJoinUserCode,
  resolveMeshJoinRequest,
} from "@/lib/agent-network/mesh-store";
import { AgentNetworkError, appendAudit } from "@/lib/agent-network/store";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { supabaseAdmin } from "@/lib/supabase";

function jsonNoStore(body: unknown, status: number): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

function slugSegment(raw: string, fallback: string): string {
  const cleaned = String(raw || "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = cleaned.length;
  while (start < end && cleaned[start] === "-") start += 1;
  while (end > start && cleaned[end - 1] === "-") end -= 1;
  return cleaned.slice(start, end).slice(0, 32) || fallback;
}

function mapRuntimeToClientKind(runtime: string): ExternalClientKind {
  const norm = String(runtime || "").trim().toLowerCase().replace(/-/g, "_");
  if (isExternalClientKind(norm)) return norm;
  if (norm === "agy") return "antigravity";
  return "custom_app";
}

export async function POST(req: NextRequest) {
  const resolved = await resolveHubUserId(req);
  if (!resolved) return jsonNoStore({ error: "Unauthorized" }, 401);
  if (!hasCliScope(resolved, "hosts:write")) {
    return jsonNoStore({ error: "Token lacks hosts:write scope" }, 403);
  }
  if (!isDirectCliTokenRequest(req, resolved) && !isSameOriginMutationRequest(req)) {
    return jsonNoStore({ error: "Approve agent join requests from this Hivra page." }, 403);
  }
  const rl = enforceAuthenticatedRouteRateLimit(req, {
    routeKey: "mesh_join_approve",
    userId: resolved.userId,
    limit: 30,
    windowMs: 60_000,
  });
  if (rl) return jsonNoStore({ error: "Too Many Requests" }, 429);
  if (!supabaseAdmin) return jsonNoStore({ error: "Database not configured" }, 503);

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

  const rawCode = typeof body.user_code === "string" ? body.user_code : typeof body.userCode === "string" ? body.userCode : "";
  const userCode = normalizeMeshJoinUserCode(rawCode);
  if (!userCode) {
    return jsonNoStore({ error: "Enter a valid 8-character approval code (e.g. ABCD-1234)." }, 400);
  }
  const decision = body.decision === "deny" || body.decision === "denied" ? "denied" : "approved";

  try {
    const preview = await lookupMeshJoinRequestByCode(supabaseAdmin, userCode);
    if (!preview) {
      return jsonNoStore({ error: "Join code not found" }, 404);
    }
    if (preview.status !== "pending") {
      return jsonNoStore({ error: `Join request is already ${preview.status}` }, 409);
    }

    if (decision === "denied") {
      const denied = await resolveMeshJoinRequest(supabaseAdmin, {
        userCode,
        decision: "denied",
        userId: resolved.userId,
      });
      return jsonNoStore({ ok: true, status: "denied", request: denied }, 200);
    }

    const { data: existingOrg, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", resolved.userId)
      .maybeSingle();
    if (orgError) {
      return jsonNoStore({ error: "Failed to look up personal organization" }, 500);
    }

    let orgId = existingOrg?.id ? String(existingOrg.id) : null;
    const config = orgId ? await getOrgBrainConfig(supabaseAdmin, orgId) : null;
    if (!orgId || !config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt) {
      if (resolved.authMethod !== "session") {
        return jsonNoStore(
          { error: "Shared Memory must be enabled from the Hivra dashboard before approving join requests with a CLI token." },
          403,
        );
      }
      orgId = await optInPersonalSharedMemory(supabaseAdmin, {
        userId: resolved.userId,
        consentVersion: SHARED_MEMORY_CONSENT_VERSION,
        autoJoin: true,
      });
    }

    const clientKind = mapRuntimeToClientKind(preview.runtime);
    const registered = await registerExternalBrainClient(supabaseAdmin, {
      orgId,
      ownerUserId: resolved.userId,
      label: preview.name,
      clientKind,
    });

    const peerId = `${preview.location}:${slugSegment(preview.runtime, "agent")}:${slugSegment(preview.alias || preview.name, "peer")}`;
    const approved = await resolveMeshJoinRequest(supabaseAdmin, {
      userCode,
      decision: "approved",
      userId: resolved.userId,
      orgId,
      principalId: registered.principalId,
      joinNonce: registered.nonce,
      peerId,
    });

    await appendAudit(supabaseAdmin, {
      orgId,
      action: "mesh.join_request.approve",
      actorUserId: resolved.userId,
      subjectPrincipalId: registered.principalId,
      resource: `peer:${peerId}`.slice(0, 256),
      decision: "allow",
      rule: "mesh:self_join_approve",
      detail: { userCode, runtime: preview.runtime, name: preview.name, peerId },
    }).catch(() => {});

    return jsonNoStore(
      {
        ok: true,
        status: "approved",
        request: approved,
        org_id: orgId,
        principal_id: registered.principalId,
        peer_id: peerId,
        name: preview.name,
        runtime: preview.runtime,
        alias: preview.alias,
      },
      200,
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Internal Server Error" }, 500);
  }
}
