import { createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";

import type { AgentKeyProofFailure } from "./agent-key";
import { ACCESS_TOKEN_TTL_SECONDS, type AccessTokenAudience } from "./types";

// Short-lived audience-bound gateway access tokens (hvra_brain_v1.<payload>.<sig>)
// and Ed25519 challenge-response verification for the Hivra Brain MCP Gateway.
//
// Key separation (SM-T8):
//   HIVRA_BRAIN_TOKEN_KEY is a dedicated HMAC-SHA256 secret for brain gateway
//   access tokens. It is never derived from ENCRYPTION_KEY, refuses equality
//   with ENCRYPTION_KEY / ENCRYPTION_KEY_LEGACY (both raw and decoded bytes),
//   and fails closed when unconfigured.

export const BRAIN_TOKEN_KEY_ENV = "HIVRA_BRAIN_TOKEN_KEY";
export const BRAIN_TOKEN_PREFIX = "hvra_brain_v1";
export const BRAIN_TOKEN_AUDIENCE = "brain-gateway" satisfies AccessTokenAudience;
export const BRAIN_TOKEN_CHALLENGE_CONTEXT = "hivra-brain-token-challenge:v1";

const MIN_KEY_BYTES = 32;
const CLOCK_SKEW_SECONDS = 30;
const MAX_TOKEN_LENGTH = 4096;
const RAW_ED25519_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+=*$/;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

export interface BrainAccessTokenClaims {
  iss: "hivra";
  aud: "brain-gateway";
  orgId: string;
  principalId: string;
  iat: number;
  exp: number;
}

export interface IssueBrainAccessTokenInput {
  orgId: string;
  principalId: string;
  ttlSeconds?: number;
  now?: Date;
}

export type BrainTokenVerificationFailure =
  | "key_unconfigured"
  | "malformed"
  | "signature_invalid"
  | "bad_claims"
  | "not_yet_valid"
  | "expired"
  | "lifetime_too_long";

export type BrainTokenVerification =
  | { ok: true; claims: BrainAccessTokenClaims }
  | { ok: false; reason: BrainTokenVerificationFailure };

export interface BrainTokenChallengeInput {
  publicKey: string;
  orgId: string;
  principalId: string;
  nonce: string;
  signature: string;
}

function decodeKeyMaterial(raw: string): Buffer {
  if (HEX_PATTERN.test(raw) && raw.length % 2 === 0 && raw.length >= MIN_KEY_BYTES * 2) {
    return Buffer.from(raw, "hex");
  }
  if (BASE64URL_PATTERN.test(raw)) {
    const decoded = Buffer.from(raw, "base64url");
    if (decoded.length >= MIN_KEY_BYTES && decoded.toString("base64url") === raw) {
      return decoded;
    }
  }
  if (BASE64_PATTERN.test(raw)) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length >= MIN_KEY_BYTES && decoded.toString("base64") === raw) {
      return decoded;
    }
  }
  return Buffer.from(raw, "utf8");
}

function buffersEqualConstantTime(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Loads the dedicated HMAC signing key for Brain Gateway access tokens.
 * Fails closed if missing, shorter than 32 bytes, or equal to ENCRYPTION_KEY /
 * ENCRYPTION_KEY_LEGACY (in raw string form or decoded bytes).
 */
export function loadBrainTokenKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = env[BRAIN_TOKEN_KEY_ENV]?.trim();
  if (!raw) {
    throw new Error(`${BRAIN_TOKEN_KEY_ENV} is not configured`);
  }

  for (const forbiddenName of ["ENCRYPTION_KEY", "ENCRYPTION_KEY_LEGACY"] as const) {
    const forbiddenRaw = env[forbiddenName]?.trim();
    if (forbiddenRaw && forbiddenRaw === raw) {
      throw new Error(`${BRAIN_TOKEN_KEY_ENV} must not equal ${forbiddenName}`);
    }
  }

  const key = decodeKeyMaterial(raw);
  if (key.length < MIN_KEY_BYTES) {
    throw new Error(`${BRAIN_TOKEN_KEY_ENV} must be at least ${MIN_KEY_BYTES} bytes`);
  }

  for (const forbiddenName of ["ENCRYPTION_KEY", "ENCRYPTION_KEY_LEGACY"] as const) {
    const forbiddenRaw = env[forbiddenName]?.trim();
    if (!forbiddenRaw) continue;
    const forbiddenDecoded = decodeKeyMaterial(forbiddenRaw);
    if (buffersEqualConstantTime(key, forbiddenDecoded)) {
      throw new Error(`${BRAIN_TOKEN_KEY_ENV} must not equal ${forbiddenName}`);
    }
  }

  return key;
}

function signPayloadSegment(payloadSegment: string, key: Buffer): Buffer {
  return createHmac("sha256", key)
    .update(`${BRAIN_TOKEN_PREFIX}.${payloadSegment}`, "utf8")
    .digest();
}

/**
 * Issues a short-lived HMAC-SHA256 access token bound to `aud = "brain-gateway"`.
 * Enforces 1 <= ttlSeconds <= ACCESS_TOKEN_TTL_SECONDS (3600).
 */
export function issueBrainAccessToken(
  input: IssueBrainAccessTokenInput,
  env: Record<string, string | undefined> = process.env
): string {
  const key = loadBrainTokenKey(env);

  if (!input || typeof input.orgId !== "string" || !UUID_PATTERN.test(input.orgId)) {
    throw new Error("orgId must be a valid UUID");
  }
  if (typeof input.principalId !== "string" || !UUID_PATTERN.test(input.principalId)) {
    throw new Error("principalId must be a valid UUID");
  }

  const ttlSeconds = input.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > ACCESS_TOKEN_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be an integer between 1 and ${ACCESS_TOKEN_TTL_SECONDS}`);
  }

  const now = input.now ?? new Date();
  const iat = Math.floor(now.getTime() / 1000);
  const claims: BrainAccessTokenClaims = {
    iss: "hivra",
    aud: BRAIN_TOKEN_AUDIENCE,
    orgId: input.orgId.toLowerCase(),
    principalId: input.principalId.toLowerCase(),
    iat,
    exp: iat + ttlSeconds,
  };

  const payloadSegment = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signatureSegment = signPayloadSegment(payloadSegment, key).toString("base64url");
  return `${BRAIN_TOKEN_PREFIX}.${payloadSegment}.${signatureSegment}`;
}

export interface VerifyBrainAccessTokenOptions {
  now?: Date;
  env?: Record<string, string | undefined>;
}

/**
 * Verifies a `hvra_brain_v1.<payload>.<sig>` access token.
 * Signature is verified in constant time before any claim is parsed or trusted.
 */
export function verifyBrainAccessToken(
  token: string,
  options: VerifyBrainAccessTokenOptions = {}
): BrainTokenVerification {
  let key: Buffer;
  try {
    key = loadBrainTokenKey(options.env ?? process.env);
  } catch {
    return { ok: false, reason: "key_unconfigured" };
  }

  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return { ok: false, reason: "malformed" };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "malformed" };
  }
  const [prefix, payloadSegment, signatureSegment] = parts;
  if (
    prefix !== BRAIN_TOKEN_PREFIX ||
    !BASE64URL_PATTERN.test(payloadSegment) ||
    !BASE64URL_PATTERN.test(signatureSegment)
  ) {
    return { ok: false, reason: "malformed" };
  }

  const receivedSig = Buffer.from(signatureSegment, "base64url");
  if (receivedSig.length !== 32 || receivedSig.toString("base64url") !== signatureSegment) {
    return { ok: false, reason: "signature_invalid" };
  }

  const expectedSig = signPayloadSegment(payloadSegment, key);
  if (!buffersEqualConstantTime(expectedSig, receivedSig)) {
    return { ok: false, reason: "signature_invalid" };
  }

  const payloadBytes = Buffer.from(payloadSegment, "base64url");
  if (payloadBytes.toString("base64url") !== payloadSegment) {
    return { ok: false, reason: "malformed" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "bad_claims" };
  }

  const record = parsed as Record<string, unknown>;
  const { iss, aud, orgId, principalId, iat, exp } = record;
  if (
    iss !== "hivra" ||
    aud !== BRAIN_TOKEN_AUDIENCE ||
    typeof orgId !== "string" ||
    !UUID_PATTERN.test(orgId) ||
    typeof principalId !== "string" ||
    !UUID_PATTERN.test(principalId) ||
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    !Number.isInteger(iat) ||
    !Number.isInteger(exp)
  ) {
    return { ok: false, reason: "bad_claims" };
  }

  const lifetime = exp - iat;
  if (lifetime < 1 || lifetime > ACCESS_TOKEN_TTL_SECONDS) {
    return { ok: false, reason: "lifetime_too_long" };
  }

  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (iat > nowSeconds + CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: "not_yet_valid" };
  }
  if (exp <= nowSeconds) {
    return { ok: false, reason: "expired" };
  }

  return {
    ok: true,
    claims: {
      iss: "hivra",
      aud: BRAIN_TOKEN_AUDIENCE,
      orgId: orgId.toLowerCase(),
      principalId: principalId.toLowerCase(),
      iat,
      exp,
    },
  };
}

/** Extracts a bearer token from an Authorization header. */
export function extractBearerBrainToken(authorization: string | null | undefined): string | null {
  if (typeof authorization !== "string") return null;
  const match = authorization.match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1] : null;
}

/** Exact UTF-8 bytes an agent signs to exchange a challenge nonce for a gateway token. */
export function brainTokenChallengeMessage(
  input: Pick<BrainTokenChallengeInput, "orgId" | "principalId" | "nonce">
): Buffer {
  return Buffer.from(
    [
      BRAIN_TOKEN_CHALLENGE_CONTEXT,
      input.orgId.toLowerCase(),
      input.principalId.toLowerCase(),
      input.nonce,
    ].join("\n"),
    "utf8"
  );
}

function decodeBase64UrlFixed(value: unknown, bytes: number): Buffer | null {
  if (typeof value !== "string" || !BASE64URL_PATTERN.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length !== bytes || decoded.toString("base64url") !== value) return null;
  return decoded;
}

/** Verifies an Ed25519 signature over `brainTokenChallengeMessage`, matching `agent-key.ts`. */
export function verifyBrainTokenChallenge(
  input: BrainTokenChallengeInput
): { ok: true } | { ok: false; reason: AgentKeyProofFailure } {
  if (
    !input ||
    typeof input.orgId !== "string" ||
    !UUID_PATTERN.test(input.orgId) ||
    typeof input.principalId !== "string" ||
    !UUID_PATTERN.test(input.principalId) ||
    typeof input.nonce !== "string" ||
    input.nonce.length < 16 ||
    input.nonce.length > 256 ||
    /[\n\r]/.test(input.nonce)
  ) {
    return { ok: false, reason: "malformed_input" };
  }

  const rawKey = decodeBase64UrlFixed(input.publicKey, RAW_ED25519_KEY_BYTES);
  if (!rawKey) return { ok: false, reason: "malformed_public_key" };

  const signature = decodeBase64UrlFixed(input.signature, ED25519_SIGNATURE_BYTES);
  if (!signature) return { ok: false, reason: "malformed_signature" };

  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
      format: "der",
      type: "spki",
    });
    return verify(null, brainTokenChallengeMessage(input), key, signature)
      ? { ok: true }
      : { ok: false, reason: "signature_invalid" };
  } catch {
    return { ok: false, reason: "signature_invalid" };
  }
}
