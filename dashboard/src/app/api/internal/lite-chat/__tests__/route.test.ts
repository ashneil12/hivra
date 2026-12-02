import {
  DEFAULT_LITE_MANAGED_VENICE_MODEL,
  LITE_CHAT_CALLBACK_PATH,
  LITE_CHAT_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";

const mockResolveEntitlement = jest.fn();
const mockGetWalletSummary = jest.fn();
const mockDebitWallet = jest.fn();
const mockClaimStarter = jest.fn();
const mockConsumeStarter = jest.fn();
const mockResolveUpstreamKey = jest.fn();

jest.mock("@/lib/hivra/canonical-git-canary", () => ({
  isCanonicalGitCanaryDeployment: () => false,
}));

jest.mock("@/lib/lite-agents/canary-qa", () => ({
  readCanaryLiteQaConfig: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/lite-agents/entitlement", () => ({
  resolveLiteAgentEntitlement: (...args: unknown[]) => mockResolveEntitlement(...args),
}));

jest.mock("@/lib/billing/managed-venice-wallets", () => ({
  getManagedVeniceWalletSummary: (...args: unknown[]) => mockGetWalletSummary(...args),
  debitManagedVeniceWallet: (...args: unknown[]) => mockDebitWallet(...args),
}));

jest.mock("@/lib/billing/cloud-holder-eligibility", () => ({
  claimCloudStarterAllowance: (...args: unknown[]) => mockClaimStarter(...args),
  consumeCloudStarterAllowance: (...args: unknown[]) => mockConsumeStarter(...args),
}));

jest.mock("@/lib/venice/upstream-keys", () => ({
  resolveManagedVeniceUpstreamKey: (...args: unknown[]) => mockResolveUpstreamKey(...args),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            order: () => ({
              limit: () => ({
                maybeSingle: async () => ({
                  data: { wallet_address: "0x1111111111111111111111111111111111111111" },
                  error: null,
                }),
              }),
            }),
          }),
        }),
      }),
    }),
  },
}));

import { POST } from "../route";

const SECRET = "s".repeat(64);

function signedRequest(bodyObj: Record<string, unknown>, secret = SECRET) {
  const body = JSON.stringify(bodyObj);
  const headers = liteSignatureHeaders(
    secret,
    "POST",
    LITE_CHAT_CALLBACK_PATH,
    "user_alice",
    body,
    Date.now(),
    LITE_CHAT_SIGNATURE_VERSION,
  );
  return new Request("https://canary.hermesos.cloud/api/internal/lite-chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("POST /api/internal/lite-chat", () => {
  const prevUrl = process.env.HIVRA_LITE_AGENT_URL;
  const prevSecret = process.env.HIVRA_LITE_AGENT_SECRET;
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.HIVRA_LITE_AGENT_URL = "https://lite-agent-canary.hivra.workers.dev";
    process.env.HIVRA_LITE_AGENT_SECRET = SECRET;
    mockResolveUpstreamKey.mockReturnValue({ key: "venice-live-key", source: "pool", index: 0, poolSize: 1 });
    mockGetWalletSummary.mockResolvedValue({
      accountId: "acct_1",
      card: { availableMicroUsd: 0 },
      hermesos: { availableMicroUsd: 0 },
    });
    mockResolveEntitlement.mockResolvedValue({
      allowed: false,
      tier: null,
      starterAllowance: { claimed: false, remainingMicroUsd: 0, remainingDailyMicroUsd: 0 },
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  afterAll(() => {
    if (prevUrl === undefined) delete process.env.HIVRA_LITE_AGENT_URL;
    else process.env.HIVRA_LITE_AGENT_URL = prevUrl;
    if (prevSecret === undefined) delete process.env.HIVRA_LITE_AGENT_SECRET;
    else process.env.HIVRA_LITE_AGENT_SECRET = prevSecret;
  });

  it("fails closed with 404 on unsigned or wrongly signed requests", async () => {
    const unsigned = new Request("https://canary.hermesos.cloud/api/internal/lite-chat", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect((await POST(unsigned)).status).toBe(404);
    expect((await POST(signedRequest({ messages: [{ role: "user", content: "hi" }] }, "x".repeat(64)))).status).toBe(404);
  });

  it("returns 402 managed_credits_required when neither starter allowance nor Managed Venice wallet has funds", async () => {
    const res = await POST(signedRequest({ messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "managed_credits_required" });
  });

  it("auto-claims starter allowance, calls Venice with deepseek-v4-1-flash, and consumes starter allowance", async () => {
    mockResolveEntitlement.mockResolvedValue({
      allowed: true,
      tier: "starter",
      starterAllowance: { claimed: false, remainingMicroUsd: 1_000_000, remainingDailyMicroUsd: 250_000 },
    });
    mockClaimStarter.mockResolvedValue({ ok: true, alreadyClaimed: false });
    mockConsumeStarter.mockResolvedValue({ ok: true, reason: "consumed" });

    const upstreamCalls: Array<{ model: string }> = [];
    global.fetch = jest.fn(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      upstreamCalls.push({ model: parsed.model });
      return new Response(
        JSON.stringify({
          id: "chatcmpl_1",
          model: parsed.model,
          choices: [{ message: { role: "assistant", content: "Hello from DeepSeek 4.1 Flash!" } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const res = await POST(
      signedRequest({
        model: "deepseek-v4-1-flash",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    expect(res.status).toBe(200);
    expect(upstreamCalls).toEqual([{ model: DEFAULT_LITE_MANAGED_VENICE_MODEL }]);
    expect(mockClaimStarter).toHaveBeenCalledWith({
      userId: "user_alice",
      walletAddress: "0x1111111111111111111111111111111111111111",
    });
    expect(mockConsumeStarter).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_alice", costMicroUsd: expect.any(Number) }),
    );
    expect(mockDebitWallet).not.toHaveBeenCalled();
  });

  it("debits Managed Venice card wallet and falls back to deepseek-v4-flash on upstream 5xx", async () => {
    mockGetWalletSummary.mockResolvedValue({
      accountId: "acct_card",
      card: { availableMicroUsd: 5_000_000 },
      hermesos: { availableMicroUsd: 0 },
    });
    mockDebitWallet.mockResolvedValue({});

    const attemptedModels: string[] = [];
    global.fetch = jest.fn(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      attemptedModels.push(parsed.model);
      if (attemptedModels.length === 1) {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl_2",
          model: parsed.model,
          choices: [{ message: { role: "assistant", content: "Fallback reply" } }],
          usage: { prompt_tokens: 200, completion_tokens: 100 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const res = await POST(signedRequest({ messages: [{ role: "user", content: "hi" }] }));
    expect(res.status).toBe(200);
    expect(attemptedModels).toEqual(["deepseek-v4-1-flash", "deepseek-v4-flash"]);
    expect(mockDebitWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_alice",
        walletType: "card",
      }),
    );
  });
});
