import "server-only";

import { z } from "zod";

import { isProTierUser } from "@/lib/billing/pro-tier";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import {
  buildCustomServiceEndpointUrl,
  buildStarterServiceFile,
  createStoredCustomService,
  CUSTOM_SERVICE_STARTERS,
  getPublicCustomServices,
  getStoredCustomServices,
  MAX_CUSTOM_SERVICES_PER_INSTANCE,
  mintCustomServiceToken,
  toPublicCustomService,
  validateCustomServiceInput,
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
  CUSTOM_SERVICES_SELECT,
  getInstanceSshOptions,
  loadOwnedCustomServicesInstance,
  resolveGatewayBaseUrl,
  type CustomServicesInstanceRow,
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

  const [{ data, error }, tierCheck] = await Promise.all([
    supabaseAdmin
      .from("hermes_instances")
      .select(PUBLIC_INSTANCE_SELECT)
      .eq("user_id", userId)
      .neq("status", "deleted")
      .order("created_at", { ascending: false })
      .limit(100),
    isProTierUser(userId),
  ]);

  if (error) {
    return { ok: false, status: 500, error: "Failed to list Hermes instances." };
  }

  const rows = Array.isArray(data) ? (data as unknown as Record<string, unknown>[]) : [];
  const instances: PublicHermesInstanceSummary[] = rows.map((row) => {
    const config =
      row.config && typeof row.config === "object" && !Array.isArray(row.config)
        ? (row.config as Record<string, unknown>)
        : null;
    return {
      id: String(row.id),
      name: typeof row.name === "string" && row.name.trim() ? row.name : String(row.id),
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
    };
  });

  return {
    ok: true,
    data: {
      instances,
      eligibleForCustomServices: tierCheck.ok,
      tier: tierCheck.tier ?? null,
    },
  };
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
    maxServices: number;
    services: CustomServicePublicWithUrl[];
    liveStatus?: Record<string, CustomServiceProbeResult>;
    probeError?: string;
  }>
> {
  const resolvedInstance = await resolveOwnedHermesInstanceForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedInstance.ok) return resolvedInstance;
  const instance = resolvedInstance.data;

  const tierCheck = await isProTierUser(userId);
  const services = getPublicCustomServices(instance.config);
  const gatewayBaseUrl = resolveGatewayBaseUrl(instance);

  let liveStatus: Record<string, CustomServiceProbeResult> | undefined;
  let probeError: string | undefined;

  if (options.probe) {
    if (instance.status !== "running") {
      probeError = `Computer is ${instance.status}; start it before checking live status.`;
    } else if (services.length > 0 && supabaseAdmin) {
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

  return {
    ok: true,
    data: {
      eligible: tierCheck.ok,
      eligibilityReason: tierCheck.ok ? null : (tierCheck.reason ?? "tier_below_pro"),
      tier: tierCheck.tier ?? null,
      instanceId: instance.id,
      instanceName: instance.name ?? instance.id,
      instanceStatus: instance.status,
      gatewayBaseUrl,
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

  const resolvedInstance = await resolveOwnedHermesInstanceForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedInstance.ok) return resolvedInstance;
  const instance = resolvedInstance.data;

  const existing = getStoredCustomServices(instance.config);
  const validation = validateCustomServiceInput(input, existing);
  if (!validation.ok) {
    return { ok: false, status: 400, error: validation.error };
  }

  const { stored, token } = createStoredCustomService(validation.value);
  const nextStoredServices = [...existing, stored];
  const starterFile = input.scaffoldStarter
    ? buildStarterServiceFile(input.scaffoldStarter)
    : undefined;

  const applied = await applyCustomServicesChange({
    instance,
    nextStoredServices,
    allowSupervisorUpgrade: true,
    ...(starterFile
      ? {
          scaffold: {
            workingDir: stored.workingDir ?? "/workspace",
            filename: starterFile.filename,
            content: starterFile.content,
          },
        }
      : {}),
  });
  if (!applied.ok) {
    return { ok: false, status: applied.status, error: applied.error };
  }

  const gatewayBaseUrl = resolveGatewayBaseUrl(instance);
  const endpointUrl = buildCustomServiceEndpointUrl(gatewayBaseUrl, stored.slug);
  const healthUrl = endpointUrl ? `${endpointUrl}/health` : null;

  let liveStatus: CustomServiceProbeResult | undefined;
  if (input.verify && stored.enabled && supabaseAdmin) {
    const delayMs = options.verifyDelayMs ?? 1_500;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const ipv4 = await resolveInstanceIpv4(instance, supabaseAdmin);
    if (ipv4) {
      const sshOptions = getInstanceSshOptions(instance);
      const probeResult = await sshExec(
        ipv4,
        buildCustomServicesProbeScript({
          containerName: `agent-${instance.id}`,
          services: [toPublicCustomService(stored)],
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

  return {
    ok: true,
    data: {
      service: {
        ...toPublicCustomService(stored),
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

  const resolvedInstance = await resolveOwnedHermesInstanceForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedInstance.ok) return resolvedInstance;
  const instance = resolvedInstance.data;

  const existing = getStoredCustomServices(instance.config);
  const target = findTargetService(existing, serviceIdOrSlug);
  if (!target) {
    return { ok: false, status: 404, error: "Custom service not found" };
  }

  const mergedInput = {
    name: input.name ?? target.name,
    slug: input.slug ?? target.slug,
    port: input.port ?? target.port,
    startCommand:
      input.startCommand === undefined ? target.startCommand : input.startCommand,
    workingDir:
      input.workingDir === undefined ? target.workingDir : input.workingDir,
    enabled: input.enabled ?? target.enabled,
  };

  const validation = validateCustomServiceInput(mergedInput, existing, {
    excludeId: target.id,
  });
  if (!validation.ok) {
    return { ok: false, status: 400, error: validation.error };
  }

  let rotatedToken: string | undefined;
  let authTokenEncrypted = target.authTokenEncrypted;
  let tokenPrefix = target.tokenPrefix;
  if (input.rotateToken) {
    const minted = mintCustomServiceToken();
    rotatedToken = minted.token;
    authTokenEncrypted = minted.encrypted;
    tokenPrefix = minted.tokenPrefix;
  }

  const nextRestartNonce = input.restart
    ? Date.now().toString(36)
    : target.restartNonce;

  const updatedService: StoredCustomService = {
    id: target.id,
    slug: validation.value.slug,
    name: validation.value.name,
    port: validation.value.port,
    ...(validation.value.startCommand ? { startCommand: validation.value.startCommand } : {}),
    workingDir: validation.value.workingDir,
    enabled: validation.value.enabled,
    ...(nextRestartNonce ? { restartNonce: nextRestartNonce } : {}),
    authTokenEncrypted,
    tokenPrefix,
    createdAt: target.createdAt,
    updatedAt: new Date().toISOString(),
  };

  const nextStoredServices = existing.map((svc) =>
    svc.id === target.id ? updatedService : svc,
  );

  const applied = await applyCustomServicesChange({
    instance,
    nextStoredServices,
    allowSupervisorUpgrade: true,
  });
  if (!applied.ok) {
    return { ok: false, status: applied.status, error: applied.error };
  }

  const gatewayBaseUrl = resolveGatewayBaseUrl(instance);
  const endpointUrl = buildCustomServiceEndpointUrl(gatewayBaseUrl, updatedService.slug);
  const healthUrl = endpointUrl ? `${endpointUrl}/health` : null;

  return {
    ok: true,
    data: {
      service: {
        ...toPublicCustomService(updatedService),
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
  const resolvedInstance = await resolveOwnedHermesInstanceForUser(userId, instanceIdOrName, {
    allowNameLookup: options.allowNameLookup,
  });
  if (!resolvedInstance.ok) return resolvedInstance;
  const instance = resolvedInstance.data;

  const existing = getStoredCustomServices(instance.config);
  const target = findTargetService(existing, serviceIdOrSlug);
  if (!target) {
    return { ok: false, status: 404, error: "Custom service not found" };
  }

  const nextStoredServices = existing.filter((svc) => svc.id !== target.id);
  const applied = await applyCustomServicesChange({
    instance,
    nextStoredServices,
    allowSupervisorUpgrade: false,
  });
  if (!applied.ok) {
    return { ok: false, status: applied.status, error: applied.error };
  }

  return { ok: true, data: { deletedId: target.id, deletedSlug: target.slug } };
}
