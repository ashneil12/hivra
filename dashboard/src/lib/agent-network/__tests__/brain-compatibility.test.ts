import {
  brainLinkRuntimeForType,
  brainSkillPathForRuntime,
  classifySharedMemoryCompatibility,
  inferCatalogSharedMemoryCompatibility,
  isSharedMemoryCompatibleType,
} from "../brain-compatibility";

describe("brain-compatibility", () => {
  it("classifies built-in auto-seeded and compatible AI agent runtimes", () => {
    for (const type of ["claude-code", "codex", "hermes", "hermes-computer", "aeon"]) {
      const res = classifySharedMemoryCompatibility(type);
      expect(res.compatible).toBe(true);
      expect(res.mode).toBe("auto_seed");
      expect(res.runtime).not.toBeNull();
    }
    for (const type of ["openclaw", "agent-zero", "openbot", "nuphos", "deepseek-harness"]) {
      const res = classifySharedMemoryCompatibility(type);
      expect(res.compatible).toBe(true);
      expect(res.mode).toBe("compatible");
      expect(res.runtime).toBeNull();
    }
  });

  it("proactively detects compatible AI agents across curated and wave catalog manifests", () => {
    for (const id of [
      "opencode",
      "goose",
      "openhands",
      "aider",
      "nanobot",
      "zeroclaw",
      "anythingllm",
      "piclaw",
      "clodfarm",
      "hivekeep",
      "prism",
      "neoagent",
      "qwenpaw",
      "nextchat",
      "coderail",
    ]) {
      expect(isSharedMemoryCompatibleType(id)).toBe(true);
    }
  });

  it("hides Shared Memory for non-agent catalog apps, github-app, infrastructure, and computers", () => {
    for (const type of [
      "wordpress",
      "jellyfin",
      "n8n",
      "nextcloud",
      "gitea",
      "qdrant",
      "opengym",
      "kept",
      "aldine",
      "filecat",
      "mailcue",
      "feedkeeper",
      "metribee",
      "slopsearx",
      "github-app",
      "ubuntu-desktop",
      "ubuntu-server",
      "linux-desktop",
      "linux-terminal",
      "windows",
      "",
      null,
      undefined,
    ]) {
      expect(isSharedMemoryCompatibleType(type)).toBe(false);
    }
  });

  it("proactively classifies brand-new future catalog manifests without touching allowlists", () => {
    const futureCodingAgent = inferCatalogSharedMemoryCompatibility({
      id: "future-agent-x",
      name: "FutureAgentX",
      tagline: "Autonomous AI coding agent with terminal and repo tools",
      category: "agent",
      badge: "Coding Agent",
    });
    expect(futureCodingAgent.compatible).toBe(true);
    expect(futureCodingAgent.reason).toBe("catalog_inferred_agent");

    const futureRecipeApp = inferCatalogSharedMemoryCompatibility({
      id: "future-recipes",
      name: "RecipeVault",
      tagline: "Self-hosted family meal planner and recipe manager",
      category: "app",
      badge: "Self-Hosted",
    });
    expect(futureRecipeApp.compatible).toBe(false);

    const explicitOptOut = inferCatalogSharedMemoryCompatibility({
      id: "future-agent-isolated",
      name: "IsolatedAgent",
      tagline: "Autonomous AI coding agent",
      category: "agent",
      badge: "Coding Agent",
      sharedMemory: "none",
    });
    expect(explicitOptOut.compatible).toBe(false);
    expect(explicitOptOut.reason).toBe("manifest_explicit_none");

    const explicitOptIn = inferCatalogSharedMemoryCompatibility({
      id: "future-custom-tool",
      name: "CustomWorkspace",
      tagline: "Minimalist team workspace",
      category: "app",
      badge: "Self-Hosted",
      sharedMemory: "compatible",
    });
    expect(explicitOptIn.compatible).toBe(true);
    expect(explicitOptIn.reason).toBe("manifest_explicit_compatible");
  });

  it("maps auto-seeded runtimes and native SKILL.md paths accurately", () => {
    expect(brainLinkRuntimeForType("claude-code")).toBe("claude-code");
    expect(brainLinkRuntimeForType("codex")).toBe("codex");
    expect(brainLinkRuntimeForType("hermes")).toBe("hermes");
    expect(brainLinkRuntimeForType("hermes-computer")).toBe("hermes");
    expect(brainLinkRuntimeForType("aeon")).toBe("aeon");
    expect(brainLinkRuntimeForType("wordpress")).toBeNull();
    expect(brainLinkRuntimeForType("github-app")).toBeNull();

    expect(brainSkillPathForRuntime("claude-code")).toBe(
      ".claude/skills/hivra-shared-memory/SKILL.md",
    );
    expect(brainSkillPathForRuntime("codex")).toBe(
      ".agents/skills/hivra-shared-memory/SKILL.md",
    );
    expect(brainSkillPathForRuntime("hermes")).toBe(
      ".hermes/skills/hivra-shared-memory/SKILL.md",
    );
    expect(brainSkillPathForRuntime("aeon")).toBe(
      ".claude/skills/hivra-shared-memory/SKILL.md",
    );
  });
});
