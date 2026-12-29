export const BREAK_GLASS_SCOPES = [
  "logs:read",
  "files:read",
  "exec:bounded",
  "shell:interactive",
  "network:diag",
] as const;

export type BreakGlassScope = (typeof BREAK_GLASS_SCOPES)[number];

export interface BreakGlassScopeMetadata {
  readonly scope: BreakGlassScope;
  readonly label: string;
  readonly description: string;
  readonly elevatedWarning: boolean;
}

export const BREAK_GLASS_SCOPE_META: Readonly<Record<BreakGlassScope, BreakGlassScopeMetadata>> = {
  "logs:read": {
    scope: "logs:read",
    label: "Read logs",
    description: "View redacted service and agent logs only. No shell or arbitrary file reads.",
    elevatedWarning: false,
  },
  "files:read": {
    scope: "files:read",
    label: "Read files",
    description: "Read-only inspection of workspace paths. Excludes .env, .ssh, and vault mounts.",
    elevatedWarning: false,
  },
  "exec:bounded": {
    scope: "exec:bounded",
    label: "Run commands",
    description: "Run non-interactive commands with every argument recorded in the signed audit log.",
    elevatedWarning: true,
  },
  "shell:interactive": {
    scope: "shell:interactive",
    label: "Interactive terminal",
    description: "Temporary interactive shell with session transcript hash recorded inside the guest.",
    elevatedWarning: true,
  },
  "network:diag": {
    scope: "network:diag",
    label: "Network check",
    description: "Read-only socket, route, and DNS connectivity checks.",
    elevatedWarning: false,
  },
};

export const ENCRYPTION_TIER_INPUTS = ["standard", "confidential"] as const;
export type EncryptionTierInput = (typeof ENCRYPTION_TIER_INPUTS)[number];

export const CONFIDENTIAL_HARDWARE_TYPES = ["amd-sev-snp", "intel-tdx"] as const;
export type ConfidentialHardwareType = (typeof CONFIDENTIAL_HARDWARE_TYPES)[number];

export const ENCRYPTION_TIER_POSTURES = [
  "standard-encrypted",
  "confidential-sev-snp",
  "confidential-tdx",
] as const;
export type EncryptionTierPosture = (typeof ENCRYPTION_TIER_POSTURES)[number];

export const STORAGE_MODES = ["persistent", "ephemeral-shred"] as const;
export type StorageMode = (typeof STORAGE_MODES)[number];

export const KEK_PROVIDERS = [
  "hivra-openbao",
  "aws-kms",
  "gcp-kms",
  "customer-vault",
  "ephemeral-none",
] as const;
export type KekProvider = (typeof KEK_PROVIDERS)[number];

export const BREAK_GLASS_GRANTEE_TYPES = [
  "hivra_support",
  "team_member",
  "external_auditor",
  "owner_debug",
] as const;
export type BreakGlassGranteeType = (typeof BREAK_GLASS_GRANTEE_TYPES)[number];

export const BREAK_GLASS_GRANT_STATUSES = [
  "pending_approval",
  "active",
  "revoked",
  "expired",
] as const;
export type BreakGlassGrantStatus = (typeof BREAK_GLASS_GRANT_STATUSES)[number];

export const BREAK_GLASS_AUTH_MODES = ["step_up", "owner_key", "local_reauth"] as const;
export type BreakGlassAuthMode = (typeof BREAK_GLASS_AUTH_MODES)[number];

export const BREAK_GLASS_SIGNER_MODES = ["cp_signed", "owner_key_and_cp"] as const;
export type BreakGlassSignerMode = (typeof BREAK_GLASS_SIGNER_MODES)[number];

export const AUDIT_ACTOR_CLASSES = [
  "owner",
  "break_glass",
  "system",
  "denied",
  "host_audit",
] as const;
export type AuditActorClass = (typeof AUDIT_ACTOR_CLASSES)[number];

export const ENCRYPTED_SANDBOX_ERROR_CODES = [
  "step_up_required",
  "capability_unsupported",
  "legacy_instance_unencrypted",
  "invalid_ttl",
  "invalid_scope",
  "grant_revoked",
  "grant_expired",
  "lockdown_unverified",
  "audit_chain_invalid",
] as const;
export type EncryptedSandboxErrorCode = (typeof ENCRYPTED_SANDBOX_ERROR_CODES)[number];

export const STEP_UP_PURPOSE_BREAK_GLASS_GRANT = "break_glass_grant" as const;
export const STEP_UP_GRANT_TTL_SECONDS = 300;
export const PENDING_APPROVAL_TTL_SECONDS = 900;
export const BREAK_GLASS_MIN_TTL_SECONDS = 300;
export const BREAK_GLASS_DEFAULT_TTL_SECONDS = 1_800;
export const BREAK_GLASS_MAX_TTL_SECONDS = 14_400;
export const BREAK_GLASS_KEEPALIVE_TIMEOUT_SECONDS = 30;
export const OWNER_WORKLOAD_TOKEN_MAX_TTL_SECONDS = 300;

export function isBreakGlassScope(value: unknown): value is BreakGlassScope {
  return typeof value === "string" && (BREAK_GLASS_SCOPES as readonly string[]).includes(value);
}

export function resolveEncryptionTierPosture(
  input: EncryptionTierInput,
  hardware?: ConfidentialHardwareType,
): EncryptionTierPosture {
  if (input === "standard") {
    return "standard-encrypted";
  }
  return hardware === "intel-tdx" ? "confidential-tdx" : "confidential-sev-snp";
}
