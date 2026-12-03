import { AGENT_PACKS, getAgentPack, isPackUnlockedForTier } from "../packs";
import { AGENT_VIBES } from "../vibes";

describe("AGENT_PACKS", () => {
  it("exposes curated Starter and Builder packs with valid vibes and clean human copy", () => {
    expect(AGENT_PACKS.length).toBeGreaterThanOrEqual(4);
    const brief = getAgentPack("daily-brief");
    const pr = getAgentPack("pr-watcher");
    expect(brief?.requiredTier).toBe("starter");
    expect(pr?.requiredTier).toBe("builder");
    expect(getAgentPack("nonexistent")).toBeNull();

    for (const pack of AGENT_PACKS) {
      expect(AGENT_VIBES).toContain(pack.vibe);
      expect(pack.persona).not.toContain("—");
      expect(pack.persona.toLowerCase()).not.toContain("let's dive in");
      expect(pack.persona.toLowerCase()).not.toContain("seamless");
    }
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
