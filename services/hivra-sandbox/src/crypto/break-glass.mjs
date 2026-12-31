import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";

export const BREAK_GLASS_SCOPES = Object.freeze([
  "logs:read",
  "files:read",
  "exec:bounded",
  "shell:interactive",
  "network:diag",
]);

export const BREAK_GLASS_MIN_TTL_SECONDS = 300;
export const BREAK_GLASS_DEFAULT_TTL_SECONDS = 1800;
export const BREAK_GLASS_MAX_TTL_SECONDS = 14400;
export const BREAK_GLASS_TOKEN_PATTERN = /(?<![A-Za-z0-9])hbg_(?:live|canary)_[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g;

const FRAME_VERSION = 1;
const FLAG_HAS_OWNER_SIG = 0x01;
const ED25519_SIG_BYTES = 64;
const MAX_PAYLOAD_BYTES = 8192;
const CP_SIGN_DOMAIN = Buffer.from("hivra-break-glass-cp-v1\0", "utf8");
const OWNER_SIGN_DOMAIN = Buffer.from("hivra-break-glass-owner-v1\0", "utf8");
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseDurationSeconds(raw) {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`Invalid TTL "${String(raw)}". Use 5m..4h (300s..14400s).`);
    }
    return raw;
  }
  if (typeof raw !== "string") {
    throw new Error(`Invalid TTL "${String(raw)}". Use 5m..4h (300s..14400s).`);
  }
  const text = raw.trim().toLowerCase();
  const match = text.match(/^(\d+)(s|m|h)?$/);
  if (!match) {
    throw new Error(`Invalid TTL "${String(raw)}". Use 5m..4h (300s..14400s).`);
  }
  const value = Number.parseInt(match[1], 10);
  const unit = match[2] || "s";
  const mult = unit === "h" ? 3600 : unit === "m" ? 60 : 1;
  const total = value * mult;
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(total)) {
    throw new Error(`Invalid TTL "${String(raw)}". Use 5m..4h (300s..14400s).`);
  }
  return total;
}

export function validateScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error("At least one break-glass scope is required.");
  }
  const unique = [];
  for (const s of scopes) {
    const scope = String(s || "").trim();
    if (!BREAK_GLASS_SCOPES.includes(scope)) {
      throw new Error(`Invalid scope "${scope}". Allowed: ${BREAK_GLASS_SCOPES.join(", ")}.`);
    }
    if (!unique.includes(scope)) unique.push(scope);
  }
  return unique;
}

function safeText(value) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "[unserializable]";
  }
}

export function hashBreakGlassToken(rawToken) {
  return createHash("sha256").update(typeof rawToken === "string" ? rawToken : "", "utf8").digest("hex");
}

export function redactBreakGlassSecrets(text) {
  return safeText(text).replace(BREAK_GLASS_TOKEN_PATTERN, "[redacted]");
}

const PEM_PRIVATE_BEGIN_RE = /-----BEGIN (?:[A-Z0-9-]{1,24} ){0,4}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_PRIVATE_END_RE = /-----END (?:[A-Z0-9-]{1,24} ){0,4}PRIVATE KEY(?: BLOCK)?-----/g;

function redactPemPrivateKeysLinear(input) {
  if (!input.includes("PRIVATE KEY")) return input;
  PEM_PRIVATE_BEGIN_RE.lastIndex = 0;
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    PEM_PRIVATE_BEGIN_RE.lastIndex = pos;
    const beginMatch = PEM_PRIVATE_BEGIN_RE.exec(input);
    if (!beginMatch) break;
    out += input.slice(pos, beginMatch.index);
    out += "[redacted-private-key]";
    PEM_PRIVATE_END_RE.lastIndex = beginMatch.index + beginMatch[0].length;
    const endMatch = PEM_PRIVATE_END_RE.exec(input);
    if (!endMatch) {
      return out;
    }
    pos = endMatch.index + endMatch[0].length;
  }
  return pos === 0 ? input : out + input.slice(pos);
}

export function redactSecrets(text) {
  return redactPemPrivateKeysLinear(redactBreakGlassSecrets(text))
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [redacted]")
    .replace(/\bPVEAPIToken=[^\s"';]+/gi, "PVEAPIToken=[redacted]")
    .replace(/\bSignature=[0-9a-f]{16,}/gi, "Signature=[redacted]")
    .replace(/(?<![A-Za-z0-9_-])(?:hvk_(?:live|test)|hvu|hwo|dop_v1)_[A-Za-z0-9._-]{8,}(?![A-Za-z0-9_-])/g, "[redacted]")
    .replace(/(?<![A-Za-z0-9_-])ya29\.[A-Za-z0-9._-]{8,}(?![A-Za-z0-9_-])/g, "[redacted]");
}

function buildSigningMessage(domain, env, header, payloadBytes) {
  return Buffer.concat([domain, Buffer.from(`${env}\0`, "utf8"), header, payloadBytes]);
}

/**
 * Mints a signed Ed25519 `hbg_live_` / `hbg_canary_` temporary access token.
 * Wire-compatible with `dashboard/src/lib/security/encrypted-sandboxes/break-glass.ts`
 * (6-byte header + env- and header-bound Ed25519 signatures).
 */
export function mintBreakGlassToken(input) {
  const env = input.environment === "canary" ? "canary" : "live";
  const prefix = env === "canary" ? "hbg_canary_" : "hbg_live_";
  const ttlSeconds = parseDurationSeconds(input.ttlSeconds ?? BREAK_GLASS_DEFAULT_TTL_SECONDS);
  if (ttlSeconds < BREAK_GLASS_MIN_TTL_SECONDS || ttlSeconds > BREAK_GLASS_MAX_TTL_SECONDS) {
    throw new Error(
      `Break-glass TTL must be between ${BREAK_GLASS_MIN_TTL_SECONDS}s and ${BREAK_GLASS_MAX_TTL_SECONDS}s.`,
    );
  }
  const scopes = validateScopes(input.scopes);
  const jti = input.jti || randomUUID();
  const grantId = input.grantId || `bg_${randomUUID().replaceAll("-", "")}`;
  if (!UUID_RE.test(jti)) {
    throw new Error("Invalid jti (UUID required).");
  }
  if (!UUID_RE.test(String(input.targetId || ""))) {
    throw new Error("Invalid targetId (UUID required).");
  }
  if (!SHA256_HEX_RE.test(String(input.guestPubkeySha256 || ""))) {
    throw new Error("Invalid guestPubkeySha256 (64 lowercase hex chars required).");
  }
  const reason = String(input.reason || "").trim();
  if (!reason || reason.length > 500) {
    throw new Error("Reason is required (1..500 chars).");
  }
  const granteeLabel = String(input.grantee?.label || "").trim();
  if (!granteeLabel || granteeLabel.length > 120) {
    throw new Error("Grantee label is required (1..120 chars).");
  }

  const nowSec = Number.isInteger(input.nowSeconds) ? input.nowSeconds : Math.floor(Date.now() / 1000);
  const hasOwnerSig = Boolean(input.ownerPrivateKeyPem);
  const payload = {
    ver: 1,
    jti,
    grantId,
    kind: "break_glass",
    tenantId: String(input.tenantId || "owner"),
    targetType: input.targetType === "computer" ? "computer" : "sandbox",
    targetId: String(input.targetId),
    guestPubkeySha256: String(input.guestPubkeySha256).toLowerCase(),
    grantee: {
      type: input.grantee?.type || "hivra_support",
      label: granteeLabel,
      actorId: String(input.grantee?.actorId || "support"),
    },
    scopes,
    reason,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + ttlSeconds,
    maxConcurrentSessions: Math.max(1, Math.min(4, Number(input.maxConcurrentSessions || 1))),
    requireSessionRecording: input.requireSessionRecording !== false,
    signerMode: hasOwnerSig ? "owner_key_and_cp" : "cp_signed",
  };

  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  if (payloadBytes.length > MAX_PAYLOAD_BYTES) {
    throw new Error("Break-glass payload exceeds maximum size.");
  }

  const header = Buffer.alloc(6);
  header.writeUInt8(FRAME_VERSION, 0);
  header.writeUInt8(hasOwnerSig ? FLAG_HAS_OWNER_SIG : 0, 1);
  header.writeUInt32BE(payloadBytes.length, 2);

  const cpKey = createPrivateKey(input.controlPlanePrivateKeyPem);
  if (cpKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Control plane signing key must be Ed25519.");
  }
  const cpSig = cryptoSign(null, buildSigningMessage(CP_SIGN_DOMAIN, env, header, payloadBytes), cpKey);

  const parts = [header, payloadBytes, cpSig];
  if (hasOwnerSig) {
    const ownerKey = createPrivateKey(input.ownerPrivateKeyPem);
    if (ownerKey.asymmetricKeyType !== "ed25519") {
      throw new Error("Owner signing key must be Ed25519.");
    }
    const ownerSig = cryptoSign(null, buildSigningMessage(OWNER_SIGN_DOMAIN, env, header, payloadBytes), ownerKey);
    parts.push(ownerSig);
  }

  const token = `${prefix}${Buffer.concat(parts).toString("base64url")}`;
  return {
    token,
    tokenSha256: hashBreakGlassToken(token),
    payload,
  };
}

/**
 * Verifies a break-glass token fail-closed against expected environment, instance,
 * guest pubkey, required scope, time bounds, revocation list, and Ed25519 signatures.
 */
export function verifyBreakGlassToken(rawToken, options = {}) {
  if (typeof rawToken !== "string") {
    return { valid: false, reason: "invalid_prefix", payload: null };
  }
  const token = rawToken.trim();
  let env = null;
  let encoded = null;
  if (token.startsWith("hbg_live_")) {
    env = "live";
    encoded = token.slice("hbg_live_".length);
  } else if (token.startsWith("hbg_canary_")) {
    env = "canary";
    encoded = token.slice("hbg_canary_".length);
  } else {
    return { valid: false, reason: "invalid_prefix", payload: null };
  }

  if (options.expectedEnvironment && env !== options.expectedEnvironment) {
    return { valid: false, reason: "environment_mismatch", payload: null };
  }
  if (!/^[A-Za-z0-9_-]{32,}$/.test(encoded)) {
    return { valid: false, reason: "malformed_encoding", payload: null };
  }
  const frame = Buffer.from(encoded, "base64url");
  if (frame.toString("base64url") !== encoded) {
    return { valid: false, reason: "non_canonical_encoding", payload: null };
  }
  if (frame.length < 6 + ED25519_SIG_BYTES) {
    return { valid: false, reason: "truncated_frame", payload: null };
  }
  const header = frame.subarray(0, 6);
  if (header.readUInt8(0) !== FRAME_VERSION) {
    return { valid: false, reason: "unsupported_version", payload: null };
  }
  const flags = header.readUInt8(1);
  if ((flags & ~FLAG_HAS_OWNER_SIG) !== 0) {
    return { valid: false, reason: "unsupported_flags", payload: null };
  }
  const hasOwnerSig = (flags & FLAG_HAS_OWNER_SIG) !== 0;
  const payloadLen = header.readUInt32BE(2);
  const expectedLen = 6 + payloadLen + ED25519_SIG_BYTES + (hasOwnerSig ? ED25519_SIG_BYTES : 0);
  if (payloadLen === 0 || payloadLen > MAX_PAYLOAD_BYTES || frame.length !== expectedLen) {
    return { valid: false, reason: "invalid_frame_length", payload: null };
  }

  const payloadBytes = frame.subarray(6, 6 + payloadLen);
  const cpSig = frame.subarray(6 + payloadLen, 6 + payloadLen + ED25519_SIG_BYTES);
  const ownerSig = hasOwnerSig
    ? frame.subarray(6 + payloadLen + ED25519_SIG_BYTES, expectedLen)
    : null;

  // Verify control plane Ed25519 signature over domain + env + header + payloadBytes first
  try {
    if (typeof options.controlPlanePublicKeyPem !== "string" || /PRIVATE KEY/.test(options.controlPlanePublicKeyPem)) {
      return { valid: false, reason: "invalid_cp_signature", payload: null };
    }
    const cpPub = createPublicKey(options.controlPlanePublicKeyPem);
    if (
      cpPub.asymmetricKeyType !== "ed25519" ||
      !cryptoVerify(null, buildSigningMessage(CP_SIGN_DOMAIN, env, header, payloadBytes), cpPub, cpSig)
    ) {
      return { valid: false, reason: "invalid_cp_signature", payload: null };
    }
  } catch {
    return { valid: false, reason: "invalid_cp_signature", payload: null };
  }

  let payload;
  try {
    payload = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return { valid: false, reason: "invalid_payload_json", payload: null };
  }
  if (!payload || payload.ver !== 1 || payload.kind !== "break_glass" || !UUID_RE.test(String(payload.jti || ""))) {
    return { valid: false, reason: "invalid_payload_kind", payload: null };
  }
  if (payload.signerMode === "owner_key_and_cp" && !hasOwnerSig) {
    return { valid: false, reason: "missing_owner_signature", payload: null };
  }
  if (payload.signerMode === "cp_signed" && hasOwnerSig) {
    return { valid: false, reason: "unexpected_owner_signature", payload: null };
  }

  // Strict Owner-Key mode check (also fail closed if token carries owner sig but no pinned key was supplied)
  const mustVerifyOwner = Boolean(options.requireOwnerSignature || options.ownerPublicKeyPem || hasOwnerSig);
  if (mustVerifyOwner) {
    if (!options.ownerPublicKeyPem || !hasOwnerSig || !ownerSig || payload.signerMode !== "owner_key_and_cp") {
      return { valid: false, reason: "missing_owner_signature", payload: null };
    }
    try {
      if (typeof options.ownerPublicKeyPem !== "string" || /PRIVATE KEY/.test(options.ownerPublicKeyPem)) {
        return { valid: false, reason: "invalid_owner_signature", payload: null };
      }
      const ownerPub = createPublicKey(options.ownerPublicKeyPem);
      if (
        ownerPub.asymmetricKeyType !== "ed25519" ||
        !cryptoVerify(null, buildSigningMessage(OWNER_SIGN_DOMAIN, env, header, payloadBytes), ownerPub, ownerSig)
      ) {
        return { valid: false, reason: "invalid_owner_signature", payload: null };
      }
    } catch {
      return { valid: false, reason: "invalid_owner_signature", payload: null };
    }
  }

  // Check revocation list
  if (options.revokedJtis && options.revokedJtis.has(payload.jti)) {
    return { valid: false, reason: "grant_revoked", payload };
  }

  // Check target instance, tenant, & guest public key binding
  if (options.expectedTargetId && payload.targetId !== options.expectedTargetId) {
    return { valid: false, reason: "target_mismatch", payload };
  }
  if (options.expectedTenantId && payload.tenantId !== options.expectedTenantId) {
    return { valid: false, reason: "tenant_mismatch", payload };
  }
  if (
    options.expectedGuestPubkeySha256 &&
    payload.guestPubkeySha256 !== options.expectedGuestPubkeySha256.toLowerCase()
  ) {
    return { valid: false, reason: "guest_key_mismatch", payload };
  }

  // Check TTL ceiling and validity window
  const nowSec = Number.isInteger(options.nowSeconds) ? options.nowSeconds : Math.floor(Date.now() / 1000);
  if (
    !Number.isInteger(payload.iat) ||
    !Number.isInteger(payload.nbf) ||
    !Number.isInteger(payload.exp) ||
    payload.exp - payload.nbf > BREAK_GLASS_MAX_TTL_SECONDS ||
    payload.exp - payload.nbf < BREAK_GLASS_MIN_TTL_SECONDS ||
    payload.nbf < payload.iat ||
    payload.nbf > payload.iat + 300
  ) {
    return { valid: false, reason: "invalid_ttl", payload };
  }
  if (nowSec < payload.nbf) {
    return { valid: false, reason: "token_not_yet_valid", payload };
  }
  if (nowSec >= payload.exp) {
    return { valid: false, reason: "grant_expired", payload };
  }

  // Validate closed scope enum & required scope
  if (
    !Array.isArray(payload.scopes) ||
    payload.scopes.length === 0 ||
    !payload.scopes.every((s) => BREAK_GLASS_SCOPES.includes(s))
  ) {
    return { valid: false, reason: "invalid_scope", payload };
  }
  if (options.requiredScope && !payload.scopes.includes(options.requiredScope)) {
    return { valid: false, reason: "scope_denied", payload };
  }

  return { valid: true, reason: null, payload };
}
