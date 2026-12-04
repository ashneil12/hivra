import "server-only";

import {
  CLOUD_HOLDER_TIER_TERMS,
  type CloudHolderTierKey,
} from "@/lib/billing/cloud-holder-tiers";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { getManagedVeniceWalletSummary } from "@/lib/billing/managed-venice-wallets";
import { isVeniceBoostEligible } from "@/lib/billing/venice-compute-boost";
import type { PlanKey } from "@/lib/subscription/plans";
import { supabaseAdmin } from "@/lib/supabase";

export const DAILY_CRON_QUOTA_BY_TIER = {
  none: 0,
  starter: 3,
  builder: 20,
  paid: 20,
} as const;

export const VENICE_BOOST_CRON_MULTIPLIER = 2;
export const VENICE_BOOST_EXTRA_CONCURRENT_TASKS = 2;

export interface HolderPerksSummary {
  cloudTier: CloudHolderTierKey | null;
  paidPlan: Exclude<PlanKey, "free"> | null;
  paidSource: string | null;
  veniceBoostActive: boolean;
  /** True when the +1 vCPU / +2 GB VM boost applies (paid card or yearly token plans; reserved holder-seat RAM stays exact). */
  vmComputeBoostApplies: boolean;
  /** Daily Personal Agent check-in / cron runs allowed. Doubled when Venice boost is active. */
  dailyCronQuota: number;
  /** Concurrent Personal Agent background tasks allowed. */
  maxConcurrentTasks: number;
  /** Total available Managed Venice credit across card + token wallets (micro-USD). */
  managedVeniceAvailableMicroUsd: number;
  homeRelay: boolean;
  communityFleets: boolean;
  agentPacks: boolean;
  hivraLabEligible: boolean;
}

export async function resolveHolderPerks(userId: string): Promise<HolderPerksSummary> {
  let paidPlan: Exclude<PlanKey, "free"> | null = null;
  let paidSource: string | null = null;
  try {
    const sub = await resolveEffectiveSubscription(userId);
    if (sub && sub.plan !== "free") {
      paidPlan = sub.plan as Exclude<PlanKey, "free">;
      paidSource = sub.source;
    }
  } catch {
    // Fall through to cloud-holder lookup.
  }

  let cloudTier: CloudHolderTierKey | null = null;
  if (supabaseAdmin) {
    try {
      const { data: rows } = await supabaseAdmin
        .from("cloud_holder_qualifications")
        .select("tier, status")
        .eq("user_id", userId)
        .in("status", ["active", "breach_grace"]);
      const tiers = new Set(((rows ?? []) as Array<{ tier: string }>).map((r) => r.tier));
      if (tiers.has("builder")) cloudTier = "builder";
      else if (tiers.has("starter")) cloudTier = "starter";
    } catch {
      // Missing table or DB error: fail closed on cloud tier.
    }
  }

  let veniceBoostActive = false;
  try {
    veniceBoostActive = await isVeniceBoostEligible(userId);
  } catch {
    veniceBoostActive = false;
  }

  let managedVeniceAvailableMicroUsd = 0;
  try {
    const summary = await getManagedVeniceWalletSummary(userId);
    managedVeniceAvailableMicroUsd =
      summary.card.availableMicroUsd + summary.hermesos.availableMicroUsd;
  } catch {
    managedVeniceAvailableMicroUsd = 0;
  }

  const baseCronQuota = paidPlan
    ? DAILY_CRON_QUOTA_BY_TIER.paid
    : cloudTier
      ? DAILY_CRON_QUOTA_BY_TIER[cloudTier]
      : DAILY_CRON_QUOTA_BY_TIER.none;

  const baseTasks = paidPlan || cloudTier === "builder" ? 5 : cloudTier === "starter" ? 2 : 0;

  const dailyCronQuota =
    baseCronQuota > 0 && veniceBoostActive
      ? baseCronQuota * VENICE_BOOST_CRON_MULTIPLIER
      : baseCronQuota;
  const maxConcurrentTasks =
    baseTasks > 0 && veniceBoostActive
      ? baseTasks + VENICE_BOOST_EXTRA_CONCURRENT_TASKS
      : baseTasks;

  const vmComputeBoostApplies = Boolean(
    veniceBoostActive && paidPlan !== null && paidSource !== "token_holding",
  );

  const cloudTerms = cloudTier ? CLOUD_HOLDER_TIER_TERMS[cloudTier] : null;
  const homeRelay = Boolean(paidPlan !== null || cloudTerms?.homeRelay);
  const communityFleets = Boolean(paidPlan !== null || cloudTerms?.communityFleets);
  const agentPacks = Boolean(paidPlan !== null || cloudTerms?.agentPacks);
  const hivraLabEligible = Boolean(paidPlan !== null || cloudTier !== null);

  return {
    cloudTier,
    paidPlan,
    paidSource,
    veniceBoostActive,
    vmComputeBoostApplies,
    dailyCronQuota,
    maxConcurrentTasks,
    managedVeniceAvailableMicroUsd,
    homeRelay,
    communityFleets,
    agentPacks,
    hivraLabEligible,
  };
}
