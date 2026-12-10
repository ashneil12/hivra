import "server-only";

import { randomUUID } from "node:crypto";

import {
  consumeCloudStarterAllowance,
  refundCloudStarterAllowance,
  type CloudStarterAllowanceClaimRow,
} from "@/lib/billing/cloud-holder-eligibility";
import {
  CLOUD_STARTER_ALLOWANCE_MICRO_USD,
  CLOUD_STARTER_DAILY_CAP_MICRO_USD,
  CLOUD_STARTER_DEFAULT_MODEL,
} from "@/lib/billing/cloud-holder-tiers";
import { appendManagedVeniceFinancialEvent } from "@/lib/billing/managed-venice-financial-events";
import {
  ManagedVeniceInsufficientBalanceError,
  captureManagedVeniceReservation,
  createManagedVeniceReservation,
  debitManagedVeniceWallet,
  ensureManagedVeniceWalletAccount,
  getManagedVeniceWalletSummary,
  releaseManagedVeniceReservation,
  type ManagedVeniceWalletType,
} from "@/lib/billing/managed-venice-wallets";
import {
  ManagedVeniceSpendCapError,
  assertManagedVeniceWithinSpendCap,
} from "@/lib/billing/managed-venice-spend-caps";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import {
  CHAT_RELEASE_FAILED_RECONCILIATION_REASON,
  markManagedVeniceReconciliationRequired,
} from "@/lib/venice/proxy-settlement";
import { resolveManagedVeniceUpstreamKey } from "@/lib/venice/upstream-keys";

export interface LiteStarterAllowanceSnapshot {
  claimed: boolean;
  defaultModel: string;
  grantedMicroUsd: number;
  remainingMicroUsd: number;
  dailyCapMicroUsd: number;
  remainingDailyMicroUsd: number;
}

export interface LiteManagedBillingReceipt {
  source: "starter_allowance" | "managed_venice" | "chatgpt_codex";
  walletType?: ManagedVeniceWalletType;
  model?: string;
  costMicroUsd: number;
  starterAllowance?: LiteStarterAllowanceSnapshot;
  managedVeniceAvailableMicroUsd?: number;
}

export type ManagedVeniceSummary = Awaited<ReturnType<typeof getManagedVeniceWalletSummary>>;

export interface LiteManagedUsageRecord {
  userId: string;
  walletType: ManagedVeniceWalletType;
  reservationId?: string | null;
  referenceId: string;
  endpoint: string;
  model: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
  estimatedCostMicroUsd: number;
  actualCostMicroUsd: number;
  chargedMicroUsd: number;
  upstreamStatus: number;
  metadata?: Record<string, unknown>;
}

export interface LiteManagedBillingDeps {
  now: () => Date;
  randomId: () => string;
  fetchFn: typeof fetch;
  readStarterClaim: (userId: string) => Promise<CloudStarterAllowanceClaimRow | null>;
  isStarterAccountActive: (userId: string) => Promise<boolean>;
  consumeStarterAllowance: typeof consumeCloudStarterAllowance;
  refundStarterAllowance: typeof refundCloudStarterAllowance;
  getWalletSummary: (userId: string) => Promise<ManagedVeniceSummary | null>;
  assertSpendCap: (params: { userId: string; addMicroUsd: number; now: Date }) => Promise<void>;
  createReservation: typeof createManagedVeniceReservation;
  captureReservation: typeof captureManagedVeniceReservation;
  releaseReservation: typeof releaseManagedVeniceReservation;
  debitWallet: typeof debitManagedVeniceWallet;
  recordWalletUsage: (record: LiteManagedUsageRecord) => Promise<void>;
  fileReconciliation: (params: {
    userId: string;
    referenceId: string;
    reason: string;
    metadata?: Record<string, unknown>;
  }) => Promise<void>;
  resolveUpstreamKey: (input: { referenceId: string; model: string; endpoint: string }) => string | null;
}

export function buildStarterAllowanceSnapshot(
  claim: CloudStarterAllowanceClaimRow | null,
  now: Date,
): LiteStarterAllowanceSnapshot {
  if (!claim) {
    return {
      claimed: false,
      defaultModel: CLOUD_STARTER_DEFAULT_MODEL,
      grantedMicroUsd: CLOUD_STARTER_ALLOWANCE_MICRO_USD,
      remainingMicroUsd: 0,
      dailyCapMicroUsd: CLOUD_STARTER_DAILY_CAP_MICRO_USD,
      remainingDailyMicroUsd: 0,
    };
  }
  const todayUtc = now.toISOString().slice(0, 10);
  const dailySpent = claim.daily_day_utc === todayUtc ? claim.daily_spent_micro_usd : 0;
  return {
    claimed: true,
    defaultModel: claim.default_model,
    grantedMicroUsd: claim.granted_micro_usd,
    remainingMicroUsd: Math.max(0, claim.granted_micro_usd - claim.spent_micro_usd),
    dailyCapMicroUsd: claim.daily_cap_micro_usd,
    remainingDailyMicroUsd: Math.max(0, claim.daily_cap_micro_usd - dailySpent),
  };
}

/**
 * Prefer card USD (earmarked for inference) before liquidating $HermesOS token lots.
 */
export function orderedManagedWalletCandidates(
  summary: ManagedVeniceSummary,
  minMicroUsd = 1,
): Array<{ walletType: ManagedVeniceWalletType; availableMicroUsd: number }> {
  const candidates: Array<{ walletType: ManagedVeniceWalletType; availableMicroUsd: number }> = [
    { walletType: "card", availableMicroUsd: summary.card.availableMicroUsd },
    { walletType: "hermesos", availableMicroUsd: summary.hermesos.availableMicroUsd },
  ];
  return candidates.filter((w) => w.availableMicroUsd >= minMicroUsd);
}

export function createDefaultLiteBillingDeps(): LiteManagedBillingDeps {
  return {
    now: () => new Date(),
    randomId: () => randomUUID(),
    fetchFn: fetch,
    readStarterClaim: async (userId) => {
      if (!supabaseAdmin) return null;
      try {
        const { data } = await supabaseAdmin
          .from("cloud_starter_allowance_claims")
          .select("*")
          .eq("user_id", userId)
          .maybeSingle();
        return (data as CloudStarterAllowanceClaimRow | null) ?? null;
      } catch {
        return null;
      }
    },
    isStarterAccountActive: async (userId) => {
      if (!supabaseAdmin) return false;
      try {
        const { data: rows, error } = await supabaseAdmin
          .from("cloud_holder_qualifications")
          .select("status")
          .eq("user_id", userId);
        if (error) return false;
        const list = (rows ?? []) as Array<{ status?: string }>;
        if (list.length === 0) return true;
        return list.some((r) => r.status === "active" || r.status === "breach_grace");
      } catch {
        return false;
      }
    },
    consumeStarterAllowance: consumeCloudStarterAllowance,
    refundStarterAllowance: refundCloudStarterAllowance,
    getWalletSummary: async (userId) => {
      if (!supabaseAdmin) return null;
      try {
        return await getManagedVeniceWalletSummary(userId);
      } catch {
        return null;
      }
    },
    assertSpendCap: async ({ userId, addMicroUsd, now }) => {
      await assertManagedVeniceWithinSpendCap({ userId, addMicroUsd, now });
    },
    createReservation: createManagedVeniceReservation,
    captureReservation: captureManagedVeniceReservation,
    releaseReservation: releaseManagedVeniceReservation,
    debitWallet: debitManagedVeniceWallet,
    recordWalletUsage: async (record) => {
      if (!supabaseAdmin) return;
      const account = await ensureManagedVeniceWalletAccount(record.userId, supabaseAdmin);
      const totalTokens =
        typeof record.promptTokens === "number" && typeof record.completionTokens === "number"
          ? record.promptTokens + record.completionTokens
          : null;
      const { error } = await supabaseAdmin.from("managed_venice_usage_events").insert({
        account_id: account.id,
        user_id: record.userId,
        reservation_id: record.reservationId ?? null,
        proxy_key_id: null,
        wallet_type: record.walletType,
        provider: "venice",
        endpoint: record.endpoint,
        model: record.model,
        prompt_tokens: record.promptTokens ?? null,
        completion_tokens: record.completionTokens ?? null,
        total_tokens: totalTokens,
        estimated_cost_micro_usd: record.estimatedCostMicroUsd,
        actual_cost_micro_usd: record.actualCostMicroUsd,
        charged_micro_usd: record.chargedMicroUsd,
        discount_micro_usd: 0,
        status: "recorded",
        upstream_status: record.upstreamStatus,
        reference_id: record.referenceId,
        metadata: record.metadata ?? {},
      });
      if (error) {
        log.warn("Failed to record Lite managed Venice usage event", {
          source: "lite_managed_billing",
          userId: record.userId,
          referenceId: record.referenceId,
          error: error.message,
        });
      }
      await appendManagedVeniceFinancialEvent(
        {
          userId: record.userId,
          accountId: account.id,
          walletType: record.walletType,
          eventType: "usage_capture",
          referenceId: record.referenceId,
          idempotencyKey: `lite:usage_capture:${record.referenceId}`,
          amountMicroUsd: record.chargedMicroUsd,
          veniceCostMicroUsd: record.actualCostMicroUsd,
          discountMicroUsd: 0,
          metadata: record.metadata ?? {},
        },
        supabaseAdmin,
      ).catch((err) => {
        log.warn("Failed to append Lite managed Venice financial event", {
          source: "lite_managed_billing",
          userId: record.userId,
          referenceId: record.referenceId,
          error: String(err),
        });
      });
    },
    fileReconciliation: async (params) => {
      if (!supabaseAdmin) return;
      await markManagedVeniceReconciliationRequired(
        {
          userId: params.userId,
          proxyKeyId: null,
          referenceId: params.referenceId,
          reason: params.reason,
          pauseKey: false,
          metadata: params.metadata,
        },
        supabaseAdmin,
      ).catch((err) => {
        log.error("Failed to file Lite managed reconciliation item", err, {
          source: "lite_managed_billing",
          userId: params.userId,
          referenceId: params.referenceId,
          reason: params.reason,
        });
      });
    },
    resolveUpstreamKey: (input) => resolveManagedVeniceUpstreamKey(input)?.key ?? null,
  };
}

/**
 * Atomically pre-debits Starter allowance under Postgres FOR UPDATE before calling
 * upstream Venice, then refunds full hold on upstream failure or unused delta on
 * success. Prevents concurrent TOCTOU cap bypasses completely.
 */
export async function executeWithStarterPreDebit<T>(params: {
  userId: string;
  preDebitMicroUsd: number;
  starterSnapshot: LiteStarterAllowanceSnapshot;
  now: Date;
  deps: LiteManagedBillingDeps;
  logSource: string;
  runUpstream: () => Promise<
    | { ok: true; value: T; actualCostMicroUsd: number }
    | { ok: false; upstreamStatus?: number }
  >;
}): Promise<
  | { status: "ok"; value: T; actualCostMicroUsd: number; starterAllowance: LiteStarterAllowanceSnapshot }
  | { status: "upstream_failed" }
  | { status: "unavailable"; hitDailyCap: boolean; starterAllowance: LiteStarterAllowanceSnapshot }
> {
  const { userId, preDebitMicroUsd, starterSnapshot, now, deps, logSource } = params;
  const debitedMicroUsd = Math.max(1, Math.trunc(preDebitMicroUsd));
  const dayUtc = now.toISOString().slice(0, 10);
  const preDebit = await deps.consumeStarterAllowance({
    userId,
    costMicroUsd: debitedMicroUsd,
    now,
  });

  if (!preDebit.ok) {
    const updated: LiteStarterAllowanceSnapshot = {
      ...starterSnapshot,
      remainingMicroUsd: preDebit.remainingMicroUsd ?? starterSnapshot.remainingMicroUsd,
      remainingDailyMicroUsd: preDebit.remainingDailyMicroUsd ?? starterSnapshot.remainingDailyMicroUsd,
    };
    return {
      status: "unavailable",
      hitDailyCap: preDebit.reason === "daily_cap_reached",
      starterAllowance: updated,
    };
  }

  let upstream: { ok: true; value: T; actualCostMicroUsd: number } | { ok: false; upstreamStatus?: number };
  try {
    upstream = await params.runUpstream();
  } catch (error) {
    log.warn("Lite starter upstream threw; refunding pre-debit", {
      source: logSource,
      userId,
      error: String(error),
    });
    await deps
      .refundStarterAllowance({
        userId,
        refundMicroUsd: debitedMicroUsd,
        dayUtc: preDebit.dayUtc ?? dayUtc,
        now,
      })
      .catch((refundErr) => {
        log.error("Failed to refund Starter pre-debit after upstream throw", refundErr, {
          source: logSource,
          userId,
          preDebitMicroUsd: debitedMicroUsd,
        });
      });
    return { status: "upstream_failed" };
  }

  if (!upstream.ok) {
    log.warn("Lite starter upstream returned error; refunding pre-debit", {
      source: logSource,
      userId,
      upstreamStatus: upstream.upstreamStatus,
    });
    await deps
      .refundStarterAllowance({
        userId,
        refundMicroUsd: debitedMicroUsd,
        dayUtc: preDebit.dayUtc ?? dayUtc,
        now,
      })
      .catch((refundErr) => {
        log.error("Failed to refund Starter pre-debit after upstream error", refundErr, {
          source: logSource,
          userId,
          preDebitMicroUsd: debitedMicroUsd,
        });
      });
    return { status: "upstream_failed" };
  }

  const actualCost = Math.max(1, Math.trunc(upstream.actualCostMicroUsd));
  let finalRemaining = preDebit.remainingMicroUsd ?? Math.max(0, starterSnapshot.remainingMicroUsd - debitedMicroUsd);
  let finalDaily =
    preDebit.remainingDailyMicroUsd ?? Math.max(0, starterSnapshot.remainingDailyMicroUsd - debitedMicroUsd);

  if (actualCost < debitedMicroUsd) {
    const refundDelta = debitedMicroUsd - actualCost;
    const refunded = await deps
      .refundStarterAllowance({
        userId,
        refundMicroUsd: refundDelta,
        dayUtc: preDebit.dayUtc ?? dayUtc,
        now,
      })
      .catch(() => null);
    if (refunded?.ok) {
      finalRemaining = refunded.remainingMicroUsd ?? finalRemaining + refundDelta;
      finalDaily = refunded.remainingDailyMicroUsd ?? finalDaily + refundDelta;
    }
  } else if (actualCost > debitedMicroUsd) {
    const extraDelta = actualCost - debitedMicroUsd;
    const extra = await deps
      .consumeStarterAllowance({ userId, costMicroUsd: extraDelta, now })
      .catch(() => null);
    if (extra?.ok) {
      finalRemaining = extra.remainingMicroUsd ?? Math.max(0, finalRemaining - extraDelta);
      finalDaily = extra.remainingDailyMicroUsd ?? Math.max(0, finalDaily - extraDelta);
    } else {
      log.warn("Lite starter overage above pre-debit could not be fully debited", {
        source: logSource,
        userId,
        preDebitMicroUsd,
        actualCost,
        reason: extra?.reason ?? "error",
      });
    }
  }

  return {
    status: "ok",
    value: upstream.value,
    actualCostMicroUsd: actualCost,
    starterAllowance: {
      ...starterSnapshot,
      remainingMicroUsd: finalRemaining,
      remainingDailyMicroUsd: finalDaily,
    },
  };
}

/**
 * Reserves Managed Venice funds (card first, then token wallet), calls upstream,
 * releases ONLY on upstream error/non-2xx, and on 200 OK settles capture + overage +
 * usage/financial ledger without ever releasing a paid hold on capture error.
 */
export async function executeWithManagedWallet<T>(params: {
  userId: string;
  walletSummary: ManagedVeniceSummary;
  now: Date;
  deps: LiteManagedBillingDeps;
  logSource: string;
  endpoint: string;
  model: string;
  expiresAt: string;
  planForWallet: (
    candidate: { walletType: ManagedVeniceWalletType; availableMicroUsd: number },
  ) => {
    reservedMicroUsd: number;
    estimatedCostMicroUsd: number;
    reservationMetadata: Record<string, unknown>;
    runUpstream: () => Promise<
      | {
          ok: true;
          value: T;
          actualCostMicroUsd: number;
          chargedMicroUsd: number;
          promptTokens?: number | null;
          completionTokens?: number | null;
          modelUsed: string;
          usageMetadata?: Record<string, unknown>;
        }
      | { ok: false; upstreamStatus?: number }
    >;
  } | null;
}): Promise<
  | {
      status: "ok";
      value: T;
      walletType: ManagedVeniceWalletType;
      costMicroUsd: number;
      managedVeniceAvailableMicroUsd: number;
    }
  | { status: "upstream_failed" }
  | { status: "spend_cap" }
  | { status: "insufficient" }
> {
  const { userId, walletSummary, now, deps, logSource, endpoint, model, expiresAt } = params;
  const candidates = orderedManagedWalletCandidates(walletSummary);

  for (const candidate of candidates) {
    const plan = params.planForWallet(candidate);
    if (!plan) continue;

    const holdReferenceId = deps.randomId();
    let reservationId: string | null = null;
    try {
      await deps.assertSpendCap({ userId, addMicroUsd: plan.reservedMicroUsd, now });
      const created = await deps.createReservation({
        userId,
        walletType: candidate.walletType,
        amountMicroUsd: plan.reservedMicroUsd,
        referenceId: holdReferenceId,
        estimatedCostMicroUsd: plan.estimatedCostMicroUsd,
        model,
        endpoint,
        expiresAt,
        metadata: plan.reservationMetadata,
      });
      if (created && typeof created === "object" && typeof (created as { id?: unknown }).id === "string") {
        reservationId = (created as { id: string }).id;
      }
    } catch (error) {
      if (error instanceof ManagedVeniceInsufficientBalanceError) continue;
      if (error instanceof ManagedVeniceSpendCapError) return { status: "spend_cap" };
      log.warn("Lite managed wallet reservation failed", {
        source: logSource,
        userId,
        walletType: candidate.walletType,
        error: String(error),
      });
      return { status: "upstream_failed" };
    }

    // Separate upstream call from post-200 settlement so a capture failure NEVER
    // releases a hold after Venice already answered 200 OK.
    let upstream:
      | {
          ok: true;
          value: T;
          actualCostMicroUsd: number;
          chargedMicroUsd: number;
          promptTokens?: number | null;
          completionTokens?: number | null;
          modelUsed: string;
          usageMetadata?: Record<string, unknown>;
        }
      | { ok: false; upstreamStatus?: number };
    try {
      upstream = await plan.runUpstream();
    } catch (error) {
      try {
        await deps.releaseReservation({ userId, referenceId: holdReferenceId });
      } catch (releaseErr) {
        log.error("Lite managed wallet release failed after upstream throw; filing reconciliation", releaseErr, {
          source: logSource,
          userId,
          referenceId: holdReferenceId,
        });
        await deps.fileReconciliation({
          userId,
          referenceId: holdReferenceId,
          reason: CHAT_RELEASE_FAILED_RECONCILIATION_REASON,
          metadata: { endpoint, cause: "upstream_threw" },
        }).catch(() => {});
      }
      log.warn("Lite managed wallet upstream threw; released reservation", {
        source: logSource,
        userId,
        referenceId: holdReferenceId,
        error: String(error),
      });
      return { status: "upstream_failed" };
    }

    if (!upstream.ok) {
      try {
        await deps.releaseReservation({ userId, referenceId: holdReferenceId });
      } catch (releaseErr) {
        log.error("Lite managed wallet release failed after upstream error; filing reconciliation", releaseErr, {
          source: logSource,
          userId,
          referenceId: holdReferenceId,
          upstreamStatus: upstream.upstreamStatus,
        });
        await deps.fileReconciliation({
          userId,
          referenceId: holdReferenceId,
          reason: CHAT_RELEASE_FAILED_RECONCILIATION_REASON,
          metadata: { endpoint, upstreamStatus: upstream.upstreamStatus ?? null },
        }).catch(() => {});
      }
      log.warn("Lite managed wallet upstream returned error; released reservation", {
        source: logSource,
        userId,
        referenceId: holdReferenceId,
        upstreamStatus: upstream.upstreamStatus,
      });
      return { status: "upstream_failed" };
    }

    const chargedMicroUsd = Math.max(1, Math.trunc(upstream.chargedMicroUsd));
    const captureAmount = Math.min(chargedMicroUsd, plan.reservedMicroUsd);
    const overage = Math.max(0, chargedMicroUsd - captureAmount);

    let captureOk = false;
    let overagePaid = 0;
    try {
      await deps.captureReservation({
        userId,
        referenceId: holdReferenceId,
        captureMicroUsd: captureAmount,
      });
      captureOk = true;
    } catch (error) {
      log.error("Lite managed wallet capture failed after Venice 200 OK", error, {
        source: logSource,
        userId,
        referenceId: holdReferenceId,
        captureAmount,
      });
      await deps.fileReconciliation({
        userId,
        referenceId: holdReferenceId,
        reason: "lite_managed_capture_failed",
        metadata: {
          endpoint,
          model: upstream.modelUsed,
          captureAmount,
          chargedMicroUsd,
          usageCostMicroUsd: chargedMicroUsd,
        },
      });
    }

    if (captureOk && overage > 0) {
      try {
        await deps.debitWallet({
          userId,
          walletType: candidate.walletType,
          amountMicroUsd: overage,
          referenceId: `${holdReferenceId}:overage`,
        });
        overagePaid = overage;
      } catch (error) {
        log.warn("Lite managed wallet overage debit failed; filing reconciliation", {
          source: logSource,
          userId,
          referenceId: holdReferenceId,
          overage,
          error: String(error),
        });
        await deps.fileReconciliation({
          userId,
          referenceId: holdReferenceId,
          reason: "lite_managed_overage_unpaid",
          metadata: { endpoint, model: upstream.modelUsed, overage, chargedMicroUsd },
        });
      }
    }

    const settledMicroUsd = captureOk ? captureAmount + overagePaid : 0;

    await deps
      .recordWalletUsage({
        userId,
        walletType: candidate.walletType,
        reservationId,
        referenceId: holdReferenceId,
        endpoint,
        model: upstream.modelUsed,
        promptTokens: upstream.promptTokens ?? null,
        completionTokens: upstream.completionTokens ?? null,
        estimatedCostMicroUsd: plan.estimatedCostMicroUsd,
        actualCostMicroUsd: upstream.actualCostMicroUsd,
        chargedMicroUsd: settledMicroUsd,
        upstreamStatus: 200,
        metadata: {
          ...plan.reservationMetadata,
          ...(upstream.usageMetadata ?? {}),
        },
      })
      .catch(() => {});

    const refreshed = await deps.getWalletSummary(userId).catch(() => null);
    const totalAvailable = refreshed
      ? refreshed.card.availableMicroUsd + refreshed.hermesos.availableMicroUsd
      : Math.max(
          0,
          walletSummary.card.availableMicroUsd + walletSummary.hermesos.availableMicroUsd - chargedMicroUsd,
        );

    return {
      status: "ok",
      value: upstream.value,
      walletType: candidate.walletType,
      costMicroUsd: chargedMicroUsd,
      managedVeniceAvailableMicroUsd: totalAvailable,
    };
  }

  return { status: "insufficient" };
}
