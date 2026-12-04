import { SupabaseClient } from "@supabase/supabase-js";
import {
  getHetznerInstanceStatus,
  resolveGatewayConfiguration,
  buildAgentDeployScript,
  type HonchoSettings,
} from "@/lib/services/hetzner-instance-service";
import {
  buildProxmoxTenantIsolationGuard,
  getProxmoxInfrastructure,
  resolveProxmoxHostEnv,
  runProxmoxHostScript,
  resolveProxmoxGatewayUrlFromSubdomain,
  getProxmoxHostRoutingConfigFromInfrastructure,
  type ProxmoxHostRoutingConfig,
} from "@/lib/services/proxmox-instance-service";
import {
  buildWebUIBootstrapScript,
  buildWebUIProvisioningArtifacts,
  resolveInstanceAgentImageRepo,
  type WebUIDeployParams,
} from "@/lib/services/webui-instance-builder";
import { resolveRamBurst } from "@/lib/services/ram-burst";
import { deriveDnsDomainFromGatewayUrl } from "@/lib/services/cloudflare-dns";
import { PROVIDER_ID_MAP, resolveProviderBaseUrl } from "@/lib/services/provider-config";
import type { CodexVaultBundle } from "@/lib/codex-oauth";
import type { NousVaultBundle } from "@/lib/nous-oauth";
import { sshExec } from "@/lib/hetzner/ssh";
import { provisionedHetznerServerId } from "@/lib/hetzner/creation-receipt";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import { decryptApiKey } from "@/lib/crypto";
import { getRuntimeCustomServices, getStoredCustomServices } from "@/lib/custom-services";
import {
  isCodexAuthProvider,
  isNousAuthProvider,
  resolveDeploymentApiKey,
  resolveProviderDeploymentSecret,
} from "@/lib/provider-deployment-auth";
import {
  bankrRuntimeWalletAddressHistory,
  buildInstanceBankrAgentConfig,
  getBankrWalletForInstance,
  isRevokedUserConnectedWallet,
  isUserConnectedWalletRecord,
  type InstanceBankrAgentConfig,
  type InstanceBankrWalletRecord,
} from "@/lib/billing/bankr-instance-wallets";
import {
  getRuntimeAgentSettings,
  getAutoUpdateConfig,
  decryptMemorySystemSecrets,
  type MemorySystemConfig,
} from "@/lib/instance-settings";
import { isProTierUser } from "@/lib/billing/pro-tier";
import {
  isOperatorosFlavorConfig,
  resolveAgentImageForStoredConfig,
} from "@/lib/operatoros-flavor";
import { resolvePersonaSoulFromSystemPrompt } from "@/lib/persona-souls-accessor";
import type { InstanceBackend } from "@/lib/types/instance";
import { isWebfreeBackend } from "@/lib/types/instance";
import { validateProviderApiKey } from "@/lib/services/provider-validation";
import { getProfileDeploymentState } from "@/lib/profile-deployment";
import { isIpv4Literal } from "@/lib/network-address";
import {
  GUEST_SSH_REFUSED_MARKER,
  GUEST_SSH_UNREACHABLE_MESSAGE,
  buildHermesVmidBoundGuestSshPrelude,
  isHermesInstanceId,
  buildPinnedGuestSshReadinessWait,
  isValidGuestSshUser,
} from "@/lib/proxmox/hermes-guest-ssh";
import { buildInstanceUpdateReporterShell } from "@/lib/services/update-status-reporting";
import {
  BROWSER_SIDECAR_DEPLOY_ENABLED_ENV,
  isBrowserSidecarDeploymentGateEnabled,
  instanceCanFitBrowserSidecar,
} from "@/lib/browser-sidecar/deployment-gate";
import {
  buildInstanceLifecyclePatch,
  LIVE_UPDATE_FAILED_VM_MAYBE_REACHED_SUBSTATE,
  LIVE_UPDATE_FAILED_VM_REACHED_SUBSTATE,
  LIVE_UPDATE_FAILED_VM_UNREACHABLE_SUBSTATE,
} from "@/lib/instance-lifecycle";
import {
  LIVE_MUTATION_BLOCKED_LIFECYCLE_IN_LIST,
  LIVE_MUTATION_NOT_FAILED_ARCHIVE_FILTER,
  readInstanceLiveMutationBlock,
  type InstanceLiveMutationState,
} from "@/lib/services/instance-live-mutation";
import { log } from "@/lib/logger";
import { buildIdleGatedUpdateProvisioningScript } from "@/lib/services/idle-gated-update-builder";
import { buildUpdateResultExtrasShell } from "@/lib/services/box-update-safety";
import { resolveUpdateImagePolicy, type UpdateImageIntent } from "@/lib/hermes-releases/live-update";
import {
  INFLIGHT_UPDATE_GATE_BUDGET_SECONDS,
  buildClearUpdateDeferralsCommand,
  buildInFlightUpdateGateScript,
  describeInFlightDeferral,
  gatedLaunchTimeoutMs,
  inFlightGateLogFields,
  missingInFlightUpdateGateReport,
  parseInFlightUpdateGateReport,
  type InFlightDeferralReason,
  type InFlightUpdateGateReport,
} from "@/lib/services/inflight-update-gate";
import {
  isSystemLiveUpdate,
  type LiveUpdateInitiator,
} from "@/lib/services/live-update-initiator";

const LOG_SOURCE = "instance-orchestrator";

function shQuote(value: string | number): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// We mirror the row type here so this module doesn't depend on route.ts
export interface InstanceRowForOrchestration extends InstanceLiveMutationState {
  id: string;
  user_id: string;
  provider: string;
  /** User-facing agent name (column `name` on the instances table).
   *  Forwarded as HERMES_WEBUI_BOT_NAME so WebUI's Assistant Name preference
   *  seeds with the name the user gave the agent at deploy time. */
  name?: string | null;
  subdomain?: string | null;
  hetzner_server_id?: number | null;
  /** Needed to tell a Hetzner creation receipt from a live server (F090). */
  status?: string | null;
  gateway_url?: string | null;
  api_key_encrypted: string;
  api_server_key_encrypted?: string | null;
  honcho_api_key_encrypted?: string | null;
  config?: Record<string, unknown>;
  host_id?: string | null;
  proxmox_node?: string | null;
  ipv4_address?: string | null;
  cpu_limit?: number;
  ram_limit?: number;
  /** "gateway" (legacy hermes-agent) or "webui" (hermes-webui). When unset
   *  or null (rows pre-dating the WebUI backend column), callers fall
   *  back to "gateway" for backwards-compat. */
  backend?: InstanceBackend | null;
}

export function getHonchoSettingsFromInstance(instance: InstanceRowForOrchestration): HonchoSettings {
  let honchoApiKey = instance.honcho_api_key_encrypted
    ? decryptApiKey(instance.honcho_api_key_encrypted)
    : undefined;
  const cfg = instance.config?.honcho as Record<string, unknown> | undefined;
  const decryptedMem = decryptMemorySystemSecrets(
    instance.config?.memorySystem as MemorySystemConfig | undefined
  );
  if (!honchoApiKey && decryptedMem?.provider === "honcho" && decryptedMem.honchoApiKey) {
    honchoApiKey = decryptedMem.honchoApiKey;
  }

  return {
    enabled: Boolean(cfg?.enabled ?? true),
    apiKey: honchoApiKey || undefined,
    baseUrl:
      (typeof cfg?.baseUrl === "string" ? cfg.baseUrl : undefined) ||
      (decryptedMem?.provider === "honcho" ? decryptedMem.honchoBaseUrl : undefined),
    peerName: typeof cfg?.peerName === "string" ? cfg.peerName : undefined,
    aiPeer: typeof cfg?.aiPeer === "string" ? cfg.aiPeer : undefined,
    memoryMode: cfg?.memoryMode === "honcho" ? "honcho" : "hybrid",
    recallMode:
      cfg?.recallMode === "context" || cfg?.recallMode === "tools"
        ? (cfg.recallMode as "context" | "tools")
        : "hybrid",
    configMode: (cfg?.configMode as "simple" | "advanced") ?? "simple",
  };
}

export async function resolveInstanceIpv4(
  instance: InstanceRowForOrchestration,
  supabaseAdmin?: SupabaseClient
): Promise<string> {
  if (isIpv4Literal(instance.ipv4_address)) {
    return instance.ipv4_address;
  }

  // Proxmox-backed instances expose the guest's private IPv4. sshExec auto-
  // routes the private subnet through the Proxmox host as a bastion, so
  // returning privateIpv4 lets every SSH-based dashboard call (telemetry,
  // console, redeploy, etc.) reach the guest.
  const proxmoxInfrastructure = getProxmoxInfrastructure(instance.config);
  if (proxmoxInfrastructure) {
    return proxmoxInfrastructure.privateIpv4;
  }

  // 1. Try to resolve via host_id (multi-agent host)
  if (instance.host_id && supabaseAdmin) {
    const { data: host } = await supabaseAdmin
      .from("hermes_hosts")
      .select("hetzner_server_id, ipv4_address")
      .eq("id", instance.host_id)
      .single<{ hetzner_server_id: number | null; ipv4_address?: string | null }>();

    if (isIpv4Literal(host?.ipv4_address)) {
      return host.ipv4_address;
    }

    if (host?.hetzner_server_id) {
      const hs = await getHetznerInstanceStatus(host.hetzner_server_id);
      if (hs.ipv4) {
        await supabaseAdmin
          .from("hermes_hosts")
          .update({ ipv4_address: hs.ipv4 })
          .eq("id", instance.host_id);
        return hs.ipv4;
      }
    }
  }

  // 2. Try to resolve via direct hetzner_server_id (legacy single-node). A
  // creation receipt is not the live server yet, so it is skipped (F090).
  const liveHetznerServerId = provisionedHetznerServerId(instance);
  if (liveHetznerServerId) {
    const hs = await getHetznerInstanceStatus(liveHetznerServerId);
    if (hs.ipv4 && supabaseAdmin) {
      await supabaseAdmin
        .from("hermes_instances")
        .update({ ipv4_address: hs.ipv4 })
        .eq("id", instance.id);
      return hs.ipv4;
    }
    if (hs.ipv4) {
      return hs.ipv4;
    }
  }

  // 3. Final fallback: Extract from gateway_url if available
  if (instance.gateway_url) {
    try {
      const url = new URL(instance.gateway_url);
      if (isIpv4Literal(url.hostname)) {
        return url.hostname;
      }
    } catch {
      // Ignore invalid URL
    }
  }

  return "";
}

/**
 * What a live update does with the box's BANKR_* runtime env.
 *
 * - `upsert`: write the wallet's values (the only case with a config).
 *   `userConnected` marks a key from the user's own Bankr account, whose
 *   update also strips config.yaml's stale `bankr:` block and drops BANKR_*
 *   from cloned profile .env files holding any of `walletAddresses`, so each
 *   profile picks up the key this run delivers.
 * - `preserve`: leave whatever the box has. Covers no wallet row, a row with
 *   nothing to deliver (pending, failed, a revoked Hivra-provisioned row) and
 *   any lookup or decrypt failure, so a transient error never wipes live
 *   wallet credentials.
 * - `clear`: remove the disconnected wallet's BANKR_* and the `bankr:` block.
 *   Only for a row the lookup definitively resolved to a user-connected wallet
 *   the user disconnected.
 *
 * `walletAddresses` is every address the row has delivered
 * (bankrRuntimeWalletAddressHistory: the current one, which a disconnect
 * keeps, each earlier wallet a reconnect replaced and a replaced Hivra-created
 * wallet), lower-cased. A connect or disconnect can skip the restart, so the
 * box may still hold any of them. The update script matches each file's
 * BANKR_AGENT_WALLET_ADDRESS against this set and never touches a file
 * holding any other address. A revoked row without one valid address is
 * preserved instead.
 */
export type BankrRuntimeEnvPlan =
  | { action: "upsert"; config: InstanceBankrAgentConfig; userConnected: false }
  | { action: "upsert"; config: InstanceBankrAgentConfig; userConnected: true; walletAddresses: string[] }
  | {
      action: "preserve";
      reason: "no_wallet" | "not_deliverable" | "lookup_failed" | "disconnected_address_unknown";
    }
  | { action: "clear"; reason: "user_disconnected"; walletAddresses: string[] };

const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

// How long a 'redeploying' stamp may sit before the update attempt that
// wrote it is presumed abandoned rather than in-flight — the bound a new
// attempt may take the row over at. The launcher returns within seconds of
// dispatching the wrapper, but the wrapper itself pulls the image,
// recreates the agent and waits on its health check, which a loaded host
// can stretch past several minutes. A false takeover launches a second
// wrapper on the same guest — the exact double-launch the in-flight check
// below exists to prevent — so the bound errs long: 25 minutes matches
// the sibling "still possibly in-flight" bounds (RESTORING_STALE_MS in
// recover-stuck-instances, LAUNCH_FAILED_STUCK_MS in customer-incidents).
// A row whose attempt dies younger is recovered by the next fleet-sync /
// sweep tick that lands after the bound, and recover-stuck's probe owns
// the box's health meanwhile.
export const LIVE_UPDATE_ATTEMPT_TAKEOVER_MS = 25 * 60 * 1000;

function warnBankrAgentConfigUnavailable(instanceId: string, err: unknown): void {
  log.warn("bankr agent config unavailable during live update", {
    source: LOG_SOURCE,
    failureType: "bankr_agent_config_update_unavailable",
    instanceId,
    error: err instanceof Error ? err.message : String(err),
  });
}

export async function resolveBankrRuntimeEnvPlanForUpdate(
  instanceId: string,
  supabaseAdmin: SupabaseClient
): Promise<BankrRuntimeEnvPlan> {
  let record: InstanceBankrWalletRecord | null;
  try {
    record = await getBankrWalletForInstance({ instanceId, db: supabaseAdmin });
  } catch (err) {
    warnBankrAgentConfigUnavailable(instanceId, err);
    return { action: "preserve", reason: "lookup_failed" };
  }
  if (!record) return { action: "preserve", reason: "no_wallet" };

  if (isRevokedUserConnectedWallet(record)) {
    const walletAddresses = bankrRuntimeWalletAddressHistory(record);
    if (walletAddresses.length === 0) {
      log.warn("bankr runtime env left in place: disconnected user wallet has no address", {
        source: LOG_SOURCE,
        failureType: "bankr_runtime_env_clear_without_address",
        instanceId,
        walletRowId: record.id,
      });
      return { action: "preserve", reason: "disconnected_address_unknown" };
    }
    log.info("bankr runtime env cleared for a disconnected user wallet", {
      source: LOG_SOURCE,
      instanceId,
      walletRowId: record.id,
      bankrRuntimeEnv: "clear",
      walletAddressCount: walletAddresses.length,
    });
    return { action: "clear", reason: "user_disconnected", walletAddresses };
  }

  let config: InstanceBankrAgentConfig | null;
  try {
    config = await buildInstanceBankrAgentConfig(record);
  } catch (err) {
    warnBankrAgentConfigUnavailable(instanceId, err);
    return { action: "preserve", reason: "lookup_failed" };
  }
  if (!config) return { action: "preserve", reason: "not_deliverable" };
  if (!isUserConnectedWalletRecord(record)) return { action: "upsert", config, userConnected: false };
  // The delivered address is in the set too: a new key for the same wallet
  // must replace every profile copy of the old one.
  const delivered = config.walletAddress.trim();
  const walletAddresses = [
    ...(EVM_ADDRESS_PATTERN.test(delivered) ? [delivered.toLowerCase()] : []),
    ...bankrRuntimeWalletAddressHistory(record),
  ].filter((address, index, all) => all.indexOf(address) === index);
  return { action: "upsert", config, userConnected: true, walletAddresses };
}

export interface LiveUpdateOptions {
  /**
   * Who asked for this update. Required so every caller decides: a system
   * initiator (scheduled automation) passes the in-flight turn gate and may be
   * deferred; user and operator initiators recreate immediately. See
   * live-update-initiator.ts.
   */
  initiator: LiveUpdateInitiator;
  applyTerminalBackend?: boolean;
  /**
   * Whether this update should move the box onto its release ("release": the
   * UPDATE NOW button and the fleet-sync sweep) or leave the image it runs
   * alone ("current", the default: config redeploys, resizes, recovery). Only
   * matters for a box the release registry governs.
   */
  imageIntent?: UpdateImageIntent;
}

/**
 * - applied: the update was launched on the box. `inFlightGate` is the gate's
 *   report for a system update (null for user/operator updates, which skip it).
 * - deferred: a system update did NOT launch because an agent turn is in flight
 *   (`deferred_busy`) or the box could not confirm that none is running
 *   (`deferred_unverified`); nothing on the box or in the row changed. The
 *   caller retries on its next tick. `error` carries a readable reason for
 *   callers that only log it.
 * - otherwise: the launch failed (`error`).
 */
export type LiveUpdateResult =
  | {
      applied: true;
      deferred?: undefined;
      initiator: LiveUpdateInitiator;
      inFlightGate: InFlightUpdateGateReport | null;
    }
  | {
      applied: false;
      deferred: true;
      reason: InFlightDeferralReason;
      error: string;
      initiator: LiveUpdateInitiator;
      inFlightGate: InFlightUpdateGateReport;
    }
  | {
      applied: false;
      deferred?: undefined;
      error: string;
      initiator: LiveUpdateInitiator;
    };

/** Last line of the launch output that isn't the gate's report: the background pid. */
function launchedPid(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("HERMES_INFLIGHT_GATE "));
  return lines[lines.length - 1] ?? "";
}

/**
 * Did the failed launch get a command onto the guest before it died — and
 * how sure is the answer?
 *
 *   - "reached": positive evidence the launch ran on the box — guest-side
 *     stderr (the guest-bound script only writes there once the VMID-bound
 *     prelude and the SSH readiness wait passed, and the direct sshExec
 *     path only fills stderr once a command channel ran), or a remote
 *     shell exit code, which only a dispatched command produces.
 *   - "maybe_reached": the transport died without a verdict — the SSH
 *     attempt's own stage says the session was past connect (the command
 *     channel had opened, or at least auth had completed), or an
 *     uninstrumented result reports only an operation timeout or a
 *     host-side exit. The launch may be running on the guest; nothing
 *     proves it did not.
 *   - "unreachable": PROVEN never reached — the prelude refused the target
 *     or its readiness wait gave up (both print their own marker), the
 *     connect handshake itself failed (stage "connect"), or a result
 *     carries no evidence at all (config refusal, bad fingerprint).
 *
 * The split matters because the fleet-sync sweep retries a failed row whose
 * last update ran ON the box while the recovery crons own every other
 * case — a binary "not proven reached ⇒ unreachable" took a timed-out
 * launch (the classic channel-hang after dispatch, empty stderr) OUT of the
 * sweep even though the update may have been running, while stamping a
 * maybe-reached box as reached would be a claim the evidence cannot
 * support. MAYBE_REACHED stays sweep-eligible like REACHED; only proven
 * unreachable drops to recovery.
 */
export type LiveUpdateLaunchReach = "reached" | "maybe_reached" | "unreachable";

export function liveUpdateLaunchReach(result: {
  stdout?: string;
  stderr?: string;
  error?: string;
  stage?: "connect" | "ready" | "command";
}): LiveUpdateLaunchReach {
  const detail = `${result.stderr ?? ""}\n${result.error ?? ""}`;
  if (detail.includes(GUEST_SSH_REFUSED_MARKER)) return "unreachable";
  if (detail.includes(GUEST_SSH_UNREACHABLE_MESSAGE)) return "unreachable";
  if ((result.stderr ?? "").trim().length > 0) return "reached";
  if (/^Command exited with code \d+/.test(result.error ?? "")) return "reached";
  if (result.stage === "ready" || result.stage === "command") return "maybe_reached";
  // An instrumented connect-phase timeout is the one timeout that is
  // honest "unreachable": the handshake never completed, so nothing was
  // dispatched. It must outrank the uninstrumented-timeout arm below.
  if (result.stage === "connect") return "unreachable";
  // Results without a stage (the spawned/local host script, early config
  // refusals, or instrumentation written before the field existed): an
  // operation timeout or a host-side exit code still cannot prove the
  // command never ran — the launch may be mid-flight on the box.
  if (
    /operation timed out after|host script timed out after|exited with code \d+/.test(
      result.error ?? ""
    )
  ) {
    return "maybe_reached";
  }
  return "unreachable";
}

export async function applyLiveUpdate(
  instance: InstanceRowForOrchestration,
  ipv4: string,
  globalSettings: Record<string, unknown>,
  supabaseAdmin: SupabaseClient,
  options: LiveUpdateOptions
): Promise<LiveUpdateResult> {
  const { initiator } = options;
  const lifecycleBlock = await readInstanceLiveMutationBlock(supabaseAdmin, instance.id, instance);
  if (lifecycleBlock) return { applied: false as const, error: lifecycleBlock, initiator };
  const proxmoxInfrastructure = getProxmoxInfrastructure(instance.config);
  const liveHetznerServerId = provisionedHetznerServerId(instance);
  if (!proxmoxInfrastructure && !instance.host_id && !liveHetznerServerId) {
    return { applied: false as const, error: "No host attached", initiator };
  }
  if (!proxmoxInfrastructure && !ipv4) {
    return { applied: false as const, error: "Host has no IPv4 address", initiator };
  }

  const decryptedSecret = decryptApiKey(instance.api_key_encrypted);
  const providerDeploymentSecret = resolveProviderDeploymentSecret(
    instance.provider,
    decryptedSecret
  );
  const apiKey = resolveDeploymentApiKey(
    decryptedSecret,
    providerDeploymentSecret
  );
  const apiServerKey = instance.api_server_key_encrypted
    ? decryptApiKey(instance.api_server_key_encrypted)
    : "";
  const model = typeof instance.config?.model === "string" ? instance.config.model : "";
  // Clean-slate BYOK (deploy-card Managed=OFF): persisted on create as
  // config.unconfigured. Threaded into webUIParams below so a REDEPLOY of a
  // clean-slate box stays clean-slate (no provider/model/key re-seeded) and the
  // agent's native onboarding overlay keeps owning provider setup. instance.provider
  // stays at its benign default and is still read safely for PROVIDER_ID_MAP below.
  const unconfigured = instance.config?.unconfigured === true;
  // Operator OS flavor: persisted on create as config.agentFlavor +
  // config.webuiAgentImage (see operatoros-flavor.ts for the shared detection
  // every path uses). Threaded into webUIParams below so an UPDATE/redeploy
  // (a) never re-seeds a welcome persona soul over the box's autonomy SOUL and
  // (b) regenerates compose on the operatoros image instead of reverting to
  // the env-default vanilla image. resolveAgentImageForStoredConfig also
  // covers the half-migrated row that says operatoros but stored no image:
  // returning undefined there would silently boot the vanilla runtime AND
  // seed the wrong identity (the builder's SOUL gate keys on the image).
  const resolvedAgentImage = resolveAgentImageForStoredConfig(instance.config);
  const isOperatorosFlavor = isOperatorosFlavorConfig(instance.config);
  const runtimeAgentSettings = getRuntimeAgentSettings(instance.config);
  const bankrRuntimeEnvPlan = await resolveBankrRuntimeEnvPlanForUpdate(instance.id, supabaseAdmin);
  const bankrAgentConfig = bankrRuntimeEnvPlan.action === "upsert" ? bankrRuntimeEnvPlan.config : null;
  // Only a user-connected wallet changes the webfree script: a disconnect
  // clears BANKR_* belonging to any wallet the row delivered, a connect
  // replaces them, drops config.yaml's `bankr:` block and refreshes profile
  // copies. Every other plan leaves the script exactly as it was.
  const bankrRuntimeReconcile: WebUIDeployParams["bankrRuntimeReconcile"] =
    bankrRuntimeEnvPlan.action === "clear"
      ? { action: "clear_user_disconnected", walletAddresses: bankrRuntimeEnvPlan.walletAddresses }
      : bankrRuntimeEnvPlan.action === "upsert" && bankrRuntimeEnvPlan.userConnected
        ? { action: "replace_user_connected", walletAddresses: bankrRuntimeEnvPlan.walletAddresses }
        : undefined;

  // Validate API key against provider before deploying
  if (apiKey) {
    const validation = await validateProviderApiKey(instance.provider, apiKey);
    if (!validation.valid) {
      const safeValidationError = validation.error
        ? redactSensitiveCommandOutput(validation.error, 300)
        : "Unknown validation error";
      log.warn("API key validation failed but proceeding with deploy", {
        source: LOG_SOURCE,
        failureType: "api_key_validation_failed",
        instanceId: instance.id,
        userId: instance.user_id,
        provider: instance.provider,
        validationError: safeValidationError,
      });
    }
  }

  // Site-3 guard (2026-07-02 poisoning class): proxmoxInfrastructure.gatewayHost
  // can be the vmbr1 NAT bridge IP (e.g. 10.250.20.1) on a restored/recovered
  // row. This gatewayUrl flows to the gateway_url DB write below, and
  // applyLiveUpdate is the exact path recover-unhealthy-active-instances calls
  // every cycle — so a raw `https://${gatewayHost}` here re-poisons the row and
  // paints a healthy VM as unhealthy. Derive the canonical FQDN via the shipped
  // recovery helper (PR #439/#441); on null, keep the row's existing gateway_url
  // rather than persisting a bridge IP. Never fall back to the raw gatewayHost.
  const proxmoxGatewayUrl = proxmoxInfrastructure
    ? resolveProxmoxGatewayUrlFromSubdomain({
        subdomain: instance.subdomain ?? null,
        hostConfig: getProxmoxHostRoutingConfigFromInfrastructure(proxmoxInfrastructure, {
          host_id: instance.host_id ?? null,
        }),
      }) ?? instance.gateway_url ?? null
    : null;
  const { fqdn, gatewayUrl } = proxmoxInfrastructure
    ? {
        // fqdn is dead for proxmox — overridden to "localhost" below (guest
        // Caddy binds :80). This branch only sources the DB gateway_url.
        // No raw gatewayHost fallback: that exact pattern is what poisoned
        // 5 prod rows with https://10.250.20.1 (2026-06-30/07-01 incident).
        fqdn: (proxmoxGatewayUrl ?? instance.gateway_url ?? "").replace(/^https?:\/\//, ""),
        gatewayUrl: proxmoxGatewayUrl,
      }
    : resolveGatewayConfiguration({
        subdomain: instance.subdomain ?? null,
        ipv4,
        // Preserve the existing domain (sslip vs hermesos.cloud, or
        // legacy per-host sub-subdomains) so the rebuilt agent script
        // keeps the same FQDN as what's already running on the box.
        // Returns null for sslip URLs, falling back to the sslip resolver.
        dnsDomain: deriveDnsDomainFromGatewayUrl(
          instance.gateway_url,
          instance.subdomain ?? null,
        ),
      });
  const { profileRoutes, profilesToRestore } = await getProfileDeploymentState(
    supabaseAdmin,
    instance.id,
    instance.user_id
  );

  // Backend-aware deploy script. WebUI instances run a different runtime
  // (hermes-webui container reading source from a named volume) so the
  // legacy gateway-style buildAgentDeployScript would deploy the wrong
  // containers and break the instance. Mirrors the same branch present
  // in proxmox-instance-service.ts and hetzner-instance-service.ts.
  // Default to "gateway" when backend is unset (legacy rows pre-dating
  // the WebUI backend column).
  const backend: InstanceBackend = instance.backend === "webui" ? "webui" : "gateway";
  const isolatedCustomerVm =
    Boolean(proxmoxInfrastructure) ||
    (!instance.host_id && liveHetznerServerId !== null);
  const gatewayDockerAccess =
    isWebfreeBackend(backend) &&
    isolatedCustomerVm &&
    runtimeAgentSettings.enableRootAccess === true;
  let agentScript: string;
  if (isWebfreeBackend(backend)) {
    const inferenceProvider =
      instance.provider === "custom_llm"
        ? "custom"
        : PROVIDER_ID_MAP[instance.provider] ?? instance.provider;
    const customLlmBaseUrl = runtimeAgentSettings.customLlmBaseUrl;

    // Provisioning gates for browser-sidecar. It now defaults ON for Pro+
    // instances — only an explicit opt-out (browserSidecarEnabled === false)
    // suppresses it. The deployment gate keeps this special-purpose sidecar
    // absent from ordinary installs; the tier check is re-resolved on every
    // redeploy. Diagnostic logs fire only for an EXPLICIT opt-in, so the common
    // default-on paths (non-Pro+ tier, or gate-off deployments) don't spam.
    const browserSidecarExplicitOptIn = runtimeAgentSettings.browserSidecarEnabled === true;
    const wantBrowserSidecar = runtimeAgentSettings.browserSidecarEnabled !== false;
    const browserSidecarDeploymentGateEnabled = isBrowserSidecarDeploymentGateEnabled();
    let browserSidecarEnabled = false;
    let proTierCheck: Awaited<ReturnType<typeof isProTierUser>> | null = null;
    // RAM floor: never schedule the ~1.3 GB sidecar onto a box whose budget is
    // KNOWN too small (defense-in-depth against a stale/mis-set ram_limit). A
    // missing ram_limit is treated as unknown → allowed; the sidecar entrypoint
    // re-checks the live VM's actual RAM. Pass the raw nullable value (not the
    // ?? 2048 sizing default) so "unset" isn't mistaken for "2 GB".
    const browserSidecarRamSufficient = instanceCanFitBrowserSidecar(
      instance.ram_limit
    );
    if (wantBrowserSidecar && browserSidecarDeploymentGateEnabled) {
      proTierCheck = await isProTierUser(instance.user_id);
      const tierCheck = proTierCheck;
      browserSidecarEnabled = tierCheck.ok && browserSidecarRamSufficient;
      if (!tierCheck.ok && browserSidecarExplicitOptIn) {
        log.info("browser-sidecar disabled at deploy time: tier no longer qualifies", {
          source: LOG_SOURCE,
          failureType: "browser_sidecar_tier_dropped",
          instanceId: instance.id,
          userId: instance.user_id,
          reason: tierCheck.reason,
          tier: tierCheck.tier,
        });
      } else if (tierCheck.ok && !browserSidecarRamSufficient) {
        log.warn("browser-sidecar disabled at deploy time: insufficient RAM budget", {
          source: LOG_SOURCE,
          failureType: "browser_sidecar_ram_insufficient",
          instanceId: instance.id,
          userId: instance.user_id,
          ramLimitMb: instance.ram_limit ?? 2048,
        });
      }
    } else if (browserSidecarExplicitOptIn && !browserSidecarDeploymentGateEnabled) {
      log.info("browser-sidecar disabled at deploy time: deployment gate is off", {
        source: LOG_SOURCE,
        failureType: "browser_sidecar_deploy_gate_disabled",
        instanceId: instance.id,
        userId: instance.user_id,
        envVar: BROWSER_SIDECAR_DEPLOY_ENABLED_ENV,
      });
    }

    const storedCustomServices = getStoredCustomServices(instance.config);
    let customServices = undefined;
    if (storedCustomServices.length > 0) {
      const tierCheck = proTierCheck ?? (await isProTierUser(instance.user_id));
      if (tierCheck.ok) {
        customServices = getRuntimeCustomServices(instance.config);
      }
    }

    const webUIParams = {
      instanceId: instance.id,
      containerName: `agent-${instance.id}`,
      // Proxmox has two Caddy layers: public TLS on the host, plain HTTP
      // inside the guest VM. The guest Caddyfile must bind :80; using the
      // public hostname here makes Caddy redirect /health to HTTPS forever.
      fqdn: proxmoxInfrastructure ? "localhost" : fqdn,
      cpuLimit: instance.cpu_limit ?? 1,
      ramLimit: instance.ram_limit ?? 2048,
      // The container cgroup must land on the SAME ceiling the VM boots at.
      // Provisioning hands buildWebUICompose ramBurst.ceilingMb and creates the
      // VM with the same number; resizeProxmoxVm docker-updates the containers
      // to it. Without this the recreate path would regenerate compose at the
      // BASELINE and silently walk a burst-sized box back down — the same
      // "VM ceiling and container ceiling disagree" bug from the other side.
      // Burst is off by default, in which case ceilingMb === baseline and this
      // is a byte-for-byte no-op. Proxmox only: Hetzner has no burst plan.
      ramBurstMb: proxmoxInfrastructure
        ? resolveRamBurst(Math.max(1024, Math.floor(instance.ram_limit ?? 2048))).ceilingMb
        : undefined,
      llmApiKey: apiKey,
      inferenceProvider,
      defaultModel: model,
      dashboardProvider: instance.provider,
      baseUrl:
        resolveProviderBaseUrl(instance.provider, customLlmBaseUrl, apiKey) ??
        undefined,
      // Auxiliary compression model + context engine, from the instance's stored
      // agentSettings. This is the redeploy path the Configuration tab's Save &
      // apply lands on, so a dashboard change to either reaches the box here as
      // config.yaml auxiliary.compression.{provider,model} + context.engine.
      compressionProvider: runtimeAgentSettings.compressionProvider,
      compressionModel: runtimeAgentSettings.compressionModel,
      contextEngine: runtimeAgentSettings.contextEngine,
      // Stable per-instance bearer that gates the WebUI HTTP API. Re-use
      // the api_server_key the row was provisioned with so the running
      // webui's already-issued tokens keep validating after the recreate.
      webuiPassword: apiServerKey,
      tavilyApiKey: runtimeAgentSettings.tavilyApiKey,
      daytonaApiKey: runtimeAgentSettings.daytonaApiKey,
      firecrawlApiKey: runtimeAgentSettings.firecrawlApiKey,
      codexAuthBundle:
        isCodexAuthProvider(instance.provider)
          ? (providerDeploymentSecret.authBundle as CodexVaultBundle | undefined)
          : undefined,
      bankr: bankrAgentConfig,
      ...(bankrRuntimeReconcile ? { bankrRuntimeReconcile } : {}),
      browserSidecarEnabled,
      ...(customServices && customServices.length > 0 ? { customServices } : {}),
      // Docker-socket access is root-equivalent. A persisted Proxmox guest or
      // a direct, non-host-attached Hetzner server proves this runtime is in a
      // customer-dedicated VM. Shared-host/legacy rows fail closed even when
      // stale or user-controlled settings request it.
      gatewayDockerAccess,
      terminalBackend: runtimeAgentSettings.terminalBackend,
      agentName: instance.name,
      // Welcome-persona deploys carry the authored soul as the BASE of the
      // stored systemPrompt. Resolve it on the UPDATE path too (it was only
      // wired on fresh provision) so a config redeploy or a recovery redrive —
      // both of which run in update mode through this call site — re-seeds the
      // hired persona's SOUL.md when the box is still un-onboarded, instead of
      // leaving a slow-provisioned or redriven box on the factory default. The
      // seed's head-pattern guard keeps this idempotent and never overwrites a
      // real authored identity. Null for custom/no-persona deploys.
      // Operator OS always uses its own autonomy SOUL — never a welcome persona
      // (mirrors the fresh-provision gate in proxmox-instance-service.ts).
      personaSoulPrompt: isOperatorosFlavor
        ? null
        : resolvePersonaSoulFromSystemPrompt(runtimeAgentSettings.systemPrompt)?.soulPrompt ??
          null,
      // Clean-slate BYOK: when set, the builders skip all provider/model/key
      // seeding so a redeploy never re-bricks a box the user configured later.
      unconfigured,
      // Agent image override persisted at create (Operator OS boxes). Without
      // it, resolveWebUIAgentImage falls back to the env-default vanilla image
      // and every dashboard-driven update evicts the operatoros runtime.
      ...(resolvedAgentImage ? { agentImage: resolvedAgentImage } : {}),
      honchoSettings: getHonchoSettingsFromInstance(instance),
      memorySystem: (() => {
        const decrypted = decryptMemorySystemSecrets(
          instance.config?.memorySystem as MemorySystemConfig | undefined
        );
        if (decrypted?.provider === "honcho" && !decrypted.honchoApiKey && instance.honcho_api_key_encrypted) {
          return { ...decrypted, honchoApiKey: decryptApiKey(instance.honcho_api_key_encrypted) };
        }
        return decrypted;
      })(),
    };
    log.info("seeding WebUI default model from dashboard deployment selection", {
      source: LOG_SOURCE,
      failureType: "webui_default_model_seed",
      instanceId: instance.id,
      userId: instance.user_id,
      dashboardProvider: instance.provider,
      inferenceProvider,
      defaultModel: model,
      mode: "update",
    });
    // The release registry decides which agent image this update runs. A box it
    // does not govern (no release registered for its image repository) follows
    // its floating tag exactly as before.
    let imageResolution: Awaited<ReturnType<typeof resolveUpdateImagePolicy>>;
    try {
      imageResolution = isOperatorosFlavor
        ? { policy: undefined, state: null }
        : await resolveUpdateImagePolicy(supabaseAdmin, instance.id, options.imageIntent ?? "current");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error("release lookup failed before update", err instanceof Error ? err : new Error(message), {
        source: LOG_SOURCE,
        failureType: "update_release_lookup_failed",
        instanceId: instance.id,
        userId: instance.user_id,
      });
      return { applied: false as const, error: "Could not look up the release for this update", initiator };
    }
    const artifacts = isOperatorosFlavor
      ? buildWebUIProvisioningArtifacts(webUIParams, "update")
      : buildWebUIProvisioningArtifacts(webUIParams);
    // Refresh the box-local idle-gated update stack (idle sampler + hourly roll +
    // static refresh) where the box already runs it, so fixes to it (such as the
    // sampler counting web-chat turns) reach existing boxes instead of only new
    // provisions. Boxes that never had the stack are not enrolled here. Same
    // builder call as the Proxmox provision path, plus the row's pinned image so
    // the roll follows the image this compose runs.
    const rollExecutable = `/usr/local/bin/hermes-roll-${instance.id}`;
    const rollerImageRepo = resolveInstanceAgentImageRepo(instance.config);
    const idleGatedStackRefresh = `# Refresh the idle-gated update stack only where it is already installed.
if [ -x ${shQuote(rollExecutable)} ]; then
${buildIdleGatedUpdateProvisioningScript({
  instanceId: instance.id,
  backend: "gateway",
  // The roll follows the image repository this compose actually runs.
  ...(rollerImageRepo ?? resolvedAgentImage ? { agentImage: (rollerImageRepo ?? resolvedAgentImage) as string } : {}),
})}fi
`;
    agentScript = buildWebUIBootstrapScript(artifacts, webUIParams, {
      mode: "update",
      ...(imageResolution.policy ? { imagePolicy: imageResolution.policy } : {}),
      // Normal updates/recovery must retain backend changes made in the native
      // Hermes config; only the terminal/access Save & Apply flow overrides it.
      ...(options.applyTerminalBackend === true ? { applyTerminalBackend: true } : {}),
      additionalProvisioningScript: idleGatedStackRefresh,
    });
  } else {
    agentScript = buildAgentDeployScript({
      instanceId: instance.id,
      containerName: `agent-${instance.id}`,
      apiServerKey,
      provider: instance.provider,
      apiKey,
      model,
      // Preserve clean-slate BYOK across redeploys: without this the gateway
      // builder re-bakes the reconciled openrouter default model with no key →
      // "No LLM provider configured". (config.unconfigured computed above.)
      unconfigured,
      fqdn,
      cpuLimit: instance.cpu_limit ?? 1,
      ramLimit: instance.ram_limit ?? 2048,
      migrationUrl: instance.config?.migrationUrl as string | undefined,
      codexAuthBundle:
        isCodexAuthProvider(instance.provider)
          ? (providerDeploymentSecret.authBundle as CodexVaultBundle | undefined)
          : undefined,
      nousAuthBundle:
        isNousAuthProvider(instance.provider)
          ? (providerDeploymentSecret.authBundle as NousVaultBundle | undefined)
          : undefined,
      honchoSettings: getHonchoSettingsFromInstance(instance),
      bankr: bankrAgentConfig,
      agentSettings: runtimeAgentSettings,
      autoUpdate: getAutoUpdateConfig(instance.config),
      memorySystem: decryptMemorySystemSecrets(
        instance.config?.memorySystem as MemorySystemConfig | undefined
      ),
      globalSettings,
      profileRoutes,
      profilesToRestore,
    });
  }

  const scriptPath = `/tmp/hermes-update-${instance.id}.sh`;
  const wrapperPath = `/tmp/hermes-update-wrapper-${instance.id}.sh`;
  const logPath = `/tmp/hermes-update-${instance.id}.log`;
  // Single-tenant VM invariant: each Proxmox guest hosts exactly one instance, and the
  // outer caddy globs `/opt/hermes/instances/*/Caddyfile`. A misrouted deploy that lands
  // a second tenant dir here gets two `:80` blocks → caddy adapter errors → port 80
  // unbound → the legitimate tenant's gateway returns 502 until cleanup.
  const singleTenantGuard = proxmoxInfrastructure
    ? `
if [ -d /opt/hermes/instances ]; then
  stray_dirs=$(find /opt/hermes/instances -mindepth 1 -maxdepth 1 -type d ! -name "${instance.id}" 2>/dev/null)
  if [ -n "$stray_dirs" ]; then
    echo "ERROR: refusing to deploy ${instance.id} -- VM already hosts other instance(s):" >&2
    echo "$stray_dirs" >&2
    ru "failed" "stray_tenant_dir_collision" || true
    exit 64
  fi
fi
`
    : "";
// One identity for this whole update attempt: the wrapper's `ru` callback
// URL carries it as `a=`, and the 'redeploying' stamp below writes the same
// value into last_lifecycle_transition_at. The report route can then prove
// that a failure callback belongs to THIS attempt — a stale callback from
// an earlier attempt (even toward the same digest, and even when no
// occurredAt rides along) cannot claw the newer attempt's row back to
// failed, and a registry that repins mid-attempt cannot make this attempt's
// valid report look stale.
const updateAttemptStamp = new Date().toISOString();
const wrapperScript = `#!/usr/bin/env bash
set -euo pipefail
${buildInstanceUpdateReporterShell({
  instanceId: instance.id,
  dashboardUrl: process.env.NEXT_PUBLIC_APP_URL,
  apiServerKey,
  runType: "manual",
  attemptId: updateAttemptStamp,
})}
${singleTenantGuard}
${buildUpdateResultExtrasShell(instance.id)}
mkdir -p /opt/hermes/instances/${instance.id}
cd /opt/hermes/instances/${instance.id}

if bash ${scriptPath} > ${logPath} 2>&1; then
  ru "succeeded" "completed" "" "$(hermes_result_extras)" || true
else
  status=$?
  reason="$(hermes_result_reason)"
  ru "failed" "\${reason:-exit_status_\${status}}" "${logPath}" "$(hermes_result_extras)" || true
  exit "$status"
fi
`;

  // In-flight turn gate. A system-initiated update (nobody asked for this
  // restart) first asks the box whether an agent turn is running (a web-chat
  // turn in official-dashboard, or a messaging/cron/scheduled-task turn in the
  // gateway) and, while one is, prints a defer report and exits before anything
  // is written or launched; the gate caps how long that can go on per caller
  // (inflight-update-gate.ts). User and operator updates skip the check. Every
  // launched update ends every caller's deferral streak for the box.
  //
  // The gate's probe is bounded by gateBudgetSeconds, and the lane's launch
  // timeout grows by that budget (plus slack) below, so a slow Docker on the box
  // cannot push a system update past its SSH timeout into a failed launch.
  const gatePath = `/tmp/hermes-update-gate-${instance.id}.sh`;
  const gateBudgetSeconds = INFLIGHT_UPDATE_GATE_BUDGET_SECONDS;
  const gateLines = isSystemLiveUpdate(initiator)
    ? [
        `printf '%s' '${Buffer.from(
          buildInFlightUpdateGateScript({
            instanceId: instance.id,
            trigger: initiator.trigger,
            budgetSeconds: gateBudgetSeconds,
          })
        ).toString("base64")}' | base64 -d > ${gatePath}`,
        `hermes_update_gate_report="$(bash ${gatePath} </dev/null 2>/dev/null)" || true`,
        `rm -f ${gatePath}`,
        `printf '%s\\n' "$hermes_update_gate_report"`,
        `case "$hermes_update_gate_report" in *"action=defer"*) exit 0 ;; esac`,
      ]
    : [];
  const launchTimeoutMs = (baseTimeoutMs: number) =>
    isSystemLiveUpdate(initiator) ? gatedLaunchTimeoutMs(baseTimeoutMs, gateBudgetSeconds) : baseTimeoutMs;
  const innerScript = [
    ...gateLines,
    buildClearUpdateDeferralsCommand(instance.id),
    `printf '%s' '${Buffer.from(agentScript).toString("base64")}' | base64 -d > ${scriptPath}`,
    `chmod +x ${scriptPath}`,
    `printf '%s' '${Buffer.from(wrapperScript).toString("base64")}' | base64 -d > ${wrapperPath}`,
    `chmod +x ${wrapperPath}`,
    `nohup bash ${wrapperPath} </dev/null >/dev/null 2>&1 &`,
    `echo $!`,
  ].join("\n");

  // Bind the bastion env to THIS instance's host. Without this, runProxmoxHostScript
  // falls back to HERMES_PROXMOX_TARGET — a single global value — so an update for an
  // instance on fixturenodea can bastion through fixturenodea, then SSH to a private IP that resolves
  // to the wrong VM when subnets overlap (fixturenodea+fixturenodea both use 10.250.20.0/24). Prefer
  // the JSONB infrastructure block, then the row column. `failClosed:true` so a slug
  // that doesn't match any PROXMOX_<SLUG>_* env (e.g. legacy `fixturelegacy` blobs) throws
  // here with a clear message instead of silently inheriting the ambient PROXMOX_*
  // values — that fallback bit us 2026-05-17 when 11 fixturenodea VMs offered the stale
  // pre-rotation ambient key and got "All configured authentication methods failed".
  const proxmoxHostConfig: ProxmoxHostRoutingConfig | null = proxmoxInfrastructure
    ? (() => {
        const hostSlug =
          proxmoxInfrastructure.hostSlug?.trim() ||
          proxmoxInfrastructure.node?.trim() ||
          instance.proxmox_node?.trim() ||
          null;
        const hostId = proxmoxInfrastructure.hostId?.trim() || instance.host_id?.trim() || null;
        const envPrefix = proxmoxInfrastructure.hostEnvPrefix?.trim() || null;
        if (!hostSlug && !hostId && !envPrefix) return null;
        return { hostSlug, hostId, envPrefix, failClosed: true };
      })()
    : null;
  let proxmoxScriptEnv: NodeJS.ProcessEnv | Record<string, string | undefined>;
  try {
    proxmoxScriptEnv = proxmoxHostConfig
      ? resolveProxmoxHostEnv(proxmoxHostConfig, process.env)
      : process.env;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("proxmox host env resolution failed", new Error("proxmox_host_env_resolution_failed"), {
      source: LOG_SOURCE,
      failureType: "proxmox_host_env_resolution_failed",
      instanceId: instance.id,
      userId: instance.user_id,
      hostSlug: proxmoxHostConfig?.hostSlug ?? null,
      hostId: proxmoxHostConfig?.hostId ?? null,
      redactedMessage: redactSensitiveCommandOutput(message, 600),
    });
    return { applied: false as const, error: message, initiator };
  }

  // The update stream carries the box's secrets (LLM key, WebUI bearer, Bankr
  // wallet key), so it only goes to the guest the host can prove is this VMID:
  // see hermes-guest-ssh.ts. A target that can't be expressed safely never
  // reaches the host.
  let proxmoxLaunchScript: string | null = null;
  if (proxmoxInfrastructure) {
    const guestSshUser = (proxmoxScriptEnv.PROXMOX_VM_SSH_USER || "hermes").trim();
    const guestSshKeyPath = (proxmoxScriptEnv.PROXMOX_VM_SSH_KEY_PATH || "/etc/hivra/keys/vm-orchestrator").trim();
    const invalidTarget =
      !Number.isSafeInteger(proxmoxInfrastructure.vmid) || proxmoxInfrastructure.vmid < 100
        ? "stored vmid is not a Proxmox VMID"
        : !isHermesInstanceId(instance.id)
          ? "instance id is not a UUID"
        : !isIpv4Literal(proxmoxInfrastructure.privateIpv4)
          ? "stored guest ip is not an IPv4 address"
          : !isValidGuestSshUser(guestSshUser)
            ? "guest ssh user is not a plain login name"
            : !guestSshKeyPath.startsWith("/")
              ? "guest ssh key path is not absolute"
              : null;
    if (invalidTarget) {
      log.error("update guest target invalid", new Error("update_guest_target_invalid"), {
        source: LOG_SOURCE,
        failureType: "update_guest_target_invalid",
        instanceId: instance.id,
        userId: instance.user_id,
        reason: invalidTarget,
      });
      return { applied: false as const, error: `Refusing to update: ${invalidTarget}`, initiator };
    }
    proxmoxLaunchScript = [
      `#!/usr/bin/env bash`,
      `set -euo pipefail`,
      ...(gatewayDockerAccess ? [buildProxmoxTenantIsolationGuard()] : []),
      `VMID=${shQuote(proxmoxInfrastructure.vmid)}`,
      `PRIVATE_IP=${shQuote(proxmoxInfrastructure.privateIpv4)}`,
      `VM_SSH_KEY_PATH=${shQuote(guestSshKeyPath)}`,
      // The waits below MUST fit inside the runProxmoxHostScript cap, or the
      // "not reachable over SSH" diagnostic is dead code. A powered-off VM drops
      // packets rather than sending RST, so every SSH attempt burns the full
      // ConnectTimeout: the old `seq 1 12` cost 12*(5s connect + 5s sleep) =
      // 120s and the 90s cap always fired first, reporting the useless "Proxmox
      // SSH operation timed out after 90000ms" instead of naming the VM and IP.
      // That mis-attribution cost hours on 2026-07-16, when the inactivity
      // sweep's 42703 (#593) left VMs powered off under active rows and the
      // fleet-sync redeploy walked into them.
      // Worst case: guest agent 5*(5s ping) + 4*5s sleep = 45s, then SSH
      // 3*5s connect + 2*5s sleep = 25s; 70s plus a few seconds of qm calls,
      // under the 90s cap. A booting VM's agent answers inside the first wait
      // and sshd with it; a healthy one answers both on the first attempt.
      // The stored VMID can be recycled to another instance's VM after a
      // delete; the VM name must still be this instance's.
      buildHermesVmidBoundGuestSshPrelude({
        sshUser: guestSshUser,
        agentAttempts: 5,
        connectTimeoutSeconds: 5,
        expectedInstanceId: instance.id,
      }),
      buildPinnedGuestSshReadinessWait({ attempts: 3, sleepSeconds: 5 }),
      `printf '%s' '${Buffer.from(innerScript).toString("base64")}' | base64 -d | "\${GUEST_SSH[@]}" "sudo bash -s"`,
    ].join("\n");
  }

  // Script construction/provider reads can take time. Do not launch against a
  // computer archived or claimed for restoration since the caller loaded it.
  const launchBlock = await readInstanceLiveMutationBlock(supabaseAdmin, instance.id, instance);
  if (launchBlock) return { applied: false as const, error: launchBlock, initiator };

  // Snapshot the fields the attempt stamp below overwrites, so a launch the
  // in-flight gate defers — where nothing ran on the box — can hand the row
  // its exact prior state back (the deferral contract: nothing changed).
  const { data: preAttemptRow, error: preAttemptError } = await supabaseAdmin
    .from("hermes_instances")
    .select("status,lifecycle_state,lifecycle_substate,last_lifecycle_transition_at,paused_reason,gateway_url")
    .eq("id", instance.id)
    .maybeSingle();
  if (preAttemptError || !preAttemptRow) {
    return {
      applied: false as const,
      error: "Could not confirm the computer's current lifecycle state. Refresh before updating.",
      initiator,
    };
  }

  // A 'redeploying' row is an update attempt already in flight — its
  // wrapper may be running on the box right now. The compare-and-swap
  // claim below verifies the snapshot this attempt read, so adopting an
  // in-flight snapshot would let this attempt claim the row with the
  // PREVIOUS attempt's stamp as its expected value: two wrappers writing
  // the same deploy and report paths on one guest. Ordinary launches
  // refuse while the stamp is fresh enough that the earlier attempt could
  // still be running. Only a stamp old enough to prove the launcher died
  // mid-attempt (or missing entirely — no live `a=` can correlate to it)
  // is a takeover: this attempt's claim re-stamps the row, after which
  // the abandoned wrapper's `a=` matches nothing and its reports fall to
  // the stale-callback refusals.
  if (preAttemptRow.status === "redeploying") {
    const priorAttemptStampMs = Date.parse(preAttemptRow.last_lifecycle_transition_at ?? "");
    const attemptAbandoned =
      !Number.isFinite(priorAttemptStampMs) ||
      Date.now() - priorAttemptStampMs >= LIVE_UPDATE_ATTEMPT_TAKEOVER_MS;
    if (!attemptAbandoned) {
      log.info("live update refused: an attempt is already in flight", {
        source: LOG_SOURCE,
        failureType: "live_update_attempt_in_flight",
        instanceId: instance.id,
        userId: instance.user_id,
        priorAttemptStamp: preAttemptRow.last_lifecycle_transition_at,
      });
      return {
        applied: false as const,
        error: "An update is already in flight on this computer. Wait for it to finish before launching another.",
        initiator,
      };
    }
    log.info("live update taking over an abandoned attempt stamp", {
      source: LOG_SOURCE,
      failureType: "live_update_attempt_takeover",
      instanceId: instance.id,
      userId: instance.user_id,
      priorAttemptStamp: preAttemptRow.last_lifecycle_transition_at,
    });
  }

  // Claim the row for THIS attempt BEFORE the box can possibly report back.
  // The wrapper's `ru` callback URL carries updateAttemptStamp as `a=`, and
  // the update-report route correlates a report to this attempt by matching
  // last_lifecycle_transition_at — so the stamp must already be down when
  // the inner script reaches the box: a fast failure callback (the
  // single-tenant guard's `ru`, a wrapper dying on first boot) used to
  // arrive while the row still carried the previous transition value — the
  // failed-stamp predicate could never match and the row sat 'redeploying'
  // with its verdict refused.
  //
  // The claim is compare-and-swap on the exact state this attempt just
  // verified at the boundary — same status/lifecycle/transition the
  // snapshot read, same guest coordinates the caller loaded. A racing
  // attempt, pause, restore or delete since makes the write match nothing
  // and this attempt stands down BEFORE launch, where the old post-launch
  // stamp would have clobbered the row's new owner.
  let attemptClaim = supabaseAdmin
    .from("hermes_instances")
    .update({
      ...buildInstanceLifecyclePatch("redeploying", { now: updateAttemptStamp }),
      // The previous attempt's reach marker describes ITS failed launch,
      // not this one — a row mid-retry must not keep advertising it. The
      // fleet-sync sweep reads 'redeploying' + a reached marker as the
      // update-report degraded write asking for a retry; leaving a stale
      // value here would make every in-flight retry look like one.
      // (The deferred-revert below restores the snapshot's value.)
      lifecycle_substate: null,
      // Never write null over a good gateway_url — a proxmox row whose safe
      // derivation failed (no subdomain, host env unresolved) must keep its
      // existing value, not get nulled out. This is the exact write that
      // poisoned 5 prod rows with https://10.250.20.1 on 2026-06-30/07-01.
      ...(gatewayUrl ? { gateway_url: gatewayUrl } : {}),
    })
    .eq("id", instance.id)
    // blocksInstanceLiveMutation's exclusions, in the or-form that keeps the
    // same NULL semantics the read applies (unset status/lifecycle is not
    // blocked, where a plain not.in refuses NULL rows outright).
    .or('status.is.null,status.not.in.("deleted","scheduled_for_deletion")')
    .or(`lifecycle_state.is.null,lifecycle_state.not.in.${LIVE_MUTATION_BLOCKED_LIFECYCLE_IN_LIST}`)
    .or(LIVE_MUTATION_NOT_FAILED_ARCHIVE_FILTER);
  // The verified snapshot, as write predicates: status, lifecycle and the
  // transition marker must still be what the boundary read saw. The
  // transition column is bumped by every lifecycle write, so the eq also
  // catches a concurrent attempt that stamped after the snapshot read —
  // its attempt owns the row now.
  attemptClaim =
    preAttemptRow.status == null
      ? attemptClaim.is("status", null)
      : attemptClaim.eq("status", preAttemptRow.status);
  attemptClaim =
    preAttemptRow.lifecycle_state == null
      ? attemptClaim.is("lifecycle_state", null)
      : attemptClaim.eq("lifecycle_state", preAttemptRow.lifecycle_state);
  attemptClaim =
    preAttemptRow.last_lifecycle_transition_at == null
      ? attemptClaim.is("last_lifecycle_transition_at", null)
      : attemptClaim.eq("last_lifecycle_transition_at", preAttemptRow.last_lifecycle_transition_at);
  // The same guest-identity coordinates the boundary reads compared: the
  // claim may only stamp the box this attempt is about to launch against.
  for (const [column, value] of [
    ["proxmox_vmid", instance.proxmox_vmid],
    ["proxmox_node", instance.proxmox_node],
    ["host_id", instance.host_id],
    ["hetzner_server_id", instance.hetzner_server_id],
    ["ipv4_address", instance.ipv4_address],
  ] as const) {
    if (value === undefined) continue;
    attemptClaim =
      value === null ? attemptClaim.is(column, null) : attemptClaim.eq(column, value);
  }
  const { data: attemptClaimRow, error: attemptClaimError } = await attemptClaim
    .select("id")
    .maybeSingle();
  if (attemptClaimError) {
    const message = attemptClaimError.message;
    log.error("update attempt stamp write failed", new Error("live_update_state_write_failed"), {
      source: LOG_SOURCE,
      failureType: "live_update_state_write_failed",
      instanceId: instance.id,
      userId: instance.user_id,
      redactedMessage: redactSensitiveCommandOutput(message, 600),
    });
    return { applied: false as const, error: message, initiator };
  }
  if (!attemptClaimRow) {
    // Error-free zero-match: the row moved under this attempt — another
    // attempt's stamp, a restore, a delete. That move owns the row; launch
    // nothing on top of it.
    log.warn("update attempt stamp matched nothing; the row moved before launch", {
      source: LOG_SOURCE,
      failureType: "live_update_state_write_superseded",
      instanceId: instance.id,
      userId: instance.user_id,
    });
    return {
      applied: false as const,
      error: "This computer moved or was restored since it was loaded. Refresh before updating.",
      initiator,
    };
  }

  const launchResult = proxmoxLaunchScript
    ? await runProxmoxHostScript(proxmoxLaunchScript, proxmoxScriptEnv, launchTimeoutMs(90_000))
    : await sshExec(ipv4, "bash -s", {
      timeoutMs: launchTimeoutMs(30_000),
      stdin: innerScript,
    });

  // A concurrent archive/restore must not be overwritten by either the
  // success or failure patch from an update launched from an older snapshot.
  const completionBlock = await readInstanceLiveMutationBlock(supabaseAdmin, instance.id, instance);
  if (completionBlock) return { applied: false as const, error: completionBlock, initiator };
  if (!launchResult.ok) {
    const launchFailure = launchResult.stderr || launchResult.error || "";
    log.error("update launch failed", new Error("update launch failed"), {
      source: LOG_SOURCE,
      failureType: launchFailure.includes(GUEST_SSH_REFUSED_MARKER)
        ? "update_guest_identity_refused"
        : "update_launch_failed",
      instanceId: instance.id,
      userId: instance.user_id,
      redactedMessage: redactSensitiveCommandOutput(launchFailure, 600),
    });
    // Stamp lifecycle_state='failed' so recover-stuck-instances (which selects
    // lifecycle_state IN ('failed','provisioning')) re-drives this row. Without
    // it, a launch failure here returns BEFORE the redeploying-patch below, so a
    // previously-active row is left orphaned with no recovery path — the cause
    // of the 7 stuck instances on 2026-06-09 (a whole fleet-sync wave failed on
    // a shared host and none of the rows ever became recovery candidates).
    //
    // The failure also carries WHERE the launch died in lifecycle_substate:
    // the fleet-sync sweep retries a failed row only when the update actually
    // ran on the box (an image pull or script failure is a real retry), while
    // a launch refused before reaching the guest (powered off, wrong VMID,
    // dead agent) stays with recovery. The middle stamp keeps a launch whose
    // transport timed out PAST connect — the script may already be running —
    // in the sweep's retry queue: claiming it reached would overstate the
    // evidence, but dropping it to unreachable would orphan a row whose
    // update is already mid-flight. Both retry-eligible stamps converge with
    // recovery's own path: it can always re-drive the row, and the sweep
    // reads the substate to keep unreachable boxes out of its queue.
    const launchReach = liveUpdateLaunchReach(launchResult);
    // The completionBlock read above is advisory — between it and this write a
    // racing update attempt or lifecycle operation can move the row, and
    // stamping by id alone would clobber that newer state (an overlapping
    // attempt's 'redeploying' marker, a restore, a delete) or resurrect one
    // its owner already resolved. The stamp may land only while the row is
    // still in-flight under THIS attempt — the pre-launch claim wrote
    // 'redeploying' + this attempt's transition stamp, so matching both
    // proves the row's owner without trusting the (now stamped-over)
    // snapshot state. A box-side callback verdict that landed first rewrote
    // the transition or the status, so the stamp then stands down — a
    // timed-out SSH must never claw a reported success back to failed.
    // last_lifecycle_transition_at doubles as this attempt's identity
    // (`a=`): the transport may have died AFTER the wrapper started — a
    // post-connect timeout cannot prove otherwise — so the wrapper can
    // still be finishing the update on the box. The failure patch must
    // keep THIS attempt's stamp (not a fresh "now"): a late `ru` verdict
    // from the wrapper correlates to the row only while the stamp
    // matches, and a reported success may still settle this same attempt
    // to running. The write's own predicates prove the row still belongs
    // to this attempt, so carrying the stamp through cannot adopt a
    // newer owner's identity; updated_at records when the transition
    // actually landed.
    const { last_lifecycle_transition_at: _launchStampedAt, ...failedLifecyclePatch } =
      buildInstanceLifecyclePatch("failed");
    let failedStampQuery = supabaseAdmin
      .from("hermes_instances")
      .update({
        ...failedLifecyclePatch,
        last_lifecycle_transition_at: updateAttemptStamp,
        lifecycle_substate:
          launchReach === "reached"
            ? LIVE_UPDATE_FAILED_VM_REACHED_SUBSTATE
            : launchReach === "maybe_reached"
              ? LIVE_UPDATE_FAILED_VM_MAYBE_REACHED_SUBSTATE
              : LIVE_UPDATE_FAILED_VM_UNREACHABLE_SUBSTATE,
      })
      .eq("id", instance.id)
      // blocksInstanceLiveMutation's exclusions. The or-form keeps the same
      // NULL semantics the read applies — an unset status/lifecycle is not
      // blocked, where a plain not.in would refuse NULL rows outright.
      .or('status.is.null,status.not.in.("deleted","scheduled_for_deletion")')
      .or(`lifecycle_state.is.null,lifecycle_state.not.in.${LIVE_MUTATION_BLOCKED_LIFECYCLE_IN_LIST}`)
      .or(LIVE_MUTATION_NOT_FAILED_ARCHIVE_FILTER)
      // The launch-pending state this attempt owns: still redeploying under
      // this attempt's stamp. Any move since — the box's own report, another
      // attempt's claim, a recovery verdict — means that move owns the row
      // and this stale failure stands down.
      .eq("status", "redeploying")
      .eq("last_lifecycle_transition_at", updateAttemptStamp);
    // The same guest-identity coordinates the boundary reads compared: this
    // failure may only stamp the box this attempt actually launched
    // against. Coordinates the caller never loaded stay unchecked — exactly
    // like instanceLiveMutationCoordinatesChanged.
    for (const [column, value] of [
      ["proxmox_vmid", instance.proxmox_vmid],
      ["proxmox_node", instance.proxmox_node],
      ["host_id", instance.host_id],
      ["hetzner_server_id", instance.hetzner_server_id],
      ["ipv4_address", instance.ipv4_address],
    ] as const) {
      if (value === undefined) continue;
      failedStampQuery = value === null
        ? failedStampQuery.is(column, null)
        : failedStampQuery.eq(column, value);
    }
    const { data: failedStamp, error: failedStateError } = await failedStampQuery
      .select("id")
      .maybeSingle();
    if (failedStateError) {
      // Without this stamp the row is not a recovery candidate; make it visible.
      log.error("update launch failed and the failed state write also failed", new Error("live_update_state_write_failed"), {
        source: LOG_SOURCE,
        failureType: "live_update_state_write_failed",
        instanceId: instance.id,
        userId: instance.user_id,
        redactedMessage: redactSensitiveCommandOutput(failedStateError.message, 600),
      });
    } else if (!failedStamp) {
      // Error-free zero-match: the row moved to a state or guest identity
      // this attempt no longer owns — another attempt's stamp, a restore,
      // a delete. The launch failure is already logged above; the stale
      // stamp must not land over the row's new owner.
      log.warn("update launch failed but the row moved before the failed stamp; leaving the row's new owner alone", {
        source: LOG_SOURCE,
        failureType: "live_update_state_write_superseded",
        instanceId: instance.id,
        userId: instance.user_id,
      });
    }
    return {
      applied: false as const,
      error: launchResult.stderr || launchResult.error || "Failed to start update process on server",
      initiator,
    };
  }

  let inFlightGate: InFlightUpdateGateReport | null = null;
  if (isSystemLiveUpdate(initiator)) {
    inFlightGate = parseInFlightUpdateGateReport(launchResult.stdout);
    if (inFlightGate?.action === "defer") {
      // Nothing was written or launched on the box, so the row keeps its
      // status and last_synced_at; the caller's next tick retries. The
      // pre-launch attempt claim DID write the row — hand it the exact
      // state the snapshot read captured, guarded on our own stamp so a
      // row that moved on under another owner is left alone.
      //
      // The stamp alone is NOT enough: the transition value survives
      // writes that change what the row IS — an orphan cleanup that moved
      // it to 'scheduled_for_deletion', a recovery verdict that settled
      // it, a purge that armed it. The claim wrote 'redeploying' +
      // 'provisioning', so the revert may only land while the row is
      // still exactly that claimed attempt; anything else now belongs to
      // whatever moved it, and writing the snapshot back would resurrect
      // a teardown the purge already owns (the same clobber class
      // isAwaitingTeardown guards the attempt path against).
      const { error: revertError } = await supabaseAdmin
        .from("hermes_instances")
        .update({
          status: preAttemptRow.status,
          lifecycle_state: preAttemptRow.lifecycle_state,
          lifecycle_substate: preAttemptRow.lifecycle_substate,
          last_lifecycle_transition_at: preAttemptRow.last_lifecycle_transition_at,
          paused_reason: preAttemptRow.paused_reason,
          gateway_url: preAttemptRow.gateway_url,
          updated_at: new Date().toISOString(),
        })
        .eq("id", instance.id)
        .eq("status", "redeploying")
        .eq("lifecycle_state", "provisioning")
        .eq("last_lifecycle_transition_at", updateAttemptStamp);
      if (revertError) {
        // The row is left stamped 'redeploying' for an update that never
        // ran — recover-stuck-instances picks it up, but say so loudly.
        log.error("deferred update could not revert the attempt stamp", new Error("live_update_state_write_failed"), {
          source: LOG_SOURCE,
          failureType: "live_update_state_write_failed",
          instanceId: instance.id,
          userId: instance.user_id,
          trigger: initiator.trigger,
          redactedMessage: redactSensitiveCommandOutput(revertError.message, 600),
        });
      }
      // A turn in flight is routine; a box that cannot confirm it is idle
      // (gateway state stale or unreadable while it runs) may have a failing
      // gateway, so that one is loud.
      const deferral = describeInFlightDeferral(inFlightGate);
      const context = {
        source: LOG_SOURCE,
        failureType: `live_update_${deferral.reason}`,
        instanceId: instance.id,
        userId: instance.user_id,
        trigger: initiator.trigger,
        ...inFlightGateLogFields(inFlightGate),
      };
      if (deferral.kind === "busy") {
        log.info(`system live update deferred: ${deferral.summary}`, context);
      } else {
        log.warn(`system live update deferred: ${deferral.summary}`, context);
      }
      return {
        applied: false as const,
        deferred: true as const,
        reason: deferral.reason,
        error: `Deferred: ${deferral.clause} (deferral ${inFlightGate.deferrals}); the next run retries`,
        initiator,
        inFlightGate,
      };
    }
    if (!inFlightGate) {
      // The gate printed nothing usable (crashed, or the box shell ate its
      // output). The launch still went ahead, so say so rather than guess.
      inFlightGate = missingInFlightUpdateGateReport();
      log.warn("system live update launched without an in-flight gate report", {
        source: LOG_SOURCE,
        failureType: "live_update_gate_report_missing",
        instanceId: instance.id,
        userId: instance.user_id,
        trigger: initiator.trigger,
      });
    } else if (inFlightGate.verdict !== "idle") {
      // Proceeding while a turn may be running: the caller's deferral cap was
      // reached, the streak could not be recorded, or unhealthy-box recovery
      // went ahead on an unknown verdict. Loud, because it can interrupt a turn.
      log.warn("system live update proceeding past the in-flight gate", {
        source: LOG_SOURCE,
        failureType:
          inFlightGate.reason === "deferral_cap" ? "live_update_gate_cap_reached" : "live_update_gate_unverified",
        instanceId: instance.id,
        userId: instance.user_id,
        trigger: initiator.trigger,
        verdict: inFlightGate.verdict,
        gateReason: inFlightGate.reason,
        deferrals: inFlightGate.deferrals,
        streakSeconds: inFlightGate.streakSeconds,
      });
    }
  }

  // The row is already stamped 'redeploying'/'provisioning' with this
  // attempt's transition marker — the pre-launch claim above wrote it so
  // the UI shows progress and recover-stuck-instances (filtered by
  // lifecycle_state) can recover a row whose in-VM success callback never
  // lands (verified 2026-05-17 on 124 fleet-sync rows), and so the
  // update-report route can match the wrapper's `a=` callback to exactly
  // this attempt.
  //
  // Also stamp last_synced_at: the launch succeeded, so this VM is now on the
  // latest :stable image. The daily fleet-sync cron orders by this column
  // (NULLS FIRST) to advance to the next-oldest cohort each run; without the
  // bump every run would re-roll the same ~50 VMs and the fleet never
  // converges. Every applyLiveUpdate caller (fleet-sync, manual redeploy,
  // resize, recovery) recreates from :stable, so all of them advance the cursor.
  // The write is predicated on this attempt's stamp plus a status that
  // still means the update is or was succeeding: a box-side callback
  // verdict that already landed settled the attempt but KEEPS the stamp
  // (a failed report flips status to 'failed' — that box must NOT be
  // counted synced, while a reported success may still advance the
  // cursor), a takeover re-stamped it, and a row that moved owners no
  // longer belongs to this launch.
  const { error: redeployStateError } = await supabaseAdmin
    .from("hermes_instances")
    .update({ last_synced_at: new Date().toISOString() })
    .eq("id", instance.id)
    .eq("last_lifecycle_transition_at", updateAttemptStamp)
    .or('status.eq.redeploying,status.eq.running');
  if (redeployStateError) {
    // The update is already running on the box, but the fleet-sync cursor
    // did not advance. Log it so the stale row is visible.
    const message = redeployStateError.message;
    log.error("live update launched but the synced marker write failed", new Error("live_update_state_write_failed"), {
      source: LOG_SOURCE,
      failureType: "live_update_state_write_failed",
      instanceId: instance.id,
      userId: instance.user_id,
      redactedMessage: redactSensitiveCommandOutput(message, 600),
    });
    // Still report the launch: the update is running, and a caller that saw
    // applied:false could start a second one on top of it.
  }

  log.info("update launched in background", {
    source: LOG_SOURCE,
    instanceId: instance.id,
    userId: instance.user_id,
    pid: launchedPid(launchResult.stdout),
    initiator: initiator.kind,
    ...(isSystemLiveUpdate(initiator) ? { trigger: initiator.trigger } : {}),
    ...(inFlightGate ? { gateReason: inFlightGate.reason } : {}),
  });
  return { applied: true as const, initiator, inFlightGate };
}
