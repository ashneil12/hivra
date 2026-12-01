import { AGENT_PACKS, getAgentPack, isPackUnlockedForTier } from "../packs";

describe("AGENT_PACKS", () => {
  it("exposes curated Starter and Builder packs", () => {
    expect(AGENT_PACKS.length).toBeGreaterThanOrEqual(4);
    const brief = getAgentPack("daily-brief");
    const pr = getAgentPack("pr-watcher");
    expect(brief?.requiredTier).toBe("starter");
    expect(pr?.requiredTier).toBe("builder");
    expect(getAgentPack("nonexistent")).toBeNull();
  });

  it("enforces tier unlocks cleanly", () => {
    const brief = getAgentPack("daily-brief")!;
    const pr = getAgentPack("pr-watcher")!;
    expect(isPackUnlockedForTier(brief, null)).toBe(false);
    expect(isPackUnlockedForTier(brief, "starter")).toBe(true);
    expect(isPackUnlockedForTier(pr, "starter")).toBe(false);
    expect(isPackUnlockedForTier(pr, "builder")).toBe(true);
    expect(isPackUnlockedForTier(pr, "paid")).toBe(true);
  });
});
