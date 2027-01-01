import "server-only";

import {
  hasTokenTierInGrace,
  resolveEffectiveSubscription,
  resolveWorkspaceCloudEntitlement,
} from "@/lib/billing/instance-entitlement";

/**
 * Fail-closed 5-lane payer guard (Stripe, Apple IAP, Yearly Token, Token Tier +
 * requalification grace, and Workspace Cloud). By default returns true if the user
 * holds any active paid entitlement OR if any lookup fails so destructive sweeps
 * never touch a paying account during a transient DB outage. Callers that need to
 * distinguish a lookup outage from a confirmed paid user (to avoid mutating rows
 * on transient errors) may pass `{ throwOnError: true }`.
 */
export async function hasAnyPaidEntitlement(
  userId: string | null | undefined,
  options?: { throwOnError?: boolean },
): Promise<boolean> {
  const normalizedUserId = userId?.trim();
  if (!normalizedUserId) return false;
  try {
    const sub = await resolveEffectiveSubscription(normalizedUserId, { strict: true });
    if (sub && sub.source !== "free" && sub.plan !== "free" && sub.instance_limit > 0) {
      return true;
    }
    if (await hasTokenTierInGrace(normalizedUserId)) {
      return true;
    }
    const wsSub = await resolveWorkspaceCloudEntitlement(normalizedUserId, { strict: true });
    return Boolean(wsSub && wsSub.instance_limit > 0);
  } catch (err) {
    if (options?.throwOnError) {
      throw err;
    }
    return true;
  }
}
