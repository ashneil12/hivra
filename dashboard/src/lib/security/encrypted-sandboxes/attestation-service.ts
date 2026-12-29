import {
  verifyLockdownReceipt,
  type SignedLockdownReceipt,
} from "./audit-chain";
import {
  getEncryptedAccessDb,
  loadInstanceEncryptionKey,
  loadOwnedInstance,
  resolveInstanceTargetType,
  type EncryptedAccessDbClient,
} from "./access-grants-helpers";
import { extractGuestPublicKeyPemFromReceipt } from "./access-log-service";
import type {
  ConfidentialHardwareType,
  EncryptionTierPosture,
  KekProvider,
  StorageMode,
} from "./types";

export interface Tier2AttestationQuoteSummary {
  hardware: ConfidentialHardwareType;
  verifiedAt: string | null;
  measurementDigest: string;
  tcbVersion: string | null;
  debugDisabled: boolean;
  rawQuoteBase64: string;
  certChainPem: string | null;
  referenceManifestUrl: string | null;
}

export type InstanceAttestationResponse =
  | {
      instanceId: string;
      targetType: "computer" | "sandbox";
      encryptionTier: "legacy-unencrypted";
      encryptedAtRest: false;
      zeroStandingAccess: false;
      hardwareMemoryEncryption: false;
      lockdownVerified: false;
      strictOwnerKeyMode: false;
      activeBreakGlassGrants: number;
      upgradePath: string;
      postureSummary: string;
    }
  | {
      instanceId: string;
      targetType: "computer" | "sandbox";
      encryptionTier: EncryptionTierPosture;
      storageMode: StorageMode;
      kekProvider: KekProvider;
      luksUuid: string | null;
      encryptedAtRest: true;
      zeroStandingAccess: boolean;
      hardwareMemoryEncryption: boolean;
      strictOwnerKeyMode: boolean;
      guestPubkeySha256: string;
      guestPublicKeyPem: string | null;
      lockdownVerified: boolean;
      lockdownVerifiedAt: string | null;
      lockdownVerificationReason: string | null;
      lockdownReceipt: SignedLockdownReceipt | null;
      attestation: Tier2AttestationQuoteSummary | null;
      attestationVerified: boolean | null;
      attestationVerificationReason: string | null;
      shreddedAt: string | null;
      activeBreakGlassGrants: number;
      postureSummary: string;
    };

export interface AttestationServiceDeps {
  db?: EncryptedAccessDbClient;
  guestPublicKeyPem?: string | null;
  now?: () => Date;
}

function extractSignedLockdownReceipt(
  raw: Record<string, unknown> | null | undefined,
): SignedLockdownReceipt | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate =
    raw.receipt && typeof raw.receipt === "object"
      ? (raw.receipt as Record<string, unknown>)
      : raw;
  if (
    candidate.payload &&
    typeof candidate.payload === "object" &&
    typeof candidate.guestSig === "string"
  ) {
    return candidate as unknown as SignedLockdownReceipt;
  }
  return null;
}

function parseTier2AttestationQuote(
  raw: Record<string, unknown> | null | undefined,
  expectedTier: "confidential-sev-snp" | "confidential-tdx",
): {
  quote: Tier2AttestationQuoteSummary | null;
  verified: boolean;
  reason: string | null;
} {
  if (!raw || typeof raw !== "object") {
    return {
      quote: null,
      verified: false,
      reason: "Missing hardware attestation quote for confidential compute instance.",
    };
  }
  const expectedHardware: ConfidentialHardwareType =
    expectedTier === "confidential-tdx" ? "intel-tdx" : "amd-sev-snp";
  const hardware = raw.hardware;
  const measurementDigest = typeof raw.measurementDigest === "string" ? raw.measurementDigest.trim() : "";
  const rawQuoteBase64 = typeof raw.rawQuoteBase64 === "string" ? raw.rawQuoteBase64.trim() : "";
  const debugDisabled = raw.debugDisabled === true;
  const verifiedAt = typeof raw.verifiedAt === "string" ? raw.verifiedAt : null;
  const tcbVersion = typeof raw.tcbVersion === "string" ? raw.tcbVersion : null;
  const certChainPem = typeof raw.certChainPem === "string" ? raw.certChainPem : null;
  const referenceManifestUrl =
    typeof raw.referenceManifestUrl === "string" ? raw.referenceManifestUrl : null;

  if (hardware !== "amd-sev-snp" && hardware !== "intel-tdx") {
    return {
      quote: null,
      verified: false,
      reason: "Unrecognized hardware attestation platform.",
    };
  }

  const quote: Tier2AttestationQuoteSummary = {
    hardware,
    verifiedAt,
    measurementDigest,
    tcbVersion,
    debugDisabled,
    rawQuoteBase64,
    certChainPem,
    referenceManifestUrl,
  };

  if (raw.verified !== true) {
    return {
      quote,
      verified: false,
      reason: "Hardware attestation quote has not been cryptographically verified.",
    };
  }
  if (!verifiedAt || !Number.isFinite(Date.parse(verifiedAt))) {
    return {
      quote,
      verified: false,
      reason: "Missing or invalid hardware attestation verification timestamp.",
    };
  }
  if (hardware !== expectedHardware) {
    return {
      quote,
      verified: false,
      reason: `Attestation hardware (${hardware}) does not match expected ${expectedHardware}.`,
    };
  }
  if (!debugDisabled) {
    return {
      quote,
      verified: false,
      reason: "Confidential compute debug policy bit is enabled.",
    };
  }
  if (!/^[0-9a-f]{64,128}$/i.test(measurementDigest)) {
    return {
      quote,
      verified: false,
      reason: "Missing or malformed hardware measurement digest.",
    };
  }
  if (rawQuoteBase64.length < 32) {
    return {
      quote,
      verified: false,
      reason: "Missing raw hardware attestation quote bytes.",
    };
  }

  return { quote, verified: true, reason: null };
}

export async function readInstanceAttestationForOwner(
  input: {
    userId: string;
    instanceId: string;
    expectedTargetType?: "computer" | "sandbox";
  },
  deps: AttestationServiceDeps = {},
): Promise<InstanceAttestationResponse> {
  const db = getEncryptedAccessDb(deps);

  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();
  const instance = await loadOwnedInstance(db, input.userId, input.instanceId, input.expectedTargetType);
  const targetType = resolveInstanceTargetType(instance);
  const encryption = await loadInstanceEncryptionKey(db, input.userId, instance.id);

  const { data: activeGrantRows } = await db
    .from("hivra_break_glass_grants")
    .select("id")
    .eq("instance_id", instance.id)
    .eq("user_id", input.userId)
    .eq("status", "active")
    .gt("expires_at", nowIso);
  const activeBreakGlassGrants = Array.isArray(activeGrantRows) ? activeGrantRows.length : 0;

  if (!encryption) {
    return {
      instanceId: instance.id,
      targetType,
      encryptionTier: "legacy-unencrypted",
      encryptedAtRest: false,
      zeroStandingAccess: false,
      hardwareMemoryEncryption: false,
      lockdownVerified: false,
      strictOwnerKeyMode: false,
      activeBreakGlassGrants,
      upgradePath: `/dashboard/agent/${instance.id}?tab=security&upgrade=encrypted`,
      postureSummary: "Standard storage (Legacy). Upgrade to encrypted storage to enable zero standing access.",
    };
  }

  const guestPublicKeyPem =
    deps.guestPublicKeyPem ??
    extractGuestPublicKeyPemFromReceipt(encryption.lockdown_receipt_json);
  const signedReceipt = extractSignedLockdownReceipt(encryption.lockdown_receipt_json);

  let lockdownVerified = false;
  let lockdownVerificationReason: string | null = null;
  if (!encryption.lockdown_verified_at) {
    lockdownVerificationReason = "Post-bootstrap lockdown receipt has not been verified yet.";
  } else if (!signedReceipt || !guestPublicKeyPem) {
    lockdownVerificationReason =
      "Missing signed lockdown receipt or guest Ed25519 public key.";
  } else {
    const check = verifyLockdownReceipt(signedReceipt, guestPublicKeyPem, {
      instanceId: instance.id,
      guestPubkeySha256: encryption.guest_pubkey_sha256,
    });
    lockdownVerified = check.valid;
    lockdownVerificationReason = check.reason;
  }

  const isConfidential = encryption.encryption_tier !== "standard-encrypted";
  const tier2 = isConfidential
    ? parseTier2AttestationQuote(
        encryption.attestation_quote_json,
        encryption.encryption_tier as "confidential-sev-snp" | "confidential-tdx",
      )
    : null;

  const postureSummary = isConfidential
    ? tier2?.verified
      ? "Hardware-attested Confidential Compute with remote cryptographic attestation. Host root cannot inspect live memory or unseal disk."
      : "Confidential Compute attestation could not be verified."
    : lockdownVerified
      ? "Encrypted at rest by default with per-customer keys and zero standing operator access. Live bare-metal RAM inspection is not hardware-attested on Tier 1."
      : "Encrypted storage provisioned. Post-bootstrap lockdown verification is pending.";

  return {
    instanceId: instance.id,
    targetType,
    encryptionTier: encryption.encryption_tier,
    storageMode: encryption.storage_mode,
    kekProvider: encryption.kek_provider,
    luksUuid: encryption.luks_uuid ?? null,
    encryptedAtRest: true,
    zeroStandingAccess: lockdownVerified,
    hardwareMemoryEncryption: isConfidential && Boolean(tier2?.verified),
    strictOwnerKeyMode: Boolean(encryption.owner_auth_pubkey) || isConfidential,
    guestPubkeySha256: encryption.guest_pubkey_sha256,
    guestPublicKeyPem: guestPublicKeyPem ?? null,
    lockdownVerified,
    lockdownVerifiedAt: encryption.lockdown_verified_at ?? null,
    lockdownVerificationReason,
    lockdownReceipt: signedReceipt,
    attestation: tier2?.quote ?? null,
    attestationVerified: tier2 ? tier2.verified : null,
    attestationVerificationReason: tier2 ? tier2.reason : null,
    shreddedAt: encryption.shredded_at ?? null,
    activeBreakGlassGrants,
    postureSummary,
  };
}
