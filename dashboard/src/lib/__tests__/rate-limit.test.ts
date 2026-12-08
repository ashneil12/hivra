import { enforceRateLimit, getIP, reserveFailureBudget, reserveRateLimit, resetFailureBudget } from "../rate-limit";
import { NextRequest } from "next/server";

describe("Rate Limiting Utility", () => {
  let dateNowSpy: jest.SpyInstance;

  beforeEach(() => {
    dateNowSpy = jest.spyOn(Date, "now").mockReturnValue(1000000000);
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
  });

  test("should allow requests under the limit", () => {
    for (let i = 0; i < 5; i++) {
      const res = enforceRateLimit("test_ip", { limit: 5, windowMs: 60000 });
      expect(res.success).toBe(true);
    }
  });

  test("should block requests exceeding the limit", () => {
    // 6th request should fail
    const res = enforceRateLimit("test_ip", { limit: 5, windowMs: 60000 });
    expect(res.success).toBe(false);
  });

  test("says how long a refused request must wait", () => {
    const config = { limit: 1, windowMs: 60_000 };
    expect(enforceRateLimit("retry_after_key", config).success).toBe(true);
    dateNowSpy.mockReturnValue(1000000000 + 15_000);
    expect(enforceRateLimit("retry_after_key", config)).toEqual({ success: false, retryAfterMs: 45_000 });
  });

  test("should allow requests after the window expires", () => {
    // Advance time beyond window
    dateNowSpy.mockReturnValue(1000000000 + 60001);
    const res = enforceRateLimit("test_ip", { limit: 5, windowMs: 60000 });
    expect(res.success).toBe(true);
  });
});

describe("getIP reads only the address the hosting platform wrote", () => {
  const ENV_KEYS = ["VERCEL", "HIVRA_TRUSTED_CLIENT_ADDRESS_HEADER"] as const;
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  function request(headers: Record<string, string>): NextRequest {
    const req = new NextRequest("http://localhost");
    for (const [name, value] of Object.entries(headers)) req.headers.set(name, value);
    return req;
  }

  describe("on Vercel", () => {
    beforeEach(() => {
      process.env.VERCEL = "1";
    });

    test("uses Vercel's x-vercel-forwarded-for and ignores a client cf-connecting-ip", () => {
      expect(getIP(request({
        "cf-connecting-ip": "198.51.100.5",
        "x-vercel-forwarded-for": "203.0.113.20",
        "x-real-ip": "203.0.113.20",
        "x-forwarded-for": "203.0.113.20",
      }))).toBe("203.0.113.20");
    });

    test("rotating a spoofed cf-connecting-ip never changes the key", () => {
      const keys = new Set(
        ["198.51.100.1", "198.51.100.2", "2001:db8::9", "not-an-ip"].map((spoofed) =>
          getIP(request({ "cf-connecting-ip": spoofed, "x-vercel-forwarded-for": "203.0.113.21" })),
        ),
      );
      expect([...keys]).toEqual(["203.0.113.21"]);
    });

    test("falls back to Vercel's x-real-ip, then the rightmost x-forwarded-for hop", () => {
      expect(getIP(request({ "cf-connecting-ip": "198.51.100.5", "x-real-ip": "203.0.113.22" }))).toBe("203.0.113.22");
      expect(getIP(request({ "cf-connecting-ip": "198.51.100.5", "x-forwarded-for": "198.51.100.6, 203.0.113.23" })))
        .toBe("203.0.113.23");
    });
  });

  describe("self-hosted with a named trusted header", () => {
    test("reads only that header's rightmost hop", () => {
      process.env.HIVRA_TRUSTED_CLIENT_ADDRESS_HEADER = "X-Client-Address";
      expect(getIP(request({
        "cf-connecting-ip": "198.51.100.5",
        "x-real-ip": "198.51.100.6",
        "x-forwarded-for": "198.51.100.7",
        "x-client-address": "198.51.100.8, 203.0.113.24",
      }))).toBe("203.0.113.24");
    });
  });

  describe("with no platform header configured", () => {
    test("never reads cf-connecting-ip or x-real-ip, which any client can send", () => {
      expect(getIP(request({ "cf-connecting-ip": "198.51.100.5" }))).toBe("127.0.0.1");
      expect(getIP(request({ "x-real-ip": "198.51.100.6" }))).toBe("127.0.0.1");
      expect(getIP(request({
        "cf-connecting-ip": "198.51.100.5",
        "x-real-ip": "198.51.100.6",
        "x-forwarded-for": "203.0.113.25",
      }))).toBe("203.0.113.25");
    });

    test("uses the rightmost x-forwarded-for hop, the one the nearest proxy appended", () => {
      expect(getIP(request({ "x-forwarded-for": "10.240.0.1, 10.240.0.2" }))).toBe("10.240.0.2");
    });

    test("a client-prepended x-forwarded-for entry cannot choose the key", () => {
      const keys = new Set(
        ["198.51.100.1", "198.51.100.2", "2001:db8::9"].map((spoofed) =>
          getIP(request({ "x-forwarded-for": `${spoofed}, 203.0.113.26` })),
        ),
      );
      expect([...keys]).toEqual(["203.0.113.26"]);
    });

    test("never walks left past an invalid rightmost hop", () => {
      expect(getIP(request({ "x-forwarded-for": "198.51.100.7,or(status.eq.active)" }))).toBe("127.0.0.1");
    });
  });

  test("strips a port and unwraps an IPv4-mapped address", () => {
    expect(getIP(request({ "x-forwarded-for": "203.0.113.7:443" }))).toBe("203.0.113.7");
    expect(getIP(request({ "x-forwarded-for": "[2001:db8::1]:443" }))).toBe("2001:db8::1");
    expect(getIP(request({ "x-forwarded-for": "::ffff:203.0.113.8" }))).toBe("203.0.113.8");
  });

  test("defaults to 127.0.0.1 when there is no usable address", () => {
    expect(getIP(request({}))).toBe("127.0.0.1");
    expect(getIP(request({ "x-forwarded-for": "definitely-not-an-ip" }))).toBe("127.0.0.1");
  });
});

describe("reserveRateLimit", () => {
  let now = 2_000_000_000;
  let dateNowSpy: jest.SpyInstance;
  const config = { limit: 1, windowMs: 15 * 60_000 };

  beforeEach(() => {
    dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => dateNowSpy.mockRestore());

  test("gives a failed run's slot back so it can be retried at once", () => {
    const first = reserveRateLimit("reserve_failed", config);
    if (!first.success) throw new Error("expected a reservation");
    first.settle("failed");
    now += 1_000;
    expect(reserveRateLimit("reserve_failed", config).success).toBe(true);
  });

  test("keeps a successful run's slot for the rest of the window", () => {
    const first = reserveRateLimit("reserve_succeeded", config);
    if (!first.success) throw new Error("expected a reservation");
    first.settle("succeeded");
    now += 60_000;
    expect(reserveRateLimit("reserve_succeeded", config)).toEqual({
      success: false,
      retryAfterMs: 14 * 60_000,
      inFlight: false,
      reason: "recent_success",
    });
    now += 14 * 60_000 + 1;
    expect(reserveRateLimit("reserve_succeeded", config).success).toBe(true);
  });

  // Review of slice 5: the window started at the first reservation, so a run
  // that failed at 0:00 followed by a success at 14:30 let a third run in at
  // 15:01, 31 seconds after the success.
  test("restarts the window when a run succeeds", () => {
    const failed = reserveRateLimit("reserve_restart", config);
    if (!failed.success) throw new Error("expected a reservation");
    failed.settle("failed");
    now += 14 * 60_000 + 30_000;
    const succeeded = reserveRateLimit("reserve_restart", config);
    if (!succeeded.success) throw new Error("expected a reservation");
    succeeded.settle("succeeded");
    now += 31_000;
    expect(reserveRateLimit("reserve_restart", config)).toEqual({
      success: false,
      retryAfterMs: 15 * 60_000 - 31_000,
      inFlight: false,
      reason: "recent_success",
    });
  });

  test("caps failed runs per window when asked to", () => {
    const capped = { ...config, failureLimit: 3 };
    const started = now;
    for (let run = 0; run < 3; run += 1) {
      const attempt = reserveRateLimit("reserve_failure_cap", capped);
      if (!attempt.success) throw new Error("expected a reservation");
      attempt.settle("failed");
      now += 60_000;
    }
    expect(reserveRateLimit("reserve_failure_cap", capped)).toEqual({
      success: false,
      retryAfterMs: started + 15 * 60_000 - now,
      inFlight: false,
      reason: "repeated_failures",
    });
    now = started + 15 * 60_000 + 1;
    expect(reserveRateLimit("reserve_failure_cap", capped).success).toBe(true);
  });

  test("clears the failure count when a run succeeds", () => {
    const capped = { limit: 1, windowMs: 60_000, failureLimit: 2 };
    for (let run = 0; run < 2; run += 1) {
      const attempt = reserveRateLimit("reserve_failure_clear", capped);
      if (!attempt.success) throw new Error("expected a reservation");
      attempt.settle(run === 0 ? "failed" : "succeeded");
    }
    now += 60_001;
    const failed = reserveRateLimit("reserve_failure_clear", capped);
    if (!failed.success) throw new Error("expected a reservation");
    failed.settle("failed");
    // One failure since the success, under the cap of two.
    expect(reserveRateLimit("reserve_failure_clear", capped).success).toBe(true);
  });

  test("leaves failures uncapped without a failure limit", () => {
    for (let run = 0; run < 20; run += 1) {
      const attempt = reserveRateLimit("reserve_uncapped", config);
      if (!attempt.success) throw new Error("expected a reservation");
      attempt.settle("failed");
    }
  });

  test("refuses a concurrent run, even across a window rollover", () => {
    const first = reserveRateLimit("reserve_concurrent", config);
    if (!first.success) throw new Error("expected a reservation");
    expect(reserveRateLimit("reserve_concurrent", config)).toMatchObject({ success: false, inFlight: true });
    now += 16 * 60_000;
    expect(reserveRateLimit("reserve_concurrent", config)).toMatchObject({ success: false, inFlight: true });
    first.settle("failed");
    expect(reserveRateLimit("reserve_concurrent", config).success).toBe(true);
  });

  test("keeps a run that is still within maxInFlightMs through the hourly cleanup", () => {
    dateNowSpy.mockRestore();
    jest.useFakeTimers({ now: 3_000_000_000 });
    try {
      jest.isolateModules(() => {
        // A fresh module so its cleanup interval runs on the fake clock.
        const { reserveRateLimit: reserve } = jest.requireActual("../rate-limit") as typeof import("../rate-limit");
        const longConfig = { ...config, maxInFlightMs: 3 * 60 * 60_000 };
        const running = reserve("reserve_cleanup", longConfig);
        if (!running.success) throw new Error("expected a reservation");
        jest.advanceTimersByTime(2 * 60 * 60_000);
        expect(reserve("reserve_cleanup", longConfig)).toMatchObject({ success: false, inFlight: true });
        running.settle("failed");
        expect(reserve("reserve_cleanup", longConfig).success).toBe(true);
      });
    } finally {
      jest.useRealTimers();
      dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    }
  });

  test("expires an abandoned reservation after maxInFlightMs and keeps late settle safe", () => {
    const bounded = { limit: 1, windowMs: 60_000, maxInFlightMs: 5 * 60_000 };
    const abandoned = reserveRateLimit("reserve_abandoned", bounded);
    if (!abandoned.success) throw new Error("expected a reservation");

    now += 4 * 60_000;
    expect(reserveRateLimit("reserve_abandoned", bounded)).toMatchObject({
      success: false,
      inFlight: true,
      reason: "in_flight",
    });

    now += 60_001;
    const replacement = reserveRateLimit("reserve_abandoned", bounded);
    if (!replacement.success) throw new Error("expected abandoned slot to expire");

    // Late settle from the expired reservation must not release or corrupt the replacement.
    abandoned.settle("failed");
    expect(reserveRateLimit("reserve_abandoned", bounded)).toMatchObject({
      success: false,
      inFlight: true,
      reason: "in_flight",
    });

    replacement.settle("failed");
    expect(reserveRateLimit("reserve_abandoned", bounded).success).toBe(true);
  });

  test("evicts abandoned reservations during periodic cleanup once maxInFlightMs elapses", () => {
    dateNowSpy.mockRestore();
    jest.useFakeTimers({ now: 3_500_000_000 });
    try {
      jest.isolateModules(() => {
        const { reserveRateLimit: reserve } = jest.requireActual("../rate-limit") as typeof import("../rate-limit");
        const abandoned = reserve("reserve_cleanup_expired", config);
        if (!abandoned.success) throw new Error("expected a reservation");
        // Default maxInFlightMs is 30m for a 15m window; after 2h cleanup evicts the stale entry.
        jest.advanceTimersByTime(2 * 60 * 60_000);
        const next = reserve("reserve_cleanup_expired", config);
        expect(next.success).toBe(true);
        // Settling the already-expired reservation does not affect the new one.
        abandoned.settle("succeeded");
        expect(reserve("reserve_cleanup_expired", config)).toMatchObject({
          success: false,
          inFlight: true,
        });
      });
    } finally {
      jest.useRealTimers();
      dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    }
  });

  test("settles once", () => {
    const first = reserveRateLimit("reserve_once", { limit: 2, windowMs: 60_000 });
    const second = reserveRateLimit("reserve_once", { limit: 2, windowMs: 60_000 });
    if (!first.success || !second.success) throw new Error("expected reservations");
    first.settle("failed");
    first.settle("failed");
    // Only the first failure gave a slot back, so the second run still counts.
    expect(reserveRateLimit("reserve_once", { limit: 2, windowMs: 60_000 }).success).toBe(true);
    expect(reserveRateLimit("reserve_once", { limit: 2, windowMs: 60_000 }).success).toBe(false);
  });

  test("records cooldown when a slow run settles succeeded after maxInFlightMs without disturbing inFlightSlots", () => {
    const bounded = { limit: 1, windowMs: 15 * 60_000, maxInFlightMs: 5 * 60_000 };
    const slow = reserveRateLimit("reserve_late_success", bounded);
    if (!slow.success) throw new Error("expected a reservation");

    // Past maxInFlightMs so the in-flight slot expires before settle() runs.
    now += 6 * 60_000;
    slow.settle("succeeded");
    // Double settle must be a no-op and must not push the cooldown further out.
    now += 30_000;
    slow.settle("succeeded");

    expect(reserveRateLimit("reserve_late_success", bounded)).toEqual({
      success: false,
      retryAfterMs: 15 * 60_000 - 30_000,
      inFlight: false,
      reason: "recent_success",
    });

    now += 15 * 60_000 - 30_000 + 1;
    expect(reserveRateLimit("reserve_late_success", bounded).success).toBe(true);
  });

  test("still counts late failed settlements after maxInFlightMs toward failureLimit without double-decrementing count", () => {
    const bounded = { limit: 1, windowMs: 15 * 60_000, maxInFlightMs: 2 * 60_000, failureLimit: 2 };
    const first = reserveRateLimit("reserve_late_fail", bounded);
    if (!first.success) throw new Error("expected first reservation");

    now += 3 * 60_000;
    first.settle("failed");
    // Double settle must not increment failures twice.
    first.settle("failed");

    const second = reserveRateLimit("reserve_late_fail", bounded);
    if (!second.success) throw new Error("expected second reservation");
    now += 3 * 60_000;
    second.settle("failed");

    expect(reserveRateLimit("reserve_late_fail", bounded)).toMatchObject({
      success: false,
      inFlight: false,
      reason: "repeated_failures",
    });
  });
});

describe("failure budget", () => {
  const config = { maxAttempts: 3, windowMs: 60_000, maxLockoutMs: 4 * 60_000 };
  let clock: number;
  let dateNowSpy: jest.SpyInstance;

  beforeEach(() => {
    clock = 2_000_000_000;
    dateNowSpy = jest.spyOn(Date, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
  });

  test("refuses attempts once the budget is spent and says how long to wait", () => {
    expect(reserveFailureBudget("budget_refuse", config).success).toBe(true);
    expect(reserveFailureBudget("budget_refuse", config).success).toBe(true);
    expect(reserveFailureBudget("budget_refuse", config).success).toBe(true);

    clock += 10_000;
    const refused = reserveFailureBudget("budget_refuse", config);
    expect(refused).toEqual({ success: false, retryAfterMs: 50_000 });
  });

  test("a successful attempt clears the budget", () => {
    reserveFailureBudget("budget_reset", config);
    reserveFailureBudget("budget_reset", config);
    resetFailureBudget("budget_reset");

    expect(reserveFailureBudget("budget_reset", config).success).toBe(true);
    expect(reserveFailureBudget("budget_reset", config).success).toBe(true);
    expect(reserveFailureBudget("budget_reset", config).success).toBe(true);
  });

  test("each repeat lockout doubles and stops at the cap", () => {
    // Lockouts run 60s, 120s, 240s, then stay at the 240s cap.
    lockAfterThree("budget_double");
    clock += 60_001;
    lockAfterThree("budget_double");
    expect(reserveFailureBudget("budget_double", config)).toEqual({ success: false, retryAfterMs: 120_000 });

    clock += 120_001;
    lockAfterThree("budget_double");
    expect(reserveFailureBudget("budget_double", config)).toEqual({ success: false, retryAfterMs: 240_000 });

    clock += 240_001;
    lockAfterThree("budget_double");
    expect(reserveFailureBudget("budget_double", config)).toEqual({ success: false, retryAfterMs: 240_000 });
  });

  test("a gap with no counted attempt forgets the attempts so far", () => {
    reserveFailureBudget("budget_quiet", config);
    reserveFailureBudget("budget_quiet", config);

    clock += 60_001;
    expect(reserveFailureBudget("budget_quiet", config).success).toBe(true);
    expect(reserveFailureBudget("budget_quiet", config).success).toBe(true);
  });

  test("an hour without a lockout starts the backoff again", () => {
    lockAfterThree("budget_again");
    clock += 60 * 60 * 1000 + 60_001;

    // The next lockout is the first one again: 60 seconds, not 120.
    lockAfterThree("budget_again");
    clock += 60_001;
    expect(reserveFailureBudget("budget_again", config).success).toBe(true);
  });

  function lockAfterThree(identifier: string) {
    reserveFailureBudget(identifier, config);
    reserveFailureBudget(identifier, config);
    reserveFailureBudget(identifier, config);
  }
});

describe("Wave 12: RFC 7239 Forwarded parsing", () => {
  it("extracts client IP from semicolon-delimited Forwarded header", () => {
    const req = new Request("https://example.com/api/test", {
      headers: { forwarded: 'for="198.51.100.7:443";proto=https;by=203.0.113.1' },
    });
    expect(getIP(req, { HIVRA_TRUSTED_CLIENT_ADDRESS_HEADER: "forwarded" })).toBe("198.51.100.7");
  });
});
