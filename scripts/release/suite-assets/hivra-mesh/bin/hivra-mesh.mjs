#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  disableMeshAutostart,
  enableMeshAutostart,
  getMeshAutostartStatus,
  resolveMeshAutostartConfig,
} from "../services/hivra-cli/src/mesh-autostart.mjs";
import {
  deriveLocalPeerId,
  detectGitBranchSafe,
  isMeshDaemonHealthy,
  listPeersWithMeta,
  stopMeshDaemon,
} from "../services/hivra-cli/src/mesh-client.mjs";
import {
  DEFAULT_PRESENCE_TTL_MS,
  MAX_HOP_DEPTH,
  resolveMeshSocketPath,
  startMeshDaemon,
} from "../services/hivra-cli/src/mesh-daemon.mjs";
import { discoverLocalSessions } from "../services/hivra-cli/src/mesh-sessions.mjs";
import {
  DEFAULT_WAKE_SILENCE_MS,
  MAX_WAKE_QUEUE_PER_PEER,
} from "../services/hivra-cli/src/mesh-wake.mjs";

export const MESH_HELP_TEXT = [
  "hivra-mesh - Peer-to-peer local and cloud agent mesh daemon, session discovery, and wake router CLI",
  "",
  "Usage:",
  "  hivra-mesh status [--socket <path>] [--home <dir>] [--json]",
  "  hivra-mesh peer-id [--runtime <name>] [--cwd <dir>] [--session <ref>] [--json]",
  "  hivra-mesh sessions [--runtime all|claude-code|codex|antigravity] [--cwd <dir>] [--limit <1..100>] [--home <dir>] [--json]",
  "  hivra-mesh peers [--socket <path>] [--location local|cloud] [--json]",
  "  hivra-mesh autostart [status|preview|enable|disable] [--platform linux|darwin|win32] [--home <dir>] [--dry-run] [--no-systemctl] [--json]",
  "  hivra-mesh serve [--socket <path>] [--cli-dir <dir>] [--home <dir>] [--no-cloud] [--no-persist] [--json]  (alias: daemon)",
  "  hivra-mesh stop [--socket <path>] [--json]",
  "  hivra-mesh --version",
  "  hivra-mesh --help",
  "",
  "Commands:",
  "  status     Check local mesh daemon health, socket path, autostart state, and protocol invariants",
  "  peer-id    Derive the deterministic local peer ID and git branch for a workspace/runtime",
  "  sessions   Discover recent local coding-agent sessions (Claude Code, Codex, Antigravity)",
  "  peers      Query live peers and offline aliases from a running local mesh daemon",
  "  autostart  Inspect, preview, enable, or disable OS login autostart (systemd/launchd/Windows)",
  "  serve      Start the local mesh HTTP daemon over a Unix socket (Ctrl+C to stop cleanly; alias: daemon)",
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
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "dry-run",
  "no-systemctl",
  "no-cloud",
  "no-persist",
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

function writeErr(stdout, stderr, json, cmd, message) {
  try {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, command: cmd, error: message }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${message}\n`);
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
  { stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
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
    positionals[0] === "mesh" && positionals[1] === "serve" ? positionals.slice(1) : positionals;
  const rawCmd = normalizedPositionals[0] || "help";
  const aliasMap = { daemon: "serve" };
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
    const socketPath =
      flags.socket !== undefined
        ? path.resolve(String(flags.socket))
        : resolveMeshSocketPath({ homeDir, env });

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
      const runtime = flags.runtime !== undefined ? String(flags.runtime).trim().toLowerCase() : "all";
      if (!VALID_SESSION_RUNTIMES.has(runtime)) {
        throw new Error(`Invalid --runtime "${runtime}". Use all, claude-code, codex, or antigravity.`);
      }
      const limit = flags.limit !== undefined ? parseIntRange(flags.limit, "limit", { min: 1, max: 100 }) : 20;
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : null;
      const sessions = discoverLocalSessions({ runtime, cwd, limit, homeDir, env });
      const data = { runtime, cwd, count: sessions.length, sessions };
      const lines =
        sessions.length === 0
          ? [`No local coding-agent sessions found (runtime=${runtime}).`]
          : [
              `Discovered ${sessions.length} local session(s):`,
              ...sessions.map(
                (s) => `  - [${s.runtime}] ${s.session_id} (${s.repo_label || "unknown"}) - ${s.title}`,
              ),
            ];
      writeOut(stdout, json, { ok: true, command: "sessions", data }, lines);
      return 0;
    }

    if (cmd === "peers") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const location = flags.location !== undefined ? String(flags.location).trim().toLowerCase() : undefined;
      if (location !== undefined && !VALID_LOCATIONS.has(location)) {
        throw new Error(`Invalid --location "${location}". Expected "local" or "cloud".`);
      }
      let result;
      try {
        result = await listPeersWithMeta({ socketPath, location, timeoutMs: 1500 });
      } catch (err) {
        const message = `Mesh daemon unavailable at ${socketPath}: ${err instanceof Error ? err.message : String(err)}`;
        writeErr(stdout, stderr, json, "peers", message);
        return 1;
      }
      const data = {
        socketPath,
        count: result.peers.length,
        peers: result.peers,
        offlineAliases: result.offlineAliases,
      };
      const lines =
        result.peers.length === 0
          ? [`No active peers connected on ${socketPath}.`]
          : [
              `Active peers (${result.peers.length}):`,
              ...result.peers.map((p) => `  - ${p.peer_id} [${p.state || "online"}] (${p.runtime || "agent"})`),
            ];
      writeOut(stdout, json, { ok: true, command: "peers", data }, lines);
      return 0;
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
      const maxSunPathBytes = process.platform === "darwin" ? 104 : 108;
      if (process.platform !== "win32" && Buffer.byteLength(socketPath, "utf8") >= maxSunPathBytes) {
        throw new Error(
          `Socket path exceeds Unix sun_path limit (${maxSunPathBytes} bytes): ${socketPath}. Pass a shorter --socket path.`,
        );
      }
      const cliDir = flags["cli-dir"] !== undefined ? path.resolve(String(flags["cli-dir"])) : undefined;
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
