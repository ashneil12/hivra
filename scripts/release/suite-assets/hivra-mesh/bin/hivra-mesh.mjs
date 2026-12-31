#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getMeshAutostartStatus,
  resolveMeshAutostartConfig,
} from "../services/hivra-cli/src/mesh-autostart.mjs";
import {
  deriveLocalPeerId,
  detectGitBranchSafe,
  isMeshDaemonHealthy,
  listPeersWithMeta,
  readPeerInbox,
  reportPresence,
  resolveMeshSocketPath,
  sendPeerMessage,
  stopMeshDaemon,
} from "../services/hivra-cli/src/mesh-client.mjs";
import {
  DEFAULT_PRESENCE_TTL_MS,
  MAX_HOP_DEPTH,
  startMeshDaemon,
} from "../services/hivra-cli/src/mesh-daemon.mjs";
import { discoverLocalSessions } from "../services/hivra-cli/src/mesh-sessions.mjs";
import {
  DEFAULT_WAKE_SILENCE_MS,
  MAX_WAKE_QUEUE_PER_PEER,
} from "../services/hivra-cli/src/mesh-wake.mjs";

export const MESH_HELP_TEXT = [
  "hivra-mesh - Peer-to-peer local and cloud agent mesh daemon, discovery, and messaging CLI",
  "",
  "Usage:",
  "  hivra-mesh peer-id [--runtime <name>] [--cwd <dir>] [--session-ref <ref>] [--json]",
  "  hivra-mesh sessions [--runtime <all|claude|codex|antigravity>] [--cwd <dir>] [--limit <1..100>] [--json]",
  "  hivra-mesh autostart [--platform <darwin|linux|win32>] [--json]",
  "  hivra-mesh daemon [--socket <path>] [--cli-dir <dir>] [--no-cloud] [--no-persistence] [--json]  (alias: up)",
  "  hivra-mesh status [--socket <path>] [--timeout <100..10000>] [--json]",
  "  hivra-mesh stop [--socket <path>] [--timeout <100..10000>] [--json]",
  "  hivra-mesh peers [--socket <path>] [--location <local|cloud|all>] [--timeout <100..10000>] [--json]",
  "  hivra-mesh presence --peer <id> [--runtime <name>] [--cwd <dir>] [--state <idle|busy>] [--socket <path>] [--json]",
  "  hivra-mesh send --to <peer-id> --message <text> [--from <peer-id>] [--kind <note|question|handoff>] [--socket <path>] [--no-git] [--json]",
  "  hivra-mesh inbox --peer <id> [--ack] [--all] [--socket <path>] [--json]",
  "  hivra-mesh --version",
  "  hivra-mesh --help",
  "",
  "Commands:",
  "  peer-id    Derive a deterministic local peer ID and git branch for a workspace",
  "  sessions   Discover active local coding-agent sessions (Claude Code, Codex, Antigravity)",
  "  autostart  Inspect platform launchd/systemd/Windows autostart configuration (read-only)",
  "  daemon     Start the local mesh Unix-socket HTTP daemon (Ctrl+C to stop cleanly; alias: up)",
  "  status     Check mesh daemon health and socket path",
  "  stop       Request graceful shutdown of a running local mesh daemon",
  "  peers      List active peers registered on the mesh daemon",
  "  presence   Register or refresh a peer's presence record on the mesh daemon",
  "  send       Send a message to a peer on the mesh daemon",
  "  inbox      Read messages from a peer's mesh inbox",
  "",
].join("\n");

const VALUE_FLAGS = new Set([
  "runtime",
  "cwd",
  "session-ref",
  "limit",
  "platform",
  "socket",
  "cli-dir",
  "timeout",
  "location",
  "peer",
  "state",
  "to",
  "from",
  "message",
  "kind",
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "no-cloud",
  "no-persistence",
  "no-git",
  "ack",
  "all",
]);

const ALLOWED_PLATFORMS = new Set(["darwin", "linux", "win32"]);
const ALLOWED_LOCATIONS = new Set(["local", "cloud", "all"]);
const ALLOWED_STATES = new Set(["idle", "busy", "offline"]);
const ALLOWED_KINDS = new Set(["note", "question", "handoff", "reply"]);
const ALLOWED_SESSION_RUNTIMES = new Set(["all", "claude", "claude-code", "codex", "antigravity", "agy"]);

function readMeshVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return "0.1.0";
}

export function parseMeshArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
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

function parseIntRange(raw, label, { min = 1, max = 60_000 } = {}) {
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

function validateSafePathArg(raw, label) {
  const s = String(raw || "");
  if (!s.trim() || s.includes("\0")) {
    throw new Error(`Invalid --${label} path.`);
  }
  return path.resolve(s);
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
  const rawCmd = positionals[0] || "help";
  const aliasMap = {
    up: "daemon",
  };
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

  if (positionals.length > 1) {
    writeErr(
      stdout,
      stderr,
      json,
      cmd,
      `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Run "hivra-mesh --help" for usage.`,
    );
    return 2;
  }

  try {
    const socketPath =
      flags.socket !== undefined
        ? validateSafePathArg(flags.socket, "socket")
        : resolveMeshSocketPath({ env });

    if (cmd === "peer-id") {
      const runtime = flags.runtime !== undefined ? String(flags.runtime).trim() : "custom";
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const sessionRef = flags["session-ref"] !== undefined ? String(flags["session-ref"]).trim() : undefined;
      const peerId = deriveLocalPeerId({ runtime, cwd, sessionRef, env });
      const gitBranch = detectGitBranchSafe(cwd);
      const data = { peerId, runtime, cwd, gitBranch, socketPath };
      writeOut(
        stdout,
        json,
        { ok: true, command: "peer-id", data },
        [
          `Peer ID:    ${peerId}`,
          `Runtime:    ${runtime}`,
          `Workspace:  ${cwd}`,
          `Git branch: ${gitBranch || "none"}`,
        ],
      );
      return 0;
    }

    if (cmd === "sessions") {
      const runtime = flags.runtime !== undefined ? String(flags.runtime).trim().toLowerCase() : "all";
      if (!ALLOWED_SESSION_RUNTIMES.has(runtime)) {
        throw new Error(`Invalid --runtime "${runtime}". Expected one of: all, claude, codex, antigravity.`);
      }
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : null;
      const limit =
        flags.limit !== undefined ? parseIntRange(flags.limit, "limit", { min: 1, max: 100 }) : 20;
      const sessions = discoverLocalSessions({ runtime, cwd, limit, env });
      const data = { runtime, count: sessions.length, sessions };
      const lines =
        sessions.length === 0
          ? [`No local agent sessions found (runtime=${runtime}).`]
          : [
              `Discovered ${sessions.length} local session(s):`,
              ...sessions.map(
                (s) =>
                  `  - [${s.runtime || "unknown"}] ${s.sessionId || s.id || "?"} (${s.cwd || s.workspace || "unknown cwd"})`,
              ),
            ];
      writeOut(stdout, json, { ok: true, command: "sessions", data }, lines);
      return 0;
    }

    if (cmd === "autostart") {
      const platform = flags.platform !== undefined ? String(flags.platform).trim() : process.platform;
      if (!ALLOWED_PLATFORMS.has(platform)) {
        throw new Error(`Invalid --platform "${platform}". Expected darwin, linux, or win32.`);
      }
      const status = getMeshAutostartStatus({ platform });
      const cfg = resolveMeshAutostartConfig({ platform });
      const data = { ...status, logDir: cfg.logDir };
      writeOut(
        stdout,
        json,
        { ok: true, command: "autostart", data },
        [
          `Autostart: ${status.enabled ? "enabled" : "not enabled"} (${status.kind}, ${status.platform})`,
          `Unit file: ${status.filePath}`,
          `Log dir:   ${cfg.logDir}`,
        ],
      );
      return 0;
    }

    if (cmd === "status") {
      const timeoutMs =
        flags.timeout !== undefined ? parseIntRange(flags.timeout, "timeout", { min: 100, max: 10_000 }) : 1000;
      const healthy = await isMeshDaemonHealthy({ socketPath, timeoutMs });
      const autostart = getMeshAutostartStatus();
      const data = {
        running: healthy,
        socketPath,
        maxHopDepth: MAX_HOP_DEPTH,
        presenceTtlMs: DEFAULT_PRESENCE_TTL_MS,
        wakeSilenceMs: DEFAULT_WAKE_SILENCE_MS,
        maxWakeQueuePerPeer: MAX_WAKE_QUEUE_PER_PEER,
        autostart,
      };
      writeOut(
        stdout,
        json,
        { ok: true, command: "status", data },
        [
          `Mesh daemon: ${healthy ? "running" : "stopped"}`,
          `Socket:      ${socketPath}`,
          `Invariants:  max_hop_depth=${MAX_HOP_DEPTH}, presence_ttl=${DEFAULT_PRESENCE_TTL_MS}ms, wake_queue=${MAX_WAKE_QUEUE_PER_PEER}`,
          `Autostart:   ${autostart.enabled ? "enabled" : "not enabled"} (${autostart.kind})`,
        ],
      );
      return 0;
    }

    if (cmd === "stop") {
      const timeoutMs =
        flags.timeout !== undefined ? parseIntRange(flags.timeout, "timeout", { min: 100, max: 10_000 }) : 1500;
      const result = await stopMeshDaemon({ socketPath, timeoutMs });
      writeOut(
        stdout,
        json,
        { ok: true, command: "stop", data: result },
        [
          result.alreadyStopped
            ? `Mesh daemon is already stopped (${socketPath}).`
            : `Mesh daemon stopped (${socketPath}).`,
        ],
      );
      return 0;
    }

    if (cmd === "daemon") {
      const cliDir =
        flags["cli-dir"] !== undefined ? validateSafePathArg(flags["cli-dir"], "cli-dir") : undefined;
      const daemon = await startMeshDaemon({
        socketPath,
        cliDir,
        env,
        enableCloudBridge: !flags["no-cloud"],
        enablePersistence: !flags["no-persistence"],
        autoWakeOnSend: false,
        autoNotifyOnSend: false,
      });

      const info = {
        socketPath: daemon.socketPath,
        cloudBridge: !flags["no-cloud"],
        persistence: !flags["no-persistence"],
        maxHopDepth: MAX_HOP_DEPTH,
        presenceTtlMs: DEFAULT_PRESENCE_TTL_MS,
        wakeSilenceMs: DEFAULT_WAKE_SILENCE_MS,
        maxWakeQueuePerPeer: MAX_WAKE_QUEUE_PER_PEER,
      };

      let cleanupShutdownListeners = () => {};
      const waitForShutdown = new Promise((resolve) => {
        let stopping = false;
        const shutdown = () => {
          if (stopping) return;
          stopping = true;
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          Promise.resolve()
            .then(() => daemon.stop())
            .catch(() => {})
            .finally(() => resolve());
        };
        cleanupShutdownListeners = () => {
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });

      try {
        writeOut(
          stdout,
          json,
          { ok: true, command: "daemon", status: "running", data: info },
          [
            `Hivra Mesh daemon running`,
            `  Socket:      ${info.socketPath}`,
            `  Cloud sync:  ${info.cloudBridge ? "enabled" : "disabled"}`,
            `  Persistence: ${info.persistence ? "enabled" : "disabled"}`,
            `  Max hops:    ${info.maxHopDepth}`,
            `Press Ctrl+C to stop.`,
          ],
        );
      } catch (err) {
        cleanupShutdownListeners();
        await Promise.resolve()
          .then(() => daemon.stop())
          .catch(() => {});
        throw err;
      }

      await waitForShutdown;
      return 0;
    }

    if (cmd === "peers") {
      const timeoutMs =
        flags.timeout !== undefined ? parseIntRange(flags.timeout, "timeout", { min: 100, max: 10_000 }) : 1500;
      const location = flags.location !== undefined ? String(flags.location).trim().toLowerCase() : undefined;
      if (location !== undefined && !ALLOWED_LOCATIONS.has(location)) {
        throw new Error(`Invalid --location "${location}". Expected local, cloud, or all.`);
      }
      const res = await listPeersWithMeta({
        socketPath,
        location: location === "all" ? undefined : location,
        timeoutMs,
      });
      const data = { socketPath, count: res.peers.length, peers: res.peers, offlineAliases: res.offlineAliases };
      const lines =
        res.peers.length === 0
          ? [`No active peers on mesh daemon (${socketPath}).`]
          : [
              `Active peers (${res.peers.length}):`,
              ...res.peers.map((p) => `  - ${p.peer_id} [${p.runtime || "custom"}] (${p.state || "idle"})`),
            ];
      writeOut(stdout, json, { ok: true, command: "peers", data }, lines);
      return 0;
    }

    if (cmd === "presence") {
      if (!flags.peer) {
        throw new Error('Missing --peer <id>. Usage: hivra-mesh presence --peer <id> [--runtime <name>] [--socket <path>]');
      }
      const timeoutMs =
        flags.timeout !== undefined ? parseIntRange(flags.timeout, "timeout", { min: 100, max: 10_000 }) : 1500;
      const state = flags.state !== undefined ? String(flags.state).trim().toLowerCase() : "idle";
      if (!ALLOWED_STATES.has(state)) {
        throw new Error(`Invalid --state "${state}". Expected idle, busy, or offline.`);
      }
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const runtime = flags.runtime !== undefined ? String(flags.runtime).trim() : "custom";
      const record = {
        peer_id: String(flags.peer).trim(),
        runtime,
        state,
        repo_root: cwd,
        host_label: os.hostname(),
      };
      const res = await reportPresence(record, { socketPath, timeoutMs });
      writeOut(
        stdout,
        json,
        { ok: true, command: "presence", data: res },
        [`Presence updated for "${record.peer_id}" (${runtime}, ${state}).`],
      );
      return 0;
    }

    if (cmd === "send") {
      if (!flags.to) {
        throw new Error('Missing --to <peer-id>. Usage: hivra-mesh send --to <peer-id> --message <text> [--socket <path>]');
      }
      if (!flags.message) {
        throw new Error('Missing --message <text>. Usage: hivra-mesh send --to <peer-id> --message <text> [--socket <path>]');
      }
      const kind = flags.kind !== undefined ? String(flags.kind).trim().toLowerCase() : "note";
      if (!ALLOWED_KINDS.has(kind)) {
        throw new Error(`Invalid --kind "${kind}". Expected note, question, handoff, or reply.`);
      }
      const timeoutMs =
        flags.timeout !== undefined ? parseIntRange(flags.timeout, "timeout", { min: 100, max: 10_000 }) : 4000;
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const res = await sendPeerMessage(
        {
          toPeerId: String(flags.to).trim(),
          body: String(flags.message),
          fromPeerId: flags.from !== undefined ? String(flags.from).trim() : undefined,
          kind,
          cwd,
          withGit: !flags["no-git"],
          ping: false,
        },
        { socketPath, env, timeoutMs },
      );
      writeOut(
        stdout,
        json,
        { ok: true, command: "send", data: res },
        [`Sent ${kind} message to "${flags.to}" (id=${res?.message?.id || res?.id || "ok"}).`],
      );
      return 0;
    }

    if (cmd === "inbox") {
      if (!flags.peer) {
        throw new Error('Missing --peer <id>. Usage: hivra-mesh inbox --peer <id> [--ack] [--all] [--socket <path>]');
      }
      const timeoutMs =
        flags.timeout !== undefined ? parseIntRange(flags.timeout, "timeout", { min: 100, max: 10_000 }) : 1500;
      const res = await readPeerInbox(String(flags.peer).trim(), {
        ack: Boolean(flags.ack),
        includeDelivered: Boolean(flags.all),
        socketPath,
        timeoutMs,
      });
      const messages = Array.isArray(res?.messages) ? res.messages : Array.isArray(res) ? res : [];
      const data = { peer: flags.peer, count: messages.length, messages };
      const lines =
        messages.length === 0
          ? [`Inbox for "${flags.peer}" is empty.`]
          : [
              `Inbox for "${flags.peer}" (${messages.length} message(s)):`,
              ...messages.map((m) => `  - [${m.kind || "note"}] from ${m.from_peer_id || m.fromPeerId || "?"}: ${m.body || ""}`),
            ];
      writeOut(stdout, json, { ok: true, command: "inbox", data }, lines);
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
