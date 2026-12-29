import { generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import { CONSOLE_LOCK_COOKIE, createConsoleUnlockToken } from "@/lib/security/console-lock";
import {
  AUDIT_CHAIN_GENESIS_PREV_HASH,
  BREAK_GLASS_MAX_TTL_SECONDS,
  BREAK_GLASS_MIN_TTL_SECONDS,
  BREAK_GLASS_SCOPE_META,
  BREAK_GLASS_SCOPES,
  BREAK_GLASS_TOKEN_PATTERN,
  buildOwnerStepUpSignMessage,
  computeEd25519PublicKeySha256,
  createFailClosedLocalBreakGlassVerifier,
  createSignedAuditEntry,
  generateEphemeralX25519Keypair,
  generateLuks2Dek,
  LUKS2_DEK_BYTES,
  mintBreakGlassToken,
  resolveEncryptionTierPosture,
  sealDekForGuest,
  signLockdownReceipt,
  STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
  unsealDekInGuest,
  verifyAuditChain,
  verifyBreakGlassToken,
  verifyLockdownReceipt,
  zeroizeBuffer,
} from "../encrypted-sandboxes";

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

describe("Encrypted Sandboxes — Envelope DEK Sealing", () => {
  it("generates 512-bit LUKS2 DEKs, seals to guest X25519 key, unseals, and fails closed on tamper or context mismatch", () => {
    const dek = generateLuks2Dek();
    expect(dek.length).toBe(LUKS2_DEK_BYTES);

    const guestX25519 = generateEphemeralX25519Keypair();
    const otherGuestX25519 = generateEphemeralX25519Keypair();
    const context = { instanceId: randomUUID(), enrollmentNonce: "nonce-enroll-1" };

    const sealed = sealDekForGuest(dek, guestX25519.publicKeyDerBase64, context);
    const unsealed = unsealDekInGuest(sealed, guestX25519.privateKeyPem, context);
    expect(unsealed.equals(dek)).toBe(true);

    // Wrong guest key fails closed
    expect(() => unsealDekInGuest(sealed, otherGuestX25519.privateKeyPem, context)).toThrow();

    // Context binding prevents cross-instance replay
    expect(() =>
      unsealDekInGuest(sealed, guestX25519.privateKeyPem, {
        ...context,
        instanceId: randomUUID(),
      }),
    ).toThrow();

    // Tampered ciphertext fails GCM authentication
    const tamperedBytes = Buffer.from(sealed.ciphertextBase64, "base64");
    tamperedBytes[0] ^= 0xff;
    expect(() =>
      unsealDekInGuest(
        { ...sealed, ciphertextBase64: tamperedBytes.toString("base64") },
        guestX25519.privateKeyPem,
        context,
      ),
    ).toThrow();

    // Zeroization wipes key bytes
    zeroizeBuffer(unsealed);
    expect(unsealed.every((b) => b === 0)).toBe(true);
    zeroizeBuffer(dek);
  });

  it("rejects non-512-bit DEKs", () => {
    const guestX25519 = generateEphemeralX25519Keypair();
    expect(() =>
      sealDekForGuest(Buffer.alloc(32, 1), guestX25519.publicKeyDerBase64, {
        instanceId: randomUUID(),
        enrollmentNonce: "nonce-1",
      }),
    ).toThrow(/64 bytes/);
  });
});

describe("Encrypted Sandboxes — Break-Glass Token Security (Negative Tests)", () => {
  const cp = makeEd25519Pair();
  const owner = makeEd25519Pair();
  const attacker = makeEd25519Pair();
  const guest = makeEd25519Pair();
  const guestSha = computeEd25519PublicKeySha256(guest.publicKeyPem);
  const instanceId = randomUUID();
  const now = 1_767_000_000;

  it("mints hbg_live_ / hbg_canary_ tokens matching secret-scanner patterns and enforces TTL & scope bounds", () => {
    const minted = mintBreakGlassToken({
      environment: "canary",
      tenantId: "user_owner_1",
      targetType: "sandbox",
      targetId: instanceId,
      guestPubkeySha256: guestSha,
      grantee: { type: "hivra_support", label: "Hivra Support", actorId: "staff_1" },
      scopes: ["logs:read", "network:diag"],
      reason: "Inspect stuck build container",
      ttlSeconds: 1800,
      controlPlanePrivateKeyPem: cp.privateKeyPem,
      nowSeconds: now,
    });

    expect(minted.token.startsWith("hbg_canary_")).toBe(true);
    expect(BREAK_GLASS_TOKEN_PATTERN.test(minted.token)).toBe(true);
    expect(minted.tokenSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(minted.payload.grantId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(minted.ownerKeySigSha256).toBeNull();

    const verified = verifyBreakGlassToken({
      token: minted.token,
      expectedEnvironment: "canary",
      controlPlanePublicKeyPem: cp.publicKeyPem,
      expectedTargetId: instanceId,
      expectedTenantId: "user_owner_1",
      expectedGuestPubkeySha256: guestSha,
      requiredScope: "logs:read",
      nowSeconds: now + 60,
    });
    expect(verified.ok).toBe(true);

    // Rejects TTL below 5m or above 4h
    expect(() =>
      mintBreakGlassToken({
        environment: "live",
        tenantId: "user_owner_1",
        targetType: "computer",
        targetId: instanceId,
        guestPubkeySha256: guestSha,
        grantee: { type: "hivra_support", label: "Support", actorId: "s1" },
        scopes: ["logs:read"],
        reason: "Too short",
        ttlSeconds: BREAK_GLASS_MIN_TTL_SECONDS - 1,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      }),
    ).toThrow();
    expect(() =>
      mintBreakGlassToken({
        environment: "live",
        tenantId: "user_owner_1",
        targetType: "computer",
        targetId: instanceId,
        guestPubkeySha256: guestSha,
        grantee: { type: "hivra_support", label: "Support", actorId: "s1" },
        scopes: ["logs:read"],
        reason: "Too long",
        ttlSeconds: BREAK_GLASS_MAX_TTL_SECONDS + 1,
        controlPlanePrivateKeyPem: cp.privateKeyPem,
      }),
    ).toThrow();
  });

  it("blocks replay, expired, wrong-instance, wrong-tenant, wrong-guest, scope-escalation, revoked jti, and Strict Owner-Key forgery", () => {
    const cpOnly = mintBreakGlassToken({
      environment: "live",
      tenantId: "user_owner_1",
      targetType: "computer",
      targetId: instanceId,
      guestPubkeySha256: guestSha,
      grantee: { type: "hivra_support", label: "Support", actorId: "s1" },
      scopes: ["logs:read"],
      reason: "Read logs only",
      ttlSeconds: 600,
      controlPlanePrivateKeyPem: cp.privateKeyPem,
      nowSeconds: now,
    });

    // Wrong environment
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        expectedEnvironment: "canary",
        controlPlanePublicKeyPem: cp.publicKeyPem,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: guestSha,
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "environment_mismatch" });

    // Expired
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: guestSha,
        nowSeconds: now + 620,
      }),
    ).toMatchObject({ ok: false, code: "expired" });

    // Wrong instance
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        expectedTargetId: randomUUID(),
        expectedGuestPubkeySha256: guestSha,
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "wrong_target" });

    // Wrong tenant
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        expectedTargetId: instanceId,
        expectedTenantId: "user_other",
        expectedGuestPubkeySha256: guestSha,
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "wrong_tenant" });

    // Wrong guest identity fingerprint
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: "f".repeat(64),
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "wrong_guest" });

    // Scope escalation (`logs:read` -> `shell:interactive`)
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: guestSha,
        requiredScope: "shell:interactive",
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "scope_denied" });

    // Revoked JTI
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: guestSha,
        revokedJtis: new Set([cpOnly.payload.jti]),
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "revoked" });

    // Strict Owner-Key Mode rejects control-plane-only token even with valid CP signature
    expect(
      verifyBreakGlassToken({
        token: cpOnly.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        ownerPublicKeyPem: owner.publicKeyPem,
        requireOwnerSignature: true,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: guestSha,
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "owner_signature_required" });

    // Forged owner signature by attacker fails closed
    const forgedOwner = mintBreakGlassToken({
      environment: "live",
      tenantId: "user_owner_1",
      targetType: "computer",
      targetId: instanceId,
      guestPubkeySha256: guestSha,
      grantee: { type: "hivra_support", label: "Support", actorId: "s1" },
      scopes: ["logs:read"],
      reason: "Forged owner sig",
      ttlSeconds: 600,
      controlPlanePrivateKeyPem: cp.privateKeyPem,
      ownerPrivateKeyPem: attacker.privateKeyPem,
      nowSeconds: now,
    });
    expect(
      verifyBreakGlassToken({
        token: forgedOwner.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        ownerPublicKeyPem: owner.publicKeyPem,
        requireOwnerSignature: true,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: guestSha,
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    // Authentic dual-signed token passes Strict Owner-Key Mode
    const dualSigned = mintBreakGlassToken({
      environment: "live",
      tenantId: "user_owner_1",
      targetType: "computer",
      targetId: instanceId,
      guestPubkeySha256: guestSha,
      grantee: { type: "hivra_support", label: "Support", actorId: "s1" },
      scopes: ["logs:read"],
      reason: "Owner approved dual-signed",
      ttlSeconds: 600,
      controlPlanePrivateKeyPem: cp.privateKeyPem,
      ownerPrivateKeyPem: owner.privateKeyPem,
      nowSeconds: now,
    });
    expect(
      verifyBreakGlassToken({
        token: dualSigned.token,
        controlPlanePublicKeyPem: cp.publicKeyPem,
        ownerPublicKeyPem: owner.publicKeyPem,
        requireOwnerSignature: true,
        expectedTargetId: instanceId,
        expectedGuestPubkeySha256: guestSha,
        nowSeconds: now + 10,
      }),
    ).toMatchObject({ ok: true, ownerSigned: true });
  });
});

describe("Encrypted Sandboxes — Hash-Chained Audit Log & Lockdown Receipt", () => {
  const guest = makeEd25519Pair();
  const attacker = makeEd25519Pair();
  const guestSha = computeEd25519PublicKeySha256(guest.publicKeyPem);
  const instanceId = randomUUID();

  it("verifies valid signed hash chains and detects deletion, reordering, payload tampering, and forged signatures", () => {
    const e1 = createSignedAuditEntry({
      instanceId,
      seq: 1,
      eventAt: "2026-12-29T06:00:00.000Z",
      actorClass: "system",
      channel: "lockdown",
      summary: { sshKeysPurged: true },
      prevHash: AUDIT_CHAIN_GENESIS_PREV_HASH,
      guestPrivateKeyPem: guest.privateKeyPem,
    });
    const e2 = createSignedAuditEntry({
      instanceId,
      seq: 2,
      eventAt: "2026-12-29T06:01:00.000Z",
      actorClass: "break_glass",
      grantId: "bg_1",
      channel: "logs:read",
      summary: { file: "agent.log", bytes: 42 },
      prevHash: e1.entryHash,
      guestPrivateKeyPem: guest.privateKeyPem,
    });
    const e3 = createSignedAuditEntry({
      instanceId,
      seq: 3,
      eventAt: "2026-12-29T06:02:00.000Z",
      actorClass: "system",
      grantId: "bg_1",
      channel: "grant_revoked",
      summary: { killedPids: 1 },
      prevHash: e2.entryHash,
      guestPrivateKeyPem: guest.privateKeyPem,
    });

    expect(verifyAuditChain([e1, e2, e3], guest.publicKeyPem, { expectedInstanceId: instanceId })).toEqual({
      valid: true,
      entryCount: 3,
      latestSeq: 3,
      latestHash: e3.entryHash,
      brokenAtSeq: null,
      reason: null,
    });

    // Deleted middle entry (gap)
    expect(verifyAuditChain([e1, e3], guest.publicKeyPem)).toMatchObject({ valid: false, brokenAtSeq: 3 });

    // Reordered entries
    expect(verifyAuditChain([e2, e1, e3], guest.publicKeyPem)).toMatchObject({ valid: false, brokenAtSeq: 2 });

    // Tampered summary payload
    const tampered = { ...e2, summary: { file: "tampered.log", bytes: 42 } };
    expect(verifyAuditChain([e1, tampered, e3], guest.publicKeyPem)).toMatchObject({
      valid: false,
      brokenAtSeq: 2,
    });

    // Forged signature with attacker key
    const forged = createSignedAuditEntry({
      instanceId,
      seq: 2,
      eventAt: "2026-12-29T06:01:00.000Z",
      actorClass: "owner",
      channel: "exec:bounded",
      summary: { argv: ["id"] },
      prevHash: e1.entryHash,
      guestPrivateKeyPem: attacker.privateKeyPem,
    });
    expect(verifyAuditChain([e1, forged], guest.publicKeyPem)).toMatchObject({ valid: false, brokenAtSeq: 2 });
  });

  it("verifies signed lockdown receipts and fails closed if any zero-standing-access check is false", () => {
    const accessdSha = "a".repeat(64);
    const receipt = signLockdownReceipt(
      {
        lockdownVersion: 1,
        instanceId,
        recordedAt: "2026-12-29T06:00:00.000Z",
        luksActive: true,
        luksUuid: randomUUID(),
        sshKeysPurged: true,
        cloudInitDisabled: true,
        qgaExecDisabled: true,
        serialConsoleDisabled: true,
        accessdSha256: accessdSha,
        guestPubkeySha256: guestSha,
      },
      guest.privateKeyPem,
    );

    expect(
      verifyLockdownReceipt(receipt, guest.publicKeyPem, {
        instanceId,
        guestPubkeySha256: guestSha,
        expectedAccessdSha256: accessdSha,
      }),
    ).toEqual({ valid: true, reason: null });

    // Unpurged SSH keys fail closed
    const badSsh = signLockdownReceipt(
      { ...receipt.payload, sshKeysPurged: false },
      guest.privateKeyPem,
    );
    expect(
      verifyLockdownReceipt(badSsh, guest.publicKeyPem, { instanceId, guestPubkeySha256: guestSha }),
    ).toMatchObject({ valid: false });

    // QGA exec still enabled fails closed
    const badQga = signLockdownReceipt(
      { ...receipt.payload, qgaExecDisabled: false },
      guest.privateKeyPem,
    );
    expect(
      verifyLockdownReceipt(badQga, guest.publicKeyPem, { instanceId, guestPubkeySha256: guestSha }),
    ).toMatchObject({ valid: false });

    // Tampered payload fails signature verification
    expect(
      verifyLockdownReceipt(
        { ...receipt, payload: { ...receipt.payload, recordedAt: "2026-12-29T06:05:00.000Z" } },
        guest.publicKeyPem,
        { instanceId, guestPubkeySha256: guestSha },
      ),
    ).toMatchObject({ valid: false });
  });
});

describe("Encrypted Sandboxes — Pluggable Local Step-Up Verifier & Copy Hygiene", () => {
  it("fails closed for API/CLI/MCP tokens, accepts local web re-auth cookie or single-use signed owner-key proof, and blocks challenge replay or scope tampering", async () => {
    const secret = "local-step-up-signing-secret-32chars!";
    const validChallenges = new Set<string>(["challenge-owner-step-up-001"]);
    const verifier = createFailClosedLocalBreakGlassVerifier({
      consoleLockSecret: secret,
      consumeOwnerChallenge: ({ challenge }) => {
        if (!validChallenges.has(challenge)) return false;
        validChallenges.delete(challenge);
        return true;
      },
    });
    const targetId = randomUUID();
    const now = 1_767_000_000;

    // Machine/API/MCP token fails closed
    const apiRes = await verifier.verify({
      request: new Request("https://localhost/api/v1/computers/id/access-grants"),
      userId: "local-owner",
      targetId,
      scopes: ["logs:read"],
      ttlSeconds: 1800,
      authChannel: "api_key",
      sessionOrigin: "cli",
      purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
      nowSeconds: now,
    });
    expect(apiRes).toMatchObject({ ok: false, code: "step_up_required", status: 403 });

    // Web cookie without console unlock fails closed
    const noUnlockRes = await verifier.verify({
      request: new Request("https://localhost/api/v1/computers/id/access-grants"),
      userId: "local-owner",
      targetId,
      scopes: ["logs:read"],
      ttlSeconds: 1800,
      authChannel: "cookie",
      sessionOrigin: "web",
      purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
      nowSeconds: now,
    });
    expect(noUnlockRes).toMatchObject({ ok: false, code: "step_up_required", status: 403 });

    // Web cookie with fresh console unlock passes as local_reauth
    const unlockCookie = createConsoleUnlockToken({
      userId: "local-owner",
      secret,
      nowSeconds: now,
    });
    const okCookieRes = await verifier.verify({
      request: new Request("https://localhost/api/v1/computers/id/access-grants", {
        headers: { cookie: `${CONSOLE_LOCK_COOKIE}=${unlockCookie}` },
      }),
      userId: "local-owner",
      targetId,
      scopes: ["logs:read"],
      ttlSeconds: 1800,
      authChannel: "cookie",
      sessionOrigin: "web",
      purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
      nowSeconds: now + 30,
    });
    expect(okCookieRes).toMatchObject({ ok: true, authMode: "local_reauth" });

    // Signed owner-key approval bound to grant scopes/TTL passes once, rejects scope tampering and replay
    const owner = makeEd25519Pair();
    const challenge = "challenge-owner-step-up-001";
    const sig = cryptoSign(
      null,
      buildOwnerStepUpSignMessage({
        userId: "local-owner",
        targetId,
        challenge,
        scopes: ["logs:read"],
        ttlSeconds: 1800,
      }),
      owner.privateKeyPem,
    ).toString("base64url");

    // Scope escalation with same signature fails closed before consuming challenge
    const tamperedScopeRes = await verifier.verify({
      request: new Request("https://localhost/api/v1/computers/id/access-grants"),
      userId: "local-owner",
      targetId,
      scopes: ["shell:interactive"],
      ttlSeconds: 1800,
      authChannel: "bearer",
      sessionOrigin: "cli",
      purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
      ownerPublicKeyPem: owner.publicKeyPem,
      ownerChallenge: challenge,
      ownerSignatureBase64Url: sig,
      nowSeconds: now,
    });
    expect(tamperedScopeRes).toMatchObject({ ok: false, code: "owner_signature_invalid", status: 403 });

    // Authentic single-use proof succeeds once
    const okOwnerRes = await verifier.verify({
      request: new Request("https://localhost/api/v1/computers/id/access-grants"),
      userId: "local-owner",
      targetId,
      scopes: ["logs:read"],
      ttlSeconds: 1800,
      authChannel: "bearer",
      sessionOrigin: "cli",
      purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
      ownerPublicKeyPem: owner.publicKeyPem,
      ownerChallenge: challenge,
      ownerSignatureBase64Url: sig,
      nowSeconds: now,
    });
    expect(okOwnerRes).toMatchObject({ ok: true, authMode: "owner_key" });
    if (okOwnerRes.ok) {
      expect(okOwnerRes.ownerKeySigSha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // Replaying the exact same challenge fails closed
    const replayOwnerRes = await verifier.verify({
      request: new Request("https://localhost/api/v1/computers/id/access-grants"),
      userId: "local-owner",
      targetId,
      scopes: ["logs:read"],
      ttlSeconds: 1800,
      authChannel: "bearer",
      sessionOrigin: "cli",
      purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
      ownerPublicKeyPem: owner.publicKeyPem,
      ownerChallenge: challenge,
      ownerSignatureBase64Url: sig,
      nowSeconds: now + 1,
    });
    expect(replayOwnerRes).toMatchObject({ ok: false, code: "owner_signature_invalid", status: 403 });
  });

  it("keeps scope metadata free of em-dashes and maps API tier inputs to canonical postures", () => {
    for (const scope of BREAK_GLASS_SCOPES) {
      const meta = BREAK_GLASS_SCOPE_META[scope];
      expect(meta.label).not.toContain("\u2014");
      expect(meta.description).not.toContain("\u2014");
    }
    expect(resolveEncryptionTierPosture("standard")).toBe("standard-encrypted");
    expect(resolveEncryptionTierPosture("confidential")).toBe("confidential-sev-snp");
    expect(resolveEncryptionTierPosture("confidential", "intel-tdx")).toBe("confidential-tdx");
  });
});
