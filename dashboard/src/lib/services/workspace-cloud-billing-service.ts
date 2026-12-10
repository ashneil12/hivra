import type Stripe from "stripe";

import { supabaseAdmin } from "@/lib/supabase";
import { getStripe } from "@/lib/stripe";
import {
  WORKSPACE_CLOUD_PLANS,
  getWorkspaceCloudPlan,
  type WorkspaceCloudPlanKey,
} from "@/lib/subscription/plans";
import { log } from "@/lib/logger";
import { upsertPool } from "@/lib/pools/pool-service";

/**
 * Workspace Cloud lane billing — Stripe → workspace_cloud_subscriptions.
 *
 * The lane reuses the SINGLE shared Stripe webhook endpoint; events are routed
 * here by `metadata.surface === 'workspace_cloud'` (set on the checkout session
 * and propagated to the subscription), with the lane price IDs as a fallback
 * signal. This keeps the Hivra billing path (hermes_subscriptions) entirely
 * untouched while writing the lane's own table.
 */
export const WORKSPACE_CLOUD_SURFACE = "workspace_cloud";

const LOG_SOURCE = "workspace-cloud-billing";

function hasLaneSurface(metadata: Stripe.Metadata | null | undefined): boolean {
  return metadata?.surface === WORKSPACE_CLOUD_SURFACE;
}

/** Map every configured lane price ID → its lane plan key. */
function lanePriceIdToPlanKey(): Map<string, WorkspaceCloudPlanKey> {
  const map = new Map<string, WorkspaceCloudPlanKey>();
  for (const [key, plan] of Object.entries(WORKSPACE_CLOUD_PLANS)) {
    if (plan.stripePriceId) map.set(plan.stripePriceId, key as WorkspaceCloudPlanKey);
    if (plan.stripeYearlyPriceId) map.set(plan.stripeYearlyPriceId, key as WorkspaceCloudPlanKey);
  }
  return map;
}

export function isWorkspaceCloudCheckout(session: Stripe.Checkout.Session): boolean {
  return hasLaneSurface(session.metadata);
}

export function isWorkspaceCloudSubscription(subscription: Stripe.Subscription): boolean {
  // Lane membership is decided SOLELY by explicit `surface=workspace_cloud`
  // metadata (every lane checkout stamps it — see subscribe/route.ts). We must
  // NOT infer the lane from the price ID: by default the lane plans reuse the
  // SAME Stripe price IDs as regular Hivra (WORKSPACE_CLOUD_*_PRICE_ID falls
  // back to STRIPE_OPERATOR/FLEET_PRICE_ID), so a price match would wrongly
  // classify a regular Hivra Pro sub as a Workspace Cloud sub — granting
  // cloud Pro to someone who only ever bought regular Hermes.
  return hasLaneSurface(subscription.metadata);
}

function resolveLanePlanKey(subscription: Stripe.Subscription): WorkspaceCloudPlanKey {
  const priceId = subscription.items?.data?.[0]?.price?.id;
  const fromPrice = priceId ? lanePriceIdToPlanKey().get(priceId) : undefined;
  if (fromPrice) return fromPrice;
  const fromMeta = subscription.metadata?.plan;
  if (fromMeta && Object.hasOwn(WORKSPACE_CLOUD_PLANS, fromMeta)) {
    return fromMeta as WorkspaceCloudPlanKey;
  }
  return "ws_cloud_pro";
}

// workspace_cloud_subscriptions.status only allows these.
function mapStripeStatus(status: Stripe.Subscription.Status): string {
  switch (status) {
    case "active":
      return "active";
    case "past_due":
      return "past_due";
    case "trialing":
      return "trialing";
    default:
      // canceled, incomplete, incomplete_expired, unpaid, paused → treat as
      // not-entitled. The entitlement resolver only honors active/past_due/
      // trialing, so anything else effectively blocks provisioning.
      return "canceled";
  }
}

function customerId(subscription: Stripe.Subscription): string | null {
  return typeof subscription.customer === "string"
    ? subscription.customer
    : subscription.customer?.id ?? null;
}

function periodEndIso(subscription: Stripe.Subscription): string | null {
  const firstItem = subscription.items?.data?.[0];
  const end =
    firstItem?.current_period_end ??
    (subscription as unknown as { current_period_end?: number }).current_period_end;
  if (typeof end !== "number" || !Number.isFinite(end)) return null;
  const parsed = new Date(end * 1000);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

export async function handleWorkspaceCloudSubscriptionChange(
  subscription: Stripe.Subscription
): Promise<void> {
  if (!supabaseAdmin) return;
  const userId =
    subscription.metadata?.user_id || subscription.metadata?.clerk_user_id || null;
  if (!userId) {
    log.warn("workspace_cloud subscription change missing user_id metadata", {
      source: LOG_SOURCE,
      failureType: "workspace_cloud_subscription_missing_user",
      subscriptionId: subscription.id,
    });
    return;
  }

  const planKey = resolveLanePlanKey(subscription);
  const plan = getWorkspaceCloudPlan(planKey);
  const mappedStatus = mapStripeStatus(subscription.status);
  const nowIso = new Date().toISOString();

  const table = supabaseAdmin.from("workspace_cloud_subscriptions");
  if (typeof table.select === "function") {
    const { data: existingSub, error: existingErr } = await table
      .select("stripe_subscription_id, status")
      .eq("user_id", userId)
      .maybeSingle<{ stripe_subscription_id?: string | null; status?: string | null }>();
    if (existingErr) {
      throw new Error(existingErr.message || "failed to read workspace_cloud subscription");
    }
    if (
      existingSub?.stripe_subscription_id &&
      existingSub.stripe_subscription_id !== subscription.id &&
      mappedStatus === "canceled"
    ) {
      log.warn("ignoring superseded workspace_cloud canceled subscription event", {
        source: LOG_SOURCE,
        failureType: "workspace_cloud_subscription_outdated",
        subscriptionId: subscription.id,
        currentSubscriptionId: existingSub.stripe_subscription_id,
        userId,
      });
      return;
    }
  }

  const isCanceled = mappedStatus === "canceled";
  const instanceLimit = isCanceled ? 0 : plan.maxAgents;
  const totalCpu = isCanceled ? 0 : plan.totalCpu;
  const totalRam = isCanceled ? 0 : plan.totalRam;

  const { error } = await supabaseAdmin.from("workspace_cloud_subscriptions").upsert(
    {
      user_id: userId,
      plan: planKey,
      status: mappedStatus,
      instance_limit: instanceLimit,
      total_cpu_budget: totalCpu,
      total_ram_budget: totalRam,
      stripe_customer_id: customerId(subscription),
      stripe_subscription_id: subscription.id,
      current_period_end: periodEndIso(subscription),
      updated_at: nowIso,
    },
    { onConflict: "user_id" }
  );

  if (error) {
    log.error(
      "failed to upsert workspace_cloud subscription",
      new Error(error.message),
      {
        source: LOG_SOURCE,
        failureType: "workspace_cloud_subscription_upsert_failed",
        subscriptionId: subscription.id,
        userId,
      }
    );
    throw new Error(error.message);
  }

  await upsertPool({
    userId,
    productSurface: "workspace_cloud",
    cpuBudget: totalCpu,
    ramBudgetMb: totalRam,
    agentSlots: instanceLimit,
    status: mappedStatus,
  });

  if (isCanceled) {
    const instancesTable = supabaseAdmin.from("hermes_instances");
    if (typeof instancesTable?.update === "function") {
      const { error: suspendError } = await instancesTable
        .update({
          status: "stopped",
          lifecycle_state: "suspended",
          entitlement_state: "suspended",
          entitlement_reason: "subscription_canceled",
          entitlement_suspended_at: nowIso,
          last_lifecycle_transition_at: nowIso,
          updated_at: nowIso,
        })
        .eq("user_id", userId)
        .eq("product_surface", "workspace_cloud")
        .is("deleted_at", null)
        .not("status", "in", '("deleted","scheduled_for_deletion")')
        .not("lifecycle_state", "in", '("deleted","deleting","cold_archived","pending_deletion","archiving","restoring")');
      if (suspendError) {
        log.error("failed to suspend workspace_cloud instances on canceled status", new Error(suspendError.message), {
          source: LOG_SOURCE,
          failureType: "workspace_cloud_instance_suspend_failed",
          subscriptionId: subscription.id,
          userId,
        });
        throw new Error(suspendError.message);
      }
    }
  }
}

export async function handleWorkspaceCloudSubscriptionDeleted(
  subscription: Stripe.Subscription
): Promise<void> {
  if (!supabaseAdmin) return;
  const nowIso = new Date().toISOString();
  const { data: canceledRows, error } = await supabaseAdmin
    .from("workspace_cloud_subscriptions")
    .update({ status: "canceled", updated_at: nowIso })
    .eq("stripe_subscription_id", subscription.id)
    .select("user_id");
  if (error) {
    log.error(
      "failed to cancel workspace_cloud subscription",
      new Error(error.message),
      {
        source: LOG_SOURCE,
        failureType: "workspace_cloud_subscription_cancel_failed",
        subscriptionId: subscription.id,
      }
    );
    throw new Error(error.message);
  }
  // Only wipe the pool and suspend instances when this exact subscription still owns
  // the user's workspace_cloud_subscriptions row. If 0 rows matched, a newer subscription
  // already superseded it and falling back to metadata.user_id would nuke an active pool.
  const resolvedUserId =
    Array.isArray(canceledRows) && typeof (canceledRows[0] as { user_id?: unknown })?.user_id === "string"
      ? (canceledRows[0] as { user_id: string }).user_id
      : null;

  if (!resolvedUserId) {
    log.info("workspace_cloud subscription.deleted did not match active row — skipping pool wipe", {
      source: LOG_SOURCE,
      subscriptionId: subscription.id,
    });
    return;
  }

  await upsertPool({
    userId: resolvedUserId,
    productSurface: "workspace_cloud",
    cpuBudget: 0,
    ramBudgetMb: 0,
    agentSlots: 0,
    status: "canceled",
  });
  const { error: suspendError } = await supabaseAdmin
    .from("hermes_instances")
    .update({
      status: "stopped",
      lifecycle_state: "suspended",
      entitlement_state: "suspended",
      entitlement_reason: "subscription_canceled",
      entitlement_suspended_at: nowIso,
      last_lifecycle_transition_at: nowIso,
      updated_at: nowIso,
    })
    .eq("user_id", resolvedUserId)
    .eq("product_surface", "workspace_cloud")
    .is("deleted_at", null)
    .not("status", "in", '("deleted","scheduled_for_deletion")')
    .not("lifecycle_state", "in", '("deleted","deleting","cold_archived","pending_deletion","archiving","restoring")');
  if (suspendError) {
    log.error("failed to suspend workspace_cloud instances on cancellation", new Error(suspendError.message), {
      source: LOG_SOURCE,
      failureType: "workspace_cloud_instance_suspend_failed",
      subscriptionId: subscription.id,
      userId: resolvedUserId,
    });
    throw new Error(suspendError.message);
  }
}

/**
 * invoice.paid / invoice.payment_failed for a lane subscription. An invoice
 * carries no lane marker of its own, so StripeWebhookService retrieves the live
 * subscription, recognises the lane from its metadata and hands it here. The
 * lane row is re-synced from that live subscription (the same write
 * customer.subscription.updated makes); a terminal subscription cancels the lane
 * row by subscription id. Nothing here reads or writes Hivra's
 * hermes_subscriptions row or its instances.
 */
export async function handleWorkspaceCloudInvoiceEvent(
  subscription: Stripe.Subscription
): Promise<void> {
  if (subscription.status === "canceled" || subscription.status === "incomplete_expired") {
    await handleWorkspaceCloudSubscriptionDeleted(subscription);
    return;
  }
  await handleWorkspaceCloudSubscriptionChange(subscription);
}

/**
 * Checkout completed for a lane purchase. Stripe also fires
 * customer.subscription.created, but we resolve the subscription here too so
 * the entitlement row exists the moment the user returns from Checkout.
 */
export async function handleWorkspaceCloudCheckoutCompleted(
  session: Stripe.Checkout.Session
): Promise<void> {
  const subscriptionId =
    typeof session.subscription === "string"
      ? session.subscription
      : session.subscription?.id ?? null;
  if (!subscriptionId) return;
  const stripe = getStripe();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  // Carry the session's surface/user metadata onto the subscription object in
  // case subscription_data.metadata didn't propagate.
  subscription.metadata = { ...session.metadata, ...subscription.metadata };
  await handleWorkspaceCloudSubscriptionChange(subscription);
}
