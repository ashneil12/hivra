import { randomBytes, randomUUID } from "node:crypto";
import { LUKS2_DEK_BYTES, sealDekForGuest, zeroizeBuffer } from "../encrypted-sandboxes/envelope";
import { verifyConfidentialAttestation } from "./quote-verifier";
import {
  isConfidentialHardware,
  type AttestationVerificationResult,
  type ConfidentialEncryptionTier,
  type ConfidentialHardware,
  type KbsChallenge,
  type KbsKeyReleaseDecision,
  type KbsKeyReleaseRequest,
  type OfflineAttestationReceipt,
  type SignedReferenceMeasurementsManifest,
} from "./types";

const DEFAULT_CHALLENGE_TTL_SECONDS = 60;
const MAX_CHALLENGE_TTL_SECONDS = 120;
const MAX_PENDING_CHALLENGES = 10_000;
const MAX_PENDING_CHALLENGES_PER_INSTANCE = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface KbsDekUnwrapper {
  /**
   * Unwraps the instance's 64-byte LUKS2 DEK (e.g. via OpenBao Transit or BYOK KMS).
   * Caller zeroizes the returned Buffer in `finally` immediately after sealing to teeEphemPub.
   */
  unwrapInstanceDek(instanceId: string): Promise<Buffer>;
}

export interface KbsKeyBrokerOptions {
  signedReferenceManifest: SignedReferenceMeasurementsManifest;
  trustedReleasePublicKeysPem: readonly string[];
  trustedAmdRootCAsPem?: readonly string[];
  trustedIntelRootCAsPem?: readonly string[];
  dekUnwrapper: KbsDekUnwrapper;
  challengeTtlSeconds?: number;
  now?: () => Date;
}

export interface IssueChallengeOptions {
  /** Server-side pinned owner public key hash (never taken from untrusted guest release request). */
  expectedOwnerAuthPubkeyHash?: string | null;
}

interface PendingChallengeRecord extends KbsChallenge {
  expiresAtMs: number;
}

/**
 * Key Broker Service (KBS) measured key release engine (CoCo Trustee / attested OpenBao pattern).
 * Releases an instance's LUKS2 DEK ONLY into an attested SEV-SNP or TDX CVM whose hardware
 * quote, X.509 chain, DEBUG=0 policy, TCB version, single-use nonce, instanceId binding,
 * server-bound owner key hash, and launch measurement pass.
 */
export class KbsKeyBroker {
  private readonly pendingChallenges = new Map<string, PendingChallengeRecord>();
  private readonly challengeTtlSeconds: number;
  private readonly now: () => Date;

  constructor(private readonly options: KbsKeyBrokerOptions) {
    const ttl = options.challengeTtlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 5 || ttl > MAX_CHALLENGE_TTL_SECONDS) {
      throw new Error(`KBS challenge TTL must be between 5 and ${MAX_CHALLENGE_TTL_SECONDS} seconds.`);
    }
    this.challengeTtlSeconds = ttl;
    this.now = options.now ?? (() => new Date());
  }

  private pruneExpiredChallenges(nowMs: number): void {
    for (const [id, record] of this.pendingChallenges.entries()) {
      if (record.expiresAtMs <= nowMs) {
        this.pendingChallenges.delete(id);
      }
    }
  }

  issueChallenge(
    instanceId: string,
    hardware: ConfidentialHardware,
    opts?: IssueChallengeOptions,
  ): KbsChallenge {
    if (!UUID_RE.test(instanceId)) {
      throw new Error("Invalid instanceId (UUID required).");
    }
    if (!isConfidentialHardware(hardware)) {
      throw new Error(`Unsupported confidential hardware: ${String(hardware)}`);
    }
    const normalizedOwnerHash = opts?.expectedOwnerAuthPubkeyHash
      ? opts.expectedOwnerAuthPubkeyHash.trim().toLowerCase()
      : null;
    if (normalizedOwnerHash && !SHA256_HEX_RE.test(normalizedOwnerHash)) {
      throw new Error("Invalid expectedOwnerAuthPubkeyHash (expected 64 lowercase hex chars).");
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.pruneExpiredChallenges(nowMs);
    if (this.pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
      throw new Error("KBS pending challenge capacity reached.");
    }
    const normalizedInstanceId = instanceId.toLowerCase();
    let perInstanceCount = 0;
    for (const existing of this.pendingChallenges.values()) {
      if (existing.instanceId === normalizedInstanceId) {
        perInstanceCount += 1;
      }
    }
    if (perInstanceCount >= MAX_PENDING_CHALLENGES_PER_INSTANCE) {
      throw new Error("KBS per-instance pending challenge limit reached.");
    }

    const challengeId = randomUUID();
    const nonce = randomBytes(32).toString("base64url");
    const expiresAtMs = nowMs + this.challengeTtlSeconds * 1000;
    const record: PendingChallengeRecord = {
      challengeId,
      instanceId: normalizedInstanceId,
      hardware,
      nonce,
      expectedOwnerAuthPubkeyHash: normalizedOwnerHash,
      issuedAt: nowDate.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
    this.pendingChallenges.set(challengeId, record);
    return {
      challengeId: record.challengeId,
      instanceId: record.instanceId,
      hardware: record.hardware,
      nonce: record.nonce,
      expectedOwnerAuthPubkeyHash: record.expectedOwnerAuthPubkeyHash,
      issuedAt: record.issuedAt,
      expiresAt: record.expiresAt,
    };
  }

  async releaseKey(request: KbsKeyReleaseRequest): Promise<KbsKeyReleaseDecision> {
    if (!isConfidentialHardware(request.hardware)) {
      return {
        ok: false,
        code: "unsupported_hardware",
        detail: `Unsupported confidential hardware: ${String(request.hardware)}`,
      };
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.pruneExpiredChallenges(nowMs);

    const record = this.pendingChallenges.get(request.challengeId);
    if (!record) {
      return {
        ok: false,
        code: "nonce_replayed_or_expired",
        detail: "KBS challenge does not exist, was already consumed, or has expired.",
      };
    }

    // Consume immediately (single-use anti-replay even if verification fails)
    this.pendingChallenges.delete(request.challengeId);

    if (record.expiresAtMs <= nowMs) {
      return {
        ok: false,
        code: "nonce_replayed_or_expired",
        detail: "KBS challenge expired before attestation completed.",
      };
    }

    const normalizedInstanceId = request.instanceId.trim().toLowerCase();
    if (record.instanceId !== normalizedInstanceId || record.hardware !== request.hardware) {
      return {
        ok: false,
        code: "instance_mismatch",
        detail: "KBS challenge does not match the requested instanceId or hardware platform.",
      };
    }

    const trustedRoots =
      request.hardware === "amd-sev-snp"
        ? (this.options.trustedAmdRootCAsPem ?? [])
        : (this.options.trustedIntelRootCAsPem ?? []);

    const verification = verifyConfidentialAttestation({
      hardware: request.hardware,
      instanceId: record.instanceId,
      rawQuoteBase64: request.rawQuoteBase64,
      certChainPem: request.certChainPem,
      trustedHardwareRootCAsPem: trustedRoots,
      signedReferenceManifest: this.options.signedReferenceManifest,
      trustedReleasePublicKeysPem: this.options.trustedReleasePublicKeysPem,
      expectedNonce: record.nonce,
      expectedTeeEphemPubDerBase64: request.teeEphemPubDerBase64,
      expectedOwnerAuthPubkeyHash: record.expectedOwnerAuthPubkeyHash,
      now: nowDate,
    });

    if (!verification.valid || !verification.measurementDigest || !verification.tcbVersion) {
      return {
        ok: false,
        code: verification.reason ?? "quote_signature_invalid",
        detail: verification.detail ?? "Hardware attestation failed.",
      };
    }

    let plaintextDek: Buffer | null = null;
    try {
      const candidateDek = await this.options.dekUnwrapper.unwrapInstanceDek(record.instanceId);
      if (!Buffer.isBuffer(candidateDek)) {
        return {
          ok: false,
          code: "dek_unwrap_failed",
          detail: "DEK unwrapper did not return a Buffer.",
        };
      }
      plaintextDek = candidateDek;
      if (plaintextDek.length !== LUKS2_DEK_BYTES) {
        return {
          ok: false,
          code: "dek_unwrap_failed",
          detail: "Unwrapped instance DEK had unexpected byte length.",
        };
      }

      const sealedDek = sealDekForGuest(plaintextDek, request.teeEphemPubDerBase64, {
        instanceId: record.instanceId,
        enrollmentNonce: record.nonce,
      });

      const encryptionTier: ConfidentialEncryptionTier =
        request.hardware === "amd-sev-snp" ? "confidential-sev-snp" : "confidential-tdx";

      const receipt: OfflineAttestationReceipt = {
        receiptVersion: 1,
        instanceId: record.instanceId,
        encryptionTier,
        hardware: request.hardware,
        verifiedAt: nowDate.toISOString(),
        measurementDigest: verification.measurementDigest,
        tcbVersion: verification.tcbVersion,
        debugDisabled: true,
        nonce: record.nonce,
        teeEphemPubDerBase64: request.teeEphemPubDerBase64,
        ownerAuthPubkeyHash: record.expectedOwnerAuthPubkeyHash,
        rawQuoteBase64: request.rawQuoteBase64,
        certChainPem: request.certChainPem,
        referenceManifest: this.options.signedReferenceManifest,
      };

      return { ok: true, sealedDek, receipt };
    } catch (err) {
      return {
        ok: false,
        code: "dek_unwrap_failed",
        detail: err instanceof Error ? err.message : "Failed to unwrap or seal DEK.",
      };
    } finally {
      zeroizeBuffer(plaintextDek);
    }
  }
}

export interface VerifyOfflineAttestationReceiptOptions {
  receipt: OfflineAttestationReceipt;
  trustedAmdRootCAsPem?: readonly string[];
  trustedIntelRootCAsPem?: readonly string[];
  trustedReleasePublicKeysPem: readonly string[];
  expectedInstanceId?: string;
  /** When set, verifies the hardware-signed report_data commits to this exact owner key hash. */
  expectedOwnerAuthPubkeyHash?: string | null;
  now?: Date;
}

/**
 * Verifies a customer-downloaded Tier 2 attestation receipt completely offline
 * against pinned AMD/Intel root CAs and Hivra release signing public keys.
 * Because `instanceId` and `ownerAuthPubkeyHash` are hashed into the hardware-signed
 * `report_data`, cross-instance or cross-owner receipt transplants fail closed.
 */
export function verifyOfflineAttestationReceipt(
  options: VerifyOfflineAttestationReceiptOptions,
): AttestationVerificationResult {
  const { receipt } = options;
  const now = options.now ?? new Date();
  if (!receipt || receipt.receiptVersion !== 1) {
    return {
      valid: false,
      hardware: null,
      reason: "invalid_quote_format",
      detail: "Unsupported attestation receipt version.",
      debugDisabled: false,
      measurementDigest: null,
      tcbVersion: null,
      releaseId: null,
      parsedQuote: null,
    };
  }
  if (!isConfidentialHardware(receipt.hardware)) {
    return {
      valid: false,
      hardware: null,
      reason: "unsupported_hardware",
      detail: `Unsupported hardware platform in receipt: ${String(receipt.hardware)}`,
      debugDisabled: false,
      measurementDigest: null,
      tcbVersion: null,
      releaseId: null,
      parsedQuote: null,
    };
  }
  if (!UUID_RE.test(receipt.instanceId)) {
    return {
      valid: false,
      hardware: receipt.hardware,
      reason: "instance_mismatch",
      detail: "Attestation receipt instanceId is not a valid UUID.",
      debugDisabled: false,
      measurementDigest: null,
      tcbVersion: null,
      releaseId: null,
      parsedQuote: null,
    };
  }
  if (
    options.expectedInstanceId &&
    receipt.instanceId.toLowerCase() !== options.expectedInstanceId.trim().toLowerCase()
  ) {
    return {
      valid: false,
      hardware: receipt.hardware,
      reason: "instance_mismatch",
      detail: "Attestation receipt instanceId does not match expected instanceId.",
      debugDisabled: false,
      measurementDigest: null,
      tcbVersion: null,
      releaseId: null,
      parsedQuote: null,
    };
  }
  if (options.expectedOwnerAuthPubkeyHash !== undefined) {
    const expectedOwner = options.expectedOwnerAuthPubkeyHash
      ? options.expectedOwnerAuthPubkeyHash.trim().toLowerCase()
      : null;
    const actualOwner = receipt.ownerAuthPubkeyHash ? receipt.ownerAuthPubkeyHash.trim().toLowerCase() : null;
    if (actualOwner !== expectedOwner) {
      return {
        valid: false,
        hardware: receipt.hardware,
        reason: "owner_binding_mismatch",
        detail: "Attestation receipt ownerAuthPubkeyHash does not match expected owner binding.",
        debugDisabled: false,
        measurementDigest: null,
        tcbVersion: null,
        releaseId: null,
        parsedQuote: null,
      };
    }
  }
  if (receipt.debugDisabled !== true) {
    return {
      valid: false,
      hardware: receipt.hardware,
      reason: "debug_enabled",
      detail: "Receipt does not assert debugDisabled=true.",
      debugDisabled: false,
      measurementDigest: null,
      tcbVersion: null,
      releaseId: null,
      parsedQuote: null,
    };
  }

  const verifiedAtMs = Date.parse(receipt.verifiedAt);
  const nowMs = now.getTime();
  const manifestPublishedMs = Date.parse(receipt.referenceManifest?.manifest?.publishedAt ?? "");
  const manifestExpiresMs = Date.parse(receipt.referenceManifest?.manifest?.expiresAt ?? "");
  if (
    !Number.isFinite(verifiedAtMs) ||
    verifiedAtMs > nowMs + 60_000 ||
    (Number.isFinite(manifestPublishedMs) && verifiedAtMs + 60_000 < manifestPublishedMs) ||
    (Number.isFinite(manifestExpiresMs) && verifiedAtMs > manifestExpiresMs)
  ) {
    return {
      valid: false,
      hardware: receipt.hardware,
      reason: "receipt_timestamp_invalid",
      detail: "Attestation receipt verifiedAt timestamp is invalid or outside manifest/current window.",
      debugDisabled: false,
      measurementDigest: null,
      tcbVersion: null,
      releaseId: null,
      parsedQuote: null,
    };
  }

  const expectedTier: ConfidentialEncryptionTier =
    receipt.hardware === "amd-sev-snp" ? "confidential-sev-snp" : "confidential-tdx";
  if (receipt.encryptionTier !== expectedTier) {
    return {
      valid: false,
      hardware: receipt.hardware,
      reason: "invalid_quote_format",
      detail: "Receipt encryptionTier does not match hardware platform.",
      debugDisabled: false,
      measurementDigest: null,
      tcbVersion: null,
      releaseId: null,
      parsedQuote: null,
    };
  }

  const trustedRoots =
    receipt.hardware === "amd-sev-snp"
      ? (options.trustedAmdRootCAsPem ?? [])
      : (options.trustedIntelRootCAsPem ?? []);

  const result = verifyConfidentialAttestation({
    hardware: receipt.hardware,
    instanceId: receipt.instanceId,
    rawQuoteBase64: receipt.rawQuoteBase64,
    certChainPem: receipt.certChainPem,
    trustedHardwareRootCAsPem: trustedRoots,
    signedReferenceManifest: receipt.referenceManifest,
    trustedReleasePublicKeysPem: options.trustedReleasePublicKeysPem,
    expectedNonce: receipt.nonce,
    expectedTeeEphemPubDerBase64: receipt.teeEphemPubDerBase64,
    expectedOwnerAuthPubkeyHash: receipt.ownerAuthPubkeyHash,
    now,
  });

  if (result.valid && result.measurementDigest !== receipt.measurementDigest) {
    return {
      ...result,
      valid: false,
      reason: "measurement_mismatch",
      detail: "Receipt claimed measurementDigest does not match verified quote measurement.",
    };
  }
  if (result.valid && result.tcbVersion !== receipt.tcbVersion) {
    return {
      ...result,
      valid: false,
      reason: "tcb_below_minimum",
      detail: "Receipt claimed tcbVersion does not match verified quote TCB.",
    };
  }

  return result;
}
