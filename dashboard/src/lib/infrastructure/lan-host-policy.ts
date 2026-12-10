import { z } from "zod";

const RFC1918_SUBNET_24_REGEX = /^(?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[0-1])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))\.0\/24$/;

const LanHostSettingsFields = {
  lidClosedAwake: z.boolean(),
  allowRemoteCommands: z.boolean(),
  allowScreenStream: z.boolean(),
  allowAgents: z.boolean(),
  lanDiscoverable: z.boolean(),
  agentIsolationMode: z.enum(["host", "docker-subnet"]),
  agentSubnetCidr: z.string().regex(RFC1918_SUBNET_24_REGEX, "Use an RFC1918 /24 subnet CIDR like 10.240.42.0/24."),
  agentEgressPolicy: z.enum(["internet-no-lan", "offline", "lan-allowed"]),
  workspaceRoot: z.string().max(512).refine((v) => !v.includes("\0"), "Workspace path cannot contain NUL."),
  maxAgentCpu: z.number().min(0.5).max(64),
  maxAgentMemoryGb: z.number().min(0.5).max(256),
  machineRole: z.enum(["general", "main-hub", "cloud-overflow", "sync-peer", "jump-point", "nas-storage"]),
  roleTags: z.array(z.string().trim().min(1).max(32)).max(12),
  nasMountPoint: z.string().max(512).refine((v) => !v.includes("\0"), "NAS mount path cannot contain NUL."),
};

export const LanHostSettingsSchema = z.object({
  lidClosedAwake: LanHostSettingsFields.lidClosedAwake.default(true),
  allowRemoteCommands: LanHostSettingsFields.allowRemoteCommands.default(true),
  allowScreenStream: LanHostSettingsFields.allowScreenStream.default(true),
  allowAgents: LanHostSettingsFields.allowAgents.default(true),
  lanDiscoverable: LanHostSettingsFields.lanDiscoverable.default(true),
  agentIsolationMode: LanHostSettingsFields.agentIsolationMode.default("host"),
  agentSubnetCidr: LanHostSettingsFields.agentSubnetCidr.default("10.240.42.0/24"),
  agentEgressPolicy: LanHostSettingsFields.agentEgressPolicy.default("internet-no-lan"),
  workspaceRoot: LanHostSettingsFields.workspaceRoot.default(""),
  maxAgentCpu: LanHostSettingsFields.maxAgentCpu.default(2),
  maxAgentMemoryGb: LanHostSettingsFields.maxAgentMemoryGb.default(4),
  machineRole: LanHostSettingsFields.machineRole.default("general"),
  roleTags: LanHostSettingsFields.roleTags.default([]),
  nasMountPoint: LanHostSettingsFields.nasMountPoint.default(""),
});

export const LanHostSettingsPatchSchema = z.object(LanHostSettingsFields).partial();

export type LanHostSettings = z.infer<typeof LanHostSettingsSchema>;

export const DEFAULT_LAN_HOST_SETTINGS: LanHostSettings = {
  lidClosedAwake: true,
  allowRemoteCommands: true,
  allowScreenStream: true,
  allowAgents: true,
  lanDiscoverable: true,
  agentIsolationMode: "host",
  agentSubnetCidr: "10.240.42.0/24",
  agentEgressPolicy: "internet-no-lan",
  workspaceRoot: "",
  maxAgentCpu: 2,
  maxAgentMemoryGb: 4,
  machineRole: "general",
  roleTags: [],
  nasMountPoint: "",
};

export const FAIL_CLOSED_LAN_HOST_SETTINGS: LanHostSettings = {
  lidClosedAwake: false,
  allowRemoteCommands: false,
  allowScreenStream: false,
  allowAgents: false,
  lanDiscoverable: false,
  agentIsolationMode: "docker-subnet",
  agentSubnetCidr: "10.240.42.0/24",
  agentEgressPolicy: "offline",
  workspaceRoot: "",
  maxAgentCpu: 2,
  maxAgentMemoryGb: 4,
  machineRole: "general",
  roleTags: [],
  nasMountPoint: "",
};

export function parseStoredLanHostSettings(raw: unknown): LanHostSettings {
  if (raw === null || raw === undefined) {
    return { ...DEFAULT_LAN_HOST_SETTINGS };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ...FAIL_CLOSED_LAN_HOST_SETTINGS };
  }
  const direct = LanHostSettingsSchema.safeParse(raw);
  if (direct.success) {
    return direct.data;
  }
  const record = raw as Record<string, unknown>;
  const salvaged: Record<string, unknown> = { ...FAIL_CLOSED_LAN_HOST_SETTINGS };
  for (const [key, schema] of Object.entries(LanHostSettingsFields)) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const fieldResult = schema.safeParse(record[key]);
      if (fieldResult.success) {
        salvaged[key] = fieldResult.data;
      }
    }
  }
  return salvaged as LanHostSettings;
}

export class LanHostPolicyViolationError extends Error {
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = "LanHostPolicyViolationError";
  }
}

export class LanHostConcurrencyError extends Error {
  readonly statusCode = 409;
  constructor(message = "Host settings were modified concurrently; retry the update.") {
    super(message);
    this.name = "LanHostConcurrencyError";
  }
}

const SAFE_AGENT_WORKSPACE_JAIL_RE =
  /^(?:~|\/root|\/Users\/[^/\0]+|\/home\/[^/\0]+|[A-Za-z]:[\\/]Users[\\/][^\\/\0:*?"<>|]+)[\\/]\.hivra[\\/]workspaces(?:[\\/][A-Za-z0-9._-]+)?$/;

export function isSafeAgentWorkspaceJail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes("\0")) return false;
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) return false;
  return SAFE_AGENT_WORKSPACE_JAIL_RE.test(trimmed);
}

function normalizeJailPath(raw: string): string {
  let out = raw.trim().replaceAll("\\", "/");
  while (out.endsWith("/")) out = out.slice(0, -1);
  if (/^[A-Za-z]:\//.test(out)) {
    out = out[0].toLowerCase() + out.slice(1);
  }
  return out;
}

function extractHivraWorkspacesTail(normalizedPath: string): string | null {
  const marker = "/.hivra/workspaces";
  const idx = normalizedPath.indexOf(marker);
  if (idx === -1) return null;
  return normalizedPath.slice(idx);
}

export function isNestedJailPath(parentRaw: string, childRaw: string): boolean {
  const parent = normalizeJailPath(parentRaw);
  const child = normalizeJailPath(childRaw);
  if (!parent || !child) return false;
  if (child === parent || child.startsWith(`${parent}/`)) return true;
  if (parent.startsWith("~/.hivra/workspaces")) {
    const parentTail = extractHivraWorkspacesTail(parent);
    const childTail = extractHivraWorkspacesTail(child);
    if (parentTail && childTail) {
      return childTail === parentTail || childTail.startsWith(`${parentTail}/`);
    }
  }
  return false;
}

export function assertCliTokenMonotonicHardening(
  currentSettings: LanHostSettings,
  patch: Partial<LanHostSettings>,
): void {
  if (
    patch.allowAgents === true ||
    patch.allowRemoteCommands === true ||
    patch.allowScreenStream === true ||
    patch.lanDiscoverable === true ||
    patch.nasMountPoint !== undefined
  ) {
    throw new LanHostPolicyViolationError(
      "CLI tokens cannot re-enable paused capabilities or modify NAS mounts.",
    );
  }
  if (patch.agentIsolationMode === "host") {
    throw new LanHostPolicyViolationError(
      "CLI tokens cannot disable docker-subnet isolation.",
    );
  }
  if (patch.agentEgressPolicy === "lan-allowed") {
    throw new LanHostPolicyViolationError(
      "CLI tokens cannot enable lan-allowed container egress.",
    );
  }
  if (
    currentSettings.agentEgressPolicy === "offline" &&
    patch.agentEgressPolicy !== undefined &&
    patch.agentEgressPolicy !== "offline"
  ) {
    throw new LanHostPolicyViolationError(
      "CLI tokens cannot relax an offline air-gapped host egress policy.",
    );
  }
  if (
    patch.agentSubnetCidr !== undefined &&
    currentSettings.agentIsolationMode === "docker-subnet" &&
    patch.agentSubnetCidr !== currentSettings.agentSubnetCidr
  ) {
    throw new LanHostPolicyViolationError(
      "CLI tokens cannot reassign an active docker-subnet CIDR.",
    );
  }
  if (patch.maxAgentCpu !== undefined && patch.maxAgentCpu > currentSettings.maxAgentCpu) {
    throw new LanHostPolicyViolationError(
      "CLI tokens cannot raise maxAgentCpu above the host's current limit.",
    );
  }
  if (
    patch.maxAgentMemoryGb !== undefined &&
    patch.maxAgentMemoryGb > currentSettings.maxAgentMemoryGb
  ) {
    throw new LanHostPolicyViolationError(
      "CLI tokens cannot raise maxAgentMemoryGb above the host's current limit.",
    );
  }
  if (patch.workspaceRoot !== undefined) {
    if (!isSafeAgentWorkspaceJail(patch.workspaceRoot)) {
      throw new LanHostPolicyViolationError(
        "CLI tokens can only configure an isolated .hivra/workspaces jail path.",
      );
    }
    if (
      currentSettings.workspaceRoot &&
      !isNestedJailPath(currentSettings.workspaceRoot, patch.workspaceRoot)
    ) {
      throw new LanHostPolicyViolationError(
        "CLI tokens cannot broaden or replace an existing workspaceRoot jail.",
      );
    }
  }
}
