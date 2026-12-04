import {
  SUBAGENT_COST_DEFAULTS,
  computeSubagentCost,
  formatSubagentSummary,
} from "../subagent-cost";
import { findBannedClaims } from "../copy-rules";

describe("computeSubagentCost", () => {
  test("default 4 subagents multiplies single-agent cost and includes MCP tax", () => {
    const result = computeSubagentCost(SUBAGENT_COST_DEFAULTS);
    expect(result.fanOutMultiplier).toBeGreaterThan(4);
    expect(result.mcpTaxCost).toBeGreaterThan(0);
    expect(result.runaway3hCost).toBeGreaterThan(result.totalRunCost);
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  test("stepping down subagents to Haiku 5.5 yields measurable savings", () => {
    const same = computeSubagentCost({ ...SUBAGENT_COST_DEFAULTS, subagentTier: "same" });
    const cheaper = computeSubagentCost({ ...SUBAGENT_COST_DEFAULTS, subagentTier: "cheaper" });
    expect(cheaper.totalRunCost).toBeLessThan(same.totalRunCost);
    expect(cheaper.stepDownSavings).toBeGreaterThan(0.5);
    expect(cheaper.verdict).toMatch(/Haiku 5\.5/i);
  });

  test("zero subagents yields multiplier near 1x", () => {
    const result = computeSubagentCost({ ...SUBAGENT_COST_DEFAULTS, subagents: 0 });
    expect(result.subagentsBaseCost).toBe(0);
    expect(result.fanOutMultiplier).toBeCloseTo(1, 2);
  });

  test("summary stays free of banned claims", () => {
    const result = computeSubagentCost(SUBAGENT_COST_DEFAULTS);
    const summary = formatSubagentSummary(
      SUBAGENT_COST_DEFAULTS,
      result,
      "https://hivra.cloud/tools/subagent-cost-simulator",
    );
    expect(summary).toContain("Subagent Fan-Out Cost Estimate");
    expect(findBannedClaims(summary)).toEqual([]);
  });
});
