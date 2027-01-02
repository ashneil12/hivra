import crypto from "node:crypto";

export const PROVISION_STAGES = [
  "vm_creating",
  "vm_cloning",
  "vm_booting",
  "guest_ssh_wait",
  "bundle_handoff",
  "installing_base",
  "installing_app",
  "starting_tunnel",
  "ready",
  "failed",
] as const;

export type ProvisionStage = (typeof PROVISION_STAGES)[number];

const PROVISION_STAGE_SET = new Set<string>(PROVISION_STAGES);

const PROVISION_STAGE_LABELS: Record<ProvisionStage, string> = {
  vm_creating: "Creating your computer",
  vm_cloning: "Cloning base disk",
  vm_booting: "Booting computer",
  guest_ssh_wait: "Connecting to computer",
  bundle_handoff: "Sending setup package",
  installing_base: "Installing core tools",
  installing_app: "Installing your app",
  starting_tunnel: "Opening secure web link",
  ready: "Ready",
  failed: "Setup failed",
};

const DEFAULT_CALLBACK_TOKEN_TTL_MS = 45 * 60 * 1000;

export function isProvisionStage(value: unknown): value is ProvisionStage {
  return typeof value === "string" && PROVISION_STAGE_SET.has(value);
}

export function formatProvisionStageLabel(stage: ProvisionStage): string {
  return PROVISION_STAGE_LABELS[stage];
}

const CONTAINER_READY_RAW_STAGES = new Set<string>([
  "cloud_init_ready",
  "guest_ssh_ready",
  "bundle_transferred",
  "guest_bundle_transferred",
  "bundle_handoff",
]);

/**
 * True only once guest cloud-init / OS provisioning has completed and the VM
 * is ready for Hivra app-layer installation (strictly post-cloud-init; excludes
 * pre-cloud-init `ssh_attested` and generic `guest_ssh_wait`).
 */
export function isContainerReadyRawStage(rawStage: string): boolean {
  return CONTAINER_READY_RAW_STAGES.has(rawStage.trim().toLowerCase());
}

export function mapHostLaunchStageToProvisionStage(rawStage: string): ProvisionStage | null {
  const normalized = rawStage.trim().toLowerCase();
  if (isProvisionStage(normalized)) return normalized;
  switch (normalized) {
    case "validation_start":
    case "image_verified":
    case "disk_import_start":
      return "vm_creating";
    case "disk_clone_start":
      return "vm_cloning";
    case "disk_imported":
    case "disk_cloned":
    case "vm_started":
      return "vm_booting";
    case "guest_ssh_ready":
    case "ssh_attested":
    case "standby_guest_attested":
    case "cloud_init_ready":
      return "guest_ssh_wait";
    case "bundle_transferred":
    case "guest_bundle_transferred":
      return "bundle_handoff";
    case "base_installed":
    case "encrypted_workspace_mounted":
      return "installing_base";
    case "app_installed":
    case "guest_runtime_installed":
      return "installing_app";
    case "tunnel_ready":
    case "public_tunnel_ready":
    case "lockdown_verified":
      return "starting_tunnel";
    default:
      return null;
  }
}

function callbackSigningSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env.HIVRA_PROVISION_CALLBACK_SECRET?.trim() || env.CRON_SECRET?.trim() || "";
  return secret.length >= 16 ? secret : null;
}

export function provisionCallbackOrigin(value = process.env.NEXT_PUBLIC_APP_URL): string | null {
  const raw = value?.trim() ?? "";
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.origin === raw && !parsed.username && !parsed.password
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

function signPayload(secret: string, agentId: string, operationId: string, expiresAtSec: number): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`v1:${agentId}:${operationId}:${expiresAtSec}`)
    .digest("hex");
}

export function issueProvisionCallbackToken(input: {
  agentId: string;
  operationId: string;
  expiresAtMs?: number;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const secret = callbackSigningSecret(input.env);
  if (!secret || !input.agentId.trim() || !input.operationId.trim()) return null;
  const expiresAtSec = Math.floor((input.expiresAtMs ?? Date.now() + DEFAULT_CALLBACK_TOKEN_TTL_MS) / 1000);
  const sig = signPayload(secret, input.agentId, input.operationId, expiresAtSec);
  return `v1.${expiresAtSec}.${sig}`;
}

export function verifyProvisionCallbackToken(input: {
  token: string;
  agentId: string;
  operationId: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const secret = callbackSigningSecret(input.env);
  if (!secret || !input.token || !input.agentId || !input.operationId) return false;
  const parts = input.token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expiresAtSec = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(expiresAtSec) || String(expiresAtSec) !== parts[1]) return false;
  const nowMs = input.nowMs ?? Date.now();
  if (expiresAtSec * 1000 < nowMs) return false;
  const providedHex = parts[2];
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;
  const expectedHex = signPayload(secret, input.agentId, input.operationId, expiresAtSec);
  const providedBuf = Buffer.from(providedHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export interface ProvisionCallbackConfig {
  agentId: string;
  url: string;
  token: string;
}

export function issueProvisionCallbackConfig(input: {
  agentId: string;
  operationId: string;
  env?: NodeJS.ProcessEnv;
}): ProvisionCallbackConfig | null {
  const env = input.env ?? process.env;
  const origin = provisionCallbackOrigin(env.NEXT_PUBLIC_APP_URL);
  if (!origin) return null;
  const token = issueProvisionCallbackToken({
    agentId: input.agentId,
    operationId: input.operationId,
    env,
  });
  if (!token) return null;
  return {
    agentId: input.agentId,
    url: `${origin}/api/hivra/internal/provision-callback`,
    token,
  };
}
