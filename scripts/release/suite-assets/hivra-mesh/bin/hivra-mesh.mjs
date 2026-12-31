#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  formatMeshThreadTable,
  formatRuntimeDisplayName,
} from "../services/hivra-agent-link/src/peer-roster.mjs";
import { installHivraForAgents } from "../services/hivra-cli/src/agent-installer.mjs";
import { isFeatureEnabled, saveFeatures } from "../services/hivra-cli/src/config.mjs";
import { resolveEffectiveCliDir } from "../services/hivra-cli/src/hook-utils.mjs";
import { readAgentPolicy } from "../services/hivra-cli/src/session-bridge.mjs";
import {
  disableMeshAutostart,
  enableMeshAutostart,
  getMeshAutostartStatus,
  normalizeHomebrewNodePath,
  resolveMeshAutostartConfig,
  resolveRealOsUserHome,
  restartMeshAutostartService,
} from "../services/hivra-cli/src/mesh-autostart.mjs";
import {
  askPeer,
  cancelPeerWake,
  deriveLocalPeerId,
  detectGitBranchSafe,
  ensureMeshDaemon,
  getMeshDaemonHealth,
  getPeerThread,
  getPeerWake,
  isMeshDaemonHealthy,
  listPeerAliases,
  listPeers,
  listPeersWithMeta,
  listPeerWakes,
  readPeerInbox,
  removePeerAlias,
  replyToPeerMessage,
  reportPresence,
  sendPeerMessage,
  setPeerAlias,
  setPeerWakeQueuePaused,
  stopMeshDaemon,
  waitForPeerReply,
} from "../services/hivra-cli/src/mesh-client.mjs";
import {
  DEFAULT_PRESENCE_TTL_MS,
  MAX_HOP_DEPTH,
  resolveMeshSocketPath,
  startMeshDaemon,
} from "../services/hivra-cli/src/mesh-daemon.mjs";
import { runMeshMcpServer } from "../services/hivra-cli/src/mesh-mcp.mjs";
import { discoverLocalSessionsWithMeta } from "../services/hivra-cli/src/mesh-sessions.mjs";
import {
  isVirtualTargetNeedle,
  resolveMeshTarget,
  runMeshDoctor,
  saveMeshLsSnapshot,
} from "../services/hivra-cli/src/mesh-targeting.mjs";
import {
  DEFAULT_WAKE_SILENCE_MS,
  MAX_WAKE_QUEUE_PER_PEER,
} from "../services/hivra-cli/src/mesh-wake.mjs";

export const MESH_HELP_TEXT = [
  "hivra-mesh - Peer-to-peer local and cloud agent mesh CLI, wake router, and MCP server",
  "",
  "Usage:",
  "  hivra-mesh ls [--socket <path>] [--location local|cloud] [--local|--cloud] [--all] [--verbose] [--json]  (aliases: list, peers)",
  "  hivra-mesh ask <latest|antigravity|claude|codex|repo|1|peer> \"<question>\" [--no-wake] [--timeout <ms>] [--json]",
  "  hivra-mesh send <target> \"<message>\" [--local|--cloud] [--no-ping] [--no-git] [--wait <ms>] [--json]",
  "  hivra-mesh reply <message-id> \"<reply>\" [--from <peer>] [--no-ping] [--json]",
  "  hivra-mesh inbox [peer] [--ack] [--peek] [--all] [--json]",
  "  hivra-mesh sessions [--runtime all|claude-code|codex|antigravity] [--cwd <dir>] [--limit <1..100>] [--all] [--verbose] [--home <dir>] [--json]",
  "  hivra-mesh thread <thread-id> [--json]",
  "  hivra-mesh alias <ls|set|rm> [alias] [peer] [--json]",
  "  hivra-mesh wakes [ls|status|cancel|pause|resume] [id|peer] [--json]",
  "  hivra-mesh checkin [--peer <id>] [--runtime <name>] [--cwd <dir>] [--session <ref>] [--alias <name>] [--json]",
  "  hivra-mesh mcp [--socket <path>] [--home <dir>]",
  "  hivra-mesh link [--agent <list|all>] [--no-mcp] [--no-hooks] [--dry-run] [--home <dir>] [--json]",
  "  hivra-mesh doctor [--socket <path>] [--home <dir>] [--json]",
  "  hivra-mesh status [--socket <path>] [--home <dir>] [--json]",
  "  hivra-mesh peer-id [--runtime <name>] [--cwd <dir>] [--session <ref>] [--json]",
  "  hivra-mesh autostart [status|preview|enable|disable] [--platform linux|darwin|win32] [--home <dir>] [--dry-run] [--no-systemctl] [--json]",
  "  hivra-mesh serve [--socket <path>] [--cli-dir <dir>] [--home <dir>] [--no-cloud] [--no-persist] [--json]  (alias: daemon)",
  "  hivra-mesh start|stop|restart [--socket <path>] [--home <dir>] [--json]",
  "  hivra-mesh --version",
  "  hivra-mesh --help",
  "",
  "Commands:",
  "  ls         List active coding threads (hides temp/subagent/offline noise by default; --all shows all)",
  "  ask        Ask another coding thread with zero-ID targeting and automatic wake (--no-wake to queue only)",
  "  send       Send a message to another thread with natural target resolution",
  "  reply      Reply to a specific mesh message by message_id",
  "  inbox      Read unread mesh messages for this workspace or peer",
  "  sessions   Discover resumable local coding-agent sessions (Claude Code, Codex, Antigravity)",
  "  mcp        Run the focused JSON-RPC 2.0 stdio MCP server (mesh_list, mesh_ask, mesh_send, mesh_reply, mesh_inbox)",
  "  link       Wire detected coding agents for Hivra Mesh and ensure the local daemon is running",
  "  doctor     Check daemon health, autostart env/cwd, macOS TCC skill isolation, and installed runtimes",
  "  status     Check local mesh daemon health, socket path, autostart state, and protocol invariants",
  "  peer-id    Derive the deterministic local peer ID and git branch for a workspace/runtime",
  "  autostart  Inspect, preview, enable, or disable OS login autostart (systemd/launchd/Windows)",
  "  serve      Start the local mesh HTTP daemon over a Unix socket (Ctrl+C to stop; alias: daemon)",
  "  stop       Gracefully shut down a running local mesh daemon",
  "",
  "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud",
  "",
].join("\n");

const VALUE_FLAGS = new Set([
  "socket",
  "home",
  "runtime",
  "cwd",
  "session",
  "limit",
  "location",
  "platform",
  "cli-dir",
  "state-dir",
  "peer",
  "from",
  "thread",
  "reply-to",
  "files",
  "timeout",
  "silence-timeout",
  "max-duration",
  "wait",
  "state",
  "summary",
  "alias",
  "agent",
  "agents",
  "tier",
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "dry-run",
  "no-systemctl",
  "no-cloud",
  "no-persist",
  "all",
  "include-ephemeral",
  "verbose",
  "local",
  "cloud",
  "wake",
  "no-wake",
  "no-ping",
  "no-git",
  "ack",
  "mark-read",
  "peek",
  "no-mcp",
  "no-hooks",
]);

const VALID_PLATFORMS = new Set(["linux", "darwin", "win32"]);
const VALID_LOCATIONS = new Set(["local", "cloud"]);
const VALID_SESSION_RUNTIMES = new Set(["all", "claude", "claude-code", "codex", "antigravity", "agy"]);

function readMeshVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // Fall back when run outside staged package layout.
  }
  return "0.1.0";
}

export function parseMeshArgs(argv) {
  const positionals = [];
  const flags = {};
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (token.startsWith("-")) {
        throw new Error(`Unknown flag "${token}". Run "hivra-mesh --help" for usage.`);
      }
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIdx >= 0) {
        throw new Error(`Flag "--${key}" does not take a value.`);
      }
      flags[key] = true;
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      const value = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[i + 1];
      if (value === undefined || value.trim() === "" || (eqIdx < 0 && value.startsWith("-"))) {
        throw new Error(`Missing or empty value for "--${key}".`);
      }
      if (eqIdx < 0) i += 1;
      flags[key] = value;
      continue;
    }
    throw new Error(`Unknown flag "--${key}". Run "hivra-mesh --help" for usage.`);
  }
  return { positionals, flags };
}

function parseIntRange(raw, label, { min = 1, max = 100 } = {}) {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --${label} "${raw}": expected integer between ${min} and ${max}.`);
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid --${label} "${raw}": expected integer between ${min} and ${max}.`);
  }
  return n;
}

function writeOut(stdout, json, payload, lines) {
  if (json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(`${lines.join("\n")}\n`);
  }
}

function writeErr(stdout, stderr, json, cmd, message, extra = {}) {
  try {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, command: cmd, error: message, ...extra }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${message}\n`);
      if (extra?.recovery_hint) {
        stderr.write(`Fix: ${extra.recovery_hint}\n`);
      }
    }
  } catch {
    if (json) {
      try {
        stderr.write(`Error: ${message}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
    }
  }
}

export async function runMeshCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, env = process.env } = {},
) {
  const wantsJson = Array.isArray(argv) && argv.includes("--json");
  let parsed;
  try {
    parsed = parseMeshArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, wantsJson, "parse", message);
    return 2;
  }

  const { positionals, flags } = parsed;
  const normalizedPositionals =
    positionals[0] === "mesh" && (positionals[1] === "serve" || positionals[1] === "start")
      ? positionals.slice(1)
      : positionals;
  const rawCmd = normalizedPositionals[0] || "help";
  const aliasMap = { daemon: "serve", list: "ls", peers: "ls", wake: "wakes" };
  const cmd = aliasMap[rawCmd] || rawCmd;
  const json = Boolean(flags.json);

  if (flags.version || cmd === "version") {
    const version = readMeshVersion();
    writeOut(stdout, json, { ok: true, command: "version", data: { name: "hivra-mesh", version } }, [
      `hivra-mesh v${version}`,
    ]);
    return 0;
  }

  if (flags.help || cmd === "help") {
    stdout.write(MESH_HELP_TEXT);
    return 0;
  }

  try {
    const homeDir = flags.home !== undefined ? path.resolve(String(flags.home)) : os.homedir();
    const cliDir =
      flags["cli-dir"] !== undefined
        ? path.resolve(String(flags["cli-dir"]))
        : flags["state-dir"] !== undefined
          ? path.resolve(String(flags["state-dir"]))
          : undefined;
    const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
    const ensureMeshFeatureEnabled = (commandName) => {
      if (isFeatureEnabled("agent-mesh", effectiveCliDir)) return true;
      writeErr(
        stdout,
        stderr,
        json,
        commandName,
        'Feature "agent-mesh" is disabled. Enable it with: hivra features enable agent-mesh',
        { code: "feature_disabled", data: { disabled: "agent-mesh" } },
      );
      return false;
    };
    const rawSocketFlag = flags.socket !== undefined ? String(flags.socket).trim() : "";
    const socketPath = rawSocketFlag
      ? /^\\\\\.\\pipe\\/i.test(rawSocketFlag)
        ? rawSocketFlag
        : path.resolve(rawSocketFlag)
      : resolveMeshSocketPath({ homeDir, env });
    const location =
      flags.location !== undefined
        ? String(flags.location).trim().toLowerCase()
        : flags.local
          ? "local"
          : flags.cloud
            ? "cloud"
            : undefined;
    if (location !== undefined && !VALID_LOCATIONS.has(location)) {
      throw new Error(`Invalid --location "${location}". Expected "local" or "cloud".`);
    }
    const includeEphemeral = Boolean(flags.all || flags["include-ephemeral"]);
    const verbose = Boolean(flags.verbose);

    if (cmd === "status") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const running = await isMeshDaemonHealthy({ socketPath, timeoutMs: 400 });
      const autostart = getMeshAutostartStatus({ homeDir });
      const data = {
        running,
        socketPath,
        autostart,
        invariants: {
          maxHopDepth: MAX_HOP_DEPTH,
          presenceTtlMs: DEFAULT_PRESENCE_TTL_MS,
          wakeSilenceMs: DEFAULT_WAKE_SILENCE_MS,
          maxWakeQueuePerPeer: MAX_WAKE_QUEUE_PER_PEER,
        },
      };
      const lines = [
        `Hivra Mesh daemon: ${running ? "running" : "stopped"}`,
        `  Socket:     ${socketPath}`,
        `  Autostart:  ${autostart.enabled ? `enabled (${autostart.kind})` : `disabled (${autostart.kind})`}`,
        `  Invariants: maxHopDepth=${MAX_HOP_DEPTH}, presenceTtl=${Math.round(DEFAULT_PRESENCE_TTL_MS / 1000)}s, wakeQueueMax=${MAX_WAKE_QUEUE_PER_PEER}`,
      ];
      writeOut(stdout, json, { ok: true, command: "status", data }, lines);
      return 0;
    }

    if (cmd === "doctor") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const report = await runMeshDoctor({ socketPath, homeDir, env });
      const lines = [
        `Hivra Mesh Doctor (${report.ok ? "READY" : "NEEDS ATTENTION"})`,
        ...report.checks.map((c) => {
          const icon = c.status === "pass" ? "OK  " : c.status === "warn" ? "WARN" : "FAIL";
          return `  [${icon}] ${c.name}: ${c.detail}${c.fix ? `\n         Fix: ${c.fix}` : ""}`;
        }),
      ];
      writeOut(stdout, json, { ok: report.ok, command: "doctor", data: report }, lines);
      return report.ok ? 0 : 1;
    }

    if (cmd === "mcp") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      if (!ensureMeshFeatureEnabled("mcp")) return 1;
      await runMeshMcpServer({ stdin, stdout, homeDir, cliDir: effectiveCliDir, env, socketPath });
      return 0;
    }

    if (cmd === "link") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      if (!ensureMeshFeatureEnabled("link")) return 1;
      const dryRun = Boolean(flags["dry-run"]);
      const rawAgents = String(flags.agent || flags.agents || "").trim();
      const requestedAgents = rawAgents ? rawAgents.split(",").map((s) => s.trim()).filter(Boolean) : null;
      const selfBinPath = fileURLToPath(import.meta.url);
      const hasMonorepoCli = existsSync(path.resolve(path.dirname(selfBinPath), "..", "services", "hivra-cli", "bin", "hivra.mjs"));
      const existingPolicy = readAgentPolicy({ homeDir, env, ignoreWakeTierCap: true });
      const effectiveTier =
        typeof flags.tier === "string" && flags.tier.trim()
          ? flags.tier.trim()
          : existingPolicy?.exists && existingPolicy.tier
            ? existingPolicy.tier
            : "workspace-coop";
      const agentInstall = installHivraForAgents({
        agents: requestedAgents,
        homeDir,
        env,
        stateDir: effectiveCliDir,
        tier: effectiveTier,
        ...(hasMonorepoCli ? {} : { command: normalizeHomebrewNodePath(process.execPath), args: [selfBinPath, "mcp"] }),
        includeMcp: !flags["no-mcp"],
        installHooks: hasMonorepoCli ? !flags["no-hooks"] : false,
        dryRun,
      });
      const daemonRes = dryRun
        ? { dryRun: true, socketPath, healthy: await isMeshDaemonHealthy({ socketPath, timeoutMs: 300 }) }
        : await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
      const data = { dryRun, agents: agentInstall, mesh: daemonRes };
      const lines = [
        `${dryRun ? "Dry-run linked" : "Linked"} Hivra Mesh for ${agentInstall.installed.map((a) => a.name).join(", ") || "0 detected agents"}`,
        `  Mesh daemon: ${daemonRes.socketPath} (${daemonRes.started ? "started" : daemonRes.healthy === false ? "stopped" : "running"})`,
      ];
      writeOut(stdout, json, { ok: Boolean(agentInstall.ok), command: "link", data }, lines);
      return agentInstall.ok ? 0 : 1;
    }

    if (cmd === "start") {
      if (normalizedPositionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${normalizedPositionals.slice(1).join(" ")}.`);
      }
      if (!isFeatureEnabled("agent-mesh", effectiveCliDir)) {
        saveFeatures({ "agent-mesh": true }, effectiveCliDir);
      }
      const res = await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
      if (res.warning) {
        writeErr(stdout, stderr, json, "start", `Could not start Hivra Mesh daemon (${res.warning}).`, {
          recovery_hint: "Run: hivra-mesh doctor",
          data: res,
        });
        return 1;
      }
      writeOut(stdout, json, { ok: true, command: "start", data: res }, [
        `Hivra Mesh daemon ${res.started ? "started" : "already running"} (${res.socketPath})`,
      ]);
      return 0;
    }

    if (cmd === "restart") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      if (!ensureMeshFeatureEnabled("restart")) return 1;
      let managed = null;
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      const rawXdgRuntime =
        typeof env?.XDG_RUNTIME_DIR === "string" && env.XDG_RUNTIME_DIR.trim()
          ? path.resolve(env.XDG_RUNTIME_DIR.trim())
          : "";
      const isHostSystemdRuntimeDir =
        process.platform === "linux" &&
        Boolean(rawXdgRuntime) &&
        (uid === null || rawXdgRuntime === `/run/user/${uid}`);
      const autostartEnv = isHostSystemdRuntimeDir ? { XDG_RUNTIME_DIR: rawXdgRuntime } : {};
      const defaultAutostartSocket = resolveMeshSocketPath({ homeDir, env: autostartEnv });
      const isHostDefaultHome = path.resolve(homeDir) === resolveRealOsUserHome();
      const isDefaultStateDir = path.resolve(effectiveCliDir) === path.resolve(path.join(homeDir, ".hivra"));
      const hasCustomSocketEnv = Boolean(
        (typeof env?.HIVRA_MESH_SOCKET === "string" && env.HIVRA_MESH_SOCKET.trim()) ||
        (typeof env?.HIVRA_RUNTIME_DIR === "string" && env.HIVRA_RUNTIME_DIR.trim()),
      );
      const canUseManagedService =
        flags.socket === undefined &&
        !hasCustomSocketEnv &&
        !process.env.NODE_TEST_CONTEXT &&
        isHostDefaultHome &&
        isDefaultStateDir &&
        path.resolve(socketPath) === path.resolve(defaultAutostartSocket) &&
        getMeshAutostartStatus({ homeDir }).enabled;
      const prevHealth = canUseManagedService ? await getMeshDaemonHealth({ socketPath, timeoutMs: 800 }) : null;
      const prevPid = prevHealth?.healthy ? prevHealth.pid : null;
      if (canUseManagedService) {
        managed = restartMeshAutostartService({ homeDir });
      }
      let res = null;
      if (managed?.restarted) {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const health = await getMeshDaemonHealth({ socketPath, timeoutMs: 250 });
          if (health.healthy && (prevPid === null || health.pid === null || health.pid !== prevPid)) {
            res = { started: true, socketPath };
            break;
          }
          await new Promise((r) => setTimeout(r, 60));
        }
        if (!res) {
          managed = null;
          const stopRes = await stopMeshDaemon({ socketPath });
          res = stopRes?.stillRunning
            ? { started: false, socketPath, warning: "Previous mesh daemon did not stop in time" }
            : await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
        }
      } else {
        const stopRes = await stopMeshDaemon({ socketPath });
        res = stopRes?.stillRunning
          ? { started: false, socketPath, warning: "Previous mesh daemon did not stop in time" }
          : await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
      }
      if (res.warning) {
        writeErr(stdout, stderr, json, "restart", `Could not restart Hivra Mesh daemon (${res.warning}).`, {
          recovery_hint: "Run: hivra-mesh doctor",
          data: { restarted: false, ...res },
        });
        return 1;
      }
      writeOut(stdout, json, { ok: true, command: "restart", data: { restarted: true, ...(managed?.restarted ? { managedService: managed.kind } : {}), ...res } }, [
        `Restarted Hivra Mesh daemon (${res.socketPath})`,
      ]);
      return 0;
    }

    if (cmd === "peer-id") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const runtime = flags.runtime !== undefined ? String(flags.runtime) : "local-cli";
      const sessionRef = flags.session !== undefined ? String(flags.session) : undefined;
      const peerId = deriveLocalPeerId({ runtime, cwd, sessionRef, env });
      const gitBranch = detectGitBranchSafe(cwd);
      const data = { peerId, runtime, cwd, gitBranch };
      const lines = [
        `Peer ID: ${peerId}`,
        `  Workspace: ${cwd}${gitBranch ? ` [${gitBranch}]` : ""}`,
      ];
      writeOut(stdout, json, { ok: true, command: "peer-id", data }, lines);
      return 0;
    }

    if (cmd === "sessions") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      if (!ensureMeshFeatureEnabled("sessions")) return 1;
      const runtime = flags.runtime !== undefined ? String(flags.runtime).trim().toLowerCase() : "all";
      if (!VALID_SESSION_RUNTIMES.has(runtime)) {
        throw new Error(`Invalid --runtime "${runtime}". Use all, claude-code, codex, or antigravity.`);
      }
      const limit = flags.limit !== undefined ? parseIntRange(flags.limit, "limit", { min: 1, max: 100 }) : 20;
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : null;
      const { sessions, hiddenCount } = discoverLocalSessionsWithMeta({
        runtime,
        cwd,
        limit,
        includeEphemeral,
        homeDir,
        env,
      });
      saveMeshLsSnapshot(sessions, { cliDir, homeDir, env });
      const data = { runtime, cwd, count: sessions.length, hiddenCount, hidden_count: hiddenCount, sessions };
      const lines = formatMeshThreadTable(sessions, {
        hiddenCount,
        verbose,
        emptyText: `No local coding-agent sessions found (runtime=${runtime}).`,
      });
      writeOut(stdout, json, { ok: true, command: "sessions", data }, lines);
      return 0;
    }

    const DAEMON_BACKED_STANDALONE_COMMANDS = new Set([
      "ls",
      "checkin",
      "send",
      "ask",
      "reply",
      "inbox",
      "thread",
      "alias",
      "wakes",
    ]);
    if (DAEMON_BACKED_STANDALONE_COMMANDS.has(cmd)) {
      if (!ensureMeshFeatureEnabled(rawCmd === "peers" ? "peers" : cmd)) return 1;
      const ensureRes = await ensureMeshDaemon({ socketPath, cliDir: effectiveCliDir, homeDir, env });
      if (ensureRes?.warning) {
        writeErr(stdout, stderr, json, rawCmd === "peers" ? "peers" : cmd, `Mesh daemon unavailable at ${socketPath}: ${ensureRes.warning}`, {
          code: "mesh_daemon_unavailable",
          recovery_hint: "Run: hivra-mesh start (or hivra-mesh doctor)",
        });
        return 1;
      }
    }

    if (cmd === "ls") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      let result;
      try {
        result = await listPeersWithMeta({ socketPath, location, includeEphemeral, timeoutMs: 1500 });
      } catch (err) {
        const message = `Mesh daemon unavailable at ${socketPath}: ${err instanceof Error ? err.message : String(err)}`;
        writeErr(stdout, stderr, json, rawCmd === "peers" ? "peers" : "ls", message, {
          recovery_hint: "Run: hivra-mesh start (or hivra-mesh doctor)",
        });
        return 1;
      }
      saveMeshLsSnapshot(result.peers, { cliDir, homeDir, env });
      const data = {
        socketPath,
        count: result.peers.length,
        hiddenCount: result.hiddenCount,
        hidden_count: result.hiddenCount,
        peers: result.peers,
        offlineAliases: result.offlineAliases,
      };
      const lines = formatMeshThreadTable(result.peers, {
        hiddenCount: result.hiddenCount,
        verbose,
        emptyText: `No active coding threads connected on ${socketPath}.`,
      });
      writeOut(stdout, json, { ok: true, command: rawCmd === "peers" ? "peers" : "ls", data }, lines);
      return 0;
    }

    if (cmd === "checkin") {
      const cwdResolved = path.resolve(flags.cwd !== undefined ? String(flags.cwd) : process.cwd());
      const runtime = flags.runtime !== undefined ? String(flags.runtime).trim() : "local-cli";
      const sessionRef = flags.session !== undefined ? String(flags.session).trim() : undefined;
      const peerId =
        (flags.peer !== undefined && String(flags.peer).trim()) ||
        (positionals[1] ? String(positionals[1]).trim() : "") ||
        deriveLocalPeerId({ runtime, cwd: cwdResolved, sessionRef, env });
      const presenceRes = await reportPresence(
        {
          peer_id: peerId,
          runtime,
          repo_root: cwdResolved,
          repo_label: path.basename(cwdResolved) || "workspace",
          git_branch: detectGitBranchSafe(cwdResolved) || undefined,
          state: flags.state !== undefined ? String(flags.state) : "idle",
          summary: flags.summary !== undefined ? String(flags.summary) : undefined,
          session_ref: sessionRef,
          ttl_ms: 300_000,
        },
        { socketPath, timeoutMs: 1500 },
      );
      let aliasRes = null;
      if (flags.alias !== undefined && String(flags.alias).trim()) {
        aliasRes = await setPeerAlias({ alias: String(flags.alias).trim(), peerId, location: "local" }, { socketPath });
      }
      writeOut(
        stdout,
        json,
        { ok: true, command: "checkin", data: { peer: presenceRes?.peer || { peer_id: peerId }, ...(aliasRes ? { alias: aliasRes.alias } : {}) } },
        [`CHECKED IN  ${peerId}${aliasRes ? ` (alias: ${aliasRes.alias})` : ""}`],
      );
      return 0;
    }

    if (cmd === "send") {
      const rawTarget = positionals[1];
      const body = positionals.slice(2).join(" ").trim();
      if (!rawTarget || !body) {
        throw new Error('Usage: hivra-mesh send <target> "<message>" [--local|--cloud] [--no-ping] [--no-git] [--json]');
      }
      const sendCwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const fromPeerId = flags.from !== undefined ? String(flags.from) : deriveLocalPeerId({ cwd: sendCwd, env });
      const resolved = await resolveMeshTarget(rawTarget, {
        socketPath,
        homeDir,
        cliDir,
        env,
        cwd: sendCwd,
        location,
        fromPeerId,
        autoRegister: true,
        command: "hivra-mesh send",
      });
      if (resolved.status === "ambiguous") {
        writeErr(stdout, stderr, json, "send", resolved.error, {
          code: "ambiguous_peer",
          candidates: resolved.candidates || [],
        });
        return 1;
      }
      if (
        resolved.status === "none" &&
        (isVirtualTargetNeedle(rawTarget) || resolved.code === "cloud_location_required" || (resolved.candidates?.length || 0) > 0)
      ) {
        writeErr(stdout, stderr, json, "send", resolved.error || `No thread matched "${rawTarget}".`, {
          code: resolved.code || "peer_not_found",
          recovery_hint: resolved.recovery_hint || "Run: hivra-mesh ls",
        });
        return 1;
      }
      const targetPeerId = resolved.peer?.peer_id || rawTarget;
      const res = await sendPeerMessage(
        {
          toPeerId: targetPeerId,
          body,
          location: resolved.peer?.location || location,
          fromPeerId,
          threadId: flags.thread !== undefined ? String(flags.thread) : undefined,
          inReplyTo: flags["reply-to"] !== undefined ? String(flags["reply-to"]) : undefined,
          cwd: sendCwd,
          files: flags.files ? String(flags.files).split(",").map((s) => s.trim()).filter(Boolean) : undefined,
          withGit: !flags["no-git"],
          ping: !flags["no-ping"],
          silenceTimeoutMs: flags["silence-timeout"] !== undefined ? Number(flags["silence-timeout"]) : undefined,
          maxDurationMs: flags["max-duration"] !== undefined ? Number(flags["max-duration"]) : undefined,
        },
        { socketPath, env },
      );
      let waitRes = null;
      if (flags.wait !== undefined && res?.envelope?.message_id) {
        const waitMs = Number.isFinite(Number(flags.wait)) ? Number(flags.wait) : 30_000;
        waitRes = await waitForPeerReply(res.envelope.message_id, { timeoutMs: waitMs, socketPath });
      }
      const data = waitRes ? { ...res, wait: waitRes } : res;
      const lines = waitRes?.replied && waitRes.replies?.[0]
        ? [
            `SENT  -> ${res.envelope?.to_peer_id} (message_id: ${res.envelope?.message_id})`,
            `REPLY from ${waitRes.replies[0].from_peer_id}: ${waitRes.replies[0].body}`,
          ]
        : [`SENT  -> ${res.envelope?.to_peer_id} (message_id: ${res.envelope?.message_id}, thread: ${res.envelope?.thread_id})`];
      writeOut(stdout, json, { ok: true, command: "send", data }, lines);
      return 0;
    }

    if (cmd === "ask") {
      const rawTarget = positionals[1];
      const question = positionals.slice(2).join(" ").trim();
      if (!rawTarget || !question) {
        throw new Error('Usage: hivra-mesh ask <latest|antigravity|claude|codex|repo|1|peer> "<question>" [--no-wake] [--timeout <ms>] [--json]');
      }
      const askCwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const fromPeerId = flags.from !== undefined ? String(flags.from) : deriveLocalPeerId({ cwd: askCwd, env });
      const resolved = await resolveMeshTarget(rawTarget, {
        socketPath,
        homeDir,
        cliDir,
        env,
        cwd: askCwd,
        location,
        fromPeerId,
        autoRegister: true,
        command: "hivra-mesh ask",
      });
      if (resolved.status === "ambiguous") {
        writeErr(stdout, stderr, json, "ask", resolved.error, {
          code: "ambiguous_peer",
          candidates: resolved.candidates || [],
        });
        return 1;
      }
      if (resolved.status !== "matched" || !resolved.peer) {
        writeErr(stdout, stderr, json, "ask", resolved.error || `No thread matched "${rawTarget}".`, {
          code: resolved.code || "peer_not_found",
          recovery_hint: resolved.recovery_hint || "Run: hivra-mesh ls",
        });
        return 1;
      }
      const wantWake = !flags["no-wake"];
      const targetPeer = resolved.peer;
      const rtDisplay = formatRuntimeDisplayName(targetPeer.runtime);
      const topicPreview = String(targetPeer.title || targetPeer.summary || targetPeer.repo_label || "").trim().slice(0, 56);
      if (wantWake && !json && targetPeer.location !== "cloud") {
        stderr.write(`Waking ${rtDisplay}${topicPreview ? ` ("${topicPreview}")` : ""}…\n`);
      }
      const startedMs = Date.now();
      const res = await askPeer(
        {
          toPeerId: targetPeer.peer_id,
          question,
          location: targetPeer.location || location,
          fromPeerId,
          threadId: flags.thread !== undefined ? String(flags.thread) : undefined,
          wake: wantWake,
          timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
          silenceTimeoutMs: flags["silence-timeout"] !== undefined ? Number(flags["silence-timeout"]) : undefined,
          maxDurationMs: flags["max-duration"] !== undefined ? Number(flags["max-duration"]) : undefined,
          cwd: askCwd,
          files: flags.files ? String(flags.files).split(",").map((s) => s.trim()).filter(Boolean) : undefined,
          withGit: !flags["no-git"],
        },
        { socketPath, env },
      );
      const elapsedSec = ((Date.now() - startedMs) / 1000).toFixed(1);
      if (wantWake && !res.answer && res.routed === "local_inbox_fallback") {
        const errMsg = res.wake?.reason || res.wake?.error || `Could not wake ${rtDisplay}.`;
        writeErr(stdout, stderr, json, "ask", errMsg, {
          recovery_hint: res.wake?.recovery_hint || "Run: hivra-mesh doctor",
          data: { ...res, target: targetPeer },
        });
        return 1;
      }
      const data = { ...res, target: targetPeer, auto_registered: Boolean(resolved.autoRegistered) };
      const lines = res.answer
        ? [`${rtDisplay} (${elapsedSec}s): ${res.answer.body}`]
        : [`QUEUED question -> ${res.envelope?.to_peer_id} (message_id: ${res.envelope?.message_id})`];
      writeOut(stdout, json, { ok: true, command: "ask", data }, lines);
      return 0;
    }

    if (cmd === "reply") {
      const messageId = positionals[1];
      const body = positionals.slice(2).join(" ").trim();
      if (!messageId || !body) {
        throw new Error('Usage: hivra-mesh reply <message-id> "<reply>" [--from <peer>] [--no-ping] [--json]');
      }
      const res = await replyToPeerMessage(
        {
          messageId,
          body,
          fromPeerId: flags.from !== undefined ? String(flags.from) : undefined,
          cwd: flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd(),
          withGit: !flags["no-git"],
          ping: !flags["no-ping"],
        },
        { socketPath, env },
      );
      writeOut(stdout, json, { ok: true, command: "reply", data: res }, [
        `REPLIED  -> ${res.envelope?.to_peer_id} (in_reply_to: ${res.in_reply_to}, thread: ${res.envelope?.thread_id})`,
      ]);
      return 0;
    }

    if (cmd === "inbox") {
      const shouldAck = flags.peek ? false : Boolean(flags.ack || flags["mark-read"]);
      const explicitPeer = flags.peer !== undefined ? String(flags.peer) : positionals[1] || "";
      if (explicitPeer) {
        const res = await readPeerInbox(explicitPeer, {
          ack: shouldAck,
          includeDelivered: Boolean(flags.all),
          socketPath,
        });
        const lines = res.formatted?.length > 0 ? res.formatted : [`No unread messages for ${explicitPeer}.`];
        writeOut(stdout, json, { ok: true, command: "inbox", data: res }, lines);
        return 0;
      }
      const cwdResolved = path.resolve(flags.cwd !== undefined ? String(flags.cwd) : process.cwd());
      const defaultPeerId = deriveLocalPeerId({ cwd: cwdResolved, env });
      const onlineLocal = await listPeers({ socketPath, location: "local" }).catch(() => []);
      const targetPeerIds = new Set([defaultPeerId]);
      for (const p of onlineLocal) {
        if (p?.repo_root && path.resolve(p.repo_root) === cwdResolved) targetPeerIds.add(p.peer_id);
      }
      const results = await Promise.all(
        [...targetPeerIds].map((pid) => readPeerInbox(pid, { ack: shouldAck, includeDelivered: Boolean(flags.all), socketPath })),
      );
      const messages = results.flatMap((r) => (Array.isArray(r?.messages) ? r.messages : []));
      const formatted = results.flatMap((r) => (Array.isArray(r?.formatted) ? r.formatted : []));
      const data = { peer_id: defaultPeerId, checked_peers: [...targetPeerIds], messages, formatted };
      const lines = formatted.length > 0 ? formatted : [`No unread messages for ${defaultPeerId}.`];
      writeOut(stdout, json, { ok: true, command: "inbox", data }, lines);
      return 0;
    }

    if (cmd === "thread") {
      const threadId = positionals[1];
      if (!threadId) throw new Error("Usage: hivra-mesh thread <thread-id> [--json]");
      const res = await getPeerThread(threadId, { socketPath });
      const lines =
        res.messages?.length > 0
          ? res.messages.map((m) => `[${m.created_at}] ${m.from_peer_id} -> ${m.to_peer_id}: ${m.body}`)
          : [`No messages found for thread ${threadId}.`];
      writeOut(stdout, json, { ok: true, command: "thread", data: res }, lines);
      return 0;
    }

    if (cmd === "alias") {
      const sub = (positionals[1] || "ls").toLowerCase();
      if (sub === "ls" || sub === "list") {
        const aliases = await listPeerAliases({ socketPath });
        const entries = Object.entries(aliases);
        writeOut(
          stdout,
          json,
          { ok: true, command: "alias", data: { count: entries.length, aliases } },
          entries.length === 0 ? ["No aliases configured."] : entries.map(([k, v]) => `${k.padEnd(16)} -> ${v}`),
        );
        return 0;
      }
      if (sub === "set") {
        const aliasName = positionals[2];
        const target = positionals[3];
        if (!aliasName || !target) throw new Error("Usage: hivra-mesh alias set <alias> <peer>");
        const res = await setPeerAlias({ alias: aliasName, peerId: target, location }, { socketPath });
        writeOut(stdout, json, { ok: true, command: "alias", data: res }, [`ALIAS  ${res.alias} -> ${res.peer_id}`]);
        return 0;
      }
      if (sub === "rm" || sub === "remove" || sub === "delete") {
        const aliasName = positionals[2];
        if (!aliasName) throw new Error("Usage: hivra-mesh alias rm <alias>");
        const res = await removePeerAlias(aliasName, { socketPath });
        writeOut(stdout, json, { ok: true, command: "alias", data: res }, [
          res.removed ? `REMOVED  alias ${res.alias}` : `Alias "${res.alias}" was not set.`,
        ]);
        return 0;
      }
      throw new Error("Usage: hivra-mesh alias <ls|set|rm> [alias] [peer]");
    }

    if (cmd === "wakes") {
      const sub = (positionals[1] || "ls").toLowerCase();
      if (sub === "ls" || sub === "list") {
        const res = await listPeerWakes({
          peerId: flags.peer !== undefined ? String(flags.peer) : undefined,
          state: flags.state !== undefined ? String(flags.state) : undefined,
          socketPath,
        });
        const wakes = res.wakes || [];
        const lines =
          wakes.length === 0
            ? ["No active or recent wakes."]
            : wakes.map((w) => `${w.wake_id}  ${w.state.padEnd(10)}  ${w.peer_id}  phase=${w.phase}  elapsed=${Math.round((w.elapsed_ms || 0) / 1000)}s`);
        writeOut(stdout, json, { ok: true, command: "wakes", data: res }, lines);
        return 0;
      }
      if (sub === "status" || sub === "show") {
        const wakeId = positionals[2];
        if (!wakeId) throw new Error("Usage: hivra-mesh wakes status <wake-id>");
        const res = await getPeerWake(wakeId, { socketPath });
        writeOut(stdout, json, { ok: true, command: "wakes", data: res }, [
          `WAKE ${res.wake.wake_id} state=${res.wake.state} phase=${res.wake.phase}`,
        ]);
        return 0;
      }
      if (sub === "cancel") {
        const wakeId = positionals[2];
        if (!wakeId) throw new Error("Usage: hivra-mesh wakes cancel <wake-id>");
        const res = await cancelPeerWake(wakeId, { socketPath });
        writeOut(stdout, json, { ok: true, command: "wakes", data: res }, [
          res.cancelled ? `CANCELLED wake ${wakeId}` : `Wake ${wakeId} is already ${res.wake?.state || "finished"}.`,
        ]);
        return 0;
      }
      if (sub === "pause" || sub === "resume") {
        const target = positionals[2];
        if (!target) throw new Error(`Usage: hivra-mesh wakes ${sub} <peer>`);
        const res = await setPeerWakeQueuePaused(target, sub === "pause", { socketPath });
        writeOut(stdout, json, { ok: true, command: "wakes", data: res }, [
          `${sub.toUpperCase()}D wake queue for ${res.peer_id}`,
        ]);
        return 0;
      }
      throw new Error("Usage: hivra-mesh wakes <ls|status|cancel|pause|resume> [id|peer]");
    }

    if (cmd === "autostart") {
      if (positionals.length > 2) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
      }
      const sub = positionals[1] || "status";
      const platform = flags.platform !== undefined ? String(flags.platform).trim().toLowerCase() : process.platform;
      if (!VALID_PLATFORMS.has(platform)) {
        throw new Error(`Invalid --platform "${platform}". Expected linux, darwin, or win32.`);
      }
      if (sub === "status") {
        const status = getMeshAutostartStatus({ homeDir, platform });
        const lines = [
          `Mesh autostart: ${status.enabled ? "enabled" : "disabled"}`,
          `  Kind: ${status.kind} (${status.platform})`,
          `  File: ${status.filePath}`,
        ];
        writeOut(stdout, json, { ok: true, command: "autostart status", data: status }, lines);
        return 0;
      }
      if (sub === "preview") {
        const cfg = resolveMeshAutostartConfig({
          homeDir,
          platform,
          cliEntryPath: fileURLToPath(import.meta.url),
        });
        const lines = [
          `Autostart unit (${cfg.kind}, ${cfg.platform}): ${cfg.filePath}`,
          "---",
          cfg.content.trimEnd(),
        ];
        writeOut(stdout, json, { ok: true, command: "autostart preview", data: cfg }, lines);
        return 0;
      }
      if (sub === "enable") {
        if (!ensureMeshFeatureEnabled("autostart enable")) return 1;
        const res = enableMeshAutostart({
          homeDir,
          platform,
          cliEntryPath: fileURLToPath(import.meta.url),
          dryRun: Boolean(flags["dry-run"]),
          skipSystemCtl: Boolean(flags["no-systemctl"] || flags["dry-run"]),
        });
        const lines = [
          `${res.dryRun ? "Dry-run enabled" : "Enabled"} mesh autostart (${res.kind}): ${res.filePath}`,
        ];
        writeOut(stdout, json, { ok: true, command: "autostart enable", data: res }, lines);
        return 0;
      }
      if (sub === "disable") {
        const res = disableMeshAutostart({
          homeDir,
          platform,
          dryRun: Boolean(flags["dry-run"]),
          skipSystemCtl: Boolean(flags["no-systemctl"] || flags["dry-run"]),
        });
        const lines = [
          `${res.dryRun ? "Dry-run disabled" : "Disabled"} mesh autostart (${res.kind}): ${res.filePath}`,
        ];
        writeOut(stdout, json, { ok: true, command: "autostart disable", data: res }, lines);
        return 0;
      }
      throw new Error(`Unknown autostart subcommand "${sub}". Use status, preview, enable, or disable.`);
    }

    if (cmd === "stop") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const res = await stopMeshDaemon({ socketPath });
      const lines = [
        res.alreadyStopped
          ? `Mesh daemon is already stopped (${socketPath}).`
          : res.stopped
            ? `Stopped mesh daemon (${socketPath}).`
            : `Mesh daemon is still running (${socketPath}).`,
      ];
      writeOut(stdout, json, { ok: !res.stillRunning, command: "stop", data: res }, lines);
      return res.stillRunning ? 1 : 0;
    }

    if (cmd === "serve") {
      if (normalizedPositionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${normalizedPositionals.slice(1).join(" ")}.`);
      }
      if (!ensureMeshFeatureEnabled("serve")) return 1;
      const maxSunPathBytes = process.platform === "darwin" ? 104 : 108;
      if (process.platform !== "win32" && Buffer.byteLength(socketPath, "utf8") >= maxSunPathBytes) {
        throw new Error(
          `Socket path exceeds Unix sun_path limit (${maxSunPathBytes} bytes): ${socketPath}. Pass a shorter --socket path.`,
        );
      }
      const enableCloudBridge = !flags["no-cloud"];
      const enablePersistence = !flags["no-persist"];

      const daemon = await startMeshDaemon({
        socketPath,
        cliDir,
        homeDir,
        env,
        enableCloudBridge,
        enablePersistence,
      });

      const info = {
        socketPath: daemon.socketPath,
        maxHopDepth: MAX_HOP_DEPTH,
        presenceTtlMs: DEFAULT_PRESENCE_TTL_MS,
        cloudBridge: enableCloudBridge,
        persistence: enablePersistence,
      };

      let cleanupShutdownListeners = () => {};
      const waitForShutdown = new Promise((resolve) => {
        let stopping = false;
        const onServerClose = () => {
          if (stopping) return;
          stopping = true;
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          resolve();
        };
        const shutdown = () => {
          if (stopping) return;
          stopping = true;
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          daemon.server?.off("close", onServerClose);
          Promise.resolve()
            .then(() => daemon.stop())
            .catch(() => {})
            .finally(() => resolve());
        };
        cleanupShutdownListeners = () => {
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          daemon.server?.off("close", onServerClose);
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
        daemon.server?.once("close", onServerClose);
      });

      try {
        writeOut(
          stdout,
          json,
          { ok: true, command: "serve", status: "running", data: info },
          [
            `Hivra Mesh daemon running on ${info.socketPath}`,
            `  Max hop depth: ${info.maxHopDepth}`,
            `  Cloud bridge:  ${info.cloudBridge ? "enabled" : "disabled (local-only)"}`,
            `  Persistence:   ${info.persistence ? "enabled" : "disabled"}`,
            `Press Ctrl+C to stop.`,
          ],
        );
      } catch (err) {
        cleanupShutdownListeners();
        await daemon.stop().catch(() => {});
        throw err;
      }

      await waitForShutdown;
      return 0;
    }

    writeErr(stdout, stderr, json, cmd, `Unknown command "${cmd}". Run "hivra-mesh --help" for usage.`);
    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, json, cmd, message);
    return 2;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  const ignoreEpipe = (err) => {
    if (err && err.code === "EPIPE") {
      process.exitCode = 0;
      return;
    }
    throw err;
  };
  process.stdout.on("error", ignoreEpipe);
  process.stderr.on("error", ignoreEpipe);
  runMeshCli(process.argv.slice(2))
    .then((code) => {
      if (typeof code === "number" && code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      try {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
      process.exitCode = 2;
    });
}
