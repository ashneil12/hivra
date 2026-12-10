import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";

export const ALLOWED_COSE_ALGORITHMS = [-7, -35, -36, -8, -257] as const;
export type AllowedCoseAlgorithm = (typeof ALLOWED_COSE_ALGORITHMS)[number];

export interface StoredPasskeyRecord {
  id: string;
  credentialId: string;
  publicKeySpkiB64: string;
  algorithm: number;
  signCount: number;
  label: string;
}

export interface ParsedAuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
}

export const MAX_PENDING_CHALLENGES = 1024;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const pendingChallenges = new Map<string, { challenge: string; expiresAt: number; rpId: string; origin: string }>();

export function createPasskeyChallenge(params: {
  key: string;
  rpId: string;
  origin: string;
  nowMs?: number;
}): { challenge: string; expiresAt: number } {
  const now = params.nowMs ?? Date.now();
  pendingChallenges.delete(params.key);
  if (pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
    for (const [k, v] of pendingChallenges.entries()) {
      if (v.expiresAt <= now) pendingChallenges.delete(k);
    }
    while (pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
      const oldest = pendingChallenges.keys().next().value;
      if (oldest === undefined) break;
      pendingChallenges.delete(oldest);
    }
  }
  const challenge = randomBytes(32).toString("base64url");
  const expiresAt = now + CHALLENGE_TTL_MS;
  pendingChallenges.set(params.key, { challenge, expiresAt, rpId: params.rpId, origin: params.origin });
  return { challenge, expiresAt };
}

export function getPendingChallengeCount(): number {
  return pendingChallenges.size;
}

export function consumePasskeyChallenge(key: string, nowMs = Date.now()): {
  challenge: string;
  rpId: string;
  origin: string;
} | null {
  const entry = pendingChallenges.get(key);
  pendingChallenges.delete(key);
  if (!entry || entry.expiresAt <= nowMs) return null;
  return { challenge: entry.challenge, rpId: entry.rpId, origin: entry.origin };
}

export function validateSpkiPublicKey(
  publicKeySpkiB64: string,
  algorithm: number,
): { ok: true } | { ok: false; error: string } {
  if (!ALLOWED_COSE_ALGORITHMS.includes(algorithm as AllowedCoseAlgorithm)) {
    return { ok: false, error: `Unsupported COSE algorithm: ${algorithm}.` };
  }
  if (!publicKeySpkiB64 || publicKeySpkiB64.length > 4096) {
    return { ok: false, error: "Invalid SPKI public key length." };
  }
  try {
    const keyObj = createPublicKey({
      key: Buffer.from(publicKeySpkiB64, "base64"),
      format: "der",
      type: "spki",
    });
    const keyType = keyObj.asymmetricKeyType;
    if (algorithm === -8 && keyType !== "ed25519") {
      return { ok: false, error: "COSE algorithm -8 requires an Ed25519 public key." };
    }
    if (algorithm === -7 || algorithm === -35 || algorithm === -36) {
      if (keyType !== "ec") {
        return { ok: false, error: "ECDSA COSE algorithm requires an EC public key." };
      }
      const expectedCurve = algorithm === -7 ? "prime256v1" : algorithm === -35 ? "secp384r1" : "secp521r1";
      const actualCurve = keyObj.asymmetricKeyDetails?.namedCurve;
      if (actualCurve !== expectedCurve) {
        return { ok: false, error: `EC curve mismatch for COSE algorithm ${algorithm} (expected ${expectedCurve}).` };
      }
    }
    if (algorithm === -257) {
      if (keyType !== "rsa") {
        return { ok: false, error: "COSE algorithm -257 requires an RSA public key." };
      }
      const bits = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
      if (bits < 2048) {
        return { ok: false, error: "COSE algorithm -257 requires an RSA key of at least 2048 bits." };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "Invalid DER SPKI public key." };
  }
}

export function parseAuthenticatorData(authData: Buffer): ParsedAuthenticatorData | null {
  if (authData.length < 37) return null;
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32];
  const signCount = authData.readUInt32BE(33);
  return {
    rpIdHash,
    flags,
    userPresent: (flags & 0x01) !== 0,
    userVerified: (flags & 0x04) !== 0,
    signCount,
  };
}

function digestForCoseAlgorithm(algorithm: number): string | null {
  switch (algorithm) {
    case -8:
      return null;
    case -35:
      return "sha384";
    case -36:
      return "sha512";
    case -7:
    case -257:
    default:
      return "sha256";
  }
}

export function verifyPasskeyAssertion(params: {
  credential: Pick<StoredPasskeyRecord, "publicKeySpkiB64" | "signCount"> & { algorithm?: number };
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  clientDataJsonB64Url: string;
  authenticatorDataB64Url: string;
  signatureB64Url: string;
  requireUserVerification?: boolean;
}): { ok: true; nextSignCount: number } | { ok: false; error: string } {
  let clientDataRaw: Buffer;
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientDataRaw = Buffer.from(params.clientDataJsonB64Url, "base64url");
    clientData = JSON.parse(clientDataRaw.toString("utf8")) as typeof clientData;
  } catch {
    return { ok: false, error: "Invalid clientDataJSON." };
  }

  if (clientData.type !== "webauthn.get") {
    return { ok: false, error: "Unexpected WebAuthn ceremony type." };
  }
  if (clientData.crossOrigin === true) {
    return { ok: false, error: "Cross-origin WebAuthn assertions are not permitted." };
  }
  if (typeof clientData.challenge !== "string") {
    return { ok: false, error: "Passkey challenge mismatch." };
  }
  const actualChallengeBuf = Buffer.from(clientData.challenge, "utf8");
  const expectedChallengeBuf = Buffer.from(params.expectedChallenge, "utf8");
  if (actualChallengeBuf.length !== expectedChallengeBuf.length || !timingSafeEqual(actualChallengeBuf, expectedChallengeBuf)) {
    return { ok: false, error: "Passkey challenge mismatch." };
  }
  if (typeof clientData.origin !== "string" || clientData.origin !== params.expectedOrigin) {
    return { ok: false, error: "Passkey origin mismatch." };
  }

  const authData = Buffer.from(params.authenticatorDataB64Url, "base64url");
  const parsedAuth = parseAuthenticatorData(authData);
  if (!parsedAuth) {
    return { ok: false, error: "Invalid authenticatorData." };
  }

  const expectedRpHash = createHash("sha256").update(params.expectedRpId, "utf8").digest();
  if (!timingSafeEqual(parsedAuth.rpIdHash, expectedRpHash)) {
    return { ok: false, error: "RP ID hash mismatch." };
  }
  if (!parsedAuth.userPresent) {
    return { ok: false, error: "User presence flag was not set." };
  }
  if (params.requireUserVerification && !parsedAuth.userVerified) {
    return { ok: false, error: "User verification is required." };
  }
  if ((parsedAuth.signCount > 0 || params.credential.signCount > 0) && parsedAuth.signCount <= params.credential.signCount) {
    return { ok: false, error: "Passkey signature counter rollback detected." };
  }

  const clientDataHash = createHash("sha256").update(clientDataRaw).digest();
  const signedPayload = Buffer.concat([authData, clientDataHash]);
  const signature = Buffer.from(params.signatureB64Url, "base64url");
  const alg = params.credential.algorithm ?? -7;
  if (!ALLOWED_COSE_ALGORITHMS.includes(alg as AllowedCoseAlgorithm)) {
    return { ok: false, error: `Unsupported COSE algorithm: ${alg}.` };
  }

  try {
    const publicKey = createPublicKey({
      key: Buffer.from(params.credential.publicKeySpkiB64, "base64"),
      format: "der",
      type: "spki",
    });
    const valid = verify(digestForCoseAlgorithm(alg), signedPayload, publicKey, signature);
    if (!valid) {
      return { ok: false, error: "Passkey signature verification failed." };
    }
    return { ok: true, nextSignCount: Math.max(params.credential.signCount, parsedAuth.signCount) };
  } catch {
    return { ok: false, error: "Invalid stored passkey public key." };
  }
}
