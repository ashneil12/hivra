/**
 * @jest-environment node
 */
import { asBigInt } from "@/lib/billing/managed-venice-wallet-helpers";
import { readLatestSessionCountry, readVerifiedPrimaryEmail } from "@/lib/compliance/token-geo-gate";
import { callMemoryWorker } from "@/lib/memory/client";
import { publishBlockAttention, getAttentionInboxSnapshot } from "@/lib/attention-inbox-store";
import { ProfileService } from "@/lib/services/profile-service";

const mockFrom = jest.fn();
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

describe("Wave 18a lib hardening", () => {
  const origFetch = global.fetch;
  const origClerkKey = process.env.CLERK_SECRET_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CLERK_SECRET_KEY = "sk_test_example";
  });

  afterAll(() => {
    global.fetch = origFetch;
    if (origClerkKey === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = origClerkKey;
  });

  test("asBigInt returns 0n instead of throwing on NaN, Infinity, floats, and non-integer strings", () => {
    expect(asBigInt(Number.NaN)).toBe(0n);
    expect(asBigInt(Number.POSITIVE_INFINITY)).toBe(0n);
    expect(asBigInt(Number.NEGATIVE_INFINITY)).toBe(0n);
    expect(asBigInt("12.34")).toBe(0n);
    expect(asBigInt("not-a-number")).toBe(0n);
    expect(asBigInt("  42  ")).toBe(42n);
    expect(asBigInt(-9.7)).toBe(-9n);
  });

  test("token-geo-gate Clerk API calls enforce redirect: error to protect CLERK_SECRET_KEY", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => [],
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await readLatestSessionCountry("user_123");
    await readVerifiedPrimaryEmail("user_123");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("error");
    expect(fetchMock.mock.calls[1][1]?.redirect).toBe("error");
  });

  test("callMemoryWorker enforces redirect: error on HMAC-signed worker requests", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      status: 200,
      json: async () => ({ ok: true }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await callMemoryWorker(
      { url: "https://memory.example.test", secret: "test-secret" },
      "acct-1",
      "GET",
      "/admin/keys",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("error");
  });

  test("ProfileService.allocatePort throws on DB error instead of allocating colliding port from empty set", async () => {
    mockFrom.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      order: jest.fn().mockResolvedValue({ data: null, error: { message: "db down" } }),
    });
    await expect(ProfileService.allocatePort("inst-1")).rejects.toThrow("Failed to load allocated profile ports");
  });

  test("attention-inbox-store caps items Map to prevent unbounded memory growth", () => {
    for (let i = 0; i < 525; i++) {
      publishBlockAttention("inst-cap", `tab-${i}`, `Tab ${i}`, {
        recordId: `rec-${i}`,
        state: "done",
        app: "shell",
        title: "Done",
        msg: "",
        updatedAt: new Date(1700000000000 + i * 1000).toISOString(),
      });
    }
    expect(getAttentionInboxSnapshot().length).toBeLessThanOrEqual(500);
  });
});
