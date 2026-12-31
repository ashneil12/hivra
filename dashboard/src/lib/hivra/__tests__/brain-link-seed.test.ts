import { spawnSync } from "node:child_process";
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

function runNodeProgramRaw(spec: {
  runtime: BrainLinkRuntime;
  op: "install" | "remove";
  homeDir: string;
  projectDir?: string;
  linkBinPath?: string;
}): { status: number | null; stdout: string; stderr: string } {
  const dir = tmpDir("brain-link-prog-");
  const progFile = path.join(dir, "prog.js");
  fs.writeFileSync(progFile, BRAIN_LINK_NODE_PROGRAM);
  const specB64 = buildBrainLinkConfigSpec(spec);
  try {
    const res = spawnSync(process.execPath, [progFile], {
      input: specB64,
      encoding: "utf8",
    });
    return {
      status: res.status,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runNodeProgram(spec: {
  runtime: BrainLinkRuntime;
  op: "install" | "remove";
  homeDir: string;
  projectDir?: string;
  linkBinPath?: string;
}): string {
  const res = runNodeProgramRaw(spec);
  if (res.status !== 0) {
    throw new Error(`brain-link node program exited ${res.status}: ${res.stderr}`);
  }
  return res.stdout;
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

  it("drops privileges via sudo -u bux, avoids chown -R, and runs init before mutating runtime config", () => {
    const script = buildBrainLinkSeedScript({
      runtime: "hermes",
      gatewayUrl: "https://canary.hermesos.cloud",
      orgId: "org_1",
      principalId: "princ_1",
      joinNonce: "nonce_abc",
      homeDir: "/home/bux",
    });

    expect(script).toContain("sudo -u bux");
    expect(script).not.toContain("chown -R");
    expect(script).toContain("hivra-agent-link not found on box");
    expect(script.indexOf("init --stdin-json")).toBeLessThan(script.indexOf('"$NODE" "$TMP"'));
  });

  it("fails closed without mutating hermes config.yaml when hivra-agent-link is missing", () => {
    const home = tmpDir("brain-link-missing-bin-");
    try {
      const hermesDir = path.join(home, ".hermes");
      fs.mkdirSync(hermesDir, { recursive: true });
      const cfgPath = path.join(hermesDir, "config.yaml");
      const original = "model:\n  default: deepseek-v4\n";
      fs.writeFileSync(cfgPath, original, { mode: 0o600 });

      const script = buildBrainLinkSeedScript({
        runtime: "hermes",
        gatewayUrl: "https://canary.hermesos.cloud",
        orgId: "org_1",
        principalId: "princ_1",
        homeDir: home,
        linkBinPath: "/nonexistent/hivra-agent-link-missing",
      });

      const res = spawnSync("/bin/bash", [], { input: script, encoding: "utf8" });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("hivra-agent-link not found on box");
      expect(fs.readFileSync(cfgPath, "utf8")).toBe(original);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses to write through a symlinked config.yaml without touching the symlink target", () => {
    const home = tmpDir("brain-link-symlink-");
    const targetDir = tmpDir("brain-link-target-");
    try {
      const targetFile = path.join(targetDir, "sensitive.yaml");
      fs.writeFileSync(targetFile, "untouched: true\n", { mode: 0o600 });
      fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
      fs.symlinkSync(targetFile, path.join(home, ".hermes", "config.yaml"));

      const res = runNodeProgramRaw({ runtime: "hermes", op: "install", homeDir: home });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/ELOOP|refusing to write unsafe target/);
      expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched: true\n");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("fails closed instead of wiping an unreadable config.yaml (mode 0000)", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const home = tmpDir("brain-link-unreadable-");
    const hermesDir = path.join(home, ".hermes");
    const cfgPath = path.join(hermesDir, "config.yaml");
    try {
      fs.mkdirSync(hermesDir, { recursive: true });
      fs.writeFileSync(cfgPath, "model:\n  default: keep-me\n", { mode: 0o000 });

      const res = runNodeProgramRaw({ runtime: "hermes", op: "install", homeDir: home });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/EACCES|EPERM/);

      fs.chmodSync(cfgPath, 0o600);
      expect(fs.readFileSync(cfgPath, "utf8")).toBe("model:\n  default: keep-me\n");
    } finally {
      try {
        fs.chmodSync(cfgPath, 0o600);
      } catch {}
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("merges into existing hermes mcp_servers (including 4-space indent, empty {}, CRLF, and idempotent re-install) and preserves permissions", () => {
    const home = tmpDir("brain-link-hermes-merge-");
    try {
      const hermesDir = path.join(home, ".hermes");
      fs.mkdirSync(hermesDir, { recursive: true });
      const cfgPath = path.join(hermesDir, "config.yaml");
      fs.writeFileSync(
        cfgPath,
        "model:\r\n  default: deepseek-v4\r\n\r\nmcp_servers:\r\n    keep_server:\r\n      command: \"keep-bin\"\r\n",
        { mode: 0o600 },
      );

      // Install twice to prove idempotency and 4-space indentation matching
      runNodeProgram({ runtime: "hermes", op: "install", homeDir: home });
      runNodeProgram({ runtime: "hermes", op: "install", homeDir: home });
      const installed = fs.readFileSync(cfgPath, "utf8");
      expect((installed.match(/^mcp_servers:/gm) || []).length).toBe(1);
      expect((installed.match(/# BEGIN HIVRA_SHARED_MEMORY/g) || []).length).toBe(1);
      expect(installed).toContain("    keep_server:");
      expect(installed).toContain(`    ${BRAIN_MCP_SERVER_NAME}:`);
      expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);
      expect(
        fs.statSync(path.join(home, ".hermes", "skills", "hivra-shared-memory", "SKILL.md")).mode & 0o777,
      ).toBe(0o644);

      runNodeProgram({ runtime: "hermes", op: "remove", homeDir: home });
      const removed = fs.readFileSync(cfgPath, "utf8");
      expect((removed.match(/^mcp_servers:/gm) || []).length).toBe(1);
      expect(removed).toContain("    keep_server:");
      expect(removed).not.toContain(BRAIN_MCP_SERVER_NAME);
      expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600);

      // Empty map form: mcp_servers: { }
      fs.writeFileSync(cfgPath, "mcp_servers: { }\n", { mode: 0o600 });
      runNodeProgram({ runtime: "hermes", op: "install", homeDir: home });
      const fromEmpty = fs.readFileSync(cfgPath, "utf8");
      expect((fromEmpty.match(/^mcp_servers:/gm) || []).length).toBe(1);
      expect(fromEmpty).toContain(`  ${BRAIN_MCP_SERVER_NAME}:`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("self-installs complete hivra-agent-link runtime (including peer-roster.mjs) and resolves absolute path across re-installs", () => {
    const home = tmpDir("brain-link-selfinstall-");
    try {
      const hermesDir = path.join(home, ".hermes");
      fs.mkdirSync(hermesDir, { recursive: true });
      const cfgPath = path.join(hermesDir, "config.yaml");
      fs.writeFileSync(cfgPath, "model:\n  default: deepseek-v4\n", { mode: 0o600 });

      const script = buildBrainLinkSeedScript({
        runtime: "hermes",
        gatewayUrl: "https://canary.hermesos.cloud",
        orgId: "org_1",
        principalId: "princ_1",
        homeDir: home,
      });

      // Run twice to prove both initial self-install and re-install keep the absolute binary path
      const firstRun = spawnSync("/bin/bash", [], { input: script, encoding: "utf8" });
      if (firstRun.status !== 0) {
        throw new Error(`first seed run failed (${firstRun.status}): ${firstRun.stderr}`);
      }
      const secondRun = spawnSync("/bin/bash", [], { input: script, encoding: "utf8" });
      if (secondRun.status !== 0) {
        throw new Error(`second seed run failed (${secondRun.status}): ${secondRun.stderr}`);
      }

      const expectedBin = path.join(home, ".local", "bin", "hivra-agent-link");
      expect(fs.existsSync(expectedBin)).toBe(true);
      expect(fs.existsSync(path.join(home, ".hivra", "brain-link", "runtime", "src", "peer-roster.mjs"))).toBe(true);
      expect(fs.existsSync(path.join(home, ".hivra", "brain-link", "runtime", "src", "local-fallback.mjs"))).toBe(true);
      const cfg = fs.readFileSync(cfgPath, "utf8");
      expect(cfg).toContain(`command: ${JSON.stringify(expectedBin)}`);
      // Verify the self-installed CLI loads cleanly (proves no ERR_MODULE_NOT_FOUND)
      const helpRes = spawnSync(process.execPath, [expectedBin, "--help"], { encoding: "utf8" });
      if (helpRes.status !== 0) {
        throw new Error(`self-installed CLI --help failed (${helpRes.status}): ${helpRes.stderr}`);
      }
      const memBin = path.join(home, ".local", "bin", "hivra-mem");
      const memHelpRes = spawnSync(process.execPath, [memBin, "--help"], { encoding: "utf8" });
      if (memHelpRes.status !== 0) {
        throw new Error(`self-installed hivra-mem --help failed (${memHelpRes.status}): ${memHelpRes.stderr}`);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
