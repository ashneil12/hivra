import {
  CACHE_AUDIT_PRESET_TEXT,
  PROMPT_CACHE_DEFAULTS,
  auditPromptCache,
  formatPromptCacheSummary,
} from "../prompt-cache-audit";
import { findBannedClaims } from "../copy-rules";

describe("auditPromptCache", () => {
  test("detects early timestamp and UUID busting cache and moves them to footer", () => {
    const result = auditPromptCache(
      PROMPT_CACHE_DEFAULTS,
      CACHE_AUDIT_PRESET_TEXT["busted-timestamp"].text,
    );
    expect(result.cacheSafePct).toBeLessThan(10);
    expect(result.dynamicLineCount).toBe(2);
    expect(result.findings[0].severity).toBe("high");
    expect(result.reorderedPrompt).toContain("## Runtime context (append last)");
    expect(result.reorderedPrompt.indexOf("# Repository Coding Agent Rules")).toBeLessThan(
      result.reorderedPrompt.indexOf("Current time:"),
    );
    expect(findBannedClaims(result.verdict)).toEqual([]);
  });

  test("clean preset scores high cache-safe prefix with ok finding", () => {
    const result = auditPromptCache(
      { ...PROMPT_CACHE_DEFAULTS, preset: "clean-cached" },
      CACHE_AUDIT_PRESET_TEXT["clean-cached"].text,
    );
    expect(result.cacheSafePct).toBeGreaterThanOrEqual(80);
    expect(result.findings[0].severity).toBe("ok");
  });

  test("summary stays free of banned claims", () => {
    const result = auditPromptCache(
      PROMPT_CACHE_DEFAULTS,
      CACHE_AUDIT_PRESET_TEXT["busted-timestamp"].text,
    );
    const summary = formatPromptCacheSummary(
      PROMPT_CACHE_DEFAULTS,
      result,
      "https://hivra.cloud/tools/prompt-cache-auditor",
    );
    expect(summary).toContain("Prompt-Cache Prefix Audit");
    expect(findBannedClaims(summary)).toEqual([]);
  });
});
