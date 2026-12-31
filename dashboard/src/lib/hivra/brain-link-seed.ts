import "server-only";

import fs from "node:fs";
import path from "node:path";

import {
  brainSkillPathForRuntime,
  type BrainLinkRuntime,
} from "@/lib/agent-network/brain-compatibility";
import {
  buildPinnedGuestHostScript,
  resolvePinnedGuestTarget,
  type PinnedGuestAuthority,
} from "@/lib/hivra/pinned-guest-seed";
import {
  runProxmoxHostScript,
  type HostScriptResult,
} from "@/lib/services/proxmox-instance-service";
import { HIVRA_SHARED_MEMORY_SKILL_MD } from "./brain-skill-content";
import { trimTrailingSlashes } from "@/lib/string-utils";

// Zero-secret seeding for Hivra Shared Memory (`hivra-agent-link`).
//
// Follows the same base64-stdin delivery discipline as `tool-mcp-seed.ts`:
//   - No user data or join nonce is interpolated into executable code or argv.
//   - Runtime MCP config files (`~/.claude.json`, `~/.claude/settings.json`,
//     `~/.codex/config.toml`, `config.yaml`, and Aeon's git-tracked `.mcp.json`)
//     receive ONLY the local stdio command (`hivra-agent-link mcp`) and ZERO
//     secrets, ZERO tokens, ZERO nonces, and ZERO env blocks.
//   - The optimized Hivra Shared Memory SKILL.md is written into the runtime's
//     native skills directory (`~/.claude/skills/`, `~/.agents/skills/`, or
//     `~/.hermes/skills/`).
//   - The join nonce is piped over stdin to `hivra-agent-link init --stdin-json`
//     so the box generates its Ed25519 keypair locally in `~/.hivra/brain-link/agent.key`
//     (mode 0600) and never writes secrets into any runtime config file.

export const BRAIN_MCP_SERVER_NAME = "hivra_shared_memory";
export const DEFAULT_BRAIN_LINK_BIN = "hivra-agent-link";

export type { BrainLinkRuntime };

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
  lifecycleHooks?: Record<"SessionStart" | "Stop" | "PreCompact" | "SessionEnd", ClaudeSessionStartHookEntry>;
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
const shellSingleQuote = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";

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
        lifecycleHooks: {
          SessionStart: {
            matcher: "",
            hooks: [{ type: "command", command: `${bin} hook session-start`, timeout: 3 }],
          },
          Stop: {
            matcher: "",
            hooks: [{ type: "command", command: `${bin} hook turn-stop`, timeout: 5 }],
          },
          PreCompact: {
            matcher: "",
            hooks: [{ type: "command", command: `${bin} hook pre-compact`, timeout: 5 }],
          },
          SessionEnd: {
            matcher: "",
            hooks: [{ type: "command", command: `${bin} hook session-end`, timeout: 5 }],
          },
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
const crypto = require("crypto");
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
const rawResolvedLinkBin =
  spec.linkBinPath === "hivra-agent-link" &&
  typeof process.env.HIVRA_RESOLVED_LINK_BIN === "string"
    ? process.env.HIVRA_RESOLVED_LINK_BIN.trim()
    : "";
const resolvedLinkBin =
  rawResolvedLinkBin && /^[A-Za-z0-9._/@:-]+$/.test(rawResolvedLinkBin)
    ? rawResolvedLinkBin
    : "";
const linkBin = resolvedLinkBin || String(spec.linkBinPath || "hivra-agent-link");
const claudeHookSpecs = [
  { event: "SessionStart", subcommand: "hook session-start", timeout: 3 },
  { event: "Stop", subcommand: "hook turn-stop", timeout: 5 },
  { event: "PreCompact", subcommand: "hook pre-compact", timeout: 5 },
  { event: "SessionEnd", subcommand: "hook session-end", timeout: 5 },
];

function assertSafeAncestors(targetDir) {
  const root = path.resolve(HOME);
  const resolved = path.resolve(targetDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return;
  const rel = path.relative(root, resolved);
  if (!rel) return;
  let cur = root;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e && e.code === "ENOENT") break;
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("refusing to write inside unsafe directory: " + cur);
    }
  }
}

function readExistingRegularFile(filePath) {
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("refusing to read non-regular file: " + filePath);
    }
    return fs.readFileSync(fd, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (e) {}
    }
  }
}

function atomicWrite(filePath, content, mode) {
  let existing = null;
  try {
    existing = fs.lstatSync(filePath);
  } catch (e) {
    if (!e || e.code !== "ENOENT") throw e;
  }
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("refusing to write unsafe target: " + filePath);
  }
  const dir = path.dirname(filePath);
  assertSafeAncestors(dir);
  fs.mkdirSync(dir, { recursive: true });
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("refusing to write inside unsafe directory: " + dir);
  }
  const tmp = filePath + ".hivra." + crypto.randomBytes(6).toString("hex");
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(tmp, flags, mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (e) {}
    }
    try {
      fs.unlinkSync(tmp);
    } catch (e) {}
    throw err;
  }
}

function syncSkillFile() {
  if (!spec.skillRelPath || typeof spec.skillRelPath !== "string") return;
  const skillPath = path.join(HOME, spec.skillRelPath);
  if (op === "remove") {
    try {
      fs.rmSync(skillPath, { force: true });
    } catch (e) {}
    return;
  }
  if (typeof spec.skillContent === "string" && spec.skillContent.trim()) {
    atomicWrite(skillPath, spec.skillContent, 0o644);
  }
}

function readJsonOrEmpty(filePath, label) {
  const raw = readExistingRegularFile(filePath);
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
  for (const specHook of claudeHookSpecs) {
    const existingList = Array.isArray(settings.hooks[specHook.event])
      ? settings.hooks[specHook.event]
      : [];
    const filtered = existingList.filter((entry) => {
      if (!entry || !Array.isArray(entry.hooks)) return true;
      return !entry.hooks.some(
        (h) => h && typeof h.command === "string" && h.command.includes(specHook.subcommand),
      );
    });
    if (op === "install") {
      filtered.push({
        matcher: "",
        hooks: [
          {
            type: "command",
            command: linkBin + " " + specHook.subcommand,
            timeout: specHook.timeout,
          },
        ],
      });
    }
    if (filtered.length > 0) {
      settings.hooks[specHook.event] = filtered;
    } else {
      delete settings.hooks[specHook.event];
    }
  }

  atomicWrite(settingsPath, JSON.stringify(settings, null, 2) + "\n", 0o600);
  syncSkillFile();
  console.log("HIVRA_BRAIN_LINK_OK");
  process.exit(0);
}

if (spec.runtime === "codex") {
  const tomlPath = path.join(HOME, ".codex", "config.toml");
  assertSafeAncestors(path.dirname(tomlPath));
  fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
  let text = readExistingRegularFile(tomlPath) ?? "";

  const notifyBegin = "# BEGIN HIVRA_SHARED_MEMORY_NOTIFY";
  const notifyEnd = "# END HIVRA_SHARED_MEMORY_NOTIFY";
  const notifyRe = new RegExp("\\n?" + notifyBegin + "[\\s\\S]*?" + notifyEnd + "\\n?", "g");
  text = text.replace(notifyRe, "\n");

  const re = new RegExp(
    "^\\[mcp_servers\\." + serverName + "(?:\\.[A-Za-z0-9_]+)?\\][^]*?(?=^\\[|$(?![^]))",
    "gm",
  );
  text = text.replace(re, "");

  if (op === "install") {
    const topSection = text.split(/^\[/m)[0] || "";
    if (!/^\s*notify\s*=/m.test(topSection)) {
      const notifyBlock =
        notifyBegin +
        "\nnotify = [" +
        JSON.stringify(linkBin) +
        ', "hook", "codex-notify"]\n' +
        notifyEnd +
        "\n\n";
      text = notifyBlock + text.replace(/^\n+/, "");
    }
    const block =
      "[mcp_servers." +
      serverName +
      "]\n" +
      "command = " +
      JSON.stringify(linkBin) +
      "\n" +
      'args = ["mcp"]\n';
    text = text.trimEnd() + (text.trim() ? "\n\n" : "") + block;
  }

  atomicWrite(tomlPath, text.replace(/^\n+/, ""), 0o600);
  syncSkillFile();
  console.log("HIVRA_BRAIN_LINK_OK");
  process.exit(0);
}

if (spec.runtime === "hermes") {
  const yamlPath = path.join(HOME, ".hermes", "config.yaml");
  assertSafeAncestors(path.dirname(yamlPath));
  fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
  const rawYaml = readExistingRegularFile(yamlPath) ?? "";
  const eol = rawYaml.includes("\r\n") ? "\r\n" : "\n";
  let text = rawYaml.replace(/\r\n/g, "\n");

  const beginMarker = "# BEGIN HIVRA_SHARED_MEMORY";
  const endMarker = "# END HIVRA_SHARED_MEMORY";
  const markerRe = new RegExp(
    "^[ \\t]*" + beginMarker + "[\\s\\S]*?" + endMarker + "\\n?",
    "gm",
  );
  text = text.replace(markerRe, "");

  if (op === "install") {
    const buildNestedBlock = (indent) =>
      [
        indent + beginMarker,
        indent + serverName + ":",
        indent + "  command: " + JSON.stringify(linkBin),
        indent + "  args:",
        indent + '    - "mcp"',
        indent + endMarker,
      ].join("\n");
    const topLevelBlock = [
      beginMarker,
      "mcp_servers:",
      "  " + serverName + ":",
      "    command: " + JSON.stringify(linkBin),
      "    args:",
      '      - "mcp"',
      endMarker,
      "",
    ].join("\n");
    const emptyMapRe = /^mcp_servers:[ \t]*(?:\{[ \t]*\}|null|~)[ \t]*(?:#.*)?$/m;
    const existingSectionRe = /^mcp_servers:[ \t]*(?:#.*)?$/m;
    if (emptyMapRe.test(text)) {
      text = text.replace(emptyMapRe, "mcp_servers:\n" + buildNestedBlock("  "));
    } else if (existingSectionRe.test(text)) {
      const m = existingSectionRe.exec(text);
      const afterHeader = text.slice(m.index + m[0].length);
      const childIndentMatch = afterHeader.match(/^\n((?:[ \t]*\n)*)([ ]+)[^#\s]/);
      const childIndent = childIndentMatch ? childIndentMatch[2] : "  ";
      text = text.replace(existingSectionRe, (match) => match + "\n" + buildNestedBlock(childIndent));
    } else {
      text = text.trimEnd() + (text.trim() ? "\n\n" : "") + topLevelBlock;
    }
  }

  const normalizedYaml = text.replace(/^\n+/, "").trimEnd();
  const finalYaml = normalizedYaml ? normalizedYaml.replace(/\n/g, eol) + eol : "";
  atomicWrite(yamlPath, finalYaml, 0o600);
  syncSkillFile();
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
  syncSkillFile();
  console.log("HIVRA_BRAIN_LINK_OK");
  process.exit(0);
}

console.error("unsupported runtime: " + String(spec.runtime));
process.exit(1);
`;

const AGENT_LINK_RUNTIME_REL_PATHS: ReadonlyArray<{ relPath: string; executable?: boolean }> = [
  { relPath: "package.json" },
  { relPath: "bin/hivra-agent-link.mjs", executable: true },
  { relPath: "bin/hivra-mem.mjs", executable: true },
  { relPath: "src/key-store.mjs" },
  { relPath: "src/gateway-client.mjs" },
  { relPath: "src/mcp-stdio.mjs" },
  { relPath: "src/session-hook.mjs" },
  { relPath: "src/capture-hook.mjs" },
  { relPath: "src/local-cli-summarizer.mjs" },
  { relPath: "src/peer-roster.mjs" },
  { relPath: "src/large-file-transfer.mjs" },
  { relPath: "src/project-scope.mjs" },
  { relPath: "src/help-docs.mjs" },
  { relPath: "src/local-fallback.mjs" },
  { relPath: "src/cli.mjs" },
];

export interface AgentLinkRuntimeFile {
  relPath: string;
  content: string;
  executable?: boolean;
}

/**
 * Loads the zero-dependency `services/hivra-agent-link/` runtime files from
 * disk so a fresh agent computer gets `hivra-agent-link` and `hivra-mem`
 * automatically even if the base VM image did not pre-install them.
 */
export function collectAgentLinkRuntimeFiles(): AgentLinkRuntimeFile[] {
  const candidateRoots = [
    path.resolve(process.cwd(), "..", "services", "hivra-agent-link"),
    path.resolve(process.cwd(), "services", "hivra-agent-link"),
  ];
  const root = candidateRoots.find((dir) => fs.existsSync(path.join(dir, "package.json")));
  if (!root) return [];

  const files: AgentLinkRuntimeFile[] = [];
  for (const entry of AGENT_LINK_RUNTIME_REL_PATHS) {
    const full = path.join(root, entry.relPath);
    if (!fs.existsSync(full)) return [];
    files.push({
      relPath: entry.relPath,
      content: fs.readFileSync(full, "utf8"),
      ...(entry.executable ? { executable: true } : {}),
    });
  }
  return files;
}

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
  const op = input.op === "remove" ? "remove" : "install";
  const spec = {
    runtime: input.runtime,
    op,
    homeDir: input.homeDir || "/home/bux",
    ...(input.projectDir ? { projectDir: input.projectDir } : {}),
    linkBinPath: normalizeLinkBinPath(input.linkBinPath),
    serverName: BRAIN_MCP_SERVER_NAME,
    skillRelPath: brainSkillPathForRuntime(input.runtime),
    skillContent: op === "install" ? HIVRA_SHARED_MEMORY_SKILL_MD : "",
  };
  return b64(JSON.stringify(spec));
}

/**
 * Builds a safe base64-stdin bash script (matching `tool-mcp-seed.ts`) that:
 * 1. Self-installs the zero-dependency `hivra-agent-link` / `hivra-mem` runtime
 *    into `$HOME/.hivra/brain-link/runtime/` + `$HOME/.local/bin/` if not
 *    already present on `$PATH`.
 * 2. Updates the runtime's MCP config file with ZERO secrets and ZERO nonces,
 *    and writes the optimized Hivra Shared Memory `SKILL.md` into the runtime's
 *    native skills directory.
 * 3. On `install`, pipes `{ gatewayUrl, orgId, principalId, nonce }` over stdin
 *    to `hivra-agent-link init --stdin-json` so the agent generates its Ed25519
 *    keypair locally in `~/.hivra/brain-link/agent.key` (mode 0600).
 * 4. On `remove`, removes the runtime MCP config entry, `SKILL.md`, and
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
    `TARGET_HOME=${shellSingleQuote(homeDir)}`,
    `LINK_BIN=${shellSingleQuote(linkBin)}`,
    '[ -d "$TARGET_HOME" ] || { echo "no box home" >&2; exit 1; }',
    "run_as_agent() {",
    '  if [ "$(id -u)" -eq 0 ]; then',
    '    id bux >/dev/null 2>&1 || { echo "bux user not found" >&2; exit 1; }',
    '    sudo -u bux -H env HOME="$TARGET_HOME" PATH="/usr/local/bin:/usr/bin:/bin:$TARGET_HOME/.local/bin" sh -c \'exec "$@"\' _ "$@"',
    "  else",
    '    env HOME="$TARGET_HOME" PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}:$TARGET_HOME/.local/bin" sh -c \'exec "$@"\' _ "$@"',
    "  fi",
    "}",
    'NODE="$(run_as_agent sh -c \'command -v node\' 2>/dev/null || true)"',
    '[ -n "$NODE" ] || NODE=/usr/bin/node',
    'run_as_agent test -f "$NODE" && run_as_agent test -x "$NODE" || { echo "node not found on box" >&2; exit 1; }',
  ];

  if (op === "install") {
    const runtimeFiles = collectAgentLinkRuntimeFiles();
    if (runtimeFiles.length > 0) {
      lines.push(
        'if ! run_as_agent sh -c \'[ -f "$1" ] && [ -x "$1" ] || command -v "$1" >/dev/null 2>&1\' _ "$LINK_BIN"; then',
        '  RUNTIME_DIR="$TARGET_HOME/.hivra/brain-link/runtime"',
        '  LOCAL_BIN="$TARGET_HOME/.local/bin"',
        '  run_as_agent mkdir -p "$RUNTIME_DIR/bin" "$RUNTIME_DIR/src" "$LOCAL_BIN"',
      );
      for (const file of runtimeFiles) {
        const mode = file.executable ? "0755" : "0644";
        lines.push(
          `  printf '%s' '${b64(file.content)}' | run_as_agent sh -c 'base64 -d > "$1" && chmod "$2" "$1"' _ "$RUNTIME_DIR/${file.relPath}" ${mode}`,
        );
      }
      lines.push(
        '  run_as_agent ln -sf "$RUNTIME_DIR/bin/hivra-agent-link.mjs" "$LOCAL_BIN/hivra-agent-link"',
        '  run_as_agent ln -sf "$RUNTIME_DIR/bin/hivra-mem.mjs" "$LOCAL_BIN/hivra-mem"',
        '  run_as_agent ln -sf "$RUNTIME_DIR/bin/hivra-mem.mjs" "$LOCAL_BIN/hivra-memory"',
        "fi",
      );
    }
    lines.push(
      'RESOLVED_BIN="$(run_as_agent sh -c \'if [ -f "$1" ] && [ -x "$1" ]; then printf "%s" "$1"; else command -v "$1" 2>/dev/null || true; fi\' _ "$LINK_BIN")"',
      'if [ -z "$RESOLVED_BIN" ]; then',
      '  echo "hivra-agent-link not found on box" >&2',
      "  exit 1",
      "fi",
      'LINK_BIN="$RESOLVED_BIN"',
    );
    if (input.joinNonce) {
      const joinSpecB64 = b64(
        JSON.stringify({
          gatewayUrl: trimTrailingSlashes(input.gatewayUrl),
          orgId: input.orgId,
          principalId: input.principalId,
          nonce: input.joinNonce,
        }),
      );
      lines.push(
        `printf '%s' '${joinSpecB64}' | run_as_agent "$LINK_BIN" init --stdin-json`,
      );
    }
  }

  lines.push(
    'TMP="$(mktemp /tmp/hivra-brain-link.XXXXXX)"',
    'trap \'rm -f "$TMP"\' EXIT',
    `printf '%s' '${b64(BRAIN_LINK_NODE_PROGRAM)}' | base64 -d > "$TMP"`,
    'chmod 0644 "$TMP"',
    `printf '%s' '${configSpecB64}' | run_as_agent env HIVRA_RESOLVED_LINK_BIN="$LINK_BIN" sh -c 'exec "$@"' _ "$NODE" "$TMP"`,
  );

  if (op === "remove") {
    lines.push('run_as_agent rm -f "$TARGET_HOME/.hivra/brain-link/config.json"');
  }

  return lines.join("\n") + "\n";
}

export type BrainLinkSeedAuthority = PinnedGuestAuthority & {
  env: Parameters<typeof runProxmoxHostScript>[1];
};

/**
 * Seeds Hivra Shared Memory (self-contained runtime if absent, zero-secret MCP
 * config, optimized SKILL.md, and Ed25519 PoP join) onto a running box over
 * pinned host->guest SSH. Fails closed if the guest VMID cannot be pinned.
 */
export async function seedBrainLinkOntoBox(
  box: { ip?: string | null; vmid?: number | null },
  seedInput: BrainLinkSeedInput,
  authority: BrainLinkSeedAuthority,
): Promise<{ ok: boolean; error: string }> {
  const ip = (box.ip || "").trim();
  if (!/^[0-9.]+$/.test(ip)) {
    return { ok: false, error: "missing or invalid box ip" };
  }
  const pinned = resolvePinnedGuestTarget(box, authority);
  if (!pinned.ok) {
    return {
      ok: false,
      error: `box identity could not be verified (${pinned.reason})`,
    };
  }
  const hostScript = buildPinnedGuestHostScript(pinned.target, buildBrainLinkSeedScript(seedInput));
  let res: HostScriptResult;
  try {
    res = await runProxmoxHostScript(hostScript, authority.env, 30_000);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  if (res.ok && /HIVRA_BRAIN_LINK_OK/.test(res.stdout || "")) {
    return { ok: true, error: "" };
  }
  return { ok: false, error: (res.error || res.stderr || "brain-link seed failed").slice(0, 200) };
}
