import "server-only";

import { z } from "zod";

import { isProTierUser } from "@/lib/billing/pro-tier";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import {
  buildCustomServiceEndpointUrl,
  buildStarterServiceFile,
  createStoredCustomService,
  CUSTOM_SERVICE_DEFAULT_WORKING_DIR,
  CUSTOM_SERVICE_STARTERS,
  getPublicCustomServices,
  getStoredCustomServices,
  getStoredCustomServicesFromList,
  HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
  MAX_CUSTOM_SERVICES_PER_INSTANCE,
  mintCustomServiceToken,
  toPublicCustomService,
  validateCustomServiceInput,
  type CustomServiceWorkspaceRoot,
  type PublicCustomService,
  type StoredCustomService,
} from "@/lib/custom-services";
import { sshExec } from "@/lib/hetzner/ssh";
import {
  buildCustomServicesProbeScript,
  parseCustomServicesProbeOutput,
  type CustomServiceProbeResult,
  type StarterScaffoldState,
} from "@/lib/services/custom-services-sync";
import { resolveInstanceIpv4 } from "@/lib/services/instance-orchestrator";
import { supabaseAdmin } from "@/lib/supabase";
import {
  applyCustomServicesChange,
  applyHivraAgentCustomServicesChange,
  CUSTOM_SERVICES_SELECT,
  getInstanceSshOptions,
  HIVRA_AGENT_CUSTOM_SERVICES_SELECT,
  isSupportedProxmoxHivraHermesRow,
  loadOwnedCustomServicesInstance,
  loadOwnedHivraAgentForCustomServices,
  probeHivraAgentCustomServices,
  resolveGatewayBaseUrl,
  resolveHivraAgentGatewayBaseUrl,
  type CustomServicesInstanceRow,
  type HivraAgentCustomServicesRow,
} from "@/app/api/instances/[id]/custom-services/_shared";

const StrictPortSchema = z.preprocess((val) => {
  if (typeof val === "number") return val;
  if (typeof val === "string" && /^\d{1,5}$/.test(val.trim())) {
    return Number(val.trim());
  }
  return val;
}, z.number().int());

export const CreateCustomServiceInputSchema = z
  .object({
    name: z.string().min(1).max(64),
    slug: z.string().min(1).max(32),
    port: StrictPortSchema,
    startCommand: z.string().max(1000).optional().nullable(),
    workingDir: z.string().max(256).optional().nullable(),
    enabled: z.boolean().optional(),
    scaffoldStarter: z.enum(CUSTOM_SERVICE_STARTERS).optional(),
    verify: z.boolean().optional(),
  })
  .strict();

export type CreateCustomServiceInput = z.infer<typeof CreateCustomServiceInputSchema>;

export const UpdateCustomServiceInputSchema = z
  .object({
    name: z.string().min(1).max(64).optional(),
    slug: z.string().min(1).max(32).optional(),
    port: StrictPortSchema.optional(),
    startCommand: z.string().max(1000).optional().nullable(),
    workingDir: z.string().max(256).optional().nullable(),
    enabled: z.boolean().optional(),
    rotateToken: z.boolean().optional(),
    restart: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.name !== undefined ||
      v.slug !== undefined ||
      v.port !== undefined ||
      v.startCommand !== undefined ||
      v.workingDir !== undefined ||
      v.enabled !== undefined ||
      v.rotateToken === true ||
      v.restart === true,
    { message: "No custom service changes were provided." },
  );

export type UpdateCustomServiceInput = z.infer<typeof UpdateCustomServiceInputSchema>;

export type CustomServicePublicWithUrl = PublicCustomService & {
  endpointUrl: string | null;
};

export interface PublicHermesInstanceSummary {
  id: string;
  name: string;
  status: string;
  lifecycleState: string | null;
  provider: string | null;
  backend: string | null;
  gatewayUrl: string | null;
  cpuLimit: number | null;
  ramLimit: number | null;
  customServicesCount: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export type ServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

const PUBLIC_INSTANCE_SELECT = [
  "id",
  "name",
  "status",
  "lifecycle_state",
  "provider",
  "backend",
  "gateway_url",
  "cpu_limit",
  "ram_limit",
  "config",
  "created_at",
  "updated_at",
].join(", ");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function escapeIlikeExact(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export async function listHermesInstancesForUser(
  userId: string,
): Promise<ServiceResult<{ instances: PublicHermesInstanceSummary[]; eligibleForCustomServices: boolean; tier: string | null }>> {
  if (!supabaseAdmin) {
    return { ok: false, status: 500, error: "Database unavailable." };
  }

  const [{ data, error }, hivraAgentsResult, tierCheck] = await Promise.all([
    supabaseAdmin
      .from("hermes_instances")
      .select(PUBLIC_INSTANCE_SELECT)
      .eq("user_id", userId)
      .neq("status", "deleted")
      .order("created_at", { ascending: false })
      .limit(100),
    supabaseAdmin
      .from("hivra_agents")
      .select(HIVRA_AGENT_CUSTOM_SERVICES_SELECT)
      .eq("user_id", userId)
      .eq("type", "hermes")
      .neq("status", "deleted")
      .order("created_at", { ascending: false })
      .limit(100),
    isProTierUser(userId),
  ]);

  if (error || hivraAgentsResult?.error) {
    return { ok: false, status: 500, error: "Failed to list Hermes instances." };
  }

  const seen = new Set<string>();
  const instances: PublicHermesInstanceSummary[] = [];

  const agentRows = Array.isArray(hivraAgentsResult?.data)
    ? (hivraAgentsResult.data as unknown as HivraAgentCustomServicesRow[])
    : [];
  for (const row of agentRows) {
    if (!isSupportedProxmoxHivraHermesRow(row)) continue;
    const id = String(row.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const stored = getStoredCustomServicesFromList(row.custom_services, {
      workspaceRoot: HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
    });
    instances.push({
      id,
      name: typeof row.name === "string" && row.name.trim() ? row.name : id,
      status: typeof row.status === "string" ? row.status : "unknown",
      lifecycleState: null,
      provider: "hivra",
      backend: "hivra-agent",
      gatewayUrl: resolveHivraAgentGatewayBaseUrl(row),
      cpuLimit: typeof row.cpu === "number" ? row.cpu : null,
      ramLimit: typeof row.ram === "number" ? row.ram : null,
      customServicesCount: stored.length,
      createdAt: typeof row.created_at === "string" ? row.created_at : null,
      updatedAt: typeof row.provisioned_at === "string" ? row.provisioned_at : null,
    });
  }

  const rows = Array.isArray(data) ? (data as unknown as Record<string, unknown>[]) : [];
  for (const row of rows) {
    const id = String(row.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const config =
      row.config && typeof row.config === "object" && !Array.isArray(row.config)
        ? (row.config as Record<string, unknown>)
        : null;
    instances.push({
      id,
      name: typeof row.name === "string" && row.name.trim() ? row.name : id,
      status: typeof row.status === "string" ? row.status : "unknown",
      lifecycleState: typeof row.lifecycle_state === "string" ? row.lifecycle_state : null,
      provider: typeof row.provider === "string" ? row.provider : null,
      backend: typeof row.backend === "string" ? row.backend : null,
      gatewayUrl: resolveGatewayBaseUrl({
        gateway_url: typeof row.gateway_url === "string" ? row.gateway_url : null,
      }),
      cpuLimit: typeof row.cpu_limit === "number" ? row.cpu_limit : null,
      ramLimit: typeof row.ram_limit === "number" ? row.ram_limit : null,
      customServicesCount: getPublicCustomServices(config).length,
      createdAt: typeof row.created_at === "string" ? row.created_at : null,
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
    });
  }

  return {
    ok: true,
    data: {
      instances,
      eligibleForCustomServices: tierCheck.ok,
      tier: tierCheck.tier ?? null,
    },
  };
}

export type CustomServicesTarget =
  | { kind: "hivra_agent"; row: HivraAgentCustomServicesRow }
  | { kind: "hermes_instance"; row: CustomServicesInstanceRow };

function targetWorkspaceRoot(target: CustomServicesTarget): CustomServiceWorkspaceRoot {
  return target.kind === "hivra_agent"
    ? HIVRA_AGENT_CUSTOM_SERVICE_ROOT
    : CUSTOM_SERVICE_DEFAULT_WORKING_DIR;
}

function targetStoredServices(target: CustomServicesTarget): StoredCustomService[] {
  if (target.kind === "hivra_agent") {
    return getStoredCustomServicesFromList(target.row.custom_services, {
      workspaceRoot: HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
    });
  }
  return getStoredCustomServices(target.row.config);
}

function targetGatewayBaseUrl(target: CustomServicesTarget): string | null {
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

export async function resolveOwnedHermesInstanceForUser(
  userId: string,
  instanceIdOrName: string,
  options: { allowNameLookup?: boolean } = {},
): Promise<ServiceResult<CustomServicesInstanceRow>> {
  const key = instanceIdOrName.trim();
  if (!key) {
    return { ok: false, status: 400, error: "Instance ID or name is required." };
  }

  if (!options.allowNameLookup || UUID_REGEX.test(key)) {
    const direct = await loadOwnedCustomServicesInstance(key, userId);
    if (direct) {
      return { ok: true, data: direct };
    }
    if (!options.allowNameLookup) {
      return { ok: false, status: 404, error: "Instance not found" };
    }
  } else {
    const direct = await loadOwnedCustomServicesInstance(key, userId);
    if (direct) {
      return { ok: true, data: direct };
    }
  }

  if (!supabaseAdmin) {
    return { ok: false, status: 500, error: "Database unavailable." };
  }

  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .select(CUSTOM_SERVICES_SELECT)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .ilike("name", escapeIlikeExact(key))
    .limit(2);

  if (error || !Array.isArray(data)) {
    return { ok: false, status: 404, error: "Instance not found" };
  }

  const matches = data as unknown as CustomServicesInstanceRow[];

  if (matches.length === 0) {
    return { ok: false, status: 404, error: "Instance not found" };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      status: 409,
      error: `Multiple instances are named "${key}". Specify the instance ID instead.`,
    };
  }
  return { ok: true, data: matches[0] };
}

function findTargetService(
  services: readonly StoredCustomService[],
  serviceIdOrSlug: string,
): StoredCustomService | undefined {
  const trimmed = serviceIdOrSlug.trim();
  const byId = services.find((svc) => svc.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return services.find((svc) => svc.slug.toLowerCase() === lower);
}

export async function listCustomServicesForUser(
  userId: string,
  instanceIdOrName: string,
  options: { probe?: boolean; allowNameLookup?: boolean } = {},
): Promise<
  ServiceResult<{
    eligible: boolean;
    eligibilityReason: string | null;
    tier: string | null;
    instanceId: string;
    instanceName: string;
    instanceStatus: string;
    gatewayBaseUrl: string | null;
    workspaceRoot: CustomServiceWorkspaceRoot;
    maxServices: number;
    services: CustomServicePublicWithUrl[];
    liveStatus?: Record<string, CustomServiceProbeResult>;
    probeError?: string;
  }>
> {
  const resolvedTarget = await resolveOwnedHermesTargetForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedTarget.ok) return resolvedTarget;
  const target = resolvedTarget.data;
  const workspaceRoot = targetWorkspaceRoot(target);

  const tierCheck = await isProTierUser(userId);
  const services = targetStoredServices(target).map((svc) =>
    toPublicCustomService(svc, workspaceRoot),
  );
  const gatewayBaseUrl = targetGatewayBaseUrl(target);

  let liveStatus: Record<string, CustomServiceProbeResult> | undefined;
  let probeError: string | undefined;

  if (options.probe) {
    if (target.row.status !== "running") {
      probeError = `Computer is ${target.row.status}; start it before checking live status.`;
    } else if (services.length > 0 && supabaseAdmin) {
      if (target.kind === "hivra_agent") {
        const probeResult = await probeHivraAgentCustomServices(target.row, services);
        if (probeResult.ok) {
          liveStatus = Object.fromEntries(
            Object.entries(probeResult.liveStatus).map(([slug, entry]) => [
              slug,
              {
                listening: entry.listening,
                loopbackOnly: entry.loopbackOnly === true,
                logTail: redactSensitiveCommandOutput(entry.logTail, 2000),
              },
            ]),
          );
        } else {
          probeError = probeResult.error;
        }
      } else {
        const instance = target.row;
        const ipv4 = await resolveInstanceIpv4(instance, supabaseAdmin);
        if (!ipv4) {
          probeError = "Computer has no reachable IPv4 address.";
        } else {
          const sshOptions = getInstanceSshOptions(instance);
          const probeResult = await sshExec(
            ipv4,
            buildCustomServicesProbeScript({
              containerName: `agent-${instance.id}`,
              services,
            }),
            { timeoutMs: 20_000, ...(sshOptions ?? {}) },
          );
          if (probeResult.ok) {
            const parsed = parseCustomServicesProbeOutput(probeResult.stdout);
            liveStatus = Object.fromEntries(
              Object.entries(parsed).map(([slug, entry]) => [
                slug,
                {
                  listening: entry.listening,
                  loopbackOnly: entry.loopbackOnly === true,
                  logTail: redactSensitiveCommandOutput(entry.logTail, 2000),
                },
              ]),
            );
          } else {
            probeError = "Could not reach the computer to check live service status.";
          }
        }
      }
    }
  }

  return {
    ok: true,
    data: {
      eligible: tierCheck.ok,
      eligibilityReason: tierCheck.ok ? null : (tierCheck.reason ?? "tier_below_pro"),
      tier: tierCheck.tier ?? null,
      instanceId: target.row.id,
      instanceName: target.row.name ?? target.row.id,
      instanceStatus: target.row.status,
      gatewayBaseUrl,
      workspaceRoot,
      maxServices: MAX_CUSTOM_SERVICES_PER_INSTANCE,
      services: services.map((svc) => ({
        ...svc,
        endpointUrl: buildCustomServiceEndpointUrl(gatewayBaseUrl, svc.slug),
      })),
      ...(liveStatus !== undefined ? { liveStatus } : {}),
      ...(probeError ? { probeError } : {}),
    },
  };
}

export async function createCustomServiceForUser(
  userId: string,
  instanceIdOrName: string,
  input: CreateCustomServiceInput,
  options: { allowNameLookup?: boolean; verifyDelayMs?: number } = {},
): Promise<
  ServiceResult<{
    service: CustomServicePublicWithUrl;
    authToken: string;
    endpointUrl: string | null;
    healthUrl: string | null;
    supervisorUpgraded: boolean;
    starterScaffolded: StarterScaffoldState;
    liveStatus?: CustomServiceProbeResult;
  }>
> {
  const tierCheck = await isProTierUser(userId);
  if (!tierCheck.ok) {
    return {
      ok: false,
      status: 403,
      error: "Custom services are included with Pro, Power, and Command plans.",
    };
  }

  const resolvedTarget = await resolveOwnedHermesTargetForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedTarget.ok) return resolvedTarget;
  const target = resolvedTarget.data;
  const workspaceRoot = targetWorkspaceRoot(target);

  const existing = targetStoredServices(target);
  const validation = validateCustomServiceInput(input, existing, { workspaceRoot });
  if (!validation.ok) {
    return { ok: false, status: 400, error: validation.error };
  }

  const { stored, token } = createStoredCustomService(validation.value);
  const nextStoredServices = [...existing, stored];
  const starterFile = input.scaffoldStarter
    ? buildStarterServiceFile(input.scaffoldStarter)
    : undefined;
  const scaffold = starterFile
    ? {
        workingDir: stored.workingDir ?? workspaceRoot,
        filename: starterFile.filename,
        content: starterFile.content,
      }
    : undefined;

  const applied =
    target.kind === "hivra_agent"
      ? await applyHivraAgentCustomServicesChange({
          agent: target.row,
          nextStoredServices,
          ...(scaffold ? { scaffold } : {}),
        })
      : await applyCustomServicesChange({
          instance: target.row,
          nextStoredServices,
          allowSupervisorUpgrade: true,
          ...(scaffold ? { scaffold } : {}),
        });
  if (!applied.ok) {
    return { ok: false, status: applied.status, error: applied.error };
  }

  const gatewayBaseUrl = targetGatewayBaseUrl(target);
  const endpointUrl = buildCustomServiceEndpointUrl(gatewayBaseUrl, stored.slug);
  const healthUrl = endpointUrl ? `${endpointUrl}/health` : null;

  let liveStatus: CustomServiceProbeResult | undefined;
  if (input.verify && stored.enabled && supabaseAdmin) {
    const delayMs = options.verifyDelayMs ?? 1_500;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (target.kind === "hivra_agent") {
      const probeResult = await probeHivraAgentCustomServices(target.row, [
        toPublicCustomService(stored, workspaceRoot),
      ]);
      const entry = probeResult.ok ? probeResult.liveStatus[stored.slug] : undefined;
      if (entry) {
        liveStatus = {
          listening: entry.listening,
          loopbackOnly: entry.loopbackOnly === true,
          logTail: redactSensitiveCommandOutput(entry.logTail, 2000),
        };
      }
    } else {
      const instance = target.row;
      const ipv4 = await resolveInstanceIpv4(instance, supabaseAdmin);
      if (ipv4) {
        const sshOptions = getInstanceSshOptions(instance);
        const probeResult = await sshExec(
          ipv4,
          buildCustomServicesProbeScript({
            containerName: `agent-${instance.id}`,
            services: [toPublicCustomService(stored, workspaceRoot)],
          }),
          { timeoutMs: 15_000, ...(sshOptions ?? {}) },
        ).catch(() => null);
        if (probeResult?.ok) {
          const parsedProbe = parseCustomServicesProbeOutput(probeResult.stdout);
          const entry = parsedProbe[stored.slug];
          if (entry) {
            liveStatus = {
              listening: entry.listening,
              loopbackOnly: entry.loopbackOnly === true,
              logTail: redactSensitiveCommandOutput(entry.logTail, 2000),
            };
          }
        }
      }
    }
  }

  return {
    ok: true,
    data: {
      service: {
        ...toPublicCustomService(stored, workspaceRoot),
        endpointUrl,
      },
      authToken: token,
      endpointUrl,
      healthUrl,
      supervisorUpgraded: applied.supervisorUpgraded,
      starterScaffolded: applied.starterScaffolded,
      ...(liveStatus ? { liveStatus } : {}),
    },
  };
}

export async function updateCustomServiceForUser(
  userId: string,
  instanceIdOrName: string,
  serviceIdOrSlug: string,
  input: UpdateCustomServiceInput,
  options: { allowNameLookup?: boolean } = {},
): Promise<
  ServiceResult<{
    service: CustomServicePublicWithUrl;
    endpointUrl: string | null;
    healthUrl: string | null;
    authToken?: string;
    restarted?: boolean;
    supervisorUpgraded: boolean;
  }>
> {
  const isDisableOnly =
    input.enabled === false &&
    input.name === undefined &&
    input.slug === undefined &&
    input.port === undefined &&
    input.startCommand === undefined &&
    input.workingDir === undefined &&
    input.rotateToken !== true &&
    input.restart !== true;

  if (!isDisableOnly) {
    const tierCheck = await isProTierUser(userId);
    if (!tierCheck.ok) {
      return {
        ok: false,
        status: 403,
        error: "Custom services are included with Pro, Power, and Command plans.",
      };
    }
  }

  const resolvedTarget = await resolveOwnedHermesTargetForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedTarget.ok) return resolvedTarget;
  const target = resolvedTarget.data;
  const workspaceRoot = targetWorkspaceRoot(target);

  const existing = targetStoredServices(target);
  const targetService = findTargetService(existing, serviceIdOrSlug);
  if (!targetService) {
    return { ok: false, status: 404, error: "Custom service not found" };
  }

  const mergedInput = {
    name: input.name ?? targetService.name,
    slug: input.slug ?? targetService.slug,
    port: input.port ?? targetService.port,
    startCommand:
      input.startCommand === undefined ? targetService.startCommand : input.startCommand,
    workingDir:
      input.workingDir === undefined ? targetService.workingDir : input.workingDir,
    enabled: input.enabled ?? targetService.enabled,
  };

  const validation = validateCustomServiceInput(mergedInput, existing, {
    excludeId: targetService.id,
    workspaceRoot,
  });
  if (!validation.ok) {
    return { ok: false, status: 400, error: validation.error };
  }

  let rotatedToken: string | undefined;
  let authTokenEncrypted = targetService.authTokenEncrypted;
  let tokenPrefix = targetService.tokenPrefix;
  if (input.rotateToken) {
    const minted = mintCustomServiceToken();
    rotatedToken = minted.token;
    authTokenEncrypted = minted.encrypted;
    tokenPrefix = minted.tokenPrefix;
  }

  const nextRestartNonce = input.restart
    ? Date.now().toString(36)
    : targetService.restartNonce;

  const updatedService: StoredCustomService = {
    id: targetService.id,
    slug: validation.value.slug,
    name: validation.value.name,
    port: validation.value.port,
    ...(validation.value.startCommand ? { startCommand: validation.value.startCommand } : {}),
    workingDir: validation.value.workingDir,
    enabled: validation.value.enabled,
    ...(nextRestartNonce ? { restartNonce: nextRestartNonce } : {}),
    authTokenEncrypted,
    tokenPrefix,
    createdAt: targetService.createdAt,
    updatedAt: new Date().toISOString(),
  };

  const nextStoredServices = existing.map((svc) =>
    svc.id === targetService.id ? updatedService : svc,
  );

  const applied =
    target.kind === "hivra_agent"
      ? await applyHivraAgentCustomServicesChange({
          agent: target.row,
          nextStoredServices,
        })
      : await applyCustomServicesChange({
          instance: target.row,
          nextStoredServices,
          allowSupervisorUpgrade: true,
        });
  if (!applied.ok) {
    return { ok: false, status: applied.status, error: applied.error };
  }

  const gatewayBaseUrl = targetGatewayBaseUrl(target);
  const endpointUrl = buildCustomServiceEndpointUrl(gatewayBaseUrl, updatedService.slug);
  const healthUrl = endpointUrl ? `${endpointUrl}/health` : null;

  return {
    ok: true,
    data: {
      service: {
        ...toPublicCustomService(updatedService, workspaceRoot),
        endpointUrl,
      },
      endpointUrl,
      healthUrl,
      ...(rotatedToken ? { authToken: rotatedToken } : {}),
      ...(input.restart ? { restarted: true } : {}),
      supervisorUpgraded: applied.supervisorUpgraded,
    },
  };
}

export async function deleteCustomServiceForUser(
  userId: string,
  instanceIdOrName: string,
  serviceIdOrSlug: string,
  options: { allowNameLookup?: boolean } = {},
): Promise<ServiceResult<{ deletedId: string; deletedSlug: string }>> {
  const resolvedTarget = await resolveOwnedHermesTargetForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedTarget.ok) return resolvedTarget;
  const target = resolvedTarget.data;

  const existing = targetStoredServices(target);
  const targetService = findTargetService(existing, serviceIdOrSlug);
  if (!targetService) {
    return { ok: false, status: 404, error: "Custom service not found" };
  }

  const nextStoredServices = existing.filter((svc) => svc.id !== targetService.id);
  const applied =
    target.kind === "hivra_agent"
      ? await applyHivraAgentCustomServicesChange({
          agent: target.row,
          nextStoredServices,
        })
      : await applyCustomServicesChange({
          instance: target.row,
          nextStoredServices,
          allowSupervisorUpgrade: false,
        });
  if (!applied.ok) {
    return { ok: false, status: applied.status, error: applied.error };
  }

  return { ok: true, data: { deletedId: targetService.id, deletedSlug: targetService.slug } };
}
