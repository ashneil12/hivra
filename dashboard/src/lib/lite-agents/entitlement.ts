import "server-only";

import {
  CLOUD_HOLDER_TIER_TERMS,
  CLOUD_STARTER_ALLOWANCE_MICRO_USD,
  CLOUD_STARTER_DAILY_CAP_MICRO_USD,
  CLOUD_STARTER_DEFAULT_MODEL,
  type CloudHolderTierKey,
} from "@/lib/billing/cloud-holder-tiers";
import type { CloudStarterAllowanceClaimRow } from "@/lib/billing/cloud-holder-eligibility";
import { resolveHolderPerks } from "@/lib/billing/holder-perks";
import { supabaseAdmin } from "@/lib/supabase";

export interface LiteStarterAllowanceView {
  claimed: boolean;
  defaultModel: string;
  grantedMicroUsd: number;
  remainingMicroUsd: number;
  dailyCapMicroUsd: number;
  remainingDailyMicroUsd: number;
}

export interface LiteAgentEntitlement {
  allowed: boolean;
  tier: "paid" | CloudHolderTierKey | null;
  maxAgents: number;
  maxConcurrentTasks: number;
  dailyCronQuota: number;
  veniceBoostActive: boolean;
  managedVeniceAvailableMicroUsd: number;
  homeRelay: boolean;
  communityFleets: boolean;
  agentPacks: boolean;
  starterAllowance: LiteStarterAllowanceView;
}

function buildAllowanceView(
  claim: CloudStarterAllowanceClaimRow | null,
  eligibleCloudHolder: boolean,
): LiteStarterAllowanceView {
  if (!claim) {
    return {
      claimed: false,
      defaultModel: CLOUD_STARTER_DEFAULT_MODEL,
      grantedMicroUsd: eligibleCloudHolder ? CLOUD_STARTER_ALLOWANCE_MICRO_USD : 0,
      remainingMicroUsd: 0,
      dailyCapMicroUsd: eligibleCloudHolder ? CLOUD_STARTER_DAILY_CAP_MICRO_USD : 0,
      remainingDailyMicroUsd: 0,
    };
  }
  const todayUtc = new Date().toISOString().slice(0, 10);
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
 * Resolves a user's Personal Agent entitlement across paid/trial plans,
 * Starter ($5) / Builder ($25) cloud-holder qualifications, Venice boost,
 * and Managed Venice credit balances.
 */
export async function resolveLiteAgentEntitlement(
  userId: string,
): Promise<LiteAgentEntitlement> {
  const perks = await resolveHolderPerks(userId);

  let claim: CloudStarterAllowanceClaimRow | null = null;
  if (supabaseAdmin) {
    try {
      const { data: claimRow } = await supabaseAdmin
        .from("cloud_starter_allowance_claims")
        .select("*")
        .eq("user_id", userId)
        .maybeSingle();
      if (claimRow) claim = claimRow as CloudStarterAllowanceClaimRow;
    } catch {
      // Missing migration or read error: show unclaimed default.
    }
  }

  const starterAllowance = buildAllowanceView(claim, perks.cloudTier !== null);

  if (perks.paidPlan) {
    return {
      allowed: true,
      tier: "paid",
      maxAgents: CLOUD_HOLDER_TIER_TERMS.builder.maxPersonalAgents,
      maxConcurrentTasks: perks.maxConcurrentTasks,
      dailyCronQuota: perks.dailyCronQuota,
      veniceBoostActive: perks.veniceBoostActive,
      managedVeniceAvailableMicroUsd: perks.managedVeniceAvailableMicroUsd,
      homeRelay: true,
      communityFleets: true,
      agentPacks: true,
      starterAllowance,
    };
  }

  if (perks.cloudTier) {
    const terms = CLOUD_HOLDER_TIER_TERMS[perks.cloudTier];
    return {
      allowed: true,
      tier: perks.cloudTier,
      maxAgents: terms.maxPersonalAgents,
      maxConcurrentTasks: perks.maxConcurrentTasks,
      dailyCronQuota: perks.dailyCronQuota,
      veniceBoostActive: perks.veniceBoostActive,
      managedVeniceAvailableMicroUsd: perks.managedVeniceAvailableMicroUsd,
      homeRelay: terms.homeRelay,
      communityFleets: terms.communityFleets,
      agentPacks: terms.agentPacks,
      starterAllowance,
    };
  }

  return {
    allowed: false,
    tier: null,
    maxAgents: 1,
    maxConcurrentTasks: 2,
    dailyCronQuota: 0,
    veniceBoostActive: perks.veniceBoostActive,
    managedVeniceAvailableMicroUsd: perks.managedVeniceAvailableMicroUsd,
    homeRelay: false,
    communityFleets: false,
    agentPacks: false,
    starterAllowance,
  };
}
