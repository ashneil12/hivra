import type Stripe from "stripe";

export type LocalSubscriptionStatus = "active" | "past_due" | "pending" | "inactive";

export function mapStripeSubscriptionStatus(
  status: Stripe.Subscription["status"]
): LocalSubscriptionStatus {
  if (status === "active" || status === "trialing") return "active";
  if (status === "past_due") return "past_due";
  if (status === "incomplete") return "pending";
  return "inactive";
}

export function isNonActiveSubscriptionTransition(
  status: Stripe.Subscription["status"]
): boolean {
  return status === "past_due" || status === "canceled" || status === "unpaid";
}

export type StaleActiveSnapshotDecision =
  | {
      action: "refund_canceled_duplicate";
      logMessage: string;
      logContext: {
        failureType: "subscription_canceled_duplicate_redelivery";
        subscriptionId: string;
        userId: string;
        liveStatus: "canceled" | "incomplete_expired";
      };
    }
  | {
      action: "skip_stale_non_active";
      logMessage: string;
      logContext: {
        failureType: "subscription_stale_active_snapshot_skipped";
        subscriptionId: string;
        userId: string;
        liveStatus: "past_due" | "unpaid" | "incomplete" | "paused";
      };
    }
  | { action: "proceed" };

/**
 * Classifies Stripe's live subscription status when an incoming "active"
 * subscription snapshot is no longer present in Stripe's live active list.
 *
 * - `canceled` / `incomplete_expired`: redelivery of a duplicate that was
 *   already canceled — re-issue idempotent refund and skip active upsert.
 * - `past_due` / `unpaid` / `incomplete` / `paused`: stale "active" snapshot
 *   from before payment failed or subscription paused — skip active upsert.
 * - `active` / `trialing` / `null` (transient retrieve failure): proceed.
 */
export function evaluateStaleActiveSnapshotStatus(params: {
  liveStatus: Stripe.Subscription["status"] | null;
  subscriptionId: string;
  userId: string;
}): StaleActiveSnapshotDecision {
  const { liveStatus, subscriptionId, userId } = params;
  if (liveStatus === "canceled" || liveStatus === "incomplete_expired") {
    return {
      action: "refund_canceled_duplicate",
      logMessage:
        "incoming subscription is a canceled duplicate (redelivery); ensuring refund + skipping active upsert",
      logContext: {
        failureType: "subscription_canceled_duplicate_redelivery",
        subscriptionId,
        userId,
        liveStatus,
      },
    };
  }
  if (
    liveStatus === "past_due" ||
    liveStatus === "unpaid" ||
    liveStatus === "incomplete" ||
    liveStatus === "paused"
  ) {
    return {
      action: "skip_stale_non_active",
      logMessage:
        "incoming active subscription snapshot is no longer active in Stripe; skipping stale active upsert",
      logContext: {
        failureType: "subscription_stale_active_snapshot_skipped",
        subscriptionId,
        userId,
        liveStatus,
      },
    };
  }
  return { action: "proceed" };
}

export function isSupersededNonActiveSubscriptionEvent(params: {
  nextStatus: LocalSubscriptionStatus;
  priorStatus: string | null | undefined;
  boundSubscriptionId: string | null;
  incomingSubscriptionId: string;
}): boolean {
  const { nextStatus, priorStatus, boundSubscriptionId, incomingSubscriptionId } = params;
  return (
    nextStatus !== "active" &&
    priorStatus === "active" &&
    Boolean(boundSubscriptionId) &&
    boundSubscriptionId !== incomingSubscriptionId
  );
}

export type InvoicePaidLiveStatusDecision =
  | {
      action: "error_canceled";
      logMessage: string;
      errorMessage: string;
      logContext: {
        failureType: "invoice_paid_after_cancellation";
        subscriptionId: string;
        userId: string;
        invoiceId: string | undefined;
      };
    }
  | {
      action: "skip_not_active";
      logMessage: string;
      logContext: {
        failureType: "invoice_paid_subscription_not_active";
        subscriptionId: string;
        subscriptionStatus: Stripe.Subscription["status"] | null;
        userId: string;
        invoiceId: string | undefined;
      };
    }
  | {
      action: "proceed";
      shouldResumeCompute: boolean;
    };

/**
 * Guards `invoice.paid` against live Stripe subscription status:
 * - `canceled` / `incomplete_expired`: surface for manual reconciliation.
 * - Any status other than `active` / `trialing`: skip activation, grace clear,
 *   and compute resume so an older open invoice cannot resurrect an unpaid row.
 * - `active` / `trialing`: allow activation, restricting compute restore/resume
 *   strictly to `status === "active"` (never on a `$0` trialing invoice).
 */
export function evaluateInvoicePaidLiveStatus(params: {
  status: Stripe.Subscription["status"] | null | undefined;
  subscriptionId: string;
  userId: string;
  invoiceId: string | undefined;
}): InvoicePaidLiveStatusDecision {
  const { status, subscriptionId, userId, invoiceId } = params;
  if (status === "canceled" || status === "incomplete_expired") {
    return {
      action: "error_canceled",
      logMessage:
        "invoice.paid for a canceled subscription — manual reconciliation required",
      errorMessage: "invoice paid after subscription cancellation",
      logContext: {
        failureType: "invoice_paid_after_cancellation",
        subscriptionId,
        userId,
        invoiceId,
      },
    };
  }
  if (status !== "active" && status !== "trialing") {
    return {
      action: "skip_not_active",
      logMessage:
        "invoice.paid for a subscription whose live Stripe status is not active — skipping activation",
      logContext: {
        failureType: "invoice_paid_subscription_not_active",
        subscriptionId,
        subscriptionStatus: status ?? null,
        userId,
        invoiceId,
      },
    };
  }
  return {
    action: "proceed",
    shouldResumeCompute: status === "active",
  };
}

export type PaymentFailedLiveStatusDecision =
  | { action: "route_deleted" }
  | {
      action: "skip_already_active";
      logMessage: string;
      logContext: {
        failureType: "invoice_payment_failed_subscription_already_active";
        subscriptionId: string;
        subscriptionStatus: "active" | "trialing";
        userId: string;
        invoiceId: string | undefined;
      };
    }
  | { action: "mark_past_due" };

/**
 * Guards `invoice.payment_failed` against live Stripe subscription status:
 * - `canceled` / `incomplete_expired`: route through canonical cancellation.
 * - `active` / `trialing`: ignore delayed/out-of-order failure (or declined
 *   mid-cycle `error_if_incomplete` proration invoice on a healthy subscription).
 * - Otherwise: mark bound subscription row `past_due` with anchored grace.
 */
export function evaluatePaymentFailedLiveStatus(params: {
  status: Stripe.Subscription["status"] | null | undefined;
  subscriptionId: string;
  userId: string;
  invoiceId: string | undefined;
}): PaymentFailedLiveStatusDecision {
  const { status, subscriptionId, userId, invoiceId } = params;
  if (status === "canceled" || status === "incomplete_expired") {
    return { action: "route_deleted" };
  }
  if (status === "active" || status === "trialing") {
    return {
      action: "skip_already_active",
      logMessage:
        "invoice.payment_failed for a subscription that is already active in Stripe — skipping past_due write",
      logContext: {
        failureType: "invoice_payment_failed_subscription_already_active",
        subscriptionId,
        subscriptionStatus: status,
        userId,
        invoiceId,
      },
    };
  }
  return { action: "mark_past_due" };
}
