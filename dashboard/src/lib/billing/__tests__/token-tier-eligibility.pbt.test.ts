/** @jest-environment node */

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

const mockLiveThresholds = jest.fn();
jest.mock("@/lib/billing/live-thresholds", () => ({
  getLiveActiveThresholds: (...args: unknown[]) => mockLiveThresholds(...args),
}));

jest.mock("@/lib/billing/deposit-quotes", () => ({
  getActiveDepositQuotes: async () => [],
  consumeDepositQuote: async () => undefined,
}));

jest.mock("@/lib/compliance/token-geo-gate", () => ({
  isNewTokenQualificationRefused: async () => false,
}));

import fc from "fast-check";
import {
  clearTierBreachHold,
  evaluateAndRecordTokenTierEligibility,
  holdTierBreachesUntil,
} from "@/lib/billing/token-tier-eligibility";
import {
  REQUALIFICATION_CAP_PER_YEAR,
  REQUALIFICATION_COOLDOWN_DAYS,
  REQUALIFICATION_GRACE_HOURS,
  REQUALIFICATION_WINDOW_DAYS,
} from "@/lib/billing/tier-thresholds";
import { computeUserTokenAccess } from "@/lib/billing/token-access";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BASE_MS = Date.parse("2026-06-01T00:00:00.000Z");
const ONE_TOKEN = 10n ** 18n;

interface TierRow {
  id: string;
  user_id: string;
  tier: "pro" | "power";
  token_key: "hermesos" | "hivra";
  qualifying_quantity: string;
  threshold_at_qualification: string;
  qualifying_threshold_tier: "PRO_LAUNCH" | "PRO_STANDARD" | "POWER_LAUNCH" | "POWER_STANDARD";
  qualified_at: string;
  currently_eligible: boolean;
  last_balance_seen: string | null;
  last_evaluated_at: string | null;
  last_breach_at: string | null;
  last_suspend_at: string | null;
  cooldown_ends_at: string | null;
  requalification_count: number;
  requalification_window_start: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

class CasTierMemoryDb {
  rows: TierRow[] = [];
  private stampSeq = 0;
  private beforeUpdateHooks: Array<{ remaining: number; run: (rows: TierRow[]) => void }> = [];

  constructor(initial: TierRow[] = []) {
    this.rows = initial.map((r) => ({ ...r, metadata: JSON.parse(JSON.stringify(r.metadata ?? {})) }));
  }

  private nextUpdatedAt(): string {
    this.stampSeq += 1;
    return new Date(BASE_MS + this.stampSeq * 1000).toISOString();
  }

  onBeforeUpdate(run: (rows: TierRow[]) => void, times = 1) {
    this.beforeUpdateHooks.push({ remaining: times, run });
  }

  from() {
    return {
      select: () => ({
        eq: (_c1: string, userId: string) => ({
          eq: (_c2: string, tier: string) => ({
            maybeSingle: async () => {
              const row = this.rows.find((r) => r.user_id === userId && r.tier === tier);
              return {
                data: row ? { ...row, metadata: JSON.parse(JSON.stringify(row.metadata ?? {})) } : null,
                error: null,
              };
            },
          }),
        }),
      }),
      insert: async (payload: Record<string, unknown>) => {
        const stamp = this.nextUpdatedAt();
        this.rows.push({
          id: `row-${this.rows.length + 1}`,
          token_key: "hermesos",
          last_breach_at: null,
          last_suspend_at: null,
          cooldown_ends_at: null,
          requalification_count: 0,
          requalification_window_start: null,
          metadata: {},
          created_at: stamp,
          updated_at: stamp,
          ...(payload as Partial<TierRow>),
        } as TierRow);
        return { error: null };
      },
      update: (payload: Record<string, unknown>) => {
        const filters: Array<[string, unknown]> = [];
        const applyUpdate = () => {
          for (let i = 0; i < this.beforeUpdateHooks.length; i += 1) {
            const hook = this.beforeUpdateHooks[i];
            hook.remaining -= 1;
            if (hook.remaining <= 0) {
              this.beforeUpdateHooks.splice(i, 1);
              i -= 1;
            }
            hook.run(this.rows);
          }
          const matched = this.rows.filter((r) =>
            filters.every(([col, val]) => (r as unknown as Record<string, unknown>)[col] === val),
          );
          for (const row of matched) {
            Object.assign(row, payload, { updated_at: this.nextUpdatedAt() });
          }
          return matched;
        };

        const chain: Record<string, unknown> = {
          eq: (col: string, val: unknown) => {
            filters.push([col, val]);
            return chain;
          },
          select: async () => {
            const matched = applyUpdate();
            return { data: matched.map((r) => ({ id: r.id })), error: null };
          },
          then: (resolve?: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
            Promise.resolve()
              .then(() => {
                applyUpdate();
                return { error: null };
              })
              .then(resolve, reject),
        };
        return chain;
      },
    };
  }
}

function makeLaunchRow(params: {
  userId?: string;
  tier?: "pro" | "power";
  qualifyingQuantity: bigint;
  metadata?: Record<string, unknown>;
}): TierRow {
  const tier = params.tier ?? "pro";
  return {
    id: `row-${tier}-1`,
    user_id: params.userId ?? "user-1",
    tier,
    token_key: "hermesos",
    qualifying_quantity: params.qualifyingQuantity.toString(),
    threshold_at_qualification: params.qualifyingQuantity.toString(),
    qualifying_threshold_tier: tier === "pro" ? "PRO_LAUNCH" : "POWER_LAUNCH",
    qualified_at: new Date(BASE_MS - 30 * DAY_MS).toISOString(),
    currently_eligible: true,
    last_balance_seen: params.qualifyingQuantity.toString(),
    last_evaluated_at: new Date(BASE_MS - HOUR_MS).toISOString(),
    last_breach_at: null,
    last_suspend_at: null,
    cooldown_ends_at: null,
    requalification_count: 0,
    requalification_window_start: null,
    metadata: params.metadata ?? {},
    created_at: new Date(BASE_MS - 30 * DAY_MS).toISOString(),
    updated_at: new Date(BASE_MS - HOUR_MS).toISOString(),
  };
}

function setLiveThresholdAmounts(pro: bigint, power: bigint) {
  mockLiveThresholds.mockImplementation(async ({ now }: { now?: Date } = {}) => ({
    epoch: "standard",
    pro: { tier: "pro", epoch: "standard", code: "PRO_STANDARD", amount: pro },
    power: { tier: "power", epoch: "standard", code: "POWER_STANDARD", amount: power },
    source: "live",
    priceUsd: "0.0001",
    priceFetchedAt: now ?? new Date(BASE_MS),
    warnings: [],
  }));
}

const GRANDFATHER_ACCESS = computeUserTokenAccess({
  phase: "pre_launch",
  cohort: null,
  now: new Date(BASE_MS),
});

describe("token-tier-eligibility property-based tests", () => {
  beforeEach(() => {
    mockLiveThresholds.mockReset();
  });

  it("preserves grandfather immutability across dips within grace and suspends strictly after grace expires", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 100n, max: 1_000n }).map((n) => n * ONE_TOKEN),
        fc.bigInt({ min: 1_500n, max: 5_000n }).map((n) => n * ONE_TOKEN),
        fc.integer({ min: 1, max: REQUALIFICATION_GRACE_HOURS - 1 }),
        fc.integer({ min: 0, max: 48 }),
        fc.boolean(), // price feed outage during breach/grace/suspend
        async (grandfatheredQty, standardQty, dipHours, extraHoursAfterGrace, priceOutage) => {
          if (priceOutage) {
            mockLiveThresholds.mockRejectedValue(new Error("price feed down"));
          } else {
            setLiveThresholdAmounts(standardQty, standardQty * 2n);
          }

          const db = new CasTierMemoryDb([makeLaunchRow({ qualifyingQuantity: grandfatheredQty })]);
          let nowMs = BASE_MS;

          // Step 1: Drop below grandfatheredQty -> breached
          const lowBal = grandfatheredQty / 2n;
          const breached = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: lowBal },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });
          expect(breached.pro?.transition).toBe("breached");
          expect(breached.pro?.inGrace).toBe(true);
          expect(db.rows[0].qualifying_quantity).toBe(grandfatheredQty.toString());
          expect(db.rows[0].qualifying_threshold_tier).toBe("PRO_LAUNCH");

          // Step 2: Recover BEFORE grace expires (still below standardQty!) -> grace_recovered, grandfather preserved
          nowMs += dipHours * HOUR_MS;
          const recovered = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: grandfatheredQty },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });
          expect(recovered.pro?.transition).toBe("grace_recovered");
          expect(recovered.pro?.currentlyEligible).toBe(true);
          expect(db.rows[0].qualifying_quantity).toBe(grandfatheredQty.toString());
          expect(db.rows[0].qualifying_threshold_tier).toBe("PRO_LAUNCH");
          expect(db.rows[0].last_breach_at).toBeNull();

          // Step 3: Breach again and stay below for >= REQUALIFICATION_GRACE_HOURS -> suspended with 7d cooldown
          nowMs += HOUR_MS;
          await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: lowBal },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });

          nowMs += (REQUALIFICATION_GRACE_HOURS + extraHoursAfterGrace) * HOUR_MS;
          const suspended = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: lowBal },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });
          expect(suspended.pro?.transition).toBe("suspended");
          expect(suspended.pro?.currentlyEligible).toBe(false);
          expect(suspended.pro?.cooldownEndsAt?.getTime()).toBe(
            nowMs + REQUALIFICATION_COOLDOWN_DAYS * DAY_MS,
          );
        },
      ),
      { numRuns: 50 },
    );
  });

  it("enforces 7d cooldown, loses launch grandfather on re-qualification, and enforces the 2-per-365d rolling cap", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 100n, max: 500n }).map((n) => n * ONE_TOKEN),
        fc.bigInt({ min: 1_000n, max: 3_000n }).map((n) => n * ONE_TOKEN),
        fc.integer({ min: 1, max: REQUALIFICATION_COOLDOWN_DAYS - 1 }),
        async (launchQty, standardQty, earlyCooldownDays) => {
          setLiveThresholdAmounts(standardQty, standardQty * 2n);
          const db = new CasTierMemoryDb([makeLaunchRow({ qualifyingQuantity: launchQty })]);
          let nowMs = BASE_MS;

          const suspendNow = async () => {
            // Breach
            await evaluateAndRecordTokenTierEligibility({
              userId: "user-1",
              balances: { hermesos: 0n },
              access: GRANDFATHER_ACCESS,
              db: db as never,
              now: new Date(nowMs),
            });
            // Past grace -> suspended
            nowMs += (REQUALIFICATION_GRACE_HOURS + 1) * HOUR_MS;
            const res = await evaluateAndRecordTokenTierEligibility({
              userId: "user-1",
              balances: { hermesos: 0n },
              access: GRANDFATHER_ACCESS,
              db: db as never,
              now: new Date(nowMs),
            });
            expect(res.pro?.transition).toBe("suspended");
          };

          // Cycle 1: suspend -> blocked inside 7d cooldown -> re-qualifies after 7d at STANDARD threshold
          await suspendNow();
          const duringCooldown = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: standardQty },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs + earlyCooldownDays * DAY_MS),
          });
          expect(duringCooldown.pro?.transition).toBe("requalification_blocked_cooldown");
          expect(duringCooldown.pro?.currentlyEligible).toBe(false);

          nowMs += REQUALIFICATION_COOLDOWN_DAYS * DAY_MS;
          const requal1 = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: standardQty },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });
          expect(requal1.pro?.transition).toBe("re_qualified");
          // Grandfather lost: now at current standard threshold
          expect(db.rows[0].qualifying_quantity).toBe(standardQty.toString());
          expect(db.rows[0].qualifying_threshold_tier).toBe("PRO_STANDARD");
          expect(db.rows[0].requalification_count).toBe(1);

          // Cycle 2: second re-qualification inside 365d succeeds (cap is 2)
          nowMs += DAY_MS;
          await suspendNow();
          nowMs += REQUALIFICATION_COOLDOWN_DAYS * DAY_MS;
          const requal2 = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: standardQty },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });
          expect(requal2.pro?.transition).toBe("re_qualified");
          expect(db.rows[0].requalification_count).toBe(REQUALIFICATION_CAP_PER_YEAR);

          // Cycle 3 inside the same 365d window MUST be blocked by cap
          nowMs += DAY_MS;
          await suspendNow();
          nowMs += REQUALIFICATION_COOLDOWN_DAYS * DAY_MS;
          const blockedCap = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: standardQty },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });
          expect(blockedCap.pro?.transition).toBe("requalification_blocked_cap");
          expect(blockedCap.pro?.currentlyEligible).toBe(false);

          // After 365d rolling window elapses, re-qualification opens again with count reset to 1
          const windowStartMs = Date.parse(db.rows[0].requalification_window_start!);
          nowMs = windowStartMs + REQUALIFICATION_WINDOW_DAYS * DAY_MS + HOUR_MS;
          const afterWindow = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: standardQty },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(nowMs),
          });
          expect(afterWindow.pro?.transition).toBe("re_qualified");
          expect(db.rows[0].requalification_count).toBe(1);
        },
      ),
      { numRuns: 35 },
    );
  });

  it("isolates per-claim breach holds and only shields balance drops covered by live movingRaw", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 500n, max: 2_000n }).map((n) => n * ONE_TOKEN),
        fc.bigInt({ min: 50n, max: 400n }).map((n) => n * ONE_TOKEN),
        fc.bigInt({ min: 50n, max: 400n }).map((n) => n * ONE_TOKEN),
        fc.boolean(), // clear claim A before evaluation
        async (qualifyingQty, moveA, moveB, clearA) => {
          setLiveThresholdAmounts(qualifyingQty * 2n, qualifyingQty * 4n);
          const db = new CasTierMemoryDb([makeLaunchRow({ qualifyingQuantity: qualifyingQty })]);
          const now = new Date(BASE_MS);

          await holdTierBreachesUntil({
            userId: "user-1",
            holdId: "claim-a",
            until: new Date(BASE_MS + 2 * HOUR_MS),
            movingRaw: moveA,
            reason: "lock_withdraw_a",
            now,
            db: db as never,
          });
          await holdTierBreachesUntil({
            userId: "user-1",
            holdId: "claim-b",
            until: new Date(BASE_MS + 2 * HOUR_MS),
            movingRaw: moveB,
            reason: "lock_withdraw_b",
            now,
            db: db as never,
          });

          if (clearA) {
            await clearTierBreachHold({ userId: "user-1", holdId: "claim-a", db: db as never });
          }

          const holds = (db.rows[0].metadata.breach_holds ?? {}) as Record<string, { moving_raw: string }>;
          expect("claim-b" in holds).toBe(true);
          expect("claim-a" in holds).toBe(!clearA);

          const liveMoving = clearA ? moveB : moveA + moveB;
          // Balance that is covered ONLY if live holds are summed accurately
          const coveredBalance = qualifyingQty > liveMoving ? qualifyingQty - liveMoving : 0n;
          const shielded = await evaluateAndRecordTokenTierEligibility({
            userId: "user-1",
            balances: { hermesos: coveredBalance },
            access: GRANDFATHER_ACCESS,
            db: db as never,
            now: new Date(BASE_MS + HOUR_MS),
          });
          expect(shielded.pro?.transition).toBe("unchanged");
          expect(db.rows[0].last_breach_at).toBeNull();

          // Balance strictly short even with all live holds MUST breach (moving dust cannot shield an emptied wallet)
          if (coveredBalance > ONE_TOKEN) {
            const uncovered = await evaluateAndRecordTokenTierEligibility({
              userId: "user-1",
              balances: { hermesos: coveredBalance - ONE_TOKEN },
              access: GRANDFATHER_ACCESS,
              db: db as never,
              now: new Date(BASE_MS + HOUR_MS + 10_000),
            });
            expect(uncovered.pro?.transition).toBe("breached");
          }
        },
      ),
      { numRuns: 45 },
    );
  });

  it("retries CAS conflicts in patchTierMetadata without losing concurrent holds, and fails closed past retry cap", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 6 }),
        async (conflictCount) => {
          const db = new CasTierMemoryDb([makeLaunchRow({ qualifyingQuantity: 1000n * ONE_TOKEN })]);

          if (conflictCount > 0) {
            let raceSeq = 0;
            db.onBeforeUpdate((rows) => {
              raceSeq += 1;
              const row = rows[0];
              const existing = (row.metadata.breach_holds ?? {}) as Record<string, unknown>;
              row.metadata = {
                ...row.metadata,
                breach_holds: {
                  ...existing,
                  [`concurrent-${raceSeq}`]: {
                    until: new Date(BASE_MS + 3 * HOUR_MS).toISOString(),
                    moving_raw: (10n * ONE_TOKEN).toString(),
                    reason: "concurrent_move",
                  },
                },
              };
              row.updated_at = new Date(BASE_MS + 900_000 + raceSeq * 1000).toISOString();
            }, conflictCount);
          }

          const op = holdTierBreachesUntil({
            userId: "user-1",
            holdId: "my-claim",
            until: new Date(BASE_MS + 2 * HOUR_MS),
            movingRaw: 100n * ONE_TOKEN,
            reason: "my_move",
            now: new Date(BASE_MS),
            db: db as never,
          });

          if (conflictCount <= 4) {
            await op;
            const holds = (db.rows[0].metadata.breach_holds ?? {}) as Record<string, unknown>;
            // Both our hold AND every concurrent hold written during the CAS retries must be preserved!
            expect("my-claim" in holds).toBe(true);
            for (let i = 1; i <= conflictCount; i += 1) {
              expect(`concurrent-${i}` in holds).toBe(true);
            }
          } else {
            // Past the 5-attempt CAS cap (attempts 0..4), must fail closed rather than clobbering stale metadata
            await expect(op).rejects.toThrow(/kept changing/);
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
