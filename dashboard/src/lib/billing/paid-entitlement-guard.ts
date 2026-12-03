import "server-only";

import {
  resolveEffectiveSubscription,
  resolveWorkspaceCloudEntitlement,
} from "@/lib/billing/instance-entitlement";

/**
 * Fail-closed 5-lane payer guard (Stripe, Apple IAP, Yearly Token, Token Tier, Workspace Cloud).
 * Returns true if the user currently holds ANY active paid entitlement OR if
 * the lookup fails (fail closed so destructive crons never touch a paying user
 * during a transient DB outage).
 */
export async function hasAnyPaidEntitlement(userId: string | null | undefined): Promise<boolean> {
  if (!userId || !userId.trim()) return false;
  try {
    const sub = await resolveEffectiveSubscription(userId, { strict: true });
    if (sub && sub.source !== "free" && sub.plan !== "free" && sub.instance_limit > 0) {
      return true;
    }
    const wsSub = await resolveWorkspaceCloudEntitlement(userId, { strict: true });
    return Boolean(wsSub && wsSub.instance_limit > 0);
  } catch {
    return true;
  }
}
