jest.mock("server-only", () => ({}));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import type { RiskAssessmentRow } from "@/lib/abuse/repository";

import {
  claimCloudStarterAllowance,
  consumeCloudStarterAllowance,
  evaluateAndRecordCloudHolderEligibility,
  getLiveCloudHolderThresholds,
  hasActiveCloudHolderAccess,
  isHighRiskForStarterAllowance,
  type CloudHolderQualificationRow,
  type CloudStarterAllowanceClaimRow,
} from "../cloud-holder-eligibility";
import { _resetLivePriceCacheForTests } from "../live-thresholds";
import { PlatformTokenPriceGateError } from "../price-feed";
import { HERMESOS_TOKEN } from "../token-registry";

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const ONE_TOKEN = 10n ** 18n;

function createInMemoryDb(initial: {
  qualifications?: CloudHolderQualificationRow[];
  claims?: CloudStarterAllowanceClaimRow[];
} = {}) {
  const qualifications: CloudHolderQualificationRow[] = [...(initial.qualifications ?? [])];
  const claims: CloudStarterAllowanceClaimRow[] = [...(initial.claims ?? [])];
  let seq = 1;

  return {
    qualifications,
    claims,
    from(table: string) {
      if (table === "cloud_holder_qualifications") {
        return {
          select() {
            let userFilter: string | null = null;
            let statusFilter: string[] | null = null;
            const chain = {
              eq(col: string, val: string) {
                if (col === "user_id") userFilter = val;
                return chain;
              },
              in(col: string, vals: string[]) {
                if (col === "status") statusFilter = vals;
                return chain;
              },
              limit() {
                return chain;
              },
              then(resolve: (value: unknown) => unknown) {
                const rows = qualifications.filter(
                  (row) =>
                    (!userFilter || row.user_id === userFilter) &&
                    (!statusFilter || statusFilter.includes(row.status))
                );
                return Promise.resolve(resolve({ data: rows, error: null }));
              },
            };
            return chain;
          },
          update(patch: Partial<CloudHolderQualificationRow>) {
            return {
              eq(col: string, val: string) {
                if (col === "id") {
                  const idx = qualifications.findIndex((r) => r.id === val);
                  if (idx >= 0) qualifications[idx] = { ...qualifications[idx], ...patch };
                }
                return Promise.resolve({ error: null });
              },
            };
          },
          upsert(payload: Omit<CloudHolderQualificationRow, "id">) {
            const idx = qualifications.findIndex(
              (r) => r.user_id === payload.user_id && r.tier === payload.tier
            );
            const row: CloudHolderQualificationRow =
              idx >= 0
                ? { ...qualifications[idx], ...payload }
                : { id: `q-${seq++}`, ...payload };
            if (idx >= 0) qualifications[idx] = row;
            else qualifications.push(row);
            return {
              select() {
                return {
                  single() {
                    return Promise.resolve({ data: row, error: null });
                  },
                };
              },
            };
          },
        };
      }

      if (table === "cloud_starter_allowance_claims") {
        return {
          select() {
            let userFilter: string | null = null;
            const chain = {
              eq(col: string, val: string) {
                if (col === "user_id") userFilter = val;
                return chain;
              },
              maybeSingle() {
                const row = claims.find((c) => c.user_id === userFilter) ?? null;
                return Promise.resolve({ data: row, error: null });
              },
            };
            return chain;
          },
          insert(payload: {
            user_id: string;
            wallet_address: string;
            default_model: string;
            granted_micro_usd: number;
            daily_cap_micro_usd: number;
          }) {
            const dupUser = claims.some((c) => c.user_id === payload.user_id);
            const dupWallet = claims.some((c) => c.wallet_address === payload.wallet_address);
            if (dupUser || dupWallet) {
              return {
                select() {
                  return {
                    single() {
                      return Promise.resolve({
                        data: null,
                        error: { code: "23505", message: "duplicate key value" },
                      });
                    },
                  };
                },
              };
            }
            const row: CloudStarterAllowanceClaimRow = {
              id: `c-${seq++}`,
              user_id: payload.user_id,
              wallet_address: payload.wallet_address,
              default_model: payload.default_model,
              granted_micro_usd: payload.granted_micro_usd,
              spent_micro_usd: 0,
              daily_cap_micro_usd: payload.daily_cap_micro_usd,
              daily_day_utc: "2026-12-01",
              daily_spent_micro_usd: 0,
              claimed_at: "2026-12-01T16:00:00.000Z",
            };
            claims.push(row);
            return {
              select() {
                return {
                  single() {
                    return Promise.resolve({ data: row, error: null });
                  },
                };
              },
            };
          },
        };
      }

      throw new Error(`Unexpected table ${table}`);
    },
    rpc: jest.fn(),
  };
}

beforeEach(() => {
  _resetLivePriceCacheForTests();
});

describe("getLiveCloudHolderThresholds", () => {
  it("computes $5 Starter and $25 Builder thresholds from the live gated price", async () => {
    const result = await getLiveCloudHolderThresholds({
      now: new Date("2026-12-01T16:00:00Z"),
      token: HERMESOS_TOKEN,
      fetchImpl: async () => ({
        priceUsd: "0.01",
        source: "dexscreener",
        lastUpdatedAt: 1_796_140_800,
        raw: {},
      }),
    });

    expect(result.starter.code).toBe("STARTER_STANDARD");
    expect(result.starter.amount).toBe(500n * ONE_TOKEN);
    expect(result.builder.code).toBe("BUILDER_STANDARD");
    expect(result.builder.amount).toBe(2500n * ONE_TOKEN);
  });

  it("fails closed when the price gate refuses the market", async () => {
    await expect(
      getLiveCloudHolderThresholds({
        now: new Date("2026-12-01T16:00:00Z"),
        token: HERMESOS_TOKEN,
        fetchImpl: async () => {
          throw new PlatformTokenPriceGateError("liquidity", "thin pool");
        },
      })
    ).rejects.toThrow(/thin pool/);
  });
});

describe("evaluateAndRecordCloudHolderEligibility", () => {
  const staticThresholds = async () => ({
    starter: { tier: "starter" as const, code: "STARTER_STANDARD" as const, amount: 500n * ONE_TOKEN },
    builder: { tier: "builder" as const, code: "BUILDER_STANDARD" as const, amount: 2500n * ONE_TOKEN },
    priceUsd: "0.01",
    priceFetchedAt: new Date("2026-12-01T16:00:00Z"),
  });

  it("qualifies Starter ($5) and locks qualifying_quantity so price dips never downgrade", async () => {
    const db = createInMemoryDb();
    const first = await evaluateAndRecordCloudHolderEligibility({
      userId: "u1",
      walletAddress: WALLET_A,
      balanceRaw: 500n * ONE_TOKEN,
      token: HERMESOS_TOKEN,
      now: new Date("2026-12-01T16:00:00Z"),
      db,
      fetchThresholds: staticThresholds,
      checkGeoRefused: async () => false,
      checkWalletClaimedByAnother: async () => false,
    });

    expect(first.highestActiveTier).toBe("starter");
    expect(first.geoBlocked).toBe(false);
    expect(db.qualifications).toHaveLength(1);
    expect(db.qualifications[0].qualifying_quantity).toBe((500n * ONE_TOKEN).toString());

    // Price crashes 10x: live $5 now needs 5,000 tokens, but u1 still holds 500 locked tokens.
    const afterDip = await evaluateAndRecordCloudHolderEligibility({
      userId: "u1",
      walletAddress: WALLET_A,
      balanceRaw: 500n * ONE_TOKEN,
      token: HERMESOS_TOKEN,
      now: new Date("2026-12-02T16:00:00Z"),
      db,
      fetchThresholds: async () => ({
        starter: { tier: "starter", code: "STARTER_STANDARD", amount: 5000n * ONE_TOKEN },
        builder: { tier: "builder", code: "BUILDER_STANDARD", amount: 25000n * ONE_TOKEN },
        priceUsd: "0.001",
        priceFetchedAt: new Date("2026-12-02T16:00:00Z"),
      }),
      checkGeoRefused: async () => false,
      checkWalletClaimedByAnother: async () => false,
    });

    expect(afterDip.highestActiveTier).toBe("starter");
    expect(afterDip.grandfathered).toBe(true);
    expect(db.qualifications[0].status).toBe("active");
  });

  it("handles 24h breach grace, recovery, and suspension cleanly", async () => {
    const db = createInMemoryDb();
    await evaluateAndRecordCloudHolderEligibility({
      userId: "u1",
      walletAddress: WALLET_A,
      balanceRaw: 500n * ONE_TOKEN,
      token: HERMESOS_TOKEN,
      now: new Date("2026-12-01T00:00:00Z"),
      db,
      fetchThresholds: staticThresholds,
      checkGeoRefused: async () => false,
      checkWalletClaimedByAnother: async () => false,
    });

    // Drops below locked amount -> breach_grace (still active access during 24h window)
    const inGrace = await evaluateAndRecordCloudHolderEligibility({
      userId: "u1",
      walletAddress: WALLET_A,
      balanceRaw: 100n * ONE_TOKEN,
      token: HERMESOS_TOKEN,
      now: new Date("2026-12-01T10:00:00Z"),
      db,
      fetchThresholds: staticThresholds,
      checkGeoRefused: async () => false,
      checkWalletClaimedByAnother: async () => false,
    });
    expect(inGrace.highestActiveTier).toBe("starter");
    expect(db.qualifications[0].status).toBe("breach_grace");
    await expect(hasActiveCloudHolderAccess("u1", { db })).resolves.toBe(true);

    // Past 24h still underfunded -> suspended
    const suspended = await evaluateAndRecordCloudHolderEligibility({
      userId: "u1",
      walletAddress: WALLET_A,
      balanceRaw: 100n * ONE_TOKEN,
      token: HERMESOS_TOKEN,
      now: new Date("2026-12-02T11:00:00Z"),
      db,
      fetchThresholds: staticThresholds,
      checkGeoRefused: async () => false,
      checkWalletClaimedByAnother: async () => false,
    });
    expect(suspended.highestActiveTier).toBeNull();
    expect(db.qualifications[0].status).toBe("suspended");
    await expect(hasActiveCloudHolderAccess("u1", { db })).resolves.toBe(false);
  });

  it("refuses new qualification when geo-blocked (GB) while keeping existing locked rows active", async () => {
    const db = createInMemoryDb();
    const blockedNew = await evaluateAndRecordCloudHolderEligibility({
      userId: "u-gb",
      walletAddress: WALLET_A,
      balanceRaw: 3000n * ONE_TOKEN,
      token: HERMESOS_TOKEN,
      now: new Date("2026-12-01T16:00:00Z"),
      db,
      fetchThresholds: staticThresholds,
      checkGeoRefused: async () => true,
      checkWalletClaimedByAnother: async () => false,
    });
    expect(blockedNew.geoBlocked).toBe(true);
    expect(blockedNew.highestActiveTier).toBeNull();
    expect(db.qualifications).toHaveLength(0);

    // Existing row still evaluates normally even if user is later geo-blocked.
    const dbExisting = createInMemoryDb({
      qualifications: [
        {
          id: "q-existing",
          user_id: "u-existing",
          tier: "starter",
          token_key: HERMESOS_TOKEN.key,
          token_address: HERMESOS_TOKEN.address,
          wallet_address: WALLET_A,
          threshold_code: "STARTER_STANDARD",
          qualifying_quantity: (500n * ONE_TOKEN).toString(),
          status: "active",
          qualified_at: "2026-11-01T00:00:00Z",
          breach_started_at: null,
          last_evaluated_at: "2026-11-01T00:00:00Z",
        },
      ],
    });
    const kept = await evaluateAndRecordCloudHolderEligibility({
      userId: "u-existing",
      walletAddress: WALLET_A,
      balanceRaw: 3000n * ONE_TOKEN,
      token: HERMESOS_TOKEN,
      now: new Date("2026-12-01T16:00:00Z"),
      db: dbExisting,
      fetchThresholds: staticThresholds,
      checkGeoRefused: async () => true,
      checkWalletClaimedByAnother: async () => false,
    });
    expect(kept.highestActiveTier).toBe("starter");
    expect(kept.grandfathered).toBe(true);
    expect(kept.geoBlocked).toBe(true); // Builder upgrade refused, Starter preserved
  });
});

describe("claimCloudStarterAllowance & consumeCloudStarterAllowance", () => {
  it("flags high-risk signup assessments properly", () => {
    expect(isHighRiskForStarterAllowance(null)).toBe(false);
    expect(
      isHighRiskForStarterAllowance({
        decision: "allow",
        risk_tier: "low",
        card_satisfied_at: null,
      } as RiskAssessmentRow)
    ).toBe(false);
    expect(
      isHighRiskForStarterAllowance({
        decision: "block",
        risk_tier: "medium",
        card_satisfied_at: null,
      } as RiskAssessmentRow)
    ).toBe(true);
    expect(
      isHighRiskForStarterAllowance({
        decision: "require_card",
        risk_tier: "medium",
        card_satisfied_at: null,
      } as RiskAssessmentRow)
    ).toBe(true);
    expect(
      isHighRiskForStarterAllowance({
        decision: "require_card",
        risk_tier: "medium",
        card_satisfied_at: "2026-12-01T00:00:00Z",
      } as RiskAssessmentRow)
    ).toBe(false);
  });

  it("enforces one-claim-ever per wallet & per account and blocks high-risk signups", async () => {
    const db = createInMemoryDb();

    // High-risk signup rejected
    const blocked = await claimCloudStarterAllowance({
      userId: "u-risky",
      walletAddress: WALLET_B,
      db,
      checkCloudHolderAccess: async () => true,
      checkGeoRefused: async () => false,
      readRiskAssessment: async () =>
        ({ decision: "block", risk_tier: "high", card_satisfied_at: null }) as RiskAssessmentRow,
    });
    expect(blocked).toEqual({ ok: false, reason: "high_risk_signup" });

    // First claim succeeds with $1.00 / $0.25/day / deepseek-4.1-flash
    const first = await claimCloudStarterAllowance({
      userId: "u1",
      walletAddress: WALLET_A.toUpperCase().replace("0X", "0x"),
      db,
      checkCloudHolderAccess: async () => true,
      checkGeoRefused: async () => false,
      readRiskAssessment: async () => null,
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.alreadyClaimed).toBe(false);
      expect(first.claim.default_model).toBe("deepseek-4.1-flash");
      expect(first.claim.granted_micro_usd).toBe(1_000_000);
      expect(first.claim.daily_cap_micro_usd).toBe(250_000);
    }

    // Same user repeating is idempotent
    const repeat = await claimCloudStarterAllowance({
      userId: "u1",
      walletAddress: WALLET_A,
      db,
      checkCloudHolderAccess: async () => true,
      checkGeoRefused: async () => false,
      readRiskAssessment: async () => null,
    });
    expect(repeat.ok).toBe(true);
    if (repeat.ok) expect(repeat.alreadyClaimed).toBe(true);

    // Different account reusing same wallet is blocked (anti-sybil)
    const sybil = await claimCloudStarterAllowance({
      userId: "u2",
      walletAddress: WALLET_A,
      db,
      checkCloudHolderAccess: async () => true,
      checkGeoRefused: async () => false,
      readRiskAssessment: async () => null,
    });
    expect(sybil).toEqual({ ok: false, reason: "wallet_already_claimed" });
  });

  it("maps consume_cloud_starter_allowance RPC response", async () => {
    const db = createInMemoryDb();
    db.rpc.mockResolvedValueOnce({
      data: {
        ok: true,
        reason: "consumed",
        remainingMicroUsd: 900_000,
        remainingDailyMicroUsd: 150_000,
        dayUtc: "2026-12-01",
      },
      error: null,
    });
    const res = await consumeCloudStarterAllowance({
      userId: "u1",
      costMicroUsd: 100_000,
      now: new Date("2026-12-01T16:00:00Z"),
      db,
    });
    expect(res).toEqual({
      ok: true,
      reason: "consumed",
      remainingMicroUsd: 900_000,
      remainingDailyMicroUsd: 150_000,
      dayUtc: "2026-12-01",
    });
  });
});
