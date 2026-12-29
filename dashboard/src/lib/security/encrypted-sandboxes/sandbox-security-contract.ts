import { createHash, createPublicKey } from "node:crypto";
import { z } from "zod";
import { EncryptedAccessError } from "./errors";
import {
  CONFIDENTIAL_HARDWARE_TYPES,
  ENCRYPTION_TIER_INPUTS,
  STORAGE_MODES,
  resolveEncryptionTierPosture,
  type ConfidentialHardwareType,
  type EncryptionTierInput,
  type EncryptionTierPosture,
  type KekProvider,
  type StorageMode,
} from "./types";

export const SUPPORTED_CONFIDENTIAL_PROVIDERS = [
  { provider: "aws", confidentialHardware: ["amd-sev-snp"] },
  { provider: "gcp", confidentialHardware: ["amd-sev-snp", "intel-tdx"] },
  { provider: "baremetal", confidentialHardware: ["amd-sev-snp", "intel-tdx"] },
] as const;

const CI_STORAGE_TAGS = new Set([
  "ci",
  "ephemeral-ci",
  "ci-ephemeral",
  "ci-run",
  "github-actions",
  "gitlab-ci",
]);

export const SandboxSecurityRequestSchema = z
  .object({
    encryptionTier: z.enum(ENCRYPTION_TIER_INPUTS).optional(),
    confidentialHardware: z.enum(CONFIDENTIAL_HARDWARE_TYPES).optional(),
    storageMode: z.enum(STORAGE_MODES).optional(),
    ownerAuthPubkey: z.string().trim().min(32).max(1024).optional(),
  })
  .strict();

export type SandboxSecurityRequest = z.infer<typeof SandboxSecurityRequestSchema>;

export interface ResolvedSandboxSecurityContract {
  readonly requestedTier: EncryptionTierInput;
  readonly encryptionTier: EncryptionTierPosture;
  readonly confidentialHardware: ConfidentialHardwareType | null;
  readonly storageMode: StorageMode;
  readonly kekProvider: KekProvider;
  readonly gvisorEncryptionMode: "luks2-loopback" | "ephemeral-shred";
  readonly ownerAuthPubkey: string | null;
  readonly ownerAuthPubkeySha256: string | null;
  readonly strictOwnerKeyMode: boolean;
}

export interface ResolveSandboxSecurityOptions {
  readonly isCiTagged?: boolean;
  readonly tags?: readonly string[];
  readonly supportedConfidentialHardware?: readonly ConfidentialHardwareType[];
  readonly providerLabel?: string;
}

function validateOwnerEd25519Pubkey(pem: string): { canonicalPem: string; sha256: string } {
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "security.ownerAuthPubkey must be a valid Ed25519 SPKI PEM public key.",
    });
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "security.ownerAuthPubkey must use the Ed25519 algorithm.",
    });
  }
  const der = key.export({ type: "spki", format: "der" }) as Buffer;
  const canonicalPem = key.export({ type: "spki", format: "pem" }).toString().trim();
  const sha256 = createHash("sha256").update(der).digest("hex");
  return { canonicalPem, sha256 };
}

function hasCiTag(options: ResolveSandboxSecurityOptions): boolean {
  if (options.isCiTagged) return true;
  if (!options.tags || options.tags.length === 0) return false;
  return options.tags.some((tag) => CI_STORAGE_TAGS.has(String(tag).trim().toLowerCase()));
}

/**
 * Parses and validates the optional `security` block on `POST /api/v1/sandboxes`
 * (and CLI/MCP sandbox creation flows).
 *
 * - Defaults to Tier 1 `standard-encrypted` (`encryptionTier: "standard"`).
 * - Defaults CI-tagged sandboxes to `ephemeral-shred` (RAM-only LUKS2 DEK, never stored in KMS).
 * - Fails closed with `422 capability_unsupported` when `confidential` hardware is requested
 *   on a host/provider that does not advertise that confidential compute capability.
 */
export function resolveSandboxSecurityContract(
  rawInput: unknown,
  options: ResolveSandboxSecurityOptions = {},
): ResolvedSandboxSecurityContract {
  let parsed: SandboxSecurityRequest = {};
  if (rawInput !== undefined && rawInput !== null) {
    const check = SandboxSecurityRequestSchema.safeParse(rawInput);
    if (!check.success) {
      throw new EncryptedAccessError({
        status: 400,
        code: "validation_error",
        message: check.error.issues[0]?.message || "Invalid security configuration.",
      });
    }
    parsed = check.data;
  }

  const requestedTier: EncryptionTierInput = parsed.encryptionTier ?? "standard";
  if (requestedTier === "standard" && parsed.confidentialHardware !== undefined) {
    throw new EncryptedAccessError({
      status: 400,
      code: "validation_error",
      message: "security.confidentialHardware can only be set when security.encryptionTier is confidential.",
    });
  }

  let confidentialHardware: ConfidentialHardwareType | null = null;
  if (requestedTier === "confidential") {
    const requestedHardware: ConfidentialHardwareType = parsed.confidentialHardware ?? "amd-sev-snp";
    const supported = options.supportedConfidentialHardware ?? [];
    if (!supported.includes(requestedHardware)) {
      throw new EncryptedAccessError({
        status: 422,
        code: "capability_unsupported",
        message: `Confidential compute (${requestedHardware}) is not supported on ${options.providerLabel || "this target"}. Use AWS (amd-sev-snp), GCP (amd-sev-snp, intel-tdx), or a SEV-SNP/TDX bare-metal host.`,
        details: {
          requestedHardware,
          supportedHardwareOnTarget: [...supported],
          supportedProviders: SUPPORTED_CONFIDENTIAL_PROVIDERS,
        },
      });
    }
    confidentialHardware = requestedHardware;
  }

  const storageMode: StorageMode =
    parsed.storageMode ?? (hasCiTag(options) ? "ephemeral-shred" : "persistent");

  const ownerKey = parsed.ownerAuthPubkey ? validateOwnerEd25519Pubkey(parsed.ownerAuthPubkey) : null;
  const encryptionTier = resolveEncryptionTierPosture(
    requestedTier,
    confidentialHardware ?? undefined,
  );

  return {
    requestedTier,
    encryptionTier,
    confidentialHardware,
    storageMode,
    kekProvider: storageMode === "ephemeral-shred" ? "ephemeral-none" : "hivra-openbao",
    gvisorEncryptionMode: storageMode === "ephemeral-shred" ? "ephemeral-shred" : "luks2-loopback",
    ownerAuthPubkey: ownerKey?.canonicalPem ?? null,
    ownerAuthPubkeySha256: ownerKey?.sha256 ?? null,
    strictOwnerKeyMode: Boolean(ownerKey) || requestedTier === "confidential",
  };
}
