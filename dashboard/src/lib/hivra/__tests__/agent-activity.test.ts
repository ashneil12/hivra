import { agentActivityPresentation } from "@/lib/hivra/agent-activity";

const freshLaunch = {
  activity: "provision" as const,
  provisioned_at: null,
  cpu: 2,
  ram: 4,
};

describe("agentActivityPresentation", () => {
  it("describes a fresh Ubuntu computer without inventing an attached agent", () => {
    const presentation = agentActivityPresentation({
      ...freshLaunch,
      type: "linux-desktop",
      computer_profile: "ubuntu-desktop",
    }, "Ubuntu Desktop");

    expect(presentation.body).toContain("open its desktop, terminal, and files");
    expect(presentation.body).toContain("No agent is attached");
    expect(presentation.body).not.toContain("open the agent");
    expect(presentation.body).not.toContain("takes a few minutes");
    expect(presentation.body).toContain("leave this page and return later");
  });

  it("describes a fresh headless Linux computer (ubuntu-server) without claiming a desktop", () => {
    for (const callerName of ["Linux computer", "Ubuntu Desktop"]) {
      const presentation = agentActivityPresentation({
        ...freshLaunch,
        cpu: 1,
        ram: 2,
        type: "linux-desktop",
        computer_profile: "ubuntu-server",
      }, callerName);

      expect(presentation.freshLaunch).toBe(true);
      expect(presentation.body).toContain("1 CPU / 2 GB Linux computer");
      expect(presentation.body).toContain("open its terminal and files");
      expect(presentation.body).toContain("No agent is attached");
      expect(presentation.body).toContain("leave this page and return later");
      expect(presentation.body).not.toMatch(/desktop/i);
      expect(presentation.body).not.toContain("open the agent");
    }
  });

  it("describes a fresh Linux sandbox (linux-terminal) without claiming desktop, terminal tab, or files", () => {
    for (const computerProfile of ["linux-terminal", null] as const) {
      const presentation = agentActivityPresentation({
        ...freshLaunch,
        cpu: 1,
        ram: 1,
        type: "linux-terminal",
        computer_profile: computerProfile,
      }, "Linux Sandbox");

      expect(presentation.body).toContain("1 CPU / 1 GB Linux sandbox");
      expect(presentation.body).toContain("run shell commands and manage it here");
      expect(presentation.body).toContain("No agent is attached");
      expect(presentation.body).not.toMatch(/desktop|open the agent/i);
    }
  });

  it("describes a fresh Windows computer without promising terminal or files tabs", () => {
    const presentation = agentActivityPresentation({
      ...freshLaunch,
      type: "linux-desktop",
      computer_profile: "windows",
    }, "Windows");

    expect(presentation.body).toContain("installing Windows");
    expect(presentation.body).toContain("open its desktop.");
    expect(presentation.body).not.toContain("terminal, and files");
    expect(presentation.body).toContain("No agent is attached");
  });

  it("fails closed to headless Linux computer copy for unknown computer profiles", () => {
    const presentation = agentActivityPresentation({
      ...freshLaunch,
      type: "linux-desktop",
      computer_profile: "plan9" as unknown as "ubuntu-server",
    }, "Ubuntu Desktop");

    expect(presentation.body).toContain("Linux computer");
    expect(presentation.body).toContain("open its terminal and files");
    expect(presentation.body).not.toMatch(/desktop/i);
  });

  it("keeps agent-specific setup guidance for a fresh Codex launch even when computer_profile is omitted", () => {
    for (const computerProfile of [null, undefined] as const) {
      const presentation = agentActivityPresentation({
        ...freshLaunch,
        type: "codex",
        computer_profile: computerProfile,
      }, "Codex");

      expect(presentation.body).toContain("open the agent");
      expect(presentation.body).toContain("connect any accounts it needs");
      expect(presentation.body).not.toContain("No agent is attached");
    }
  });
});
