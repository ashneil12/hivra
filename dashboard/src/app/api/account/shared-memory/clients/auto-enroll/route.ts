export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse, type NextRequest } from "next/server";
import { trimTrailingSlashes } from "@/lib/string-utils";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  optInPersonalSharedMemory,
  SHARED_MEMORY_CONSENT_VERSION,
} from "@/lib/agent-network/brain-consent";
import { isExternalClientKind } from "@/lib/agent-network/brain-port-prompt";
import {
  getOrgBrainConfig,
  issueBrainNonce,
  listExternalBrainClients,
  registerExternalBrainClient,
} from "@/lib/agent-network/brain-store";
import type { ExternalClientKind } from "@/lib/agent-network/brain-types";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { supabaseAdmin } from "@/lib/supabase";

const CONSENT_DISCLOSURE =
  "Shared Memory & Agent Mesh store durable notes, presence metadata, and peer messages for your personal agents in your Hivra account (or your own self-hosted database). You can inspect, export as Markdown, suspend any agent, or erase all data anytime.";

function resolveGatewayUrl(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return trimTrailingSlashes(configured);
  return trimTrailingSlashes(req.nextUrl.origin);
}

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(req: NextRequest) {
  try {
    const resolved = await resolveHubUserId(req);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) {
      return noStore(apiError("Token lacks hosts:write scope.", 403));
    }
    if (!isDirectCliTokenRequest(req, resolved) && !isSameOriginMutationRequest(req)) {
      return noStore(apiError("Forbidden", 403));
    }
    if (!supabaseAdmin) return noStore(apiError("Database not configured", 503));

    const contentLength = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > 16_384) {
      return noStore(apiError("Request body too large", 413));
    }
    let body: unknown = {};
    try {
      const text = await req.text();
      if (Buffer.byteLength(text, "utf8") > 16_384) {
        return noStore(apiError("Request body too large", 413));
      }
      if (text.trim()) {
        body = JSON.parse(text);
      }
    } catch {
      return noStore(apiError("Invalid JSON body", 400));
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return noStore(apiError("Request body must be a JSON object", 400));
    }

    const record = body as Record<string, unknown>;
    const rawLabel = typeof record.label === "string" ? record.label.trim() : "";
    const label = rawLabel || "Local Machine (hivra)";
    if (label.length > 120) {
      return noStore(apiError("`label` must be 120 characters or fewer.", 400));
    }

    const rawKind = typeof record.clientKind === "string" ? record.clientKind.trim() : "local_cli";
    const clientKind: ExternalClientKind = isExternalClientKind(rawKind) ? rawKind : "local_cli";
    const acceptConsent = record.acceptConsent === true;
    const consentVersion =
      typeof record.consentVersion === "string" && record.consentVersion.trim()
        ? record.consentVersion.trim().slice(0, 64)
        : SHARED_MEMORY_CONSENT_VERSION;

    const { data: existingOrg, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", resolved.userId)
      .maybeSingle();

    if (orgError) {
      return noStore(apiError("Failed to look up personal organization", 500));
    }

    let orgId = existingOrg?.id ? String(existingOrg.id) : null;
    let config = orgId ? await getOrgBrainConfig(supabaseAdmin, orgId) : null;

    if (!orgId || !config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt) {
      if (!acceptConsent) {
        return noStore(
          NextResponse.json(
            {
              error:
                "Shared Memory is not enabled yet. Pass acceptConsent: true after confirming consent.",
              code: "consent_required",
              consentVersion: SHARED_MEMORY_CONSENT_VERSION,
              disclosure: CONSENT_DISCLOSURE,
            },
            { status: 409 },
          ),
        );
      }
      orgId = await optInPersonalSharedMemory(supabaseAdmin, {
        userId: resolved.userId,
        consentVersion,
        autoJoin: true,
      });
      config = await getOrgBrainConfig(supabaseAdmin, orgId);
    }

    const existingClients = await listExternalBrainClients(supabaseAdmin, {
      orgId,
      userId: resolved.userId,
    });
    const matched = existingClients.find(
      (c) => c.clientKind === clientKind && c.label.toLowerCase() === label.toLowerCase(),
    );

    const gatewayUrl = resolveGatewayUrl(req);

    if (matched) {
      const { data: principalRow, error: principalError } = await supabaseAdmin
        .from("hivra_principals")
        .select("state")
        .eq("org_id", orgId)
        .eq("id", matched.principalId)
        .maybeSingle();
      if (principalError) {
        return noStore(apiError("Failed to verify enrolled client state.", 500));
      }

      if (principalRow && principalRow.state === "pending") {
        const issued = await issueBrainNonce(supabaseAdmin, {
          orgId,
          principalId: matched.principalId,
          purpose: "join",
          ttlSeconds: 900,
        });
        return noStore(
          apiSuccess({
            reused: true,
            clientId: matched.id,
            orgId,
            principalId: matched.principalId,
            joinNonce: issued.nonce,
            nonceExpiresAt: issued.expiresAt,
            gatewayUrl,
            clientKind: matched.clientKind,
            label: matched.label,
            optedInAt: config?.sharedMemoryOptedInAt ?? null,
          }),
        );
      }
    }

    const registered = await registerExternalBrainClient(supabaseAdmin, {
      orgId,
      ownerUserId: resolved.userId,
      label,
      clientKind,
    });

    return noStore(
      apiSuccess(
        {
          reused: false,
          clientId: registered.clientId,
          orgId,
          principalId: registered.principalId,
          joinNonce: registered.nonce,
          nonceExpiresAt: registered.expiresAt,
          gatewayUrl,
          clientKind,
          label,
          optedInAt: config?.sharedMemoryOptedInAt ?? null,
        },
        201,
      ),
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return noStore(apiError(err.message, err.status));
    }
    return handleApiError(err);
  }
}
