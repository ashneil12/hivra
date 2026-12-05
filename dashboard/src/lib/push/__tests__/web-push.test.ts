import crypto from "node:crypto";

import {
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
  isValidWebPushEndpoint,
  isValidWebPushKeys,
  mapDeepLinkToWebPath,
  resolveWebPushConfig,
  sendWebPushNotifications,
} from "../web-push";

function makeVapidPair() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const rawPrivate = ecdh.getPrivateKey();
  const privateKey =
    rawPrivate.length < 32
      ? Buffer.concat([Buffer.alloc(32 - rawPrivate.length), rawPrivate])
      : rawPrivate;
  return {
    publicKey: ecdh.getPublicKey().toString("base64url"),
    privateKey: privateKey.toString("base64url"),
  };
}

function decryptAes128Gcm(packet: Buffer, uaEcdh: crypto.ECDH, authSecret: Buffer): string {
  const salt = packet.subarray(0, 16);
  const rs = packet.readUInt32BE(16);
  expect(rs).toBe(4096);
  const idlen = packet[20];
  expect(idlen).toBe(65);
  const asPublic = packet.subarray(21, 21 + idlen);
  const body = packet.subarray(21 + idlen);
  const ciphertext = body.subarray(0, body.length - 16);
  const authTag = body.subarray(body.length - 16);

  const ecdhSecret = uaEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaEcdh.getPublicKey(),
    asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16),
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12),
  );

  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Strip trailing 0x02 delimiter
  expect(plain[plain.length - 1]).toBe(0x02);
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

describe("web-push RFC 8291/8292 engine", () => {
  it("validates push endpoints and rejects SSRF / non-HTTPS targets", () => {
    expect(
      isValidWebPushEndpoint("https://web.push.apple.com/QAbc1234567890"),
    ).toBe(true);
    expect(
      isValidWebPushEndpoint("https://fcm.googleapis.com/fcm/send/abc123"),
    ).toBe(true);
    expect(isValidWebPushEndpoint("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isValidWebPushEndpoint("https://localhost/push")).toBe(false);
    expect(isValidWebPushEndpoint("https://127.0.0.1/push")).toBe(false);
    expect(isValidWebPushEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(isValidWebPushEndpoint("https://10.240.0.1/push")).toBe(false);
    expect(isValidWebPushEndpoint("https://user:pass@fcm.googleapis.com/x")).toBe(false);
  });

  it("validates subscriber P-256 public key and 16-byte auth secret", () => {
    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    const validKeys = {
      p256dh: ua.getPublicKey().toString("base64url"),
      auth: crypto.randomBytes(16).toString("base64url"),
    };
    expect(isValidWebPushKeys(validKeys)).toBe(true);
    expect(isValidWebPushKeys({ p256dh: "too-short", auth: validKeys.auth })).toBe(false);
    expect(isValidWebPushKeys({ p256dh: validKeys.p256dh, auth: "short" })).toBe(false);
  });

  it("encrypts RFC 8291 aes128gcm payloads that decrypt identically with subscriber private key", () => {
    const ua = crypto.createECDH("prime256v1");
    ua.generateKeys();
    const auth = crypto.randomBytes(16);

    const original = JSON.stringify({
      title: "Bea needs your OK",
      body: "Approve running deploy check?",
      url: "/dashboard/instances/inst-123",
    });

    const packet = encryptWebPushPayload(
      original,
      ua.getPublicKey().toString("base64url"),
      auth.toString("base64url"),
    );

    const decrypted = decryptAes128Gcm(packet, ua, auth);
    expect(decrypted).toBe(original);
  });

  it("signs verifiable ES256 VAPID Authorization headers", () => {
    const pair = makeVapidPair();
    const cfg = resolveWebPushConfig({
      WEB_PUSH_VAPID_PUBLIC_KEY: pair.publicKey,
      WEB_PUSH_VAPID_PRIVATE_KEY: pair.privateKey,
      WEB_PUSH_VAPID_SUBJECT: "mailto:ops@hivra.cloud",
    });
    expect(cfg).not.toBeNull();

    const header = buildVapidAuthorizationHeader(
      "https://web.push.apple.com/Q123456",
      cfg!,
      1_700_000_000,
    );
    expect(header.startsWith("vapid t=")).toBe(true);
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, jwt, pub] = match!;
    expect(pub).toBe(pair.publicKey);

    const [h, p, s] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    expect(claims).toEqual({
      aud: "https://web.push.apple.com",
      exp: 1_700_000_000 + 12 * 3600,
      sub: "mailto:ops@hivra.cloud",
    });

    const pubBytes = Buffer.from(pair.publicKey, "base64url");
    const pubKeyObj = crypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: pubBytes.subarray(1, 33).toString("base64url"),
        y: pubBytes.subarray(33, 65).toString("base64url"),
      },
      format: "jwk",
    });
    const verified = crypto.verify(
      "sha256",
      Buffer.from(`${h}.${p}`, "utf8"),
      { key: pubKeyObj, dsaEncoding: "ieee-p1363" },
      Buffer.from(s, "base64url"),
    );
    expect(verified).toBe(true);
  });

  it("maps native hivra:// deep links safely to dashboard web routes", () => {
    expect(mapDeepLinkToWebPath("hivra://chat/inst-42")).toBe("/dashboard/instances/inst-42");
    expect(mapDeepLinkToWebPath("hivra://approval/inst-42")).toBe("/dashboard/instances/inst-42");
    expect(mapDeepLinkToWebPath("hivra://launch")).toBe("/dashboard/launch");
    expect(mapDeepLinkToWebPath("/dashboard/agents")).toBe("/dashboard/agents");
    expect(mapDeepLinkToWebPath("https://evil.example/phish")).toBe("/dashboard");
    expect(mapDeepLinkToWebPath("//evil.example/phish")).toBe("/dashboard");
  });

  it("delivers encrypted pushes and tracks 410 expired endpoints for pruning", async () => {
    const pair = makeVapidPair();
    const cfg = resolveWebPushConfig({
      WEB_PUSH_VAPID_PUBLIC_KEY: pair.publicKey,
      WEB_PUSH_VAPID_PRIVATE_KEY: pair.privateKey,
    })!;

    const ua1 = crypto.createECDH("prime256v1");
    ua1.generateKeys();
    const ua2 = crypto.createECDH("prime256v1");
    ua2.generateKeys();

    const transport = jest.fn(async (endpoint: string) => {
      if (endpoint.includes("expired")) return { status: 410 };
      return { status: 201 };
    });

    const res = await sendWebPushNotifications(
      [
        {
          endpoint: "https://web.push.apple.com/live-device",
          p256dh: ua1.getPublicKey().toString("base64url"),
          auth: crypto.randomBytes(16).toString("base64url"),
        },
        {
          endpoint: "https://web.push.apple.com/expired-device",
          p256dh: ua2.getPublicKey().toString("base64url"),
          auth: crypto.randomBytes(16).toString("base64url"),
        },
      ],
      { title: "Bea is ready", body: "Say hi", url: "hivra://chat/inst-1" },
      { config: cfg, transport },
    );

    expect(res).toEqual({
      attempted: 2,
      sent: 1,
      failed: 1,
      pruned: 1,
      expiredEndpoints: ["https://web.push.apple.com/expired-device"],
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});
