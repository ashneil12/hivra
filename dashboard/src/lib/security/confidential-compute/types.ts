import type { EncryptionTierPosture } from "../encrypted-sandboxes/types";
import type { SealedDekEnvelope } from "../encrypted-sandboxes/envelope";

export type ConfidentialHardware = "amd-sev-snp" | "intel-tdx";

export type ConfidentialEncryptionTier = "confidential-sev-snp" | "confidential-tdx";

export const CONFIDENTIAL_HARDWARE_VALUES: readonly ConfidentialHardware[] = [
  "amd-sev-snp",
  "intel-tdx",
];

export const CONFIDENTIAL_REPORT_DATA_DOMAIN = "hivra-confidential-attest-v1";
export const REFERENCE_MEASUREMENTS_DOMAIN = "hivra-confidential-measurements-v1\0";
/** Intel TDX Quoting Enclave (QE3) ISV Product ID per Intel DCAP specification. */
export const INTEL_TDX_QE3_ISV_PROD_ID = 2 as const;

export function isConfidentialHardware(value: unknown): value is ConfidentialHardware {
  return value === "amd-sev-snp" || value === "intel-tdx";
}

export interface SevSnpTcbVersion {
  bootLoader: number;
  tee: number;
  snp: number;
  microcode: number;
}

export interface SevSnpReferenceMeasurement {
  /** 48-byte SHA-384 launch digest as 96 lowercase hex chars. */
  launchDigest: string;
  /** Minimum accepted SEV-SNP TCB tuple (checked against current, reported, and launch TCB). */
  minTcb: SevSnpTcbVersion;
  /** Optional 16-byte family ID (32 lowercase hex chars). */
  familyId?: string | null;
  /** Optional 16-byte image ID (32 lowercase hex chars). */
  imageId?: string | null;
}

export interface TdxReferenceMeasurement {
  /** 48-byte SHA-384 MRTD as 96 lowercase hex chars (initial TDVF/OVMF firmware). */
  mrtd: string;
  /** Optional 48-byte SHA-384 MRSEAM as 96 lowercase hex chars. */
  mrseam?: string | null;
  /** Optional RTMR0 (virtual hardware / TDVF config) as 96 lowercase hex chars. */
  rtmr0?: string | null;
  /** Mandatory RTMR1 (Linux kernel & boot loader measurement) as 96 lowercase hex chars. */
  rtmr1: string;
  /** Mandatory RTMR2 (initrd & kernel cmdline including dm-verity root hash) as 96 lowercase hex chars. */
  rtmr2: string;
  /** Optional RTMR3 (runtime measurement) as 96 lowercase hex chars. */
  rtmr3?: string | null;
  /** Minimum 16-byte TEE TCB SVN (32 lowercase hex chars, byte-wise >= check). */
  minTeeTcbSvnHex: string;
  /** Mandatory expected 32-byte Intel TDX QE3 MRSIGNER (64 lowercase hex chars). */
  expectedQeMrSignerHex: string;
  /** Mandatory expected Intel TDX QE3 ISV Product ID (must be 2). */
  expectedQeIsvProdId: number;
  /** Mandatory minimum Intel TDX QE3 ISVSVN (uint16 >= 1). */
  minQeIsvSvn: number;
}

export interface ReferenceMeasurementsManifest {
  schemaVersion: 1;
  releaseId: string;
  publishedAt: string;
  expiresAt: string;
  kernelVersion: string;
  ovmfSha256: string;
  kernelSha256: string;
  initrdSha256: string;
  dmVerityRootHash: string;
  accessdSha256: string;
  sshAuthorizedKeysAbsent: true;
  qgaExecAbsent: true;
  sevSnp: readonly SevSnpReferenceMeasurement[];
  tdx: readonly TdxReferenceMeasurement[];
}

export interface SignedReferenceMeasurementsManifest {
  manifest: ReferenceMeasurementsManifest;
  /** Base64url Ed25519 signature over REFERENCE_MEASUREMENTS_DOMAIN || canonicalJson(manifest). */
  releaseSig: string;
  /** SHA-256 hex fingerprint of the Ed25519 SPKI DER public key that signed this manifest. */
  signerKeySha256: string;
}

export interface SevSnpReportParsed {
  hardware: "amd-sev-snp";
  version: number;
  guestSvn: number;
  policyRaw: bigint;
  policyReservedBit17Set: boolean;
  debugEnabled: boolean;
  smtAllowed: boolean;
  migrationAllowed: boolean;
  vmpl: number;
  signatureAlgo: number;
  signingKeyKind: number;
  currentTcb: SevSnpTcbVersion;
  reportedTcb: SevSnpTcbVersion;
  launchTcb: SevSnpTcbVersion;
  reportDataHex: string;
  measurementHex: string;
  familyIdHex: string;
  imageIdHex: string;
  hostDataHex: string;
  chipIdHex: string;
}

export interface TdxQuoteParsed {
  hardware: "intel-tdx";
  version: number;
  attKeyType: number;
  teeType: number;
  teeTcbSvnHex: string;
  mrseamHex: string;
  tdAttributesRaw: bigint;
  debugEnabled: boolean;
  migratable: boolean;
  perfmonEnabled: boolean;
  mrtdHex: string;
  rtmr0Hex: string;
  rtmr1Hex: string;
  rtmr2Hex: string;
  rtmr3Hex: string;
  reportDataHex: string;
  qeMrSignerHex: string;
  qeDebugEnabled: boolean;
  qeIsvProdId: number;
  qeIsvSvn: number;
}

export type ParsedConfidentialQuote = SevSnpReportParsed | TdxQuoteParsed;

export type AttestationFailureCode =
  | "invalid_quote_format"
  | "unsupported_hardware"
  | "unsupported_version"
  | "unsupported_signature_algo"
  | "debug_enabled"
  | "policy_violation"
  | "invalid_vmpl"
  | "cert_chain_invalid"
  | "quote_signature_invalid"
  | "manifest_signature_invalid"
  | "manifest_expired"
  | "measurement_mismatch"
  | "tcb_below_minimum"
  | "report_data_mismatch"
  | "nonce_replayed_or_expired"
  | "instance_mismatch"
  | "owner_binding_mismatch"
  | "receipt_timestamp_invalid"
  | "dek_unwrap_failed";

export interface AttestationVerificationResult {
  valid: boolean;
  hardware: ConfidentialHardware | null;
  reason: AttestationFailureCode | null;
  detail: string | null;
  debugDisabled: boolean;
  measurementDigest: string | null;
  tcbVersion: string | null;
  releaseId: string | null;
  parsedQuote: ParsedConfidentialQuote | null;
}

export interface KbsChallenge {
  challengeId: string;
  instanceId: string;
  hardware: ConfidentialHardware;
  nonce: string;
  expectedOwnerAuthPubkeyHash: string | null;
  issuedAt: string;
  expiresAt: string;
}

export interface KbsKeyReleaseRequest {
  challengeId: string;
  instanceId: string;
  hardware: ConfidentialHardware;
  rawQuoteBase64: string;
  /** PEM bundle: leaf signing cert first, then intermediates, optionally root. */
  certChainPem: string;
  teeEphemPubDerBase64: string;
}

export interface OfflineAttestationReceipt {
  receiptVersion: 1;
  instanceId: string;
  encryptionTier: ConfidentialEncryptionTier;
  hardware: ConfidentialHardware;
  verifiedAt: string;
  measurementDigest: string;
  tcbVersion: string;
  debugDisabled: true;
  nonce: string;
  teeEphemPubDerBase64: string;
  ownerAuthPubkeyHash: string | null;
  rawQuoteBase64: string;
  certChainPem: string;
  referenceManifest: SignedReferenceMeasurementsManifest;
}

export interface KbsKeyReleaseSuccess {
  ok: true;
  sealedDek: SealedDekEnvelope;
  receipt: OfflineAttestationReceipt;
}

export interface KbsKeyReleaseFailure {
  ok: false;
  code: AttestationFailureCode;
  detail: string;
}

export type KbsKeyReleaseDecision = KbsKeyReleaseSuccess | KbsKeyReleaseFailure;

export interface SecurityGuaranteeSummary {
  tier: EncryptionTierPosture | "legacy-unencrypted";
  label: string;
  diskEncryptedAtRest: boolean;
  zeroStandingOperatorAccess: boolean;
  hardwareMemoryEncryption: boolean;
  hardwareAttestationVerified: boolean;
  protectsAgainstHostRootRamInspection: boolean;
  summary: string;
}

/**
 * Honest Tier 1 vs Tier 2 security boundary summary.
 * Never overclaims host-root RAM immunity on Tier 1 standard-encrypted instances.
 */
export function describeEncryptionTierGuarantees(
  tier: EncryptionTierPosture | "legacy-unencrypted",
  opts?: { hardwareAttestationVerified?: boolean },
): SecurityGuaranteeSummary {
  if (tier === "legacy-unencrypted") {
    return {
      tier,
      label: "Standard storage (Legacy)",
      diskEncryptedAtRest: false,
      zeroStandingOperatorAccess: false,
      hardwareMemoryEncryption: false,
      hardwareAttestationVerified: false,
      protectsAgainstHostRootRamInspection: false,
      summary:
        "Legacy storage volume created before default encryption. Upgrade to encrypted storage to enable per-instance disk encryption and zero standing operator access.",
    };
  }
  if (tier === "standard-encrypted") {
    return {
      tier,
      label: "Encrypted · Zero Standing Access",
      diskEncryptedAtRest: true,
      zeroStandingOperatorAccess: true,
      hardwareMemoryEncryption: false,
      hardwareAttestationVerified: false,
      protectsAgainstHostRootRamInspection: false,
      summary:
        "Per-instance LUKS2 disk encryption with zero standing operator SSH or guest-exec access and signed in-guest audit logs. Does not provide hardware memory encryption against bare-metal host root RAM inspection.",
    };
  }
  if (tier !== "confidential-sev-snp" && tier !== "confidential-tdx") {
    throw new Error(`Unsupported encryption tier posture: ${String(tier)}`);
  }
  const attested = Boolean(opts?.hardwareAttestationVerified);
  const hwLabel = tier === "confidential-sev-snp" ? "SEV-SNP" : "TDX";
  return {
    tier,
    label: attested
      ? `Confidential Compute · Attested (${hwLabel})`
      : `Confidential Compute · Attestation Pending (${hwLabel})`,
    diskEncryptedAtRest: true,
    zeroStandingOperatorAccess: true,
    hardwareMemoryEncryption: attested,
    hardwareAttestationVerified: attested,
    protectsAgainstHostRootRamInspection: attested,
    summary: attested
      ? `Hardware-encrypted memory (${hwLabel}) with verified remote attestation, measured dm-verity guest image, and attested key release that protects guest RAM and unlocked disk keys against host-root inspection.`
      : `Configured for Confidential Compute (${hwLabel}), but hardware attestation has not yet been verified.`,
  };
}
