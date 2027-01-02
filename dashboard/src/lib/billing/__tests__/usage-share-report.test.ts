import type { SupabaseClient } from "@supabase/supabase-js";

import {
  loadUsageShareReport,
  normalizeHostCostsToUsd,
  parseDecimalToScaledBigInt,
  parseUsageShareInputs,
  parseUsageShareMonth,
  parseUsdRateToMicros,
  parseVatPercentToBps,
} from "../usage-share-report";

type Row = Record<string, unknown>;

interface Call {
  source: string;
  method: string;
  args: unknown[];
}

/** A stand-in database: every filter is recorded and ignored, range() pages the rows. */
function fakeDb(tables: Record<string, Row[] | Error>, rpcRows: Row[] = []) {
  const calls: Call[] = [];
  const builder = (source: string, rows: Row[] | Error) => {
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "eq", "neq", "lt", "lte", "in", "order"]) {
      chain[method] = (...args: unknown[]) => {
        calls.push({ source, method, args });
        return chain;
      };
    }
    chain.range = (from: number, to: number) => {
      calls.push({ source, method: "range", args: [from, to] });
      if (rows instanceof Error) return Promise.resolve({ data: null, error: { message: rows.message } });
      return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
    };
    return chain;
  };
  const db = {
    from: (table: string) => builder(table, tables[table] ?? []),
    rpc: (name: string, args: unknown) => {
      calls.push({ source: name, method: "rpc", args: [args] });
      return builder(name, rpcRows);
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
}

const november = parseUsageShareMonth("2026-11");
const plainInputs = parseUsageShareInputs({ share: "10", fee: "0", fixed: "0" });

describe("parseUsageShareMonth", () => {
  it("reads a month as a UTC range", () => {
    expect(november.label).toBe("2026-11");
    expect(november.from.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(november.to.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(parseUsageShareMonth("2026-12").to.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("falls back to the current month for anything else", () => {
    const now = new Date("2026-03-15T12:00:00Z");
    expect(parseUsageShareMonth(undefined, now).label).toBe("2026-03");
    expect(parseUsageShareMonth("2026-13", now).label).toBe("2026-03");
    expect(parseUsageShareMonth("last month", now).label).toBe("2026-03");
  });
});

describe("parseUsageShareInputs", () => {
  it("has no share until one is typed in, and card-style fees by default", () => {
    expect(parseUsageShareInputs({})).toEqual({
      sharePercent: 0,
      feePercent: 2.9,
      feeFixedMinor: 30,
      appStoreFeePercent: 30,
      usdRates: { USD: 1 },
      usdRateMicros: { USD: 1_000_000 },
      vatPercent: 0,
    });
  });

  it("reads and limits what was typed including EUR/GBP rates and VAT percent", () => {
    expect(parseUsageShareInputs({ share: "250", fee: "-1", fixed: "0.5", appfee: "15", eur: "1.08", gbp: "abc", vat: "19" })).toEqual({
      sharePercent: 100,
      feePercent: 0,
      feeFixedMinor: 50,
      appStoreFeePercent: 15,
      usdRates: { USD: 1, EUR: 1.08 },
      usdRateMicros: { USD: 1_000_000, EUR: 1_080_000 },
      vatPercent: 19,
    });
    expect(parseUsageShareInputs({ vat: "150", eur: "-2", gbp: "1.275" })).toMatchObject({
      usdRates: { USD: 1, GBP: 1.275 },
      usdRateMicros: { USD: 1_000_000, GBP: 1_275_000 },
      vatPercent: 100,
    });
  });
});

describe("integer micro-USD host cost normalization (zero FLOAT)", () => {
  it("parses decimals, FX rates, and VAT basis points with deterministic half-up rounding", () => {
    expect(parseDecimalToScaledBigInt("1.08", 6, 0n, 100_000_000n)).toBe(1_080_000n);
    expect(parseDecimalToScaledBigInt("1.0000005", 6, 0n, 100_000_000n)).toBe(1_000_001n);
    expect(parseDecimalToScaledBigInt("1.0000004", 6, 0n, 100_000_000n)).toBe(1_000_000n);
    expect(parseDecimalToScaledBigInt(1.000000499, 6, 0n, 100_000_000n)).toBe(1_000_000n);
    expect(parseDecimalToScaledBigInt("1e3", 6, 0n, 100_000_000n)).toBeNull();
    expect(parseDecimalToScaledBigInt(Number.NaN, 6, 0n, 100_000_000n)).toBeNull();
    expect(parseUsdRateToMicros("-1.08")).toBeNull();
    expect(parseUsdRateToMicros("0")).toBeNull();
    expect(parseUsdRateToMicros("150")).toBeNull();
    expect(parseUsdRateToMicros(1e21)).toBeNull();
    expect(parseUsdRateToMicros("1.085")).toBe(1_085_000n);
    expect(parseVatPercentToBps("19")).toBe(1900n);
    expect(parseVatPercentToBps("7.5")).toBe(750n);
    expect(parseVatPercentToBps("19.255")).toBe(1926n);
    expect(parseVatPercentToBps("-5")).toBe(0n);
    expect(parseVatPercentToBps("120")).toBe(10_000n);
  });

  it("picks newest effective_from on unsorted input and honors caller overrides of usdRates over cloned usdRateMicros", () => {
    const parsed = parseUsageShareInputs({ eur: "1.08" });
    const overridden = { ...parsed, usdRates: { ...parsed.usdRates, EUR: 1.15 } };
    const costs = normalizeHostCostsToUsd(
      [
        { host_id: "host-eu-1", monthly_cost_minor: 1000, currency: "EUR", effective_from: "2026-01-01" },
        { host_id: "host-eu-1", monthly_cost_minor: 2000, currency: "EUR", effective_from: "2027-01-01" },
      ],
      ["host-eu-1"],
      overridden,
    );
    expect(costs.includedMicroUsd).toBe(23_000_000); // 2000 EUR cents * 1.15 = $23.00
    expect(costs.includedMinorUsd).toBe(2300);
  });

  it("normalizes EUR, GBP, and USD + VAT to exact integer micro-USD without cent-drift", () => {
    const costs = normalizeHostCostsToUsd(
      [
        // €39.00 net + 19% DE VAT = €46.41 gross * 1.08 = $50.1228 = 50_122_800 micro-USD
        { host_id: "host-eu-1", monthly_cost_minor: 3900, currency: "eur", effective_from: "2027-01-01" },
        // £50.00 net + 20% UK VAT = £60.00 gross * 1.27 = $76.2000 = 76_200_000 micro-USD
        { host_id: "host-uk-1", monthly_cost_minor: 5000, currency: "GBP", effective_from: "2027-01-01" },
        // $40.00 USD with 0% USD VAT = 40_000_000 micro-USD
        { host_id: "host-us-1", monthly_cost_minor: 4000, currency: "USD", effective_from: "2027-01-01" },
      ],
      ["host-eu-1", "host-uk-1", "host-us-1", "host-unpriced"],
      {
        usdRates: { USD: 1, EUR: 1.08, GBP: 1.27 },
        usdRateMicros: { USD: 1_000_000, EUR: 1_080_000, GBP: 1_270_000 },
        vatPercent: 0,
        vatByCurrency: { EUR: 19, GBP: 20, USD: 0 },
      },
    );

    expect(costs.includedMicroUsd).toBe(50_122_800 + 76_200_000 + 40_000_000);
    expect(costs.includedMinorUsd).toBe(16_632); // $166.3228 -> 16632 cents
    expect(costs.byCurrency).toEqual({ EUR: 3900, GBP: 5000, USD: 4000 });
    expect(costs.missingRates).toEqual([]);
    expect(costs.missingRateHosts).toEqual([]);
    expect(costs.unpricedHosts).toEqual(["host-unpriced"]);
    expect(costs.activeHosts).toBe(4);
    expect(costs.hostsPriced).toBe(3);
    expect(costs.byHost.find((h) => h.hostId === "host-eu-1")).toEqual({
      hostId: "host-eu-1",
      currency: "EUR",
      effectiveFrom: "2027-01-01",
      netMonthlyMinor: 3900,
      vatBps: 1900,
      fxUsdMicros: 1_080_000,
      monthlyMicroUsd: 50_122_800,
      monthlyMinorUsd: 5012,
      missingRate: false,
    });
  });

  it("sums exact micro-USD across hosts before rounding to USD cents and respects row-level vat_bps/fx_usd_micros", () => {
    // Two hosts each at €0.33 net * 1.01 = 333_300 micro-USD ($0.3333 -> 33c individually, but 66.66c -> 67c combined)
    const costs = normalizeHostCostsToUsd(
      [
        { host_id: "h1", monthly_cost_minor: 33, currency: "EUR", effective_from: "2027-01-01", vat_bps: 0, fx_usd_micros: 1_010_000 },
        { host_id: "h2", monthly_cost_minor: 33, currency: "EUR", effective_from: "2027-01-01", vat_bps: 0, fx_usd_micros: 1_010_000 },
      ],
      ["h1", "h2"],
      { usdRates: { USD: 1 }, vatPercent: 19 }, // row vat_bps=0 & fx_usd_micros override defaults
    );

    expect(costs.includedMicroUsd).toBe(666_600);
    expect(costs.includedMinorUsd).toBe(67);
    expect(costs.missingRates).toEqual([]);
  });

  it("reports missing FX hosts separately from unpriced active hosts and ignores zero-cost missing FX", () => {
    const costs = normalizeHostCostsToUsd(
      [
        { host_id: "h-gbp", monthly_cost_minor: 5000, currency: "GBP", effective_from: "2027-01-01" },
        { host_id: "h-eur-zero", monthly_cost_minor: 0, currency: "EUR", effective_from: "2027-01-01" },
      ],
      ["h-gbp", "h-eur-zero", "h-missing"],
      { usdRates: { USD: 1 } },
    );

    expect(costs.includedMicroUsd).toBe(0);
    expect(costs.includedMinorUsd).toBe(0);
    expect(costs.missingRates).toEqual(["GBP"]);
    expect(costs.missingRateHosts).toEqual(["h-gbp"]);
    expect(costs.unpricedHosts).toEqual(["h-missing"]);
  });

  it("respects proxmox_hosts.status, terminating 0 rows, gVisor sentinel, and non-compute storage/edge rows (#2048)", async () => {
    const { db } = fakeDb(
      {
        hermes_subscriptions: [{ user_id: "a", plan: "operator", stripe_subscription_id: "sub_1" }],
        hivra_host_costs: [
          // Three active compute hosts billed in USD incl. VAT ($73.44/mo each = $220.32/mo)
          { host_id: "fixturenode1", monthly_cost_minor: 7344, currency: "USD", effective_from: "2026-11-01" },
          { host_id: "fixturenode2", monthly_cost_minor: 7344, currency: "USD", effective_from: "2026-11-01" },
          { host_id: "fixturenode3", monthly_cost_minor: 7344, currency: "USD", effective_from: "2026-11-01" },
          // Cancelled host present in proxmox_hosts as maintenance (must be excluded even without a 0 row)
          { host_id: "fixturenode-maint", monthly_cost_minor: 7344, currency: "USD", effective_from: "2026-11-01" },
          // Cancelled host NOT in proxmox_hosts but terminated via monthly_cost_minor = 0 row on 2026-12-01
          { host_id: "fixturenode-term", monthly_cost_minor: 5424, currency: "USD", effective_from: "2026-11-01" },
          { host_id: "fixturenode-term", monthly_cost_minor: 0, currency: "USD", effective_from: "2026-12-01" },
          // Managed gVisor sentinel & non-compute storage/edge rows must never double-count into compute totals
          { host_id: "__hivra_managed_gvisor_no_ambient_authority__", monthly_cost_minor: 7344, currency: "USD", effective_from: "2026-11-01" },
          { host_id: "hetzner-bx21-storage", monthly_cost_minor: 1560, currency: "USD", effective_from: "2026-11-01" },
          { host_id: "cloudflare-pro-edge", monthly_cost_minor: 2500, currency: "USD", effective_from: "2026-11-01" },
        ],
        proxmox_hosts: [
          { id: "fixturenode1", status: "active" },
          { id: "fixturenode2", status: "active" },
          { id: "fixturenode3", status: "active" },
          { id: "fixturenode-maint", status: "maintenance" },
          { id: "__hivra_managed_gvisor_no_ambient_authority__", status: "active" },
        ],
      },
      [],
    );

    const jan2027 = parseUsageShareMonth("2027-01");
    const report = await loadUsageShareReport(db, jan2027, plainInputs);
    expect(report.serverCosts.includedMicroUsd).toBe(220_320_000);
    expect(report.serverCosts.includedMinorUsd).toBe(22032);
    expect(report.serverCosts.byCurrency).toEqual({ USD: 22032 });
    expect(report.serverCosts.hostsPriced).toBe(3);
    expect(report.serverCosts.activeHosts).toBe(3);
    expect(report.serverCosts.unpricedHosts).toEqual([]);
    expect(report.serverCosts.missingRates).toEqual([]);
  });
});

describe("loadUsageShareReport", () => {
  it("prices billed plans, converts server costs and splits by use", async () => {
    const { db, calls } = fakeDb(
      {
        hermes_subscriptions: [
          { user_id: "a", plan: "operator", stripe_subscription_id: "sub_1" },
          { user_id: "b", plan: "command", stripe_subscription_id: null }, // App Store
          { user_id: "c", plan: "fleet", stripe_subscription_id: null }, // no payment on record
        ],
        apple_iap_subscriptions: [{ user_id: "b" }],
        hivra_host_costs: [
          // newest first, as the query orders them
          { host_id: "host-a", monthly_cost_minor: 20000, currency: "USD", effective_from: "2026-11-01" },
          { host_id: "host-a", monthly_cost_minor: 15000, currency: "USD", effective_from: "2026-06-01" },
          { host_id: "host-b", monthly_cost_minor: 10000, currency: "EUR", effective_from: "2026-01-01" },
          { host_id: "host-c", monthly_cost_minor: 5000, currency: "GBP", effective_from: "2026-01-01" },
        ],
        proxmox_hosts: [
          { id: "host-a", status: "active" }, { id: "host-b", status: "active" },
          { id: "host-d", status: "active" }, { id: "host-e", status: "maintenance" },
        ],
      },
      [
        { user_id: "a", agent_type: "hermes", agents: 1, active_hours: 3, inference_requests: "12", inference_charged_micro_usd: "900000", inference_cost_micro_usd: "600000", run_events: "4" },
        { user_id: "b", agent_type: "openclaw", agents: 2, active_hours: 7, inference_requests: 0, inference_charged_micro_usd: 0, inference_cost_micro_usd: 0, run_events: 40 },
        { user_id: "c", agent_type: "hermes", agents: 1, active_hours: 5, inference_requests: 0, inference_charged_micro_usd: 0, inference_cost_micro_usd: 0, run_events: 9 },
      ],
    );

    const report = await loadUsageShareReport(db, november, { ...plainInputs, usdRates: { USD: 1, EUR: 1.1 } });

    expect(report.unbilledPaidPlans).toBe(1);
    expect(report.preview.payingPeople).toBe(2);
    expect(report.preview.revenueMinor).toBe(999 + 9900);
    expect(report.preview.appStorePeople).toBe(1);
    expect(report.preview.feesMinor).toBe(2970); // only b, at the App Store's 30%
    expect(report.serverCosts).toEqual({
      includedMicroUsd: 310_000_000, // 20000 USD + 10000 EUR at 1.1; GBP has no rate
      includedMinorUsd: 31000,
      byCurrency: { USD: 20000, EUR: 10000, GBP: 5000 },
      byHost: [
        {
          hostId: "host-a",
          currency: "USD",
          effectiveFrom: "2026-11-01",
          netMonthlyMinor: 20000,
          vatBps: 0,
          fxUsdMicros: 1_000_000,
          monthlyMicroUsd: 200_000_000,
          monthlyMinorUsd: 20000,
          missingRate: false,
        },
        {
          hostId: "host-b",
          currency: "EUR",
          effectiveFrom: "2026-01-01",
          netMonthlyMinor: 10000,
          vatBps: 0,
          fxUsdMicros: 1_100_000,
          monthlyMicroUsd: 110_000_000,
          monthlyMinorUsd: 11000,
          missingRate: false,
        },
        {
          hostId: "host-c",
          currency: "GBP",
          effectiveFrom: "2026-01-01",
          netMonthlyMinor: 5000,
          vatBps: 0,
          fxUsdMicros: null,
          monthlyMicroUsd: null,
          monthlyMinorUsd: null,
          missingRate: true,
        },
      ],
      missingRates: ["GBP"],
      missingRateHosts: ["host-c"],
      vatBps: 0,
      hostsPriced: 3,
      activeHosts: 3,
      unpricedHosts: ["host-d"],
    });
    expect(report.preview.netMinor).toBe(10899 - 2970 - 31000);
    expect(report.preview.poolMinor).toBe(0);

    const hermes = report.preview.byType.find((row) => row.agentType === "hermes");
    expect(hermes).toMatchObject({ activeHours: 8, people: 2, payingPeople: 1, inferenceRequests: 12, inferenceChargedMicroUsd: 900000, runEvents: 13 });

    const rpc = calls.find((call) => call.method === "rpc");
    expect(rpc).toMatchObject({ source: "hivra_usage_by_user_and_type", args: [{ p_from: "2026-11-01T00:00:00.000Z", p_to: "2026-12-01T00:00:00.000Z" }] });
    expect(calls).toContainEqual({ source: "hivra_host_costs", method: "lte", args: ["effective_from", "2026-11-30"] });
    expect(calls).toContainEqual({ source: "hermes_subscriptions", method: "lt", args: ["created_at", "2026-12-01T00:00:00.000Z"] });
  });

  it("gives each agent kind its part once servers are covered", async () => {
    const { db } = fakeDb(
      {
        hermes_subscriptions: [
          { user_id: "a", plan: "operator", stripe_subscription_id: "sub_1" },
          { user_id: "b", plan: "command", stripe_subscription_id: "sub_2" },
        ],
        hivra_host_costs: [{ host_id: "host-a", monthly_cost_minor: 899, currency: "USD", effective_from: "2026-01-01" }],
      },
      [
        { user_id: "a", agent_type: "hermes", agents: 1, active_hours: 4, inference_requests: 0, inference_charged_micro_usd: 0, inference_cost_micro_usd: 0, run_events: 1 },
        { user_id: "b", agent_type: "openclaw", agents: 1, active_hours: 1, inference_requests: 0, inference_charged_micro_usd: 0, inference_cost_micro_usd: 0, run_events: 1 },
      ],
    );

    const report = await loadUsageShareReport(db, november, plainInputs);

    expect(report.preview.netMinor).toBe(10000);
    expect(report.preview.poolMinor).toBe(1000);
    // The split follows what each person pays, then hours: b pays more, so OpenClaw gets more.
    expect(report.preview.byType.map((row) => [row.agentType, row.shareMinor])).toEqual([["openclaw", 908], ["hermes", 92]]);
  });

  it("reads past the first page", async () => {
    const subscriptions = Array.from({ length: 1001 }, (_, index) => ({ user_id: `u${index}`, plan: "operator", stripe_subscription_id: `sub_${index}` }));
    const { db, calls } = fakeDb({ hermes_subscriptions: subscriptions });

    const report = await loadUsageShareReport(db, november, plainInputs);

    expect(report.preview.payingPeople).toBe(1001);
    expect(calls.filter((call) => call.source === "hermes_subscriptions" && call.method === "range").map((call) => call.args)).toEqual([[0, 999], [1000, 1999]]);
  });

  it("still reports when the server list cannot be read, and fails loudly when usage cannot", async () => {
    const ok = fakeDb({ proxmox_hosts: new Error("permission denied") });
    const report = await loadUsageShareReport(ok.db, november, plainInputs);
    expect(report.serverCosts.activeHosts).toBeNull();
    expect(report.serverCosts.unpricedHosts).toEqual([]);

    const broken = fakeDb({ hermes_subscriptions: new Error("relation does not exist") });
    await expect(loadUsageShareReport(broken.db, november, plainInputs)).rejects.toThrow("subscriptions: relation does not exist");
  });
});
