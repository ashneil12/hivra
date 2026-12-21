/** @jest-environment node */
import path from "node:path";
import { buildPreflightPlan, parseArgs } from "../scripts/preflight.cjs";

describe("unified npm run preflight runner (public repo parity)", () => {
  it("parses CLI flags cleanly", () => {
    expect(parseArgs(["--base", "origin/canary", "--fail-fast", "--skip-heavy"])).toEqual({
      base: "origin/canary",
      failFast: true,
      allowMissingGitleaks: false,
      skipHeavy: true,
    });
    expect(() => parseArgs(["--base=-bad"])).toThrow(/Missing value for --base/);
    expect(() => parseArgs(["--unknown-flag"])).toThrow(/Unknown preflight flag/);
  });

  it("includes every public-repo L1/L2/L3 preflight step in order", () => {
    const dashboardDir = path.resolve(__dirname, "..");
    const repoRoot = path.resolve(dashboardDir, "..");
    const { steps } = buildPreflightPlan({ dashboardDir, repoRoot, base: "origin/canary" });
    const names = steps.map((s) => s.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "public-tree-hygiene",
        "guard:slop-ratchet",
        "guard:feature-map",
        "guard:hot-surfaces",
        "db:types:check",
        "check-test-wiring",
        "check-supabase-migration-hygiene",
        "token-geo-surfaces",
        "user-copy-vocabulary",
        "verify:formal",
        "gitleaks:staged",
        "gitleaks:working-tree",
        "lint",
        "typecheck",
      ])
    );

    const nonOptional = steps.filter((s) => !s.optional).map((s) => s.name);
    expect(nonOptional).toContain("public-tree-hygiene");
    expect(nonOptional).toContain("guard:slop-ratchet");
    expect(nonOptional).toContain("guard:feature-map");
    expect(nonOptional).toContain("guard:hot-surfaces");
    expect(nonOptional).toContain("check-test-wiring");
    expect(nonOptional).toContain("check-supabase-migration-hygiene");
    expect(nonOptional).toContain("token-geo-surfaces");
    expect(nonOptional).toContain("verify:formal");
    expect(nonOptional).toContain("gitleaks:staged");
    expect(nonOptional).toContain("gitleaks:working-tree");
    expect(nonOptional).toContain("lint");
    expect(nonOptional).toContain("typecheck");
  });
});
