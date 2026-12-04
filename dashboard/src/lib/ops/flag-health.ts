import {
  isCanonicalGitCanaryEnv,
  isKvmDensityBundleActive,
  resolveKvmDensityMasterState,
  type EnvLike,
  type KvmDensityMasterState,
} from "@/lib/hivra/capacity/density-rollout";
import { hostCapacityAlertsEnabled } from "@/lib/hivra/capacity/classify";
import { isReclaimAwareAdmissionEnabled } from "@/lib/hivra/capacity/density-admission";
import { isIdleRamReclaimEnabled } from "@/lib/hivra/idle-ram-reclaim";
import { parseChannelWakeMode } from "@/lib/hivra/channel-wake/config";
import { parseFastWakeFlags } from "@/lib/hivra/fast-wake-flags";
import { parseTelegramWakeMode } from "@/lib/hivra/telegram-wake/config";
import { isRamBurstEnabled } from "@/lib/services/ram-burst";

/**
 * Pure, secret-free runtime flag health and split-brain detector.
 *
 * Evaluates effective boolean/enum states of operational and product switches
 * without ever reading or returning secret values, and surfaces:
 *  - Client/server split-brain mismatches (e.g. server flag ON while UI flag OFF)
 *  - Hardcoded no-op legacy fuses (e.g. HIVRA_IDLE_PARK_ENABLED)
 *  - Retired/dead Vercel env vars still present with zero code references
 */

export const RETIRED_ENV_VARS = [
  "CLAIM_WINDOW_HOURS",
  "HERMES_CARD_FREE_TRIAL_ENABLED",
  "HERMES_CARD_FREE_TRIAL_EPOCH",
  "HERMES_CARD_REQUIRED_TRIAL_ENABLED",
  "HERMES_CHAT_JOBS_SIDECAR_ENABLED",
  "HERMES_DUNNING_SWEEP_ENABLED",
  "HERMES_GITHUB_BRANCH",
  "HERMES_MANAGED_VENICE_STARTER_CREDIT_ENABLED",
  "HERMES_TRIAL_EXPIRY_SWEEP_ENABLED",
  "HERMES_VERBOSE_ERROR_MESSAGES",
  "HERMES_WEBUI_AGENT_PROVISION_CANARY_IMAGE",
  "HIVRA_PROD_ENABLED",
  "HIVRA_WORKSPACE_SHELL_ENABLED",
  "MANAGED_VENICE_PER_USER_RPM",
  "MAX_FREE_INSTANCES",
  "NEXT_PUBLIC_GOOGLE_AUTH_ENABLED",
  "NEXT_PUBLIC_HERMES_ARCHIVE_UPGRADE_WALL_ENABLED",
  "NEXT_PUBLIC_HERMES_CARD_REQUIRED_TRIAL_ENABLED",
  "NEXT_PUBLIC_HERMES_CHAT_JOBS_SIDECAR_ENABLED",
  "NEXT_PUBLIC_HERMES_SECOND_AGENT_UPGRADE_ENABLED",
  "NEXT_PUBLIC_HERMES_SLEEP_UPGRADE_PROMPT_ENABLED",
  "NEXT_PUBLIC_HERMES_TRIAL_UI_ENABLED",
  "NEXT_PUBLIC_HERMES_UPSELL_PREVIEW",
  "NEXT_PUBLIC_HERMES_USAGE_UPGRADE_CTA_ENABLED",
  "NEXT_PUBLIC_HETZNER_LOCATION",
  "NEXT_PUBLIC_HETZNER_SERVER_TYPE",
  "NEXT_PUBLIC_HIVRA_AGENTS",
  "NEXT_PUBLIC_HIVRA_PROD_ENABLED",
  "NEXT_PUBLIC_HIVRA_WORKSPACE_SHELL_ENABLED",
  "NEXT_PUBLIC_PIPEDREAM_CONNECT_ENABLED",
  "NEXT_PUBLIC_WEBUI_IFRAME_ENABLED",
  "PIPEDREAM_ENVIRONMENT",
  "PROXMOX_AGENT_PROBE_TIMEOUT_MS",
  "RESERVATION_AUTO_INVITE_ENABLED",
  "STRIPE_TRIAL_OFFER_COUPON_ID",
  "WORKSPACE_CLOUD_BILLING_BYPASS",
] as const;

export type FlagAnomalySeverity = "warn" | "info";

export interface FlagAnomaly {
  code: string;
  severity: FlagAnomalySeverity;
  flags: string[];
  detail: string;
}

export interface FlagHealthReport {
  environment: "canary" | "production" | "other";
  groups: {
    densityAndCapacity: {
      masterState: KvmDensityMasterState;
      hostCapacityAlerts: boolean;
      agentMemorySampling: boolean;
      idleRamReclaim: boolean;
      reclaimAwareAdmission: boolean;
      memoryFloorsMode: "off" | "dry" | "on" | "restore";
      wakeMakesRoom: boolean;
      agentActivitySampling: boolean;
      ramBurst: boolean;
    };
    sleepAndWake: {
      sleepMode: "off" | "canary" | "on";
      sleepUi: boolean;
      channelWakeServer: boolean;
      channelWakeUi: boolean;
      fastWakeServer: boolean;
      fastWakeUi: boolean;
      telegramWakeServer: boolean;
      telegramWakeUi: boolean;
      classicHolderSleep: boolean;
      idleParkFlagSet: boolean;
    };
    billingAndVenice: {
      billingV2Server: boolean;
      billingV2Ui: boolean;
      cryptoBillingServer: boolean;
      cryptoBillingUi: boolean;
      creditTopupsServer: boolean;
      creditTopupsUi: boolean;
      selfServeDowngradeServer: boolean;
      selfServeDowngradeUi: boolean;
      cardTrial: boolean;
      dunningEmail: boolean;
      lapseEnforceLive: boolean;
      managedVeniceAutoRecover: boolean;
      managedVeniceSpendCaps: boolean;
      venicePromo: boolean;
    };
    catalogAndFeatures: {
      universalCatalog: boolean;
      githubDeploy: boolean;
      launchCatalog: boolean;
      makerClaims: boolean;
      openbot: boolean;
      nuphos: boolean;
      freeCloudAgent: boolean;
      hivraMemory: boolean;
      agentTools: boolean;
      computerExportServer: boolean;
      computerExportUi: boolean;
      computerBackupsServer: boolean;
      computerBackupsUi: boolean;
      accessLogServer: boolean;
      accessLogUi: boolean;
      allowedSitesUi: boolean;
      restorePointsUi: boolean;
      homeConnector: boolean;
      localBridge: boolean;
      desktopBrowserSignIn: boolean;
    };
  };
  anomalies: FlagAnomaly[];
  retiredEnvVarsPresent: string[];
}

function isOneOrTrue(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === "1" || v === "true";
}

function isOneTrueOrOn(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

function isTrueExact(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function parseSleepModeSafe(value: string | undefined): "off" | "canary" | "on" {
  const v = value?.trim().toLowerCase();
  if (v === "on" || v === "canary") return v;
  return "off";
}

function resolveMemoryFloorsModePure(env: EnvLike): "off" | "dry" | "on" | "restore" {
  const value = env.HIVRA_AGENT_MEMORY_FLOORS?.trim().toLowerCase();
  if (value) return value === "dry" || value === "on" || value === "restore" ? value : "off";
  const master = resolveKvmDensityMasterState(env);
  if (master === "on") return "on";
  if (master === "canary-default") return "dry";
  return "off";
}

function resolveWakeMakesRoomPure(env: EnvLike): boolean {
  const raw = env.HIVRA_WAKE_MAKES_ROOM?.trim().toLowerCase();
  if (raw) return raw === "on" || raw === "1" || raw === "true";
  return isKvmDensityBundleActive(env);
}

function resolveAgentMemorySamplingPure(env: EnvLike): boolean {
  const raw = env.HIVRA_AGENT_MEMORY_SAMPLING?.trim();
  if (raw) return raw === "1";
  return isKvmDensityBundleActive(env);
}

function resolveAgentActivitySamplingPure(env: EnvLike): boolean {
  const raw = env.HIVRA_AGENT_ACTIVITY_SAMPLING?.trim();
  if (raw) return raw === "1";
  return isKvmDensityBundleActive(env);
}

function resolveManagedVeniceAutoRecoverPure(env: EnvLike): boolean {
  const raw = env.MANAGED_VENICE_AUTO_RECOVER_ENABLED?.trim();
  if (raw) return raw === "true";
  return isCanonicalGitCanaryEnv(env);
}

function detectEnvironment(env: EnvLike): "canary" | "production" | "other" {
  if (isCanonicalGitCanaryEnv(env)) return "canary";
  if (env.VERCEL === "1" && env.VERCEL_ENV === "production" && env.VERCEL_PROJECT_PRODUCTION_URL === "hivra.cloud") {
    return "production";
  }
  return "other";
}

export function evaluateFlagHealth(env: EnvLike = process.env): FlagHealthReport {
  const environment = detectEnvironment(env);

  const densityAndCapacity = {
    masterState: resolveKvmDensityMasterState(env),
    hostCapacityAlerts: hostCapacityAlertsEnabled(env),
    agentMemorySampling: resolveAgentMemorySamplingPure(env),
    idleRamReclaim: isIdleRamReclaimEnabled(env),
    reclaimAwareAdmission: isReclaimAwareAdmissionEnabled(env),
    memoryFloorsMode: resolveMemoryFloorsModePure(env),
    wakeMakesRoom: resolveWakeMakesRoomPure(env),
    agentActivitySampling: resolveAgentActivitySamplingPure(env),
    ramBurst: isRamBurstEnabled(env),
  };

  const sleepMode = parseSleepModeSafe(env.HIVRA_SLEEP_MODE);
  const sleepUi = env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP === "1";
  const channelWakeServer = parseChannelWakeMode(env.HIVRA_CHANNEL_WAKE) !== "off";
  const rawChannelUi = env.NEXT_PUBLIC_HIVRA_CHANNEL_WAKE?.trim().toLowerCase();
  const channelWakeUi = sleepUi && (rawChannelUi ? rawChannelUi === "1" || rawChannelUi === "true" : environment === "canary");
  const rawFastServer = env.HIVRA_FAST_WAKE?.trim();
  const fastWakeServer = rawFastServer ? parseFastWakeFlags(rawFastServer).size > 0 : environment === "canary";
  const rawFastUi = env.NEXT_PUBLIC_HIVRA_FAST_WAKE?.trim();
  const fastWakeUi = sleepUi && (rawFastUi ? parseFastWakeFlags(rawFastUi).size > 0 : environment === "canary");
  const telegramWakeServer = parseTelegramWakeMode(env.HIVRA_TELEGRAM_WAKE) !== "off";
  const telegramWakeUi = sleepUi && env.NEXT_PUBLIC_HIVRA_TELEGRAM_WAKE === "1";
  const idleParkFlagSet = isTrueExact(env.HIVRA_IDLE_PARK_ENABLED);

  const sleepAndWake = {
    sleepMode,
    sleepUi,
    channelWakeServer,
    channelWakeUi,
    fastWakeServer,
    fastWakeUi,
    telegramWakeServer,
    telegramWakeUi,
    classicHolderSleep: env.HERMES_CLASSIC_HOLDER_SLEEP_ENABLED === "true",
    idleParkFlagSet,
  };

  const billingV2Server = env.BILLING_V2_ENABLED === "true" || env.NEXT_PUBLIC_BILLING_V2_ENABLED === "true";
  const billingV2Ui = env.NEXT_PUBLIC_BILLING_V2_ENABLED === "true";
  const cryptoBillingServer = env.CRYPTO_BILLING_ENABLED === "true" || env.NEXT_PUBLIC_CRYPTO_BILLING_ENABLED === "true";
  const cryptoBillingUi = env.NEXT_PUBLIC_CRYPTO_BILLING_ENABLED === "true";
  const creditTopupsServer = env.CREDIT_TOPUPS_ENABLED === "true" || env.NEXT_PUBLIC_CREDIT_TOPUPS_ENABLED === "true";
  const creditTopupsUi = env.NEXT_PUBLIC_CREDIT_TOPUPS_ENABLED === "true";
  const selfServeDowngradeServer = env.HERMES_SELF_SERVE_DOWNGRADE_ENABLED === "true";
  const selfServeDowngradeUi = env.NEXT_PUBLIC_SELF_SERVE_DOWNGRADE_ENABLED === "true";

  const billingAndVenice = {
    billingV2Server,
    billingV2Ui,
    cryptoBillingServer,
    cryptoBillingUi,
    creditTopupsServer,
    creditTopupsUi,
    selfServeDowngradeServer,
    selfServeDowngradeUi,
    cardTrial: env.HIVRA_CARD_TRIAL?.trim().toLowerCase() === "on",
    dunningEmail: isTrueExact(env.HERMES_DUNNING_EMAIL_ENABLED),
    lapseEnforceLive: env.HIVRA_LAPSE_ENFORCE_LIVE === "true",
    managedVeniceAutoRecover: resolveManagedVeniceAutoRecoverPure(env),
    managedVeniceSpendCaps: isTrueExact(env.MANAGED_VENICE_SPEND_CAPS_ENABLED),
    venicePromo: env.HIVRA_VENICE_PROMO_ENABLED === "true" && env.NEXT_PUBLIC_HIVRA_VENICE_PROMO_ENABLED === "true",
  };

  const universalCatalog = isOneOrTrue(env.NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG);
  const githubDeployRaw = env.NEXT_PUBLIC_HIVRA_GITHUB_DEPLOY?.trim().toLowerCase();
  const githubDeploy =
    githubDeployRaw === "1" || githubDeployRaw === "true"
      ? true
      : githubDeployRaw === "0" || githubDeployRaw === "false"
        ? false
        : universalCatalog;
  const launchCatalog = isOneOrTrue(env.NEXT_PUBLIC_HIVRA_LAUNCH_CATALOG);
  const computerExportServer = isOneOrTrue(env.HIVRA_COMPUTER_EXPORT_ENABLED);
  const computerExportUi = env.NEXT_PUBLIC_HIVRA_COMPUTER_EXPORT === "true";
  const computerBackupsServer = isOneTrueOrOn(env.HIVRA_COMPUTER_BACKUPS);
  const computerBackupsUi = isOneTrueOrOn(env.NEXT_PUBLIC_HIVRA_COMPUTER_BACKUPS_UI);
  const accessLogServer = isOneTrueOrOn(env.HIVRA_ACCESS_LOG_COLLECTION);
  const accessLogUi = env.NEXT_PUBLIC_HIVRA_ACCESS_LOG === "true";

  const catalogAndFeatures = {
    universalCatalog,
    githubDeploy,
    launchCatalog,
    makerClaims: launchCatalog && isOneOrTrue(env.NEXT_PUBLIC_HIVRA_MAKER_CLAIMS),
    openbot: isOneOrTrue(env.NEXT_PUBLIC_HIVRA_OPENBOT_AGENT),
    nuphos: isOneOrTrue(env.NEXT_PUBLIC_HIVRA_NUPHOS_AGENT),
    freeCloudAgent: isOneOrTrue(env.NEXT_PUBLIC_HIVRA_FREE_CLOUD_AGENT),
    hivraMemory: isOneOrTrue(env.NEXT_PUBLIC_HIVRA_MEMORY),
    agentTools: isOneOrTrue(env.NEXT_PUBLIC_HIVRA_AGENT_TOOLS_ENABLED),
    computerExportServer,
    computerExportUi,
    computerBackupsServer,
    computerBackupsUi,
    accessLogServer,
    accessLogUi,
    allowedSitesUi: env.NEXT_PUBLIC_HIVRA_ALLOWED_SITES === "true",
    restorePointsUi: env.NEXT_PUBLIC_HIVRA_RESTORE_POINTS_ENABLED === "true",
    homeConnector: isTrueExact(env.HIVRA_HOME_CONNECTOR_ENABLED),
    localBridge: isTrueExact(env.HIVRA_LOCAL_BRIDGE_ENABLED),
    desktopBrowserSignIn: isOneTrueOrOn(env.HIVRA_DESKTOP_BROWSER_SIGNIN),
  };

  const anomalies: FlagAnomaly[] = [];
  const checkPair = (
    code: string,
    serverOn: boolean,
    uiOn: boolean,
    serverFlag: string,
    uiFlag: string,
    detail: string,
  ) => {
    if (serverOn !== uiOn) {
      anomalies.push({ code, severity: "warn", flags: [serverFlag, uiFlag], detail });
    }
  };

  checkPair("sleep_ui_mismatch", sleepMode !== "off", sleepUi, "HIVRA_SLEEP_MODE", "NEXT_PUBLIC_HIVRA_AGENT_SLEEP", "Sleep backend mode and sleep UI switch disagree.");
  checkPair("channel_wake_ui_mismatch", channelWakeServer, channelWakeUi, "HIVRA_CHANNEL_WAKE", "NEXT_PUBLIC_HIVRA_CHANNEL_WAKE", "Matrix channel-wake backend and UI switch disagree.");
  checkPair("fast_wake_ui_mismatch", fastWakeServer, fastWakeUi, "HIVRA_FAST_WAKE", "NEXT_PUBLIC_HIVRA_FAST_WAKE", "Fast-wake server features and client early_wake switch disagree.");
  checkPair("telegram_wake_ui_mismatch", telegramWakeServer, telegramWakeUi, "HIVRA_TELEGRAM_WAKE", "NEXT_PUBLIC_HIVRA_TELEGRAM_WAKE", "Telegram wake backend and UI switch disagree.");
  checkPair("computer_export_ui_mismatch", computerExportServer, computerExportUi, "HIVRA_COMPUTER_EXPORT_ENABLED", "NEXT_PUBLIC_HIVRA_COMPUTER_EXPORT", "Computer export backend and UI switch disagree.");
  checkPair("computer_backups_ui_mismatch", computerBackupsServer, computerBackupsUi, "HIVRA_COMPUTER_BACKUPS", "NEXT_PUBLIC_HIVRA_COMPUTER_BACKUPS_UI", "Computer backups backend and UI switch disagree.");
  checkPair("access_log_ui_mismatch", accessLogServer, accessLogUi, "HIVRA_ACCESS_LOG_COLLECTION", "NEXT_PUBLIC_HIVRA_ACCESS_LOG", "Access log backend collection and UI switch disagree.");
  checkPair("self_serve_downgrade_ui_mismatch", selfServeDowngradeServer, selfServeDowngradeUi, "HERMES_SELF_SERVE_DOWNGRADE_ENABLED", "NEXT_PUBLIC_SELF_SERVE_DOWNGRADE_ENABLED", "Self-serve downgrade API and UI switch disagree.");
  checkPair("credit_topups_ui_mismatch", creditTopupsServer, creditTopupsUi, "CREDIT_TOPUPS_ENABLED", "NEXT_PUBLIC_CREDIT_TOPUPS_ENABLED", "Credit top-ups backend and UI switch disagree.");
  checkPair("billing_v2_ui_mismatch", billingV2Server, billingV2Ui, "BILLING_V2_ENABLED", "NEXT_PUBLIC_BILLING_V2_ENABLED", "Billing v2 backend and UI switch disagree.");
  checkPair("crypto_billing_ui_mismatch", cryptoBillingServer, cryptoBillingUi, "CRYPTO_BILLING_ENABLED", "NEXT_PUBLIC_CRYPTO_BILLING_ENABLED", "Crypto billing backend and UI switch disagree.");

  if (idleParkFlagSet) {
    anomalies.push({
      code: "idle_park_hardcoded_fuse",
      severity: "info",
      flags: ["HIVRA_IDLE_PARK_ENABLED"],
      detail: "HIVRA_IDLE_PARK_ENABLED is set, but IDLE_PARK_PROVIDER_MUTATION_ENABLED is hardcoded false in park-idle-agents.ts (legacy no-op).",
    });
  }

  const retiredEnvVarsPresent = RETIRED_ENV_VARS.filter((name) => {
    const val = env[name];
    return typeof val === "string" && val.trim().length > 0;
  });

  if (retiredEnvVarsPresent.length > 0) {
    anomalies.push({
      code: "dead_env_vars_present",
      severity: "info",
      flags: [...retiredEnvVarsPresent],
      detail: `${retiredEnvVarsPresent.length} retired env var(s) are still set in this deployment with zero code references.`,
    });
  }

  return {
    environment,
    groups: {
      densityAndCapacity,
      sleepAndWake,
      billingAndVenice,
      catalogAndFeatures,
    },
    anomalies,
    retiredEnvVarsPresent: [...retiredEnvVarsPresent],
  };
}
