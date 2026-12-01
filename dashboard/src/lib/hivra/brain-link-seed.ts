import "server-only";

// Zero-secret seeding for Hivra Shared Memory (`hivra-agent-link`).
//
// Follows the same base64-stdin delivery discipline as `tool-mcp-seed.ts`:
//   - No user data or join nonce is interpolated into executable code or argv.
//   - Runtime MCP config files (`~/.claude.json`, `~/.claude/settings.json`,
//     `~/.codex/config.toml`, `config.yaml`, and Aeon's git-tracked `.mcp.json`)
//     receive ONLY the local stdio command (`hivra-agent-link mcp`) and ZERO
//     secrets, ZERO tokens, ZERO nonces, and ZERO env blocks.
//   - The join nonce is piped over stdin to `hivra-agent-link init --stdin-json`
//     so the box generates its Ed25519 keypair locally in `~/.hivra/brain-link/agent.key`
//     (mode 0600) and never writes secrets into any runtime config file.

export const BRAIN_MCP_SERVER_NAME = "hivra_shared_memory";
export const DEFAULT_BRAIN_LINK_BIN = "hivra-agent-link";

export type BrainLinkRuntime = "claude-code" | "codex" | "hermes" | "aeon";

export interface ClaudeSessionStartHookEntry {
  matcher: string;
  hooks: Array<{
    type: "command";
    command: string;
    timeout: number;
  }>;
}

export interface BrainMcpRuntimeConfig {
  runtime: BrainLinkRuntime;
  serverName: typeof BRAIN_MCP_SERVER_NAME;
  mcpConfigPath: string;
  mcpEntry: {
    type?: "stdio";
    command: string;
    args: ["mcp"];
  };
  settingsPath?: string;
  sessionStartHook?: ClaudeSessionStartHookEntry;
  tomlSection?: string;
  yamlBlock?: string;
}

export interface BrainLinkSeedInput {
  runtime: BrainLinkRuntime;
  gatewayUrl: string;
  orgId: string;
  principalId: string;
  joinNonce?: string;
  homeDir?: string;
  projectDir?: string;
  linkBinPath?: string;
  op?: "install" | "remove";
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

function normalizeLinkBinPath(linkBinPath?: string): string {
  const trimmed = typeof linkBinPath === "string" ? linkBinPath.trim() : "";
  return trimmed || DEFAULT_BRAIN_LINK_BIN;
}

/**
 * Returns the runtime-specific MCP configuration fragment with ZERO secrets.
 * Every runtime points only to the local stdio bridge (`hivra-agent-link mcp`).
 * For `claude-code`, also returns the SessionStart hook snippet for `~/.claude/settings.json`.
 */
export function buildBrainMcpConfigForRuntime(
  runtime: BrainLinkRuntime,
  linkBinPath?: string,
): BrainMcpRuntimeConfig {
  const bin = normalizeLinkBinPath(linkBinPath);

  switch (runtime) {
    case "claude-code":
      return {
        runtime: "claude-code",
        serverName: BRAIN_MCP_SERVER_NAME,
        mcpConfigPath: "~/.claude.json",
        mcpEntry: {
          type: "stdio",
          command: bin,
          args: ["mcp"],
        },
        settingsPath: "~/.claude/settings.json",
        sessionStartHook: {
          matcher: "",
          hooks: [
            {
              type: "command",
              command: `${bin} hook session-start`,
              timeout: 3,
            },
          ],
        },
      };

    case "codex":
      return {
        runtime: "codex",
        serverName: BRAIN_MCP_SERVER_NAME,
        mcpConfigPath: "~/.codex/config.toml",
        mcpEntry: {
          command: bin,
          args: ["mcp"],
        },
        tomlSection: [
          `[mcp_servers.${BRAIN_MCP_SERVER_NAME}]`,
          `command = ${JSON.stringify(bin)}`,
          `args = ["mcp"]`,
          "",
        ].join("\n"),
      };

    case "hermes":
      return {
        runtime: "hermes",
        serverName: BRAIN_MCP_SERVER_NAME,
        mcpConfigPath: "~/.hermes/config.yaml",
        mcpEntry: {
          command: bin,
          args: ["mcp"],
        },
        yamlBlock: [
          `  ${BRAIN_MCP_SERVER_NAME}:`,
          `    command: ${JSON.stringify(bin)}`,
          `    args:`,
          `      - "mcp"`,
        ].join("\n"),
      };

    case "aeon":
      return {
        runtime: "aeon",
        serverName: BRAIN_MCP_SERVER_NAME,
        mcpConfigPath: ".mcp.json",
        mcpEntry: {
          type: "stdio",
          command: bin,
          args: ["mcp"],
        },
      };
  }
}

/**
 * Fixed Node.js program executed on the agent computer to mutate ONLY the
 * runtime's MCP config file (and `~/.claude/settings.json` for Claude Code).
 * Reads a base64 JSON spec from stdin containing ONLY non-secret fields:
 *   { runtime, op, homeDir, projectDir?, linkBinPath, serverName }
 * Never accepts or writes secrets, nonces, tokens, or env blocks.
 */
export const BRAIN_LINK_NODE_PROGRAM = String.raw`
const fs = require("fs");
const path = require("path");

let spec;
try {
  const rawSpec = fs.readFileSync(0, "utf8").trim();
  spec = JSON.parse(Buffer.from(rawSpec, "base64").toString("utf8"));
} catch (e) {
  console.error("bad brain-link spec");
  process.exit(1);
}

const HOME = spec.homeDir || process.env.HOME || "/home/bux";
const op = spec.op === "remove" ? "remove" : "install";
const serverName = String(spec.serverName || "hivra_shared_memory");
const linkBin = String(spec.linkBinPath || "hivra-agent-link");
const hookCommand = linkBin + " hook session-start";

function atomicWrite(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + ".hivra." + process.pid;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, filePath);
}

function readJsonOrEmpty(filePath, label) {
  let raw = null;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (e) {}
  if (raw == null || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch (e) {
    console.error("existing " + label + " is not valid JSON; refusing to overwrite");
    process.exit(1);
  }
}

if (spec.runtime === "claude-code") {
  const mcpPath = path.join(HOME, ".claude.json");
  const claudeJson = readJsonOrEmpty(mcpPath, "~/.claude.json");
  if (!claudeJson.mcpServers || typeof claudeJson.mcpServers !== "object") {
    claudeJson.mcpServers = {};
  }
  if (op === "remove") {
    delete claudeJson.mcpServers[serverName];
  } else {
    claudeJson.mcpServers[serverName] = {
      type: "stdio",
      command: linkBin,
      args: ["mcp"],
    };
  }
  atomicWrite(mcpPath, JSON.stringify(claudeJson, null, 2) + "\n", 0o600);

  const settingsPath = path.join(HOME, ".claude", "settings.json");
  const settings = readJsonOrEmpty(settingsPath, "~/.claude/settings.json");
  if (!settings.hooks || typeof settings.hooks !== "object") {
    settings.hooks = {};
  }
  const existingSessionStart = Array.isArray(settings.hooks.SessionStart)
    ? settings.hooks.SessionStart
    : [];

  const filtered = existingSessionStart.filter((entry) => {
    if (!entry || !Array.isArray(entry.hooks)) return true;
    return !entry.hooks.some(
      (h) => h && typeof h.command === "string" && h.command.includes("hook session-start"),
    );
  });

  if (op === "install") {
    filtered.push({
      matcher: "",
      hooks: [
        {
          type: "command",
          command: hookCommand,
          timeout: 3,
        },
      ],
    });
  }

  if (filtered.length > 0) {
    settings.hooks.SessionStart = filtered;
  } else {
    delete settings.hooks.SessionStart;
  }

  atomicWrite(settingsPath, JSON.stringify(settings, null, 2) + "\n", 0o600);
  console.log("HIVRA_BRAIN_LINK_OK");
  process.exit(0);
}

if (spec.runtime === "codex") {
  const tomlPath = path.join(HOME, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
  let text = "";
  try {
    text = fs.readFileSync(tomlPath, "utf8");
  } catch (e) {}

  const re = new RegExp(
    "^\\[mcp_servers\\." + serverName + "(?:\\.[A-Za-z0-9_]+)?\\][^]*?(?=^\\[|$(?![^]))",
    "gm",
  );
  text = text.replace(re, "");

  if (op === "install") {
    const block =
      "[mcp_servers." +
      serverName +
      "]\n" +
      "command = " +
      JSON.stringify(linkBin) +
      "\n" +
      'args = ["mcp"]\n';
    text = text.replace(/\s+$/, "") + (text.trim() ? "\n\n" : "") + block;
  }

  atomicWrite(tomlPath, text.replace(/^\n+/, ""), 0o600);
  console.log("HIVRA_BRAIN_LINK_OK");
  process.exit(0);
}

if (spec.runtime === "hermes") {
  const yamlPath = path.join(HOME, ".hermes", "config.yaml");
  fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
  let text = "";
  try {
    text = fs.readFileSync(yamlPath, "utf8");
  } catch (e) {}

  const beginMarker = "# BEGIN HIVRA_SHARED_MEMORY";
  const endMarker = "# END HIVRA_SHARED_MEMORY";
  const markerRe = new RegExp(
    "\\n?" + beginMarker + "[\\s\\S]*?" + endMarker + "\\n?",
    "g",
  );
  text = text.replace(markerRe, "\n");

  if (op === "install") {
    const block = [
      beginMarker,
      "mcp_servers:",
      "  " + serverName + ":",
      "    command: " + JSON.stringify(linkBin),
      "    args:",
      '      - "mcp"',
      endMarker,
      "",
    ].join("\n");
    text = text.replace(/\s+$/, "") + (text.trim() ? "\n\n" : "") + block;
  }

  atomicWrite(yamlPath, text.replace(/^\n+/, ""), 0o600);
  console.log("HIVRA_BRAIN_LINK_OK");
  process.exit(0);
}

if (spec.runtime === "aeon") {
  const projectDir = spec.projectDir || HOME;
  const mcpPath = path.join(projectDir, ".mcp.json");
  const json = readJsonOrEmpty(mcpPath, ".mcp.json");
  if (!json.mcpServers || typeof json.mcpServers !== "object") {
    json.mcpServers = {};
  }
  if (op === "remove") {
    delete json.mcpServers[serverName];
  } else {
    json.mcpServers[serverName] = {
      type: "stdio",
      command: linkBin,
      args: ["mcp"],
    };
  }
  // .mcp.json is git-tracked and strictly zero-secret (0644).
  atomicWrite(mcpPath, JSON.stringify(json, null, 2) + "\n", 0o644);
  console.log("HIVRA_BRAIN_LINK_OK");
  process.exit(0);
}

console.error("unsupported runtime: " + String(spec.runtime));
process.exit(1);
`;

/**
 * Builds the non-secret base64 JSON config spec consumed by `BRAIN_LINK_NODE_PROGRAM`.
 * Strictly excludes `gatewayUrl`, `orgId`, `principalId`, `joinNonce`, and any tokens.
 */
export function buildBrainLinkConfigSpec(input: {
  runtime: BrainLinkRuntime;
  op?: "install" | "remove";
  homeDir?: string;
  projectDir?: string;
  linkBinPath?: string;
}): string {
  const spec = {
    runtime: input.runtime,
    op: input.op === "remove" ? "remove" : "install",
    homeDir: input.homeDir || "/home/bux",
    ...(input.projectDir ? { projectDir: input.projectDir } : {}),
    linkBinPath: normalizeLinkBinPath(input.linkBinPath),
    serverName: BRAIN_MCP_SERVER_NAME,
  };
  return b64(JSON.stringify(spec));
}

/**
 * Builds a safe base64-stdin bash script (matching `tool-mcp-seed.ts`) that:
 * 1. Updates the runtime's MCP config file with ZERO secrets and ZERO nonces.
 * 2. On `install`, pipes `{ gatewayUrl, orgId, principalId, nonce }` over stdin
 *    to `hivra-agent-link init --stdin-json` so the agent generates its Ed25519
 *    keypair locally in `~/.hivra/brain-link/agent.key` (mode 0600).
 * 3. On `remove`, removes the runtime MCP config entry and deletes
 *    `~/.hivra/brain-link/config.json`.
 */
export function buildBrainLinkSeedScript(input: BrainLinkSeedInput): string {
  const op = input.op === "remove" ? "remove" : "install";
  const homeDir = input.homeDir || "/home/bux";
  const linkBin = normalizeLinkBinPath(input.linkBinPath);
  const configSpecB64 = buildBrainLinkConfigSpec({
    runtime: input.runtime,
    op,
    homeDir,
    projectDir: input.projectDir,
    linkBinPath: linkBin,
  });

  const lines = [
    "set -euo pipefail",
    `TARGET_HOME=${JSON.stringify(homeDir)}`,
    `LINK_BIN=${JSON.stringify(linkBin)}`,
    '[ -d "$TARGET_HOME" ] || { echo "no box home" >&2; exit 1; }',
    'NODE="$(command -v node 2>/dev/null || true)"',
    '[ -n "$NODE" ] || NODE=/usr/bin/node',
    '[ -x "$NODE" ] || { echo "node not found on box" >&2; exit 1; }',
    'TMP="$(mktemp)"',
    'trap \'rm -f "$TMP"\' EXIT',
    `printf '%s' '${b64(BRAIN_LINK_NODE_PROGRAM)}' | base64 -d > "$TMP"`,
    'chmod 0644 "$TMP"',
    `printf '%s' '${configSpecB64}' | env HOME="$TARGET_HOME" "$NODE" "$TMP"`,
  ];

  if (op === "install" && input.joinNonce) {
    const joinSpecB64 = b64(
      JSON.stringify({
        gatewayUrl: input.gatewayUrl.replace(/\/+$/, ""),
        orgId: input.orgId,
        principalId: input.principalId,
        nonce: input.joinNonce,
      }),
    );
    lines.push(
      `printf '%s' '${joinSpecB64}' | env HOME="$TARGET_HOME" "$LINK_BIN" init --stdin-json`,
    );
  } else if (op === "remove") {
    lines.push('rm -f "$TARGET_HOME/.hivra/brain-link/config.json"');
  }

  return lines.join("\n") + "\n";
}
