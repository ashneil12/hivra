import { runLiteManagedSearch, type LiteManagedSearchDeps } from "../managed-search";
import type { CloudStarterAllowanceClaimRow } from "@/lib/billing/cloud-holder-eligibility";

function makeClaim(overrides: Partial<CloudStarterAllowanceClaimRow> = {}): CloudStarterAllowanceClaimRow {
  return {
    id: "claim-1",
    user_id: "user_alice",
    wallet_address: "0xabc",
    default_model: "deepseek-4.1-flash",
    granted_micro_usd: 1_000_000,
    spent_micro_usd: 0,
    daily_cap_micro_usd: 250_000,
    daily_day_utc: "2026-12-02",
    daily_spent_micro_usd: 0,
    claimed_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeDeps(overrides: Partial<LiteManagedSearchDeps> = {}): Partial<LiteManagedSearchDeps> {
  return {
    now: () => new Date("2026-12-02T12:00:00.000Z"),
    randomId: () => "11111111-1111-4111-8111-111111111111",
    fetchFn: jest.fn() as unknown as typeof fetch,
    readStarterClaim: async () => null,
    isStarterAccountActive: async () => true,
    consumeStarterAllowance: jest.fn(),
    refundStarterAllowance: jest.fn().mockResolvedValue({ ok: true, reason: "refunded" }),
    getWalletSummary: async () => null,
    assertSpendCap: async () => {},
    createReservation: jest.fn(),
    captureReservation: jest.fn(),
    releaseReservation: jest.fn(),
    debitWallet: jest.fn(),
    recordWalletUsage: jest.fn().mockResolvedValue(undefined),
    fileReconciliation: jest.fn().mockResolvedValue(undefined),
    resolveUpstreamKey: () => "venice-key",
    ...overrides,
  };
}

describe("runLiteManagedSearch", () => {
  it("pre-debits Starter allowance $0.01 before calling Venice and sanitizes results", async () => {
    const order: string[] = [];
    const consumeStarterAllowance = jest.fn().mockImplementation(async () => {
      order.push("pre_debit");
      return { ok: true, reason: "consumed", remainingMicroUsd: 990_000, remainingDailyMicroUsd: 240_000, dayUtc: "2026-12-02" };
    });
    const fetchFn = jest.fn().mockImplementation(async () => {
      order.push("venice_search");
      return new Response(
        JSON.stringify({
          results: [
            { title: "Hivra Cloud", url: "https://hivra.cloud", content: "Cloud agent computers." },
            { title: "Bad scheme", url: "javascript:alert(1)", content: "Drop bad URL" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await runLiteManagedSearch(
      { userId: "user_alice", query: "hivra agent computers", limit: 5 },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance,
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );

    expect(order).toEqual(["pre_debit", "venice_search"]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.body.billing.source).toBe("starter_allowance");
    expect(res.body.billing.costMicroUsd).toBe(10_000);
    expect(res.body.results).toEqual([
      { title: "Hivra Cloud", url: "https://hivra.cloud/", snippet: "Cloud agent computers." },
      { title: "Bad scheme", url: "", snippet: "Drop bad URL" },
    ]);
  });

  it("refunds Starter pre-debit if Venice search returns 500", async () => {
    const refundStarterAllowance = jest.fn().mockResolvedValue({ ok: true, reason: "refunded" });
    const res = await runLiteManagedSearch(
      { userId: "user_alice", query: "outage test" },
      makeDeps({
        readStarterClaim: async () => makeClaim(),
        consumeStarterAllowance: jest.fn().mockResolvedValue({ ok: true, reason: "consumed", dayUtc: "2026-12-02" }),
        refundStarterAllowance,
        fetchFn: jest.fn().mockResolvedValue(new Response("err", { status: 500 })) as unknown as typeof fetch,
      }),
    );

    expect(res).toEqual({ ok: false, status: 502, body: { error: "search_failed" } });
    expect(refundStarterAllowance).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_alice", refundMicroUsd: 10_000 }),
    );
  });

  it("uses Managed Venice wallet reservation and releases on upstream failure", async () => {
    const createReservation = jest.fn().mockResolvedValue({ id: "res-s1" });
    const releaseReservation = jest.fn().mockResolvedValue({ released: true });
    const captureReservation = jest.fn();

    const res = await runLiteManagedSearch(
      { userId: "user_alice", query: "latest news" },
      makeDeps({
        getWalletSummary: async () => ({
          card: { totalValueMicroUsd: 1_000_000, reservedMicroUsd: 0, availableMicroUsd: 1_000_000 },
          hermesos: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0, remainingTokenAmountRaw: "0" },
        }),
        createReservation,
        captureReservation,
        releaseReservation,
        fetchFn: jest.fn().mockResolvedValue(new Response("fail", { status: 500 })) as unknown as typeof fetch,
      }),
    );

    expect(res).toEqual({ ok: false, status: 502, body: { error: "search_failed" } });
    expect(createReservation).toHaveBeenCalledTimes(1);
    expect(releaseReservation).toHaveBeenCalledTimes(1);
    expect(captureReservation).not.toHaveBeenCalled();
  });

  it("returns 429 when Starter daily cap has less than $0.01 remaining and no wallet funds exist", async () => {
    const res = await runLiteManagedSearch(
      { userId: "user_alice", query: "weather" },
      makeDeps({
        readStarterClaim: async () => makeClaim({ spent_micro_usd: 245_000, daily_spent_micro_usd: 245_000 }),
        getWalletSummary: async () => ({
          card: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0 },
          hermesos: { totalValueMicroUsd: 0, reservedMicroUsd: 0, availableMicroUsd: 0, remainingTokenAmountRaw: "0" },
        }),
      }),
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("starter_daily_cap_reached");
  });
});
