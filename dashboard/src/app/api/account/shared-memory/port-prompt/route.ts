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
  isExternalClientKind,
  type ExternalClientMcpSnippet,
} from "@/lib/agent-network/brain-port-prompt";
import {
  getOrgBrainConfig,
  issueBrainNonce,
  recordBrainEnrollment,
  registerExternalBrainClient,
} from "@/lib/agent-network/brain-store";
import type { ExternalClientKind } from "@/lib/agent-network/brain-types";
import { AgentNetworkError, beginJoin } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { isComposioConnectFlagOn } from "@/lib/composio/config";
import { listComposioConnectedApps } from "@/lib/composio/connect";
import { supabaseAdmin } from "@/lib/supabase";

const JOIN_NONCE_TTL_SECONDS = 900;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveGatewayUrl(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return trimTrailingSlashes(configured);
  return trimTrailingSlashes(req.nextUrl.origin);
}

async function resolveOptedInPersonalOrg(userId: string): Promise<{ orgId: string } | null> {
  if (!supabaseAdmin) return null;
  const { data: org, error: orgError } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", userId)
    .maybeSingle();

  if (orgError) {
    throw new AgentNetworkError("Failed to look up personal organization", 500);
  }
  if (!org?.id) return null;

  const orgId = String(org.id);
  const config = await getOrgBrainConfig(supabaseAdmin, orgId);
  if (!config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt) {
    return null;
  }
  return { orgId };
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

export async function POST(req: NextRequest) {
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

    const optedInOrg = await resolveOptedInPersonalOrg(userId);
    if (!optedInOrg) {
      return apiError("Enable Shared Memory before generating a port prompt.", 400);
    }
    const { orgId } = optedInOrg;

    const record = body as Record<string, unknown>;
    const rawMode = record.mode;
    if (
      rawMode !== undefined &&
      rawMode !== "connect_and_port" &&
      rawMode !== "port_memory_only"
    ) {
      return apiError("Invalid `mode`. Expected 'connect_and_port' or 'port_memory_only'.", 400);
    }
    let mode: "connect_and_port" | "port_memory_only" =
      rawMode === "port_memory_only" ? "port_memory_only" : "connect_and_port";

    const agentId =
      typeof record.agentId === "string" && record.agentId.trim()
        ? record.agentId.trim()
        : undefined;
    if (agentId && !UUID_RE.test(agentId)) {
      return apiError("Invalid `agentId`.", 400);
    }
    let agentName =
      typeof record.agentName === "string" && record.agentName.trim()
        ? record.agentName.trim()
        : undefined;
    let runtime =
      typeof record.runtime === "string" && record.runtime.trim()
        ? record.runtime.trim()
        : undefined;
    const clientLabel =
      typeof record.clientLabel === "string" && record.clientLabel.trim()
        ? record.clientLabel.trim()
        : undefined;

    let clientKind: ExternalClientKind | undefined;
    if (record.clientKind !== undefined) {
      if (!isExternalClientKind(record.clientKind)) {
        return apiError(
          "Invalid `clientKind`. Expected one of claude_desktop, cursor, windsurf, local_cli, custom_app.",
          400
        );
      }
      clientKind = record.clientKind;
    }

    const gatewayUrl = resolveGatewayUrl(req);
    const connectedApps = await loadConnectedAppsSafe(userId);

    let principalId: string | null = null;
    let joinNonce: string | null = null;
    let expiresAt: string | null = null;
    let mcpSnippet: ExternalClientMcpSnippet | null = null;

    if (mode === "connect_and_port" && (clientLabel || (clientKind && !agentId))) {
      const resolvedKind: ExternalClientKind = clientKind ?? "custom_app";
      const resolvedLabel = (clientLabel ?? agentName ?? "External Client").slice(0, 120);
      const registered = await registerExternalBrainClient(supabaseAdmin, {
        orgId,
        ownerUserId: userId,
        label: resolvedLabel,
        clientKind: resolvedKind,
      });

      principalId = registered.principalId;
      joinNonce = registered.nonce;
      expiresAt = registered.expiresAt;
      agentName = agentName ?? resolvedLabel;
      runtime = runtime ?? resolvedKind;
      mcpSnippet = buildExternalClientMcpSnippet({
        clientKind: resolvedKind,
        label: resolvedLabel,
        gatewayUrl,
        orgId,
        principalId,
        joinNonce,
      });
    } else if (agentId) {
      const { data: agentRow, error: agentErr } = await supabaseAdmin
        .from("hivra_agents")
        .select("id, name, type, status")
        .eq("id", agentId)
        .eq("user_id", userId)
        .neq("status", "deleted")
        .maybeSingle();

      if (agentErr) {
        return apiError("Failed to look up agent", 500);
      }
      if (!agentRow) {
        return apiError("Agent not found", 404);
      }

      const typedAgent = agentRow as { id: string; name?: string | null; type?: string | null };
      agentName = agentName ?? typedAgent.name?.trim() ?? typedAgent.id;
      runtime = runtime ?? typedAgent.type?.trim() ?? undefined;

      const { data: mappingRow, error: mappingErr } = await supabaseAdmin
        .from("hivra_canonical_source_mappings")
        .select("agent_identity_id")
        .eq("user_id", userId)
        .eq("source_kind", "hivra")
        .eq("source_id", agentId)
        .maybeSingle();
      if (mappingErr) {
        return apiError("Failed to look up agent canonical identity", 500);
      }

      const agentIdentityId = (mappingRow as { agent_identity_id?: string | null } | null)
        ?.agent_identity_id;

      if (!agentIdentityId) {
        if (mode === "connect_and_port") {
          return apiError("Agent does not have a canonical identity yet.", 422);
        }
      } else {
        const { data: existingPrincipal, error: principalErr } = await supabaseAdmin
          .from("hivra_principals")
          .select("id, state")
          .eq("org_id", orgId)
          .eq("agent_identity_id", agentIdentityId)
          .maybeSingle();
        if (principalErr) {
          return apiError("Failed to look up agent principal", 500);
        }

        const principal = existingPrincipal as { id: string; state: string } | null;

        if (mode === "connect_and_port") {
          if (principal?.state === "joined") {
            principalId = principal.id;
            mode = "port_memory_only";
          } else if (principal?.state === "suspended" || principal?.state === "revoked") {
            return apiError(
              `Agent principal is currently ${principal.state}. Re-enable it before connecting.`,
              409
            );
          } else {
            principalId =
              principal?.id ??
              (await beginJoin(supabaseAdmin, {
                orgId,
                agentIdentityId,
                ownerUserId: userId,
                actorUserId: userId,
              }));

            const issued = await issueBrainNonce(supabaseAdmin, {
              orgId,
              principalId,
              purpose: "join",
              ttlSeconds: JOIN_NONCE_TTL_SECONDS,
            });
            joinNonce = issued.nonce;
            expiresAt = issued.expiresAt;

            await recordBrainEnrollment(supabaseAdmin, {
              agentIdentityId,
              orgId,
              userId,
              principalId,
              optedOut: false,
              status: "pending",
            });

            mcpSnippet = buildExternalClientMcpSnippet({
              clientKind: clientKind ?? "local_cli",
              label: agentName,
              gatewayUrl,
              orgId,
              principalId,
              joinNonce,
            });
          }
        } else if (principal?.id) {
          principalId = principal.id;
        }
      }
    }

    const prompt = buildAgentSelfPortPrompt({
      mode,
      agentName,
      runtime,
      gatewayUrl,
      orgId,
      principalId: principalId ?? undefined,
      joinNonce: joinNonce ?? undefined,
      nonceExpiresAt: expiresAt ?? undefined,
      connectedApps,
    });

    return apiSuccess({
      prompt,
      mode,
      principalId,
      joinNonce,
      expiresAt,
      mcpSnippet,
    });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
