import "server-only";
import { chunk } from "@/lib/array-utils";
import { mapWithConcurrencyLimit } from "@/lib/concurrency";

import { supabaseAdmin } from "@/lib/supabase";
import { log } from "@/lib/logger";

/**
 * Conversion-funnel analytics for the admin insights page.
 *
 * Funnel definition (from the prod-data audit over hermes_subscriptions —
 * one row per user, created_at = signup — joined to hermes_instances):
 * - signup          = subscription row created in the window
 * - deployed        = user has at least one instance row (any status)
 * - went active     = an instance reached first_active_at
 * - used past day 1 = an instance has activity > 24h after first_active_at
 * - paid now        = current plan is one of the paid plans OR the user has
 *                     completed a PAYG sandbox-credit top-up
 *
 * "Instance" covers both lanes: hermes_instances and hivra_agents (Claude Code,
 * Codex, Agent Zero, computers, sandboxes…). A Hivra agent counts as active at
 * its provisioned_at boot stamp and reports Day-1+ retention from its
 * monotonic, real-activity last_activity_at column (falling back gracefully
 * when an older schema lacks last_activity_at).
 *
 * Day-0 vs later upgrades prefer the upgraded_at column when it exists (it
 * ships in a separate instrumentation PR); until then the best available
 * inference is current_period_start - created_at, so the queries probe for
 * the column and fall back gracefully. Note the fallback conflates monthly
 * renewals with conversions (current_period_start moves on renewal).
 */

export const FUNNEL_PAID_PLANS = ["operator", "fleet", "command"] as const;

const WEEKLY_COHORT_WEEKS = 8;
const DAILY_TREND_DAYS = 14;
/** How recent activity must be for a user to count as engaged. */
export const ENGAGED_POOL_ACTIVITY_DAYS = 7;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// PostgREST silently caps un-ranged selects at 1000 rows, so every row
// fetch pages explicitly with a deterministic order.
const PAGE_SIZE = 1000;
const IN_CHUNK_SIZE = 200;
/** Parallel PostgREST chains for the per-200-user fan-outs; bounded so a large signup window cannot flood the API. */
const IN_CHUNK_CONCURRENCY = 4;

export interface FunnelSubscriptionRow {
  user_id: string;
  plan: string | null;
  created_at: string;
  current_period_start: string | null;
  upgraded_at?: string | null;
}

export interface FunnelInstanceRow {
  user_id: string | null;
  created_at: string;
  first_active_at: string | null;
  last_activity_at: string | null;
}

export interface FunnelWeeklyCohort {
  /** YYYY-MM-DD of the cohort's UTC Monday. */
  weekStart: string;
  signups: number;
  deployed: number;
  wentActive: number;
  usedPastDay1: number;
  paidNow: number;
}

export interface FunnelDailyPoint {
  /** YYYY-MM-DD (UTC). */
  date: string;
  signups: number;
  deploys: number;
  activations: number;
  payments: number;
}

export interface FunnelUpgradeSplit {
  /** Paid < 1h after signup. */
  day0: number;
  /** Paid > 24h after signup. */
  later: number;
  /** 1h–24h, or no usable upgrade timestamp. */
  unclear: number;
}

export interface ConversionFunnelStats {
  generatedAt: string;
  /** Oldest → newest, always WEEKLY_COHORT_WEEKS buckets. */
  weeklyCohorts: FunnelWeeklyCohort[];
  /** Oldest → newest, always DAILY_TREND_DAYS points. */
  daily: FunnelDailyPoint[];
  /** Free plan + live instance + activity within 7 days. */
  engagedFreePool: number;
  currentTotals: { free: number; paidByPlan: Record<string, number> };
  /** Paid users among the weekly-cohort window's signups. */
  upgradeSplit: FunnelUpgradeSplit;
  upgradeTimestampSource: "upgraded_at" | "period_start_inference";
}

// ---------- pure helpers (unit-tested) ----------

export function isPaidPlan(plan: string | null | undefined): boolean {
  return !!plan && (FUNNEL_PAID_PLANS as readonly string[]).includes(plan);
}

/** YYYY-MM-DD in UTC for a timestamp. */
import { utcDayKey, lastNDayKeys } from "@/lib/date-keys";
export { utcDayKey, lastNDayKeys };

/** YYYY-MM-DD of the UTC Monday of the timestamp's week. */
export function utcWeekStartKey(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  const daysSinceMonday = (d.getUTCDay() + 6) % 7;
  return utcDayKey(new Date(d.getTime() - daysSinceMonday * DAY_MS));
}

/** The last n UTC week-start keys (oldest → newest), ending in the current week. */
export function lastNWeekStarts(n: number, now: Date): string[] {
  const currentStart = new Date(`${utcWeekStartKey(now)}T00:00:00.000Z`).getTime();
  const out: string[] = [];
  for (let k = n - 1; k >= 0; k--) {
    out.push(utcDayKey(new Date(currentStart - k * 7 * DAY_MS)));
  }
  return out;
}

/**
 * Classify when a paid user upgraded relative to signup. < 1h = bought on
 * day 0; > 24h = upgraded later; in between (or no timestamp) is unclear —
 * deliberate, because under the current_period_start inference a renewal
 * can land anywhere.
 */
export function classifyUpgrade(
  signupAt: string,
  upgradeAt: string | null | undefined
): "day0" | "later" | "unclear" {
  if (!upgradeAt) return "unclear";
  const delta = Date.parse(upgradeAt) - Date.parse(signupAt);
  if (!Number.isFinite(delta)) return "unclear";
  if (delta < HOUR_MS) return "day0";
  if (delta > DAY_MS) return "later";
  return "unclear";
}

/** The hivra_agents columns the funnel reads. */
export interface FunnelHivraAgentRow {
  user_id: string | null;
  created_at: string;
  provisioned_at: string | null;
  last_activity_at?: string | null;
}

/**
 * Map a Hivra-lane agent onto the funnel's instance shape. provisioned_at is the
 * Hivra lane's boot stamp, the counterpart of hermes_instances.first_active_at,
 * and last_activity_at tracks real owner/agent activity for Day-1+ retention.
 */
export function hivraAgentToFunnelInstance(row: FunnelHivraAgentRow): FunnelInstanceRow {
  return {
    user_id: row.user_id,
    created_at: row.created_at,
    first_active_at: row.provisioned_at,
    last_activity_at: row.last_activity_at ?? null,
  };
}

export function instanceUsedPastDay1(instance: FunnelInstanceRow): boolean {
  if (!instance.first_active_at || !instance.last_activity_at) return false;
  return (
    Date.parse(instance.last_activity_at) > Date.parse(instance.first_active_at) + DAY_MS
  );
}

export function groupInstancesByUser(
  instances: FunnelInstanceRow[]
): Map<string, FunnelInstanceRow[]> {
  const byUser = new Map<string, FunnelInstanceRow[]>();
  for (const inst of instances) {
    if (!inst.user_id) continue;
    const list = byUser.get(inst.user_id);
    if (list) list.push(inst);
    else byUser.set(inst.user_id, [inst]);
  }
  return byUser;
}

export function buildWeeklyCohorts(
  subs: FunnelSubscriptionRow[],
  instancesByUser: Map<string, FunnelInstanceRow[]>,
  weekStarts: string[],
  paygBuyerIds?: ReadonlySet<string>
): FunnelWeeklyCohort[] {
  const byWeek = new Map<string, FunnelWeeklyCohort>(
    weekStarts.map((weekStart) => [
      weekStart,
      { weekStart, signups: 0, deployed: 0, wentActive: 0, usedPastDay1: 0, paidNow: 0 },
    ])
  );
  for (const sub of subs) {
    const cohort = byWeek.get(utcWeekStartKey(sub.created_at));
    if (!cohort) continue;
    cohort.signups += 1;
    const instances = instancesByUser.get(sub.user_id) ?? [];
    if (instances.length > 0) cohort.deployed += 1;
    if (instances.some((i) => i.first_active_at)) cohort.wentActive += 1;
    if (instances.some(instanceUsedPastDay1)) cohort.usedPastDay1 += 1;
    if (isPaidPlan(sub.plan) || Boolean(paygBuyerIds?.has(sub.user_id))) cohort.paidNow += 1;
  }
  return weekStarts.map((w) => byWeek.get(w)!);
}

export function buildDailySeries(
  dayKeys: string[],
  events: {
    signupDates: string[];
    deployDates: string[];
    activationDates: string[];
    paymentDates: string[];
  }
): FunnelDailyPoint[] {
  const byDay = new Map<string, FunnelDailyPoint>(
    dayKeys.map((date) => [date, { date, signups: 0, deploys: 0, activations: 0, payments: 0 }])
  );
  const tally = (dates: string[], key: "signups" | "deploys" | "activations" | "payments") => {
    for (const ts of dates) {
      const point = byDay.get(utcDayKey(ts));
      if (point) point[key] += 1;
    }
  };
  tally(events.signupDates, "signups");
  tally(events.deployDates, "deploys");
  tally(events.activationDates, "activations");
  tally(events.paymentDates, "payments");
  return dayKeys.map((d) => byDay.get(d)!);
}

export function buildUpgradeSplit(subs: FunnelSubscriptionRow[]): FunnelUpgradeSplit {
  const split: FunnelUpgradeSplit = { day0: 0, later: 0, unclear: 0 };
  for (const sub of subs) {
    if (!isPaidPlan(sub.plan)) continue;
    split[classifyUpgrade(sub.created_at, sub.upgraded_at ?? sub.current_period_start)] += 1;
  }
  return split;
}

// ---------- queries ----------

interface QueryError {
  message?: string | null;
  code?: string | null;
}

type PageResult<T> = { data: T[] | null; error: QueryError | null };

function queryError(label: string, error: QueryError): Error {
  return new Error(`${label}: ${error.message || error.code || "query failed"}`);
}

async function fetchAllPages<T>(
  label: string,
  page: (from: number, to: number) => PromiseLike<PageResult<T>>
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) throw queryError(label, error);
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
}

type AdminClient = NonNullable<typeof supabaseAdmin>;

function isMissingTableError(error: QueryError | null | undefined): boolean {
  if (!error) return false;
  const code = error.code ?? "";
  return code === "42P01" || code === "PGRST205";
}

/** Does hermes_subscriptions.upgraded_at exist yet? (Separate instrumentation PR.) */
async function probeUpgradedAtColumn(client: AdminClient): Promise<boolean> {
  const { error } = await client.from("hermes_subscriptions").select("upgraded_at").limit(1);
  if (!error) return true;
  if (error.code === "42703" || error.code === "PGRST204" || (error.message ?? "").includes("upgraded_at")) return false;
  // Unrelated failure — assume present; the real fetch will surface the error.
  return true;
}

/** Does hivra_agents.last_activity_at exist yet? (Graceful fallback before migration applies.) */
async function probeHivraLastActivityAtColumn(client: AdminClient): Promise<boolean> {
  const { error } = await client.from("hivra_agents").select("last_activity_at").limit(1);
  if (!error) return true;
  if (error.code === "42703" || error.code === "PGRST204" || (error.message ?? "").includes("last_activity_at")) return false;
  return true;
}

/** Does sandbox_credit_ledger_entries exist yet? Probed once so OSS/self-host skips per-chunk queries. */
async function probePaygSandboxCreditLedgerTable(client: AdminClient): Promise<boolean> {
  const { error } = await client.from("sandbox_credit_ledger_entries").select("user_id").limit(1);
  if (!error) return true;
  if (isMissingTableError(error)) return false;
  // Unrelated failure (including column errors 42703/PGRST204) — assume present so the real fetch surfaces it.
  return true;
}

function fetchWindowSubscriptions(
  client: AdminClient,
  windowStartIso: string,
  hasUpgradedAt: boolean
): Promise<FunnelSubscriptionRow[]> {
  const cols = `user_id, plan, created_at, current_period_start${hasUpgradedAt ? ", upgraded_at" : ""}`;
  return fetchAllPages<FunnelSubscriptionRow>(
    "funnel signups window",
    (from, to) =>
      client
        .from("hermes_subscriptions")
        .select(cols)
        .gte("created_at", windowStartIso)
        .order("id")
        .range(from, to) as unknown as PromiseLike<PageResult<FunnelSubscriptionRow>>
  );
}

async function fetchInstancesForUsers(
  client: AdminClient,
  userIds: string[],
  hasHivraLastActivityAt = true
): Promise<FunnelInstanceRow[]> {
  const hivraCols = hasHivraLastActivityAt
    ? "user_id, created_at, provisioned_at, last_activity_at"
    : "user_id, created_at, provisioned_at";
  const groups = await mapWithConcurrencyLimit(
    chunk(userIds, IN_CHUNK_SIZE),
    IN_CHUNK_CONCURRENCY,
    async (ids) => {
      const [hermes, hivra] = await Promise.all([
        fetchAllPages<FunnelInstanceRow>("funnel cohort instances", (from, to) =>
          client
            .from("hermes_instances")
            .select("user_id, created_at, first_active_at, last_activity_at")
            .in("user_id", ids)
            .order("id")
            .range(from, to)
        ),
        fetchAllPages<FunnelHivraAgentRow>(
          "funnel cohort hivra agents",
          (from, to) =>
            client
              .from("hivra_agents")
              .select(hivraCols)
              .in("user_id", ids)
              .order("id")
              .range(from, to) as unknown as PromiseLike<PageResult<FunnelHivraAgentRow>>
        ),
      ]);
      return [...hermes, ...hivra.map(hivraAgentToFunnelInstance)];
    }
  );
  return groups.flat();
}

/**
 * Users who have completed at least one prepaid PAYG sandbox-credit top-up.
 * Degrades cleanly to an empty set on OSS/self-host schemas that do not carry
 * the cloud PAYG ledger table.
 */
async function fetchPaygSandboxCreditBuyerIds(
  client: AdminClient,
  userIds: string[],
  hasPaygLedgerTable = true
): Promise<Set<string>> {
  if (!hasPaygLedgerTable || userIds.length === 0) return new Set();
  const groups = await mapWithConcurrencyLimit(
    chunk(userIds, IN_CHUNK_SIZE),
    IN_CHUNK_CONCURRENCY,
    async (ids) => {
      const rows: { user_id: string | null }[] = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await client
          .from("sandbox_credit_ledger_entries")
          .select("user_id")
          .eq("entry_type", "payg_topup")
          .eq("wallet_bucket", "prepaid_payg")
          .gt("amount_micro_usd", 0)
          .not("stripe_checkout_session_id", "is", null)
          .in("user_id", ids)
          .order("id")
          .range(from, from + PAGE_SIZE - 1);
        if (error) {
          if (isMissingTableError(error)) return [];
          throw queryError("funnel payg sandbox buyers", error);
        }
        const batch = data ?? [];
        rows.push(...batch);
        if (batch.length < PAGE_SIZE) break;
      }
      return rows.map((r) => r.user_id).filter((id): id is string => Boolean(id));
    }
  );
  return new Set(groups.flat());
}

function fetchPayments(
  client: AdminClient,
  startIso: string,
  hasUpgradedAt: boolean
): Promise<FunnelSubscriptionRow[]> {
  return fetchAllPages<FunnelSubscriptionRow>("funnel payments", (from, to) => {
    let q = client
      .from("hermes_subscriptions")
      .select(
        `user_id, plan, created_at, current_period_start${hasUpgradedAt ? ", upgraded_at" : ""}`
      )
      .in("plan", [...FUNNEL_PAID_PLANS]);
    q = hasUpgradedAt
      ? q.or(
          `upgraded_at.gte.${startIso},and(upgraded_at.is.null,current_period_start.gte.${startIso})`
        )
      : q.gte("current_period_start", startIso);
    return q.order("id").range(from, to) as unknown as PromiseLike<
      PageResult<FunnelSubscriptionRow>
    >;
  });
}

/**
 * The engaged-free pool as user ids: free plan + a running (lifecycle_state
 * 'active') instance + last_activity_at on or after the cutoff. Sorted for
 * deterministic ordering. fetchEngagedFreePool keeps the insights panel on the
 * same definition.
 */
export async function fetchEngagedFreeUserIds(
  client: AdminClient,
  activityCutoffIso: string,
  hasHivraLastActivityAt = true,
  hasPaygLedgerTable?: boolean
): Promise<string[]> {
  const [liveActive, hivraActive] = await Promise.all([
    fetchAllPages<{ user_id: string | null }>(
      "funnel engaged instances",
      (from, to) =>
        client
          .from("hermes_instances")
          .select("user_id")
          .eq("lifecycle_state", "active")
          .gte("last_activity_at", activityCutoffIso)
          .not("user_id", "is", null)
          .order("id")
          .range(from, to)
    ),
    hasHivraLastActivityAt
      ? (async () => {
          const rows: { user_id: string | null }[] = [];
          for (let from = 0; ; from += PAGE_SIZE) {
            const { data, error } = await client
              .from("hivra_agents")
              .select("user_id")
              .neq("status", "deleted")
              .gte("last_activity_at", activityCutoffIso)
              .not("user_id", "is", null)
              .order("id")
              .range(from, from + PAGE_SIZE - 1);
            if (error) {
              if (error.code === "42703" || error.code === "PGRST204" || (error.message ?? "").includes("last_activity_at")) {
                return [];
              }
              throw queryError("funnel engaged hivra agents", error);
            }
            const batch = data ?? [];
            rows.push(...batch);
            if (batch.length < PAGE_SIZE) break;
          }
          return rows;
        })()
      : Promise.resolve<{ user_id: string | null }[]>([]),
  ]);
  const userIds = [
    ...new Set(
      [...liveActive, ...hivraActive]
        .map((r) => r.user_id)
        .filter((id): id is string => !!id)
    ),
  ];
  const engaged = new Set<string>();
  await mapWithConcurrencyLimit(
    chunk(userIds, IN_CHUNK_SIZE),
    IN_CHUNK_CONCURRENCY,
    async (ids) => {
      const { data, error } = await client
        .from("hermes_subscriptions")
        .select("user_id")
        .eq("plan", "free")
        .in("user_id", ids);
      if (error) throw queryError("funnel engaged free pool", error);
      for (const row of data ?? []) {
        if (row.user_id) engaged.add(row.user_id);
      }
    }
  );
  if (engaged.size > 0) {
    const paygAvailable = hasPaygLedgerTable ?? (await probePaygSandboxCreditLedgerTable(client));
    if (paygAvailable) {
      const paygBuyerIds = await fetchPaygSandboxCreditBuyerIds(client, [...engaged], true);
      for (const buyerId of paygBuyerIds) {
        engaged.delete(buyerId);
      }
    }
  }
  return [...engaged].sort();
}

async function fetchEngagedFreePool(
  client: AdminClient,
  activityCutoffIso: string,
  hasHivraLastActivityAt = true,
  hasPaygLedgerTable?: boolean
): Promise<number> {
  return (await fetchEngagedFreeUserIds(client, activityCutoffIso, hasHivraLastActivityAt, hasPaygLedgerTable)).length;
}

async function fetchPlanTotals(
  client: AdminClient
): Promise<{ free: number; paidByPlan: Record<string, number> }> {
  const plans = ["free", ...FUNNEL_PAID_PLANS];
  const counts = await Promise.all(
    plans.map(async (plan) => {
      const { count, error } = await client
        .from("hermes_subscriptions")
        .select("user_id", { count: "exact", head: true })
        .eq("plan", plan)
        .eq("status", "active");
      if (error) throw queryError(`funnel plan total (${plan})`, error);
      return count ?? 0;
    })
  );
  const paidByPlan: Record<string, number> = {};
  FUNNEL_PAID_PLANS.forEach((plan, i) => {
    paidByPlan[plan] = counts[i + 1];
  });
  return { free: counts[0], paidByPlan };
}

// ---------- entry point ----------

function emptyFunnelStats(now: Date): ConversionFunnelStats {
  return {
    generatedAt: now.toISOString(),
    weeklyCohorts: lastNWeekStarts(WEEKLY_COHORT_WEEKS, now).map((weekStart) => ({
      weekStart,
      signups: 0,
      deployed: 0,
      wentActive: 0,
      usedPastDay1: 0,
      paidNow: 0,
    })),
    daily: lastNDayKeys(DAILY_TREND_DAYS, now).map((date) => ({
      date,
      signups: 0,
      deploys: 0,
      activations: 0,
      payments: 0,
    })),
    engagedFreePool: 0,
    currentTotals: {
      free: 0,
      paidByPlan: Object.fromEntries(FUNNEL_PAID_PLANS.map((p) => [p, 0])),
    },
    upgradeSplit: { day0: 0, later: 0, unclear: 0 },
    upgradeTimestampSource: "period_start_inference",
  };
}

/**
 * Compute the conversion funnel for the admin insights page: weekly signup
 * cohorts (last 8 weeks), the last-14-days daily trend, the engaged-free
 * pool, and current plan totals. Never throws — returns zeroed stats if the
 * admin client is unavailable or a query fails.
 */
export async function getConversionFunnel(now = new Date()): Promise<ConversionFunnelStats> {
  if (!supabaseAdmin) {
    log.warn("conversion-funnel: supabaseAdmin is null (env vars missing)", {
      source: "conversion-funnel",
    });
    return emptyFunnelStats(now);
  }
  const client = supabaseAdmin;

  const weekStarts = lastNWeekStarts(WEEKLY_COHORT_WEEKS, now);
  const dayKeys = lastNDayKeys(DAILY_TREND_DAYS, now);
  const cohortWindowStartIso = `${weekStarts[0]}T00:00:00.000Z`;
  const dailyWindowStartIso = `${dayKeys[0]}T00:00:00.000Z`;
  const engagedCutoffIso = new Date(
    now.getTime() - ENGAGED_POOL_ACTIVITY_DAYS * DAY_MS
  ).toISOString();

  try {
    const [hasUpgradedAt, hasHivraLastActivityAt, hasPaygLedgerTable] = await Promise.all([
      probeUpgradedAtColumn(client),
      probeHivraLastActivityAtColumn(client),
      probePaygSandboxCreditLedgerTable(client),
    ]);

    const [
      windowSubs,
      deploys,
      activations,
      hivraDeploys,
      hivraActivations,
      payments,
      engagedFreePool,
      currentTotals,
    ] =
      await Promise.all([
        fetchWindowSubscriptions(client, cohortWindowStartIso, hasUpgradedAt),
        fetchAllPages<{ created_at: string }>("funnel deploys", (from, to) =>
          client
            .from("hermes_instances")
            .select("created_at")
            .gte("created_at", dailyWindowStartIso)
            .order("id")
            .range(from, to)
        ),
        fetchAllPages<{ first_active_at: string }>("funnel activations", (from, to) =>
          client
            .from("hermes_instances")
            .select("first_active_at")
            .gte("first_active_at", dailyWindowStartIso)
            .order("id")
            .range(from, to)
        ),
        fetchAllPages<{ created_at: string }>("funnel hivra deploys", (from, to) =>
          client
            .from("hivra_agents")
            .select("created_at")
            .gte("created_at", dailyWindowStartIso)
            .order("id")
            .range(from, to)
        ),
        fetchAllPages<{ provisioned_at: string }>("funnel hivra activations", (from, to) =>
          client
            .from("hivra_agents")
            .select("provisioned_at")
            .gte("provisioned_at", dailyWindowStartIso)
            .order("id")
            .range(from, to)
        ),
        fetchPayments(client, dailyWindowStartIso, hasUpgradedAt),
        fetchEngagedFreePool(client, engagedCutoffIso, hasHivraLastActivityAt, hasPaygLedgerTable),
        fetchPlanTotals(client),
      ]);

    const cohortUserIds = [...new Set(windowSubs.map((s) => s.user_id))];
    const [cohortInstances, paygBuyerIds] = await Promise.all([
      fetchInstancesForUsers(client, cohortUserIds, hasHivraLastActivityAt),
      fetchPaygSandboxCreditBuyerIds(client, cohortUserIds, hasPaygLedgerTable),
    ]);

    return {
      generatedAt: now.toISOString(),
      weeklyCohorts: buildWeeklyCohorts(
        windowSubs,
        groupInstancesByUser(cohortInstances),
        weekStarts,
        paygBuyerIds
      ),
      daily: buildDailySeries(dayKeys, {
        signupDates: windowSubs.map((s) => s.created_at),
        deployDates: [
          ...deploys.map((d) => d.created_at),
          ...hivraDeploys.map((d) => d.created_at),
        ],
        activationDates: [
          ...activations.map((a) => a.first_active_at),
          ...hivraActivations.map((a) => a.provisioned_at),
        ],
        paymentDates: payments
          .map((p) => p.upgraded_at ?? p.current_period_start)
          .filter((ts): ts is string => !!ts),
      }),
      engagedFreePool,
      currentTotals,
      upgradeSplit: buildUpgradeSplit(windowSubs),
      upgradeTimestampSource: hasUpgradedAt ? "upgraded_at" : "period_start_inference",
    };
  } catch (error) {
    log.error(
      "conversion-funnel: query failed",
      error instanceof Error ? error : new Error(String(error)),
      { source: "conversion-funnel" }
    );
    return emptyFunnelStats(now);
  }
}
