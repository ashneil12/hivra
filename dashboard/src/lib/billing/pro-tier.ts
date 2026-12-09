import "server-only";

import { supabaseAdmin } from "@/lib/supabase";
import { deriveReservedCreditBalance, getCreditSummary } from "@/lib/billing/credits";
import {
  evaluateComputeEntitlement,
  normalizeEntitlementInstance,
} from "@/lib/billing/entitlements";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import type { TierKey } from "@/lib/services/tier-specs";

// Single source of truth for "is this user entitled to a Pro+ feature?".
//
// Pro+ = operator | fleet | command. Everything else (credit_base,
// undefined) returns false. Network/DB failures fail closed — better to deny
// access during a transient outage than leak a paid feature to a free user.
//
// Use at:
//   - Toggle PATCH endpoints (block enable for non-Pro+).
//   - Provisioning code (resolve before passing browserSidecarEnabled into
//     the compose builder; do not trust the persisted toggle alone).
//   - Reconcile/redeploy paths (re-check on every redeploy so a downgrade
//     drops the service block on next compose render).

const PRO_PLUS_TIERS = new Set<TierKey>(["operator", "fleet", "command"]);

export interface ProTierCheck {
  ok: boolean;
  tier: TierKey | null;
  reason?: string;
}

export async function isProTierUser(userId: string): Promise<ProTierCheck> {
  if (!supabaseAdmin) {
    return { ok: false, tier: null, reason: "no_db" };
  }
  try {
    const [
      { data: subscription, error: subscriptionError },
      { data: instances, error: instancesError },
      creditSummary,
      reservedCredits,
    ] = await Promise.all([
      supabaseAdmin
        .from("hermes_subscriptions")
        // grace_period_ends_at feeds the dunning cutoff in
        // evaluateComputeEntitlement — without it a grace-expired past_due
        // row keeps every Pro+ feature for Stripe's whole retry window.
        .select("plan, status, grace_period_ends_at")
        .eq("user_id", userId)
        .maybeSingle<{
          plan: string | null;
          status: string | null;
          grace_period_ends_at: string | null;
        }>(),
      supabaseAdmin
        .from("hermes_instances")
        .select("id, lifecycle_state, status, cpu_limit, ram_limit")
        .eq("user_id", userId)
        .not("status", "in", '("deleted")'),
      getCreditSummary(userId, null),
      deriveReservedCreditBalance(userId),
    ]);
    // A failed read is an outage, not a downgrade: throw so the catch below
    // reports lookup_failed instead of "no_entitlement".
    if (subscriptionError) {
      throw new Error(`subscription read failed: ${subscriptionError.message ?? "unknown error"}`);
    }
    if (instancesError) {
      throw new Error(`instances read failed: ${instancesError.message ?? "unknown error"}`);
    }

    const decision = evaluateComputeEntitlement({
      userId,
      subscription: subscription
        ? {
            plan: subscription.plan ?? "",
            status: subscription.status ?? "",
            grace_period_ends_at: subscription.grace_period_ends_at ?? null,
          }
        : null,
      creditBalanceCredits: creditSummary.balance,
      reservedCredits,
      activeInstances: (instances ?? []).map(normalizeEntitlementInstance),
    });

    const tier = (decision.allowedTier as TierKey | null) ?? null;
    if (tier && PRO_PLUS_TIERS.has(tier)) {
      return { ok: true, tier };
    }
    // Check non-Stripe paid lanes (Apple IAP, Yearly Token, Token Holdings) before denying Pro+.
    try {
      const altSub = await resolveEffectiveSubscription(userId, { strict: true, excludeStripe: true });
      const altPlan = (altSub?.plan ?? "") as TierKey;
      if (altSub && PRO_PLUS_TIERS.has(altPlan)) {
        return { ok: true, tier: altPlan };
      }
    } catch {
      // Fail closed to the primary Stripe/credit decision on non-Stripe lookup failure.
    }
    if (!tier) {
      return { ok: false, tier: null, reason: "no_entitlement" };
    }
    return { ok: false, tier, reason: "tier_below_pro" };
  } catch (err) {
    return {
      ok: false,
      tier: null,
      reason: `lookup_failed:${(err as Error).message}`,
    };
  }
}
