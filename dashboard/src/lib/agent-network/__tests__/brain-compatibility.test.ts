import {
  brainLinkRuntimeForType,
  brainSkillPathForRuntime,
  isSharedMemoryCompatibleType,
} from "../brain-compatibility";

describe("brain-compatibility", () => {
  it("allows compatible AI agent runtimes", () => {
    for (const type of [
      "claude-code",
      "codex",
      "hermes",
      "hermes-computer",
      "aeon",
      "openclaw",
      "agent-zero",
      "openbot",
      "nuphos",
      "deepseek-harness",
    ]) {
      expect(isSharedMemoryCompatibleType(type)).toBe(true);
    }
  });

  it("hides Shared Memory for incompatible catalog web apps, github-app, and computers", () => {
    for (const type of [
      "wordpress",
      "jellyfin",
      "n8n",
      "nextcloud",
      "gitea",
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
