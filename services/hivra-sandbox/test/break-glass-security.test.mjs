import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  computePublicKeySha256,
  generateEphemeralX25519Keypair,
  generateLuks2Dek,
  mintBreakGlassToken,
  redactBreakGlassSecrets,
  redactSecrets,
  sealDekForGuest,
  unsealDekInGuest,
  verifyBreakGlassToken,
  zeroizeBuffer,
} from "../src/crypto/index.mjs";

const TARGET_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_TARGET_ID = "22222222-2222-4222-8222-222222222222";

test("break-glass tokens enforce signatures, TTL bounds, scope least-privilege, target/guest binding, revocation, and redaction", () => {
  const cp = generateKeyPairSync("ed25519");
  const owner = generateKeyPairSync("ed25519");
  const guest = generateKeyPairSync("ed25519");
  const cpPriv = cp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const cpPub = cp.publicKey.export({ type: "spki", format: "pem" }).toString();
  const ownerPriv = owner.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const ownerPub = owner.publicKey.export({ type: "spki", format: "pem" }).toString();
  const guestSha = computePublicKeySha256(guest.publicKey.export({ type: "spki", format: "pem" }).toString());

  const now = 1766991600;
  const minted = mintBreakGlassToken({
    environment: "live",
    targetId: TARGET_ID,
    guestPubkeySha256: guestSha,
    grantee: { type: "hivra_support", label: "Support Engineer", actorId: "staff_1" },
    scopes: ["logs:read", "network:diag"],
    reason: "Inspect DNS timeout",
    ttlSeconds: 1800,
    controlPlanePrivateKeyPem: cpPriv,
    ownerPrivateKeyPem: ownerPriv,
    nowSeconds: now,
  });

  assert.ok(minted.token.startsWith("hbg_live_"));
  assert.equal(redactBreakGlassSecrets(`Bearer ${minted.token}`), "Bearer [redacted]");
  assert.equal(redactBreakGlassSecrets(`prefix_${minted.token} suffix`), "prefix_[redacted] suffix");
  assert.equal(redactBreakGlassSecrets(`token=${minted.token}-`), "token=[redacted]");
  assert.equal(
    redactSecrets("Authorization: PVEAPIToken=root@pam!tok=supersecret Bearer abcdef123456"),
    "Authorization: PVEAPIToken=[redacted] Bearer [redacted]",
  );

  // Prefix swap (hbg_live_ -> hbg_canary_) fails closed because env is signed
  const swappedEnv = minted.token.replace("hbg_live_", "hbg_canary_");
  assert.equal(
    verifyBreakGlassToken(swappedEnv, {
      controlPlanePublicKeyPem: cpPub,
      ownerPublicKeyPem: ownerPub,
      expectedTargetId: TARGET_ID,
      expectedGuestPubkeySha256: guestSha,
      nowSeconds: now + 60,
    }).valid,
    false,
  );

  // Dual-signed token fails closed if caller omits ownerPublicKeyPem
  assert.equal(
    verifyBreakGlassToken(minted.token, {
      controlPlanePublicKeyPem: cpPub,
      expectedTargetId: TARGET_ID,
      expectedGuestPubkeySha256: guestSha,
      nowSeconds: now + 60,
    }).reason,
    "missing_owner_signature",
  );

  // Valid verification
  const ok = verifyBreakGlassToken(minted.token, {
    controlPlanePublicKeyPem: cpPub,
    ownerPublicKeyPem: ownerPub,
    expectedTargetId: TARGET_ID,
    expectedGuestPubkeySha256: guestSha,
    requiredScope: "logs:read",
    nowSeconds: now + 60,
  });
  assert.equal(ok.valid, true);

  // Scope escalation denied
  const esc = verifyBreakGlassToken(minted.token, {
    controlPlanePublicKeyPem: cpPub,
    ownerPublicKeyPem: ownerPub,
    expectedTargetId: TARGET_ID,
    expectedGuestPubkeySha256: guestSha,
    requiredScope: "shell:interactive",
    nowSeconds: now + 60,
  });
  assert.equal(esc.valid, false);
  assert.equal(esc.reason, "scope_denied");

  // Expired denied
  const expired = verifyBreakGlassToken(minted.token, {
    controlPlanePublicKeyPem: cpPub,
    ownerPublicKeyPem: ownerPub,
    expectedTargetId: TARGET_ID,
    expectedGuestPubkeySha256: guestSha,
    nowSeconds: now + 1801,
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, "grant_expired");

  // Revoked JTI denied
  const revoked = verifyBreakGlassToken(minted.token, {
    controlPlanePublicKeyPem: cpPub,
    ownerPublicKeyPem: ownerPub,
    expectedTargetId: TARGET_ID,
    expectedGuestPubkeySha256: guestSha,
    revokedJtis: new Set([minted.payload.jti]),
    nowSeconds: now + 60,
  });
  assert.equal(revoked.valid, false);
  assert.equal(revoked.reason, "grant_revoked");

  // Wrong instance denied
  const wrongTarget = verifyBreakGlassToken(minted.token, {
    controlPlanePublicKeyPem: cpPub,
    ownerPublicKeyPem: ownerPub,
    expectedTargetId: OTHER_TARGET_ID,
    expectedGuestPubkeySha256: guestSha,
    nowSeconds: now + 60,
  });
  assert.equal(wrongTarget.valid, false);
  assert.equal(wrongTarget.reason, "target_mismatch");

  // Wrong guest pubkey denied
  const wrongGuest = verifyBreakGlassToken(minted.token, {
    controlPlanePublicKeyPem: cpPub,
    ownerPublicKeyPem: ownerPub,
    expectedTargetId: TARGET_ID,
    expectedGuestPubkeySha256: "f".repeat(64),
    nowSeconds: now + 60,
  });
  assert.equal(wrongGuest.valid, false);
  assert.equal(wrongGuest.reason, "guest_key_mismatch");

  // Tampered token signature denied
  const lastChar = minted.token.at(-1) === "A" ? "B" : "A";
  const tampered = minted.token.slice(0, -1) + lastChar;
  const badSig = verifyBreakGlassToken(tampered, {
    controlPlanePublicKeyPem: cpPub,
    ownerPublicKeyPem: ownerPub,
    expectedTargetId: TARGET_ID,
    expectedGuestPubkeySha256: guestSha,
    nowSeconds: now + 60,
  });
  assert.equal(badSig.valid, false);

  // TTL out of bounds (below 5m or above 4h) rejected on mint
  assert.throws(() =>
    mintBreakGlassToken({
      targetId: TARGET_ID,
      guestPubkeySha256: guestSha,
      grantee: { label: "Support" },
      scopes: ["logs:read"],
      reason: "Too short",
      ttlSeconds: 120,
      controlPlanePrivateKeyPem: cpPriv,
    }),
  );
  assert.throws(() =>
    mintBreakGlassToken({
      targetId: TARGET_ID,
      guestPubkeySha256: guestSha,
      grantee: { label: "Support" },
      scopes: ["logs:read"],
      reason: "Too long",
      ttlSeconds: 20000,
      controlPlanePrivateKeyPem: cpPriv,
    }),
  );
});

test("X25519 LUKS2 DEK sealing round-trips and zeroizes cleanly", () => {
  const dek = generateLuks2Dek();
  const originalCopy = Buffer.from(dek);
  const kp = generateEphemeralX25519Keypair();
  const ctx = { instanceId: TARGET_ID, enrollmentNonce: "nonce-abcdef0123456789" };
  const sealed = sealDekForGuest(dek, kp.publicKeyDerBase64, ctx);
  const unsealed = unsealDekInGuest(sealed, kp.privateKeyPem, ctx);
  assert.equal(unsealed.equals(originalCopy), true);

  // Wrong context AAD fails decryption
  assert.throws(() =>
    unsealDekInGuest(sealed, kp.privateKeyPem, { instanceId: OTHER_TARGET_ID, enrollmentNonce: ctx.enrollmentNonce }),
  );
  zeroizeBuffer(dek);
  assert.equal(dek.equals(Buffer.alloc(64, 0)), true);
});

test("redactSecrets redacts GCP ya29. OAuth tokens, truncated PEM keys, and hostile non-string inputs safely; verifyBreakGlassToken guards non-string rawToken", () => {
  const fakeGcpToken = `${"ya29"}.${"a0AfH6SMC_example_token_123456"}`;
  assert.equal(redactSecrets(`gcp=${fakeGcpToken} done`), "gcp=[redacted] done");

  // Truncated 2048-bit RSA PEM private key without END marker is still fully redacted
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const truncatedPem = `error body: ${pem.slice(0, 180)}`;
  const redactedPem = redactSecrets(truncatedPem);
  assert.equal(redactedPem, "error body: [redacted-private-key]");
  assert.ok(!redactedPem.includes("PRIVATE KEY"));

  // Hostile non-string objects with broken toString/valueOf do not throw TypeError
  assert.doesNotThrow(() => redactBreakGlassSecrets({ toString: 1, valueOf: 1 }));
  assert.doesNotThrow(() => redactSecrets({ toString: 1, valueOf: 1 }));

  // Non-string rawToken fails closed cleanly without TypeError
  assert.deepEqual(verifyBreakGlassToken({ toString: 1, valueOf: 1 }), {
    valid: false,
    reason: "invalid_prefix",
    payload: null,
  });

  // Private key PEM rejected by verifyBreakGlassToken instead of deriving public key
  const ed = generateKeyPairSync("ed25519");
  const edPriv = ed.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const edPub = ed.publicKey.export({ type: "spki", format: "pem" }).toString();
  const guestSha = computePublicKeySha256(edPub);
  const minted = mintBreakGlassToken({
    targetId: TARGET_ID,
    guestPubkeySha256: guestSha,
    grantee: { label: "Support" },
    scopes: ["logs:read"],
    reason: "Check private key rejection",
    ttlSeconds: 600,
    controlPlanePrivateKeyPem: edPriv,
    nowSeconds: 1766991600,
  });
  assert.equal(
    verifyBreakGlassToken(minted.token, {
      controlPlanePublicKeyPem: edPriv,
      expectedTargetId: TARGET_ID,
      expectedGuestPubkeySha256: guestSha,
      nowSeconds: 1766991610,
    }).reason,
    "invalid_cp_signature",
  );

  // Linear-time PEM redaction under adversarial repeated BEGIN headers with no END marker + PGP & hyphenated labels
  const syntheticBegin = `${"-----BEGIN "}PRIVATE KEY-----`;
  const repeatedBegins = `${syntheticBegin}x`.repeat(2000);
  const started = Date.now();
  const redactedMany = redactSecrets(repeatedBegins);
  assert.equal(redactedMany, "[redacted-private-key]");
  assert.ok(Date.now() - started < 500, "PEM redaction took too long (possible ReDoS)");
  assert.equal(
    redactSecrets(`${"-----BEGIN "}PGP PRIVATE KEY BLOCK-----\nsecretpgpdata12345\n${"-----END "}PGP PRIVATE KEY BLOCK-----`),
    "[redacted-private-key]",
  );
  assert.equal(
    redactSecrets(`${"-----BEGIN "}ML-DSA-65 PRIVATE KEY-----\nsecretmldsadata12345\n${"-----END "}ML-DSA-65 PRIVATE KEY-----`),
    "[redacted-private-key]",
  );
});
