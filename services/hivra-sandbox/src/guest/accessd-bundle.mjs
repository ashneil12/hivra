import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { canonicalJson, computePublicKeySha256 } from "../crypto/audit-chain.mjs";

const LOCKDOWN_RECEIPT_DOMAIN = "hivra-lockdown-receipt-v1\0";
const REVOKE_NOTICE_DOMAIN = "hivra-break-glass-revoke-v1\0";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function createSignedLockdownReceipt(payload, guestPrivateKeyPem) {
  const key = createPrivateKey(guestPrivateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Guest identity key must be Ed25519.");
  }
  const guestPublicKeyPem = createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
  const guestPubkeySha256 = computePublicKeySha256(guestPublicKeyPem);
  const fullPayload = {
    lockdownVersion: 1,
    instanceId: payload.instanceId,
    recordedAt: payload.recordedAt || new Date().toISOString(),
    luksActive: Boolean(payload.luksActive),
    luksUuid: payload.luksUuid ?? null,
    sshKeysPurged: Boolean(payload.sshKeysPurged),
    cloudInitDisabled: Boolean(payload.cloudInitDisabled),
    qgaExecDisabled: Boolean(payload.qgaExecDisabled),
    serialConsoleDisabled: Boolean(payload.serialConsoleDisabled),
    accessdSha256: String(payload.accessdSha256),
    guestPubkeySha256,
  };
  const signingInput = Buffer.from(`${LOCKDOWN_RECEIPT_DOMAIN}${canonicalJson(fullPayload)}`, "utf8");
  const guestSig = cryptoSign(null, signingInput, key).toString("base64url");
  return {
    guestPublicKeyPem,
    guestPubkeySha256,
    receipt: { payload: fullPayload, guestSig },
  };
}

export function verifySignedLockdownReceipt(signedReceipt, guestPublicKeyPem, expected = {}) {
  if (!signedReceipt?.payload || typeof signedReceipt.guestSig !== "string") {
    return { valid: false, reason: "malformed_receipt" };
  }
  const p = signedReceipt.payload;
  if (p.lockdownVersion !== 1) return { valid: false, reason: "unsupported_version" };
  if (expected.instanceId && p.instanceId !== expected.instanceId) {
    return { valid: false, reason: "instance_mismatch" };
  }
  if (!p.luksActive || !p.sshKeysPurged || !p.cloudInitDisabled || !p.qgaExecDisabled || !p.serialConsoleDisabled) {
    return { valid: false, reason: "lockdown_incomplete" };
  }
  if (!SHA256_HEX_RE.test(String(p.accessdSha256 || ""))) {
    return { valid: false, reason: "invalid_accessd_digest" };
  }
  if (expected.accessdSha256 && p.accessdSha256 !== expected.accessdSha256) {
    return { valid: false, reason: "accessd_digest_mismatch" };
  }
  let pubKey;
  try {
    pubKey = createPublicKey(guestPublicKeyPem);
    if (pubKey.asymmetricKeyType !== "ed25519") return { valid: false, reason: "invalid_guest_key" };
  } catch {
    return { valid: false, reason: "invalid_guest_key" };
  }
  const derivedSha = createHash("sha256")
    .update(pubKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  if (p.guestPubkeySha256 !== derivedSha) {
    return { valid: false, reason: "guest_pubkey_mismatch" };
  }
  const sig = Buffer.from(signedReceipt.guestSig, "base64url");
  if (sig.length !== 64) return { valid: false, reason: "invalid_signature_length" };
  const signingInput = Buffer.from(`${LOCKDOWN_RECEIPT_DOMAIN}${canonicalJson(p)}`, "utf8");
  if (!cryptoVerify(null, signingInput, pubKey, sig)) {
    return { valid: false, reason: "invalid_signature" };
  }
  return { valid: true, reason: null, payload: p };
}

export function signBreakGlassRevocationNotice({ grantId, jti, revokedAt }, controlPlanePrivateKeyPem) {
  const payload = {
    version: 1,
    grantId: String(grantId),
    jti: String(jti),
    revokedAt: String(revokedAt || new Date().toISOString()),
  };
  const key = createPrivateKey(controlPlanePrivateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Control-plane revocation signing key must be Ed25519.");
  }
  const sig = cryptoSign(
    null,
    Buffer.from(`${REVOKE_NOTICE_DOMAIN}${canonicalJson(payload)}`, "utf8"),
    key,
  ).toString("base64url");
  return { payload, controlPlaneSig: sig };
}
