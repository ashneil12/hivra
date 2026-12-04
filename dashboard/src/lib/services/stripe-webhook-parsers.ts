import type Stripe from "stripe";

export function getInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const parentSub = invoice.parent?.subscription_details?.subscription;
  if (typeof parentSub === "string") return parentSub;
  if (parentSub && typeof parentSub === "object" && "id" in parentSub) {
    return parentSub.id;
  }
  const legacy = (invoice as unknown as { subscription?: unknown }).subscription;
  if (typeof legacy === "string") return legacy;
  if (legacy && typeof legacy === "object" && "id" in legacy) {
    return (legacy as { id: string }).id;
  }
  return null;
}

export function getSubscriptionPeriod(subscription: Stripe.Subscription) {
  const firstItem = subscription.items?.data?.[0];
  const periodStart =
    firstItem?.current_period_start ??
    (subscription as unknown as { current_period_start?: number })
      .current_period_start ??
    subscription.start_date;
  const periodEnd =
    firstItem?.current_period_end ??
    (subscription as unknown as { current_period_end?: number })
      .current_period_end;

  return { periodStart, periodEnd };
}

export function getCheckoutPaymentIntentId(session: Stripe.Checkout.Session): string | null {
  const paymentIntent = session.payment_intent;
  if (typeof paymentIntent === "string") return paymentIntent;
  if (paymentIntent && typeof paymentIntent === "object" && "id" in paymentIntent) {
    return paymentIntent.id;
  }
  return null;
}
