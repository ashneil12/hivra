import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import type { AuditActorClass } from "./types";

export const AUDIT_CHAIN_GENESIS_PREV_HASH = "0".repeat(64);
const AUDIT_HASH_DOMAIN = "hivra-access-audit-v1\0";
const LOCKDOWN_RECEIPT_DOMAIN = "hivra-lockdown-receipt-v1\0";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface SignedAuditEntry {
  instanceId: string;
  seq: number;
  eventAt: string;
  actorClass: AuditActorClass;
  grantId: string | null;
  channel: string;
  summary: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
  guestSig: string;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  entryCount: number;
  latestSeq: number;
  latestHash: string;
  brokenAtSeq: number | null;
  reason: string | null;
}

export interface LockdownReceiptPayload {
  lockdownVersion: 1;
  instanceId: string;
  recordedAt: string;
  luksActive: boolean;
  luksUuid: string | null;
  sshKeysPurged: boolean;
  cloudInitDisabled: boolean;
  qgaExecDisabled: boolean;
  serialConsoleDisabled: boolean;
  accessdSha256: string;
  guestPubkeySha256: string;
}

export interface SignedLockdownReceipt {
  payload: LockdownReceiptPayload;
  guestSig: string;
}

export interface LockdownReceiptVerificationResult {
  valid: boolean;
  reason: string | null;
}

/**
 * Deterministic canonical JSON encoding with sorted object keys so hash chains
 * and Ed25519 signatures verify identically across Node, Postgres JSONB round-trips,
 * and standalone CLIs.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function computeAuditEntryHash(input: {
  instanceId: string;
  seq: number;
  eventAt: string;
  actorClass: AuditActorClass;
  grantId: string | null;
  channel: string;
  summary: Record<string, unknown>;
  prevHash: string;
}): string {
  const preimage = canonicalJson({
    actorClass: input.actorClass,
    channel: input.channel,
    eventAt: input.eventAt,
    grantId: input.grantId,
    instanceId: input.instanceId,
    prevHash: input.prevHash,
    seq: input.seq,
    summary: input.summary,
  });
  return createHash("sha256").update(AUDIT_HASH_DOMAIN, "utf8").update(preimage, "utf8").digest("hex");
}

export function createSignedAuditEntry(params: {
  instanceId: string;
  seq: number;
  eventAt?: string;
  actorClass: AuditActorClass;
  grantId?: string | null;
  channel: string;
  summary: Record<string, unknown>;
  prevHash: string;
  guestPrivateKeyPem: string;
}): SignedAuditEntry {
  if (!Number.isSafeInteger(params.seq) || params.seq < 1) {
    throw new Error("Audit sequence number must be a positive integer.");
  }
  if (!SHA256_HEX_PATTERN.test(params.prevHash)) {
    throw new Error("Audit prevHash must be a 64-char hex digest.");
  }
  const eventAt = params.eventAt ?? new Date().toISOString();
  const grantId = params.grantId ?? null;
  const entryHash = computeAuditEntryHash({
    instanceId: params.instanceId,
    seq: params.seq,
    eventAt,
    actorClass: params.actorClass,
    grantId,
    channel: params.channel,
    summary: params.summary,
    prevHash: params.prevHash,
  });
  const key = createPrivateKey(params.guestPrivateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Guest audit signing key must be Ed25519.");
  }
  const sig = cryptoSign(null, Buffer.from(`${AUDIT_HASH_DOMAIN}${entryHash}`, "utf8"), key).toString(
    "base64url",
  );
  return {
    instanceId: params.instanceId,
    seq: params.seq,
    eventAt,
    actorClass: params.actorClass,
    grantId,
    channel: params.channel,
    summary: params.summary,
    prevHash: params.prevHash,
    entryHash,
    guestSig: sig,
  };
}

export function verifyAuditChain(
  entries: readonly SignedAuditEntry[],
  guestPublicKeyPem: string,
  options: {
    expectedInstanceId?: string;
    expectedStartSeq?: number;
    expectedStartPrevHash?: string;
  } = {},
): AuditChainVerificationResult {
  const startSeq = options.expectedStartSeq ?? 1;
  const startPrevHash = options.expectedStartPrevHash ?? AUDIT_CHAIN_GENESIS_PREV_HASH;
  let pubKey;
  try {
    pubKey = createPublicKey(guestPublicKeyPem);
  } catch {
    return {
      valid: false,
      entryCount: entries.length,
      latestSeq: startSeq - 1,
      latestHash: startPrevHash,
      brokenAtSeq: startSeq,
      reason: "Invalid guest Ed25519 public key.",
    };
  }
  if (pubKey.asymmetricKeyType !== "ed25519") {
    return {
      valid: false,
      entryCount: entries.length,
      latestSeq: startSeq - 1,
      latestHash: startPrevHash,
      brokenAtSeq: startSeq,
      reason: "Guest audit key is not Ed25519.",
    };
  }

  let expectedSeq = startSeq;
  let expectedPrevHash = startPrevHash;

  for (const entry of entries) {
    if (options.expectedInstanceId && entry.instanceId !== options.expectedInstanceId) {
      return {
        valid: false,
        entryCount: entries.length,
        latestSeq: expectedSeq - 1,
        latestHash: expectedPrevHash,
        brokenAtSeq: entry.seq,
        reason: `Instance ID mismatch at seq ${entry.seq}.`,
      };
    }
    if (entry.seq !== expectedSeq) {
      return {
        valid: false,
        entryCount: entries.length,
        latestSeq: expectedSeq - 1,
        latestHash: expectedPrevHash,
        brokenAtSeq: entry.seq,
        reason: `Sequence gap or reorder: expected seq ${expectedSeq}, got ${entry.seq}.`,
      };
    }
    if (entry.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        entryCount: entries.length,
        latestSeq: expectedSeq - 1,
        latestHash: expectedPrevHash,
        brokenAtSeq: entry.seq,
        reason: `Previous hash link mismatch at seq ${entry.seq}.`,
      };
    }
    const recomputed = computeAuditEntryHash({
      instanceId: entry.instanceId,
      seq: entry.seq,
      eventAt: entry.eventAt,
      actorClass: entry.actorClass,
      grantId: entry.grantId,
      channel: entry.channel,
      summary: entry.summary,
      prevHash: entry.prevHash,
    });
    if (entry.entryHash !== recomputed) {
      return {
        valid: false,
        entryCount: entries.length,
        latestSeq: expectedSeq - 1,
        latestHash: expectedPrevHash,
        brokenAtSeq: entry.seq,
        reason: `Entry hash mismatch (tampered payload) at seq ${entry.seq}.`,
      };
    }
    let sigBytes: Buffer;
    try {
      sigBytes = Buffer.from(entry.guestSig, "base64url");
    } catch {
      return {
        valid: false,
        entryCount: entries.length,
        latestSeq: expectedSeq - 1,
        latestHash: expectedPrevHash,
        brokenAtSeq: entry.seq,
        reason: `Malformed signature at seq ${entry.seq}.`,
      };
    }
    if (
      sigBytes.length !== 64 ||
      !cryptoVerify(null, Buffer.from(`${AUDIT_HASH_DOMAIN}${entry.entryHash}`, "utf8"), pubKey, sigBytes)
    ) {
      return {
        valid: false,
        entryCount: entries.length,
        latestSeq: expectedSeq - 1,
        latestHash: expectedPrevHash,
        brokenAtSeq: entry.seq,
        reason: `Guest signature verification failed at seq ${entry.seq}.`,
      };
    }

    expectedSeq += 1;
    expectedPrevHash = entry.entryHash;
  }

  return {
    valid: true,
    entryCount: entries.length,
    latestSeq: expectedSeq - 1,
    latestHash: expectedPrevHash,
    brokenAtSeq: null,
    reason: null,
  };
}

export function signLockdownReceipt(
  payload: LockdownReceiptPayload,
  guestPrivateKeyPem: string,
): SignedLockdownReceipt {
  const key = createPrivateKey(guestPrivateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Guest lockdown signing key must be Ed25519.");
  }
  const message = Buffer.from(`${LOCKDOWN_RECEIPT_DOMAIN}${canonicalJson(payload)}`, "utf8");
  return {
    payload,
    guestSig: cryptoSign(null, message, key).toString("base64url"),
  };
}

export function verifyLockdownReceipt(
  receipt: SignedLockdownReceipt,
  guestPublicKeyPem: string,
  expected: {
    instanceId: string;
    guestPubkeySha256: string;
    expectedAccessdSha256?: string;
    requireSerialConsoleDisabled?: boolean;
  },
): LockdownReceiptVerificationResult {
  const p = receipt?.payload;
  if (!p || p.lockdownVersion !== 1) {
    return { valid: false, reason: "Unsupported or missing lockdown receipt version." };
  }
  if (p.instanceId !== expected.instanceId) {
    return { valid: false, reason: "Lockdown receipt instanceId mismatch." };
  }
  if (
    typeof p.guestPubkeySha256 !== "string" ||
    p.guestPubkeySha256.toLowerCase() !== expected.guestPubkeySha256.toLowerCase()
  ) {
    return { valid: false, reason: "Lockdown receipt guest public key fingerprint mismatch." };
  }
  if (!SHA256_HEX_PATTERN.test(p.accessdSha256)) {
    return { valid: false, reason: "Lockdown receipt missing valid accessd SHA-256 digest." };
  }
  if (expected.expectedAccessdSha256 && p.accessdSha256 !== expected.expectedAccessdSha256) {
    return { valid: false, reason: "Lockdown receipt accessd digest does not match pinned release." };
  }
  if (!p.luksActive) {
    return { valid: false, reason: "LUKS2 disk encryption is not active." };
  }
  if (!p.sshKeysPurged) {
    return { valid: false, reason: "Bootstrap orchestrator SSH keys have not been purged." };
  }
  if (!p.cloudInitDisabled) {
    return { valid: false, reason: "cloud-init is not disabled after bootstrap." };
  }
  if (!p.qgaExecDisabled) {
    return { valid: false, reason: "QEMU guest agent exec/file RPCs are not blacklisted." };
  }
  if (expected.requireSerialConsoleDisabled !== false && !p.serialConsoleDisabled) {
    return { valid: false, reason: "Serial console getty is not disabled." };
  }

  let pubKey;
  try {
    pubKey = createPublicKey(guestPublicKeyPem);
  } catch {
    return { valid: false, reason: "Invalid guest public key." };
  }
  if (pubKey.asymmetricKeyType !== "ed25519") {
    return { valid: false, reason: "Guest lockdown verification key must be Ed25519." };
  }
  const actualPubSha = createHash("sha256")
    .update(pubKey.export({ type: "spki", format: "der" }) as Buffer)
    .digest("hex");
  if (actualPubSha !== expected.guestPubkeySha256.toLowerCase()) {
    return { valid: false, reason: "Provided guest public key does not match expected fingerprint." };
  }

  const sigBytes = Buffer.from(String(receipt.guestSig ?? ""), "base64url");
  if (sigBytes.length !== 64) {
    return { valid: false, reason: "Malformed lockdown receipt signature." };
  }
  const message = Buffer.from(`${LOCKDOWN_RECEIPT_DOMAIN}${canonicalJson(p)}`, "utf8");
  if (!cryptoVerify(null, message, pubKey, sigBytes)) {
    return { valid: false, reason: "Lockdown receipt signature verification failed." };
  }

  return { valid: true, reason: null };
}
