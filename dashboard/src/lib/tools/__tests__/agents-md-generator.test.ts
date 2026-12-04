import {
  AGENTS_MD_DEFAULTS,
  buildAgentsMd,
  formatAgentsMdSummary,
} from "../agents-md-generator";
import { findBannedClaims } from "../copy-rules";

describe("buildAgentsMd", () => {
  test("default output builds AGENTS.md and a CLAUDE.md @AGENTS.md pointer", () => {
    const result = buildAgentsMd(AGENTS_MD_DEFAULTS);
    expect(result.primaryFilename).toBe("AGENTS.md");
    expect(result.primaryContent).toContain("npm test");
    expect(result.primaryContent).toContain("Unattended PR worker");
    expect(result.claudePointerContent).toContain("@AGENTS.md");
    expect(result.lineCount).toBeGreaterThan(20);
    expect(result.lineCount).toBeLessThan(80);
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  test("claude-md format outputs CLAUDE.md with no pointer file", () => {
    const result = buildAgentsMd({
      ...AGENTS_MD_DEFAULTS,
      format: "claude-md",
      stack: "python",
      mode: "interactive",
    });
    expect(result.primaryFilename).toBe("CLAUDE.md");
    expect(result.primaryContent).toContain("pytest");
    expect(result.claudePointerContent).toBeNull();
    expect(result.cta.href).toBe("/tools/claude-code-permissions-check");
  });

  test("custom command overrides replace stack defaults in output", () => {
    const result = buildAgentsMd(AGENTS_MD_DEFAULTS, {
      testCmd: "pnpm vitest run",
      lintCmd: "pnpm biome check",
    });
    expect(result.primaryContent).toContain("pnpm vitest run");
    expect(result.primaryContent).toContain("pnpm biome check");
  });

  test("summary stays free of banned claims", () => {
    const result = buildAgentsMd(AGENTS_MD_DEFAULTS);
    const summary = formatAgentsMdSummary(
      AGENTS_MD_DEFAULTS,
      result,
      "https://hivra.cloud/tools/agents-md-generator",
    );
    expect(summary).toContain("AGENTS.md template");
    expect(findBannedClaims(summary)).toEqual([]);
  });
});
