import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";

export const AUDIT_CHAIN_GENESIS_PREV_HASH = "0".repeat(64);
const AUDIT_HASH_DOMAIN = "hivra-access-audit-v1\0";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ACTOR_CLASSES = new Set(["owner", "break_glass", "system", "denied", "host_audit"]);

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function computePublicKeySha256(publicKeyPem) {
  if (typeof publicKeyPem !== "string" || !publicKeyPem.trim() || /PRIVATE KEY/.test(publicKeyPem)) {
    throw new Error("Expected a public key PEM (private keys are rejected).");
  }
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

export function computeAuditEntryHash(entry) {
  const body = canonicalJson({
    instanceId: entry.instanceId,
    seq: entry.seq,
    eventAt: entry.eventAt,
    actorClass: entry.actorClass,
    grantId: entry.grantId ?? null,
    channel: entry.channel,
    summary: entry.summary ?? {},
    prevHash: entry.prevHash,
  });
  return createHash("sha256").update(`${AUDIT_HASH_DOMAIN}${body}`, "utf8").digest("hex");
}

export function createSignedAuditEntry(params) {
  if (!ACTOR_CLASSES.has(params.actorClass)) {
    throw new Error(`Invalid audit actorClass "${String(params.actorClass)}".`);
  }
  const prevHash = params.prevHash ?? AUDIT_CHAIN_GENESIS_PREV_HASH;
  if (!SHA256_HEX_RE.test(prevHash)) {
    throw new Error("Invalid prevHash (64 lowercase hex chars required).");
  }
  if (!Number.isSafeInteger(Number(params.seq)) || Number(params.seq) < 1) {
    throw new Error("Audit sequence number must be a positive integer.");
  }
  const record = {
    instanceId: String(params.instanceId),
    seq: Number(params.seq),
    eventAt: String(params.eventAt || new Date().toISOString()),
    actorClass: params.actorClass,
    grantId: params.grantId ?? null,
    channel: String(params.channel),
    summary: params.summary ?? {},
    prevHash,
  };
  const entryHash = computeAuditEntryHash(record);
  const key = createPrivateKey(params.guestPrivateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Guest audit signing key must be Ed25519.");
  }
  const guestSig = cryptoSign(null, Buffer.from(`${AUDIT_HASH_DOMAIN}${entryHash}`, "utf8"), key).toString("base64url");
  return { ...record, entryHash, guestSig };
}

export function extractGuestAuditChainEntries(rawLog, fallbackInstanceId = undefined) {
  if (Array.isArray(rawLog)) {
    return rawLog;
  }
  if (!rawLog || typeof rawLog !== "object") {
    return null;
  }
  if (Array.isArray(rawLog.entries)) {
    return rawLog.entries;
  }
  if (Array.isArray(rawLog.events)) {
    const mapped = rawLog.events
      .filter((e) => e && typeof e === "object" && e.source === "guest_audit_chain")
      .map((e) => ({
        instanceId: e.instanceId ?? rawLog.instanceId ?? fallbackInstanceId,
        seq: e.seq,
        eventAt: e.eventAt,
        actorClass: e.actorClass,
        grantId: e.grantId ?? null,
        channel: e.channel,
        summary: e.summary ?? {},
        prevHash: e.prevHash,
        entryHash: e.entryHash,
        guestSig: e.guestSig,
      }));
    if (mapped.every((e) => Number.isSafeInteger(e.seq))) {
      mapped.sort((a, b) => a.seq - b.seq);
    }
    return mapped;
  }
  return null;
}

export function verifyAuditChain(entries, guestPublicKeyPem, expectedInstanceId, { allowEmpty = false } = {}) {
  if (!Array.isArray(entries)) {
    return { valid: false, entryCount: 0, latestSeq: 0, latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH, brokenAtSeq: 1, reason: "entries_not_array" };
  }
  let pubKey;
  if (typeof guestPublicKeyPem !== "string" || !guestPublicKeyPem.trim() || /PRIVATE KEY/.test(guestPublicKeyPem)) {
    return { valid: false, entryCount: entries.length, latestSeq: 0, latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH, brokenAtSeq: 1, reason: "invalid_guest_key" };
  }
  try {
    pubKey = createPublicKey(guestPublicKeyPem);
    if (pubKey.asymmetricKeyType !== "ed25519") {
      return { valid: false, entryCount: entries.length, latestSeq: 0, latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH, brokenAtSeq: 1, reason: "invalid_guest_key" };
    }
  } catch {
    return { valid: false, entryCount: entries.length, latestSeq: 0, latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH, brokenAtSeq: 1, reason: "invalid_guest_key" };
  }
  if (entries.length === 0) {
    if (!allowEmpty) {
      return { valid: false, entryCount: 0, latestSeq: 0, latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH, brokenAtSeq: 1, reason: "empty_audit_chain" };
    }
    return { valid: true, entryCount: 0, latestSeq: 0, latestHash: AUDIT_CHAIN_GENESIS_PREV_HASH, brokenAtSeq: null, reason: null };
  }

  let expectedPrevHash = AUDIT_CHAIN_GENESIS_PREV_HASH;
  let expectedSeq = 1;
  let latestHash = AUDIT_CHAIN_GENESIS_PREV_HASH;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "malformed_entry" };
    }
    if (
      typeof entry.instanceId !== "string" ||
      typeof entry.eventAt !== "string" ||
      typeof entry.actorClass !== "string" ||
      typeof entry.channel !== "string" ||
      typeof entry.prevHash !== "string" ||
      typeof entry.entryHash !== "string"
    ) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "malformed_entry" };
    }
    if (expectedInstanceId && entry.instanceId !== expectedInstanceId) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "instance_mismatch" };
    }
    if (entry.seq !== expectedSeq) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "sequence_gap_or_reorder" };
    }
    if (entry.prevHash !== expectedPrevHash) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "prev_hash_mismatch" };
    }
    const recomputed = computeAuditEntryHash(entry);
    if (recomputed !== entry.entryHash) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "entry_hash_mismatch" };
    }
    if (typeof entry.guestSig !== "string" || entry.guestSig.length === 0) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "invalid_guest_signature" };
    }
    const sigStr = entry.guestSig;
    const sigBytes = Buffer.from(sigStr, "base64url");
    if (
      sigBytes.length !== 64 ||
      sigBytes.toString("base64url") !== sigStr ||
      !cryptoVerify(null, Buffer.from(`${AUDIT_HASH_DOMAIN}${entry.entryHash}`, "utf8"), pubKey, sigBytes)
    ) {
      return { valid: false, entryCount: entries.length, latestSeq: expectedSeq - 1, latestHash, brokenAtSeq: expectedSeq, reason: "invalid_guest_signature" };
    }
    expectedPrevHash = entry.entryHash;
    latestHash = entry.entryHash;
    expectedSeq += 1;
  }

  return {
    valid: true,
    entryCount: entries.length,
    latestSeq: expectedSeq - 1,
    latestHash,
    brokenAtSeq: null,
    reason: null,
  };
}
