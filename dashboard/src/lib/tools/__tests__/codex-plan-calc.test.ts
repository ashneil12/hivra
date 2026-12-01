import {
  CODEX_PLAN_DEFAULTS,
  computeCodexPlanResult,
  formatCodexSummary,
  type CodexPlanInput,
} from "../codex-plan-calc";
import { findBannedClaims } from "../copy-rules";

describe("codex-plan-calc", () => {
  it("recommends Plus for steady CLI and IDE work with unknown Plus limits", () => {
    const result = computeCodexPlanResult(CODEX_PLAN_DEFAULTS);
    expect(result.recommended).toBe("plus");
    expect(result.recommendedPrice).toBe("$20/mo");
    expect(result.rows).toHaveLength(7);
    expect(result.cta.href).toBe("/sign-up?agentType=codex");
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  it("recommends API key for CI and scripted codex exec", () => {
    const input: CodexPlanInput = { ...CODEX_PLAN_DEFAULTS, surface: "ci-scripted" };
    const result = computeCodexPlanResult(input);
    expect(result.recommended).toBe("api");
    expect(result.verdict).toMatch(/API key/i);
    expect(findBannedClaims(result.verdict)).toEqual([]);
  });

  it("recommends Pro 500 when Astra Ultrafast is required", () => {
    const input: CodexPlanInput = { ...CODEX_PLAN_DEFAULTS, speed: "ultrafast" };
    const result = computeCodexPlanResult(input);
    expect(result.recommended).toBe("pro500");
    expect(result.recommendedPrice).toBe("$500/mo");
    expect(findBannedClaims(result.verdict)).toEqual([]);
  });

  it("recommends Free/Go with soft CTA for light desktop-only tasks", () => {
    const input: CodexPlanInput = {
      surface: "desktop-only",
      cadence: "light",
      plusStops: "unknown",
      speed: "standard",
    };
    const result = computeCodexPlanResult(input);
    expect(result.recommended).toBe("free");
    expect(result.cta.tone).toBe("soft");
    expect(result.cta.href).toBeUndefined();
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  it("recommends Pro 100 and Pro 200 when Plus stops you most days", () => {
    const steady = computeCodexPlanResult({ ...CODEX_PLAN_DEFAULTS, plusStops: "most-days", cadence: "steady" });
    expect(steady.recommended).toBe("pro100");
    const heavy = computeCodexPlanResult({ ...CODEX_PLAN_DEFAULTS, plusStops: "most-days", cadence: "heavy" });
    expect(heavy.recommended).toBe("pro200");
  });

  it("never claims Telegram for Codex and emits clean Markdown summary", () => {
    const result = computeCodexPlanResult(CODEX_PLAN_DEFAULTS);
    expect(result.cta.body).not.toMatch(/telegram/i);
    const summary = formatCodexSummary(CODEX_PLAN_DEFAULTS, result, "https://hivra.cloud/tools/codex-pricing-calculator");
    expect(summary).toContain("Codex plan pick: Plus ($20/mo)");
    expect(summary).toContain("https://hivra.cloud/tools/codex-pricing-calculator");
  });
});
