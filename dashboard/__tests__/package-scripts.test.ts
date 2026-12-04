import pkg from "../package.json";

const scripts = pkg.scripts as Record<string, string | undefined>;

describe("package ops scripts", () => {
  it("does not expose commercial managed fleet-* ops scripts in the public core repo", () => {
    expect(scripts["ops:fleet-persistence"]).toBeUndefined();
    expect(scripts["ops:fix-config-path-sweep"]).toBeUndefined();
    expect(scripts["ops:webui:fleet-pull"]).toBeUndefined();
    expect(scripts["ops:webui:fleet-live-update"]).toBeUndefined();
  });

  it("runs production builds through stale Next dev lock recovery", () => {
    expect(scripts.build).toBe("node scripts/next-build-with-stale-lock-recovery.cjs");
  });

  it("runs only the post-quantum ssh2 patcher during install (no local git hook installer)", () => {
    expect(scripts.postinstall).toBe("node scripts/patch-ssh2-pq-kex.cjs");
    expect(scripts["setup:guardrails"]).toBeUndefined();
  });

  it("exposes the risk-based verification planner", () => {
    expect(scripts["verify:plan"]).toBe("node scripts/recommend-verification.cjs");
  });
});
