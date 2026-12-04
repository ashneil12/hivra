/**
 * Client-safe terms for unlimited-seat cloud-holder tiers (Starter $5,
 * Builder $25) and the predictable 128 GB per-box holder seat release schedule.
 *
 * Intentionally separate from `HOLDER_TIER_TERMS` / `TierKey` ("pro" | "power")
 * so Cloudflare Personal Agent / Home-Relay holder access never enters the
 * Proxmox VM waitlist (`holder_admissions`) or hosted yearly-token quotes.
 *
 * Token quantities are never hardcoded here: they are resolved from live gated
 * market prices at evaluation time and locked on first qualification.
 */

export const CLOUD_STARTER_DEFAULT_MODEL = "deepseek-4.1-flash" as const;
export const CLOUD_STARTER_ALLOWANCE_MICRO_USD = 1_000_000 as const; // $1.00 one-time
export const CLOUD_STARTER_DAILY_CAP_MICRO_USD = 250_000 as const;   // $0.25/day UTC

export const CLOUD_HOLDER_TIER_TERMS = {
  starter: {
    tier: "starter",
    name: "Starter",
    usd: 5,
    usdCents: 500,
    maxPersonalAgents: 1,
    storageGb: 0.5,
    starterInferenceMicroUsd: CLOUD_STARTER_ALLOWANCE_MICRO_USD,
    starterDailyCapMicroUsd: CLOUD_STARTER_DAILY_CAP_MICRO_USD,
    defaultModel: CLOUD_STARTER_DEFAULT_MODEL,
    homeRelay: false,
    communityFleets: false,
    agentPacks: false,
  },
  builder: {
    tier: "builder",
    name: "Builder",
    usd: 25,
    usdCents: 2_500,
    maxPersonalAgents: 5,
    storageGb: 2,
    starterInferenceMicroUsd: CLOUD_STARTER_ALLOWANCE_MICRO_USD,
    starterDailyCapMicroUsd: CLOUD_STARTER_DAILY_CAP_MICRO_USD,
    defaultModel: CLOUD_STARTER_DEFAULT_MODEL,
    homeRelay: true,
    communityFleets: true,
    agentPacks: true,
  },
} as const;

export type CloudHolderTierKey = keyof typeof CLOUD_HOLDER_TIER_TERMS;

export type CloudHolderThresholdCode = "STARTER_STANDARD" | "BUILDER_STANDARD";

export const CLOUD_HOLDER_TIER_ORDER: readonly CloudHolderTierKey[] = ["starter", "builder"];

/**
 * Predictable holder VM seat releases per fresh 128 GB SYS/Kimsufi box.
 * Starter and Builder are Cloudflare/relay tiers and have unlimited seats.
 */
export const PER_BOX_HOLDER_SEAT_RELEASES_128GB = {
  pro: 5,
  power: 5,
  command: 2,
} as const;

export const COMMAND_YEARLY_TOKEN_USD = 749 as const;
export const COMMAND_INITIAL_HOLDER_SEATS = 6 as const;

export function cloudHolderThresholdCode(tier: CloudHolderTierKey): CloudHolderThresholdCode {
  return tier === "builder" ? "BUILDER_STANDARD" : "STARTER_STANDARD";
}

export function cloudHolderUsdCents(tier: CloudHolderTierKey): number {
  return CLOUD_HOLDER_TIER_TERMS[tier].usdCents;
}

export interface CloudHolderResolvedThreshold {
  tier: CloudHolderTierKey;
  code: CloudHolderThresholdCode;
  amount: bigint;
}

export interface CloudHolderThresholds {
  starter: CloudHolderResolvedThreshold;
  builder: CloudHolderResolvedThreshold;
}

/** Highest cloud-holder tier the raw token balance qualifies for, or null. */
export function bestQualifyingCloudHolderTier(
  balanceRaw: bigint,
  thresholds: CloudHolderThresholds
): CloudHolderTierKey | null {
  if (balanceRaw >= thresholds.builder.amount) return "builder";
  if (balanceRaw >= thresholds.starter.amount) return "starter";
  return null;
}
