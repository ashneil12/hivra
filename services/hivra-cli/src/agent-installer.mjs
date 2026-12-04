import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_BIN_PATH = path.resolve(__dirname, "..", "bin", "hivra.mjs");
const REPO_SKILL_PATH = path.resolve(__dirname, "..", "..", "..", "skills", "hivra-hub", "SKILL.md");

export const DEFAULT_HUB_SKILL_MD = [
  "---",
  "name: hivra-hub",
  "description: Launch cloud sandboxes, manage isolated spare-laptop Hivra Hosts, transfer workspace files, run background jobs, discover local AI services, and run diagnostics via Hivra MCP and CLI.",
  "---",
  "",
  "# Hivra Computers, Cloud Sandboxes & Isolated Spare-Laptop Hosts",
  "",
  "You have the 27-tool **hivra** MCP server connected. Use it for cloud subagent sandboxes, isolated home/GPU laptops, and Fleet OS (Mutagen sync, private previews, pooled model gateway, encrypted secrets, network services & cloud overflow):",
  "",
  "1. Diagnostics & Fleet: call `hivra_doctor`, `hivra_list_computers`, or `hivra_list_hosts` (includes GPU, Ollama/LM Studio/vLLM models, and isolation mode).",
  "2. Cloud Sandboxes: call `hivra_launch_computer`, `hivra_exec_on_computer`, and `hivra_computer_lifecycle` (inspect/start/stop/resize/delete).",
  "3. Paired Home Hosts: call `hivra_exec_on_host`, `hivra_read_host_file`, `hivra_write_host_file`, `hivra_start_host_job`, `hivra_host_jobs`, `hivra_list_host_services`, and `hivra_capture_host_screen`.",
  "4. Fleet OS: call `hivra_manage_project_sync`, `hivra_manage_preview_links`, `hivra_fleet_models`, `hivra_manage_fleet_secrets`, and `hivra_dispatch_fleet_task`.",
  "5. Security & Governance: call `hivra_host_isolation_plan`, `hivra_update_host_policy`, `hivra_list_cli_keys`, `hivra_discover_lan_hosts`, and `hivra_pair_lan_host`.",
  "",
].join("\n");

export function defaultMcpServerEntry({ command, args, stateDir } = {}) {
  if (command) {
    return {
      command,
      args: Array.isArray(args) ? args : [],
    };
  }
  const hasLocalBin = fs.existsSync(PACKAGE_BIN_PATH);
  const resolvedCommand = hasLocalBin ? "node" : "npx";
  const resolvedArgs = hasLocalBin
    ? [PACKAGE_BIN_PATH, "mcp"]
    : ["-y", "@hivra/cli", "mcp"];
  if (stateDir) {
    resolvedArgs.push("--state-dir", stateDir);
  }
  return { command: resolvedCommand, args: resolvedArgs };
}

function resolveT3CodePaths(homeDir, platform, env) {
  const candidates = [];
  if (platform === "darwin") {
    candidates.push({
      detectDir: path.join(homeDir, "Library", "Application Support", "T3 Code"),
      configPath: path.join(homeDir, "Library", "Application Support", "T3 Code", "mcp.json"),
    });
  } else if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    candidates.push({
      detectDir: path.join(appData, "T3 Code"),
      configPath: path.join(appData, "T3 Code", "mcp.json"),
    });
  } else {
    candidates.push({
      detectDir: path.join(homeDir, ".config", "T3 Code"),
      configPath: path.join(homeDir, ".config", "T3 Code", "mcp.json"),
    });
  }
  candidates.push({
    detectDir: path.join(homeDir, ".t3"),
    configPath: path.join(homeDir, ".t3", "mcp.json"),
  });

  const existing = candidates.find(
    (c) => fs.existsSync(c.configPath) || fs.existsSync(c.detectDir),
  );
  return existing || candidates[candidates.length - 1];
}

export function getAgentDefinitions({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const t3 = resolveT3CodePaths(homeDir, platform, env);
  return [
    {
      id: "t3-code",
      name: "T3 Code",
      format: "json-mcpServers",
      detectPaths: [t3.configPath, t3.detectDir],
      configPath: t3.configPath,
    },
    {
      id: "claude-code",
      name: "Claude Code",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".claude.json"), path.join(homeDir, ".claude")],
      configPath: path.join(homeDir, ".claude.json"),
      skillPath: path.join(homeDir, ".claude", "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "codex",
      name: "Codex",
      format: "toml-codex",
      detectPaths: [path.join(homeDir, ".codex", "config.toml"), path.join(homeDir, ".codex")],
      configPath: path.join(homeDir, ".codex", "config.toml"),
    },
    {
      id: "cursor",
      name: "Cursor",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".cursor", "mcp.json"), path.join(homeDir, ".cursor")],
      configPath: path.join(homeDir, ".cursor", "mcp.json"),
    },
    {
      id: "windsurf",
      name: "Windsurf",
      format: "json-mcpServers",
      detectPaths: [
        path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"),
        path.join(homeDir, ".codeium", "windsurf"),
      ],
      configPath: path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"),
    },
    {
      id: "antigravity",
      name: "Antigravity",
      format: "json-mcpServers",
      detectPaths: [
        path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
        path.join(homeDir, ".gemini", "antigravity"),
      ],
      configPath: path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
    },
  ];
}

function isHivraConfiguredInJson(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return Boolean(parsed && typeof parsed === "object" && parsed.mcpServers && parsed.mcpServers.hivra);
  } catch {
    return false;
  }
}

function isHivraConfiguredInToml(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const text = fs.readFileSync(configPath, "utf8");
    return /^\[mcp_servers\.hivra\]\s*$/m.test(text);
  } catch {
    return false;
  }
}

export function detectCodingAgents(options = {}) {
  const defs = getAgentDefinitions(options);
  return defs.map((def) => {
    const detected = def.detectPaths.some((p) => fs.existsSync(p));
    const configured =
      def.format === "toml-codex"
        ? isHivraConfiguredInToml(def.configPath)
        : isHivraConfiguredInJson(def.configPath);
    return {
      id: def.id,
      name: def.name,
      detected,
      configured,
      configPath: def.configPath,
      skillPath: def.skillPath || null,
      format: def.format,
    };
  });
}

function upsertJsonMcpConfig(configPath, serverEntry, { dryRun = false } = {}) {
  let root = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Existing config at ${configPath} is not a JSON object.`);
      }
      root = parsed;
    }
  }
  const existingServers =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? root.mcpServers
      : {};
  const nextRoot = {
    ...root,
    mcpServers: {
      ...existingServers,
      hivra: serverEntry,
    },
  };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(nextRoot, null, 2)}\n`, "utf8");
  }
  return { configPath, changed: true };
}

function removeJsonMcpConfig(configPath, { dryRun = false } = {}) {
  if (!fs.existsSync(configPath)) return { configPath, removed: false };
  const raw = fs.readFileSync(configPath, "utf8").trim();
  if (!raw) return { configPath, removed: false };
  const parsed = JSON.parse(raw);
  if (!parsed?.mcpServers || !Object.prototype.hasOwnProperty.call(parsed.mcpServers, "hivra")) {
    return { configPath, removed: false };
  }
  delete parsed.mcpServers.hivra;
  if (!dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  return { configPath, removed: true };
}

function escapeTomlString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatCodexTomlBlock(serverEntry) {
  const argsList = serverEntry.args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  return [
    "[mcp_servers.hivra]",
    `command = "${escapeTomlString(serverEntry.command)}"`,
    `args = [${argsList}]`,
  ].join("\n");
}

function stripTomlSection(text, sectionHeader) {
  const lines = text.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      skipping = trimmed === sectionHeader;
    }
    if (!skipping) kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }
  return kept.join("\n");
}

function upsertCodexTomlConfig(configPath, serverEntry, { dryRun = false } = {}) {
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const stripped = stripTomlSection(existing, "[mcp_servers.hivra]");
  const block = formatCodexTomlBlock(serverEntry);
  const nextText = stripped ? `${stripped}\n\n${block}\n` : `${block}\n`;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, nextText, "utf8");
  }
  return { configPath, changed: true };
}

function removeCodexTomlConfig(configPath, { dryRun = false } = {}) {
  if (!fs.existsSync(configPath)) return { configPath, removed: false };
  const existing = fs.readFileSync(configPath, "utf8");
  if (!/^\[mcp_servers\.hivra\]\s*$/m.test(existing)) {
    return { configPath, removed: false };
  }
  const stripped = stripTomlSection(existing, "[mcp_servers.hivra]");
  if (!dryRun) {
    fs.writeFileSync(configPath, stripped ? `${stripped}\n` : "", "utf8");
  }
  return { configPath, removed: true };
}

function loadSkillContent() {
  try {
    if (fs.existsSync(REPO_SKILL_PATH)) {
      return fs.readFileSync(REPO_SKILL_PATH, "utf8");
    }
  } catch {
    // Fallback to bundled minimal skill instructions.
  }
  return DEFAULT_HUB_SKILL_MD;
}

export function installHivraForAgents({
  agents = null,
  customConfigPath = null,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  command,
  args,
  stateDir,
  dryRun = false,
} = {}) {
  const serverEntry = defaultMcpServerEntry({ command, args, stateDir });
  const detected = detectCodingAgents({ homeDir, platform, env });

  const requestedIds = Array.isArray(agents) && agents.length > 0
    ? new Set(agents.map((a) => String(a).trim().toLowerCase()))
    : null;
  const installAll = requestedIds?.has("all") ?? false;

  const targets = detected.filter((agent) => {
    if (installAll) return true;
    if (requestedIds) return requestedIds.has(agent.id);
    return agent.detected;
  });

  const installed = [];
  const skipped = [];
  const errors = [];

  for (const agent of targets) {
    try {
      if (agent.format === "toml-codex") {
        upsertCodexTomlConfig(agent.configPath, serverEntry, { dryRun });
      } else {
        upsertJsonMcpConfig(agent.configPath, serverEntry, { dryRun });
      }
      if (agent.skillPath && !dryRun) {
        fs.mkdirSync(path.dirname(agent.skillPath), { recursive: true });
        fs.writeFileSync(agent.skillPath, loadSkillContent(), "utf8");
      }
      installed.push({
        id: agent.id,
        name: agent.name,
        configPath: agent.configPath,
        skillPath: agent.skillPath,
      });
    } catch (error) {
      errors.push({
        id: agent.id,
        name: agent.name,
        configPath: agent.configPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const agent of detected) {
    if (!targets.some((t) => t.id === agent.id)) {
      skipped.push({ id: agent.id, name: agent.name, reason: "not_detected" });
    }
  }

  if (customConfigPath) {
    const resolvedCustom = path.resolve(customConfigPath);
    try {
      upsertJsonMcpConfig(resolvedCustom, serverEntry, { dryRun });
      installed.push({
        id: "custom",
        name: "Custom MCP config",
        configPath: resolvedCustom,
        skillPath: null,
      });
    } catch (error) {
      errors.push({
        id: "custom",
        name: "Custom MCP config",
        configPath: resolvedCustom,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const universalSkillPath = path.join(homeDir, ".agents", "skills", "hivra-hub", "SKILL.md");
  if (!dryRun) {
    fs.mkdirSync(path.dirname(universalSkillPath), { recursive: true });
    fs.writeFileSync(universalSkillPath, loadSkillContent(), "utf8");
  }

  return {
    ok: errors.length === 0,
    dryRun,
    serverEntry,
    installed,
    skipped,
    errors,
    universalSkillPath,
  };
}

export function uninstallHivraForAgents({
  agents = null,
  customConfigPath = null,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  dryRun = false,
} = {}) {
  const detected = detectCodingAgents({ homeDir, platform, env });
  const requestedIds = Array.isArray(agents) && agents.length > 0
    ? new Set(agents.map((a) => String(a).trim().toLowerCase()))
    : null;

  const targets = requestedIds && !requestedIds.has("all")
    ? detected.filter((a) => requestedIds.has(a.id))
    : detected;

  const removed = [];
  for (const agent of targets) {
    const res =
      agent.format === "toml-codex"
        ? removeCodexTomlConfig(agent.configPath, { dryRun })
        : removeJsonMcpConfig(agent.configPath, { dryRun });
    if (res.removed) {
      removed.push({ id: agent.id, name: agent.name, configPath: agent.configPath });
    }
  }

  if (customConfigPath) {
    const resolvedCustom = path.resolve(customConfigPath);
    const res = removeJsonMcpConfig(resolvedCustom, { dryRun });
    if (res.removed) {
      removed.push({ id: "custom", name: "Custom MCP config", configPath: resolvedCustom });
    }
  }

  return { ok: true, dryRun, removed };
}
