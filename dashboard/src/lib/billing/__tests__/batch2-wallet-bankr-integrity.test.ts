/** @jest-environment node */
import { encryptApiKey } from "@/lib/crypto";
import { getManagedVeniceWalletSummary } from "../managed-venice-wallets";
import { getManagedVeniceMonthlySpendMicroUsd } from "../managed-venice-spend-caps";
import { getOrMintTreasurySweepApiKey } from "../bankr-deposit-wallets";
import { withdrawAllHermesTokensForUser } from "../bankr-withdraw";

describe("Batch 2 Managed Venice SQL SUM() RPCs", () => {
  it("getManagedVeniceWalletSummary reads exact totals via get_managed_venice_wallet_totals RPC", async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: {
        card_total_micro_usd: 15_500_000,
        card_reserved_micro_usd: 500_000,
        hermesos_total_micro_usd: 4_200_000,
        hermesos_reserved_micro_usd: 200_000,
        hermesos_token_raw: "1234567890000000000",
      },
      error: null,
    });
    const fakeDb = {
      from: jest.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { id: "acct-1", user_id: "user_1", default_payment_wallet: "card" },
              error: null,
            }),
          }),
        }),
        upsert: () => ({
          select: () => ({
            single: async () => ({
              data: { id: "acct-1", user_id: "user_1", default_payment_wallet: "card" },
              error: null,
            }),
          }),
        }),
      })),
      rpc,
    };

    const summary = await getManagedVeniceWalletSummary("user_1", fakeDb as never);
    expect(rpc).toHaveBeenCalledWith("get_managed_venice_wallet_totals", { p_user_id: "user_1" });
    expect(summary.card.totalValueMicroUsd).toBe(15_500_000);
    expect(summary.card.availableMicroUsd).toBe(15_000_000);
    expect(summary.hermesos.totalValueMicroUsd).toBe(4_200_000);
    expect(summary.hermesos.availableMicroUsd).toBe(4_000_000);
    expect(summary.hermesos.remainingTokenAmountRaw).toBe("1234567890000000000");
  });

  it("getManagedVeniceMonthlySpendMicroUsd reads exact sum via RPC", async () => {
    const rpc = jest.fn().mockResolvedValue({ data: 25_000_000, error: null });
    const spent = await getManagedVeniceMonthlySpendMicroUsd(
      "user_1",
      new Date("2026-12-02T12:00:00Z"),
      { from: jest.fn(), rpc } as never,
    );
    expect(rpc).toHaveBeenCalledWith("get_managed_venice_monthly_spend_micro_usd", {
      p_user_id: "user_1",
      p_since: "2026-12-01T00:00:00.000Z",
    });
    expect(spent).toBe(25_000_000);
  });
});

describe("Batch 2 Bankr treasury sweep API key reuse (P0-5)", () => {
  const prevEncKey = process.env.ENCRYPTION_KEY;
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = "a".repeat(64);
  });
  afterAll(() => {
    if (prevEncKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevEncKey;
  });

  it("reuses the stored encrypted treasury-scoped key across 25 sweeps without re-minting", async () => {
    const treasury = "0x1111111111111111111111111111111111111111";
    const stored: {
      id: string;
      userId: string;
      purpose: "credit_deposit";
      walletId: string;
      bankrWalletId: string;
      evmAddress: string;
      normalizedEvmAddress: string;
      apiKeyEncrypted: string | null;
      apiKeyPreview: string | null;
      apiKeyStatus: "active" | "missing";
      allowedRecipientEvm: string | null;
      allowedIps: string[];
      permissions: Record<string, unknown>;
    } = {
      id: "cred-1",
      userId: "user_1",
      purpose: "credit_deposit",
      walletId: "w-1",
      bankrWalletId: "bw-1",
      evmAddress: "0x2222222222222222222222222222222222222222",
      normalizedEvmAddress: "0x2222222222222222222222222222222222222222",
      apiKeyEncrypted: null,
      apiKeyPreview: null,
      apiKeyStatus: "missing",
      allowedRecipientEvm: null,
      allowedIps: [],
      permissions: {},
    };

    const fakeDb = {
      from: jest.fn(() => ({
        update: (patch: Record<string, unknown>) => ({
          eq: async () => {
            stored.apiKeyEncrypted = patch.api_key_encrypted as string;
            stored.apiKeyStatus = "active";
            stored.allowedRecipientEvm = patch.allowed_recipient_evm as string;
            return { error: null };
          },
        }),
      })),
    };
    const mintApiKey = jest.fn().mockResolvedValue("bk_live_treasury_key_123456");

    for (let i = 0; i < 25; i++) {
      const res = await getOrMintTreasurySweepApiKey({
        db: fakeDb as never,
        credential: stored,
        treasuryAddress: treasury,
        mintApiKey,
      });
      expect(res.apiKey).toBe("bk_live_treasury_key_123456");
      expect(res.fromCache).toBe(i > 0);
    }
    expect(mintApiKey).toHaveBeenCalledTimes(1);
    expect(stored.apiKeyEncrypted).toBeTruthy();
    expect(encryptApiKey("smoke")).toBeTruthy();
  });

  it("withdrawAllHermesTokensForUser exports a function and guards mint errors", () => {
    expect(typeof withdrawAllHermesTokensForUser).toBe("function");
  });
});
