import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  BRAIN_LINK_NODE_PROGRAM,
  BRAIN_MCP_SERVER_NAME,
  buildBrainLinkConfigSpec,
  buildBrainLinkSeedScript,
  buildBrainMcpConfigForRuntime,
  type BrainLinkRuntime,
} from "@/lib/hivra/brain-link-seed";

const SECRET_SENTINELS = [
  "join-nonce-super-secret-9999",
  "hvra_brain_v1",
  "BEGIN PRIVATE KEY",
  "Bearer ",
  "org_secret_123",
  "princ_secret_456",
  "https://canary.hermesos.cloud",
];

function tmpDir(prefix = "brain-link-seed-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeProgram(spec: {
  runtime: BrainLinkRuntime;
  op: "install" | "remove";
  homeDir: string;
  projectDir?: string;
  linkBinPath?: string;
}): string {
  const dir = tmpDir("brain-link-prog-");
  const progFile = path.join(dir, "prog.js");
  fs.writeFileSync(progFile, BRAIN_LINK_NODE_PROGRAM);
  const specB64 = buildBrainLinkConfigSpec(spec);
  try {
    return execFileSync(process.execPath, [progFile], { input: specB64 }).toString("utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertZeroSecrets(text: string) {
  for (const sentinel of SECRET_SENTINELS) {
    expect(text).not.toContain(sentinel);
  }
  expect(text).not.toMatch(/authorization/i);
  expect(text).not.toMatch(/token/i);
  expect(text).not.toMatch(/nonce/i);
  expect(text).not.toMatch(/private[_-]?key/i);
}

describe("brain-link-seed — buildBrainMcpConfigForRuntime", () => {
  const runtimes: BrainLinkRuntime[] = ["claude-code", "codex", "hermes", "aeon"];

  it.each(runtimes)("returns zero-secret stdio config for %s", (runtime) => {
    const cfg = buildBrainMcpConfigForRuntime(runtime, "/usr/local/bin/hivra-agent-link");
    expect(cfg.serverName).toBe(BRAIN_MCP_SERVER_NAME);
    expect(cfg.mcpEntry.command).toBe("/usr/local/bin/hivra-agent-link");
    expect(cfg.mcpEntry.args).toEqual(["mcp"]);
    expect((cfg.mcpEntry as Record<string, unknown>).env).toBeUndefined();
    expect((cfg.mcpEntry as Record<string, unknown>).headers).toBeUndefined();
    assertZeroSecrets(JSON.stringify(cfg));
  });

  it("includes SessionStart hook snippet for claude-code", () => {
    const cfg = buildBrainMcpConfigForRuntime("claude-code");
    expect(cfg.settingsPath).toBe("~/.claude/settings.json");
    expect(cfg.sessionStartHook).toEqual({
      matcher: "",
      hooks: [
        {
          type: "command",
          command: "hivra-agent-link hook session-start",
          timeout: 3,
        },
      ],
    });
  });
});

describe("brain-link-seed — box node program execution", () => {
  it("installs and removes claude-code (~/.claude.json + ~/.claude/settings.json) with zero secrets", () => {
    const home = tmpDir();
    try {
      fs.writeFileSync(
        path.join(home, ".claude.json"),
        JSON.stringify({ oauthAccount: { email: "a@b.c" }, mcpServers: { keep: { command: "x" } } }),
      );
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo hi" }] }],
          },
        }),
      );

      const out = runNodeProgram({ runtime: "claude-code", op: "install", homeDir: home });
      expect(out).toMatch(/HIVRA_BRAIN_LINK_OK/);

      const claudeRaw = fs.readFileSync(path.join(home, ".claude.json"), "utf8");
      const settingsRaw = fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8");
      assertZeroSecrets(claudeRaw);
      assertZeroSecrets(settingsRaw);

      const claude = JSON.parse(claudeRaw);
      expect(claude.oauthAccount).toEqual({ email: "a@b.c" });
      expect(claude.mcpServers.keep).toEqual({ command: "x" });
      expect(claude.mcpServers[BRAIN_MCP_SERVER_NAME]).toEqual({
        type: "stdio",
        command: "hivra-agent-link",
        args: ["mcp"],
      });

      const settings = JSON.parse(settingsRaw);
      expect(settings.hooks.SessionStart).toHaveLength(2);
      expect(settings.hooks.SessionStart[1].hooks[0].command).toBe(
        "hivra-agent-link hook session-start",
      );

      // Idempotent re-install should not duplicate hook
      runNodeProgram({ runtime: "claude-code", op: "install", homeDir: home });
      const settingsAfterReinstall = JSON.parse(
        fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"),
      );
      expect(settingsAfterReinstall.hooks.SessionStart).toHaveLength(2);

      // Remove cleans up only hivra_shared_memory + its hook
      runNodeProgram({ runtime: "claude-code", op: "remove", homeDir: home });
      const claudeAfterRemove = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
      expect(claudeAfterRemove.mcpServers[BRAIN_MCP_SERVER_NAME]).toBeUndefined();
      expect(claudeAfterRemove.mcpServers.keep).toEqual({ command: "x" });

      const settingsAfterRemove = JSON.parse(
        fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"),
      );
      expect(settingsAfterRemove.hooks.SessionStart).toHaveLength(1);
      expect(settingsAfterRemove.hooks.SessionStart[0].hooks[0].command).toBe("echo hi");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("installs and removes codex (~/.codex/config.toml) with zero secrets", () => {
    const home = tmpDir();
    try {
      fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".codex", "config.toml"),
        '[mcp_servers.other]\ncommand = "npx"\nargs = ["-y", "other"]\n',
      );

      const out = runNodeProgram({ runtime: "codex", op: "install", homeDir: home });
      expect(out).toMatch(/HIVRA_BRAIN_LINK_OK/);

      const raw = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      assertZeroSecrets(raw);
      expect(raw).toContain(`[mcp_servers.${BRAIN_MCP_SERVER_NAME}]`);
      expect(raw).toContain('command = "hivra-agent-link"');
      expect(raw).toContain('args = ["mcp"]');
      expect(raw).toContain("[mcp_servers.other]");
      expect(raw).not.toContain(".env]");

      runNodeProgram({ runtime: "codex", op: "remove", homeDir: home });
      const afterRemove = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      expect(afterRemove).not.toContain(BRAIN_MCP_SERVER_NAME);
      expect(afterRemove).toContain("[mcp_servers.other]");
      expect(
        fs.existsSync(path.join(home, ".agents", "skills", "hivra-shared-memory", "SKILL.md")),
      ).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("writes the optimized Hivra Shared Memory SKILL.md into each runtime's native skills dir on install", () => {
    const home = tmpDir();
    try {
      runNodeProgram({ runtime: "claude-code", op: "install", homeDir: home });
      const claudeSkill = fs.readFileSync(
        path.join(home, ".claude", "skills", "hivra-shared-memory", "SKILL.md"),
        "utf8",
      );
      expect(claudeSkill).toContain("name: hivra-shared-memory");
      expect(claudeSkill).toContain("memory_brief");
      expect(claudeSkill).toContain("memory_zoom");
      expect(claudeSkill).toContain("memory_propose_lesson");

      runNodeProgram({ runtime: "codex", op: "install", homeDir: home });
      const codexSkill = fs.readFileSync(
        path.join(home, ".agents", "skills", "hivra-shared-memory", "SKILL.md"),
        "utf8",
      );
      expect(codexSkill).toContain("name: hivra-shared-memory");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("installs and removes hermes (~/.hermes/config.yaml) with zero secrets", () => {
    const home = tmpDir();
    try {
      fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
      fs.writeFileSync(path.join(home, ".hermes", "config.yaml"), "model: claude-sonnet\n");

      const out = runNodeProgram({ runtime: "hermes", op: "install", homeDir: home });
      expect(out).toMatch(/HIVRA_BRAIN_LINK_OK/);

      const raw = fs.readFileSync(path.join(home, ".hermes", "config.yaml"), "utf8");
      assertZeroSecrets(raw);
      expect(raw).toContain("model: claude-sonnet");
      expect(raw).toContain(`${BRAIN_MCP_SERVER_NAME}:`);
      expect(raw).toContain('command: "hivra-agent-link"');

      runNodeProgram({ runtime: "hermes", op: "remove", homeDir: home });
      const afterRemove = fs.readFileSync(path.join(home, ".hermes", "config.yaml"), "utf8");
      expect(afterRemove).toContain("model: claude-sonnet");
      expect(afterRemove).not.toContain(BRAIN_MCP_SERVER_NAME);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps Aeon's git-tracked .mcp.json strictly secret-free", () => {
    const home = tmpDir();
    const projectDir = path.join(home, "workspace");
    fs.mkdirSync(projectDir, { recursive: true });
    try {
      fs.writeFileSync(
        path.join(projectDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "docs-mcp", args: [] } } }),
      );

      const out = runNodeProgram({
        runtime: "aeon",
        op: "install",
        homeDir: home,
        projectDir,
      });
      expect(out).toMatch(/HIVRA_BRAIN_LINK_OK/);

      const raw = fs.readFileSync(path.join(projectDir, ".mcp.json"), "utf8");
      assertZeroSecrets(raw);
      const parsed = JSON.parse(raw);
      expect(parsed.mcpServers.docs).toEqual({ type: "stdio", command: "docs-mcp", args: [] });
      expect(parsed.mcpServers[BRAIN_MCP_SERVER_NAME]).toEqual({
        type: "stdio",
        command: "hivra-agent-link",
        args: ["mcp"],
      });
      expect(parsed.mcpServers[BRAIN_MCP_SERVER_NAME].env).toBeUndefined();
      expect(parsed.mcpServers[BRAIN_MCP_SERVER_NAME].headers).toBeUndefined();

      runNodeProgram({ runtime: "aeon", op: "remove", homeDir: home, projectDir });
      const afterRemove = JSON.parse(fs.readFileSync(path.join(projectDir, ".mcp.json"), "utf8"));
      expect(afterRemove.mcpServers[BRAIN_MCP_SERVER_NAME]).toBeUndefined();
      expect(afterRemove.mcpServers.docs).toBeDefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("brain-link-seed — buildBrainLinkSeedScript", () => {
  it("uses base64-stdin and never places the join nonce in the MCP config spec", () => {
    const nonce = "join-nonce-super-secret-9999";
    const script = buildBrainLinkSeedScript({
      runtime: "aeon",
      gatewayUrl: "https://canary.hermesos.cloud",
      orgId: "org_secret_123",
      principalId: "princ_secret_456",
      joinNonce: nonce,
      homeDir: "/home/bux",
      projectDir: "/home/bux/project",
    });

    // Must not interpolate the raw nonce in argv or shell flags
    expect(script).not.toContain(`--nonce ${nonce}`);
    expect(script).not.toContain(nonce);
    expect(script).toContain("init --stdin-json");

    // Extract the config spec piped to the node program and verify it holds zero secrets
    const configSpecB64 = buildBrainLinkConfigSpec({
      runtime: "aeon",
      op: "install",
      homeDir: "/home/bux",
      projectDir: "/home/bux/project",
    });
    const decodedConfigSpec = Buffer.from(configSpecB64, "base64").toString("utf8");
    assertZeroSecrets(decodedConfigSpec);
    expect(script).toContain(configSpecB64);
  });

  it("removes runtime config and local config.json on op=remove", () => {
    const script = buildBrainLinkSeedScript({
      runtime: "claude-code",
      gatewayUrl: "https://canary.hermesos.cloud",
      orgId: "org_1",
      principalId: "princ_1",
      op: "remove",
    });
    expect(script).not.toContain("init --stdin-json");
    expect(script).toContain('rm -f "$TARGET_HOME/.hivra/brain-link/config.json"');
  });

  it("installs and cleanly removes all 4 Claude Code lifecycle hooks and Codex notify hook", () => {
    const home = tmpDir("brain-link-hooks-");
    try {
      runNodeProgram({ runtime: "claude-code", op: "install", homeDir: home, linkBinPath: "/usr/local/bin/hivra-agent-link" });
      const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
      expect(settings.hooks.SessionStart).toHaveLength(1);
      expect(settings.hooks.Stop).toHaveLength(1);
      expect(settings.hooks.PreCompact).toHaveLength(1);
      expect(settings.hooks.SessionEnd).toHaveLength(1);
      assertZeroSecrets(JSON.stringify(settings));

      runNodeProgram({ runtime: "claude-code", op: "remove", homeDir: home });
      const afterClaude = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
      expect(afterClaude.hooks.SessionStart).toBeUndefined();
      expect(afterClaude.hooks.Stop).toBeUndefined();
      expect(afterClaude.hooks.PreCompact).toBeUndefined();
      expect(afterClaude.hooks.SessionEnd).toBeUndefined();

      runNodeProgram({ runtime: "codex", op: "install", homeDir: home, linkBinPath: "/usr/local/bin/hivra-agent-link" });
      const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      expect(codexToml).toContain('notify = ["/usr/local/bin/hivra-agent-link", "hook", "codex-notify"]');
      assertZeroSecrets(codexToml);

      runNodeProgram({ runtime: "codex", op: "remove", homeDir: home });
      const afterCodex = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
      expect(afterCodex).not.toContain("codex-notify");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
