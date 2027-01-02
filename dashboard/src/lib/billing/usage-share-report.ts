// Loads one month of the operator usage and margins report: who pays, what the
// servers cost, how many hours each agent type worked, and what a share of the
// remainder would come to if it were split by use. Read-only; nothing here
// bills, pays or stores anything.

import type { SupabaseClient } from "@supabase/supabase-js";

import { PLANS } from "@/lib/subscription";
import {
  computeUsageSharePreview,
  type UsageShareAssumptions,
  type UsageSharePreview,
  type UsageShareSubscriber,
  type UsageShareUsageRow,
} from "@/lib/billing/usage-share";

const PAGE = 1000;
const MAX_PAGES = 200;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface UsageShareMonth {
  /** YYYY-MM, UTC. */
  label: string;
  from: Date;
  to: Date;
}

export const MICRO_USD_PER_USD = 1_000_000n;
export const MICRO_USD_PER_MINOR = 10_000n;
export const VAT_BPS_DENOMINATOR = 10_000n;
export const MAX_USD_RATE_MICROS = 100_000_000n; // 100.000000 USD per unit
export const MAX_VAT_BPS = 10_000n; // 100.00%

/** Sentinel proxmox_host marker for managed gVisor workers running on existing bare-metal hosts. */
export const MANAGED_GVISOR_HOST_SENTINEL = "__hivra_managed_gvisor_no_ambient_authority__";

/** Non-compute storage/edge cost rows kept separate from bare-metal compute totals. */
const NON_COMPUTE_HOST_COST_RE = /^(?:hetzner-bx\d+|cloudflare-)/i;

export function isExcludedNonComputeHostId(hostId: string): boolean {
  const trimmed = hostId.trim();
  return trimmed === MANAGED_GVISOR_HOST_SENTINEL || NON_COMPUTE_HOST_COST_RE.test(trimmed);
}

export type SupportedHostCurrency = "USD" | "EUR" | "GBP";

export interface HostCostRowInput {
  host_id: string;
  monthly_cost_minor: number;
  currency: string;
  effective_from: string;
  /** Optional row-level VAT in basis points (0..10000). Overrides currency/global default when provided. */
  vat_bps?: number | null;
  /** Optional row-level FX rate in micro-USD per 1 unit of currency (e.g. 1_080_000 = 1.08 USD). */
  fx_usd_micros?: number | string | null;
}

export interface NormalizedHostCost {
  hostId: string;
  currency: string;
  effectiveFrom: string;
  /** Monthly net cost as entered, in source currency minor units (integer). */
  netMonthlyMinor: number;
  /** Applied VAT in basis points (0..10000). */
  vatBps: number;
  /** Applied FX rate in micro-USD per 1 unit of source currency, or null when missing. */
  fxUsdMicros: number | null;
  /** Normalized monthly VAT-inclusive USD cost in integer micro-USD, or null when FX rate is missing. */
  monthlyMicroUsd: number | null;
  /** Normalized monthly VAT-inclusive USD cost in integer USD cents, or null when FX rate is missing. */
  monthlyMinorUsd: number | null;
  missingRate: boolean;
}

export interface UsageShareInputs {
  sharePercent: number;
  feePercent: number;
  feeFixedMinor: number;
  /** The App Store's cut of a payment made through it, in percent. */
  appStoreFeePercent: number;
  /** How many US dollars one unit of another currency buys, by currency code. */
  usdRates: Record<string, number>;
  /** Exact integer FX rates in micro-USD per 1 unit of currency (1_000_000 = 1.000000 USD). */
  usdRateMicros?: Record<string, number>;
  /** Default VAT percent (0..100) applied to net host costs when row-level vat_bps is absent. */
  vatPercent?: number;
  /** Optional per-currency VAT percent overrides (e.g. { EUR: 19, GBP: 20, USD: 0 }). */
  vatByCurrency?: Record<string, number>;
}

export interface UsageShareServerCosts {
  /** Server costs counted in the sums, in exact integer micro-USD (1 USD = 1,000,000). */
  includedMicroUsd?: number;
  /** Server costs counted in the sums, in US cents (integer half-up from includedMicroUsd). */
  includedMinorUsd: number;
  /** Monthly server costs as entered (net), per currency, in minor units. */
  byCurrency: Record<string, number>;
  /** Per-host normalized cost breakdown, sorted by hostId. */
  byHost?: NormalizedHostCost[];
  /** Currencies with costs but no rate, so left out of the sums. */
  missingRates: string[];
  /** Priced hosts whose currency lacked a USD exchange rate. */
  missingRateHosts?: string[];
  /** Default VAT applied in basis points (0..10000). */
  vatBps?: number;
  hostsPriced: number;
  /** Active servers Hivra knows of, or null when that could not be read. */
  activeHosts: number | null;
  /** Active servers with no price entered. */
  unpricedHosts: string[];
}

export interface UsageShareReport {
  month: UsageShareMonth;
  inputs: UsageShareInputs;
  preview: UsageSharePreview;
  serverCosts: UsageShareServerCosts;
  /** People on a paid plan with no card or App Store subscription on record; counted at 0. */
  unbilledPaidPlans: number;
}

interface QueryResult<T> {
  data: T[] | null;
  error: { message?: string } | null;
}

interface RangedQuery<T> {
  range(from: number, to: number): PromiseLike<QueryResult<T>>;
}

export function parseUsageShareMonth(input: string | undefined, now: Date = new Date()): UsageShareMonth {
  const match = input ? MONTH.exec(input) : null;
  const year = match ? Number(match[1]) : now.getUTCFullYear();
  const month = match ? Number(match[2]) - 1 : now.getUTCMonth();
  const from = new Date(Date.UTC(year, month, 1));
  const to = new Date(Date.UTC(year, month + 1, 1));
  return { label: `${from.getUTCFullYear()}-${String(from.getUTCMonth() + 1).padStart(2, "0")}`, from, to };
}

function numberFrom(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

const DECIMAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;

/**
 * Parses a decimal string or finite number into an exact scaled BigInt using
 * deterministic half-up rounding — zero floating-point multiplication on money.
 * When `clamp` is false, out-of-range values return null instead of clamping.
 */
export function parseDecimalToScaledBigInt(
  value: string | number | undefined | null,
  scaleDigits: number,
  min: bigint,
  max: bigint,
  options: { clamp?: boolean } = {},
): bigint | null {
  const shouldClamp = options.clamp ?? true;
  if (value === undefined || value === null) return null;
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const rawStr = String(value);
    if (!/[eE]/.test(rawStr)) {
      text = rawStr;
    } else if (Math.abs(value) >= 1e15) {
      return shouldClamp ? (value < 0 ? min : max) : null;
    } else {
      text = value.toFixed(scaleDigits + 4);
    }
  } else {
    text = value.trim();
    if (!text) return null;
  }

  const match = DECIMAL_RE.exec(text);
  if (!match) return null;
  const negative = match[1] === "-";
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? match[4] ?? "";

  const paddedFrac = fracPart.padEnd(scaleDigits + 1, "0");
  const keptFrac = paddedFrac.slice(0, scaleDigits);
  const roundDigit = Number(paddedFrac[scaleDigits] ?? "0");
  const scale = 10n ** BigInt(scaleDigits);
  let scaled = BigInt(intPart) * scale + BigInt(keptFrac || "0");
  if (roundDigit >= 5) scaled += 1n;
  if (negative && scaled > 0n) scaled = -scaled;

  if (scaled < min) return shouldClamp ? min : null;
  if (scaled > max) return shouldClamp ? max : null;
  return scaled;
}

/**
 * Parses a USD exchange rate (e.g. "1.08") into integer micro-USD (1_080_000n).
 * Rejects non-positive or out-of-range rates (> 100.000000 USD/unit) fail-closed.
 */
export function parseUsdRateToMicros(value: string | number | undefined | null): bigint | null {
  return parseDecimalToScaledBigInt(value, 6, 1n, MAX_USD_RATE_MICROS, { clamp: false });
}

/** Parses a VAT percentage (0..100, e.g. "19" or "7.5") into integer basis points (0..10000). */
export function parseVatPercentToBps(value: string | number | undefined | null): bigint {
  const bps = parseDecimalToScaledBigInt(value, 2, 0n, MAX_VAT_BPS, { clamp: true });
  return bps ?? 0n;
}

function normalizeNonNegativeInt(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.trunc(parsed);
}

function resolveCurrencyRateMicros(
  currency: string,
  rowFxUsdMicros: number | string | null | undefined,
  inputs: Pick<UsageShareInputs, "usdRates" | "usdRateMicros">,
): bigint | null {
  if (currency === "USD") return MICRO_USD_PER_USD;

  if (rowFxUsdMicros !== undefined && rowFxUsdMicros !== null) {
    const parsedRow =
      typeof rowFxUsdMicros === "number"
        ? Number.isSafeInteger(rowFxUsdMicros) && rowFxUsdMicros > 0
          ? BigInt(rowFxUsdMicros)
          : null
        : /^\d+$/.test(String(rowFxUsdMicros).trim())
          ? BigInt(String(rowFxUsdMicros).trim())
          : null;
    if (parsedRow !== null && parsedRow > 0n && parsedRow <= MAX_USD_RATE_MICROS) {
      return parsedRow;
    }
  }

  const rateFromUsdRates = inputs.usdRates[currency] !== undefined
    ? parseUsdRateToMicros(inputs.usdRates[currency])
    : null;
  const explicitMicrosRaw = inputs.usdRateMicros?.[currency];
  const explicitMicros =
    typeof explicitMicrosRaw === "number"
    && Number.isSafeInteger(explicitMicrosRaw)
    && explicitMicrosRaw > 0
    && BigInt(explicitMicrosRaw) <= MAX_USD_RATE_MICROS
      ? BigInt(explicitMicrosRaw)
      : null;

  // Prefer explicit usdRateMicros when usdRates wasn't overridden to a different value.
  if (explicitMicros !== null) {
    if (rateFromUsdRates === null || rateFromUsdRates === explicitMicros) {
      return explicitMicros;
    }
    return rateFromUsdRates;
  }

  return rateFromUsdRates;
}

function resolveHostVatBps(
  currency: string,
  rowVatBps: number | null | undefined,
  inputs: Pick<UsageShareInputs, "vatPercent" | "vatByCurrency">,
): bigint {
  if (typeof rowVatBps === "number" && Number.isSafeInteger(rowVatBps) && rowVatBps >= 0 && rowVatBps <= 10_000) {
    return BigInt(rowVatBps);
  }
  if (inputs.vatByCurrency && Object.prototype.hasOwnProperty.call(inputs.vatByCurrency, currency)) {
    return parseVatPercentToBps(inputs.vatByCurrency[currency]);
  }
  return parseVatPercentToBps(inputs.vatPercent ?? 0);
}

export type NormalizedUsageShareServerCosts = UsageShareServerCosts & {
  includedMicroUsd: number;
  byHost: NormalizedHostCost[];
  missingRateHosts: string[];
  vatBps: number;
};

export interface NormalizeHostCostsOptions {
  /** Hosts known to be non-active in proxmox_hosts (e.g. maintenance/decommissioned/offline). */
  inactiveHostIds?: Iterable<string> | null;
}

/**
 * Normalizes monthly host costs in EUR, GBP, or USD + VAT to exact integer
 * micro-USD and USD minor cents using BigInt arithmetic (zero FLOAT money math).
 * Picks the newest `effective_from` per host regardless of input row order,
 * excludes known inactive/non-compute/sentinel rows, and honors terminating
 * `monthly_cost_minor = 0` rows without inflating priced host counts.
 */
export function normalizeHostCostsToUsd(
  costRows: HostCostRowInput[],
  activeHostIds: string[] | null,
  inputs: Pick<UsageShareInputs, "usdRates" | "usdRateMicros" | "vatPercent" | "vatByCurrency">,
  options?: NormalizeHostCostsOptions,
): NormalizedUsageShareServerCosts {
  const filteredActiveHostIds = activeHostIds
    ? activeHostIds
        .map((id) => String(id ?? "").trim())
        .filter((id) => id.length > 0 && !isExcludedNonComputeHostId(id))
    : null;
  const activeHostSet = filteredActiveHostIds ? new Set(filteredActiveHostIds) : null;
  const inactiveHostSet = new Set<string>();
  if (options?.inactiveHostIds) {
    for (const rawId of options.inactiveHostIds) {
      const id = String(rawId ?? "").trim();
      if (id) inactiveHostSet.add(id);
    }
  }

  // Pick the newest effective_from per compute host even if costRows is unsorted.
  const latestByHost = new Map<string, HostCostRowInput>();
  for (const row of costRows) {
    const hostId = String(row.host_id ?? "").trim();
    if (!hostId || isExcludedNonComputeHostId(hostId) || inactiveHostSet.has(hostId)) continue;
    const prev = latestByHost.get(hostId);
    if (!prev || String(row.effective_from ?? "") > String(prev.effective_from ?? "")) {
      latestByHost.set(hostId, row);
    }
  }

  const byCurrency: Record<string, number> = {};
  const missingRateSet = new Set<string>();
  const missingRateHosts: string[] = [];
  const byHost: NormalizedHostCost[] = [];
  let totalMicroUsd = 0n;
  let hostsPriced = 0;

  const sortedHostIds = [...latestByHost.keys()].sort((a, b) => a.localeCompare(b));
  for (const hostId of sortedHostIds) {
    const row = latestByHost.get(hostId)!;
    const currency = String(row.currency ?? "USD").trim().toUpperCase();
    const netMonthlyMinor = normalizeNonNegativeInt(row.monthly_cost_minor);

    // Terminating monthly_cost_minor = 0 row on a non-active historical host:
    // contributes $0 and does not inflate hostsPriced or byCurrency.
    if (netMonthlyMinor === 0 && activeHostSet !== null && !activeHostSet.has(hostId)) {
      continue;
    }

    hostsPriced += 1;
    byCurrency[currency] = (byCurrency[currency] ?? 0) + netMonthlyMinor;

    const vatBps = resolveHostVatBps(currency, row.vat_bps, inputs);
    const fxMicros = resolveCurrencyRateMicros(currency, row.fx_usd_micros, inputs);

    if (fxMicros === null) {
      if (netMonthlyMinor > 0) {
        missingRateSet.add(currency);
        missingRateHosts.push(hostId);
      }
      byHost.push({
        hostId,
        currency,
        effectiveFrom: row.effective_from,
        netMonthlyMinor,
        vatBps: Number(vatBps),
        fxUsdMicros: null,
        monthlyMicroUsd: null,
        monthlyMinorUsd: null,
        missingRate: netMonthlyMinor > 0,
      });
      continue;
    }

    // Exact integer micro-USD conversion:
    //   netMicroSrc   = netMonthlyMinor * 10_000
    //   grossMicroSrc = round_half_up(netMicroSrc * (10_000 + vatBps) / 10_000)
    //   usdMicro      = round_half_up(grossMicroSrc * fxMicros / 1_000_000)
    const netMicroSrc = BigInt(netMonthlyMinor) * MICRO_USD_PER_MINOR;
    const grossMicroSrc = (netMicroSrc * (VAT_BPS_DENOMINATOR + vatBps) + VAT_BPS_DENOMINATOR / 2n) / VAT_BPS_DENOMINATOR;
    const monthlyMicroUsd = (grossMicroSrc * fxMicros + MICRO_USD_PER_USD / 2n) / MICRO_USD_PER_USD;
    const monthlyMinorUsd = (monthlyMicroUsd + MICRO_USD_PER_MINOR / 2n) / MICRO_USD_PER_MINOR;

    totalMicroUsd += monthlyMicroUsd;
    byHost.push({
      hostId,
      currency,
      effectiveFrom: row.effective_from,
      netMonthlyMinor,
      vatBps: Number(vatBps),
      fxUsdMicros: Number(fxMicros),
      monthlyMicroUsd: Number(monthlyMicroUsd),
      monthlyMinorUsd: Number(monthlyMinorUsd),
      missingRate: false,
    });
  }

  const includedMinorUsd = Number((totalMicroUsd + MICRO_USD_PER_MINOR / 2n) / MICRO_USD_PER_MINOR);
  const defaultVatBps = Number(parseVatPercentToBps(inputs.vatPercent ?? 0));

  return {
    includedMicroUsd: Number(totalMicroUsd),
    includedMinorUsd,
    byCurrency,
    byHost,
    missingRates: [...missingRateSet].sort(),
    missingRateHosts: missingRateHosts.sort(),
    vatBps: defaultVatBps,
    hostsPriced,
    activeHosts: filteredActiveHostIds ? filteredActiveHostIds.length : null,
    unpricedHosts: filteredActiveHostIds ? filteredActiveHostIds.filter((id) => !latestByHost.has(id)).sort() : [],
  };
}

/**
 * Read the what-if inputs from the page address. The share has no default on
 * purpose: the report shows usage and margins until someone types one in.
 */
export function parseUsageShareInputs(params: Record<string, string | undefined>): UsageShareInputs {
  const usdRates: Record<string, number> = { USD: 1 };
  const usdRateMicros: Record<string, number> = { USD: Number(MICRO_USD_PER_USD) };
  const eurMicros = parseUsdRateToMicros(params.eur);
  const gbpMicros = parseUsdRateToMicros(params.gbp);
  if (eurMicros !== null) {
    usdRateMicros.EUR = Number(eurMicros);
    usdRates.EUR = Number(eurMicros) / Number(MICRO_USD_PER_USD);
  }
  if (gbpMicros !== null) {
    usdRateMicros.GBP = Number(gbpMicros);
    usdRates.GBP = Number(gbpMicros) / Number(MICRO_USD_PER_USD);
  }
  const vatBps = parseVatPercentToBps(params.vat);
  const vatPercent = Number(vatBps) / 100;
  return {
    sharePercent: numberFrom(params.share, 0, 0, 100),
    feePercent: numberFrom(params.fee, 2.9, 0, 100),
    feeFixedMinor: Math.round(numberFrom(params.fixed, 0.3, 0, 100) * 100),
    appStoreFeePercent: numberFrom(params.appfee, 30, 0, 100),
    usdRates,
    usdRateMicros,
    vatPercent,
  };
}

async function readAll<T>(label: string, build: () => unknown): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data, error } = await (build() as RangedQuery<T>).range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`${label}: ${error.message ?? "read failed"}`);
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE) return rows;
  }
  throw new Error(`${label}: too many rows`);
}

function planPriceMinor(plan: string): number {
  const def = (PLANS as Record<string, { price?: number } | undefined>)[plan];
  return typeof def?.price === "number" && def.price > 0 ? def.price : 0;
}

export async function loadUsageShareReport(
  db: SupabaseClient,
  month: UsageShareMonth,
  inputs: UsageShareInputs,
): Promise<UsageShareReport> {
  const toIso = month.to.toISOString();
  const lastDay = new Date(month.to.getTime() - 86_400_000).toISOString().slice(0, 10);

  const [subscriptionRows, appleRows, usageRows, costRows, hostRows] = await Promise.all([
    readAll<{ user_id: string; plan: string; stripe_subscription_id: string | null }>("subscriptions", () =>
      db.from("hermes_subscriptions").select("user_id, plan, stripe_subscription_id")
        .eq("status", "active").neq("plan", "free").lt("created_at", toIso).order("user_id", { ascending: true })),
    readAll<{ user_id: string }>("app store subscriptions", () =>
      db.from("apple_iap_subscriptions").select("user_id")
        .in("status", ["active", "grace_period"]).order("user_id", { ascending: true })),
    readAll<{
      user_id: string; agent_type: string; agents: number; active_hours: number; inference_requests: number | string;
      inference_charged_micro_usd: number | string; inference_cost_micro_usd: number | string; run_events: number | string;
    }>("usage", () => db.rpc("hivra_usage_by_user_and_type", { p_from: month.from.toISOString(), p_to: toIso })),
    readAll<{ host_id: string; monthly_cost_minor: number; currency: string; effective_from: string }>("server costs", () =>
      db.from("hivra_host_costs").select("host_id, monthly_cost_minor, currency, effective_from")
        .lte("effective_from", lastDay).order("effective_from", { ascending: false }).order("host_id", { ascending: true })),
    readAll<{ id: string; status: string }>("servers", () =>
      db.from("proxmox_hosts").select("id, status").order("id", { ascending: true }))
      .catch(() => null),
  ]);

  const appleUsers = new Set(appleRows.map((row) => row.user_id));
  let unbilledPaidPlans = 0;
  const subscribers: UsageShareSubscriber[] = subscriptionRows.map((row) => {
    const viaAppStore = !row.stripe_subscription_id && appleUsers.has(row.user_id);
    const billed = Boolean(row.stripe_subscription_id) || viaAppStore;
    if (!billed) unbilledPaidPlans += 1;
    return { userId: row.user_id, priceMinor: billed ? planPriceMinor(row.plan) : 0, viaAppStore };
  });

  const usage: UsageShareUsageRow[] = usageRows.map((row) => ({
    userId: row.user_id,
    agentType: row.agent_type,
    agents: Number(row.agents) || 0,
    activeHours: Number(row.active_hours) || 0,
    inferenceRequests: Number(row.inference_requests) || 0,
    inferenceChargedMicroUsd: Number(row.inference_charged_micro_usd) || 0,
    inferenceCostMicroUsd: Number(row.inference_cost_micro_usd) || 0,
    runEvents: Number(row.run_events) || 0,
  }));

  const activeHostIds = hostRows
    ? hostRows
        .filter((row) => row.status === "active" && !isExcludedNonComputeHostId(String(row.id ?? "")))
        .map((row) => row.id)
    : null;
  const inactiveHostIds = hostRows
    ? hostRows
        .filter((row) => row.status !== "active" && row.status !== "draining")
        .map((row) => row.id)
    : null;
  const serverCosts = normalizeHostCostsToUsd(costRows, activeHostIds, inputs, { inactiveHostIds });

  const assumptions: UsageShareAssumptions = {
    sharePercent: inputs.sharePercent,
    feePercent: inputs.feePercent,
    feeFixedMinor: inputs.feeFixedMinor,
    appStoreFeePercent: inputs.appStoreFeePercent,
    serverCostMinor: serverCosts.includedMinorUsd,
  };
  return {
    month,
    inputs,
    preview: computeUsageSharePreview(subscribers, usage, assumptions),
    serverCosts,
    unbilledPaidPlans,
  };
}
