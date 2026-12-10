export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { trimTrailingSlashes } from "@/lib/string-utils";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  buildAgentSelfPortPrompt,
  buildExternalClientMcpSnippet,
  EXTERNAL_CLIENT_KINDS,
  isExternalClientKind,
} from "@/lib/agent-network/brain-port-prompt";
import {
  getOrgBrainConfig,
  listExternalBrainClients,
  registerExternalBrainClient,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { isComposioConnectFlagOn } from "@/lib/composio/config";
import { listComposioConnectedApps } from "@/lib/composio/connect";
import { supabaseAdmin } from "@/lib/supabase";

function resolveGatewayUrl(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return trimTrailingSlashes(configured);
  return trimTrailingSlashes(req.nextUrl.origin);
}

async function loadConnectedAppsSafe(userId: string): Promise<string[]> {
  if (!isComposioConnectFlagOn()) return [];
  try {
    const apps = await listComposioConnectedApps(userId);
    return Array.isArray(apps) ? apps : [];
  } catch {
    return [];
  }
}

async function handleGET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) {
      return apiError("Failed to look up personal organization", 500);
    }
    if (!org?.id) {
      return apiSuccess({ clients: [] });
    }

    const orgId = String(org.id);
    const [clients, principalsRes] = await Promise.all([
      listExternalBrainClients(supabaseAdmin, { orgId, userId }),
      supabaseAdmin
        .from("hivra_principals")
        .select("id, state, joined_at, suspended_at, left_at, key_registered_at")
        .eq("org_id", orgId),
    ]);

    const principalById = new Map<
      string,
      {
        state: string;
        joinedAt: string | null;
        suspendedAt: string | null;
        leftAt: string | null;
        keyRegisteredAt: string | null;
      }
    >();

    if (principalsRes.error) {
      return apiError("Failed to load external client principal states", 500);
    }

    if (Array.isArray(principalsRes.data)) {
      for (const row of principalsRes.data as Array<{
        id: string;
        state: string;
        joined_at?: string | null;
        suspended_at?: string | null;
        left_at?: string | null;
        key_registered_at?: string | null;
      }>) {
        if (row.id) {
          principalById.set(row.id, {
            state: row.state,
            joinedAt: row.joined_at ?? null,
            suspendedAt: row.suspended_at ?? null,
            leftAt: row.left_at ?? null,
            keyRegisteredAt: row.key_registered_at ?? null,
          });
        }
      }
    }

    const enriched = clients.map((client) => {
      const live = principalById.get(client.principalId);
      return {
        ...client,
        state: live?.state ?? "pending",
        joinedAt: live?.joinedAt ?? null,
        suspendedAt: live?.suspendedAt ?? null,
        leftAt: live?.leftAt ?? null,
        keyRegisteredAt: live?.keyRegisteredAt ?? null,
      };
    });

    return apiSuccess({ clients: enriched });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

async function handlePOST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Invalid JSON body", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError("Request body must be a JSON object", 400);
    }

    const record = body as Record<string, unknown>;
    const label = typeof record.label === "string" ? record.label.trim() : "";
    if (!label || label.length > 120) {
      return apiError("`label` is required and must be between 1 and 120 characters.", 400);
    }
    if (!isExternalClientKind(record.clientKind)) {
      return apiError(
        `\`clientKind\` must be one of ${EXTERNAL_CLIENT_KINDS.join(", ")}.`,
        400
      );
    }
    const clientKind = record.clientKind;

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) {
      return apiError("Failed to look up personal organization", 500);
    }
    if (!org?.id) {
      return apiError("Enable Shared Memory before registering an external client.", 400);
    }

    const orgId = String(org.id);
    const config = await getOrgBrainConfig(supabaseAdmin, orgId);
    if (!config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt) {
      return apiError("Enable Shared Memory before registering an external client.", 400);
    }

    const registered = await registerExternalBrainClient(supabaseAdmin, {
      orgId,
      ownerUserId: userId,
      label,
      clientKind,
    });

    const gatewayUrl = resolveGatewayUrl(req);
    const connectedApps = await loadConnectedAppsSafe(userId);
    const mcpSnippet = buildExternalClientMcpSnippet({
      clientKind,
      label,
      gatewayUrl,
      orgId,
      principalId: registered.principalId,
      joinNonce: registered.nonce,
    });
    const selfPortPrompt = buildAgentSelfPortPrompt({
      mode: "connect_and_port",
      agentName: label,
      runtime: clientKind,
      gatewayUrl,
      orgId,
      principalId: registered.principalId,
      joinNonce: registered.nonce,
      nonceExpiresAt: registered.expiresAt,
      connectedApps,
    });

    return apiSuccess(
      {
        clientId: registered.clientId,
        principalId: registered.principalId,
        label,
        clientKind,
        joinNonce: registered.nonce,
        expiresAt: registered.expiresAt,
        mcpSnippet,
        selfPortPrompt,
      },
      201
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

export async function GET() {
  const res = await handleGET();
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest) {
  const res = await handlePOST(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
