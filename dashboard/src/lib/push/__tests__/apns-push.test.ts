import crypto from "node:crypto";

jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import {
  apnsHostForEnvironment,
  buildApnsBody,
  formatStoredApnsToken,
  isApnsDeviceToken,
  parseStoredApnsToken,
  sendApnsPushNotifications,
  signApnsJwt,
  type ApnsTransport,
} from "../apns-push";

const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const TEST_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const TEST_CONFIG = {
  keyId: "ABC1234567",
  teamId: "9SB4XNH8C5",
  privateKeyPem: TEST_PEM,
  bundleId: "cloud.hivra.app",
};
const VALID_HEX = "a".repeat(64);

describe("apns-push helpers", () => {
  it("validates hex device tokens and rejects malformed inputs", () => {
    expect(isApnsDeviceToken(VALID_HEX)).toBe(true);
    expect(isApnsDeviceToken("A".repeat(64))).toBe(true);
    expect(isApnsDeviceToken("short")).toBe(false);
    expect(isApnsDeviceToken("z".repeat(64))).toBe(false);
    expect(isApnsDeviceToken("ExponentPushToken[abc]")).toBe(false);
  });

  it("formats and parses stored APNs tokens round-trip", () => {
    const stored = formatStoredApnsToken("A".repeat(64), "sandbox");
    expect(stored).toBe(`apns:sandbox:${VALID_HEX}`);
    expect(parseStoredApnsToken(stored)).toEqual({
      storedToken: stored,
      environment: "sandbox",
      deviceToken: VALID_HEX,
    });
  });

  it("maps sandbox and production to the right APNs hosts", () => {
    expect(apnsHostForEnvironment("production")).toBe("https://api.push.apple.com");
    expect(apnsHostForEnvironment("sandbox")).toBe("https://api.sandbox.push.apple.com");
  });

  it("signs a valid ES256 JWT verifiable with the EC public key", () => {
    const jwt = signApnsJwt(TEST_CONFIG, 1_700_000_000);
    const [headerB64, claimsB64, sigB64] = jwt.split(".");
    expect(JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"))).toEqual({
      alg: "ES256",
      kid: "ABC1234567",
    });
    expect(JSON.parse(Buffer.from(claimsB64, "base64url").toString("utf8"))).toEqual({
      iss: "9SB4XNH8C5",
      iat: 1_700_000_000,
    });
    const ok = crypto.verify(
      "sha256",
      Buffer.from(`${headerB64}.${claimsB64}`, "utf8"),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigB64, "base64url")
    );
    expect(ok).toBe(true);
  });

  it("builds the APNs alert envelope with deep-link url and custom data", () => {
    const parsed = JSON.parse(
      buildApnsBody({
        title: "Bea is ready — say hi",
        body: "Tap to chat",
        url: "hivra://chat/inst-1",
        data: { kind: "agent_ready", instanceId: "inst-1" },
      })
    );
    expect(parsed).toEqual({
      aps: {
        alert: { title: "Bea is ready — say hi", body: "Tap to chat" },
        sound: "default",
      },
      url: "hivra://chat/inst-1",
      kind: "agent_ready",
      instanceId: "inst-1",
    });
  });
});

describe("sendApnsPushNotifications", () => {
  it("delivers to sandbox/production hosts and collects 410/BadDeviceToken for pruning", async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce({ status: 410, reason: "Unregistered" })
      .mockResolvedValueOnce({ status: 400, reason: "BadDeviceToken" });
    const transport: ApnsTransport = { send };

    const targets = [
      { storedToken: `apns:sandbox:${VALID_HEX}`, deviceToken: VALID_HEX, environment: "sandbox" as const },
      { storedToken: `apns:production:${"b".repeat(64)}`, deviceToken: "b".repeat(64), environment: "production" as const },
      { storedToken: `apns:production:${"c".repeat(64)}`, deviceToken: "c".repeat(64), environment: "production" as const },
    ];

    const summary = await sendApnsPushNotifications(
      targets,
      { title: "Bea needs your OK", url: "hivra://approval/inst-1" },
      { userId: "user_1", config: TEST_CONFIG, transport }
    );

    expect(summary).toEqual({
      sent: 1,
      failed: 2,
      deadStoredTokens: [
        `apns:production:${"b".repeat(64)}`,
        `apns:production:${"c".repeat(64)}`,
      ],
    });
    expect(send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        host: "https://api.sandbox.push.apple.com",
        deviceToken: VALID_HEX,
        topic: "cloud.hivra.app",
      })
    );
  });

  it("degrades cleanly without throwing when APNs credentials are absent", async () => {
    const summary = await sendApnsPushNotifications(
      [{ storedToken: `apns:production:${VALID_HEX}`, deviceToken: VALID_HEX, environment: "production" }],
      { title: "hi" },
      { config: null }
    );
    expect(summary).toEqual({ sent: 0, failed: 1, deadStoredTokens: [] });
  });
});
