import {
  PREFLIGHT_DEFAULTS,
  PREFLIGHT_SAMPLE_REPORTS,
  buildPreflightScript,
  decodePreflightReport,
  formatPreflightSummary,
} from "../agent-preflight";
import { findBannedClaims } from "../copy-rules";

describe("agent-preflight", () => {
  test("buildPreflightScript is strictly read-only and never cats .env", () => {
    const script = buildPreflightScript("https://hivra.cloud");
    expect(script).toContain("#!/usr/bin/env bash");
    expect(script).toContain('"envWorldReadable"');
    expect(script).not.toMatch(/cat\s+\.env/i);
  });

  test("decodes low-ram container with blockers and valid CTA", () => {
    const json = JSON.stringify(PREFLIGHT_SAMPLE_REPORTS["low-ram-container"].report);
    const result = decodePreflightReport(json, "both", "unattended");
    expect(result.validJson).toBe(true);
    expect(result.blockers).toBeGreaterThanOrEqual(3);
    expect(result.score).toBeLessThan(50);
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  test("clean laptop report for interactive mode scores 100", () => {
    const json = JSON.stringify(PREFLIGHT_SAMPLE_REPORTS["laptop-ready"].report);
    const result = decodePreflightReport(json, "both", "interactive");
    expect(result.score).toBe(100);
    expect(result.blockers).toBe(0);
    expect(result.cta.href).toBe("/tools/headless-agent-daemon-builder");
  });

  test("invalid JSON returns clean blocker instead of throwing", () => {
    const result = decodePreflightReport("{not-json", "both", "unattended");
    expect(result.validJson).toBe(false);
    expect(result.blockers).toBe(1);
    const summary = formatPreflightSummary(
      PREFLIGHT_DEFAULTS,
      result,
      "https://hivra.cloud/tools/agent-preflight",
    );
    expect(findBannedClaims(summary)).toEqual([]);
  });
});
