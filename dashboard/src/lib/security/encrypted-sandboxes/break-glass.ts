import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import {
  BREAK_GLASS_GRANTEE_TYPES,
  BREAK_GLASS_MAX_TTL_SECONDS,
  BREAK_GLASS_MIN_TTL_SECONDS,
  BREAK_GLASS_SIGNER_MODES,
  isBreakGlassScope,
  type BreakGlassGranteeType,
  type BreakGlassScope,
  type BreakGlassSignerMode,
} from "./types";

export const BREAK_GLASS_TOKEN_PATTERN = /\bhbg_(?:live|canary)_[A-Za-z0-9_-]{32,}\b/;
export const BREAK_GLASS_TOKEN_PREFIXES = {
  live: "hbg_live_",
  canary: "hbg_canary_",
} as const;
export type BreakGlassTokenEnvironment = keyof typeof BREAK_GLASS_TOKEN_PREFIXES;

const FRAME_VERSION = 1;
const FLAG_HAS_OWNER_SIG = 0x01;
const ED25519_SIG_BYTES = 64;
const MAX_PAYLOAD_BYTES = 8_192;
const CP_SIGN_DOMAIN = Buffer.from("hivra-break-glass-cp-v1\0", "utf8");
const OWNER_SIGN_DOMAIN = Buffer.from("hivra-break-glass-owner-v1\0", "utf8");
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface BreakGlassTokenPayload {
  ver: 1;
  jti: string;
  grantId: string;
  kind: "break_glass";
  tenantId: string;
  targetType: "computer" | "sandbox";
  targetId: string;
  guestPubkeySha256: string;
  grantee: {
    type: BreakGlassGranteeType;
    label: string;
    actorId: string;
  };
  scopes: BreakGlassScope[];
  reason: string;
  iat: number;
  nbf: number;
  exp: number;
  maxConcurrentSessions: number;
  requireSessionRecording: boolean;
  signerMode: BreakGlassSignerMode;
}

export interface MintBreakGlassTokenInput {
  environment: BreakGlassTokenEnvironment;
  grantId?: string;
  jti?: string;
  tenantId: string;
  targetType: "computer" | "sandbox";
  targetId: string;
  guestPubkeySha256: string;
  grantee: {
    type: BreakGlassGranteeType;
    label: string;
    actorId: string;
  };
  scopes: readonly BreakGlassScope[];
  reason: string;
  ttlSeconds: number;
  maxConcurrentSessions?: number;
  requireSessionRecording?: boolean;
  controlPlanePrivateKeyPem: string;
  ownerPrivateKeyPem?: string;
  ownerPublicKeyPem?: string;
  ownerSignatureBase64Url?: string;
  nowSeconds?: number;
}

export interface BuildBreakGlassOwnerSigningDataInput {
  environment: BreakGlassTokenEnvironment;
  grantId: string;
  jti: string;
  tenantId: string;
  targetType: "computer" | "sandbox";
  targetId: string;
  guestPubkeySha256: string;
  grantee: {
    type: BreakGlassGranteeType;
    label: string;
    actorId: string;
  };
  scopes: readonly BreakGlassScope[];
  reason: string;
  ttlSeconds: number;
  maxConcurrentSessions?: number;
  requireSessionRecording?: boolean;
  nowSeconds: number;
}

export interface BreakGlassOwnerSigningData {
  payload: BreakGlassTokenPayload;
  header: Buffer;
  payloadBytes: Buffer;
  signingMessage: Buffer;
}

export interface MintedBreakGlassToken {
  token: string;
  tokenSha256: string;
  ownerKeySigSha256: string | null;
  payload: BreakGlassTokenPayload;
}

export type BreakGlassVerificationErrorCode =
  | "invalid_format"
  | "environment_mismatch"
  | "invalid_signature"
  | "owner_signature_required"
  | "expired"
  | "not_yet_valid"
  | "revoked"
  | "wrong_target"
  | "wrong_tenant"
  | "wrong_guest"
  | "scope_denied"
  | "invalid_payload";

export type BreakGlassVerificationResult =
  | {
      ok: true;
      payload: BreakGlassTokenPayload;
      tokenSha256: string;
      ownerSigned: boolean;
    }
  | {
      ok: false;
      code: BreakGlassVerificationErrorCode;
      message: string;
    };

export interface VerifyBreakGlassTokenInput {
  token: string;
  expectedEnvironment?: BreakGlassTokenEnvironment;
  controlPlanePublicKeyPem: string;
  ownerPublicKeyPem?: string | null;
  requireOwnerSignature?: boolean;
  expectedTargetId: string;
  expectedTenantId?: string;
  expectedGuestPubkeySha256: string;
  requiredScope?: BreakGlassScope;
  revokedJtis?: ReadonlySet<string>;
  nowSeconds?: number;
  clockSkewSeconds?: number;
}

export function hashBreakGlassToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function computeEd25519PublicKeySha256(publicKeyPem: string): string {
  const pub = createPublicKey(publicKeyPem);
  if (pub.asymmetricKeyType !== "ed25519") {
    throw new Error("Expected an Ed25519 public key.");
  }
  const der = pub.export({ type: "spki", format: "der" }) as Buffer;
  return createHash("sha256").update(der).digest("hex");
}

function validateAndNormalizePayload(raw: unknown): BreakGlassTokenPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (p.ver !== 1 || p.kind !== "break_glass") return null;
  if (typeof p.jti !== "string" || !UUID_PATTERN.test(p.jti)) return null;
  if (typeof p.grantId !== "string" || p.grantId.length < 4 || p.grantId.length > 80) return null;
  if (typeof p.tenantId !== "string" || !p.tenantId.trim() || p.tenantId.length > 128) return null;
  if (p.targetType !== "computer" && p.targetType !== "sandbox") return null;
  if (typeof p.targetId !== "string" || !UUID_PATTERN.test(p.targetId)) return null;
  if (typeof p.guestPubkeySha256 !== "string" || !SHA256_HEX_PATTERN.test(p.guestPubkeySha256)) return null;

  const grantee = p.grantee as Record<string, unknown> | undefined;
  if (!grantee || typeof grantee !== "object") return null;
  if (
    typeof grantee.type !== "string" ||
    !(BREAK_GLASS_GRANTEE_TYPES as readonly string[]).includes(grantee.type)
  ) {
    return null;
  }
  if (typeof grantee.label !== "string" || !grantee.label.trim() || grantee.label.length > 120) return null;
  if (typeof grantee.actorId !== "string" || !grantee.actorId.trim() || grantee.actorId.length > 128) return null;

  if (!Array.isArray(p.scopes) || p.scopes.length === 0 || p.scopes.length > 5) return null;
  const scopes: BreakGlassScope[] = [];
  for (const s of p.scopes) {
    if (!isBreakGlassScope(s)) return null;
    if (!scopes.includes(s)) scopes.push(s);
  }
  if (typeof p.reason !== "string" || !p.reason.trim() || p.reason.length > 500) return null;

  if (
    typeof p.iat !== "number" ||
    typeof p.nbf !== "number" ||
    typeof p.exp !== "number" ||
    !Number.isInteger(p.iat) ||
    !Number.isInteger(p.nbf) ||
    !Number.isInteger(p.exp)
  ) {
    return null;
  }
  const ttl = p.exp - p.nbf;
  if (ttl < BREAK_GLASS_MIN_TTL_SECONDS || ttl > BREAK_GLASS_MAX_TTL_SECONDS) return null;
  if (p.nbf < p.iat - 60 || p.nbf > p.iat + 300) return null;

  if (
    typeof p.maxConcurrentSessions !== "number" ||
    !Number.isInteger(p.maxConcurrentSessions) ||
    p.maxConcurrentSessions < 1 ||
    p.maxConcurrentSessions > 4
  ) {
    return null;
  }
  if (typeof p.requireSessionRecording !== "boolean") return null;
  if (
    typeof p.signerMode !== "string" ||
    !(BREAK_GLASS_SIGNER_MODES as readonly string[]).includes(p.signerMode)
  ) {
    return null;
  }

  return {
    ver: 1,
    jti: p.jti,
    grantId: p.grantId,
    kind: "break_glass",
    tenantId: p.tenantId,
    targetType: p.targetType,
    targetId: p.targetId,
    guestPubkeySha256: p.guestPubkeySha256,
    grantee: {
      type: grantee.type as BreakGlassGranteeType,
      label: grantee.label,
      actorId: grantee.actorId,
    },
    scopes,
    reason: p.reason,
    iat: p.iat,
    nbf: p.nbf,
    exp: p.exp,
    maxConcurrentSessions: p.maxConcurrentSessions,
    requireSessionRecording: p.requireSessionRecording,
    signerMode: p.signerMode as BreakGlassSignerMode,
  };
}

function buildSigningMessage(
  domain: Buffer,
  env: BreakGlassTokenEnvironment,
  header: Buffer,
  payloadBytes: Buffer,
): Buffer {
  return Buffer.concat([domain, Buffer.from(`${env}\0`, "utf8"), header, payloadBytes]);
}

function buildNormalizedBreakGlassFrame(input: {
  grantId: string;
  jti: string;
  tenantId: string;
  targetType: "computer" | "sandbox";
  targetId: string;
  guestPubkeySha256: string;
  grantee: {
    type: BreakGlassGranteeType;
    label: string;
    actorId: string;
  };
  scopes: readonly BreakGlassScope[];
  reason: string;
  ttlSeconds: number;
  maxConcurrentSessions?: number;
  requireSessionRecording?: boolean;
  nowSeconds: number;
  hasOwnerSig: boolean;
}): {
  payload: BreakGlassTokenPayload;
  payloadBytes: Buffer;
  header: Buffer;
} {
  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds < BREAK_GLASS_MIN_TTL_SECONDS ||
    input.ttlSeconds > BREAK_GLASS_MAX_TTL_SECONDS
  ) {
    throw new Error(
      `Break-glass TTL must be between ${BREAK_GLASS_MIN_TTL_SECONDS} and ${BREAK_GLASS_MAX_TTL_SECONDS} seconds.`,
    );
  }
  if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
    throw new Error("At least one valid break-glass scope is required.");
  }
  const uniqueScopes: BreakGlassScope[] = [];
  for (const scope of input.scopes) {
    if (!isBreakGlassScope(scope)) {
      throw new Error(`Invalid break-glass scope: ${String(scope)}`);
    }
    if (!uniqueScopes.includes(scope)) uniqueScopes.push(scope);
  }

  const signerMode: BreakGlassSignerMode = input.hasOwnerSig ? "owner_key_and_cp" : "cp_signed";
  const candidate: BreakGlassTokenPayload = {
    ver: 1,
    jti: input.jti,
    grantId: input.grantId,
    kind: "break_glass",
    tenantId: input.tenantId.trim(),
    targetType: input.targetType,
    targetId: input.targetId.trim(),
    guestPubkeySha256: input.guestPubkeySha256.trim().toLowerCase(),
    grantee: {
      type: input.grantee.type,
      label: input.grantee.label.trim(),
      actorId: input.grantee.actorId.trim(),
    },
    scopes: uniqueScopes,
    reason: input.reason.trim(),
    iat: input.nowSeconds,
    nbf: input.nowSeconds,
    exp: input.nowSeconds + input.ttlSeconds,
    maxConcurrentSessions: input.maxConcurrentSessions ?? 1,
    requireSessionRecording: input.requireSessionRecording ?? true,
    signerMode,
  };

  const payload = validateAndNormalizePayload(candidate);
  if (!payload) {
    throw new Error("Invalid break-glass token payload.");
  }

  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  if (payloadBytes.length > MAX_PAYLOAD_BYTES) {
    throw new Error("Break-glass token payload exceeds maximum size.");
  }

  const header = Buffer.alloc(6);
  header.writeUInt8(FRAME_VERSION, 0);
  header.writeUInt8(input.hasOwnerSig ? FLAG_HAS_OWNER_SIG : 0, 1);
  header.writeUInt32BE(payloadBytes.length, 2);

  return { payload, payloadBytes, header };
}

export function buildBreakGlassOwnerSigningData(
  input: BuildBreakGlassOwnerSigningDataInput,
): BreakGlassOwnerSigningData {
  const { payload, payloadBytes, header } = buildNormalizedBreakGlassFrame({
    ...input,
    hasOwnerSig: true,
  });
  return {
    payload,
    header,
    payloadBytes,
    signingMessage: buildSigningMessage(OWNER_SIGN_DOMAIN, input.environment, header, payloadBytes),
  };
}

export function signBreakGlassTokenAsOwner(
  input: BuildBreakGlassOwnerSigningDataInput,
  ownerPrivateKeyPem: string,
): { ownerTokenSignatureBase64Url: string; payload: BreakGlassTokenPayload } {
  const ownerKey = createPrivateKey(ownerPrivateKeyPem);
  if (ownerKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Owner signing key must be Ed25519.");
  }
  const { payload, signingMessage } = buildBreakGlassOwnerSigningData(input);
  const ownerSig = cryptoSign(null, signingMessage, ownerKey);
  return {
    ownerTokenSignatureBase64Url: ownerSig.toString("base64url"),
    payload,
  };
}

export function mintBreakGlassToken(input: MintBreakGlassTokenInput): MintedBreakGlassToken {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const jti = input.jti ?? randomUUID();
  const grantId = input.grantId ?? randomUUID();
  const hasOwnerSig = Boolean(input.ownerPrivateKeyPem || input.ownerSignatureBase64Url);

  const { payload, payloadBytes, header } = buildNormalizedBreakGlassFrame({
    grantId,
    jti,
    tenantId: input.tenantId,
    targetType: input.targetType,
    targetId: input.targetId,
    guestPubkeySha256: input.guestPubkeySha256,
    grantee: input.grantee,
    scopes: input.scopes,
    reason: input.reason,
    ttlSeconds: input.ttlSeconds,
    maxConcurrentSessions: input.maxConcurrentSessions,
    requireSessionRecording: input.requireSessionRecording,
    nowSeconds: now,
    hasOwnerSig,
  });

  const cpKey = createPrivateKey(input.controlPlanePrivateKeyPem);
  if (cpKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Control-plane signing key must be Ed25519.");
  }
  const cpSig = cryptoSign(
    null,
    buildSigningMessage(CP_SIGN_DOMAIN, input.environment, header, payloadBytes),
    cpKey,
  );

  let ownerSig: Buffer | null = null;
  if (input.ownerPrivateKeyPem) {
    const ownerKey = createPrivateKey(input.ownerPrivateKeyPem);
    if (ownerKey.asymmetricKeyType !== "ed25519") {
      throw new Error("Owner signing key must be Ed25519.");
    }
    ownerSig = cryptoSign(
      null,
      buildSigningMessage(OWNER_SIGN_DOMAIN, input.environment, header, payloadBytes),
      ownerKey,
    );
  } else if (input.ownerSignatureBase64Url) {
    if (!input.ownerPublicKeyPem) {
      throw new Error("Owner public key is required to verify pre-signed owner token signature.");
    }
    const ownerPub = createPublicKey(input.ownerPublicKeyPem);
    if (ownerPub.asymmetricKeyType !== "ed25519") {
      throw new Error("Owner public key must be Ed25519.");
    }
    const decodedSig = Buffer.from(input.ownerSignatureBase64Url, "base64url");
    if (
      decodedSig.length !== ED25519_SIG_BYTES ||
      decodedSig.toString("base64url") !== input.ownerSignatureBase64Url
    ) {
      throw new Error("Malformed owner token signature.");
    }
    const ownerMessage = buildSigningMessage(OWNER_SIGN_DOMAIN, input.environment, header, payloadBytes);
    if (!cryptoVerify(null, ownerMessage, ownerPub, decodedSig)) {
      throw new Error("Owner token signature verification failed.");
    }
    ownerSig = decodedSig;
  }

  const frame = ownerSig
    ? Buffer.concat([header, payloadBytes, cpSig, ownerSig])
    : Buffer.concat([header, payloadBytes, cpSig]);
  const token = `${BREAK_GLASS_TOKEN_PREFIXES[input.environment]}${frame.toString("base64url")}`;

  return {
    token,
    tokenSha256: hashBreakGlassToken(token),
    ownerKeySigSha256: ownerSig ? createHash("sha256").update(ownerSig).digest("hex") : null,
    payload,
  };
}

export function verifyBreakGlassToken(input: VerifyBreakGlassTokenInput): BreakGlassVerificationResult {
  const raw = String(input.token ?? "").trim();
  let env: BreakGlassTokenEnvironment;
  let body: string;
  if (raw.startsWith(BREAK_GLASS_TOKEN_PREFIXES.live)) {
    env = "live";
    body = raw.slice(BREAK_GLASS_TOKEN_PREFIXES.live.length);
  } else if (raw.startsWith(BREAK_GLASS_TOKEN_PREFIXES.canary)) {
    env = "canary";
    body = raw.slice(BREAK_GLASS_TOKEN_PREFIXES.canary.length);
  } else {
    return { ok: false, code: "invalid_format", message: "Unrecognized break-glass token prefix." };
  }

  if (input.expectedEnvironment && env !== input.expectedEnvironment) {
    return { ok: false, code: "environment_mismatch", message: "Break-glass token environment mismatch." };
  }
  if (!/^[A-Za-z0-9_-]{32,}$/.test(body)) {
    return { ok: false, code: "invalid_format", message: "Malformed break-glass token encoding." };
  }

  let frame: Buffer;
  try {
    frame = Buffer.from(body, "base64url");
  } catch {
    return { ok: false, code: "invalid_format", message: "Failed to decode break-glass token." };
  }
  if (frame.toString("base64url") !== body) {
    return { ok: false, code: "invalid_format", message: "Non-canonical break-glass token encoding." };
  }
  if (frame.length < 6 + ED25519_SIG_BYTES) {
    return { ok: false, code: "invalid_format", message: "Truncated break-glass token frame." };
  }

  const header = frame.subarray(0, 6);
  const version = header.readUInt8(0);
  const flags = header.readUInt8(1);
  const payloadLen = header.readUInt32BE(2);
  if (version !== FRAME_VERSION || (flags & ~FLAG_HAS_OWNER_SIG) !== 0) {
    return { ok: false, code: "invalid_format", message: "Unsupported break-glass token frame header." };
  }
  if (payloadLen === 0 || payloadLen > MAX_PAYLOAD_BYTES) {
    return { ok: false, code: "invalid_format", message: "Invalid break-glass token payload size." };
  }

  const hasOwnerSig = (flags & FLAG_HAS_OWNER_SIG) !== 0;
  const expectedLen = 6 + payloadLen + ED25519_SIG_BYTES + (hasOwnerSig ? ED25519_SIG_BYTES : 0);
  if (frame.length !== expectedLen) {
    return { ok: false, code: "invalid_format", message: "Break-glass token frame length mismatch." };
  }

  const payloadBytes = frame.subarray(6, 6 + payloadLen);
  const cpSig = frame.subarray(6 + payloadLen, 6 + payloadLen + ED25519_SIG_BYTES);
  const ownerSig = hasOwnerSig
    ? frame.subarray(6 + payloadLen + ED25519_SIG_BYTES, expectedLen)
    : null;

  let cpPub;
  try {
    cpPub = createPublicKey(input.controlPlanePublicKeyPem);
  } catch {
    return { ok: false, code: "invalid_signature", message: "Invalid control-plane public key." };
  }
  if (
    cpPub.asymmetricKeyType !== "ed25519" ||
    !cryptoVerify(null, buildSigningMessage(CP_SIGN_DOMAIN, env, header, payloadBytes), cpPub, cpSig)
  ) {
    return { ok: false, code: "invalid_signature", message: "Control-plane signature verification failed." };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return { ok: false, code: "invalid_payload", message: "Break-glass token payload is not valid JSON." };
  }
  const payload = validateAndNormalizePayload(parsedRaw);
  if (!payload) {
    return { ok: false, code: "invalid_payload", message: "Break-glass token payload failed validation." };
  }

  if (payload.signerMode === "owner_key_and_cp" && !hasOwnerSig) {
    return { ok: false, code: "owner_signature_required", message: "Owner signature missing from dual-signed token." };
  }
  if (payload.signerMode === "cp_signed" && hasOwnerSig) {
    return { ok: false, code: "invalid_payload", message: "Unexpected owner signature on control-plane-only token." };
  }

  const mustVerifyOwner = Boolean(input.requireOwnerSignature || input.ownerPublicKeyPem || hasOwnerSig);
  let ownerSigned = false;
  if (mustVerifyOwner) {
    if (!input.ownerPublicKeyPem || !ownerSig) {
      return {
        ok: false,
        code: "owner_signature_required",
        message: "Strict Owner-Key Mode requires a valid owner signature and pinned owner public key.",
      };
    }
    let ownerPub;
    try {
      ownerPub = createPublicKey(input.ownerPublicKeyPem);
    } catch {
      return { ok: false, code: "invalid_signature", message: "Invalid pinned owner public key." };
    }
    if (
      ownerPub.asymmetricKeyType !== "ed25519" ||
      !cryptoVerify(null, buildSigningMessage(OWNER_SIGN_DOMAIN, env, header, payloadBytes), ownerPub, ownerSig)
    ) {
      return { ok: false, code: "invalid_signature", message: "Owner signature verification failed." };
    }
    ownerSigned = true;
  }

  if (input.revokedJtis?.has(payload.jti)) {
    return { ok: false, code: "revoked", message: "Break-glass token has been revoked." };
  }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = input.clockSkewSeconds ?? 15;
  if (now + skew < payload.nbf) {
    return { ok: false, code: "not_yet_valid", message: "Break-glass token is not yet valid." };
  }
  if (now - skew >= payload.exp) {
    return { ok: false, code: "expired", message: "Break-glass token has expired." };
  }

  if (payload.targetId !== input.expectedTargetId) {
    return { ok: false, code: "wrong_target", message: "Break-glass token is bound to a different instance." };
  }
  if (input.expectedTenantId && payload.tenantId !== input.expectedTenantId) {
    return { ok: false, code: "wrong_tenant", message: "Break-glass token is bound to a different tenant." };
  }
  if (payload.guestPubkeySha256 !== input.expectedGuestPubkeySha256.toLowerCase()) {
    return { ok: false, code: "wrong_guest", message: "Break-glass token guest identity fingerprint mismatch." };
  }
  if (input.requiredScope && !payload.scopes.includes(input.requiredScope)) {
    return {
      ok: false,
      code: "scope_denied",
      message: `Break-glass token does not include required scope ${input.requiredScope}.`,
    };
  }

  return {
    ok: true,
    payload,
    tokenSha256: hashBreakGlassToken(raw),
    ownerSigned,
  };
}
