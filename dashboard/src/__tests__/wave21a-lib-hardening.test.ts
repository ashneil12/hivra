import { formatRawTokenBalance } from "@/lib/billing/token-holdings";
import { responsesUsageObserver } from "@/lib/venice/responses-protocol";
import { MissingVeniceUsageError } from "@/lib/venice/cost-estimator";
import { readOmarchyRefreshHostStatus } from "@/lib/hivra/prepared-omarchy-refresh-contract";
import { parseProviderShutdownReadiness } from "@/lib/infrastructure/provider-shutdown-readiness";
import { checkDiscordToken } from "@/lib/tools/agent-tools/bot-connect-wizard";
import { boxLoginStartRaw, setBoxRestorePoints } from "@/lib/hivra/agent-api";
import { verifyRequest } from "@/lib/abuse/fingerprint";
import { fetchClerkUser } from "@/lib/recovery/lifecycle-email-sweep";

describe("Wave 21a lib hardening regressions", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test("formatRawTokenBalance handles decimals=0 and malformed inputs without throwing", () => {
    expect(formatRawTokenBalance("100", 0)).toBe("100");
    expect(formatRawTokenBalance("-42", 0)).toBe("-42");
    expect(formatRawTokenBalance("1500000", 6)).toBe("1.5");
    expect(formatRawTokenBalance("not-a-bigint", 18)).toBe("0");
    expect(formatRawTokenBalance("", 18)).toBe("0");
  });

  test("responsesUsageObserver throws MissingVeniceUsageError (not raw SyntaxError) on malformed SSE JSON", () => {
    const observer = responsesUsageObserver();
    const enc = new TextEncoder();
    expect(() => observer.feed(enc.encode("data: {malformed-json\n\n"))).toThrow(MissingVeniceUsageError);
  });

  test("readOmarchyRefreshHostStatus throws prepared_refresh_unconfirmed on malformed JSON marker", () => {
    expect(() => readOmarchyRefreshHostStatus("HIVRA_PREPARED_OMARCHY_REFRESH_V1 {broken")).toThrow(
      "prepared_refresh_unconfirmed",
    );
  });

  test("parseProviderShutdownReadiness throws structured error on malformed JSON receipt", () => {
    expect(() => parseProviderShutdownReadiness("HIVRA_PROVIDER_SHUTDOWN_READINESS_V1 {broken")).toThrow(
      "Invalid shutdown readiness receipt",
    );
  });

  test("checkDiscordToken trims Bot prefix and surrounding quotes linearly", () => {
    const res = checkDiscordToken('Bot "123456789012345678"');
    expect(res.level).toBe("wrong");
    expect(res.details.length).toBeGreaterThanOrEqual(1);
  });

  test("boxLoginStartRaw, setBoxRestorePoints, verifyRequest, and fetchClerkUser enforce redirect: error", async () => {
    const seenRedirects: unknown[] = [];
    let cancelCalls = 0;
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      return {
        ok: false,
        status: 500,
        body: {
          cancel: async () => {
            cancelCalls += 1;
          },
        },
        json: async () => ({ error: "boom" }),
      } as unknown as Response;
    }) as typeof fetch;

    await expect(boxLoginStartRaw("https://box.example.test", "tok")).rejects.toThrow();
    const restoreRes = await setBoxRestorePoints("https://box.example.test", true, "tok");
    expect(restoreRes.ok).toBe(false);

    const prevKey = process.env.FINGERPRINT_SECRET_KEY;
    process.env.FINGERPRINT_SECRET_KEY = "fp-test-secret";
    try {
      const fp = await verifyRequest("req-123");
      expect(fp).toBeNull();
    } finally {
      if (prevKey === undefined) delete process.env.FINGERPRINT_SECRET_KEY;
      else process.env.FINGERPRINT_SECRET_KEY = prevKey;
    }

    await expect(fetchClerkUser("sk_test_123", "user_1")).rejects.toThrow(/Clerk user fetch failed/);

    expect(seenRedirects).toEqual(["error", "error", "error", "error"]);
    expect(cancelCalls).toBe(2);
  });
});
