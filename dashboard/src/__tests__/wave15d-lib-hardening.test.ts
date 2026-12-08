import { detectDesktopPlatform } from "@/lib/desktop/detect-platform";
import { checkTelegramToken } from "@/lib/tools/agent-tools/bot-connect-wizard";
import { boxHostname } from "@/lib/services/cloudflare-tunnel";
import { getCloudflareDnsConfig } from "@/lib/services/cloudflare-dns";
import { requestManagedVeniceSummary } from "@/lib/billing/managed-venice-client";
import { requestSubscriptionCheckout } from "@/lib/billing/client";

describe("wave15d dashboard/src/lib hardening regressions", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("detectDesktopPlatform trims huge leading/trailing quote strings in linear time", () => {
    const huge = '"'.repeat(40_000) + "macOS" + '"'.repeat(40_000);
    expect(detectDesktopPlatform({ secChUaPlatform: huge, userAgent: null })).toBe("macos");
  });

  it("bot-connect-wizard trims huge leading/trailing quotes without regex backtracking", () => {
    const huge = "'".repeat(40_000) + "123456:ABCDEF_valid_token_placeholder_01234" + "'".repeat(40_000);
    const res = checkTelegramToken(huge);
    expect(res.details.some((n) => /Quotes around the token/i.test(n))).toBe(true);
  });

  it("boxHostname and getCloudflareDnsConfig trim edge dots/dashes cleanly in linear time", () => {
    expect(boxHostname("---my--box---", "...example.com...", "...agents.canary.example.com...")).toBe(
      "agents-canary-my-box.example.com",
    );
    const cfg = getCloudflareDnsConfig({
      CLOUDFLARE_API_TOKEN: "tok",
      CLOUDFLARE_ZONE_ID: "zone",
      CLOUDFLARE_DNS_DOMAIN: "...example.com...",
    });
    expect(cfg?.domain).toBe("example.com");
  });

  it("billing client and managed-venice client attach AbortSignal timeout to requests", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    global.fetch = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: "temporarily unavailable" }),
      } as unknown as Response;
    });

    await requestSubscriptionCheckout("operator", "monthly");
    await requestManagedVeniceSummary();

    expect(calls).toHaveLength(2);
    expect(calls[0].init?.signal).toBeDefined();
    expect(calls[1].init?.signal).toBeDefined();
    expect(calls[1].init?.cache).toBe("no-store");
  });
});
