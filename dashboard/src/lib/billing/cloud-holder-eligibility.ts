import "server-only";

import { getRiskAssessment, type RiskAssessmentRow } from "@/lib/abuse/repository";
import {
  isNewTokenQualificationRefused,
  type TokenGeoDecision,
} from "@/lib/compliance/token-geo-gate";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";

import {
  CLOUD_HOLDER_TIER_ORDER,
  CLOUD_STARTER_ALLOWANCE_MICRO_USD,
  CLOUD_STARTER_DAILY_CAP_MICRO_USD,
  CLOUD_STARTER_DEFAULT_MODEL,
  cloudHolderThresholdCode,
  cloudHolderUsdCents,
  type CloudHolderThresholdCode,
  type CloudHolderTierKey,
  type CloudHolderThresholds,
} from "./cloud-holder-tiers";
import { getGatedPlatformTokenPrice } from "./live-thresholds";
import {
  computeTokensRequiredForUsdTarget,
  type HermesPriceQuote,
} from "./price-feed";
import { REQUALIFICATION_GRACE_HOURS } from "./tier-thresholds";
import { isEvmAddress, normalizeEvmAddress } from "./token-holdings";
import {
  HERMESOS_TOKEN,
  type PlatformToken,
  type PlatformTokenKey,
} from "./token-registry";
import { isWalletClaimedByAnotherAccount } from "./wallet-verification";

const LOG_SOURCE = "cloud-holder-eligibility";
const GRACE_MS = REQUALIFICATION_GRACE_HOURS * 60 * 60 * 1000;

export type CloudHolderStatus = "active" | "breach_grace" | "suspended";

export interface CloudHolderQualificationRow {
  id: string;
  user_id: string;
  tier: CloudHolderTierKey;
  token_key: PlatformTokenKey;
  token_address: string;
  wallet_address: string;
  threshold_code: CloudHolderThresholdCode;
  qualifying_quantity: string;
  status: CloudHolderStatus;
  qualified_at: string;
  breach_started_at: string | null;
  last_evaluated_at: string;
}

export interface CloudStarterAllowanceClaimRow {
  id: string;
  user_id: string;
  wallet_address: string;
  default_model: string;
  granted_micro_usd: number;
  spent_micro_usd: number;
  daily_cap_micro_usd: number;
  daily_day_utc: string;
  daily_spent_micro_usd: number;
  claimed_at: string;
}

export interface LiveCloudHolderThresholds extends CloudHolderThresholds {
  priceUsd: string;
  priceFetchedAt: Date;
}

type PriceFetch = (options: { timeoutMs?: number }) => Promise<HermesPriceQuote>;

export async function getLiveCloudHolderThresholds(options: {
  now?: Date;
  fetchImpl?: PriceFetch;
  token?: PlatformToken;
} = {}): Promise<LiveCloudHolderThresholds> {
  const token = options.token ?? HERMESOS_TOKEN;
  const { price, fetchedAt } = await getGatedPlatformTokenPrice({
    now: options.now,
    fetchImpl: options.fetchImpl,
    token,
  });

  const starterAmount = computeTokensRequiredForUsdTarget({
    usdTargetCents: cloudHolderUsdCents("starter"),
    priceUsdPerToken: price.priceUsd,
    tokenDecimals: token.decimals,
    rounding: "up",
  }).raw;

  const builderAmount = computeTokensRequiredForUsdTarget({
    usdTargetCents: cloudHolderUsdCents("builder"),
    priceUsdPerToken: price.priceUsd,
    tokenDecimals: token.decimals,
    rounding: "up",
  }).raw;

  return {
    starter: {
      tier: "starter",
      code: cloudHolderThresholdCode("starter"),
      amount: starterAmount,
    },
    builder: {
      tier: "builder",
      code: cloudHolderThresholdCode("builder"),
      amount: builderAmount,
    },
    priceUsd: price.priceUsd,
    priceFetchedAt: fetchedAt,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = any;

export interface EvaluateCloudHolderParams {
  userId: string;
  walletAddress: string;
  balanceRaw: bigint;
  token: PlatformToken;
  now?: Date;
  geoDecision?: TokenGeoDecision;
  tokenGeo?: TokenGeoDecision;
  db?: SupabaseLike | null;
  fetchThresholds?: () => Promise<LiveCloudHolderThresholds>;
  checkWalletClaimedByAnother?: (params: {
    userId: string;
    walletAddress: string;
  }) => Promise<boolean>;
  checkGeoRefused?: (userId: string) => Promise<boolean>;
}

export interface EvaluateCloudHolderResult {
  highestActiveTier: CloudHolderTierKey | null;
  grandfathered: boolean;
  geoBlocked: boolean;
  walletConflict: boolean;
  rows: CloudHolderQualificationRow[];
}

function highestActiveFromRows(rows: CloudHolderQualificationRow[]): CloudHolderTierKey | null {
  const active = new Set<CloudHolderTierKey>(
    rows
      .filter((row) => row.status === "active" || row.status === "breach_grace")
      .map((row) => row.tier)
  );
  if (active.has("builder")) return "builder";
  if (active.has("starter")) return "starter";
  return null;
}

export async function evaluateAndRecordCloudHolderEligibility(
  params: EvaluateCloudHolderParams
): Promise<EvaluateCloudHolderResult> {
  const db = params.db ?? supabaseAdmin;
  if (!db) {
    throw new Error("supabaseAdmin is not configured");
  }

  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const normalizedWallet = normalizeEvmAddress(params.walletAddress);
  if (!isEvmAddress(normalizedWallet)) {
    throw new Error("Invalid wallet address for cloud-holder evaluation");
  }

  const { data: existingData, error: readError } = await db
    .from("cloud_holder_qualifications")
    .select("*")
    .eq("user_id", params.userId);

  if (readError) {
    throw new Error(`Failed to read cloud_holder_qualifications: ${readError.message}`);
  }

  const existingRows = ((existingData ?? []) as CloudHolderQualificationRow[]).slice();
  const byTier = new Map<CloudHolderTierKey, CloudHolderQualificationRow>();
  for (const row of existingRows) {
    byTier.set(row.tier, row);
  }

  let grandfathered = false;

  // 1. Evaluate existing rows against their locked qualifying_quantity.
  // Existing rows never consult geo-policy and are never repriced on dips.
  for (const row of existingRows) {
    if (row.status === "suspended") continue;
    const rawLocked = String(row.qualifying_quantity ?? "").trim();
    if (!/^\d+$/.test(rawLocked)) continue;
    const lockedQty = BigInt(rawLocked);
    const sameToken =
      row.token_key === params.token.key &&
      row.token_address.toLowerCase() === params.token.address.toLowerCase();

    if (!sameToken) continue;

    if (params.balanceRaw >= lockedQty) {
      grandfathered = true;
      const nextPatch = {
        status: "active" as const,
        breach_started_at: null,
        wallet_address: normalizedWallet,
        last_evaluated_at: nowIso,
        updated_at: nowIso,
      };
      const { error: updateError } = await db
        .from("cloud_holder_qualifications")
        .update(nextPatch)
        .eq("id", row.id);
      if (updateError) {
        throw new Error(`Failed to refresh cloud_holder_qualifications: ${updateError.message}`);
      }
      byTier.set(row.tier, { ...row, ...nextPatch });
    } else if (row.status === "active") {
      const nextPatch = {
        status: "breach_grace" as const,
        breach_started_at: nowIso,
        last_evaluated_at: nowIso,
        updated_at: nowIso,
      };
      const { error: updateError } = await db
        .from("cloud_holder_qualifications")
        .update(nextPatch)
        .eq("id", row.id);
      if (updateError) {
        throw new Error(`Failed to mark cloud-holder breach grace: ${updateError.message}`);
      }
      byTier.set(row.tier, { ...row, ...nextPatch });
    } else if (row.status === "breach_grace") {
      const breachMs = row.breach_started_at ? new Date(row.breach_started_at).getTime() : 0;
      const expired = !breachMs || now.getTime() - breachMs >= GRACE_MS;
      const nextPatch = expired
        ? {
            status: "suspended" as const,
            last_evaluated_at: nowIso,
            updated_at: nowIso,
          }
        : {
            last_evaluated_at: nowIso,
            updated_at: nowIso,
          };
      const { error: updateError } = await db
        .from("cloud_holder_qualifications")
        .update(nextPatch)
        .eq("id", row.id);
      if (updateError) {
        throw new Error(`Failed to update cloud-holder breach grace: ${updateError.message}`);
      }
      byTier.set(row.tier, { ...row, ...nextPatch });
    }
  }

  // 2. Check new qualifications (or re-qualifications of suspended rows) against live thresholds.
  const tiersNeedingEval = CLOUD_HOLDER_TIER_ORDER.filter((tier) => {
    const row = byTier.get(tier);
    return !row || row.status === "suspended";
  });

  let geoBlocked = false;
  let walletConflict = false;

  if (tiersNeedingEval.length > 0 && params.balanceRaw > 0n) {
    const effectiveGeo = params.tokenGeo ?? params.geoDecision;
    const refusedByGeo =
      effectiveGeo?.blocked === true ||
      (await (params.checkGeoRefused ?? ((uid: string) => isNewTokenQualificationRefused(uid)))(
        params.userId
      ));

    if (refusedByGeo) {
      geoBlocked = true;
    } else {
      const claimedByAnother = await (
        params.checkWalletClaimedByAnother ??
        ((p: { userId: string; walletAddress: string }) =>
          isWalletClaimedByAnotherAccount({
            userId: p.userId,
            address: p.walletAddress,
            db,
          }).then((result) => Boolean(result)))
      )({
        userId: params.userId,
        walletAddress: normalizedWallet,
      });

      if (claimedByAnother) {
        walletConflict = true;
      } else {
        const thresholds = await (
          params.fetchThresholds ??
          (() => getLiveCloudHolderThresholds({ now, token: params.token }))
        )();

        for (const tier of tiersNeedingEval) {
          const threshold = thresholds[tier];
          if (params.balanceRaw < threshold.amount) continue;

          const payload = {
            user_id: params.userId,
            tier,
            token_key: params.token.key,
            token_address: params.token.address.toLowerCase(),
            wallet_address: normalizedWallet,
            threshold_code: threshold.code,
            qualifying_quantity: threshold.amount.toString(),
            status: "active" as const,
            qualified_at: nowIso,
            breach_started_at: null,
            last_evaluated_at: nowIso,
            updated_at: nowIso,
          };

          const { data: upserted, error: upsertError } = await db
            .from("cloud_holder_qualifications")
            .upsert(payload, { onConflict: "user_id,tier" })
            .select("*")
            .single();

          if (upsertError) {
            throw new Error(`Failed to persist cloud-holder qualification: ${upsertError.message}`);
          }

          byTier.set(tier, upserted as CloudHolderQualificationRow);
        }
      }
    }
  }

  const finalRows = [...byTier.values()];
  return {
    highestActiveTier: highestActiveFromRows(finalRows),
    grandfathered,
    geoBlocked,
    walletConflict,
    rows: finalRows,
  };
}

/**
 * True when the user holds an active or in-grace Starter ($5) or Builder ($25)
 * cloud-holder qualification. Fails closed (false) on error or missing config.
 */
export async function hasActiveCloudHolderAccess(
  userId: string,
  deps: { db?: SupabaseLike | null } = {}
): Promise<boolean> {
  const db = deps.db ?? supabaseAdmin;
  if (!db) return false;
  try {
    const { data, error } = await db
      .from("cloud_holder_qualifications")
      .select("id")
      .eq("user_id", userId)
      .in("status", ["active", "breach_grace"])
      .limit(1);
    if (error) {
      log.warn("hasActiveCloudHolderAccess failed", {
        source: LOG_SOURCE,
        failureType: "cloud_holder_read_failed",
        userId,
        errorCode: error.code,
      });
      return false;
    }
    return Array.isArray(data) && data.length > 0;
  } catch (error) {
    log.warn(
      "hasActiveCloudHolderAccess threw",
      { source: LOG_SOURCE, failureType: "cloud_holder_read_threw", userId },
      error
    );
    return false;
  }
}

export function isHighRiskForStarterAllowance(assessment: RiskAssessmentRow | null): boolean {
  if (!assessment) return false;
  if (assessment.decision === "block") return true;
  if (assessment.risk_tier === "high" || assessment.risk_tier === "critical") return true;
  if (assessment.decision === "require_card" && !assessment.card_satisfied_at) return true;
  return false;
}

export type ClaimCloudStarterAllowanceResult =
  | { ok: true; alreadyClaimed: boolean; claim: CloudStarterAllowanceClaimRow }
  | {
      ok: false;
      reason:
        | "not_qualified"
        | "geo_blocked"
        | "high_risk_signup"
        | "invalid_wallet"
        | "wallet_already_claimed";
    };

export async function claimCloudStarterAllowance(params: {
  userId: string;
  walletAddress: string;
  geoDecision?: TokenGeoDecision;
  db?: SupabaseLike | null;
  checkCloudHolderAccess?: (userId: string) => Promise<boolean>;
  checkGeoRefused?: (userId: string) => Promise<boolean>;
  readRiskAssessment?: (userId: string) => Promise<RiskAssessmentRow | null>;
}): Promise<ClaimCloudStarterAllowanceResult> {
  const db = params.db ?? supabaseAdmin;
  if (!db) {
    throw new Error("supabaseAdmin is not configured");
  }

  const normalizedWallet = normalizeEvmAddress(params.walletAddress);
  if (!isEvmAddress(normalizedWallet)) {
    return { ok: false, reason: "invalid_wallet" };
  }

  // Idempotent read for an existing claim by this same account first.
  const { data: existingOwn, error: ownReadError } = await db
    .from("cloud_starter_allowance_claims")
    .select("*")
    .eq("user_id", params.userId)
    .maybeSingle();

  if (ownReadError) {
    throw new Error(`Failed to read cloud_starter_allowance_claims: ${ownReadError.message}`);
  }
  if (existingOwn) {
    return {
      ok: true,
      alreadyClaimed: true,
      claim: existingOwn as CloudStarterAllowanceClaimRow,
    };
  }

  const refusedByGeo =
    params.geoDecision?.blocked === true ||
    (await (params.checkGeoRefused ?? ((uid: string) => isNewTokenQualificationRefused(uid)))(
      params.userId
    ));
  if (refusedByGeo) {
    return { ok: false, reason: "geo_blocked" };
  }

  const qualified = await (
    params.checkCloudHolderAccess ?? ((uid: string) => hasActiveCloudHolderAccess(uid, { db }))
  )(params.userId);
  if (!qualified) {
    return { ok: false, reason: "not_qualified" };
  }

  const assessment = await (params.readRiskAssessment ?? getRiskAssessment)(params.userId);
  if (isHighRiskForStarterAllowance(assessment)) {
    return { ok: false, reason: "high_risk_signup" };
  }

  const { data: inserted, error: insertError } = await db
    .from("cloud_starter_allowance_claims")
    .insert({
      user_id: params.userId,
      wallet_address: normalizedWallet,
      default_model: CLOUD_STARTER_DEFAULT_MODEL,
      granted_micro_usd: CLOUD_STARTER_ALLOWANCE_MICRO_USD,
      daily_cap_micro_usd: CLOUD_STARTER_DAILY_CAP_MICRO_USD,
    })
    .select("*")
    .single();

  if (!insertError && inserted) {
    return {
      ok: true,
      alreadyClaimed: false,
      claim: inserted as CloudStarterAllowanceClaimRow,
    };
  }

  if (insertError?.code === "23505") {
    const { data: retryOwn } = await db
      .from("cloud_starter_allowance_claims")
      .select("*")
      .eq("user_id", params.userId)
      .maybeSingle();
    if (retryOwn) {
      return {
        ok: true,
        alreadyClaimed: true,
        claim: retryOwn as CloudStarterAllowanceClaimRow,
      };
    }
    return { ok: false, reason: "wallet_already_claimed" };
  }

  throw new Error(
    `Failed to claim cloud starter allowance: ${insertError?.message ?? "unknown error"}`
  );
}

export interface ConsumeCloudStarterAllowanceResult {
  ok: boolean;
  reason: "consumed" | "not_claimed" | "exhausted" | "daily_cap_reached" | "invalid_cost";
  remainingMicroUsd?: number;
  remainingDailyMicroUsd?: number;
  dayUtc?: string;
}

export async function consumeCloudStarterAllowance(params: {
  userId: string;
  costMicroUsd: number;
  now?: Date;
  db?: SupabaseLike | null;
}): Promise<ConsumeCloudStarterAllowanceResult> {
  const db = params.db ?? supabaseAdmin;
  if (!db) {
    throw new Error("supabaseAdmin is not configured");
  }

  if (!Number.isFinite(params.costMicroUsd) || Math.trunc(params.costMicroUsd) <= 0) {
    return { ok: false, reason: "invalid_cost" };
  }
  const { data, error } = await db.rpc("consume_cloud_starter_allowance", {
    p_user_id: params.userId,
    p_cost_micro_usd: Math.trunc(params.costMicroUsd),
    p_now: (params.now ?? new Date()).toISOString(),
  });

  if (error) {
    throw new Error(`consume_cloud_starter_allowance failed: ${error.message}`);
  }

  const row = (data ?? {}) as Record<string, unknown>;
  return {
    ok: row.ok === true,
    reason: (typeof row.reason === "string"
      ? row.reason
      : "not_claimed") as ConsumeCloudStarterAllowanceResult["reason"],
    remainingMicroUsd:
      typeof row.remainingMicroUsd === "number" ? row.remainingMicroUsd : undefined,
    remainingDailyMicroUsd:
      typeof row.remainingDailyMicroUsd === "number" ? row.remainingDailyMicroUsd : undefined,
    dayUtc: typeof row.dayUtc === "string" ? row.dayUtc : undefined,
  };
}

export interface RefundCloudStarterAllowanceResult {
  ok: boolean;
  reason: "refunded" | "not_claimed" | "invalid_refund";
  remainingMicroUsd?: number;
  remainingDailyMicroUsd?: number;
  dayUtc?: string;
}

export async function refundCloudStarterAllowance(params: {
  userId: string;
  refundMicroUsd: number;
  dayUtc: string;
  now?: Date;
  db?: SupabaseLike | null;
}): Promise<RefundCloudStarterAllowanceResult> {
  const db = params.db ?? supabaseAdmin;
  if (!db) {
    throw new Error("supabaseAdmin is not configured");
  }

  if (!Number.isFinite(params.refundMicroUsd) || Math.trunc(params.refundMicroUsd) <= 0) {
    return { ok: false, reason: "invalid_refund" };
  }
  const { data, error } = await db.rpc("refund_cloud_starter_allowance", {
    p_user_id: params.userId,
    p_refund_micro_usd: Math.trunc(params.refundMicroUsd),
    p_day_utc: params.dayUtc,
    p_now: (params.now ?? new Date()).toISOString(),
  });

  if (error) {
    throw new Error(`refund_cloud_starter_allowance failed: ${error.message}`);
  }

  const row = (data ?? {}) as Record<string, unknown>;
  return {
    ok: row.ok === true,
    reason: (typeof row.reason === "string"
      ? row.reason
      : "not_claimed") as RefundCloudStarterAllowanceResult["reason"],
    remainingMicroUsd:
      typeof row.remainingMicroUsd === "number" ? row.remainingMicroUsd : undefined,
    remainingDailyMicroUsd:
      typeof row.remainingDailyMicroUsd === "number" ? row.remainingDailyMicroUsd : undefined,
    dayUtc: typeof row.dayUtc === "string" ? row.dayUtc : undefined,
  };
}
