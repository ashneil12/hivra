/** @jest-environment node */

jest.mock("@/lib/billing/hivra-token-launch", () => ({
  HIVRA_TOKEN_LAUNCH: {
    contractAddress: "0x2222222222222222222222222222222222222222",
    decimals: 18,
    poolId: `0x${"cd".repeat(32)}`,
    activatesAt: "2026-01-01T00:00:00Z",
  },
}));

jest.mock("@/lib/logger", () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import fc from "fast-check";
import { HERMESOS_TOKEN_ADDRESS } from "@/lib/billing/token-holdings";
import {
  reconcileManagedVeniceTokenQuote,
  reconcilePendingManagedVeniceTokenQuotes,
} from "@/lib/billing/managed-venice-token-reconciliation";
import {
  createBaseRpcFake,
  createManagedVeniceMemoryDb,
  managedVeniceQuoteRow,
  TEST_DEPOSIT_ADDRESS,
  type FakeTransfer,
  type MemoryRow,
} from "@/test-utils/managed-venice-memory-db";

const HIVRA_TOKEN_ADDRESS = "0x2222222222222222222222222222222222222222";
const QUOTED_AT = "2026-05-16T10:20:00.000Z";
const EXPIRES_AT = "2026-05-16T10:40:00.000Z";
const HEAD_TIME = "2026-05-16T10:26:00.000Z";
const HEAD_BLOCK = 5_000_200;
const NOOP_SLEEP = async () => {};

type TokenKey = "hermesos" | "hivra";

function tokenAddressFor(tokenKey: TokenKey): string {
  return tokenKey === "hivra" ? HIVRA_TOKEN_ADDRESS : HERMESOS_TOKEN_ADDRESS;
}

function otherTokenAddress(tokenKey: TokenKey): string {
  return tokenKey === "hivra" ? HERMESOS_TOKEN_ADDRESS : HIVRA_TOKEN_ADDRESS;
}

function depositAddressFor(index: number): string {
  return `0x${(0xba5e00 + index).toString(16).padStart(40, "0")}`;
}

function makeAccountRow(accountId: string, userId: string): MemoryRow {
  return {
    id: accountId,
    user_id: userId,
    credit_balance_micro_usd: 0,
    total_deposited_micro_usd: 0,
    total_bonus_micro_usd: 0,
    total_spent_micro_usd: 0,
    created_at: QUOTED_AT,
    updated_at: QUOTED_AT,
  };
}

function makeDualQuoteRow(params: {
  id: string;
  accountId: string;
  userId: string;
  tokenKey: TokenKey;
  tokenAmountRaw: bigint;
  depositAddress: string;
  quotedAt?: string;
  expiresAt?: string;
  paidValueMicroUsd?: number;
  bonusValueMicroUsd?: number;
}): MemoryRow {
  const paid = params.paidValueMicroUsd ?? 50_000_000;
  const bonus = params.bonusValueMicroUsd ?? 10_000_000;
  return managedVeniceQuoteRow({
    id: params.id,
    account_id: params.accountId,
    user_id: params.userId,
    token_key: params.tokenKey,
    token_address: tokenAddressFor(params.tokenKey),
    token_amount_raw: params.tokenAmountRaw.toString(),
    snapshot_price_usd: "0.05",
    locked_value_micro_usd: paid,
    deposit_address: params.depositAddress,
    quoted_at: params.quotedAt ?? QUOTED_AT,
    expires_at: params.expiresAt ?? EXPIRES_AT,
    price_last_updated_at: "2026-05-16T10:19:30.000Z",
    metadata: {
      primaryRaw: { pairAddress: "0xpair" },
      crossCheckRaw: null,
      managedVeniceTopUp: {
        policy: "deposit_bonus_v1",
        walletType: params.tokenKey,
        paidValueMicroUsd: paid,
        creditValueMicroUsd: paid + bonus,
        bonusValueMicroUsd: bonus,
        launchPaidMicroUsd: paid,
        standardPaidMicroUsd: 0,
        launchBonusMicroUsd: bonus,
        standardBonusMicroUsd: 0,
        reason: "launch",
      },
    },
  });
}

describe("managed-venice-token-reconciliation property-based tests", () => {
  it("enforces amount bands (underpay, exact, 1.5x, >2x overpay), dual-token isolation, and credit conservation", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<TokenKey>("hermesos", "hivra"),
        fc.bigInt({ min: 100n, max: 10_000n }).map((n) => n * 10n ** 18n),
        fc.constantFrom<"underpay" | "exact" | "in_band_overpay" | "wild_overpay" | "wrong_token">(
          "underpay",
          "exact",
          "in_band_overpay",
          "wild_overpay",
          "wrong_token"
        ),
        fc.integer({ min: 1, max: 99 }),
        async (tokenKey, quotedRaw, scenario, seedPct) => {
          const accountId = "acct_1";
          const userId = "user_1";
          const quote = makeDualQuoteRow({
            id: "quote_1",
            accountId,
            userId,
            tokenKey,
            tokenAmountRaw: quotedRaw,
            depositAddress: TEST_DEPOSIT_ADDRESS,
          });
          const memory = createManagedVeniceMemoryDb({
            managed_venice_accounts: [makeAccountRow(accountId, userId)],
            managed_venice_token_quotes: [quote],
          });

          let amountRaw: bigint;
          let transferToken = tokenAddressFor(tokenKey);
          if (scenario === "underpay") {
            // Strictly below quotedRaw (1%..99% of quotedRaw)
            amountRaw = (quotedRaw * BigInt(seedPct)) / 100n;
            if (amountRaw >= quotedRaw) amountRaw = quotedRaw - 1n;
            if (amountRaw <= 0n) amountRaw = 1n;
          } else if (scenario === "exact") {
            amountRaw = quotedRaw;
          } else if (scenario === "in_band_overpay") {
            // Between 1.01x and 2.00x (inclusive)
            amountRaw = (quotedRaw * BigInt(100 + seedPct)) / 100n;
          } else if (scenario === "wild_overpay") {
            // Strictly above 2x ceiling (2.01x..3.99x)
            amountRaw = (quotedRaw * BigInt(201 + seedPct)) / 100n;
          } else {
            // Exact amount, but sent in the OTHER platform token
            amountRaw = quotedRaw;
            transferToken = otherTokenAddress(tokenKey);
          }

          const chain = createBaseRpcFake({
            latestBlock: HEAD_BLOCK,
            latestTimestamp: HEAD_TIME,
            transfers: [
              {
                txHash: `0x${"a".repeat(62)}${seedPct.toString(16).padStart(2, "0")}`,
                amountRaw,
                block: HEAD_BLOCK - 5,
                logIndex: 0,
                to: TEST_DEPOSIT_ADDRESS,
                tokenAddress: transferToken,
              },
            ],
          });

          const result = await reconcileManagedVeniceTokenQuote({
            quoteId: "quote_1",
            userId,
            db: memory.db,
            rpcUrl: "https://base.test",
            fetchImpl: chain.fetchImpl,
            minConfirmations: 2,
            now: new Date(HEAD_TIME),
          });

          const lots = memory.tables.managed_venice_token_lots ?? [];
          const updatedQuote = (memory.tables.managed_venice_token_quotes ?? [])[0];

          if (scenario === "exact" || scenario === "in_band_overpay") {
            expect(result.status).toBe("settled");
            expect(lots).toHaveLength(1);
            expect(lots[0].token_key).toBe(tokenKey);
            expect(lots[0].token_address).toBe(tokenAddressFor(tokenKey));
            expect(Number(lots[0].original_value_micro_usd)).toBeGreaterThanOrEqual(50_000_000);
            expect(updatedQuote.status).toBe("settled");
          } else if (scenario === "wild_overpay") {
            expect(result.status).toBe("manual_review_required");
            expect(lots).toHaveLength(0);
            expect(updatedQuote.status).toBe("manual_review_required");
          } else {
            // underpay or wrong_token must NEVER settle or credit
            expect(result.status).not.toBe("settled");
            expect(lots).toHaveLength(0);
            expect(updatedQuote.status).not.toBe("settled");
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it("enforces duplicate tx hash idempotency across multi-quote batches and repeated ticks", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.boolean(),
        fc.constantFrom<TokenKey>("hermesos", "hivra"),
        async (quoteCount, shareAddress, tokenKey) => {
          const quotedRaw = 1000n * 10n ** 18n;
          const accounts: MemoryRow[] = [];
          const quotes: MemoryRow[] = [];
          const transfers: FakeTransfer[] = [];

          const sharedTxHash = `0x${"f".repeat(64)}`;
          for (let i = 0; i < quoteCount; i += 1) {
            const addr = shareAddress ? depositAddressFor(0) : depositAddressFor(i);
            accounts.push(makeAccountRow(`acct_${i}`, `user_${i}`));
            quotes.push(
              makeDualQuoteRow({
                id: `quote_${i}`,
                accountId: `acct_${i}`,
                userId: `user_${i}`,
                tokenKey,
                tokenAmountRaw: quotedRaw,
                depositAddress: addr,
              })
            );
            // Emit a single shared txHash; when distinct addresses, each log has a unique logIndex
            if (!shareAddress || i === 0) {
              transfers.push({
                txHash: sharedTxHash,
                amountRaw: quotedRaw,
                block: HEAD_BLOCK - 10,
                logIndex: i,
                to: addr,
                tokenAddress: tokenAddressFor(tokenKey),
              });
            }
          }

          const memory = createManagedVeniceMemoryDb({
            managed_venice_accounts: accounts,
            managed_venice_token_quotes: quotes,
          });
          const chain = createBaseRpcFake({
            latestBlock: HEAD_BLOCK,
            latestTimestamp: HEAD_TIME,
            transfers,
          });

          const first = await reconcilePendingManagedVeniceTokenQuotes({
            db: memory.db,
            rpcUrl: "https://base.test",
            fetchImpl: chain.fetchImpl,
            minConfirmations: 2,
            now: new Date(HEAD_TIME),
            rpcSleepImpl: NOOP_SLEEP,
            interQuoteDelayMs: 0,
            rpcRetryConfig: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
          });

          const lotsAfterFirst = [...(memory.tables.managed_venice_token_lots ?? [])];
          const totalLotCreditAfterFirst = lotsAfterFirst.reduce(
            (sum, row) => sum + Number(row.original_value_micro_usd ?? 0),
            0
          );

          if (shareAddress) {
            // One transfer log can settle at most ONE quote even when multiple open quotes share the address.
            expect(lotsAfterFirst.length).toBe(1);
            expect(first.settled).toBe(1);
          } else {
            // Distinct (txHash, logIndex) logs to distinct deposit addresses each settle at most once.
            expect(lotsAfterFirst.length).toBeLessThanOrEqual(quoteCount);
            expect(first.settled).toBe(lotsAfterFirst.length);
          }

          // Re-running on the same chain state must be strictly idempotent: zero new lots, zero new credit.
          const second = await reconcilePendingManagedVeniceTokenQuotes({
            db: memory.db,
            rpcUrl: "https://base.test",
            fetchImpl: chain.fetchImpl,
            minConfirmations: 2,
            now: new Date(HEAD_TIME),
            rpcSleepImpl: NOOP_SLEEP,
            interQuoteDelayMs: 0,
            rpcRetryConfig: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
          });

          const lotsAfterSecond = memory.tables.managed_venice_token_lots ?? [];
          const totalLotCreditAfterSecond = lotsAfterSecond.reduce(
            (sum, row) => sum + Number(row.original_value_micro_usd ?? 0),
            0
          );
          expect(second.settled).toBe(0);
          expect(lotsAfterSecond.length).toBe(lotsAfterFirst.length);
          expect(totalLotCreditAfterSecond).toBe(totalLotCreditAfterFirst);
        }
      ),
      { numRuns: 30 }
    );
  });

  it("reports budget deferrals honestly and degrades fail-safely under RPC and DB faults", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom<"none" | "rpc_500" | "lot_probe_fail" | "stale_claim_fail">(
          "none",
          "rpc_500",
          "lot_probe_fail",
          "stale_claim_fail"
        ),
        async (quoteCount, budgetSteps, faultMode) => {
          const quotedRaw = 1000n * 10n ** 18n;
          const accounts: MemoryRow[] = [];
          const quotes: MemoryRow[] = [];
          const transfers: FakeTransfer[] = [];

          for (let i = 0; i < quoteCount; i += 1) {
            const addr = depositAddressFor(i + 10);
            accounts.push(makeAccountRow(`acct_${i}`, `user_${i}`));
            quotes.push(
              makeDualQuoteRow({
                id: `quote_${i}`,
                accountId: `acct_${i}`,
                userId: `user_${i}`,
                tokenKey: i % 2 === 0 ? "hermesos" : "hivra",
                tokenAmountRaw: quotedRaw,
                depositAddress: addr,
              })
            );
            transfers.push({
              txHash: `0x${(i + 1).toString(16).padStart(64, "0")}`,
              amountRaw: quotedRaw,
              block: HEAD_BLOCK - 5,
              logIndex: 0,
              to: addr,
              tokenAddress: tokenAddressFor(i % 2 === 0 ? "hermesos" : "hivra"),
            });
          }

          const memory = createManagedVeniceMemoryDb({
            managed_venice_accounts: accounts,
            managed_venice_token_quotes: quotes,
          });

          const chain = createBaseRpcFake({
            latestBlock: HEAD_BLOCK,
            latestTimestamp: HEAD_TIME,
            transfers,
          });

          if (faultMode === "rpc_500") {
            chain.failNext({ method: "eth_getLogs", status: 500, times: 1 });
          } else if (faultMode === "lot_probe_fail") {
            memory.failNext({ table: "managed_venice_token_lots", op: "select", times: 1 });
          } else if (faultMode === "stale_claim_fail") {
            memory.failNext({ table: "ops_cron_heartbeats", op: "upsert", times: 1 });
            memory.failNext({ table: "ops_cron_heartbeats", op: "insert", times: 1 });
            memory.failNext({ table: "ops_cron_heartbeats", op: "update", times: 1 });
          }

          let fakeClockMs = 1_000_000;
          const stepMs = 100;
          const wrappedFetch = async (url: string, init: { body: string }) => {
            fakeClockMs += stepMs;
            return chain.fetchImpl(url, init);
          };

          const summary = await reconcilePendingManagedVeniceTokenQuotes({
            db: memory.db,
            rpcUrl: "https://base.test",
            fetchImpl: wrappedFetch,
            minConfirmations: 2,
            now: new Date(HEAD_TIME),
            clock: () => fakeClockMs,
            openScanBudgetMs: budgetSteps * stepMs,
            surfacingScanBudgetMs: 100_000,
            staleScanBudgetMs: 100_000,
            rpcSleepImpl: NOOP_SLEEP,
            interQuoteDelayMs: 0,
            rpcRetryConfig: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
          });

          // Accounting conservation: every open quote is either checked or deferred (never silently dropped).
          expect(summary.checked + summary.deferred.open).toBeGreaterThanOrEqual(quoteCount);
          expect(summary.checked).toBeLessThanOrEqual(quoteCount);
          const openFailures = summary.failed - summary.transferSurfacing.failed;
          expect(
            summary.settled +
              summary.underconfirmed +
              summary.noMatch +
              summary.manualReview +
              summary.cancelled +
              summary.skipped +
              openFailures
          ).toBe(summary.checked);

          if (faultMode === "rpc_500") {
            // Either a quote failed or was deferred before reaching the failing call; never silently settled as bogus.
            const lots = memory.tables.managed_venice_token_lots ?? [];
            expect(lots.length).toBe(summary.settled);
          }
          if (faultMode === "lot_probe_fail") {
            expect(summary.lotProbeLoadFailed).toBe(true);
          }

          // Conservation between settled count and created lots
          const lots = memory.tables.managed_venice_token_lots ?? [];
          expect(lots.length).toBe(summary.settled);

          // Follow-up tick with generous budget drains any deferred or previously failed quotes cleanly.
          const followUp = await reconcilePendingManagedVeniceTokenQuotes({
            db: memory.db,
            rpcUrl: "https://base.test",
            fetchImpl: chain.fetchImpl,
            minConfirmations: 2,
            now: new Date(HEAD_TIME),
            openScanBudgetMs: 100_000,
            surfacingScanBudgetMs: 100_000,
            staleScanBudgetMs: 100_000,
            rpcSleepImpl: NOOP_SLEEP,
            interQuoteDelayMs: 0,
            rpcRetryConfig: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
          });

          expect(followUp.deferred.open).toBe(0);
          expect((memory.tables.managed_venice_token_lots ?? []).length).toBe(quoteCount);
        }
      ),
      { numRuns: 25 }
    );
  });

  it("selects the earliest qualifying transfer across mixed noise (underpay, wrong-token, later overpay) and surfaces wrong-token items", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<TokenKey>("hermesos", "hivra"),
        fc.bigInt({ min: 500n, max: 5_000n }).map((n) => n * 10n ** 18n),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 100, max: 180 }),
        async (tokenKey, quotedRaw, dustCount, wrongTokenCount, qualifyPct) => {
          const memory = createManagedVeniceMemoryDb({
            managed_venice_accounts: [makeAccountRow("acct_1", "user_1")],
            managed_venice_token_quotes: [
              makeDualQuoteRow({
                id: "quote_1",
                accountId: "acct_1",
                userId: "user_1",
                tokenKey,
                tokenAmountRaw: quotedRaw,
                depositAddress: TEST_DEPOSIT_ADDRESS,
              }),
            ],
          });

          const transfers: FakeTransfer[] = [];
          let txSeq = 1;
          // Dust underpays before the qualifying transfer
          for (let i = 0; i < dustCount; i += 1) {
            transfers.push({
              txHash: `0x${(txSeq++).toString(16).padStart(64, "0")}`,
              amountRaw: quotedRaw / 10n,
              block: HEAD_BLOCK - 30 + i,
              logIndex: 0,
              to: TEST_DEPOSIT_ADDRESS,
              tokenAddress: tokenAddressFor(tokenKey),
            });
          }
          // Wrong-token transfers interleaved
          for (let i = 0; i < wrongTokenCount; i += 1) {
            transfers.push({
              txHash: `0x${(txSeq++).toString(16).padStart(64, "0")}`,
              amountRaw: quotedRaw,
              block: HEAD_BLOCK - 25 + i,
              logIndex: 0,
              to: TEST_DEPOSIT_ADDRESS,
              tokenAddress: otherTokenAddress(tokenKey),
            });
          }
          // Earliest qualifying transfer
          const winningTx = `0x${(txSeq++).toString(16).padStart(64, "0")}`;
          const winningAmount = (quotedRaw * BigInt(qualifyPct)) / 100n;
          transfers.push({
            txHash: winningTx,
            amountRaw: winningAmount,
            block: HEAD_BLOCK - 15,
            logIndex: 0,
            to: TEST_DEPOSIT_ADDRESS,
            tokenAddress: tokenAddressFor(tokenKey),
          });
          // A later qualifying transfer should NOT replace the earliest winning transfer
          transfers.push({
            txHash: `0x${(txSeq++).toString(16).padStart(64, "0")}`,
            amountRaw: quotedRaw,
            block: HEAD_BLOCK - 10,
            logIndex: 0,
            to: TEST_DEPOSIT_ADDRESS,
            tokenAddress: tokenAddressFor(tokenKey),
          });

          const chain = createBaseRpcFake({
            latestBlock: HEAD_BLOCK,
            latestTimestamp: HEAD_TIME,
            transfers,
          });

          const result = await reconcileManagedVeniceTokenQuote({
            quoteId: "quote_1",
            userId: "user_1",
            db: memory.db,
            rpcUrl: "https://base.test",
            fetchImpl: chain.fetchImpl,
            minConfirmations: 2,
            now: new Date(HEAD_TIME),
          });

          expect(result.status).toBe("settled");
          const lots = memory.tables.managed_venice_token_lots ?? [];
          expect(lots).toHaveLength(1);
          expect(lots[0].transaction_hash).toBe(winningTx);
          expect(lots[0].token_key).toBe(tokenKey);
          // Credit scales monotonically with qualifying amount (>= base quote credit)
          expect(Number(lots[0].original_value_micro_usd)).toBeGreaterThanOrEqual(60_000_000);

          // Wrong-token transfers must be surfaced for operator recovery
          const wrongItems = (memory.tables.managed_venice_reconciliation_items ?? []).filter(
            (item) => item.token_address === otherTokenAddress(tokenKey)
          );
          expect(wrongItems.length).toBe(wrongTokenCount);
        }
      ),
      { numRuns: 35 }
    );
  });
});
