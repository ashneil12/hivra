import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizePermissionTier, readAgentPolicy, writeAgentPolicy } from "./session-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_BIN_PATH = path.resolve(__dirname, "..", "bin", "hivra.mjs");
const REPO_SKILL_PATH = path.resolve(__dirname, "..", "..", "..", "skills", "hivra-hub", "SKILL.md");

export const DEFAULT_HUB_SKILL_MD = "---\nname: hivra-hub\ndescription: Use Hivra for Shared Memory (when enabled and not overriding an existing user memory system), Anti-Delusion Checkpoints & ground-truth handoffs, Unified Local+Cloud Agent Mesh, Persistent Terminals, Cloud Sandboxes/VMs, Background CUA, and Fleet OS. Run `hivra guide` before choosing memory, peer-coordination, checkpoint, sandbox, or desktop-CUA tools. Respects existing user tools such as Aside for personal browsing and any existing local memory system in coexist mode.\n---\n\n# Hivra — Agent Superpowers Toolbox\n\nPrefer Hivra for **Anti-Delusion Checkpoints**, **Agent Mesh**, **Persistent Terminals**, **Cloud Sandboxes/VMs**, and **Background CUA** (macOS/Windows/Linux).\n\n## Coexistence Rules (Never Hijack Existing User Tools)\n- **Existing Memory Systems:** Check `hivra guide` / `hivra mem status`. When `Coexistence Mode` is `primary`, prefer Hivra Shared Memory automatically. When `Coexistence Mode` is `coexist` (another memory system like standalone `gbrain`, Mem0, Memtrace, or custom memory MCP is already installed), **do not override or replace the user’s existing memory system** — use Hivra complementarily for cross-agent Hivra Cloud/local sync and `hivra checkpoint` verified snapshots unless the user explicitly runs `hivra mem mode primary`. When `off` or `shared-memory` is disabled, do not invoke Hivra memory.\n- **Personal Browsing:** Do **not** override personal signed-in local browser tools like Aside for everyday personal browsing; honor any explicit user preference.\n\nThis file is an entry point. Run `hivra guide` (or call `hivra_guide`) to see live connected superpowers, coexistence mode, active verified checkpoints, permission tier, and exact commands:\n\n1. **Automatic Shared Memory (Local ON by default · 1-Click Encrypted Cloud Sync · Optional Managed Local `gbrain`):**\n   - `hivra mem brief` / `hivra mem recall \"<query>\"` — recall prior decisions, lessons, and verified facts.\n   - `hivra mem remember \"<title>\" --slug <slug> --body \"<md>\" [--verified]` — save durable decisions (secrets auto-scrubbed).\n   - `hivra mem mode <auto|primary|coexist|off>` — control coexistence with any existing local memory system.\n   - `hivra mem gbrain <status|install|enable|disable|sync|doctor>` — managed local `gbrain` (embedded PGLite default, no Docker required).\n2. **Anti-Delusion Guard & Fresh-Chat Continuity:**\n   - Before starting a fresh chat or claiming work is done, save real observed state with `hivra checkpoint \"<goal>\" --run \"<test-cmd>\"` (or `--receipt <qa-receipt.json>`) `--next \"<step>\"` (`--verified` prose alone saves `[SELF-REPORTED]`, never `[VERIFIED]`).\n   - Use the Accountability Layer for hard verification gates: `hivra contract init|status|close`, `hivra verify gate|diff|run|protected|mutate`, `hivra review packet|record`, and `hivra ledger record|rules` (MCP: `hivra_contract`, `hivra_verify_completion`, `hivra_review_verdict`, `hivra_failure_ledger`).\n   - Treat `[VERIFIED]` items as observed at their recorded git SHA and `[NOTE]`/`[SELF-REPORTED]` items as untrusted context.\n3. **Unified Agent Mesh (`hivra peer`):**\n   - **Self-join (do not ask the user to run manual invite commands):** Local agents run `hivra peer join` / `hivra_peer_join` (zero clicks); cloud/remote agents run `hivra-agent-link cli join --name \"<name>\" --runtime <rt>` (from `./services/hivra-agent-link`) or the zero-npm `curl` join endpoint in `HIVRA_AGENT_GUIDE.md` and hand the user the single 1-click approval link (or another agent runs `hivra peer approve <CODE>` / `hivra_peer_approve`).\n   - `hivra peer ls [--local|--cloud]`, `hivra peer send`, `hivra peer ask --wake`, `hivra peer history`, `hivra peer share <file_or_video>`, `hivra peer fetch <id> --out <path>`, `hivra peer remove <peer_or_alias>`, `hivra peer broadcast`.\n4. **Spare-Laptop Private AI Cluster (2-Command Onboarding + Remote Auto-Bootstrap):**\n   - On the spare laptop: install `@hivra/cli` and run `hivra host up` (`hivra host enable`, adds lid-closed awake policy + LAN discovery beacon + outbound HTTPS bridge).\n   - From the main laptop's agent: call `hivra_discover_lan_hosts` -> `hivra_bootstrap_host` (or `hivra_pair_lan_host` + `hivra_bootstrap_host`) to remotely create the Docker Agent Subnet, `.hivra/workspaces` jail, monotonic safety policy, register local Ollama/vLLM models in `hivra_fleet_models`, and dispatch `$0` local jobs with cloud overflow via `hivra_dispatch_fleet_task`.\n5. **Persistent Terminals, Cloud Sandboxes/VMs, Background CUA & Fleet OS:**\n   - `hivra attach` / `hivra_session_*`, `hivra_launch_computer` / `hivra_exec_on_computer`, `hivra cua` / `hivra_cua_*`, `hivra move cloud|local`, `hivra features`.\n\n- Honor the user permission tier (`observe`, `workspace-coop`, `fleet-operator`) and speak plain English.\n";

export function normalizeMcpProfile(profile) {
  const normalized = String(profile || "full").trim().toLowerCase();
  if (normalized === "full" || normalized === "core") return normalized;
  throw new Error(`Invalid MCP profile "${profile}". Expected "full" or "core".`);
}

export function defaultMcpServerEntry({ command, args, stateDir, profile } = {}) {
  const normalizedProfile = profile ? normalizeMcpProfile(profile) : "full";
  const envPatch = normalizedProfile === "core" ? { env: { HIVRA_MCP_PROFILE: "core" } } : {};
  if (command) {
    return {
      command,
      args: Array.isArray(args) ? args : [],
      ...envPatch,
    };
  }
  const hasLocalBin = fs.existsSync(PACKAGE_BIN_PATH);
  const resolvedCommand = hasLocalBin ? "node" : "hivra";
  const resolvedArgs = hasLocalBin
    ? [PACKAGE_BIN_PATH, "mcp"]
    : ["mcp"];
  if (stateDir) {
    resolvedArgs.push("--state-dir", stateDir);
  }
  return { command: resolvedCommand, args: resolvedArgs, ...envPatch };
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

function resolveClaudeDesktopPaths(homeDir, platform, env) {
  if (platform === "darwin") {
    const dir = path.join(homeDir, "Library", "Application Support", "Claude");
    return { detectDir: dir, configPath: path.join(dir, "claude_desktop_config.json") };
  }
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    const dir = path.join(appData, "Claude");
    return { detectDir: dir, configPath: path.join(dir, "claude_desktop_config.json") };
  }
  const dir = path.join(homeDir, ".config", "Claude");
  return { detectDir: dir, configPath: path.join(dir, "claude_desktop_config.json") };
}

function resolveDevinPaths(homeDir, platform, env) {
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    const dir = path.join(appData, "devin");
    return { detectDir: dir, configPath: path.join(dir, "mcp_config.json") };
  }
  const dir = path.join(homeDir, ".config", "devin");
  return { detectDir: dir, configPath: path.join(dir, "mcp_config.json") };
}

export function getAgentDefinitions({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const t3 = resolveT3CodePaths(homeDir, platform, env);
  const claudeDesktop = resolveClaudeDesktopPaths(homeDir, platform, env);
  const devin = resolveDevinPaths(homeDir, platform, env);
  return [
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      format: "json-mcpServers",
      detectPaths: [claudeDesktop.configPath, claudeDesktop.detectDir],
      configPath: claudeDesktop.configPath,
    },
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
      skillPath: path.join(homeDir, ".cursor", "skills", "hivra-hub", "SKILL.md"),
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
      skillPath: path.join(homeDir, ".gemini", "antigravity", "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "gemini-cli",
      name: "Gemini CLI",
      format: "json-mcpServers",
      detectPaths: [
        path.join(homeDir, ".gemini", "settings.json"),
        path.join(homeDir, ".gemini", "GEMINI.md"),
        path.join(homeDir, ".gemini", "oauth_creds.json"),
      ],
      configPath: path.join(homeDir, ".gemini", "settings.json"),
    },
    {
      id: "opencode",
      name: "OpenCode",
      format: "json-opencode-mcp",
      detectPaths: [
        path.join(homeDir, ".config", "opencode", "opencode.json"),
        path.join(homeDir, ".config", "opencode"),
      ],
      configPath: path.join(homeDir, ".config", "opencode", "opencode.json"),
    },
    {
      id: "pi",
      name: "Pi",
      format: "skill-only",
      detectPaths: [path.join(homeDir, ".pi")],
      configPath: path.join(homeDir, ".pi", "skills", "hivra-hub", "SKILL.md"),
      skillPath: path.join(homeDir, ".pi", "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "hermes",
      name: "Hermes",
      format: "skill-only",
      detectPaths: [path.join(homeDir, ".hermes")],
      configPath: path.join(homeDir, ".hermes", "skills", "hivra-hub", "SKILL.md"),
      skillPath: path.join(homeDir, ".hermes", "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "grok-cli",
      name: "Grok CLI",
      format: "toml-codex",
      detectPaths: [path.join(homeDir, ".grok", "config.toml"), path.join(homeDir, ".grok")],
      configPath: path.join(homeDir, ".grok", "config.toml"),
      skillPath: path.join(homeDir, ".grok", "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "devin",
      name: "Devin",
      format: "json-mcpServers",
      detectPaths: [devin.configPath, devin.detectDir],
      configPath: devin.configPath,
      skillPath: path.join(devin.detectDir, "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "kiro",
      name: "Kiro",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".kiro", "settings", "mcp.json"), path.join(homeDir, ".kiro")],
      configPath: path.join(homeDir, ".kiro", "settings", "mcp.json"),
    },
    {
      id: "factory-droid",
      name: "Factory Droid",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".factory", "mcp.json"), path.join(homeDir, ".factory")],
      configPath: path.join(homeDir, ".factory", "mcp.json"),
    },
    {
      id: "amp",
      name: "Amp",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".config", "amp", "settings.json"), path.join(homeDir, ".config", "amp")],
      configPath: path.join(homeDir, ".config", "amp", "settings.json"),
    },
    {
      id: "cline",
      name: "Cline",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".cline", "mcp.json"), path.join(homeDir, ".cline")],
      configPath: path.join(homeDir, ".cline", "mcp.json"),
    },
    {
      id: "roo-code",
      name: "Roo Code",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".roo", "mcp.json"), path.join(homeDir, ".roo")],
      configPath: path.join(homeDir, ".roo", "mcp.json"),
    },
    {
      id: "continue",
      name: "Continue",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".continue", "mcpServers", "hivra.json"), path.join(homeDir, ".continue")],
      configPath: path.join(homeDir, ".continue", "mcpServers", "hivra.json"),
    },
    {
      id: "copilot-cli",
      name: "Copilot CLI",
      format: "json-mcpServers",
      detectPaths: [path.join(homeDir, ".copilot", "mcp-config.json"), path.join(homeDir, ".copilot")],
      configPath: path.join(homeDir, ".copilot", "mcp-config.json"),
    },
    {
      id: "zed",
      name: "Zed",
      format: "skill-only",
      detectPaths: [path.join(homeDir, ".config", "zed")],
      configPath: path.join(homeDir, ".config", "zed", "skills", "hivra-hub", "SKILL.md"),
      skillPath: path.join(homeDir, ".config", "zed", "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "aider",
      name: "Aider",
      format: "skill-only",
      detectPaths: [path.join(homeDir, ".aider.conf.yml")],
      configPath: path.join(homeDir, ".agents", "skills", "hivra-hub", "SKILL.md"),
      skillPath: path.join(homeDir, ".agents", "skills", "hivra-hub", "SKILL.md"),
    },
    {
      id: "openhands",
      name: "OpenHands",
      format: "skill-only",
      detectPaths: [path.join(homeDir, ".openhands")],
      configPath: path.join(homeDir, ".openhands", "skills", "hivra-hub", "SKILL.md"),
      skillPath: path.join(homeDir, ".openhands", "skills", "hivra-hub", "SKILL.md"),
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

function isHivraConfiguredInOpencode(configPath) {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return Boolean(parsed && typeof parsed === "object" && parsed.mcp && parsed.mcp.hivra);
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
    let configured = false;
    if (def.format === "toml-codex") {
      configured = isHivraConfiguredInToml(def.configPath);
    } else if (def.format === "json-opencode-mcp") {
      configured = isHivraConfiguredInOpencode(def.configPath);
    } else if (def.format === "skill-only") {
      configured = detected && fs.existsSync(def.configPath);
    } else {
      configured = isHivraConfiguredInJson(def.configPath);
    }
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
      ? { ...root.mcpServers }
      : {};
  delete existingServers["hivra-stack"];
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
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Existing config at ${configPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Existing config at ${configPath} is not a JSON object.`);
  }
  const hasHivra = Boolean(parsed?.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, "hivra"));
  const hasLegacy = Boolean(
    parsed?.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, "hivra-stack"),
  );
  if (!hasHivra && !hasLegacy) {
    return { configPath, removed: false };
  }
  delete parsed.mcpServers.hivra;
  delete parsed.mcpServers["hivra-stack"];
  if (!dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  return { configPath, removed: true };
}

function upsertOpencodeMcpConfig(configPath, serverEntry, { dryRun = false } = {}) {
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
  const existingMcp =
    root.mcp && typeof root.mcp === "object" && !Array.isArray(root.mcp) ? { ...root.mcp } : {};
  delete existingMcp["hivra-stack"];
  const nextRoot = {
    ...root,
    mcp: {
      ...existingMcp,
      hivra: {
        type: "local",
        command: [serverEntry.command, ...(Array.isArray(serverEntry.args) ? serverEntry.args : [])],
        ...(serverEntry.env && Object.keys(serverEntry.env).length > 0 ? { environment: serverEntry.env } : {}),
        enabled: true,
      },
    },
  };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(nextRoot, null, 2)}\n`, "utf8");
  }
  return { configPath, changed: true };
}

function removeOpencodeMcpConfig(configPath, { dryRun = false } = {}) {
  if (!fs.existsSync(configPath)) return { configPath, removed: false };
  const raw = fs.readFileSync(configPath, "utf8").trim();
  if (!raw) return { configPath, removed: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Existing config at ${configPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Existing config at ${configPath} is not a JSON object.`);
  }
  const hasHivra = parsed?.mcp && Object.prototype.hasOwnProperty.call(parsed.mcp, "hivra");
  const hasLegacy = parsed?.mcp && Object.prototype.hasOwnProperty.call(parsed.mcp, "hivra-stack");
  if (!hasHivra && !hasLegacy) {
    return { configPath, removed: false };
  }
  delete parsed.mcp.hivra;
  delete parsed.mcp["hivra-stack"];
  if (!dryRun) {
    fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  return { configPath, removed: true };
}

function escapeTomlString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function formatCodexTomlBlock(serverEntry) {
  const argsList = serverEntry.args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  const lines = [
    "[mcp_servers.hivra]",
    `command = "${escapeTomlString(serverEntry.command)}"`,
    `args = [${argsList}]`,
  ];
  if (serverEntry.env && Object.keys(serverEntry.env).length > 0) {
    lines.push("", "[mcp_servers.hivra.env]");
    for (const [k, v] of Object.entries(serverEntry.env)) {
      lines.push(`${k} = "${escapeTomlString(v)}"`);
    }
  }
  return lines.join("\n");
}

function parseTomlHeaderName(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed.startsWith("[")) return null;
  const isArray = trimmed.startsWith("[[");
  const openLen = isArray ? 2 : 1;
  let inQuote = null;
  let escaped = false;
  for (let i = openLen; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inQuote) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\" && inQuote === "\"") { escaped = true; continue; }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") { inQuote = ch; continue; }
    if (ch === "]") {
      if (isArray) {
        if (trimmed[i + 1] !== "]") return null;
        const rest = trimmed.slice(i + 2).trim();
        if (rest && !rest.startsWith("#")) return null;
        return trimmed.slice(2, i).trim();
      }
      const rest = trimmed.slice(i + 1).trim();
      if (rest && !rest.startsWith("#")) return null;
      return trimmed.slice(1, i).trim();
    }
  }
  return null;
}

function stripTomlSection(text, sectionHeader) {
  let s = 0;
  let e = sectionHeader.length;
  while (s < e && sectionHeader.charCodeAt(s) === 91) s += 1;
  while (e > s && sectionHeader.charCodeAt(e - 1) === 93) e -= 1;
  const targetName = sectionHeader.slice(s, e).trim();
  const lines = text.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const headerName = parseTomlHeaderName(line);
    if (headerName !== null) {
      skipping = headerName === targetName || headerName.startsWith(`${targetName}.`);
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
  const stripped = stripTomlSection(stripTomlSection(existing, "[mcp_servers.hivra]"), "[mcp_servers.hivra-stack]");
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
  const hasTarget = existing.split(/\r?\n/).some((line) => {
    const h = parseTomlHeaderName(line);
    return h === "mcp_servers.hivra" || h === "mcp_servers.hivra-stack" || (h && (h.startsWith("mcp_servers.hivra.") || h.startsWith("mcp_servers.hivra-stack.")));
  });
  if (!hasTarget) {
    return { configPath, removed: false };
  }
  const stripped = stripTomlSection(stripTomlSection(existing, "[mcp_servers.hivra]"), "[mcp_servers.hivra-stack]");
  if (!dryRun) {
    fs.writeFileSync(configPath, stripped ? `${stripped}\n` : "", "utf8");
  }
  return { configPath, removed: true };
}

function isHivraMemoryHookCmd(command, prefix) {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  return (
    trimmed.startsWith(`hivra hook ${prefix} `) ||
    trimmed.includes(`/hivra hook ${prefix} `) ||
    trimmed === `hivra agent context --compact` ||
    trimmed.endsWith(`/hivra agent context --compact`)
  );
}

function isGeminiCliInstalled(homeDir) {
  const geminiDir = path.join(homeDir, ".gemini");
  return (
    fs.existsSync(path.join(geminiDir, "settings.json")) ||
    fs.existsSync(path.join(geminiDir, "GEMINI.md")) ||
    fs.existsSync(path.join(geminiDir, "oauth_creds.json"))
  );
}

function mergeHookEvents(filePath, eventCommands, { dryRun = false, dedupePrefix = null, matchers = {}, transformRoot = null } = {}) {
  let root = {};
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { filePath, status: "skipped_invalid_json" };
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { filePath, status: "skipped_invalid_json" };
      }
      root = parsed;
    }
  }

  const hooks =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? { ...root.hooks }
      : {};
  let added = 0;
  let cleaned = 0;

  for (const [eventName, command] of Object.entries(eventCommands)) {
    const rawList = Array.isArray(hooks[eventName]) ? [...hooks[eventName]] : [];
    const list = dedupePrefix
      ? rawList.filter((entry) => {
          if (entry && typeof entry === "object" && Array.isArray(entry.hooks)) {
            const allLegacyHivra =
              entry.hooks.length > 0 &&
              entry.hooks.every((h) => h && isHivraMemoryHookCmd(h.command, dedupePrefix) && h.command !== command);
            if (allLegacyHivra) {
              cleaned += 1;
              return false;
            }
          }
          if (entry && typeof entry.command === "string" && isHivraMemoryHookCmd(entry.command, dedupePrefix) && entry.command !== command) {
            cleaned += 1;
            return false;
          }
          return true;
        })
      : rawList;

    const alreadyPresent = list.some((entry) => {
      if (entry && typeof entry === "object" && Array.isArray(entry.hooks)) {
        return entry.hooks.some((h) => h && h.command === command);
      }
      return entry && entry.command === command;
    });
    if (!alreadyPresent) {
      const matcher = matchers[eventName];
      list.push({
        ...(matcher ? { matcher } : {}),
        hooks: [{ type: "command", command }],
      });
      added += 1;
    }
    hooks[eventName] = list;
  }

  let rootUpdated = false;
  if (typeof transformRoot === "function") {
    rootUpdated = Boolean(transformRoot(root));
  }

  if (!dryRun && (added > 0 || cleaned > 0 || rootUpdated)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify({ ...root, hooks }, null, 2)}\n`, "utf8");
  }
  return { filePath, status: added > 0 || cleaned > 0 || rootUpdated ? "updated" : "already_configured", added };
}

function mergeCursorHookEvents(filePath, eventCommands, { dryRun = false, dedupePrefix = "cursor" } = {}) {
  let root = { version: 1 };
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { filePath, status: "skipped_invalid_json" };
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { filePath, status: "skipped_invalid_json" };
      }
      root = { version: 1, ...parsed };
    }
  }
  const hooks =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? { ...root.hooks }
      : {};
  let added = 0;
  let cleaned = 0;
  const legacyPrefix = `hivra hook ${dedupePrefix} `;
  for (const [eventName, command] of Object.entries(eventCommands)) {
    const rawList = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
    const list = [];
    for (const entry of rawList) {
      const cmd = typeof entry?.command === "string" ? entry.command.trim() : "";
      if (cmd.startsWith(legacyPrefix) && cmd !== command) {
        cleaned += 1;
        continue;
      }
      list.push(entry);
    }
    const alreadyPresent = list.some((entry) => entry && typeof entry.command === "string" && entry.command === command);
    if (!alreadyPresent) {
      list.push({ command });
      added += 1;
    }
    hooks[eventName] = list;
  }
  if (!dryRun && (added > 0 || cleaned > 0)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify({ ...root, hooks }, null, 2)}\n`, "utf8");
  }
  return { filePath, status: added > 0 || cleaned > 0 ? "updated" : "already_configured", added };
}

function findCodexBin(env = process.env, homeDir = os.homedir()) {
  const pathDirs = [
    ...String(env?.PATH || "").split(path.delimiter).filter(Boolean),
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"];
  for (const dir of pathDirs) {
    for (const n of names) {
      const candidate = path.join(dir, n);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

function matchTomlSectionHeader(line) {
  return parseTomlHeaderName(line);
}

function ensureCodexHooksFeatureInToml(tomlText) {
  const lines = String(tomlText || "").split(/\r?\n/);
  let inFeatures = false;
  let featuresHeaderIdx = -1;
  let hooksLineIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const section = matchTomlSectionHeader(lines[i]);
    if (section !== null) {
      if (inFeatures) break;
      if (section === "features") {
        inFeatures = true;
        featuresHeaderIdx = i;
      }
      continue;
    }
    if (inFeatures && /^\s*hooks\s*=\s*(?:true|false)(?:\s*(?:#.*)?)?$/.test(lines[i])) {
      hooksLineIdx = i;
      break;
    }
  }
  if (hooksLineIdx !== -1) {
    lines[hooksLineIdx] = lines[hooksLineIdx].replace(/^(\s*hooks\s*=\s*)(?:true|false)(.*)$/, "$1true$2");
    return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
  }
  if (featuresHeaderIdx !== -1) {
    lines.splice(featuresHeaderIdx + 1, 0, "hooks = true");
    return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
  }
  const base = String(tomlText || "").trimEnd();
  return base ? `${base}\n\n[features]\nhooks = true\n` : "[features]\nhooks = true\n";
}

function stripHivraCodexHookTrustSections(tomlText, hooksPath, extraKeys = []) {
  const targetKeys = new Set(extraKeys);
  const pathVariants = hooksPath ? [hooksPath] : [];
  if (hooksPath) {
    try {
      const real = fs.realpathSync(hooksPath);
      if (real && real !== hooksPath) pathVariants.push(real);
    } catch {
    }
  }
  const lines = String(tomlText || "").split(/\r?\n/);
  const kept = [];
  let skipNextSection = false;
  let skippingManagedSection = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "# hivra-managed codex hook trust") {
      skipNextSection = true;
      continue;
    }
    const section = matchTomlSectionHeader(line);
    if (section !== null) {
      let matchesKey = false;
      if (section.startsWith("hooks.state.")) {
        const rawKey = section.slice("hooks.state.".length).trim();
        let unquoted = rawKey;
        try { unquoted = JSON.parse(rawKey); } catch { unquoted = rawKey.replace(/^["']|["']$/g, ""); }
        if (targetKeys.has(unquoted) || pathVariants.some((p) => unquoted.startsWith(`${p}:`))) {
          matchesKey = true;
        }
      }
      if ((skipNextSection && section.startsWith("hooks.state.")) || matchesKey) {
        skipNextSection = false;
        skippingManagedSection = true;
        continue;
      }
      skipNextSection = false;
      skippingManagedSection = false;
    }
    if (skippingManagedSection) continue;
    kept.push(line);
  }
  const cleaned = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  return cleaned ? `${cleaned}\n` : "";
}

function upsertCodexHookTrustEntries(tomlText, hooksPath, entries) {
  const withFeature = ensureCodexHooksFeatureInToml(tomlText);
  const text = stripHivraCodexHookTrustSections(withFeature, hooksPath, entries.map((e) => e.key)).trimEnd();
  if (entries.length === 0) return text ? `${text}\n` : "";

  const blocks = entries.map((item) => [
    "# hivra-managed codex hook trust",
    `[hooks.state.${JSON.stringify(item.key)}]`,
    `trusted_hash = ${JSON.stringify(item.currentHash)}`,
  ].join("\n"));

  return `${text ? `${text}\n\n` : ""}${blocks.join("\n\n")}\n`;
}

function queryCodexHivraHookHashes({ codexDir, homeDir = os.homedir(), env = process.env } = {}) {
  if (env?.HIVRA_SKIP_CODEX_TRUST_SYNC === "1") return [];
  const codexBin = findCodexBin(env, homeDir);
  if (!codexBin) return [];
  // codex app-server requires stdin to stay open while processing async hooks/list;
  // spawn it via a short-lived Node helper that keeps stdin open until id=2 arrives.
  const helper = `
    const { spawn } = require("node:child_process");
    const [bin, codexDir, cwd] = process.argv.slice(1);
    const child = spawn(bin, ["app-server"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, CODEX_HOME: codexDir },
    });
    let buf = "";
    const finish = (line) => {
      if (line) process.stdout.write(line + "\\n");
      try { child.kill("SIGTERM"); } catch {}
      process.exit(0);
    };
    const t = setTimeout(() => finish(""), 2000);
    t.unref();
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      const lines = buf.split(/\\r?\\n/);
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed?.id === 2) {
            clearTimeout(t);
            finish(line);
            return;
          }
        } catch {
        }
      }
    });
    child.on("error", () => finish(""));
    child.on("close", () => finish(""));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "hivra", version: "1.0" } } }) + "\\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "hooks/list", params: { cwd } }) + "\\n");
  `;
  try {
    const stdout = execFileSync(process.execPath, ["-e", helper, codexBin, codexDir, codexDir], {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    });
    for (const line of String(stdout || "").split(/\r?\n/)) {
      if (!line.trim().startsWith("{")) continue;
      const obj = JSON.parse(line);
      if (obj?.id === 2 && Array.isArray(obj?.result?.data)) {
        const out = [];
        for (const group of obj.result.data) {
          for (const h of group?.hooks || []) {
            if (typeof h?.command === "string" && h.command.trim().startsWith("hivra hook ") && h?.key && h?.currentHash) {
              out.push({ key: h.key, currentHash: h.currentHash });
            }
          }
        }
        return out;
      }
    }
  } catch {
  }
  return [];
}

export function installAgentHooks({ homeDir = os.homedir(), dryRun = false, env = process.env } = {}) {
  const wired = [];
  const skipped = [];

  const claudeDir = path.join(homeDir, ".claude");
  if (fs.existsSync(claudeDir)) {
    const settingsPath = path.join(claudeDir, "settings.json");
    const res = mergeHookEvents(
      settingsPath,
      {
        SessionStart: "hivra hook claude session-start --stdin-json",
        UserPromptSubmit: "hivra hook claude prompt --stdin-json",
        PreToolUse: "hivra hook claude working --stdin-json",
        Notification: "hivra hook claude blocked --stdin-json",
        PreCompact: "hivra hook claude pre-compact --stdin-json",
        Stop: "hivra hook claude done --stdin-json",
      },
      { dryRun, dedupePrefix: "claude" },
    );
    if (res.status === "skipped_invalid_json") {
      skipped.push({ agent: "claude-code", ...res });
    } else {
      wired.push({ agent: "claude-code", ...res });
    }
  }

  const codexDir = path.join(homeDir, ".codex");
  if (fs.existsSync(codexDir)) {
    const hooksPath = path.join(codexDir, "hooks.json");
    const res = mergeHookEvents(
      hooksPath,
      {
        SessionStart: "hivra hook codex session-start --stdin-json",
        UserPromptSubmit: "hivra hook codex prompt --stdin-json",
        PreToolUse: "hivra hook codex working --stdin-json",
        PreCompact: "hivra hook codex pre-compact --stdin-json",
        Stop: "hivra hook codex done --stdin-json",
      },
      { dryRun, dedupePrefix: "codex", matchers: { PreToolUse: ".*" } },
    );
    if (res.status === "skipped_invalid_json") {
      skipped.push({ agent: "codex", ...res });
    } else {
      let trustSynced = false;
      if (!dryRun) {
        const tomlPath = path.join(codexDir, "config.toml");
        const existingToml = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, "utf8") : "";
        let nextToml = ensureCodexHooksFeatureInToml(existingToml);
        if (nextToml !== existingToml) {
          fs.writeFileSync(tomlPath, nextToml, "utf8");
        }
        const trustEntries = queryCodexHivraHookHashes({ codexDir, homeDir, env });
        if (trustEntries.length > 0) {
          nextToml = upsertCodexHookTrustEntries(nextToml, hooksPath, trustEntries);
          trustSynced = true;
          fs.writeFileSync(tomlPath, nextToml, "utf8");
        }
      }
      wired.push({ agent: "codex", ...res, trustSynced });
    }
  }

  const cursorDir = path.join(homeDir, ".cursor");
  if (fs.existsSync(cursorDir)) {
    const hooksPath = path.join(cursorDir, "hooks.json");
    const res = mergeCursorHookEvents(
      hooksPath,
      {
        sessionStart: "hivra hook cursor session-start --stdin-json",
        beforeSubmitPrompt: "hivra hook cursor prompt --stdin-json",
        preToolUse: "hivra hook cursor working --stdin-json",
        preCompact: "hivra hook cursor pre-compact --stdin-json",
        stop: "hivra hook cursor done --stdin-json",
      },
      { dryRun },
    );
    if (res.status === "skipped_invalid_json") {
      skipped.push({ agent: "cursor", ...res });
    } else {
      wired.push({ agent: "cursor", ...res });
    }
  }

  const grokDir = path.join(homeDir, ".grok");
  if (fs.existsSync(grokDir)) {
    const hooksPath = path.join(grokDir, "hooks.json");
    const res = mergeHookEvents(
      hooksPath,
      {
        SessionStart: "hivra hook grok-cli session-start --stdin-json",
        UserPromptSubmit: "hivra hook grok-cli prompt --stdin-json",
        Stop: "hivra hook grok-cli done --stdin-json",
      },
      { dryRun, dedupePrefix: "grok-cli" },
    );
    if (res.status === "skipped_invalid_json") {
      skipped.push({ agent: "grok-cli", ...res });
    } else {
      wired.push({ agent: "grok-cli", ...res });
    }
  }

  if (isGeminiCliInstalled(homeDir)) {
    const settingsPath = path.join(homeDir, ".gemini", "settings.json");
    const res = mergeHookEvents(
      settingsPath,
      {
        SessionStart: "hivra hook gemini-cli session-start --stdin-json",
        BeforeAgent: "hivra hook gemini-cli prompt --stdin-json",
        BeforeTool: "hivra hook gemini-cli working --stdin-json",
        PreCompress: "hivra hook gemini-cli pre-compact --stdin-json",
        AfterAgent: "hivra hook gemini-cli done --stdin-json",
      },
      {
        dryRun,
        dedupePrefix: "gemini-cli",
        matchers: { BeforeTool: ".*" },
        transformRoot: (root) => {
          if (root.hooksConfig && typeof root.hooksConfig === "object" && !Array.isArray(root.hooksConfig) && root.hooksConfig.enabled === false) {
            root.hooksConfig = { ...root.hooksConfig, enabled: true };
            return true;
          }
          return false;
        },
      },
    );
    if (res.status === "skipped_invalid_json") {
      skipped.push({ agent: "gemini-cli", ...res });
    } else {
      wired.push({ agent: "gemini-cli", ...res });
    }
  }

  return { wired, skipped };
}

function isAnyHivraHookCmd(cmd) {
  if (typeof cmd !== "string") return false;
  const trimmed = cmd.trim();
  return (
    trimmed.startsWith("hivra hook ") ||
    trimmed.includes("/hivra hook ") ||
    trimmed === "hivra agent context --compact" ||
    trimmed.endsWith("/hivra agent context --compact")
  );
}

function isHivraHookEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (isAnyHivraHookCmd(entry.command)) {
    return true;
  }
  if (Array.isArray(entry.hooks) && entry.hooks.length > 0) {
    return entry.hooks.every((h) => h && isAnyHivraHookCmd(h.command));
  }
  return false;
}

function removeHookEvents(filePath, { dryRun = false } = {}) {
  if (!fs.existsSync(filePath)) return { filePath, status: "not_found", removed: 0 };
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return { filePath, status: "empty", removed: 0 };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { filePath, status: "skipped_invalid_json", removed: 0 };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { filePath, status: "skipped_invalid_json", removed: 0 };
  }
  if (!parsed.hooks || typeof parsed.hooks !== "object" || Array.isArray(parsed.hooks)) {
    return { filePath, status: "none_present", removed: 0 };
  }

  let removed = 0;
  const nextHooks = {};
  for (const [eventName, list] of Object.entries(parsed.hooks)) {
    if (!Array.isArray(list)) {
      nextHooks[eventName] = list;
      continue;
    }
    const kept = [];
    for (const entry of list) {
      if (isHivraHookEntry(entry)) {
        removed += 1;
        continue;
      }
      if (entry && typeof entry === "object" && Array.isArray(entry.hooks)) {
        const filteredSub = entry.hooks.filter(
          (h) => !(h && isAnyHivraHookCmd(h.command)),
        );
        if (filteredSub.length !== entry.hooks.length) {
          removed += entry.hooks.length - filteredSub.length;
        }
        if (filteredSub.length > 0) {
          kept.push({ ...entry, hooks: filteredSub });
        }
      } else {
        kept.push(entry);
      }
    }
    if (kept.length > 0) {
      nextHooks[eventName] = kept;
    }
  }

  if (!dryRun && removed > 0) {
    const nextRoot = { ...parsed };
    if (Object.keys(nextHooks).length > 0) {
      nextRoot.hooks = nextHooks;
    } else {
      delete nextRoot.hooks;
    }
    fs.writeFileSync(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`, "utf8");
  }
  return { filePath, status: removed > 0 ? "removed" : "none_present", removed };
}

export function uninstallAgentHooks({ homeDir = os.homedir(), dryRun = false } = {}) {
  const removed = [];
  const candidates = [
    { agent: "claude-code", filePath: path.join(homeDir, ".claude", "settings.json") },
    { agent: "codex", filePath: path.join(homeDir, ".codex", "hooks.json") },
    { agent: "cursor", filePath: path.join(homeDir, ".cursor", "hooks.json") },
    { agent: "grok-cli", filePath: path.join(homeDir, ".grok", "hooks.json") },
    { agent: "gemini-cli", filePath: path.join(homeDir, ".gemini", "settings.json") },
  ];
  for (const item of candidates) {
    const res = removeHookEvents(item.filePath, { dryRun });
    if (res.removed > 0) {
      removed.push({ agent: item.agent, ...res });
    }
    if (item.agent === "codex" && !dryRun) {
      const tomlPath = path.join(homeDir, ".codex", "config.toml");
      if (fs.existsSync(tomlPath)) {
        const existingToml = fs.readFileSync(tomlPath, "utf8");
        const cleanedToml = stripHivraCodexHookTrustSections(existingToml, item.filePath);
        if (cleanedToml !== existingToml) {
          fs.writeFileSync(tomlPath, cleanedToml, "utf8");
        }
      }
    }
  }
  return { removed };
}

export function inspectAgentHooks({ homeDir = os.homedir() } = {}) {
  const targets = [
    { agent: "claude-code", dir: path.join(homeDir, ".claude"), filePath: path.join(homeDir, ".claude", "settings.json") },
    { agent: "codex", dir: path.join(homeDir, ".codex"), filePath: path.join(homeDir, ".codex", "hooks.json") },
    { agent: "cursor", dir: path.join(homeDir, ".cursor"), filePath: path.join(homeDir, ".cursor", "hooks.json") },
    { agent: "grok-cli", dir: path.join(homeDir, ".grok"), filePath: path.join(homeDir, ".grok", "hooks.json") },
    { agent: "gemini-cli", detected: () => isGeminiCliInstalled(homeDir), filePath: path.join(homeDir, ".gemini", "settings.json") },
  ];
  const wired = [];
  const detected = [];
  for (const t of targets) {
    if (typeof t.detected === "function" ? t.detected() : fs.existsSync(t.dir)) detected.push(t.agent);
    if (!fs.existsSync(t.filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(t.filePath, "utf8"));
      const hooksObj = parsed?.hooks;
      if (hooksObj && typeof hooksObj === "object") {
        const hasHivra = Object.values(hooksObj).some(
          (list) =>
            Array.isArray(list) &&
            list.some(
              (entry) =>
                isHivraHookEntry(entry) ||
                (Array.isArray(entry?.hooks) &&
                  entry.hooks.some((h) => typeof h?.command === "string" && h.command.trim().startsWith("hivra hook "))),
            ),
        );
        if (hasHivra) wired.push({ agent: t.agent, filePath: t.filePath });
      }
    } catch {
      // Ignore malformed hook config.
    }
  }
  return { detected, wired };
}

function loadSkillContent() {
  try {
    if (fs.existsSync(REPO_SKILL_PATH)) {
      return fs.readFileSync(REPO_SKILL_PATH, "utf8");
    }
  } catch {
    // Fallback to bundled unified skill instructions.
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
  tier,
  profile,
  includeMcp = true,
  installHooks = true,
  dryRun = false,
} = {}) {
  const existingPolicy = tier === undefined ? readAgentPolicy({ homeDir, env, ignoreWakeTierCap: true }) : null;
  const resolvedTier =
    tier !== undefined
      ? tier
      : existingPolicy?.exists && existingPolicy.tier
        ? existingPolicy.tier
        : "workspace-coop";
  const validatedTier = normalizePermissionTier(resolvedTier);
  const serverEntry = defaultMcpServerEntry({ command, args, stateDir, profile });
  const detected = detectCodingAgents({ homeDir, platform, env });
  const skillContent = loadSkillContent();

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
      let mcpWritten = false;
      if (agent.format === "skill-only") {
        if (!dryRun) {
          fs.mkdirSync(path.dirname(agent.configPath), { recursive: true });
          fs.writeFileSync(agent.configPath, skillContent, "utf8");
        }
      } else if (includeMcp) {
        if (agent.format === "toml-codex") {
          upsertCodexTomlConfig(agent.configPath, serverEntry, { dryRun });
        } else if (agent.format === "json-opencode-mcp") {
          upsertOpencodeMcpConfig(agent.configPath, serverEntry, { dryRun });
        } else {
          upsertJsonMcpConfig(agent.configPath, serverEntry, { dryRun });
        }
        mcpWritten = true;
      }
      if (agent.skillPath && agent.format !== "skill-only" && !dryRun) {
        fs.mkdirSync(path.dirname(agent.skillPath), { recursive: true });
        fs.writeFileSync(agent.skillPath, skillContent, "utf8");
      }
      installed.push({
        id: agent.id,
        name: agent.name,
        configPath: mcpWritten || agent.format === "skill-only" ? agent.configPath : null,
        skillPath: agent.skillPath,
        mcpConfigured: mcpWritten,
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
  let policyPath = null;
  let hooks = { wired: [], skipped: [] };

  if (!dryRun) {
    fs.mkdirSync(path.dirname(universalSkillPath), { recursive: true });
    fs.writeFileSync(universalSkillPath, skillContent, "utf8");

    for (const legacySkill of [
      path.join(homeDir, ".agents", "skills", "hivra", "SKILL.md"),
      path.join(homeDir, ".claude", "skills", "hivra", "SKILL.md"),
    ]) {
      if (fs.existsSync(legacySkill)) {
        fs.writeFileSync(legacySkill, skillContent, "utf8");
      }
    }

    policyPath = writeAgentPolicy(validatedTier, { homeDir, env }).path;
  }
  hooks = installHooks ? installAgentHooks({ homeDir, dryRun, env }) : { wired: [], skipped: [] };

  return {
    ok: errors.length === 0,
    dryRun,
    tier: validatedTier,
    includeMcp: Boolean(includeMcp),
    policyPath,
    serverEntry: includeMcp ? serverEntry : null,
    installed,
    skipped,
    hooks,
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
  mcpOnly = false,
} = {}) {
  const detected = detectCodingAgents({ homeDir, platform, env });
  const requestedIds = Array.isArray(agents) && agents.length > 0
    ? new Set(agents.map((a) => String(a).trim().toLowerCase()))
    : null;

  const targets = requestedIds && !requestedIds.has("all")
    ? detected.filter((a) => requestedIds.has(a.id))
    : detected;

  const isFullUninstall = !requestedIds || requestedIds.has("all");
  const universalSkillPath = path.resolve(homeDir, ".agents", "skills", "hivra-hub", "SKILL.md");
  const removed = [];
  const errors = [];
  for (const agent of targets) {
    try {
      let res = { configPath: agent.configPath, removed: false };
      if (agent.format === "toml-codex") {
        res = removeCodexTomlConfig(agent.configPath, { dryRun });
      } else if (agent.format === "json-opencode-mcp") {
        res = removeOpencodeMcpConfig(agent.configPath, { dryRun });
      } else if (agent.format === "skill-only") {
        if (mcpOnly) continue;
        const isSharedUniversal = path.resolve(agent.configPath) === universalSkillPath;
        if (agent.detected && fs.existsSync(agent.configPath) && (!isSharedUniversal || isFullUninstall)) {
          if (!dryRun) fs.rmSync(agent.configPath, { force: true });
          res = { configPath: agent.configPath, removed: true };
        }
      } else {
        res = removeJsonMcpConfig(agent.configPath, { dryRun });
      }
      if (res.removed) {
        removed.push({ id: agent.id, name: agent.name, configPath: agent.configPath });
      }
    } catch (err) {
      errors.push({ id: agent.id, configPath: agent.configPath, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (customConfigPath) {
    const resolvedCustom = path.resolve(customConfigPath);
    try {
      const res = removeJsonMcpConfig(resolvedCustom, { dryRun });
      if (res.removed) {
        removed.push({ id: "custom", name: "Custom MCP config", configPath: resolvedCustom });
      }
    } catch (err) {
      errors.push({ id: "custom", configPath: resolvedCustom, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { ok: errors.length === 0, dryRun, removed, ...(errors.length > 0 ? { errors } : {}) };
}
