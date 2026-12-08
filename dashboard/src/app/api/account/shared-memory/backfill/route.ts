export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { trimTrailingSlashes } from "@/lib/string-utils";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { getAccountMemory } from "@/lib/account-memory";
import { isSharedMemoryCompatibleType } from "@/lib/agent-network/brain-compatibility";
import { detectSensitiveMemoryContent } from "@/lib/agent-network/brain-markdown";
import {
  buildAgentSelfPortPrompt,
  formatConnectedAppsPageBody,
} from "@/lib/agent-network/brain-port-prompt";
import {
  getOrgBrainConfig,
  issueBrainNonce,
  putBrainPage,
  recordBrainEnrollment,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError, beginJoin } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { isComposioConnectFlagOn } from "@/lib/composio/config";
import { listComposioConnectedApps } from "@/lib/composio/connect";
import { supabaseAdmin } from "@/lib/supabase";

const JOIN_NONCE_TTL_SECONDS = 900;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface HivraAgentRow {
  id: string;
  name?: string | null;
  type?: string | null;
  status?: string | null;
}

interface SourceMappingRow {
  source_id: string;
  agent_identity_id: string | null;
}

interface PrincipalRow {
  id: string;
  agent_identity_id: string;
  state: string;
}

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
      return apiError("Enable Shared Memory before running backfill.", 400);
    }
    const { orgId } = optedInOrg;

    const record = body as Record<string, unknown>;
    const action = record.action;

    if (action === "seed_account_memory") {
      const accountMemory = (await getAccountMemory(userId)).trim();
      if (!accountMemory) {
        return apiSuccess({ action, seeded: false, reason: "empty" });
      }

      const sensitive = detectSensitiveMemoryContent(accountMemory);
      if (!sensitive.ok) {
        return apiError(sensitive.message, 422, undefined, { kind: sensitive.kind });
      }

      const page = await putBrainPage(supabaseAdmin, {
        orgId,
        source: "org",
        slug: "core/user-profile",
        title: "User Profile",
        bodyMd: accountMemory,
        pageType: "profile",
        tags: ["core", "profile", "warm-start"],
        pinned: true,
        mode: "replace",
        changeReason: "Backfilled from account warm-start memory",
        actorUserId: userId,
      });

      return apiSuccess({ action, seeded: true, page });
    }

    if (action === "seed_connected_apps") {
      const apps = await loadConnectedAppsSafe(userId);
      if (apps.length === 0) {
        return apiSuccess({
          action,
          seeded: false,
          reason: "no_connected_apps",
          apps: [],
        });
      }

      const bodyMd = formatConnectedAppsPageBody(apps);
      const page = await putBrainPage(supabaseAdmin, {
        orgId,
        source: "org",
        slug: "apps/connected-apps",
        title: "Connected Apps",
        bodyMd,
        pageType: "app_context",
        tags: ["apps", "composio", ...apps],
        pinned: false,
        mode: "replace",
        changeReason: "Synced active Composio connected apps",
        actorUserId: userId,
      });

      return apiSuccess({ action, seeded: true, apps, page });
    }

    if (action === "connect_agents") {
      const filterAgentId =
        typeof record.agentId === "string" && record.agentId.trim()
          ? record.agentId.trim()
          : null;
      if (filterAgentId && !UUID_RE.test(filterAgentId)) {
        return apiError("Invalid `agentId`.", 400);
      }

      let agentsQuery = supabaseAdmin
        .from("hivra_agents")
        .select("id, name, type, status")
        .eq("user_id", userId)
        .neq("status", "deleted");

      if (filterAgentId) {
        agentsQuery = agentsQuery.eq("id", filterAgentId);
      }

      const { data: rawAgents, error: agentsError } = await agentsQuery;
      if (agentsError) {
        return apiError("Failed to load agents", 500);
      }

      const activeAgents = ((rawAgents ?? []) as HivraAgentRow[]).filter((a) => {
        if (!isSharedMemoryCompatibleType(a.type)) return false;
        const st = (a.status ?? "").toLowerCase();
        return st !== "deleted" && st !== "archived";
      });

      if (activeAgents.length === 0) {
        return apiSuccess({ action, orgId, agents: [] });
      }

      const [mappingsRes, principalsRes, connectedApps] = await Promise.all([
        supabaseAdmin
          .from("hivra_canonical_source_mappings")
          .select("source_id, agent_identity_id")
          .eq("user_id", userId)
          .eq("source_kind", "hivra"),
        supabaseAdmin
          .from("hivra_principals")
          .select("id, agent_identity_id, state")
          .eq("org_id", orgId),
        loadConnectedAppsSafe(userId),
      ]);

      if (mappingsRes.error) {
        return apiError("Failed to load canonical agent mappings", 500);
      }
      if (principalsRes.error) {
        return apiError("Failed to load shared memory principals", 500);
      }

      const identityByAgentId = new Map<string, string>();
      if (Array.isArray(mappingsRes.data)) {
        for (const row of mappingsRes.data as SourceMappingRow[]) {
          if (row.source_id && row.agent_identity_id) {
            identityByAgentId.set(row.source_id, row.agent_identity_id);
          }
        }
      }

      const principalByIdentityId = new Map<string, PrincipalRow>();
      if (Array.isArray(principalsRes.data)) {
        for (const row of principalsRes.data as PrincipalRow[]) {
          if (row.agent_identity_id) {
            principalByIdentityId.set(row.agent_identity_id, row);
          }
        }
      }

      const gatewayUrl = resolveGatewayUrl(req);
      const results: Array<{
        agentId: string;
        name: string;
        runtime: string;
        status:
          | "already_connected"
          | "ready_to_connect"
          | "missing_identity"
          | "suspended"
          | "revoked"
          | "error";
        principalId: string | null;
        joinNonce: string | null;
        expiresAt: string | null;
        portPrompt: string | null;
        reason?: string;
      }> = [];

      for (const agent of activeAgents) {
        const agentName = (agent.name ?? "").trim() || agent.id;
        const runtime = (agent.type ?? "").trim() || "agent";
        const agentIdentityId = identityByAgentId.get(agent.id) ?? null;

        if (!agentIdentityId) {
          results.push({
            agentId: agent.id,
            name: agentName,
            runtime,
            status: "missing_identity",
            principalId: null,
            joinNonce: null,
            expiresAt: null,
            portPrompt: null,
            reason: "Agent does not have a canonical identity yet.",
          });
          continue;
        }

        const existing = principalByIdentityId.get(agentIdentityId) ?? null;
        if (existing?.state === "joined") {
          results.push({
            agentId: agent.id,
            name: agentName,
            runtime,
            status: "already_connected",
            principalId: existing.id,
            joinNonce: null,
            expiresAt: null,
            portPrompt: buildAgentSelfPortPrompt({
              mode: "port_memory_only",
              agentName,
              runtime,
              gatewayUrl,
              orgId,
              principalId: existing.id,
              connectedApps,
            }),
          });
          continue;
        }

        if (existing?.state === "suspended" || existing?.state === "revoked") {
          results.push({
            agentId: agent.id,
            name: agentName,
            runtime,
            status: existing.state,
            principalId: existing.id,
            joinNonce: null,
            expiresAt: null,
            portPrompt: null,
            reason: `Principal is currently ${existing.state}.`,
          });
          continue;
        }

        try {
          const principalId =
            existing?.id ??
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

          await recordBrainEnrollment(supabaseAdmin, {
            agentIdentityId,
            orgId,
            userId,
            principalId,
            optedOut: false,
            status: "pending",
          });

          results.push({
            agentId: agent.id,
            name: agentName,
            runtime,
            status: "ready_to_connect",
            principalId,
            joinNonce: issued.nonce,
            expiresAt: issued.expiresAt,
            portPrompt: buildAgentSelfPortPrompt({
              mode: "connect_and_port",
              agentName,
              runtime,
              gatewayUrl,
              orgId,
              principalId,
              joinNonce: issued.nonce,
              nonceExpiresAt: issued.expiresAt,
              connectedApps,
            }),
          });
        } catch (err) {
          results.push({
            agentId: agent.id,
            name: agentName,
            runtime,
            status: "error",
            principalId: existing?.id ?? null,
            joinNonce: null,
            expiresAt: null,
            portPrompt: null,
            reason: err instanceof Error ? err.message : "Failed to prepare agent connection",
          });
        }
      }

      return apiSuccess({ action, orgId, agents: results });
    }

    return apiError(
      "Invalid action. Expected 'seed_account_memory', 'seed_connected_apps', or 'connect_agents'.",
      400
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
