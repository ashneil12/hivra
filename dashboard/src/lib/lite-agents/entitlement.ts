import "server-only";

import {
  CLOUD_HOLDER_TIER_TERMS,
  CLOUD_STARTER_ALLOWANCE_MICRO_USD,
  CLOUD_STARTER_DAILY_CAP_MICRO_USD,
  CLOUD_STARTER_DEFAULT_MODEL,
  type CloudHolderTierKey,
} from "@/lib/billing/cloud-holder-tiers";
import type {
  CloudHolderQualificationRow,
  CloudStarterAllowanceClaimRow,
} from "@/lib/billing/cloud-holder-eligibility";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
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
  homeRelay: boolean;
  communityFleets: boolean;
  agentPacks: boolean;
  starterAllowance: LiteStarterAllowanceView;
}

function defaultAllowanceView(claim: CloudStarterAllowanceClaimRow | null): LiteStarterAllowanceView {
  if (!claim) {
    return {
      claimed: false,
      defaultModel: CLOUD_STARTER_DEFAULT_MODEL,
      grantedMicroUsd: CLOUD_STARTER_ALLOWANCE_MICRO_USD,
      remainingMicroUsd: CLOUD_STARTER_ALLOWANCE_MICRO_USD,
      dailyCapMicroUsd: CLOUD_STARTER_DAILY_CAP_MICRO_USD,
      remainingDailyMicroUsd: CLOUD_STARTER_DAILY_CAP_MICRO_USD,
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
 * Resolves a user's Personal Agent entitlement across paid/trial plans and
 * Starter ($5) / Builder ($25) cloud-holder qualifications.
 */
export async function resolveLiteAgentEntitlement(
  userId: string,
): Promise<LiteAgentEntitlement> {
  let paid = false;
  try {
    const sub = await resolveEffectiveSubscription(userId);
    if (sub && !(sub.source === "free" && sub.plan === "free")) {
      paid = true;
    }
  } catch {
    // Fall through to cloud-holder check.
  }

  let cloudTier: CloudHolderTierKey | null = null;
  let claim: CloudStarterAllowanceClaimRow | null = null;

  if (supabaseAdmin) {
    try {
      const { data: rows } = await supabaseAdmin
        .from("cloud_holder_qualifications")
        .select("tier, status")
        .eq("user_id", userId)
        .in("status", ["active", "breach_grace"]);
      const tiers = new Set(
        ((rows ?? []) as Array<Pick<CloudHolderQualificationRow, "tier" | "status">>).map((r) => r.tier),
      );
      if (tiers.has("builder")) cloudTier = "builder";
      else if (tiers.has("starter")) cloudTier = "starter";
    } catch {
      // Missing migration or DB read error: fail closed on cloud tier.
    }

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

  const starterAllowance = defaultAllowanceView(claim);

  if (paid) {
    return {
      allowed: true,
      tier: "paid",
      maxAgents: CLOUD_HOLDER_TIER_TERMS.builder.maxPersonalAgents,
      maxConcurrentTasks: 5,
      homeRelay: true,
      communityFleets: true,
      agentPacks: true,
      starterAllowance,
    };
  }

  if (cloudTier) {
    const terms = CLOUD_HOLDER_TIER_TERMS[cloudTier];
    return {
      allowed: true,
      tier: cloudTier,
      maxAgents: terms.maxPersonalAgents,
      maxConcurrentTasks: cloudTier === "builder" ? 5 : 2,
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
    homeRelay: false,
    communityFleets: false,
    agentPacks: false,
    starterAllowance,
  };
}
