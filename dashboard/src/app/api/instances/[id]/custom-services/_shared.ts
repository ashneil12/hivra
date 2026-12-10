import "server-only";

import { decryptApiKey } from "@/lib/crypto";
import {
  buildCustomServicesManifestJson,
  getRuntimeCustomServices,
  getRuntimeCustomServicesFromStored,
  getStoredCustomServicesFromList,
  HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
  stripTrailingSlashes,
  type PublicCustomService,
  type StoredCustomService,
} from "@/lib/custom-services";
import { sshExec, type SshResult } from "@/lib/hetzner/ssh";
import {
  buildHivraAgentCustomServicesProbeScript,
  buildHivraAgentCustomServicesSyncScript,
} from "@/lib/hivra/agent-custom-services-sync";
import {
  describeHivraAgentExecutionContextError,
  resolveHivraAgentExecutionContext,
  type HivraAgentInfrastructureBinding,
} from "@/lib/hivra/agent-execution-context";
import {
  buildPinnedGuestHostScript,
  resolvePinnedGuestTarget,
} from "@/lib/hivra/pinned-guest-seed";
import { getRuntimeAgentSettings } from "@/lib/instance-settings";
import { trimTrailingSlashes } from "@/lib/string-utils";
import {
  buildCustomServicesLiveSyncScript,
  parseCustomServicesProbeOutput,
  parseStarterScaffoldState,
  parseSupervisorMountState,
  type CustomServiceProbeResult,
  type CustomServiceScaffoldFile,
  type StarterScaffoldState,
  type SupervisorMountState,
} from "@/lib/services/custom-services-sync";
import {
  applyLiveUpdate,
  resolveInstanceIpv4,
  type InstanceRowForOrchestration,
} from "@/lib/services/instance-orchestrator";
import { USER_LIVE_UPDATE } from "@/lib/services/live-update-initiator";
import {
  getHermesGuestSshTarget,
  getProxmoxHostRoutingConfigFromInfrastructure,
  getProxmoxInfrastructure,
  type ProxmoxHostRoutingConfig,
} from "@/lib/services/proxmox-infrastructure";
import { runProxmoxHostScript } from "@/lib/services/proxmox-instance-service";
import { buildWebUICaddyfile } from "@/lib/services/webui-instance-builder";
import { supabaseAdmin } from "@/lib/supabase";
import { isWebfreeBackend } from "@/lib/types/instance";

export type HivraAgentCustomServicesRow = HivraAgentInfrastructureBinding & {
  id: string;
  user_id: string;
  name: string | null;
  type: string;
  status: string;
  ip: string | null;
  vmid: number | null;
  cf_hostname: string | null;
  custom_services?: unknown;
  custom_services_version?: number | null;
  computer_profile?: string | null;
  sleep_state?: string | null;
  desired_state?: string | null;
  operation_id?: string | null;
  operation_kind?: string | null;
  cpu?: number | null;
  ram?: number | null;
  created_at?: string | null;
  provisioned_at?: string | null;
};

export const HIVRA_AGENT_CUSTOM_SERVICES_SELECT = [
  "id",
  "user_id",
  "name",
  "type",
  "status",
  "ip",
  "vmid",
  "cf_hostname",
  "custom_services",
  "custom_services_version",
  "computer_profile",
  "sleep_state",
  "desired_state",
  "operation_id",
  "operation_kind",
  "cpu",
  "ram",
  "created_at",
  "provisioned_at",
  "computer_substrate",
  "deployment_mode",
  "proxmox_host",
  "infrastructure_connection_id",
  "deployment_target_id",
  "infrastructure_connection_revision",
  "infrastructure_binding_token_hash",
  "infrastructure_binding_token_enforced",
  "managed_provisioner_channel",
  "provider_capacity_order_id",
  "provider_enrollment_attempt_id",
  "provider_server_id",
].join(", ");

export function isSupportedProxmoxHivraHermesRow(
  agent: Pick<HivraAgentCustomServicesRow, "type" | "computer_substrate" | "computer_profile">,
): boolean {
  if (agent.type !== "hermes") return false;
  if (agent.computer_substrate && agent.computer_substrate !== "proxmox-kvm") return false;
  if (agent.computer_profile === "windows") return false;
  return true;
}

export async function loadOwnedHivraAgentForCustomServices(
  id: string,
  userId: string,
): Promise<HivraAgentCustomServicesRow | null> {
  if (!supabaseAdmin) {
    throw new Error("Database not configured");
  }
  const { data, error } = await supabaseAdmin
    .from("hivra_agents")
    .select(HIVRA_AGENT_CUSTOM_SERVICES_SELECT)
    .eq("id", id)
    .eq("user_id", userId)
    .eq("type", "hermes")
    .neq("status", "deleted")
    .maybeSingle<HivraAgentCustomServicesRow>();

  if (error || !data) return null;
  return data;
}

export function resolveHivraAgentGatewayBaseUrl(
  agent: Pick<HivraAgentCustomServicesRow, "cf_hostname">,
): string | null {
  const host = typeof agent.cf_hostname === "string" ? agent.cf_hostname.trim() : "";
  if (!host || /\s|[/?#]/.test(host)) return null;
  return `https://${host}`;
}

export async function probeHivraAgentCustomServices(
  agent: HivraAgentCustomServicesRow,
  services: ReadonlyArray<Pick<PublicCustomService, "slug" | "port">>,
): Promise<{ ok: true; liveStatus: Record<string, CustomServiceProbeResult> } | { ok: false; error: string }> {
  try {
    const context = await resolveHivraAgentExecutionContext(agent.user_id, agent);
    const pinned = resolvePinnedGuestTarget(agent, context);
    if (!pinned.ok) {
      return { ok: false, error: `Could not verify computer identity (${pinned.reason}).` };
    }
    const guestScript = buildHivraAgentCustomServicesProbeScript(services);
    const hostScript = buildPinnedGuestHostScript(pinned.target, guestScript);
    const res = await runProxmoxHostScript(hostScript, context.env, 20_000);
    if (!res.ok) {
      return { ok: false, error: "Could not reach the computer to check live service status." };
    }
    return { ok: true, liveStatus: parseCustomServicesProbeOutput(res.stdout || "") };
  } catch {
    return { ok: false, error: "Could not reach the computer to check live service status." };
  }
}

export async function applyHivraAgentCustomServicesChange(params: {
  agent: HivraAgentCustomServicesRow;
  nextStoredServices: StoredCustomService[];
  scaffold?: CustomServiceScaffoldFile;
}): Promise<
  | {
      ok: true;
      supervisorUpgraded: boolean;
      mountState: SupervisorMountState;
      starterScaffolded: StarterScaffoldState;
    }
  | { ok: false; status: number; error: string }
> {
  const { agent, nextStoredServices, scaffold } = params;
  if (!isSupportedProxmoxHivraHermesRow(agent)) {
    return {
      ok: false,
      status: 400,
      error: "Custom services require a Hivra Proxmox Hermes computer.",
    };
  }
  if (agent.status !== "running") {
    return {
      ok: false,
      status: 409,
      error: `Custom services can only be updated while the computer is running (current status: ${agent.status}).`,
    };
  }
  if (agent.sleep_state && agent.sleep_state !== "awake") {
    return {
      ok: false,
      status: 409,
      error: "Wake the computer before updating custom services.",
    };
  }
  if (agent.operation_id || agent.operation_kind) {
    return {
      ok: false,
      status: 409,
      error: "Another operation is currently in progress on this computer. Wait for it to finish and retry.",
    };
  }

  let context: Awaited<ReturnType<typeof resolveHivraAgentExecutionContext>>;
  try {
    context = await resolveHivraAgentExecutionContext(agent.user_id, agent);
  } catch (err) {
    const described = describeHivraAgentExecutionContextError(err);
    return {
      ok: false,
      status: described?.status ?? 502,
      error: described?.message ?? "Could not resolve host credentials for this computer.",
    };
  }

  const pinned = resolvePinnedGuestTarget(agent, context);
  if (!pinned.ok) {
    return {
      ok: false,
      status: 409,
      error: `Computer identity could not be verified (${pinned.reason}).`,
    };
  }

  const prevStored = getStoredCustomServicesFromList(agent.custom_services, {
    workspaceRoot: HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
  });
  let nextRuntime: ReturnType<typeof getRuntimeCustomServicesFromStored>;
  try {
    nextRuntime = getRuntimeCustomServicesFromStored(
      nextStoredServices,
      HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
      { strictDecrypt: true },
    );
  } catch {
    return {
      ok: false,
      status: 500,
      error: "Failed to decrypt existing custom service credentials.",
    };
  }

  let syncScript: string;
  try {
    syncScript = buildHivraAgentCustomServicesSyncScript({
      services: nextRuntime,
      ...(scaffold ? { scaffold } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: err instanceof Error ? err.message : "Invalid custom service configuration.",
    };
  }

  const hostScript = buildPinnedGuestHostScript(pinned.target, syncScript);
  const syncResult = await runProxmoxHostScript(hostScript, context.env, 45_000);
  if (!syncResult.ok || !(syncResult.stdout || "").includes("CUSTOM_SERVICES_SYNC_OK")) {
    return {
      ok: false,
      status: 502,
      error: "Failed to apply custom service routing on the computer. No changes were saved.",
    };
  }

  const mountState = parseSupervisorMountState(syncResult.stdout || "");
  const starterScaffolded = parseStarterScaffoldState(syncResult.stdout || "");
  const prevVersion =
    typeof agent.custom_services_version === "number" && Number.isFinite(agent.custom_services_version)
      ? agent.custom_services_version
      : 0;

  const casRes = await supabaseAdmin!
    .from("hivra_agents")
    .update({
      custom_services: nextStoredServices,
      custom_services_version: prevVersion + 1,
    })
    .eq("id", agent.id)
    .eq("user_id", agent.user_id)
    .eq("custom_services_version", prevVersion)
    .eq("status", "running")
    .is("operation_id", null)
    .select("id")
    .maybeSingle<{ id?: string }>();

  const persistError = casRes.error;
  const casConflict = !persistError && !casRes.data?.id;

  if (casConflict) {
    let latestStored = prevStored;
    try {
      const { data: latestRow } = await supabaseAdmin!
        .from("hivra_agents")
        .select("custom_services")
        .eq("id", agent.id)
        .eq("user_id", agent.user_id)
        .maybeSingle<{ custom_services?: unknown }>();
      if (latestRow) {
        latestStored = getStoredCustomServicesFromList(latestRow.custom_services, {
          workspaceRoot: HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
        });
      }
    } catch {}
    const latestRuntime = getRuntimeCustomServicesFromStored(
      latestStored,
      HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
    );
    const resyncScript = buildPinnedGuestHostScript(
      pinned.target,
      buildHivraAgentCustomServicesSyncScript({ services: latestRuntime }),
    );
    await runProxmoxHostScript(resyncScript, context.env, 30_000).catch(() => {});
    return {
      ok: false,
      status: 409,
      error: "Another custom service update was saved at the same time. Please retry.",
    };
  }

  if (persistError) {
    const prevRuntime = getRuntimeCustomServicesFromStored(
      prevStored,
      HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
    );
    const rollbackScript = buildPinnedGuestHostScript(
      pinned.target,
      buildHivraAgentCustomServicesSyncScript({ services: prevRuntime }),
    );
    await runProxmoxHostScript(rollbackScript, context.env, 30_000).catch(() => {});
    return {
      ok: false,
      status: 500,
      error: "Failed to save custom service configuration.",
    };
  }

  return {
    ok: true,
    supervisorUpgraded: false,
    mountState,
    starterScaffolded,
  };
}

export type CustomServicesInstanceRow = InstanceRowForOrchestration & {
  status: string;
  lifecycle_state?: string | null;
  updated_at?: string | null;
  name?: string | null;
  proxmox_vmid?: number | null;
  proxmox_node?: string | null;
};

export const CUSTOM_SERVICES_SELECT = [
  "id",
  "user_id",
  "name",
  "status",
  "lifecycle_state",
  "updated_at",
  "backend",
  "provider",
  "subdomain",
  "gateway_url",
  "host_id",
  "hetzner_server_id",
  "ipv4_address",
  "api_key_encrypted",
  "api_server_key_encrypted",
  "honcho_api_key_encrypted",
  "cpu_limit",
  "ram_limit",
  "proxmox_vmid",
  "proxmox_node",
  "config",
].join(", ");

export async function loadOwnedCustomServicesInstance(
  id: string,
  userId: string,
): Promise<CustomServicesInstanceRow | null> {
  if (!supabaseAdmin) {
    throw new Error("Database not configured");
  }
  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .select(CUSTOM_SERVICES_SELECT)
    .eq("id", id)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .single<CustomServicesInstanceRow>();

  if (error || !data) return null;
  return data;
}

export function getInstanceSshOptions(
  instance: CustomServicesInstanceRow,
): { proxmoxHostConfig: ProxmoxHostRoutingConfig } | undefined {
  const infrastructure = getProxmoxInfrastructure(instance.config);
  if (!infrastructure) return undefined;
  const proxmoxHostConfig =
    getHermesGuestSshTarget(instance) ??
    getProxmoxHostRoutingConfigFromInfrastructure(infrastructure, instance);
  return proxmoxHostConfig ? { proxmoxHostConfig } : undefined;
}

export function resolveCaddySiteLabelForInstance(
  instance: CustomServicesInstanceRow,
): string {
  if (getProxmoxInfrastructure(instance.config)) {
    return "localhost";
  }
  const raw = instance.gateway_url?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" ? `http://${parsed.host}` : parsed.host;
    } catch {
      const stripped = raw.replace(/^https?:\/\//, "").split("/")[0];
      if (stripped) return stripped;
    }
  }
  return "localhost";
}

export function resolveGatewayBaseUrl(
  instance: Pick<CustomServicesInstanceRow, "gateway_url">,
): string | null {
  const raw = instance.gateway_url?.trim();
  if (!raw) return null;
  return trimTrailingSlashes(raw);
}

export async function applyCustomServicesChange(params: {
  instance: CustomServicesInstanceRow;
  nextStoredServices: StoredCustomService[];
  allowSupervisorUpgrade: boolean;
  scaffold?: CustomServiceScaffoldFile;
}): Promise<
  | {
      ok: true;
      supervisorUpgraded: boolean;
      mountState: SupervisorMountState;
      starterScaffolded: StarterScaffoldState;
    }
  | { ok: false; status: number; error: string }
> {
  const { instance, nextStoredServices, allowSupervisorUpgrade, scaffold } = params;

  if (!isWebfreeBackend(instance.backend)) {
    return {
      ok: false,
      status: 400,
      error: "Custom services require a modern Hermes computer.",
    };
  }
  if (instance.status !== "running") {
    return {
      ok: false,
      status: 409,
      error: `Custom services can only be updated while the computer is running (current status: ${instance.status}).`,
    };
  }
  if (!instance.api_server_key_encrypted) {
    return {
      ok: false,
      status: 500,
      error: "Instance gateway credentials are missing.",
    };
  }

  let apiServerKey: string;
  try {
    apiServerKey = decryptApiKey(instance.api_server_key_encrypted);
  } catch {
    return {
      ok: false,
      status: 500,
      error: "Failed to decrypt instance gateway credentials.",
    };
  }

  const ipv4 = await resolveInstanceIpv4(instance, supabaseAdmin!);
  if (!ipv4) {
    return { ok: false, status: 400, error: "Computer has no reachable IPv4 address." };
  }

  const prevConfig = instance.config ?? {};
  const nextConfig: Record<string, unknown> = {
    ...prevConfig,
    customServices: nextStoredServices,
  };
  const runtimeServices = getRuntimeCustomServices(nextConfig);
  const runtimeAgentSettings = getRuntimeAgentSettings(prevConfig);
  const containerName = `agent-${instance.id}`;
  const caddySiteLabel = resolveCaddySiteLabelForInstance(instance);

  const nextCaddyfile = buildWebUICaddyfile(caddySiteLabel, containerName, apiServerKey, {
    browserSidecarEnabled: runtimeAgentSettings.browserSidecarEnabled === true,
    instanceId: instance.id,
    customServices: runtimeServices,
  });
  const nextManifestJson = buildCustomServicesManifestJson(runtimeServices);
  const syncScript = buildCustomServicesLiveSyncScript({
    instanceId: instance.id,
    containerName,
    caddyfile: nextCaddyfile,
    manifestJson: nextManifestJson,
    ...(scaffold ? { scaffold } : {}),
  });
  const sshOptions = getInstanceSshOptions(instance);

  const syncResult: SshResult = await sshExec(ipv4, syncScript, {
    timeoutMs: 45_000,
    ...(sshOptions ?? {}),
  });

  if (!syncResult.ok || !syncResult.stdout.includes("CUSTOM_SERVICES_SYNC_OK")) {
    return {
      ok: false,
      status: 502,
      error: "Failed to apply custom service routing on the computer. No changes were saved.",
    };
  }

  const mountState = parseSupervisorMountState(syncResult.stdout);
  const starterScaffolded = parseStarterScaffoldState(syncResult.stdout);

  const rollbackVm = async () => {
    const prevRuntime = getRuntimeCustomServices(prevConfig);
    const prevCaddyfile = buildWebUICaddyfile(caddySiteLabel, containerName, apiServerKey, {
      browserSidecarEnabled: runtimeAgentSettings.browserSidecarEnabled === true,
      instanceId: instance.id,
      customServices: prevRuntime,
    });
    const prevManifest = buildCustomServicesManifestJson(prevRuntime);
    await sshExec(
      ipv4,
      buildCustomServicesLiveSyncScript({
        instanceId: instance.id,
        containerName,
        caddyfile: prevCaddyfile,
        manifestJson: prevManifest,
      }),
      { timeoutMs: 30_000, ...(sshOptions ?? {}) },
    ).catch(() => {});
  };

  const baseUpdate = supabaseAdmin!
    .from("hermes_instances")
    .update({
      config: nextConfig,
      updated_at: new Date().toISOString(),
    })
    .eq("id", instance.id)
    .eq("user_id", instance.user_id);

  let persistError: unknown = null;
  let casConflict = false;
  if (
    typeof instance.updated_at === "string" &&
    instance.updated_at.trim().length > 0 &&
    baseUpdate &&
    typeof (baseUpdate as unknown as { eq?: unknown }).eq === "function"
  ) {
    const casResult = await (
      baseUpdate as unknown as {
        eq: (col: string, val: string) => {
          select: (cols: string) => {
            maybeSingle: () => Promise<{ data: { id?: string } | null; error: unknown }>;
          };
        };
      }
    )
      .eq("updated_at", instance.updated_at)
      .select("id")
      .maybeSingle();
    persistError = casResult?.error ?? null;
    if (!persistError && !casResult?.data?.id) {
      casConflict = true;
    }
  } else {
    const plainResult = await baseUpdate;
    persistError = plainResult?.error ?? null;
  }

  if (casConflict) {
    let latestConfig: Record<string, unknown> | null = null;
    try {
      const { data: latestRow } = await supabaseAdmin!
        .from("hermes_instances")
        .select("config")
        .eq("id", instance.id)
        .eq("user_id", instance.user_id)
        .maybeSingle<{ config?: Record<string, unknown> | null }>();
      latestConfig = latestRow?.config ?? null;
    } catch {
      latestConfig = null;
    }
    const latestRuntime = getRuntimeCustomServices(latestConfig ?? prevConfig);
    const latestCaddyfile = buildWebUICaddyfile(caddySiteLabel, containerName, apiServerKey, {
      browserSidecarEnabled: runtimeAgentSettings.browserSidecarEnabled === true,
      instanceId: instance.id,
      customServices: latestRuntime,
    });
    await sshExec(
      ipv4,
      buildCustomServicesLiveSyncScript({
        instanceId: instance.id,
        containerName,
        caddyfile: latestCaddyfile,
        manifestJson: buildCustomServicesManifestJson(latestRuntime),
      }),
      { timeoutMs: 30_000, ...(sshOptions ?? {}) },
    ).catch(() => {});
    return {
      ok: false,
      status: 409,
      error: "Another custom service update was saved at the same time. Please retry.",
    };
  }

  if (persistError) {
    await rollbackVm();
    return {
      ok: false,
      status: 500,
      error: "Failed to save custom service configuration.",
    };
  }

  const hasEnabledStartCommand = runtimeServices.some(
    (svc) => svc.enabled && Boolean(svc.startCommand),
  );
  let supervisorUpgraded = false;

  if (allowSupervisorUpgrade && mountState === "absent" && hasEnabledStartCommand) {
    const updatedRow: CustomServicesInstanceRow = {
      ...instance,
      config: nextConfig,
    };
    const updateResult = await applyLiveUpdate(updatedRow, ipv4, {}, supabaseAdmin!, {
      initiator: USER_LIVE_UPDATE,
    });
    if (!updateResult.applied) {
      await supabaseAdmin!
        .from("hermes_instances")
        .update({
          config: prevConfig,
          status: instance.status,
          ...(instance.lifecycle_state !== undefined
            ? { lifecycle_state: instance.lifecycle_state }
            : {}),
          updated_at: new Date().toISOString(),
        })
        .eq("id", instance.id)
        .eq("user_id", instance.user_id);

      await rollbackVm();

      return {
        ok: false,
        status: 502,
        error:
          "Your computer needs a one-time runtime upgrade to supervise background services, and the upgrade did not complete. Please retry or click Update Now first.",
      };
    }
    supervisorUpgraded = true;
  }

  return { ok: true, supervisorUpgraded, mountState, starterScaffolded };
}
