import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { consumePasskeyChallenge, createPasskeyChallenge, verifyPasskeyAssertion } from "../passkeys";

describe("self-host WebAuthn passkeys", () => {
  it("verifies valid ES256 assertions and blocks tampered signatures or signCount rollback", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");

    const rpId = "panel.example.com";
    const origin = "https://panel.example.com";
    const { challenge } = createPasskeyChallenge({ key: "op-1", rpId, origin });
    const consumed = consumePasskeyChallenge("op-1");
    expect(consumed?.challenge).toBe(challenge);
    expect(consumePasskeyChallenge("op-1")).toBeNull();

    const clientDataBuf = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge, origin }),
      "utf8",
    );
    const rpHash = createHash("sha256").update(rpId, "utf8").digest();
    const authData = Buffer.alloc(37);
    rpHash.copy(authData, 0);
    authData[32] = 0x05;
    authData.writeUInt32BE(10, 33);

    const payload = Buffer.concat([authData, createHash("sha256").update(clientDataBuf).digest()]);
    const sig = sign("sha256", payload, privateKey);

    const ok = verifyPasskeyAssertion({
      credential: { publicKeySpkiB64: spkiB64, signCount: 5 },
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      clientDataJsonB64Url: clientDataBuf.toString("base64url"),
      authenticatorDataB64Url: authData.toString("base64url"),
      signatureB64Url: sig.toString("base64url"),
      requireUserVerification: true,
    });
    expect(ok).toEqual({ ok: true, nextSignCount: 10 });

    const rollback = verifyPasskeyAssertion({
      credential: { publicKeySpkiB64: spkiB64, signCount: 12 },
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      clientDataJsonB64Url: clientDataBuf.toString("base64url"),
      authenticatorDataB64Url: authData.toString("base64url"),
      signatureB64Url: sig.toString("base64url"),
    });
    expect(rollback.ok).toBe(false);

    const badSig = Buffer.from(sig);
    badSig[badSig.length - 1] ^= 0xff;
    const tampered = verifyPasskeyAssertion({
      credential: { publicKeySpkiB64: spkiB64, signCount: 5 },
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      clientDataJsonB64Url: clientDataBuf.toString("base64url"),
      authenticatorDataB64Url: authData.toString("base64url"),
      signatureB64Url: badSig.toString("base64url"),
    });
    expect(tampered.ok).toBe(false);

    // Zero signCount sent against stored non-zero signCount (5) must also fail rollback check
    const zeroAuth = Buffer.alloc(37);
    rpHash.copy(zeroAuth, 0);
    zeroAuth[32] = 0x05;
    zeroAuth.writeUInt32BE(0, 33);
    const zeroSig = sign("sha256", Buffer.concat([zeroAuth, createHash("sha256").update(clientDataBuf).digest()]), privateKey);
    expect(
      verifyPasskeyAssertion({
        credential: { publicKeySpkiB64: spkiB64, signCount: 5 },
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
        clientDataJsonB64Url: clientDataBuf.toString("base64url"),
        authenticatorDataB64Url: zeroAuth.toString("base64url"),
        signatureB64Url: zeroSig.toString("base64url"),
      }).ok,
    ).toBe(false);

    // Ed25519 (-8) assertion works with null digest dispatch
    const ed = generateKeyPairSync("ed25519");
    const edSpki = ed.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const edSig = sign(null, payload, ed.privateKey);
    expect(
      verifyPasskeyAssertion({
        credential: { publicKeySpkiB64: edSpki, algorithm: -8, signCount: 5 },
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
        clientDataJsonB64Url: clientDataBuf.toString("base64url"),
        authenticatorDataB64Url: authData.toString("base64url"),
        signatureB64Url: edSig.toString("base64url"),
      }).ok,
    ).toBe(true);
  });
});
