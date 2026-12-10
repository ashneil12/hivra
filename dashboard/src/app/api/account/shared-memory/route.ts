export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { getAccountMemory } from "@/lib/account-memory";
import { evaluateGbrainPlanEligibility } from "@/lib/agent-network/brain-adapter";
import {
  hasStoredGbrainBearerToken,
  isManagedGbrainPoolConfigured,
  sanitizeOrgBrainConfigForClient,
} from "@/lib/agent-network/brain-gbrain-credentials";
import { isSharedMemoryCompatibleType } from "@/lib/agent-network/brain-compatibility";
import {
  optInPersonalSharedMemory,
  optOutPersonalSharedMemory,
} from "@/lib/agent-network/brain-consent";
import { detectSensitiveMemoryContent } from "@/lib/agent-network/brain-markdown";
import { formatConnectedAppsPageBody } from "@/lib/agent-network/brain-port-prompt";
import {
  eraseAllBrainPages,
  getOrgBrainConfig,
  listExternalBrainClients,
  putBrainPage,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { isComposioConnectFlagOn } from "@/lib/composio/config";
import { listComposioConnectedApps } from "@/lib/composio/connect";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { supabaseAdmin } from "@/lib/supabase";

interface ExistingAgentSummary {
  id: string;
  name: string;
  type: string;
  status: string;
  connected: boolean;
  principalId: string | null;
  principalState: string | null;
}

interface ExternalClientSummary {
  id: string;
  label: string;
  clientKind: string;
  principalId: string;
  state: string;
  createdAt: string;
}

interface PrincipalRow {
  id: string;
  agent_identity_id?: string | null;
  state?: string | null;
}

async function resolveUserPlanForGbrain(userId: string): Promise<{
  planKey: string;
  poolCpuTotal?: number;
  poolRamMbTotal?: number;
}> {
  try {
    const effective = await resolveEffectiveSubscription(userId);
    if (effective?.plan) {
      return {
        planKey: effective.plan,
        poolCpuTotal: effective.total_cpu_budget,
        poolRamMbTotal: effective.total_ram_budget,
      };
    }
  } catch {
    // Fall back to free plan when subscription lookup is unavailable.
  }
  return { planKey: "free" };
}

async function loadHasWarmStartMemory(userId: string): Promise<boolean> {
  try {
    const content = await getAccountMemory(userId);
    return typeof content === "string" && content.trim().length > 0;
  } catch {
    return false;
  }
}

async function loadConnectedAppsBestEffort(userId: string): Promise<string[]> {
  try {
    if (!isComposioConnectFlagOn()) return [];
    const apps = await listComposioConnectedApps(userId);
    return Array.isArray(apps) ? apps : [];
  } catch {
    return [];
  }
}

interface RawExistingAgentRow {
  id?: string;
  name?: string | null;
  type?: string | null;
  status?: string | null;
}

interface ExistingAgentsRaw {
  rawAgents: RawExistingAgentRow[];
  identityByAgentId: Map<string, string>;
}

async function fetchExistingAgentsRawBestEffort(userId: string): Promise<ExistingAgentsRaw> {
  if (!supabaseAdmin) return { rawAgents: [], identityByAgentId: new Map() };
  try {
    const [agentsRes, mappingsRes] = await Promise.all([
      supabaseAdmin
        .from("hivra_agents")
        .select("id, name, type, status")
        .eq("user_id", userId)
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("hivra_canonical_source_mappings")
        .select("source_id, agent_identity_id")
        .eq("user_id", userId)
        .eq("source_kind", "hivra"),
    ]);

    const rawAgents = Array.isArray(agentsRes?.data)
      ? (agentsRes.data as RawExistingAgentRow[])
      : [];
    const identityByAgentId = new Map<string, string>();
    if (Array.isArray(mappingsRes?.data)) {
      for (const row of mappingsRes.data as Array<{
        source_id?: string;
        agent_identity_id?: string | null;
      }>) {
        if (row.source_id && row.agent_identity_id) {
          identityByAgentId.set(row.source_id, row.agent_identity_id);
        }
      }
    }
    return { rawAgents, identityByAgentId };
  } catch {
    return { rawAgents: [], identityByAgentId: new Map() };
  }
}

function buildExistingAgentSummaries(
  raw: ExistingAgentsRaw,
  principals: readonly PrincipalRow[]
): ExistingAgentSummary[] {
  const principalByIdentity = new Map<string, PrincipalRow>();
  for (const p of principals) {
    if (p.agent_identity_id) {
      principalByIdentity.set(p.agent_identity_id, p);
    }
  }

  const result: ExistingAgentSummary[] = [];
  for (const row of raw.rawAgents) {
    if (!row?.id) continue;
    if (!isSharedMemoryCompatibleType(row.type)) continue;
    const status = (row.status ?? "unknown").toLowerCase();
    if (status === "deleted" || status === "archived") continue;
    const identityId = raw.identityByAgentId.get(row.id) ?? null;
    const principal = identityId ? principalByIdentity.get(identityId) ?? null : null;
    const principalState = principal?.state ?? null;
    result.push({
      id: row.id,
      name: (row.name ?? "").trim() || row.id,
      type: (row.type ?? "").trim() || "agent",
      status: row.status ?? "unknown",
      connected: principalState === "joined",
      principalId: principal?.id ?? null,
      principalState,
    });
  }
  return result;
}

async function fetchExternalClientsRawBestEffort(orgId: string, userId: string) {
  if (!supabaseAdmin || typeof listExternalBrainClients !== "function") return [];
  try {
    const clients = await listExternalBrainClients(supabaseAdmin, { orgId, userId });
    return Array.isArray(clients) ? clients : [];
  } catch {
    return [];
  }
}

function buildExternalClientSummaries(
  clients: Awaited<ReturnType<typeof fetchExternalClientsRawBestEffort>>,
  principals: readonly PrincipalRow[]
): ExternalClientSummary[] {
  const stateByPrincipalId = new Map<string, string>();
  for (const p of principals) {
    if (p.id && p.state) stateByPrincipalId.set(p.id, p.state);
  }
  return clients.map((c) => ({
    id: c.id,
    label: c.label,
    clientKind: c.clientKind,
    principalId: c.principalId,
    state: stateByPrincipalId.get(c.principalId) ?? "pending",
    createdAt: c.createdAt,
  }));
}

async function handleGET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const isSelfHosted = isLocalAuthMode();

    if (!supabaseAdmin) {
      return apiError("Database not configured", 503);
    }

    const [plan, hasWarmStartMemory, connectedApps, orgRes, existingAgentsRaw] = await Promise.all([
      resolveUserPlanForGbrain(userId),
      loadHasWarmStartMemory(userId),
      loadConnectedAppsBestEffort(userId),
      supabaseAdmin
        .from("hivra_orgs")
        .select("id")
        .eq("kind", "personal")
        .eq("personal_owner_user_id", userId)
        .maybeSingle(),
      fetchExistingAgentsRawBestEffort(userId),
    ]);

    const gbrainEligibility = evaluateGbrainPlanEligibility({
      planKey: plan.planKey,
      isSelfHosted,
      poolCpuTotal: plan.poolCpuTotal,
      poolRamMbTotal: plan.poolRamMbTotal,
    });

    if (orgRes.error) {
      return apiError("Failed to load shared memory organization", 500);
    }

    const org = orgRes.data;
    if (!org?.id) {
      const existingAgents = buildExistingAgentSummaries(existingAgentsRaw, []);
      return apiSuccess({
        enabled: true,
        optedIn: false,
        orgId: null,
        config: null,
        policySettings: null,
        principals: [],
        gbrainEligibility,
        managedGbrainAvailable: isManagedGbrainPoolConfigured(),
        hasGbrainBearerToken: false,
        isSelfHosted,
        hasWarmStartMemory,
        connectedApps,
        existingAgents,
        externalClients: [],
      });
    }

    const orgId = String(org.id);
    const [config, settingsRes, principalsRes, rawExternalClients] = await Promise.all([
      getOrgBrainConfig(supabaseAdmin, orgId),
      supabaseAdmin
        .from("hivra_org_settings")
        .select("network_enabled, paused, buzz_binding_default, max_hop_depth")
        .eq("org_id", orgId)
        .is("valid_to_revision", null)
        .maybeSingle(),
      supabaseAdmin
        .from("hivra_principals")
        .select(
          "id, agent_identity_id, owner_user_id, state, key_version, key_registered_at, state_reason, joined_at, suspended_at, left_at, created_at, updated_at"
        )
        .eq("org_id", orgId)
        .order("created_at", { ascending: false }),
      fetchExternalClientsRawBestEffort(orgId, userId),
    ]);

    if (settingsRes.error) {
      return apiError("Failed to load shared memory policy settings", 500);
    }
    if (principalsRes.error) {
      return apiError("Failed to load shared memory principals", 500);
    }

    const principals = (principalsRes.data ?? []) as PrincipalRow[];
    const existingAgents = buildExistingAgentSummaries(existingAgentsRaw, principals);
    const externalClients = buildExternalClientSummaries(rawExternalClients, principals);

    const settingsRow = settingsRes.data as {
      network_enabled?: boolean;
      paused?: boolean;
      buzz_binding_default?: string;
      max_hop_depth?: number;
    } | null;

    const policySettings = settingsRow
      ? {
          networkEnabled: Boolean(settingsRow.network_enabled),
          paused: Boolean(settingsRow.paused),
          buzzBindingDefault: settingsRow.buzz_binding_default ?? "forbidden",
          maxHopDepth: Number(settingsRow.max_hop_depth ?? 3),
        }
      : null;

    const optedIn = Boolean(
      config?.sharedMemoryOptedInAt &&
        !config.sharedMemoryOptedOutAt &&
        (policySettings ? policySettings.networkEnabled : true)
    );

    return apiSuccess({
      enabled: true,
      optedIn,
      orgId,
      config: sanitizeOrgBrainConfigForClient(config),
      policySettings,
      principals,
      gbrainEligibility,
      managedGbrainAvailable: isManagedGbrainPoolConfigured(),
      hasGbrainBearerToken: hasStoredGbrainBearerToken(config?.gbrainPoolProfile),
      isSelfHosted,
      hasWarmStartMemory,
      connectedApps,
      existingAgents,
      externalClients,
    });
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
    const action = record.action;

    if (action === "opt_in") {
      const autoJoin =
        typeof record.autoJoinPersonalDefault === "boolean"
          ? record.autoJoinPersonalDefault
          : typeof record.autoJoin === "boolean"
            ? record.autoJoin
            : true;
      const consentVersion =
        typeof record.consentVersion === "string" && record.consentVersion.trim()
          ? record.consentVersion.trim()
          : undefined;
      const orgId = await optInPersonalSharedMemory(supabaseAdmin, {
        userId,
        autoJoin,
        consentVersion,
      });

      let importedWarmStart = false;
      let warmStartSkippedReason: string | undefined;
      if (record.importWarmStart === true) {
        const warmStartText = (await getAccountMemory(userId)).trim();
        if (!warmStartText) {
          warmStartSkippedReason = "empty";
        } else {
          const sensitive = detectSensitiveMemoryContent(warmStartText);
          if (!sensitive.ok) {
            warmStartSkippedReason = sensitive.kind;
          } else {
            await putBrainPage(supabaseAdmin, {
              orgId,
              source: "org",
              slug: "core/user-profile",
              title: "User Profile",
              bodyMd: warmStartText,
              pageType: "profile",
              tags: ["core", "profile", "warm-start"],
              pinned: true,
              mode: "replace",
              changeReason: "Imported from account warm-start memory during opt-in",
              actorUserId: userId,
            });
            importedWarmStart = true;
          }
        }
      }

      let importedConnectedApps: string[] = [];
      if (record.importConnectedApps === true) {
        const apps = await loadConnectedAppsBestEffort(userId);
        if (apps.length > 0) {
          await putBrainPage(supabaseAdmin, {
            orgId,
            source: "org",
            slug: "apps/connected-apps",
            title: "Connected Apps",
            bodyMd: formatConnectedAppsPageBody(apps),
            pageType: "app_context",
            tags: ["apps", "composio", ...apps],
            pinned: false,
            mode: "replace",
            changeReason: "Imported active Composio connected apps during opt-in",
            actorUserId: userId,
          });
          importedConnectedApps = apps;
        }
      }

      const config = await getOrgBrainConfig(supabaseAdmin, orgId);
      return apiSuccess({
        action,
        orgId,
        optedIn: true,
        config: sanitizeOrgBrainConfigForClient(config),
        ...(record.importWarmStart === true
          ? { importedWarmStart, ...(warmStartSkippedReason ? { warmStartSkippedReason } : {}) }
          : {}),
        ...(record.importConnectedApps === true ? { importedConnectedApps } : {}),
      });
    }

    if (action === "opt_out") {
      const pauseOnly = record.pauseOnly === true;
      const orgId = await optOutPersonalSharedMemory(supabaseAdmin, {
        userId,
        pauseOnly,
      });
      const config = orgId ? await getOrgBrainConfig(supabaseAdmin, orgId) : null;
      return apiSuccess({
        action,
        orgId,
        optedIn: false,
        config: sanitizeOrgBrainConfigForClient(config),
      });
    }

    if (action === "set_auto_join") {
      if (typeof record.autoJoin !== "boolean") {
        return apiError("`autoJoin` must be a boolean", 400);
      }
      const { data: org, error: orgLookupErr } = await supabaseAdmin
        .from("hivra_orgs")
        .select("id")
        .eq("kind", "personal")
        .eq("personal_owner_user_id", userId)
        .maybeSingle();
      if (orgLookupErr) {
        return apiError("Failed to look up personal organization", 500);
      }
      if (!org?.id) {
        return apiError("Enable Shared Memory before changing auto-join.", 409);
      }
      const orgId = String(org.id);
      const existingConfig = await getOrgBrainConfig(supabaseAdmin, orgId);
      if (!existingConfig?.sharedMemoryOptedInAt || existingConfig.sharedMemoryOptedOutAt) {
        return apiError("Enable Shared Memory before changing auto-join.", 409);
      }
      const { error: updateErr } = await supabaseAdmin
        .from("hivra_org_brain_config")
        .update({
          auto_join_personal_default: record.autoJoin,
          updated_at: new Date().toISOString(),
        })
        .eq("org_id", orgId);
      if (updateErr) {
        return apiError("Failed to update auto-join preference", 500);
      }
      const config = await getOrgBrainConfig(supabaseAdmin, orgId);
      return apiSuccess({
        action,
        orgId,
        config: sanitizeOrgBrainConfigForClient(config),
      });
    }

    return apiError("Invalid action. Expected 'opt_in', 'opt_out', or 'set_auto_join'.", 400);
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

async function handleDELETE(req: NextRequest) {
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
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      (body as Record<string, unknown>).confirm !== "ERASE SHARED MEMORY"
    ) {
      return apiError('Confirmation required: pass { "confirm": "ERASE SHARED MEMORY" }', 400);
    }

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
      return apiSuccess({ deletedPages: 0 });
    }

    const deletedPages = await eraseAllBrainPages(supabaseAdmin, {
      orgId: String(org.id),
      actorUserId: userId,
    });
    return apiSuccess({ deletedPages });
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

export async function DELETE(request: NextRequest) {
  const res = await handleDELETE(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
