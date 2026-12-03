import "server-only";

import {
  hasTokenTierInGrace,
  resolveEffectiveSubscription,
  resolveWorkspaceCloudEntitlement,
} from "@/lib/billing/instance-entitlement";

/**
 * Fail-closed 5-lane payer guard (Stripe, Apple IAP, Yearly Token, Token Tier +
 * requalification grace, and Workspace Cloud). Returns true if the user holds any
 * active paid entitlement or if any lookup fails so destructive sweeps never touch
 * a paying account during a transient DB outage.
 */
export async function hasAnyPaidEntitlement(userId: string | null | undefined): Promise<boolean> {
  if (!userId || !userId.trim()) return false;
  try {
    const sub = await resolveEffectiveSubscription(userId, { strict: true });
    if (sub && sub.source !== "free" && sub.plan !== "free" && sub.instance_limit > 0) {
      return true;
    }
    if (await hasTokenTierInGrace(userId)) {
      return true;
    }
    const wsSub = await resolveWorkspaceCloudEntitlement(userId, { strict: true });
    return Boolean(wsSub && wsSub.instance_limit > 0);
  } catch {
    return true;
  }
}
