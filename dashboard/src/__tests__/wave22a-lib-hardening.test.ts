import { validateDeclaredExpiry } from "@/lib/infrastructure/credential-expiry-store";
import { validateProviderApiKey } from "@/lib/services/provider-validation";
import { validateComposioKey } from "@/lib/composio/connect";
import { lookupIp } from "@/lib/abuse/proxycheck";
import { sendTelegramWelcomeMessage } from "@/lib/hivra/agent-welcome";
import { scanActionablePackageCves } from "@/lib/security/cve-scanner";

describe("Wave 22a lib hardening regressions", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test("validateDeclaredExpiry rejects invalid/NaN calendar date strings instead of returning null", () => {
    const err = validateDeclaredExpiry({ mode: "date", date: "not-a-date" }, new Date("2026-12-08T00:00:00Z"));
    expect(err).toMatch(/valid calendar/i);
  });

  test("validateProviderApiKey, validateComposioKey, checkIpReputation, sendTelegramWelcomeMessage, and OSV scanner enforce redirect: error and drain bodies", async () => {
    const seenRedirects: unknown[] = [];
    let cancelCount = 0;
    const mockFetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      return {
        ok: false,
        status: 500,
        body: {
          cancel: async () => {
            cancelCount += 1;
          },
        },
        text: async () => "err",
        json: async () => ({}),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    global.fetch = mockFetch;

    await validateProviderApiKey("openai", "sk-test-123");
    await validateComposioKey("ck_test_123");

    const prevProxy = process.env.PROXYCHECK_API_KEY;
    process.env.PROXYCHECK_API_KEY = "pc-test-key";
    try {
      await lookupIp("198.51.100.10");
    } finally {
      if (prevProxy === undefined) delete process.env.PROXYCHECK_API_KEY;
      else process.env.PROXYCHECK_API_KEY = prevProxy;
    }

    await expect(
      sendTelegramWelcomeMessage({ botToken: "123:abc", ownerId: "99", text: "hi", fetchImpl: mockFetch }),
    ).rejects.toThrow(/Telegram welcome send failed/);

    await expect(
      scanActionablePackageCves(
        [{ name: "lodash", installedVersion: "4.17.20", candidateVersion: "4.17.21" }],
        { ecosystem: "npm" },
      ),
    ).rejects.toThrow(/OSV querybatch failed/);

    expect(seenRedirects).toEqual(["error", "error", "error", "error", "error"]);
    expect(cancelCount).toBeGreaterThanOrEqual(4);
  });
});
