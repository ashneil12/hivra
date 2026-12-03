/**
 * Effective subscription resolver — single source of truth for "is this
 * user entitled to provision an agent, and what compute pool do they
 * get?"
 *
 * Three entitlement sources are considered equivalent at the access layer:
 *
 *   1. Subscription table entitlement — `hermes_subscriptions` row with
 *      status 'active', 'past_due', or 'trialing'. Paid rows are Stripe
 *      subscriptions; the Free row is created directly with
 *      plan='free' and the same resource-budget fields.
 *
 *   2. Yearly $HermesOS subscription — `yearly_token_subscriptions` row
 *      with status 'active' or 'grace'. User paid one year up front
 *      with $HermesOS; the row's `expires_at` is paid_at + 365d.
 *      Treated like a Stripe sub for entitlement purposes.
 *
 *   3. Token-tier qualification — `token_tier_qualifications` row with
 *      currently_eligible = true. Pro-tier eligibility maps to the
 *      `operator` plan's compute limits, Power-tier maps to `fleet`.
 *
 *   4. Apple IAP subscription — `apple_iap_subscriptions` row in an
 *      access-granting status (active/trialing/grace_period). The iOS
 *      lane's parallel money path; written only by the Apple webhook,
 *      reconciler and mobile attach endpoint.
 *
 * Precedence: paid Stripe → apple_iap → yearly_token → holding → Free Stripe row.
 * The Free row is a fallback, not a winner — sign-up auto-creates an
 * active 'free' row, so treating Free as a "real" Stripe sub would
 * block the token-tier path for every wallet-only user. A paid plan
 * always wins; if there is no paid plan, token entitlements get a
 * chance before the Free defaults apply.
 *
 * Grace period note: the eligibility evaluator in token-tier-eligibility
 * sets `currently_eligible = false` at the breach (balance below the
 * qualifying quantity) and stamps `last_breach_at`; the tier is suspended
 * REQUALIFICATION_GRACE_HOURS (24) later. This resolver checks the strict
 * boolean, so a tier inside its grace does not resolve here. The lapse check
 * adds the grace back with hasTokenTierInGrace, because the breach email
 * promises the tier for the whole grace.
 */

import { supabaseAdmin } from "@/lib/supabase";
import { holdsPaidPlan, isLiveStripeSubscriptionId } from "@/lib/billing/subscription-status";
import { PLANS } from "@/lib/subscription/plans";
import { APPLE_ACCESS_STATUSES } from "@/lib/billing/apple-products";
import {
  YEARLY_LIVE_STATUSES,
  pickEntitledYearlySubscription,
  yearlyTierPlanKey,
  type YearlyEntitlementRow,
} from "@/lib/billing/yearly-entitlement";
import { REQUALIFICATION_GRACE_HOURS } from "@/lib/billing/tier-thresholds";
import { log } from "@/lib/logger";

export interface EffectiveSubscription {
  plan: string;
  status: "active" | "past_due" | "trialing";
  instance_limit: number;
  total_cpu_budget: number;
  total_ram_budget: number;
  source:
    | "stripe"
    | "free"
    | "token_holding"
    | "token_yearly"
    | "workspace_cloud"
    | "apple_iap";
  /** Token tier when source === 'token_holding' or 'token_yearly'. */
  tokenTier?: "pro" | "power";
  /**
   * Stripe-only: when the current billing cycle ends (ISO 8601). Surfaced
   * here so callers like /api/billing/usage can render "Renews on …"
   * without a second round-trip to hermes_subscriptions. Always null for
   * token-holding rows — eligibility runs while the threshold is held.
   */
  currentPeriodEnd?: string | null;
  /**
   * True only when the current plan is backed by a live Stripe subscription
   * that can be upgraded through Stripe's prorated subscription update API.
   * Manual/token/free entitlements must use secure checkout instead.
   */
  canChangePlanInPlace: boolean;
}

interface SubscriptionRow {
  plan: string;
  status: string;
  instance_limit: number;
  total_cpu_budget: number;
  total_ram_budget: number;
  current_period_end: string | null;
  stripe_subscription_id: string | null;
  grace_period_ends_at: string | null;
}

interface QualificationRow {
  tier: "pro" | "power";
  currently_eligible: boolean;
}

// Includes 'trialing' to preserve the abuse-gate bypass behavior the
// previous isPaidSubscriber() helper had — trialing subs are billed
// (Stripe holds a payment method) and that's a strong-enough signal to
// skip risk scoring. Provisioning callers that want to additionally
// reject trialing (instance-service does, since trialing budgets are
// often $0) check `sub.status` themselves.
const STRIPE_ACCESS_STATUSES = new Set(["active", "past_due", "trialing"]);

export interface ResolveEffectiveSubscriptionOptions {
  /**
   * Leave the `hermes_subscriptions` row out entirely (paid Stripe and the
   * Free fallback) and report only the other lanes: Apple IAP, yearly
   * $HermesOS, token holdings. The Stripe lapse handlers use this to ask
   * "does the user still pay through another lane?" while their own Stripe
   * row can still read active or past_due.
   */
  excludeStripe?: boolean;
  /**
   * Throw when a read fails instead of treating it as "no row". By default a
   * failed read looks like a missing plan, which is right for showing a page
   * but wrong for stopping a computer: fail-closed callers pass true so a
   * database error can never make a paying owner look unpaid.
   */
  throwOnQueryError?: boolean;
  /** Alias for throwOnQueryError used by fail-closed entitlement guards. */
  strict?: boolean;
}

function failOnQueryError(
  options: ResolveEffectiveSubscriptionOptions,
  table: string,
  error: { message?: string } | null | undefined
): void {
  if ((options.throwOnQueryError || options.strict) && error) {
    throw new Error(`${table} could not be read: ${error.message ?? "unknown error"}`);
  }
}

/**
 * Returns the effective subscription for the user, or null if neither
 * a paid Stripe sub nor a token-holding qualification entitles them.
 *
 * Reads `hermes_subscriptions` first; falls back to
 * `token_tier_qualifications` only when the Stripe path doesn't yield
 * an active row.
 */
export async function resolveEffectiveSubscription(
  userId: string,
  options: ResolveEffectiveSubscriptionOptions = {}
): Promise<EffectiveSubscription | null> {
  if (!supabaseAdmin) {
    if (options.strict || options.throwOnQueryError) {
      throw new Error("Supabase admin client unavailable");
    }
    return null;
  }

  const { data: subRow, error: subError } = options.excludeStripe
    ? { data: null, error: null }
    : await supabaseAdmin
        .from("hermes_subscriptions")
        .select("plan, status, instance_limit, total_cpu_budget, total_ram_budget, current_period_end, stripe_subscription_id, grace_period_ends_at")
        .eq("user_id", userId)
        .maybeSingle<SubscriptionRow>();
  failOnQueryError(options, "hermes_subscriptions", subError);

  // Dunning cutoff: a `past_due` Stripe sub only grants access WHILE it is
  // still inside its grace window. Once `grace_period_ends_at` has elapsed, the
  // failed-payment sub stops entitling the user — otherwise access rode the
  // full ~2-week Stripe retry window for free (a user could let the card fail,
  // keep Pro the whole time, then resubscribe). Policy: 48h keep-alive, then
  // lapse until payment recovers (`handleInvoicePaid` clears the anchor and
  // flips back to active).
  //
  // FAIL-OPEN on a null anchor: we only cut off when there is an EXPLICIT,
  // elapsed grace timestamp. A `past_due` row that somehow lacks the anchor
  // keeps access — erring toward never locking out a paying customer over a
  // missing stamp. `handlePaymentFailed` (invoice.payment_failed) stamps the
  // anchor from the first decline, and Stripe fires that event alongside the
  // past_due transition, so a real failed-payment row always carries one; the
  // fail-open only covers the rare/brief window where a subscription.updated →
  // past_due arrives before any payment_failed.
  const graceExpired =
    !!subRow &&
    subRow.status === "past_due" &&
    typeof subRow.grace_period_ends_at === "string" &&
    Date.parse(subRow.grace_period_ends_at) <= Date.now();

  const hasStripeAccess =
    !!subRow && STRIPE_ACCESS_STATUSES.has(subRow.status) && !graceExpired;

  // A paid Stripe sub is authoritative *only while it still grants seats*.
  // The auto-created 'free' row is NOT a winner — it's a placeholder so the
  // UI has something to render pre-purchase, and treating it as a winner
  // would block every wallet-only user from their token-tier entitlement.
  //
  // The `instance_limit > 0` guard closes a silent-lockout bug: when a paid
  // sub degrades (payment failed → past_due, or a dropped
  // `customer.subscription.deleted` webhook left the row stuck at past_due),
  // dunning zeroes `instance_limit` but leaves `status` in the access set and
  // `plan` non-free. Without this guard the zeroed row short-circuits here and
  // returns `instance_limit: 0`, masking a perfectly valid token-tier or
  // yearly entitlement underneath and surfacing as
  // "Your <Plan> plan allows 0 agents". Falling through lets the token/yearly
  // path win when it should. A healthy paid sub (limit > 0) still wins outright.
  if (hasStripeAccess && subRow.plan !== "free" && subRow.instance_limit > 0) {
    return {
      plan: subRow.plan,
      status: subRow.status as "active" | "past_due" | "trialing",
      instance_limit: subRow.instance_limit,
      total_cpu_budget: subRow.total_cpu_budget,
      total_ram_budget: subRow.total_ram_budget,
      source: "stripe",
      currentPeriodEnd: subRow.current_period_end ?? null,
      canChangePlanInPlace: isLiveStripeSubscriptionId(subRow.stripe_subscription_id),
    };
  }

  // Apple IAP (iOS App Store) subscription — second-priority source, ahead
  // of the token entitlements: it is real recurring money, like Stripe. The
  // lane keeps its own table (apple_iap_subscriptions, written only by the
  // Apple webhook/reconciler/attach paths) so the Stripe machinery never
  // touches it. Only access-granting statuses count here — 'active',
  // 'trialing', and 'grace_period' (Apple Billing Grace Period keeps access
  // while Apple retries the card). 'past_due' (billing retry with NO grace),
  // 'expired' and 'revoked' fall through to the token/free sources exactly
  // like a lapsed Stripe row does.
  const { data: appleRow, error: appleError } = await supabaseAdmin
    .from("apple_iap_subscriptions")
    .select("plan, status, current_period_end")
    .eq("user_id", userId)
    .in("status", APPLE_ACCESS_STATUSES as unknown as string[])
    .maybeSingle<{ plan: string; status: string; current_period_end: string | null }>();
  failOnQueryError(options, "apple_iap_subscriptions", appleError);

  if (appleRow && appleRow.plan in PLANS) {
    const applePlan = PLANS[appleRow.plan as keyof typeof PLANS];
    return {
      plan: appleRow.plan,
      // grace_period renders as past_due so existing status consumers show
      // their billing-warning treatment without learning a new status word.
      status:
        appleRow.status === "trialing"
          ? "trialing"
          : appleRow.status === "grace_period"
            ? "past_due"
            : "active",
      instance_limit: applePlan.maxAgents,
      total_cpu_budget: applePlan.totalCpu,
      total_ram_budget: applePlan.totalRam,
      source: "apple_iap",
      currentPeriodEnd: appleRow.current_period_end ?? null,
      // Plan changes happen in the App Store (upgrade/downgrade sheets), never
      // through Stripe's prorated update API.
      canChangePlanInPlace: false,
    };
  }

  // Yearly $HermesOS one-time-payment sub — next-priority source.
  // The row in `yearly_token_subscriptions` carries paid_at + expires_at
  // (paid_at + 365d), and status 'active' or 'grace' means the user
  // is currently entitled to the tier. A user can hold one live row per
  // tier, so the highest-ranked tier wins — never the newest payment: a Pro
  // renewal inserts a fresh row while a paid Power year is still running.
  // The ranking lives in lib/billing/yearly-entitlement, shared with the
  // refresh-token-tiers cron so the two can never disagree.
  const { data: yearlyRows, error: yearlyError } = await supabaseAdmin
    .from("yearly_token_subscriptions")
    .select("tier, status, expires_at, paid_at")
    .eq("user_id", userId)
    .in("status", [...YEARLY_LIVE_STATUSES]);
  failOnQueryError(options, "yearly_token_subscriptions", yearlyError);

  const yearly = pickEntitledYearlySubscription(
    Array.isArray(yearlyRows) ? (yearlyRows as YearlyEntitlementRow[]) : []
  );
  if (yearly) {
    const planKey = yearlyTierPlanKey(yearly.tier);
    const plan = PLANS[planKey];
    return {
      plan: planKey,
      status: "active",
      instance_limit: plan.maxAgents,
      total_cpu_budget: plan.totalCpu,
      total_ram_budget: plan.totalRam,
      source: "token_yearly",
      tokenTier: yearly.tier,
      // Surface the 365-day expiry so the dashboard can render
      // "Active until 1 May 2027" instead of "Renews on …".
      currentPeriodEnd: yearly.expires_at,
      canChangePlanInPlace: false,
    };
  }

  const { data: qualRows, error: qualError } = await supabaseAdmin
    .from("token_tier_qualifications")
    .select("tier, currently_eligible")
    .eq("user_id", userId)
    .eq("currently_eligible", true);
  failOnQueryError(options, "token_tier_qualifications", qualError);

  const quals = (qualRows as QualificationRow[] | null) ?? [];
  if (quals.length > 0) {
    // A qualification joins the holder queue; it does not itself grant hosted
    // compute. Only the durable admitted state entitles the user. Existing
    // qualified holders were admitted by the holder-admissions migration, so
    // grandfathering is part of the same authoritative state rather than a
    // client-visible special case.
    const { data: admission, error: admissionError } = await supabaseAdmin.rpc(
      "holder_admission_state",
      { p_user_id: userId }
    );
    failOnQueryError(options, "holder_admission_state", admissionError);
    const admitted = admission as { state?: unknown; tier?: unknown } | null;
    if (admitted?.state === "admitted" && (admitted.tier === "pro" || admitted.tier === "power")) {
      // The admission row is the authority: its tier is reconciled against
      // Pro/Power transitions and capacity in the database. A merely larger
      // current qualification must not outrun the reservation that was
      // actually admitted.
      const tier = admitted.tier === "power" && quals.some((q) => q.tier === "power") ? "power" : "pro";

      return tier === "power"
        ? {
            plan: "fleet",
            status: "active",
            instance_limit: PLANS.fleet.maxAgents,
            total_cpu_budget: PLANS.fleet.totalCpu,
            total_ram_budget: PLANS.fleet.totalRam,
            source: "token_holding",
            tokenTier: "power",
            canChangePlanInPlace: false,
          }
        : {
            plan: "operator",
            status: "active",
            instance_limit: PLANS.operator.maxAgents,
            total_cpu_budget: PLANS.operator.totalCpu,
            total_ram_budget: PLANS.operator.totalRam,
            source: "token_holding",
            tokenTier: "pro",
            canChangePlanInPlace: false,
          };
    }
  }

  // Free Stripe row is the FALLBACK. We get here when there is no paid
  // Stripe sub, no yearly token sub, and no eligible token-tier
  // qualification — but the user still signed up and has an active
  // 'free' row. Hand them the Free plan's budgets so the dashboard
  // renders correctly instead of "no subscription".
  if (hasStripeAccess && subRow.plan === "free") {
    return {
      plan: subRow.plan,
      status: subRow.status as "active" | "past_due" | "trialing",
      instance_limit: subRow.instance_limit,
      total_cpu_budget: subRow.total_cpu_budget,
      total_ram_budget: subRow.total_ram_budget,
      source: "free",
      currentPeriodEnd: subRow.current_period_end ?? null,
      canChangePlanInPlace: false,
    };
  }

  return null;
}

/**
 * True while a token tier is inside its grace: the balance fell below the
 * qualifying quantity less than REQUALIFICATION_GRACE_HOURS ago and the tier
 * has not been suspended. The evaluator sets currently_eligible = false at the
 * breach, so resolveEffectiveSubscription no longer counts such a row; the
 * lapse check uses this to keep the computer running until the grace ends,
 * as the breach email says. Same cut-off as the evaluator's suspend step
 * (now >= last_breach_at + grace). Throws when the row cannot be read, so the
 * caller can treat that as "don't know".
 */
export async function hasTokenTierInGrace(userId: string, now: Date = new Date()): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database not configured");
  const graceStart = new Date(now.getTime() - REQUALIFICATION_GRACE_HOURS * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabaseAdmin
    .from("token_tier_qualifications")
    .select("tier")
    .eq("user_id", userId)
    .is("last_suspend_at", null)
    .gt("last_breach_at", graceStart)
    .limit(1);
  if (error) throw new Error(`Token tier grace could not be read: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * A paid plan that holds an account but grants it nothing right now. Only
 * meaningful where resolveEffectiveSubscription found no plan at all.
 */
export interface PlanOnHold {
  key: string;
  name: string;
  status: "active" | "past_due" | "trialing";
  /**
   * payment_overdue: the row is past_due, so a payment didn't go through and
   * its grace is over (or dunning took its agent slots). no_slots: the row is
   * in good standing but grants no agents.
   */
  reason: "payment_overdue" | "no_slots";
  /** A live Stripe subscription bills it, so the billing portal can settle it. */
  billingPortal: boolean;
}

/**
 * The paid plan standing between an account without an effective plan and
 * the Free plan. resolveEffectiveSubscription returns null for a paid
 * Stripe row once its past_due grace is over or dunning zeroes its slots,
 * but /api/billing/subscribe still refuses Free over it (holdsPaidPlan), so
 * the account can neither use the plan nor turn Free on until it is settled
 * in Billing. Null when no such row exists, or when it can't be read.
 *
 * Call only after resolveEffectiveSubscription returned null: a row it
 * accepted is the account's plan, not one on hold.
 */
export async function readPlanOnHold(userId: string): Promise<PlanOnHold | null> {
  if (!supabaseAdmin) return null;
  try {
    const { data: row, error } = await supabaseAdmin
      .from("hermes_subscriptions")
      .select("plan, status, stripe_subscription_id")
      .eq("user_id", userId)
      .maybeSingle<{ plan: string | null; status: string | null; stripe_subscription_id: string | null }>();
    if (error) {
      log.warn("could not read the subscription row an account without a plan may be held by", {
        source: "billing.plan-on-hold",
        userId,
        failureType: "plan_on_hold_read_failed",
        errorCode: typeof error.code === "string" ? error.code : undefined,
      });
      return null;
    }
    if (!row || typeof row.plan !== "string" || !holdsPaidPlan(row)) return null;
    const known = Object.hasOwn(PLANS, row.plan) ? PLANS[row.plan as keyof typeof PLANS] : null;
    return {
      key: row.plan,
      name: known?.name ?? "Paid",
      status: row.status as PlanOnHold["status"],
      reason: row.status === "past_due" ? "payment_overdue" : "no_slots",
      billingPortal: isLiveStripeSubscriptionId(row.stripe_subscription_id),
    };
  } catch (error) {
    log.warn("could not read the subscription row an account without a plan may be held by", {
      source: "billing.plan-on-hold",
      userId,
      failureType: "plan_on_hold_read_threw",
    }, error);
    return null;
  }
}

interface WorkspaceCloudSubscriptionRow {
  plan: string;
  status: string;
  instance_limit: number;
  total_cpu_budget: number;
  total_ram_budget: number;
  current_period_end: string | null;
}

/**
 * Effective entitlement for the Hermes Workspace cloud lane.
 *
 * Fully separate from resolveEffectiveSubscription: reads only the lane's own
 * `workspace_cloud_subscriptions` table so the two products' billing never
 * cross-contaminates. Returns null when the user has no active lane
 * subscription (caller then blocks provisioning with a "subscribe" message).
 */
export async function resolveWorkspaceCloudEntitlement(
  userId: string,
  options: { strict?: boolean } = {}
): Promise<EffectiveSubscription | null> {
  if (!supabaseAdmin) {
    if (options.strict) {
      throw new Error("Supabase admin client unavailable");
    }
    return null;
  }

  const { data: row, error: wsError } = await supabaseAdmin
    .from("workspace_cloud_subscriptions")
    .select(
      "plan, status, instance_limit, total_cpu_budget, total_ram_budget, current_period_end"
    )
    .eq("user_id", userId)
    .maybeSingle<WorkspaceCloudSubscriptionRow>();
  if (options.strict && wsError) {
    throw new Error(wsError.message || "Failed to load workspace_cloud_subscriptions");
  }

  if (row && STRIPE_ACCESS_STATUSES.has(row.status)) {
    return {
      plan: row.plan,
      status: row.status as "active" | "past_due" | "trialing",
      instance_limit: row.instance_limit,
      total_cpu_budget: row.total_cpu_budget,
      total_ram_budget: row.total_ram_budget,
      source: "workspace_cloud",
      currentPeriodEnd: row.current_period_end ?? null,
      canChangePlanInPlace: false,
    };
  }

  return null;
}
