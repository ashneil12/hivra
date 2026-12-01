import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";

import {
  BRAIN_TOKEN_AUDIENCE,
  BRAIN_TOKEN_CHALLENGE_CONTEXT,
  BRAIN_TOKEN_KEY_ENV,
  BRAIN_TOKEN_PREFIX,
  brainTokenChallengeMessage,
  extractBearerBrainToken,
  issueBrainAccessToken,
  loadBrainTokenKey,
  verifyBrainAccessToken,
  verifyBrainTokenChallenge,
} from "../brain-token";
import { ACCESS_TOKEN_TTL_SECONDS } from "../types";
import { ALICE, ORG } from "./fixtures";

const VALID_HEX_KEY = randomBytes(32).toString("hex");
const VALID_B64URL_KEY = randomBytes(32).toString("base64url");
const OTHER_KEY = randomBytes(32).toString("hex");
const ED25519_SPKI_PREFIX_LEN = 12;

function makeAgentKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPub = spki.subarray(ED25519_SPKI_PREFIX_LEN).toString("base64url");
  return { rawPub, privateKey };
}

describe("brain-token", () => {
  describe("loadBrainTokenKey", () => {
    it("loads hex, base64url, and raw UTF-8 keys >= 32 bytes", () => {
      expect(loadBrainTokenKey({ [BRAIN_TOKEN_KEY_ENV]: VALID_HEX_KEY })).toHaveLength(32);
      expect(loadBrainTokenKey({ [BRAIN_TOKEN_KEY_ENV]: VALID_B64URL_KEY })).toHaveLength(32);
      const rawUtf8 = "this-is-a-32-plus-byte-raw-utf8-key!!";
      expect(loadBrainTokenKey({ [BRAIN_TOKEN_KEY_ENV]: rawUtf8 }).toString("utf8")).toBe(rawUtf8);
    });

    it("fails closed when HIVRA_BRAIN_TOKEN_KEY is missing or too short", () => {
      expect(() => loadBrainTokenKey({})).toThrow(/not configured/i);
      expect(() => loadBrainTokenKey({ [BRAIN_TOKEN_KEY_ENV]: "   " })).toThrow(/not configured/i);
      expect(() => loadBrainTokenKey({ [BRAIN_TOKEN_KEY_ENV]: "short-key" })).toThrow(/at least 32 bytes/i);
    });

    it("refuses equality with ENCRYPTION_KEY or ENCRYPTION_KEY_LEGACY (raw or re-encoded)", () => {
      expect(() =>
        loadBrainTokenKey({
          [BRAIN_TOKEN_KEY_ENV]: VALID_HEX_KEY,
          ENCRYPTION_KEY: VALID_HEX_KEY,
        })
      ).toThrow(/must not equal ENCRYPTION_KEY/i);

      expect(() =>
        loadBrainTokenKey({
          [BRAIN_TOKEN_KEY_ENV]: VALID_HEX_KEY,
          ENCRYPTION_KEY_LEGACY: VALID_HEX_KEY,
        })
      ).toThrow(/must not equal ENCRYPTION_KEY_LEGACY/i);

      // Re-encoded copy of the exact same 32 bytes (hex vs base64url) must also be refused.
      const sameBytesAsB64Url = Buffer.from(VALID_HEX_KEY, "hex").toString("base64url");
      expect(() =>
        loadBrainTokenKey({
          [BRAIN_TOKEN_KEY_ENV]: sameBytesAsB64Url,
          ENCRYPTION_KEY: VALID_HEX_KEY,
        })
      ).toThrow(/must not equal ENCRYPTION_KEY/i);
    });
  });

  describe("issueBrainAccessToken & verifyBrainAccessToken", () => {
    const env = { [BRAIN_TOKEN_KEY_ENV]: VALID_HEX_KEY, ENCRYPTION_KEY: OTHER_KEY };
    const now = new Date("2026-12-01T12:00:00Z");

    it("issues and verifies a valid audience-bound token", () => {
      const token = issueBrainAccessToken({ orgId: ORG, principalId: ALICE, ttlSeconds: 900, now }, env);
      expect(token).toMatch(new RegExp(`^${BRAIN_TOKEN_PREFIX}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`));

      const result = verifyBrainAccessToken(token, { now: new Date("2026-12-01T12:10:00Z"), env });
      expect(result).toEqual({
        ok: true,
        claims: {
          iss: "hivra",
          aud: BRAIN_TOKEN_AUDIENCE,
          orgId: ORG,
          principalId: ALICE,
          iat: Math.floor(now.getTime() / 1000),
          exp: Math.floor(now.getTime() / 1000) + 900,
        },
      });
    });

    it("enforces max TTL <= ACCESS_TOKEN_TTL_SECONDS (3600)", () => {
      expect(() =>
        issueBrainAccessToken({ orgId: ORG, principalId: ALICE, ttlSeconds: ACCESS_TOKEN_TTL_SECONDS + 1, now }, env)
      ).toThrow(/ttlSeconds/);
      expect(() =>
        issueBrainAccessToken({ orgId: ORG, principalId: ALICE, ttlSeconds: 0, now }, env)
      ).toThrow(/ttlSeconds/);
    });

    it("rejects expired, not-yet-valid, tampered, wrong-key, wrong-audience, and unconfigured-key tokens", () => {
      const token = issueBrainAccessToken({ orgId: ORG, principalId: ALICE, ttlSeconds: 60, now }, env);

      expect(verifyBrainAccessToken(token, { now: new Date("2026-12-01T12:01:00Z"), env })).toEqual({
        ok: false,
        reason: "expired",
      });
      expect(verifyBrainAccessToken(token, { now: new Date("2026-12-01T11:58:00Z"), env })).toEqual({
        ok: false,
        reason: "not_yet_valid",
      });

      const [prefix, payload, sig] = token.split(".");
      const tamperedPayload = Buffer.from(
        JSON.stringify({
          iss: "hivra",
          aud: BRAIN_TOKEN_AUDIENCE,
          orgId: ORG,
          principalId: ALICE,
          iat: Math.floor(now.getTime() / 1000),
          exp: Math.floor(now.getTime() / 1000) + 600,
        })
      ).toString("base64url");
      expect(verifyBrainAccessToken(`${prefix}.${tamperedPayload}.${sig}`, { now, env })).toEqual({
        ok: false,
        reason: "signature_invalid",
      });

      expect(verifyBrainAccessToken(token, { now, env: { [BRAIN_TOKEN_KEY_ENV]: OTHER_KEY } })).toEqual({
        ok: false,
        reason: "signature_invalid",
      });

      expect(verifyBrainAccessToken(token, { now, env: {} })).toEqual({
        ok: false,
        reason: "key_unconfigured",
      });

      // Forged with valid key but wrong audience (e.g. a2a-broker) or lifetime > 3600s
      const keyBuf = loadBrainTokenKey(env);
      const wrongAudPayload = Buffer.from(
        JSON.stringify({
          iss: "hivra",
          aud: "a2a-broker",
          orgId: ORG,
          principalId: ALICE,
          iat: Math.floor(now.getTime() / 1000),
          exp: Math.floor(now.getTime() / 1000) + 60,
        })
      ).toString("base64url");
      const wrongAudSig = createHmac("sha256", keyBuf)
        .update(`${BRAIN_TOKEN_PREFIX}.${wrongAudPayload}`, "utf8")
        .digest("base64url");
      expect(verifyBrainAccessToken(`${BRAIN_TOKEN_PREFIX}.${wrongAudPayload}.${wrongAudSig}`, { now, env })).toEqual({
        ok: false,
        reason: "bad_claims",
      });

      const overLifetimePayload = Buffer.from(
        JSON.stringify({
          iss: "hivra",
          aud: BRAIN_TOKEN_AUDIENCE,
          orgId: ORG,
          principalId: ALICE,
          iat: Math.floor(now.getTime() / 1000),
          exp: Math.floor(now.getTime() / 1000) + 7200,
        })
      ).toString("base64url");
      const overLifetimeSig = createHmac("sha256", keyBuf)
        .update(`${BRAIN_TOKEN_PREFIX}.${overLifetimePayload}`, "utf8")
        .digest("base64url");
      expect(
        verifyBrainAccessToken(`${BRAIN_TOKEN_PREFIX}.${overLifetimePayload}.${overLifetimeSig}`, { now, env })
      ).toEqual({
        ok: false,
        reason: "lifetime_too_long",
      });
    });

    it("extracts bearer token from Authorization header", () => {
      expect(extractBearerBrainToken("Bearer hvra_brain_v1.a.b")).toBe("hvra_brain_v1.a.b");
      expect(extractBearerBrainToken("bearer hvra_brain_v1.a.b")).toBe("hvra_brain_v1.a.b");
      expect(extractBearerBrainToken("Basic abc")).toBeNull();
      expect(extractBearerBrainToken(null)).toBeNull();
    });
  });

  describe("brainTokenChallengeMessage & verifyBrainTokenChallenge", () => {
    it("verifies a valid Ed25519 challenge signature and rejects tampering", () => {
      const { rawPub, privateKey } = makeAgentKeypair();
      const nonce = "nonce-0123456789abcdef";
      const message = brainTokenChallengeMessage({ orgId: ORG, principalId: ALICE, nonce });
      expect(message.toString("utf8")).toBe(`${BRAIN_TOKEN_CHALLENGE_CONTEXT}\n${ORG}\n${ALICE}\n${nonce}`);

      const signature = sign(null, message, privateKey).toString("base64url");
      expect(
        verifyBrainTokenChallenge({ publicKey: rawPub, orgId: ORG, principalId: ALICE, nonce, signature })
      ).toEqual({ ok: true });

      // Wrong nonce fails signature verification
      expect(
        verifyBrainTokenChallenge({
          publicKey: rawPub,
          orgId: ORG,
          principalId: ALICE,
          nonce: "nonce-different-01234567",
          signature,
        })
      ).toEqual({ ok: false, reason: "signature_invalid" });

      // Short nonce fails input validation
      expect(
        verifyBrainTokenChallenge({
          publicKey: rawPub,
          orgId: ORG,
          principalId: ALICE,
          nonce: "too-short",
          signature,
        })
      ).toEqual({ ok: false, reason: "malformed_input" });

      // Bad public key
      expect(
        verifyBrainTokenChallenge({
          publicKey: "not-a-valid-key",
          orgId: ORG,
          principalId: ALICE,
          nonce,
          signature,
        })
      ).toEqual({ ok: false, reason: "malformed_public_key" });
    });
  });
});
