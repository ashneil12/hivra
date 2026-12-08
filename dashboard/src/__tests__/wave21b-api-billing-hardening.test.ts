import { NextRequest } from "next/server";
import { submitBankrTransfer, waitForTransferReceipt } from "@/lib/billing/bankr-withdraw-helpers";
import { mintScopedTransferApiKey } from "@/lib/billing/bankr-withdraw";

jest.mock("@/lib/infrastructure/cli-auth", () => ({
  extractCliHubToken: jest.fn(() => "tok_test"),
  authenticateCliHubToken: jest.fn(async () => ({ userId: "user_w21b", tokenId: "tok_1", scopes: ["*"] })),
  resolvePublicHubOrigin: jest.fn(() => "https://hub.example.test"),
}));
jest.mock("@/lib/infrastructure/cli-mcp", () => ({
  handleCliMcpPayload: jest.fn(async () => {
    throw new Error("SECRET_SQL_ERROR: relation internal_secrets does not exist");
  }),
}));

describe("Wave 21b API & billing hardening regressions", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("POST /api/cli/mcp masks internal error messages on HTTP 500 JSON-RPC error", async () => {
    const { POST } = await import("@/app/api/cli/mcp/route");
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const req = new NextRequest("http://localhost:3000/api/cli/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toMatch(/no-store/i);
      const body = await res.json();
      expect(body.error.message).toBe("Internal error");
      expect(JSON.stringify(body)).not.toContain("SECRET_SQL_ERROR");
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  test("submitBankrTransfer, waitForTransferReceipt, and mintScopedTransferApiKey enforce redirect: error and timeout + body cancel", async () => {
    const seenInits: RequestInit[] = [];
    let cancelCount = 0;
    const mockFetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      seenInits.push(init ?? {});
      return {
        ok: false,
        status: 502,
        body: {
          cancel: async () => {
            cancelCount += 1;
          },
        },
        text: async () => "bad gateway",
        json: async () => ({}),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    await expect(
      submitBankrTransfer({
        apiKey: "bk_live_test",
        tokenAddress: "0x0000000000000000000000000000000000000001",
        recipientAddress: "0x0000000000000000000000000000000000000002",
        amountDisplay: "1.0",
        env: { BANKR_PARTNER_KEY: "pk_test", BANKR_API_BASE_URL: "https://bankr.example.test" },
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/Bankr transfer failed/);

    const receiptStatus = await waitForTransferReceipt({
      txHash: "0x" + "a".repeat(64),
      rpcUrl: "https://rpc.example.test",
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
      attempts: 1,
    });
    expect(receiptStatus).toBe("pending");
    expect(cancelCount).toBe(1);

    await expect(
      mintScopedTransferApiKey({
        bankrWalletId: "wal_1",
        recipientAddress: "0x0000000000000000000000000000000000000002",
        env: { BANKR_PARTNER_KEY: "pk_test", BANKR_API_BASE_URL: "https://bankr.example.test" },
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/Bankr API key mint failed/);

    expect(seenInits.map((i) => i.redirect)).toEqual(["error", "error", "error"]);
    expect(seenInits.every((i) => Boolean(i.signal))).toBe(true);
  });
});
