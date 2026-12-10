import {
  CONSOLE_LOCK_COOKIE,
  createConsoleUnlockToken,
  isConsoleUnlockedFromRequest,
  verifyConsoleUnlockToken,
} from "../console-lock";

describe("console-lock", () => {
  const secret = "hivra-console-lock-unit-test-secret-key-32-chars-minimum";

  it("mints, verifies, rejects wrong user/tamper, and enforces 15-min TTL", () => {
    const now = 1_700_000_000;
    const token = createConsoleUnlockToken({ userId: "op-1", secret, nowSeconds: now });

    expect(verifyConsoleUnlockToken({ token, expectedUserId: "op-1", secret, nowSeconds: now + 60 })).toEqual({
      unlocked: true,
      unlockedUntil: now + 900,
    });
    expect(verifyConsoleUnlockToken({ token, expectedUserId: "op-2", secret, nowSeconds: now + 60 }).unlocked).toBe(false);
    expect(verifyConsoleUnlockToken({ token: `${token}x`, expectedUserId: "op-1", secret, nowSeconds: now + 60 }).unlocked).toBe(false);
    expect(verifyConsoleUnlockToken({ token, expectedUserId: "op-1", secret, nowSeconds: now + 901 }).unlocked).toBe(false);

    const req = new Request("http://127.0.0.1:3000/api/security/console-unlock", {
      headers: { cookie: `${CONSOLE_LOCK_COOKIE}=${token}` },
    });
    expect(isConsoleUnlockedFromRequest(req, "op-1", { secret, nowSeconds: now + 10 }).unlocked).toBe(true);
  });
});

describe("Wave 12: console lock rejects public default JWT secret", () => {
  it("throws when asked to sign with PUBLIC_SUPABASE_DEFAULT_JWT_SECRET", () => {
    const { PUBLIC_SUPABASE_DEFAULT_JWT_SECRET } = require("@/lib/self-host/config");
    expect(() => createConsoleUnlockToken({ userId: "op-1", secret: PUBLIC_SUPABASE_DEFAULT_JWT_SECRET })).toThrow();
  });
});
