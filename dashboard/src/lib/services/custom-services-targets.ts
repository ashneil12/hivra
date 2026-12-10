import "server-only";

import {
  CUSTOM_SERVICE_DEFAULT_WORKING_DIR,
  getStoredCustomServices,
  getStoredCustomServicesFromList,
  HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
  type CustomServiceWorkspaceRoot,
  type StoredCustomService,
} from "@/lib/custom-services";
import { supabaseAdmin } from "@/lib/supabase";
import {
  CUSTOM_SERVICES_SELECT,
  HIVRA_AGENT_CUSTOM_SERVICES_SELECT,
  isSupportedProxmoxHivraHermesRow,
  loadOwnedCustomServicesInstance,
  loadOwnedHivraAgentForCustomServices,
  resolveGatewayBaseUrl,
  resolveHivraAgentGatewayBaseUrl,
  type CustomServicesInstanceRow,
  type HivraAgentCustomServicesRow,
} from "@/app/api/instances/[id]/custom-services/_shared";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function escapeIlikeExact(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

type ServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

export type CustomServicesTarget =
  | { kind: "hivra_agent"; row: HivraAgentCustomServicesRow }
  | { kind: "hermes_instance"; row: CustomServicesInstanceRow };

export function targetWorkspaceRoot(target: CustomServicesTarget): CustomServiceWorkspaceRoot {
  return target.kind === "hivra_agent"
    ? HIVRA_AGENT_CUSTOM_SERVICE_ROOT
    : CUSTOM_SERVICE_DEFAULT_WORKING_DIR;
}

export function targetStoredServices(target: CustomServicesTarget): StoredCustomService[] {
  if (target.kind === "hivra_agent") {
    return getStoredCustomServicesFromList(target.row.custom_services, {
      workspaceRoot: HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
    });
  }
  return getStoredCustomServices(target.row.config);
}

export function targetGatewayBaseUrl(target: CustomServicesTarget): string | null {
  return target.kind === "hivra_agent"
    ? resolveHivraAgentGatewayBaseUrl(target.row)
    : resolveGatewayBaseUrl(target.row);
}

export async function resolveOwnedHermesTargetForUser(
  userId: string,
  instanceIdOrName: string,
  options: { allowNameLookup?: boolean } = {},
): Promise<ServiceResult<CustomServicesTarget>> {
  const key = instanceIdOrName.trim();
  if (!key) {
    return { ok: false, status: 400, error: "Instance ID or name is required." };
  }

  if (UUID_REGEX.test(key)) {
    const directAgent = await loadOwnedHivraAgentForCustomServices(key, userId);
    if (directAgent) {
      return { ok: true, data: { kind: "hivra_agent", row: directAgent } };
    }
    const directInstance = await loadOwnedCustomServicesInstance(key, userId);
    if (directInstance) {
      return { ok: true, data: { kind: "hermes_instance", row: directInstance } };
    }
    if (!options.allowNameLookup) {
      return { ok: false, status: 404, error: "Instance not found" };
    }
  } else {
    const directInstance = await loadOwnedCustomServicesInstance(key, userId);
    if (directInstance) {
      return { ok: true, data: { kind: "hermes_instance", row: directInstance } };
    }
    if (!options.allowNameLookup) {
      return { ok: false, status: 404, error: "Instance not found" };
    }
  }

  if (!supabaseAdmin) {
    return { ok: false, status: 500, error: "Database unavailable." };
  }

  const [{ data: agentMatches, error: agentError }, { data: instanceMatches, error: instanceError }] =
    await Promise.all([
      supabaseAdmin
        .from("hivra_agents")
        .select(HIVRA_AGENT_CUSTOM_SERVICES_SELECT)
        .eq("user_id", userId)
        .eq("type", "hermes")
        .neq("status", "deleted")
        .ilike("name", escapeIlikeExact(key))
        .limit(2),
      supabaseAdmin
        .from("hermes_instances")
        .select(CUSTOM_SERVICES_SELECT)
        .eq("user_id", userId)
        .neq("status", "deleted")
        .ilike("name", escapeIlikeExact(key))
        .limit(2),
    ]);

  if (agentError || instanceError) {
    return { ok: false, status: 500, error: "Failed to look up Hermes computer." };
  }

  const agents = (
    Array.isArray(agentMatches)
      ? (agentMatches as unknown as HivraAgentCustomServicesRow[])
      : []
  ).filter(isSupportedProxmoxHivraHermesRow);
  const instances = Array.isArray(instanceMatches)
    ? (instanceMatches as unknown as CustomServicesInstanceRow[])
    : [];

  if (agents.length + instances.length > 1) {
    return {
      ok: false,
      status: 409,
      error: `Multiple computers are named "${key}". Specify the computer ID instead.`,
    };
  }
  if (agents.length === 1) {
    return { ok: true, data: { kind: "hivra_agent", row: agents[0] } };
  }
  if (instances.length === 1) {
    return { ok: true, data: { kind: "hermes_instance", row: instances[0] } };
  }
  return { ok: false, status: 404, error: "Instance not found" };
}

