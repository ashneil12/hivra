import {
  MAC_MINI_DEFAULTS,
  computeMacMiniCost,
  formatMacMiniSummary,
} from "../mac-mini-cost";
import { findBannedClaims } from "../copy-rules";

describe("computeMacMiniCost", () => {
  test("default M4 16 GB over 24 months vs Hivra $9.99 favors cloud with clear break-even", () => {
    const result = computeMacMiniCost(MAC_MINI_DEFAULTS);
    expect(result.winner).toBe("cloud");
    expect(result.macUpfront).toBe(599);
    expect(result.cloudTotal).toBeCloseTo(239.76, 2);
    expect(result.macTotal).toBeGreaterThan(620);
    expect(result.breakEvenMonths).toBeGreaterThan(60);
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  test("already-owned Mac mini over 24 months beats cloud on dollars", () => {
    const result = computeMacMiniCost({
      ...MAC_MINI_DEFAULTS,
      model: "owned",
    });
    expect(result.winner).toBe("mac");
    expect(result.macUpfront).toBe(0);
    expect(result.breakEvenMonths).toBe(0);
    expect(result.verdict).toMatch(/already own/i);
    expect(result.cta.body).toMatch(/Linux computers only/i);
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  test("M4 16 GB over 36 months vs Hivra $19.99 breaks even inside 36 months and wins for Mac mini", () => {
    const result = computeMacMiniCost({
      ...MAC_MINI_DEFAULTS,
      model: "m4-16",
      horizonMonths: 36,
      cloudTier: "hivra-8gb",
    });
    expect(result.winner).toBe("mac");
    expect(result.breakEvenMonths).toBeLessThanOrEqual(36);
    expect(result.macTotal).toBeLessThan(result.cloudTotal);
  });

  test("high remote monthly add-on exceeding cloud monthly never breaks even", () => {
    const result = computeMacMiniCost({
      ...MAC_MINI_DEFAULTS,
      remoteMonthlyUsd: 15,
    });
    expect(result.winner).toBe("cloud");
    expect(result.breakEvenMonths).toBeNull();
  });

  test("summary text includes totals, break-even, verdict, and URL", () => {
    const result = computeMacMiniCost(MAC_MINI_DEFAULTS);
    const summary = formatMacMiniSummary(
      MAC_MINI_DEFAULTS,
      result,
      "https://hivra.cloud/tools/mac-mini-vs-cloud-cost",
    );
    expect(summary).toContain("Mac mini M4 (16 GB)");
    expect(summary).toContain("Hivra $9.99 plan");
    expect(summary).toContain("Break-even:");
    expect(summary).toContain("https://hivra.cloud/tools/mac-mini-vs-cloud-cost");
    expect(findBannedClaims(summary)).toEqual([]);
  });
});
