import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runDoctor, writeDoctorSupportBundle } from "./doctor.mjs";
import { DESIGN_HELP_TEXT, runDesignCommand } from "./design.mjs";
import { SANDBOX_HELP_TEXT, runSandboxCommand } from "./sandbox.mjs";
import {
  ACCESS_HELP_TEXT,
  ATTESTATION_HELP_TEXT,
  runAccessCommand,
  runAttestationCommand,
} from "./access.mjs";
import { createEgressAllowlistProxy, DEFAULT_AGENT_EGRESS_ALLOWLIST } from "./egress-proxy.mjs";
import { exportAgentBundle, importAgentBundle } from "./portable-bundle.mjs";
import { getBrowserSuperpowerStatus, runIsolatedBrowser } from "./browser.mjs";
import { buildStarterQaPlan, captureBuildStamp, clearQaCookieProfile, importScopedQaCookies, listQaCookieProfiles, runQaPlan, verifyQaReceipt } from "./qa/index.mjs";
import {
  auditWorkspaceDiff,
  buildBlindReviewPacket,
  closeTaskContract,
  createTaskContract,
  evaluateCompletionGate,
  getActiveLedgerRules,
  getFreshReviewVerdicts,
  importQaReceiptAsEvidence,
  listFailurePatterns,
  loadActiveContract,
  recordFailurePattern,
  recordReviewVerdict,
  recordTrajectoryEvent,
  registerProtectedSuite,
  runAndRecordEvidence,
  runDiffMutationProbe,
  runProtectedSuite,
} from "./accountability/index.mjs";
import { detectTailnetStatus } from "./tailnet.mjs";
import {
  defaultMcpServerEntry,
  detectCodingAgents,
  formatCodexTomlBlock,
  installHivraForAgents,
  normalizeMcpProfile,
  uninstallAgentHooks,
  uninstallHivraForAgents,
} from "./agent-installer.mjs";
import { buildUniversalAgentJoinPack } from "./agent-invite.mjs";
import {
  detectCliInstallation,
  installCliShim,
  uninstallCliShim,
} from "./cli-installer.mjs";
import {
  DEFAULT_FEATURES,
  FEATURE_IDS,
  isFeatureEnabled,
  loadCliConfig,
  loadFeatures,
  loadOrCreateHostIdentity,
  resolveCliDir,
  saveCliConfig,
  saveFeatures,
  stripTrailingSlashes,
} from "./config.mjs";
import {
  formatGroupedPeerRoster,
  partitionPeersByLocation,
  resolvePeerMatch,
} from "../../hivra-agent-link/src/peer-roster.mjs";
import {
  applyFeatureToggle,
  inspectFeaturesStatus,
} from "./features.mjs";
import { bootstrapHostNode, formatGpuLabel } from "./host-bootstrap.mjs";
import { startHostDaemon } from "./host-daemon.mjs";
import {
  exchangeOneTimeCode,
  HubClient,
  loginSelfHost,
  loginWithBrowser,
} from "./hub-client.mjs";
import {
  collectLocalCapabilities,
  collectLocalCapabilitiesAsync,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DISCOVERY_PORT,
  discoverLanHosts,
  listLanIpv4Addresses,
} from "./lan-discovery.mjs";
import { startMcpStdio } from "./mcp-server.mjs";
import { inspectActiveRepoCheckpoint } from "./local-memory.mjs";
import { autoEnrollSharedMemory, getSharedMemoryLocalStatus, runMemoryCommand } from "./memory-bridge.mjs";
import {
  disableMeshAutostart,
  enableMeshAutostart,
  getMeshAutostartStatus,
} from "./mesh-autostart.mjs";
import { discoverLocalSessions } from "./mesh-sessions.mjs";
import {
  approveMeshJoinCode,
  askPeer,
  broadcastPeerMessage,
  cancelPeerWake,
  deriveLocalPeerId,
  detectGitBranchSafe,
  ensureMeshDaemon,
  fetchPeerArtifact,
  getMeshChannel,
  getPeerHistory,
  listPeerConversations,
  readPeerConversation,
  syncPeerConversations,
  getPeerMessageReceipt,
  getPeerThread,
  getPeerWake,
  isMeshDaemonHealthy,
  joinMeshLocally,
  listMeshChannels,
  listPeerAliases,
  listPeers,
  listPeersWithMeta,
  listPeerWakes,
  postMeshChannel,
  readPeerInbox,
  removePeer,
  removePeerAlias,
  replyToPeerMessage,
  reportPresence,
  resolveMeshSocketPath,
  setPeerWakeQueuePaused,
  updateMeshChannelMembers,
  upsertMeshChannel,
  runAgentHook,
  sendPeerMessage,
  setPeerAlias,
  sharePeerArtifact,
  waitForPeerReply,
  stopMeshDaemon,
  streamMeshEvents,
} from "./mesh-client.mjs";
import { startMeshDaemon } from "./mesh-daemon.mjs";
import { handleCuaTool, stopAllCuaBackends } from "./cua/index.mjs";
import { listLocalMoveRecords, moveToCloud, moveToLocal, rollbackLocalMove } from "./move-engine.mjs";
import { planPowerPolicy, restorePowerPolicy } from "./power-policy.mjs";
import {
  callSessionApi,
  checkSessionDaemonHealth,
  findCompanionBinary,
  readAgentPolicy,
  runSessionCliPassthrough,
} from "./session-bridge.mjs";
import {
  applyAgentSubnet,
  DEFAULT_AGENT_NETWORK_NAME,
  inspectAgentSubnet,
  pickNonCollidingSubnet,
  planAgentSubnet,
} from "./sandbox-network.mjs";

const SESSION_PASSTHROUGH_COMMANDS = new Set([
  "attach",
  "term",
  "inbox",
  "cp",
  "forward",
  "ui",
  "do",
  "api",
  "server",
]);

const CLI_DIRNAME = path.dirname(fileURLToPath(import.meta.url));
const CLI_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(CLI_DIRNAME, "..", "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "dry-run",
  "local-only",
  "no-browser",
  "no-agents",
  "no-power",
  "no-commands",
  "no-screen",
  "restore-power",
  "gpu",
  "no-overflow",
  "lid-closed",
  "no-lid-closed",
  "lan",
  "enabled",
  "disabled",
  "clear-cmd",
  "verify",
  "no-mcp",
  "with-mcp",
  "accept-memory-consent",
  "local",
  "cloud",
  "wake",
  "ack",
  "all",
  "pinned",
  "stdin-json",
  "launch",
  "no-hooks",
  "screenshot",
  "base64",
  "window-relative",
  "clear-first",
  "no-clear",
  "no-static-text",
  "include-static-text",
  "force-pointer",
  "require-screen",
  "onscreen-only",
  "observe-after",
  "screenshot-after",
  "no-mesh",
  "no-memory",
  "keep-auth",
  "with-git",
  "no-start-session",
  "no-git",
  "no-autostart",
  "no-ping",
  "mark-read",
  "peek",
  "diff",
  "include-transcripts",
  "force",
  "bg",
  "no-verify",
  "no-models",
  "no-auto-claim",
  "postgres",
  "prefer-postgres",
  "allow-docker",
  "refresh-cache-only",
  "checkpoint",
  "no-lan",
  "global",
  "allow-partial",
  "live-qa",
  "blind-review",
  "protected-suite",
  "mutate",
  "include-video",
  "watch",
  "refresh",
  "claude",
  "codex",
  "attach",
  "no-shallow",
  "no-refresh",
  "no-browser",
  "verify",
  "sandbox",
  "yes",
]);

const KNOWN_CLI_FLAGS = new Set([
  ...BOOLEAN_FLAGS,
  "accept-memory-consent", "access", "ack", "action", "actor", "actual-count", "actual-state",
  "actualCount", "actualState", "address", "agent", "agents", "alias", "all", "allow",
  "allow-docker", "allow-domains", "allow-partial", "allowPartial", "api-key", "api-key-env",
  "app", "app-name", "apply", "apply-mode", "artifacts", "assigned-to", "attach", "ban",
  "base64", "before", "bg", "billing", "blind-review", "body", "brain-state-dir", "brief",
  "brief-file", "bundle", "bundle-id", "category", "checkpoint", "checkpoint-id", "cidr",
  "claim", "claim-token", "claude", "clear-cmd", "clear-first", "client", "cloud", "cmd",
  "code", "codex", "combo", "command", "computer", "config", "connect-ports", "constraint",
  "constraints", "cookie-profile", "count", "cpu", "cursor", "cwd", "daemon-port", "delivery",
  "deny", "dev-cmd", "diff", "dir", "disabled", "discovery-port", "domain", "dry-run",
  "egress", "email", "enabled", "env", "env-from", "expect", "expect-state", "expect-unit",
  "expectState", "expected-count", "expected-revision", "expectedCount", "expose", "feedback",
  "file", "files", "finding", "for", "force", "force-pointer", "from", "from-env", "global",
  "goal", "goal-contract", "goalContract", "gpu", "grantee", "grantee-type", "health-path",
  "help", "hmac-env", "host", "hub", "id", "idempotency-key", "idle-timeout",
  "include-static-text", "include-transcripts", "include-video", "instance", "instruction",
  "instructions", "interval", "isolation", "json", "keep-auth", "kind", "label", "lan",
  "launch", "lead", "lid-closed", "limit", "live-qa", "local", "local-memory-dir",
  "local-only", "mark-read", "max-duration", "max-mutants", "max-pages", "members", "memory",
  "memory-scope", "message", "min-ram", "mode", "model", "models", "modifiers", "mount-point",
  "move-id", "mutate", "name", "network", "new-slug", "next", "no-agents", "no-auto-claim",
  "no-autostart", "no-browser", "no-clear", "no-commands", "no-git", "no-hooks", "no-lan",
  "no-lid-closed", "no-mcp", "no-memory", "no-mesh", "no-models", "no-overflow", "no-ping",
  "no-power", "no-refresh", "no-revoke", "no-screen", "no-shallow", "no-start-session",
  "no-static-text", "no-verify", "note", "observe-after", "offset", "onscreen-only", "out",
  "packet", "parent", "password-env", "path", "peek", "peer", "phase", "pinned", "pitch",
  "pitch-count", "plan", "port", "ports", "postgres", "prefer-postgres", "preset",
  "preview-slug", "priority", "profile", "project", "prompt", "proof-screenshot", "protect",
  "protected-suite", "provider", "q", "query", "ram", "reason", "receipt", "redesign-url",
  "ref", "refresh", "refresh-cache-only", "remote-cwd", "reply-to", "repo", "repro", "req",
  "request-id", "require", "require-screen", "response", "restore-power", "reviewer", "risk",
  "role", "run", "runtime", "sandbox", "scope", "scopes", "screenshot", "screenshot-after",
  "screenshot-path", "secrets-env", "selection-mode", "service", "session", "session-id",
  "share-uri", "sidecar-url", "silence-timeout", "since-days", "site-type", "size", "slug",
  "socket", "source", "sources", "starter", "state", "state-dir", "status", "stdin",
  "stdin-json", "subnet", "summary", "sync", "tag", "tags", "tail", "target", "target-id",
  "text", "thread", "threshold", "tier", "timeout", "title", "to", "token", "token-env",
  "ttl", "type", "until", "url", "verdict", "verified", "verify", "version", "video-model",
  "video-provider", "video-source", "wait", "wake", "watch", "window-relative", "with-git",
  "with-mcp", "workspace", "yes",
  "window-id", "windowId", "pid", "max-elements", "max-width", "max-height",
  "x", "y", "delta-x", "delta-y", "from-x", "from-y", "to-x", "to-y",
  "timeout-ms", "max-steps",
]);

const ROOT_ALLOWED_FLAGS = new Set(["help", "version", "json", "state-dir"]);
const REPEATABLE_STRING_FLAGS = new Set(["verified", "run", "constraint", "constraints", "next", "expect", "req", "allow", "protect", "finding", "path", "expose", "ports", "scope", "scopes"]);
const STRING_VALUE_FLAGS = new Set([
  "body",
  "slug",
  "tags",
  "note",
  "reason",
  "verified",
  "run",
  "constraint",
  "constraints",
  "next",
  "expect",
  "expected-count",
  "actual-count",
  "expect-state",
  "actual-state",
  "expect-unit",
  "title",
  "message",
  "req",
  "allow",
  "protect",
  "finding",
  "path",
  "cmd",
  "command",
  "stdin",
  "verdict",
  "ban",
  "receipt",
]);

function lastStringFlag(value) {
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      if (typeof value[i] === "string" && value[i].trim()) return value[i];
    }
    return undefined;
  }
  return typeof value === "string" ? value : undefined;
}
const DAEMON_BACKED_PEER_SUBCOMMANDS = new Set([
  "",
  "ls",
  "list",
  "checkin",
  "status",
  "send",
  "ask",
  "reply",
  "receipt",
  "thread",
  "share",
  "fetch",
  "inbox",
  "broadcast",
  "alias",
  "watch",
  "wakes",
  "wake",
  "channel",
  "channels",
]);

function parsePositiveIntFlag(raw, fallback, label, { min = 1, max = 65535 } = {}) {
  if (raw === undefined) return fallback;
  if (typeof raw === "boolean") {
    throw new Error(`--${label} requires a numeric value.`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid --${label}: must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function remoteCommandStartIndex(positionals, flags) {
  const cmd = positionals[0];
  const sub = positionals[1];
  if (cmd === "exec") {
    return typeof flags.computer === "string" && flags.computer.trim() ? 1 : 2;
  }
  if (cmd === "jobs" && sub === "start") {
    return 3;
  }
  if (cmd === "fleet" && sub === "dispatch") {
    return 2;
  }
  if ((cmd === "sandbox" || cmd === "sandboxes") && sub === "exec") {
    return 3;
  }
  return Infinity;
}

export function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  let passthrough = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (passthrough) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      passthrough = true;
      continue;
    }
    if (positionals.length > remoteCommandStartIndex(positionals, flags)) {
      positionals.push(token);
      continue;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === "-v") {
      flags.version = true;
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      const isMemNonCheckpoint = (positionals[0] === "mem" || positionals[0] === "memory") && positionals[1] !== "checkpoint";
      const isSandboxCmd = positionals[0] === "sandbox" || positionals[0] === "sandboxes";
      const isRepeatable = (k) =>
        (REPEATABLE_STRING_FLAGS.has(k) && !isMemNonCheckpoint) || (isSandboxCmd && k === "env");
      if (eqIdx !== -1) {
        const key = body.slice(0, eqIdx);
        const val = body.slice(eqIdx + 1);
        if (isRepeatable(key)) {
          if (Array.isArray(flags[key])) flags[key].push(val);
          else if (typeof flags[key] === "string") flags[key] = [flags[key], val];
          else flags[key] = val;
        } else {
          flags[key] = val;
        }
      } else {
        const key = body;
        const next = argv[i + 1];
        const isContextualBoolean = key === "verified" && isMemNonCheckpoint;
        if (BOOLEAN_FLAGS.has(key) || isContextualBoolean) {
          if (next === "true" || next === "false") {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        } else if (next === undefined || (next.startsWith("--") && !STRING_VALUE_FLAGS.has(key))) {
          flags[key] = true;
        } else if (isRepeatable(key)) {
          if (Array.isArray(flags[key])) flags[key].push(next);
          else if (typeof flags[key] === "string") flags[key] = [flags[key], next];
          else flags[key] = next;
          i += 1;
        } else {
          flags[key] = next;
          i += 1;
        }
      }
    } else {
      positionals.push(token);
      if (positionals.length > remoteCommandStartIndex(positionals, flags)) {
        passthrough = true;
      }
    }
  }
  return { positionals, flags };
}

export function flagBool(value, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (s === "false" || s === "0" || s === "no" || s === "off" || s === "") return false;
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
  return Boolean(value);
}

function emit(payload, { json = false, lines = null, stdout = process.stdout } = {}) {
  if (json) {
    stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  if (Array.isArray(lines)) {
    for (const line of lines) stdout.write(`${line}\n`);
    return;
  }
  stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function helpText() {
  return [
    "Hivra CLI — one command for persistent terminals, cloud sandboxes, home laptops, and coding agents.",
    "",
    "Quick start:",
    "  hivra login [--url <url>] [--tier observe|workspace-coop|fleet-operator] [--no-agents] [--no-browser]",
    "  hivra setup [--no-mcp|--with-mcp] [--no-hooks] [--no-mesh] [--no-memory] [--tier ...] [--profile full|core] [--accept-memory-consent] [--dry-run] [--json]",
    "  hivra features [list|enable|disable|reset] [feature|all] [--json]         Enable/disable Hivra features",
    "  hivra cli <status|install|uninstall> [--dir <path>] [--dry-run] [--json]  Install/check standalone CLI on PATH",
    "  hivra mesh <start|stop|restart|status|serve|autostart> [--json]           Manage local agent mesh daemon",
    "  hivra mem <brief|recall|remember|read|forget|list|checkpoint|mode|gbrain|sync-cloud|handoff|claim|backfill|scan|status>",
    "  hivra checkpoint \"<goal>\" (--verified \"<check>\" | --run \"<cmd>\") [--expect \"<cmd/condition>\"] [--expected-count <n>] [--expect-state <s>] [--constraint \"...\"] [--next \"...\"] [--json]",
    "  hivra peer <ls|checkin|status|send|reply|receipt|thread|share|fetch|ask|broadcast|inbox|wakes|channel|sessions|alias|watch|invite>",
    "  hivra move <cloud|local|status|rollback> [--mode transfer|delegate]       Local <-> Cloud Lift-and-Shift",
    "  hivra cua <setup|windows|see|action|run> [--app <name>] [--json]          Cross-OS Computer Use (macOS/Win/Linux)",
    "  hivra qa <init|run|verify|cookies> [plan.json] [--checkpoint] [--json]    Tamper-Evident Multi-Surface QA Harness",
    "  hivra browser <status|goto|screenshot> [url] [--json]                     Isolated / Cloud Browser automation",
    "  hivra sandbox <new|ls|inspect|attach|exec|ports|start|stop|rm> [args...] [--json]",
    "  hivra design <create|list|status|watch|select|iterate|steer|rollback|resume|export|cancel> [args...] [--json]",
    "  hivra uninstall [--keep-auth] [--dry-run] [--json]                        Cleanly disable hooks, MCP & mesh",
    "  hivra guide [--json]                  Plain-English summary of everything connected right now",
    "  hivra doctor [--json]                 End-to-end health check",
    "  hivra status [--json] | hivra version [--json]",
    "",
    "Persistent terminals (survive disconnects, attach from any terminal):",
    "  hivra attach [session]                Attach to a persistent terminal (Ctrl+] to detach)",
    "  hivra term <new|ls|run|capture|send|close> [args...]",
    "  hivra inbox                           Show terminals and agents waiting for your input",
    "  hivra cp | forward | ui | do | api | server",
    "",
    "Coding agents:",
    "  hivra agents status [--json]",
    "  hivra agents install [--hub <url> --code <hvx_...>] [--tier workspace-coop] [--profile full|core] [--agent <list|all>] [--config <path>] [--dry-run] [--json]",
    "  hivra agents uninstall [--agent <id>] [--config <path>] [--dry-run] [--json]",
    "  hivra agents invite [grok-bot|devin|manus|openhands|custom] [--name <label>] [--alias <alias>] [--json]",
    "",
    "Cloud sandboxes, home laptops & Fleet OS:",
    "  hivra status [--json]",
    "  hivra doctor [--bundle [path]] [--json]",
    "  hivra export <workspace-dir> [--out <bundle.zip>] [--name <name>] [--json]",
    "  hivra import <bundle.zip> [--dir <target-dir>] [--json]",
    "  hivra egress-proxy [--port <port>] [--allow <csv-domains>] [--connect-ports <csv>] [--json]",
    "  hivra discover [--timeout <ms>] [--json]",
    "  hivra host up [--name <name>] [--lid-closed] [--bg] [--hub <url> --claim-token <hvc_...>] [--dry-run] [--json]   (aliases: host enable, join)",
    "  hivra host down [--restore-power] [--dry-run] [--json]   (alias: host disable)",
    "  hivra host bootstrap <host-name-or-id> [--egress internet-no-lan|offline] [--isolation docker-subnet|host] [--workspace <path>] [--cpu <n>] [--ram <gb>] [--tags <a,b>] [--no-verify] [--dry-run] [--json]",
    "  hivra host bootstrap --address <lan-ip> --code <CODE> [--name <name>] [flags] [--json]",
    "  hivra host status [--json]",
    "  hivra host subnet <plan|apply|status> [--cidr 10.240.42.0/24] [--egress internet-no-lan|offline|lan-allowed] [--json]",
    "  hivra hosts list [--json]",
    "  hivra hosts pair <lan-ip> --code <CODE> [--port 41235] [--name <name>] [--json]",
    "  hivra exec <host-name-or-id> [--cwd <dir>] [--secrets-env <env>] [--json] [--] <command...>",
    "  hivra exec --computer <cloud-computer-name-or-id> [--json] [--] <command...>",
    "  hivra screen <host-name-or-id> [--json]",
    "  hivra files read <host-name-or-id> <remote-path> [--out <local-file>] [--json]",
    "  hivra files write <host-name-or-id> <local-file> <remote-path> [--json]",
    "  hivra jobs start <host-name-or-id> [--cwd <dir>] [--env-from VAR1,VAR2] [--secrets-env <env>] [--] <command...>",
    "  hivra jobs list|logs|kill <host-name-or-id> [job-id] [--tail 200] [--json]",
    "  hivra instances [list] [--json]",
    "  hivra services [list] <host-name-or-id> [--json]",
    "  hivra services <list|probe|create|update|restart|rotate|delete> --instance <name-or-id> [flags] [--json]",
    "  hivra sync <list|create|now|status|pause|resume|remove> [args...] [--json]",
    "  hivra tailnet status [--json]",
    "  hivra previews <list|create|remove> [args...] [--json]",
    "  hivra models <list|add|remove|env> [args...] [--json]",
    "  hivra secrets <list|set|remove> [args...] [--json]",
    "  hivra fleet <services|pin-service|check-service|remove-service|dispatch> [args...] [--json]",
    "  hivra auth keys|revoke <key-id> [--json]",
    "  hivra hosts connect-hetzner --name <name> --token-env <VAR> [--json]",
    "  hivra targets list [--json]",
    "  hivra computers list [--json]",
    "  hivra computers launch --name <name> [--type linux-terminal] [--cpu 2] [--ram 4] [--target <id>] [--json]",
    "  hivra computers inspect <name-or-id> [--json]",
    "  hivra computers start|stop|resize|delete <name-or-id> [--cpu <n>] [--ram <gb>] [--dry-run] [--yes] [--json]",
    "  hivra access <grant|list|revoke|log> <id> [flags] [--json]",
    "  hivra attestation verify <id> [--type computer|sandbox | --sandbox] [--json]",
    "  hivra qa init [plan.json] [--env local|cloud_computer|ephemeral_vm] [--url <url>] [--cookie-profile <name>] [--json]",
    "  hivra qa run [plan.json] [--env local|cloud_computer|ephemeral_vm] [--expect \"<cmd/condition>\"] [--expected-count <n>] [--expect-state <s>] [--out <receipt.json>] [--artifacts <dir>] [--sidecar-url <url>] [--hmac-env <VAR>] [--json]",
    "  hivra qa verify <receipt.json> [--hmac-env <VAR>] [--json]",
    "  hivra qa cookies <list|import|clear> [profile] [--file <cookies.json|cookies.txt>] [--allow-domains <d1,d2>] [--json]",
    "  hivra browser <status|goto|screenshot> [url] [--out <shot.png>] [--cookie-profile <name>] [--sidecar-url <url>] [--json]",
    "  hivra mcp",
    "  hivra mcp-config [--client t3-code|claude|codex|cursor|windsurf|antigravity|gemini-cli|opencode|grok] [--profile full|core]",
    "",
    "Examples:",
    "  hivra setup --dry-run --json",
    "  hivra doctor --json",
    "  hivra mem brief --json",
    "  hivra sandbox ls --json",
  ].join("\n");
}

const SCOPED_HELP = {
  qa: [
    "hivra qa — Tamper-evident multi-surface QA harness",
    "",
    "Usage:",
    "  hivra qa init [plan.json] [--env local|cloud_computer|ephemeral_vm] [--url <url>] [--cookie-profile <name>] [--json]",
    "  hivra qa run [plan.json] [--env local|cloud_computer|ephemeral_vm] [--expect \"<cmd/condition>\"] [--expected-count <n>] [--expect-state <s>] [--out <receipt.json>] [--artifacts <dir>] [--sidecar-url <url>] [--hmac-env <VAR>] [--checkpoint] [--json]",
    "  hivra qa verify <receipt.json> [--hmac-env <VAR>] [--json]",
    "  hivra qa cookies <list|import|clear> [profile] [--file <cookies.json|cookies.txt>] [--allow-domains <d1,d2>] [--json]",
    "",
    "Examples:",
    "  hivra qa init --env local --url http://127.0.0.1:3000 --json",
    "  hivra qa run hivra-qa.json --out qa-receipt.json --json",
    "  hivra qa verify qa-receipt.json --json",
  ].join("\n"),
  browser: [
    "hivra browser — Isolated local CDP & Cloud Sidecar browser automation",
    "",
    "Usage:",
    "  hivra browser status [--json]",
    "  hivra browser goto <url> [--out <shot.png>] [--cookie-profile <name>] [--sidecar-url <url>] [--json]",
    "  hivra browser screenshot <url> [--out <shot.png>] [--cookie-profile <name>] [--sidecar-url <url>] [--json]",
    "",
    "Examples:",
    "  hivra browser status --json",
    "  hivra browser screenshot https://hivra.cloud --out shot.png --json",
  ].join("\n"),
  mem: [
    "hivra mem — Local-first Shared Memory, verified checkpoints & encrypted Cloud Sync",
    "",
    "Usage:",
    "  hivra mem brief [--limit <n>] [--json]",
    "  hivra mem recall <query> [--limit <n>] [--json]",
    "  hivra mem remember <title> --slug <slug> --body <markdown> [--mode replace|append] [--tags <a,b>] [--pinned] [--verified] [--json]",
    "  hivra mem read <slug> [--json]",
    "  hivra mem forget <slug> [--reason <text>] [--json]",
    "  hivra mem list [--tag <tag>] [--pinned] [--verified] [--limit <n>] [--json]",
    "  hivra mem checkpoint <goal> (--verified <check> | --run <cmd>) [--expect <cmd/condition>] [--expected-count <n>] [--expect-state <s>] [--constraint <text>] [--next <step>] [--json]",
    "  hivra mem handoff <title> --slug <slug> [--status open|in_progress|blocked|done] [--assigned-to <peer>] [--body <md>] [--json]",
    "  hivra mem claim <slug> [--expected-revision <n>] [--status in_progress|done|blocked] [--note <text>] [--json]",
    "  hivra mem mode <auto|primary|coexist|off> [--json]",
    "  hivra mem gbrain <status|install|enable|disable|sync|doctor> [--json]",
    "  hivra mem backfill|scan [--sources <list>] [--dry-run] [--json]",
    "  hivra mem sync-cloud [--dry-run] [--json] | status [--json]",
    "",
    "Examples:",
    "  hivra mem brief --json",
    '  hivra mem remember "Deploy Rule" --slug deploy-rule --body "Run preflight first" --pinned --json',
    '  hivra mem recall "deploy" --limit 5 --json',
  ].join("\n"),
  memory: [
    "hivra memory - Local-first Shared Memory, verified checkpoints & encrypted Cloud Sync (alias for `hivra mem`)",
    "",
    "Usage:",
    "  hivra memory brief [--limit <n>] [--json]",
    "  hivra memory recall <query> [--limit <n>] [--json]",
    "  hivra memory remember <title> --slug <slug> --body <markdown> [--mode replace|append] [--tags <a,b>] [--pinned] [--verified] [--json]",
    "  hivra memory read <slug> [--json]",
    "  hivra memory forget <slug> [--reason <text>] [--json]",
    "  hivra memory list [--tag <tag>] [--pinned] [--verified] [--limit <n>] [--json]",
    "  hivra memory status [--json]",
    "",
    "Examples:",
    "  hivra memory brief --json",
    '  hivra memory remember "API Limits" --slug api-limits --body "Keep rate limit at 15/min" --json',
    '  hivra memory recall "rate limit" --json',
  ].join("\n"),
  peer: [
    "hivra peer — Unified Local + Cloud Agent Mesh",
    "",
    "Usage:",
    "  hivra peer ls [--local|--cloud] [--json]",
    "  hivra peer checkin [--peer <id>] [--runtime <rt>] [--cwd <dir>] [--state <state>] [--alias <name>] [--json]",
    "  hivra peer status <state> [--summary <text>] [--json]",
    "  hivra peer send <peer> <message> [--wake] [--with-git] [--no-ping] [--json]",
    "  hivra peer ask <peer> <question> [--wake] [--timeout <ms>] [--json]",
    "  hivra peer reply <message-id> <reply> [--json]",
    "  hivra peer receipt <message-id> [--wait <ms>] [--json]",
    "  hivra peer thread <message-id|thread-id> [--json]",
    "  hivra peer share <peer> --file <path>|--diff|--text <str> [--json]",
    "  hivra peer fetch <artifact-id> [--json]",
    "  hivra peer inbox [--ack] [--json]",
    "  hivra peer broadcast <message> [--json]",
    "  hivra peer alias <ls|set|rm> [args...] [--json]",
    "  hivra peer wakes [status|pause|resume|cancel] [--json]",
    "  hivra peer channel <ls|create|post|read|members> [args...] [--json]",
    "  hivra peer sessions [--runtime <all|claude-code|codex|antigravity>] [--json]",
    "  hivra peer invite [agent] [--name <label>] [--alias <alias>] [--json]",
    "",
    "Examples:",
    "  hivra peer ls --local --json",
    '  hivra peer send codex "Tests are green" --json',
    "  hivra peer inbox --ack --json",
  ].join("\n"),
  move: [
    "hivra move — Local <-> Cloud Lift-and-Shift",
    "",
    "Usage:",
    "  hivra move cloud [--mode transfer|delegate] [--computer <id>] [--cwd <dir>] [--json]",
    "  hivra move local [--move-id <id>] [--computer <id>] [--apply-mode branch|current] [--cwd <dir>] [--json]",
    "  hivra move status [--json]",
    "  hivra move rollback <move-id> [--json]",
    "",
    "Examples:",
    "  hivra move status --json",
    "  hivra move cloud --mode delegate --cwd . --json",
  ].join("\n"),
  cua: [
    "hivra cua — Cross-OS Computer Use (macOS / Windows / Linux)",
    "",
    "Usage:",
    "  hivra cua setup [--require-screen] [--json]",
    "  hivra cua windows [--app <name>] [--title <text>] [--onscreen-only] [--json]",
    "  hivra cua see [--window-id <id>|--app <name>] [--screenshot] [--out <path>|--screenshot-path <path>] [--base64] [--json]",
    "  hivra cua action <click|double_click|right_click|click_text|fill|type|key|scroll|drag|stop> [flags...] [--json]",
    "  hivra cua run --code <js> [--window-id <id>|--app <name>] [--timeout-ms <ms>] [--json]",
    "",
    "Examples:",
    "  hivra cua setup --json",
    "  hivra cua windows --onscreen-only --json",
  ].join("\n"),
  host: [
    "hivra host — Spare-laptop Host Mode & subnet isolation",
    "",
    "Usage:",
    "  hivra host up [--name <name>] [--lid-closed] [--bg] [--hub <url> --claim-token <hvc_...>] [--dry-run] [--json]",
    "  hivra host down [--restore-power] [--dry-run] [--json]",
    "  hivra host status [--json]",
    "  hivra host bootstrap <host-name-or-id> [--egress internet-no-lan|offline] [--isolation docker-subnet|host] [--dry-run] [--json]",
    "  hivra host subnet <plan|apply|status> [--cidr 10.240.42.0/24] [--egress internet-no-lan|offline|lan-allowed] [--json]",
    "",
    "Examples:",
    "  hivra host up --name studio-mac --lid-closed --dry-run --json",
    "  hivra host status --json",
    "  hivra host subnet plan --json",
  ].join("\n"),
  features: [
    "hivra features — Enable, disable, or inspect local Hivra feature toggles",
    "",
    "Usage:",
    "  hivra features list [--json]",
    "  hivra features enable <feature|all> [--dry-run] [--json]",
    "  hivra features disable <feature|all> [--dry-run] [--json]",
    "  hivra features reset [--dry-run] [--json]",
    "",
    "Examples:",
    "  hivra features list --json",
    "  hivra features enable shared-memory --dry-run --json",
  ].join("\n"),
  setup: [
    "hivra setup — Unified local agent setup (MCP, hooks, Shared Memory, Agent Mesh)",
    "",
    "Usage:",
    "  hivra setup [--no-mcp|--with-mcp] [--no-hooks] [--no-mesh] [--no-memory] [--no-autostart] [--tier observe|workspace-coop|fleet-operator] [--agents <csv>] [--accept-memory-consent] [--dry-run] [--json]",
    "",
    "Examples:",
    "  hivra setup --dry-run --json",
    "  hivra setup --no-mesh --tier workspace-coop --json",
  ].join("\n"),
  term: [
    "hivra term — Persistent local terminals (via hivra-sessiond)",
    "",
    "Usage:",
    "  hivra attach [session]                       Attach to a terminal (Ctrl+] to detach)",
    "  hivra term new [label] [-- command...]       Create a persistent session",
    "  hivra term ls --json                         List session IDs and their block IDs",
    "  hivra term run -s <session> -- <command...>  Run a command in a new block",
    "  hivra term capture -s <session> -b <block>   Read block output",
    "  hivra term send -s <session> -b <block> <input>  Send text to a block",
    "  hivra term close -s <session> -b <block>     Close a block",
    "",
    "Examples:",
    "  hivra term ls --json",
    "  hivra term new build-loop -- npm test",
  ].join("\n"),
  contract: [
    "hivra contract — Immutable out-of-repo task contracts (default-FAIL requirements)",
    "",
    "Usage:",
    "  hivra contract init \"<goal>\" [--req id::desc::evidence] [--allow glob] [--protect glob] [--risk tiny|normal|high] [--live-qa] [--blind-review] [--protected-suite] [--mutate] [--json]",
    "  hivra contract status [--json]",
    "  hivra contract close [--status completed|incomplete|abandoned] [--reason text] [--json]",
    "",
    "Examples:",
    '  hivra contract init "Fix CLI help layering" --risk normal --json',
    "  hivra contract status --json",
  ].join("\n"),
  verify: [
    "hivra verify — Harness-captured evidence, diff audit, protected suites, mutation probe, and completion gate",
    "",
    "Usage:",
    "  hivra verify gate [--session <id>] [--response <text>] [--json]",
    "  hivra verify diff [--json]",
    "  hivra verify run \"<cmd>\" [--kind test_runner|http_live|browser_ui|build|lint] [--repro before|after] [--req <id>] [--json]",
    "  hivra verify import-qa <qa-receipt.json> [--req <id>] [--json]",
    "  hivra verify protected-register <dir> --cmd \"<test-cmd>\" [--json]",
    "  hivra verify protected [--req <id>] [--json]",
    "  hivra verify mutate \"<test-cmd>\" [--max-mutants 5] [--json]",
    "  hivra verify root-cause \"<diagnosis>\" [--session <id>] [--json]",
    "",
    "Examples:",
    "  hivra verify diff --json",
    '  hivra verify run "node --test services/hivra-cli/test/cli.test.mjs" --json',
    "  hivra verify gate --json",
  ].join("\n"),
  review: [
    "hivra review — Blind adversarial review packets (worker prose stripped) and signed verdicts",
    "",
    "Usage:",
    "  hivra review packet [--json]",
    "  hivra review record --verdict APPROVE|REJECT [--model <name>] [--finding P0|P1|P2:file:detail] [--json]",
    "  hivra review status [--json]",
    "",
    "Examples:",
    "  hivra review packet --json",
    "  hivra review status --json",
  ].join("\n"),
  ledger: [
    "hivra ledger — Persistent failure pattern ledger (auto-escalates recurring mistakes into gates)",
    "",
    "Usage:",
    "  hivra ledger record --category <cat> --reason \"<text>\" [--path glob] [--require <evidence>] [--ban <regex>] [--threshold 2] [--json]",
    "  hivra ledger list [--json]",
    "  hivra ledger rules [--json]",
    "",
    "Examples:",
    "  hivra ledger list --json",
    "  hivra ledger rules --json",
  ].join("\n"),
  computers: [
    "hivra computers — Cloud Computers / Sandboxes lifecycle",
    "",
    "Usage:",
    "  hivra computers list [--json]",
    "  hivra computers launch --name <name> [--type linux-terminal] [--cpu <n>] [--ram <gb>] [--target <id>] [--json]",
    "  hivra computers inspect <name-or-id> [--json]",
    "  hivra computers start|stop|resize <name-or-id> [--cpu <n>] [--ram <gb>] [--json]",
    "  hivra computers delete <name-or-id> [--dry-run] [--yes] [--json]",
    "  hivra access <grant|list|revoke|log> <id> [flags] [--json]",
    "  hivra attestation verify <id> [--type computer|sandbox | --sandbox] [--json]",
    "",
    "Examples:",
    "  hivra computers list --json",
    "  hivra computers delete dev-box --dry-run --json",
  ].join("\n"),
  login: [
    "hivra login - Authenticate with a self-hosted Hivra hub or Hivra Cloud",
    "",
    "Usage:",
    "  hivra login [--url <hub-url>] [--tier observe|workspace-coop|fleet-operator] [--no-agents] [--no-browser] [--json]",
    "  hivra login --url <self-host-url> --email <email> --password-env <VAR> [--json]",
    "",
    "Options:",
    "  --url <url>           Target hub URL (default: https://hivra.cloud)",
    "  --tier <tier>         Default agent permission tier (observe, workspace-coop, fleet-operator)",
    "  --no-agents           Skip automatic coding-agent MCP/hook wiring",
    "  --no-browser          Print login URL instead of opening a browser",
    "  --email <email>       Self-host local admin email (pair with --password-env)",
    "  --password-env <VAR>  Env var holding self-host password",
    "  --json                Output structured JSON",
    "",
    "Examples:",
    "  hivra login --url http://127.0.0.1:3000 --no-browser --json",
    "  hivra login --url https://hivra.cloud --tier workspace-coop --no-agents",
  ].join("\n"),
  cli: [
    "hivra cli - Inspect, install, or uninstall the standalone hivra shim on PATH",
    "",
    "Usage:",
    "  hivra cli status [--json]",
    "  hivra cli install [--dir <path>] [--dry-run] [--json]",
    "  hivra cli uninstall [--dir <path>] [--dry-run] [--json]",
    "",
    "Options:",
    "  --dir <path>  Target bin directory for shim install/uninstall",
    "  --dry-run     Preview shim changes without writing files",
    "  --json        Output structured JSON",
    "",
    "Examples:",
    "  hivra cli status --json",
    "  hivra cli install --dry-run --json",
    "  hivra cli uninstall --dry-run --json",
  ].join("\n"),
  uninstall: [
    "hivra uninstall - Cleanly disable local Hivra hooks, MCP entries, and feature toggles",
    "",
    "Usage:",
    "  hivra uninstall [--keep-auth] [--dry-run] [--json]",
    "",
    "Options:",
    "  --keep-auth  Preserve saved hub authentication config",
    "  --dry-run    Preview files and services that would be removed",
    "  --json       Output structured JSON",
    "",
    "Examples:",
    "  hivra uninstall --dry-run --json",
    "  hivra uninstall --keep-auth --dry-run --json",
  ].join("\n"),
  doctor: [
    "hivra doctor - End-to-end local and hub health diagnostics",
    "",
    "Usage:",
    "  hivra doctor [--bundle [path]] [--json]",
    "",
    "Options:",
    "  --bundle [path]  Write a redacted diagnostics support bundle to disk",
    "  --json           Output structured JSON report",
    "",
    "Examples:",
    "  hivra doctor",
    "  hivra doctor --json",
    "  hivra doctor --bundle ./hivra-doctor.json --json",
  ].join("\n"),
  mcp: [
    "hivra mcp - Start the JSON-RPC 2.0 stdio MCP server for coding agents",
    "",
    "Usage:",
    "  hivra mcp [--state-dir <dir>]",
    "  hivra mcp-config [--client t3-code|claude|codex|cursor|windsurf|antigravity|gemini-cli|opencode|grok] [--profile full|core]",
    "",
    "Options:",
    "  --state-dir <dir>  Override local Hivra CLI state directory",
    "",
    "Examples:",
    '  printf \'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\\n\' | hivra mcp',
    "  hivra mcp-config --client claude --profile core",
  ].join("\n"),
  agents: [
    "hivra agents - Inspect, install, uninstall, or invite coding agents",
    "",
    "Usage:",
    "  hivra agents status [--json]",
    "  hivra agents install [--hub <url> --code <hvx_...>] [--tier workspace-coop] [--profile full|core] [--agent <list|all>] [--config <path>] [--dry-run] [--json]",
    "  hivra agents uninstall [--agent <id>] [--config <path>] [--dry-run] [--json]",
    "  hivra agents invite [grok-bot|devin|manus|openhands|custom] [--name <label>] [--alias <alias>] [--json]",
    "",
    "Options:",
    "  --agent <list|all>  Comma-separated agent IDs to target",
    "  --tier <tier>       Permission tier (observe, workspace-coop, fleet-operator)",
    "  --profile <p>       MCP tool profile: full or core",
    "  --dry-run           Preview config edits without writing files",
    "  --json              Output structured JSON",
    "",
    "Examples:",
    "  hivra agents status --json",
    "  hivra agents install --dry-run --json",
    "  hivra agents uninstall --dry-run --json",
  ].join("\n"),
  fleet: [
    "hivra fleet - Pin services, check fleet health, and dispatch workloads across hosts",
    "",
    "Usage:",
    "  hivra fleet services [--json]",
    "  hivra fleet pin-service --host <host> --name <name> [--kind service|nas-share|runner|dashboard|database|model-server] [--port <port>] [--json]",
    "  hivra fleet check-service <service-id> [--json]",
    "  hivra fleet remove-service <service-id> [--json]",
    "  hivra fleet dispatch [--role main-hub|cloud-overflow] [--gpu] [--min-ram <gb>] [--secrets-env <env>] [--project <slug>] [--] <command...>",
    "",
    "Examples:",
    "  hivra fleet services --json",
    "  hivra fleet dispatch --role main-hub -- npm test",
  ].join("\n"),
  sync: [
    "hivra sync - Manage synced project workspaces across hosts",
    "",
    "Usage:",
    "  hivra sync list [--json]",
    "  hivra sync create --slug <slug> --host <host> --path <dir> [--peer user@host:/dir] [--mode two-way-safe] [--json]",
    "  hivra sync <now|status|pause|resume|remove> <project-id-or-slug> [--json]",
    "",
    "Examples:",
    "  hivra sync list --json",
    "  hivra sync status my-project --json",
  ].join("\n"),
  models: [
    "hivra models - Manage AI provider accounts and OpenAI-compatible gateway env vars",
    "",
    "Usage:",
    "  hivra models list [--json]",
    "  hivra models add --provider <openai|anthropic|openrouter|ollama-host|vllm-host> --label <name> [--api-key-env <VAR> | --host <name>] [--models <csv>] [--json]",
    "  hivra models remove <account-id> [--json]",
    "  hivra models env [--json]",
    "",
    "Examples:",
    "  hivra models list --json",
    "  hivra models env --json",
  ].join("\n"),
  secrets: [
    "hivra secrets - Store and list encrypted fleet environment secrets (values read from local env vars)",
    "",
    "Usage:",
    "  hivra secrets list [--json]",
    "  hivra secrets set <KEY_NAME> --from-env <LOCAL_ENV_VAR> [--env default] [--project <slug>] [--json]",
    "  hivra secrets remove <secret-id> [--json]",
    "",
    "Examples:",
    "  hivra secrets list --json",
    "  hivra secrets set STRIPE_KEY --from-env STRIPE_KEY --env staging --json",
  ].join("\n"),
  design: DESIGN_HELP_TEXT,
  sandbox: SANDBOX_HELP_TEXT,
  sandboxes: SANDBOX_HELP_TEXT,
  access: ACCESS_HELP_TEXT,
  attestation: ATTESTATION_HELP_TEXT,
};

function parseAgentList(flagValue) {
  if (typeof flagValue !== "string" || !flagValue.trim()) return null;
  return flagValue
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function runCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr, cliDir, homeDir, fetchImpl = globalThis.fetch, cuaBackend, env = process.env, sleepImpl, openBrowserImpl } = {},
) {
  const { positionals, flags } = parseFlags(argv);
  const json = flagBool(flags.json);
  const explicitStateDir = typeof flags["state-dir"] === "string" ? flags["state-dir"] : cliDir;
  const stateDir = explicitStateDir ? resolveCliDir(explicitStateDir) : homeDir && !process.env.HIVRA_CLI_DIR ? path.join(homeDir, ".hivra") : resolveCliDir();
  const cmd = positionals[0];
  const sub = positionals[1];

  if (cmd === "term" && (flags.help || sub === "help")) {
    stdout.write(`${SCOPED_HELP.term}\n`);
    return 0;
  }

  if (argv.length > 0 && SESSION_PASSTHROUGH_COMMANDS.has(argv[0])) {
    return runSessionCliPassthrough(argv, { homeDir, stderr });
  }

  const emitUsageError = (message, command = cmd || "parse") => {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, command, error: message })}\n`);
    } else {
      stderr.write(`${message}\n`);
    }
    return 2;
  };

  if (cmd !== "mesh" && !(cmd === "verify" && sub === "run")) {
    for (const key of Object.keys(flags)) {
      if (!KNOWN_CLI_FLAGS.has(key)) {
        return emitUsageError(`Unknown flag "--${key}". Run \`hivra --help\` for usage.`);
      }
    }
    if (!cmd) {
      for (const key of Object.keys(flags)) {
        if (!ROOT_ALLOWED_FLAGS.has(key)) {
          return emitUsageError(`Unknown or unexpected root flag "--${key}". Run \`hivra --help\` for usage.`);
        }
      }
    } else if (cmd.startsWith("-") && cmd.length > 1) {
      return emitUsageError(`Unknown flag "${cmd}". Run \`hivra --help\` for usage.`);
    }
  }

  if (cmd === "version" || flags.version) {
    const cliBuild = captureBuildStamp(path.resolve(CLI_DIRNAME, ".."));
    const commit = cliBuild.headSha && cliBuild.headSha !== "non-git" ? cliBuild.headSha.slice(0, 12) : null;
    emit(
      { version: CLI_VERSION, ...(commit ? { commit, dirty: cliBuild.dirty } : {}), node: process.version },
      { json, stdout, lines: [`hivra v${CLI_VERSION}${commit ? ` (${commit}${cliBuild.dirty ? "-dirty" : ""})` : ""}`] },
    );
    return 0;
  }

  if (cmd === "help" && sub && Object.prototype.hasOwnProperty.call(SCOPED_HELP, sub)) {
    stdout.write(`${SCOPED_HELP[sub]}\n`);
    return 0;
  }

  if (flags.help && cmd && Object.prototype.hasOwnProperty.call(SCOPED_HELP, cmd)) {
    stdout.write(`${SCOPED_HELP[cmd]}\n`);
    return 0;
  }

  if (!cmd || cmd === "help" || flags.help) {
    stdout.write(`${helpText()}\n`);
    return 0;
  }

  if (cmd === "features") {
    const action = (sub || "list").toLowerCase();
    const socketPath = typeof flags.socket === "string" ? flags.socket : resolveMeshSocketPath({ homeDir });
    const brainStateDir = typeof flags["brain-state-dir"] === "string" ? flags["brain-state-dir"] : undefined;
    const dryRun = flagBool(flags["dry-run"]);

    if (action === "list" || action === "status") {
      const report = await inspectFeaturesStatus({ cliDir: stateDir, homeDir, socketPath, brainStateDir });
      emit(report, {
        json,
        stdout,
        lines: [
          `Hivra features (${report.filePath}, tier: ${report.policyTier}):`,
          ...report.features.map(
            (f) => `  [${f.enabled ? "ON " : "OFF"}] ${f.id.padEnd(15)} ${f.liveStatus.padEnd(28)} — ${f.name}`,
          ),
        ],
      });
      return 0;
    }

    if (action === "enable" || action === "disable") {
      const target = positionals[2];
      if (!target) {
        throw new Error(`Usage: hivra features ${action} <${FEATURE_IDS.join("|")}|all> [--dry-run] [--json]`);
      }
      const nextEnabled = action === "enable";
      const targets = target.toLowerCase() === "all" ? FEATURE_IDS : [target];
      const results = [];
      for (const item of targets) {
        const res = await applyFeatureToggle(item, nextEnabled, {
          cliDir: stateDir,
          homeDir,
          socketPath,
          brainStateDir,
          tier: typeof flags.tier === "string" ? flags.tier : "workspace-coop",
          acceptMemoryConsent: flagBool(flags["accept-memory-consent"]),
          dryRun,
          fetchImpl,
        });
        results.push(res);
      }
      const payload = results.length === 1 ? results[0] : { ok: true, dryRun, results };
      emit(payload, {
        json,
        stdout,
        lines: results.map(
          (r) => `${r.enabled ? "ENABLED " : "DISABLED"} ${r.feature}${dryRun ? " (dry-run)" : ""}`,
        ),
      });
      return 0;
    }

    if (action === "reset") {
      const results = [];
      for (const id of FEATURE_IDS) {
        const res = await applyFeatureToggle(id, DEFAULT_FEATURES[id], {
          cliDir: stateDir,
          homeDir,
          socketPath,
          brainStateDir,
          dryRun,
          fetchImpl,
        });
        results.push(res);
      }
      emit({ ok: true, dryRun, features: loadFeatures(stateDir), results }, {
        json,
        stdout,
        lines: [`RESET  Restored default Hivra feature settings${dryRun ? " (dry-run)" : ""}`],
      });
      return 0;
    }

    throw new Error("Usage: hivra features <list|enable|disable|reset> [feature|all]");
  }

  if (cmd === "cli") {
    const action = (sub || "status").toLowerCase();
    const dryRun = flagBool(flags["dry-run"]);
    const targetDir = typeof flags.dir === "string" && flags.dir.trim() ? flags.dir.trim() : undefined;

    if (action === "status") {
      const status = detectCliInstallation({ homeDir });
      emit(status, {
        json,
        stdout,
        lines: [
          `Hivra CLI : ${status.cliInstalled ? `installed at ${status.cliPath} (on PATH: ${status.onPath ? "yes" : "no"})` : "not found on PATH"}`,
          `Node.js   : ${status.nodeVersion} (npm: ${status.npmInstalled ? status.npmVersion : "not found"})`,
          `Sessiond  : ${status.sessiondInstalled ? status.sessiondPath : "not installed (optional)"}`,
          `Shim dir  : ${status.preferredShimDir} (on PATH: ${status.shimDirOnPath ? "yes" : "no"})`,
        ],
      });
      return 0;
    }

    if (action === "install") {
      const res = installCliShim({ targetDir, homeDir, dryRun });
      emit(res, {
        json,
        stdout,
        lines: [
          `${dryRun ? "DRY RUN" : "READY "} Installed hivra CLI shim -> ${res.shimPath}`,
          `Target  : ${res.entryPath}`,
        ],
      });
      return 0;
    }

    if (action === "uninstall") {
      const res = uninstallCliShim({ targetDir, homeDir, dryRun });
      emit(res, {
        json,
        stdout,
        lines: [
          res.ok
            ? res.removed
              ? `REMOVED  ${res.shimPath}${dryRun ? " (dry-run)" : ""}`
              : `No managed hivra shim found at ${res.shimPath}`
            : `ERROR  ${res.error}`,
        ],
      });
      return res.ok ? 0 : 1;
    }

    throw new Error("Usage: hivra cli <status|install|uninstall> [--dir <path>] [--dry-run] [--json]");
  }

  if (cmd === "uninstall") {
    const dryRun = flagBool(flags["dry-run"]);
    const keepAuth = flagBool(flags["keep-auth"]);
    const socketPath = typeof flags.socket === "string" ? flags.socket : resolveMeshSocketPath({ homeDir });

    const mesh = dryRun ? { dryRun: true, socketPath } : await stopMeshDaemon({ socketPath });
    const hooks = uninstallAgentHooks({ homeDir, dryRun });
    const agents = uninstallHivraForAgents({ homeDir, dryRun });
    if (!dryRun) {
      saveFeatures(
        {
          "shared-memory": false,
          "agent-mesh": false,
          "cloud-move": false,
          "mcp-server": false,
          "agent-hooks": false,
          "peer-wake": false,
          "host-mode": false,
        },
        stateDir,
      );
    }
    let authRemoved = false;
    const cliConfigPath = path.join(resolveCliDir(stateDir), "cli.json");
    if (!keepAuth && fs.existsSync(cliConfigPath)) {
      if (!dryRun) fs.rmSync(cliConfigPath, { force: true });
      authRemoved = true;
    }
    const payload = { ok: true, dryRun, keepAuth, authRemoved, mesh, hooks, agents };
    emit(payload, {
      json,
      stdout,
      lines: [
        `${dryRun ? "DRY RUN" : "CLEANED"} Hivra local agent integration removed.`,
        `Hooks removed : ${hooks.removed.length} file(s) | MCP removed : ${agents.removed.length} agent(s)`,
        `Auth config   : ${keepAuth ? "kept (--keep-auth)" : authRemoved ? "removed" : "not present"}`,
      ],
    });
    return 0;
  }

  if (cmd === "hook") {
    const runtime = sub || "claude";
    if (runtime === "osc7501" || runtime === "osc7577") {
      return runSessionCliPassthrough(argv, { homeDir, stderr });
    }
    const { runHookCli } = await import("./mesh-client.mjs");
    return runHookCli(
      ["hook", runtime, positionals[2] || "working", ...(flags["stdin-json"] ? ["--stdin-json"] : []), ...(typeof flags.cwd === "string" ? ["--cwd", flags.cwd] : []), "--state-dir", stateDir, ...(typeof flags.socket === "string" ? ["--socket", flags.socket] : []), ...(typeof flags["brain-state-dir"] === "string" ? ["--brain-state-dir", flags["brain-state-dir"]] : [])],
      { stdout, homeDir, env: process.env, fetchImpl },
    );
  }

  const parseMcpProfileFlag = (rawFlags) => {
    if (!Object.prototype.hasOwnProperty.call(rawFlags, "profile")) return undefined;
    if (typeof rawFlags.profile !== "string" || !rawFlags.profile.trim()) {
      throw new Error('Missing value for --profile. Expected "full" or "core".');
    }
    return normalizeMcpProfile(rawFlags.profile);
  };

  if (cmd === "setup") {
    const mcpProfile = parseMcpProfileFlag(flags);
    const tier = typeof flags.tier === "string" && flags.tier.trim() ? flags.tier.trim() : "workspace-coop";
    const includeMcp = flagBool(flags["no-mcp"]) ? false : true;
    const enableHooks = flagBool(flags["no-hooks"]) ? false : true;
    const enableMesh = flagBool(flags["no-mesh"]) ? false : true;
    const enableMemory = flagBool(flags["no-memory"]) ? false : true;
    const dryRun = flagBool(flags["dry-run"]);
    const rawAgentFlag =
      typeof flags.agent === "string" && flags.agent.trim()
        ? flags.agent
        : typeof flags.agents === "string" && flags.agents.trim()
          ? flags.agents
          : "";
    const requestedAgents = rawAgentFlag
      ? rawAgentFlag.split(",").map((a) => a.trim()).filter(Boolean)
      : null;

    if (!dryRun) {
      saveFeatures(
        {
          "mcp-server": includeMcp,
          "agent-hooks": enableHooks,
          "agent-mesh": enableMesh,
          "shared-memory": enableMemory,
        },
        stateDir,
      );
    }

    const agentInstall = installHivraForAgents({
      agents: requestedAgents,
      homeDir,
      stateDir,
      tier,
      profile: mcpProfile,
      includeMcp,
      installHooks: enableHooks,
      dryRun,
    });

    let memory = { ok: false, skipped: true, reason: enableMemory ? "not_logged_in" : "disabled" };
    const cfg = loadCliConfig(stateDir);
    if (!enableMemory) {
      memory = { ok: true, skipped: true, disabled: true, reason: "disabled" };
    } else if (!dryRun && cfg?.token && cfg?.url) {
      try {
        const client = new HubClient({ cliDir: stateDir, fetchImpl });
        memory = await autoEnrollSharedMemory({
          hubClient: client,
          brainStateDir: typeof flags["brain-state-dir"] === "string" ? flags["brain-state-dir"] : undefined,
          label: typeof flags.label === "string" ? flags.label : undefined,
          clientKind: "local_cli",
          acceptConsent: flagBool(flags["accept-memory-consent"]),
          homeDir,
          fetchImpl,
        });
      } catch (err) {
        memory = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    } else if (dryRun) {
      memory = { ok: true, dryRun: true, enrolled: getSharedMemoryLocalStatus({ cliDir: stateDir, homeDir }).enrolled };
    }

    const meshSocket = typeof flags.socket === "string" ? flags.socket : resolveMeshSocketPath({ homeDir });
    const mesh = !enableMesh
      ? { disabled: true, socketPath: meshSocket, started: false }
      : dryRun
        ? { dryRun: true, socketPath: meshSocket, healthy: await isMeshDaemonHealthy({ socketPath: meshSocket }) }
        : await ensureMeshDaemon({ socketPath: meshSocket, cliDir: stateDir, homeDir });

    let autostart = { enabled: false, skipped: true };
    if (enableMesh && !dryRun && !flags["no-autostart"]) {
      try {
        const skipSystemCtl = Boolean(process.env.CI || process.env.HIVRA_SKIP_AUTOSTART || path.resolve(homeDir) !== path.resolve(os.homedir()));
        autostart = enableMeshAutostart({ homeDir, skipSystemCtl });
      } catch (err) {
        autostart = { enabled: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const summary = {
      ok: Boolean(agentInstall.ok),
      dryRun,
      tier: agentInstall.tier,
      includeMcp,
      agents: agentInstall,
      sharedMemory: memory,
      mesh,
      autostart,
    };
    emit(summary, {
      json,
      stdout,
      lines: [
        `READY  Hivra unified setup (${dryRun ? "dry-run" : "applied"}, tier: ${agentInstall.tier}, MCP: ${includeMcp ? "enabled" : "off / zero-MCP"})`,
        `Agents : ${agentInstall.installed.map((a) => a.name).join(", ") || "none detected"} (hooks wired: ${agentInstall.hooks?.wired?.length ?? 0})`,
        `Memory : Local Shared Memory ON · Cloud Sync: ${memory.ok && !memory.skipped && !memory.dryRun ? "ON (encrypted)" : memory.consentRequired ? "OFF (1-click free encrypted sync: re-run with --accept-memory-consent)" : "local only (sign in & opt in anytime)"}`,
        `Mesh   : ${mesh.socketPath} (${mesh.started ? "started" : "ready"})${autostart?.ok ? ` · boot autostart (${autostart.kind})` : ""}`,
      ],
    });
    return summary.ok ? 0 : 1;
  }

  if (cmd === "checkpoint") {
    const memEnabled = isFeatureEnabled("shared-memory", stateDir);
    if (!memEnabled) {
      emit(
        { ok: false, disabled: "shared-memory", error: 'Feature "shared-memory" is disabled. Enable it with: hivra features enable shared-memory' },
        { json, stdout, lines: ['DISABLED  Feature "shared-memory" is off. Run `hivra features enable shared-memory` to re-enable.'] },
      );
      return 1;
    }
    let result;
    try {
      result = await runMemoryCommand("checkpoint", positionals.slice(1), flags, {
        brainStateDir: typeof flags["brain-state-dir"] === "string" ? flags["brain-state-dir"] : undefined,
        cliDir: stateDir,
        cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
        homeDir,
        env: process.env,
        fetchImpl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ ok: false, status: "RED", verdict: "INCOMPLETE", stamp: "RED / INCOMPLETE", error: msg }, { json, stdout, lines: [`ERROR    ${msg}`] });
      return 1;
    }
    if (json) {
      emit(result, { json: true, stdout });
    } else if (result.text) {
      stdout.write(`${result.text}\n`);
    } else {
      emit(result, { json: false, stdout });
    }
    return result.ok ? 0 : 1;
  }

  if (cmd === "mem" || cmd === "memory") {
    const memAction = String(sub || "brief").trim().toLowerCase();
    const memEnabled = isFeatureEnabled("shared-memory", stateDir);
    if (!memEnabled && memAction !== "status") {
      emit(
        { ok: false, disabled: "shared-memory", error: 'Feature "shared-memory" is disabled. Enable it with: hivra features enable shared-memory' },
        { json, stdout, lines: ['DISABLED  Feature "shared-memory" is off. Run `hivra features enable shared-memory` to re-enable.'] },
      );
      return 1;
    }
    let result;
    try {
      result = await runMemoryCommand(memAction, positionals.slice(2), flags, {
        brainStateDir: typeof flags["brain-state-dir"] === "string" ? flags["brain-state-dir"] : undefined,
        cliDir: stateDir,
        cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
        homeDir,
        env: process.env,
        fetchImpl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR    ${msg}`] });
      return 1;
    }
    if (memAction === "status" && result?.data) {
      result.data.featureEnabled = memEnabled;
      if (!memEnabled && typeof result.text === "string") {
        result.text = `Feature Toggle      : DISABLED (run \`hivra features enable shared-memory\` to re-enable)\n${result.text}`;
      }
    }
    if (json) {
      emit(result, { json: true, stdout });
    } else if (result.text) {
      stdout.write(`${result.text}\n`);
    } else {
      emit(result, { json: false, stdout });
    }
    return result.ok ? 0 : 1;
  }

  if (cmd === "mesh") {
    const action = (sub || "status").toLowerCase();
    const socketPath = typeof flags.socket === "string" ? flags.socket : resolveMeshSocketPath({ homeDir });

    if (action === "status") {
      const healthy = await isMeshDaemonHealthy({ socketPath, timeoutMs: 300 });
      const enabled = isFeatureEnabled("agent-mesh", stateDir);
      const peers = healthy ? await listPeers({ socketPath }).catch(() => []) : [];
      emit(
        { ok: true, enabled, running: healthy, socketPath, peerCount: peers.length },
        {
          json,
          stdout,
          lines: [
            `Mesh feature : ${enabled ? "ON" : "OFF"}`,
            `Mesh daemon  : ${healthy ? "running" : "stopped"} (${socketPath})`,
            `Online peers : ${peers.length}`,
          ],
        },
      );
      return 0;
    }

    if (action === "start") {
      if (!isFeatureEnabled("agent-mesh", stateDir)) {
        saveFeatures({ "agent-mesh": true }, stateDir);
      }
      const res = await ensureMeshDaemon({ socketPath, cliDir: stateDir, homeDir });
      emit(
        { ok: !res.warning, ...res },
        {
          json,
          stdout,
          lines: [`READY  Hivra local agent mesh ${res.started ? "started" : "already running"} (${res.socketPath})`],
        },
      );
      return res.warning ? 1 : 0;
    }

    if (action === "stop") {
      const res = await stopMeshDaemon({ socketPath });
      emit(
        { ok: true, ...res },
        {
          json,
          stdout,
          lines: [res.alreadyStopped ? `Mesh daemon is already stopped (${socketPath})` : `STOPPED  Hivra local agent mesh (${socketPath})`],
        },
      );
      return 0;
    }

    if (action === "restart") {
      await stopMeshDaemon({ socketPath });
      const res = await ensureMeshDaemon({ socketPath, cliDir: stateDir, homeDir });
      emit(
        { ok: !res.warning, restarted: true, ...res },
        { json, stdout, lines: [`RESTARTED  Hivra local agent mesh (${res.socketPath})`] },
      );
      return res.warning ? 1 : 0;
    }

    if (action === "serve") {
      const daemon = await startMeshDaemon({
        socketPath,
        cliDir: stateDir,
        homeDir,
        brainStateDir: typeof flags["brain-state-dir"] === "string" ? flags["brain-state-dir"] : undefined,
        fetchImpl,
      });
      emit(
        { ok: true, socketPath: daemon.socketPath, pid: process.pid },
        { json, stdout, lines: [`READY  Hivra local agent mesh listening on ${daemon.socketPath}`] },
      );
      await new Promise((resolve) => {
        let done = false;
        const cleanup = () => {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
        };
        const finish = () => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        };
        const onSignal = () => {
          daemon.stop().then(finish, finish);
        };
        daemon.server.once("close", finish);
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
      });
      return 0;
    }

    if (action === "autostart") {
      const subAction = (positionals[2] || "status").toLowerCase();
      const dryRun = flagBool(flags["dry-run"]);
      if (subAction === "status") {
        const res = getMeshAutostartStatus({ homeDir });
        emit(res, {
          json,
          stdout,
          lines: [
            `Mesh autostart : ${res.enabled ? "enabled" : "disabled"} (${res.kind})`,
            `Config file    : ${res.filePath}`,
          ],
        });
        return 0;
      }
      if (subAction === "enable") {
        const res = enableMeshAutostart({ homeDir, dryRun });
        emit(res, {
          json,
          stdout,
          lines: [`${dryRun ? "DRY RUN" : "ENABLED"} Mesh boot autostart (${res.kind}) -> ${res.filePath}`],
        });
        return 0;
      }
      if (subAction === "disable") {
        const res = disableMeshAutostart({ homeDir, dryRun });
        emit(res, {
          json,
          stdout,
          lines: [`${dryRun ? "DRY RUN" : "DISABLED"} Mesh boot autostart -> ${res.filePath}`],
        });
        return 0;
      }
      throw new Error("Usage: hivra mesh autostart <status|enable|disable> [--dry-run] [--json]");
    }

    throw new Error("Usage: hivra mesh <start|stop|restart|status|serve|autostart>");
  }

  if (cmd === "peer") {
    if (!isFeatureEnabled("agent-mesh", stateDir)) {
      emit(
        { ok: false, disabled: "agent-mesh", error: 'Feature "agent-mesh" is disabled. Enable it with: hivra features enable agent-mesh' },
        { json, stdout, lines: ['DISABLED  Feature "agent-mesh" is off. Run `hivra features enable agent-mesh` to re-enable.'] },
      );
      return 1;
    }
    const socketPath = typeof flags.socket === "string" ? flags.socket : resolveMeshSocketPath({ homeDir });
    if (DAEMON_BACKED_PEER_SUBCOMMANDS.has(sub || "")) {
      await ensureMeshDaemon({ socketPath, cliDir: stateDir, homeDir });
    }

    const location = flags.local ? "local" : flags.cloud ? "cloud" : undefined;

    if (!sub || sub === "ls" || sub === "list") {
      const { peers, offlineAliases } = await listPeersWithMeta({ socketPath, location });
      const grouped = partitionPeersByLocation(peers);
      const rosterLines = formatGroupedPeerRoster(peers);
      if (offlineAliases.length > 0) {
        rosterLines.push("Offline aliased peers:");
        for (const a of offlineAliases) {
          rosterLines.push(`  - ${a.alias} -> ${a.peer_id} (offline${a.unread_count ? `, ${a.unread_count} unread` : ""})`);
        }
      }
      emit(
        {
          count: peers.length,
          localCount: grouped.localCount,
          cloudCount: grouped.cloudCount,
          localPeers: grouped.localPeers,
          cloudPeers: grouped.cloudPeers,
          peers,
          offline_aliases: offlineAliases,
        },
        {
          json,
          stdout,
          lines: rosterLines,
        },
      );
      return 0;
    }

    if (sub === "checkin") {
      const cwdResolved = path.resolve(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
      const runtime = typeof flags.runtime === "string" && flags.runtime.trim() ? flags.runtime.trim() : undefined;
      const sessionRef = typeof flags.session === "string" && flags.session.trim() ? flags.session.trim() : undefined;
      const peerId =
        (typeof flags.peer === "string" && flags.peer.trim()) ||
        (positionals[2] && !positionals[2].startsWith("-") ? positionals[2] : "") ||
        deriveLocalPeerId({ runtime, cwd: cwdResolved, sessionRef });
      const presenceRes = await reportPresence(
        {
          peer_id: peerId,
          runtime: runtime || "local-cli",
          repo_root: cwdResolved,
          repo_label: path.basename(cwdResolved) || "workspace",
          git_branch: detectGitBranchSafe(cwdResolved) || undefined,
          state: typeof flags.state === "string" ? flags.state : "idle",
          summary: typeof flags.summary === "string" ? flags.summary : undefined,
          session_ref: sessionRef,
          ttl_seconds: flags.ttl !== undefined ? Number(flags.ttl) : 300,
        },
        { socketPath, timeoutMs: 1500 },
      );
      let aliasRes = null;
      if (typeof flags.alias === "string" && flags.alias.trim()) {
        aliasRes = await setPeerAlias({ alias: flags.alias.trim(), peerId, location: "local" }, { socketPath });
      }
      emit(
        { ok: true, peer: presenceRes?.peer || { peer_id: peerId }, ...(aliasRes ? { alias: aliasRes.alias } : {}) },
        {
          json,
          stdout,
          lines: [`CHECKED IN  ${peerId}${aliasRes ? ` (alias: ${aliasRes.alias})` : ""}`],
        },
      );
      return 0;
    }

    if (sub === "status") {
      const target = positionals[2];
      if (!target) throw new Error("Usage: hivra peer status <peer> [--local|--cloud]");
      const peers = await listPeers({ socketPath, location });
      const resolved = resolvePeerMatch(peers, target, { location, command: "hivra peer status" });
      if (resolved.status === "ambiguous") {
        emit(
          { ok: false, code: "ambiguous_peer", error: resolved.error, candidates: resolved.candidates },
          { json, stdout, lines: resolved.error.split("\n") },
        );
        return 1;
      }
      if (resolved.status !== "matched" || !resolved.peer) {
        emit({ ok: false, error: `Peer "${target}" not found.` }, { json, stdout });
        return 1;
      }
      emit({ ok: true, peer: resolved.peer }, { json, stdout });
      return 0;
    }

    if (sub === "send") {
      const toPeerId = positionals[2];
      const body = positionals.slice(3).join(" ").trim();
      if (!toPeerId || !body) {
        throw new Error('Usage: hivra peer send <peer> "<message>" [--local|--cloud] [--files a,b] [--memory slug] [--with-git] [--thread <id>]');
      }
      try {
        const res = await sendPeerMessage(
          {
            toPeerId,
            body,
            location,
            fromPeerId: typeof flags.from === "string" ? flags.from : deriveLocalPeerId({ cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd() }),
            threadId: typeof flags.thread === "string" ? flags.thread : undefined,
            inReplyTo: typeof flags["reply-to"] === "string" ? flags["reply-to"] : undefined,
            kind: typeof flags.kind === "string" ? flags.kind : "note",
            cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
            files: parseAgentList(flags.files) || undefined,
            memorySlugs: parseAgentList(flags.memory) || undefined,
            withGit: flags["no-git"] ? false : true,
            ping: flags["no-ping"] ? false : true,
            silenceTimeoutMs: flags["silence-timeout"] !== undefined ? Number(flags["silence-timeout"]) : undefined,
            maxDurationMs: flags["max-duration"] !== undefined ? Number(flags["max-duration"]) : undefined,
          },
          { socketPath, fetchImpl },
        );
        let waitRes = null;
        if (flags.wait !== undefined && res?.envelope?.message_id) {
          const waitMs = typeof flags.wait === "string" && Number.isFinite(Number(flags.wait)) ? Number(flags.wait) : 30_000;
          waitRes = await waitForPeerReply(res.envelope.message_id, { timeoutMs: waitMs, socketPath });
        }
        const pingTag =
          Array.isArray(res?.ping?.channels) && res.ping.channels.length > 0
            ? ` · pinged: ${res.ping.channels.join(", ")}`
            : "";
        const payload = waitRes ? { ...res, wait: waitRes } : res;
        emit(payload, {
          json,
          stdout,
          lines: waitRes?.replied && waitRes.replies?.[0]
            ? [
                `SENT  -> [${res.routed === "cloud" ? "CLOUD" : "LOCAL"}] ${res.envelope?.to_peer_id} (message_id: ${res.envelope?.message_id})${pingTag}`,
                `REPLY from ${waitRes.replies[0].from_peer_id}: ${waitRes.replies[0].body}`,
              ]
            : [`SENT  -> [${res.routed === "cloud" ? "CLOUD" : "LOCAL"}] ${res.envelope?.to_peer_id} (message_id: ${res.envelope?.message_id}, thread: ${res.envelope?.thread_id})${pingTag}`],
        });
        return 0;
      } catch (err) {
        if (err?.code === "ambiguous_peer") {
          emit(
            { ok: false, code: "ambiguous_peer", error: err.message, candidates: err.candidates || [] },
            { json, stdout, lines: err.message.split("\n") },
          );
          return 1;
        }
        throw err;
      }
    }

    if (sub === "ask") {
      const toPeerId = positionals[2];
      const question = positionals.slice(3).join(" ").trim();
      if (!toPeerId || !question) {
        throw new Error('Usage: hivra peer ask <peer> "<question>" [--local|--cloud] [--files a,b] [--memory slug] [--with-git] [--wake] [--timeout 45000]');
      }
      try {
        const res = await askPeer(
          {
            toPeerId,
            question,
            location,
            fromPeerId: typeof flags.from === "string" ? flags.from : deriveLocalPeerId({ cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd() }),
            threadId: typeof flags.thread === "string" ? flags.thread : undefined,
            wake: flagBool(flags.wake),
            timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : 300_000,
            silenceTimeoutMs: flags["silence-timeout"] !== undefined ? Number(flags["silence-timeout"]) : undefined,
            maxDurationMs: flags["max-duration"] !== undefined ? Number(flags["max-duration"]) : undefined,
            cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
            files: parseAgentList(flags.files) || undefined,
            memorySlugs: parseAgentList(flags.memory) || undefined,
            withGit: flags["no-git"] ? false : true,
          },
          { socketPath, fetchImpl },
        );
        emit(res, {
          json,
          stdout,
          lines: res.answer
            ? [`ANSWER from ${res.answer.from_peer_id}:\n${res.answer.body}`]
            : [`QUEUED question -> [${res.routed === "cloud" ? "CLOUD" : "LOCAL"}] ${res.envelope?.to_peer_id}`],
        });
        return 0;
      } catch (err) {
        if (err?.code === "ambiguous_peer") {
          emit(
            { ok: false, code: "ambiguous_peer", error: err.message, candidates: err.candidates || [] },
            { json, stdout, lines: err.message.split("\n") },
          );
          return 1;
        }
        throw err;
      }
    }

    if (sub === "reply") {
      const messageId = positionals[2];
      const body = positionals.slice(3).join(" ").trim();
      if (!messageId || !body) {
        throw new Error('Usage: hivra peer reply <message-id> "<reply>" [--from <peer>] [--no-ping] [--files a,b] [--memory slug] [--no-git]');
      }
      const res = await replyToPeerMessage(
        {
          messageId,
          body,
          fromPeerId: typeof flags.from === "string" ? flags.from : undefined,
          cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
          files: parseAgentList(flags.files) || undefined,
          memorySlugs: parseAgentList(flags.memory) || undefined,
          withGit: flags["no-git"] ? false : true,
          ping: flags["no-ping"] ? false : true,
        },
        { socketPath, fetchImpl },
      );
      const pingTag =
        Array.isArray(res?.ping?.channels) && res.ping.channels.length > 0
          ? ` · pinged: ${res.ping.channels.join(", ")}`
          : "";
      emit(res, {
        json,
        stdout,
        lines: [`REPLIED  -> ${res.envelope?.to_peer_id} (in_reply_to: ${res.in_reply_to}, thread: ${res.envelope?.thread_id})${pingTag}`],
      });
      return 0;
    }

    if (sub === "receipt") {
      const messageId = positionals[2];
      if (!messageId) {
        throw new Error("Usage: hivra peer receipt <message-id> [--wait <ms>] [--json]");
      }
      const waitMs = typeof flags.wait === "string" && Number.isFinite(Number(flags.wait)) ? Number(flags.wait) : 30_000;
      const res =
        flags.wait !== undefined
          ? await waitForPeerReply(messageId, { timeoutMs: waitMs, socketPath })
          : await getPeerMessageReceipt(messageId, { socketPath });
      const r = res.receipt || {};
      emit(res, {
        json,
        stdout,
        lines: [
          `RECEIPT  ${messageId} · state=${r.state || "unknown"} · queued=${r.queued_at || "-"} · read=${r.read_at || "-"} · replied=${r.replied_at || "-"}${r.replied_by_message_id ? ` (by ${r.replied_by_message_id})` : ""}`,
        ],
      });
      return 0;
    }

    if (sub === "history") {
      const res = await getPeerHistory({
        peerId: typeof flags.peer === "string" ? flags.peer : undefined,
        threadId: typeof flags.thread === "string" ? flags.thread : undefined,
        query: typeof flags.query === "string" ? flags.query : typeof flags.q === "string" ? flags.q : undefined,
        limit: flags.limit ? Number(flags.limit) : 50,
        socketPath,
      });
      emit(res, {
        json,
        stdout,
        lines:
          res.messages?.length > 0
            ? res.messages.map(
                (m) =>
                  `[${m.created_at}] (${m.thread_id}) ${m.from_peer_id} -> ${m.to_peer_id}: ${m.body}`,
              )
            : ["No mesh history messages found."],
      });
      return 0;
    }

    if (sub === "convos" || sub === "conversations") {
      const res = await listPeerConversations(
        {
          query: typeof flags.query === "string" ? flags.query : typeof flags.q === "string" ? flags.q : undefined,
          runtime: typeof flags.runtime === "string" ? flags.runtime : undefined,
          project: typeof flags.project === "string" ? flags.project : undefined,
          peer: typeof flags.peer === "string" ? flags.peer : undefined,
          before: typeof flags.before === "string" ? flags.before : undefined,
          limit: flags.limit ? Number(flags.limit) : 50,
        },
        { socketPath },
      );
      emit(res, {
        json,
        stdout,
        lines: (() => {
          if (!res.conversations?.length) return ["No conversations found."];
          const out = res.conversations.map((c) => {
            const id = c.conversationId || c.conversation_id;
            const rt = c.agentRuntime || c.agent_runtime || "agent";
            const proj = c.projectLabel || c.project_label || "general";
            const turns = c.turnCount ?? c.turn_count ?? 0;
            const last = c.lastMessageAt || c.last_message_at || "";
            return `[${rt}] ${id} (${turns} turns, ${proj}, ${last}) — ${c.title || "Untitled"}`;
          });
          const total = Number(res.total_count ?? out.length);
          if (total > out.length || res.has_more) {
            out.push(`Showing ${out.length} of ${total} conversations${res.next_before ? ` · next page: --before ${res.next_before}` : ""}`);
          }
          return out;
        })(),
      });
      return 0;
    }

    if (sub === "convo" || sub === "conversation") {
      const convId = positionals[2];
      if (!convId) throw new Error("Usage: hivra peer convo <conversation-id> [--offset N] [--limit N] [--json]");
      const res = await readPeerConversation(
        convId,
        {
          offset: flags.offset !== undefined ? Number(flags.offset) : 0,
          limit: flags.limit !== undefined ? Number(flags.limit) : 100,
        },
        { socketPath },
      );
      emit(res, {
        json,
        stdout,
        lines:
          res.turns?.length > 0
            ? res.turns.map((t) => `[${t.turnIndex ?? t.turn_index}] ${t.role}: ${t.bodyMd || t.body_md || ""}`)
            : [`No turns found for conversation ${convId}.`],
      });
      return 0;
    }

    if (sub === "sync-convos") {
      const runtimes = typeof flags.runtime === "string" ? flags.runtime.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const res = await syncPeerConversations(
        {
          runtimes,
          limit: flags.limit ? Number(flags.limit) : 0,
          force: Boolean(flags.force),
        },
        { socketPath, timeoutMs: 600_000 },
      );
      emit(res, {
        json,
        stdout,
        lines: [
          `SYNCED  ${res.synced ?? 0} conversation(s) (${res.discovered ?? 0} discovered, ${res.pending ?? 0} pending, ${res.errors ?? 0} errors)`,
        ],
      });
      return res.ok ? 0 : 1;
    }

    if (sub === "thread") {
      const threadId = positionals[2];
      if (!threadId) throw new Error("Usage: hivra peer thread <thread-id> [--json]");
      const res = await getPeerThread(threadId, { socketPath });
      emit(res, {
        json,
        stdout,
        lines:
          res.messages?.length > 0
            ? res.messages.map(
                (m) =>
                  `[${m.created_at}] ${m.from_peer_id} -> ${m.to_peer_id} (${m.receipt?.state || m.status}${m.in_reply_to ? `, reply_to=${m.in_reply_to.slice(0, 8)}` : ""}): ${m.body}`,
              )
            : [`No messages found for thread ${threadId}.`],
      });
      return 0;
    }

    if (sub === "share") {
      const cwdResolved = path.resolve(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
      const targetArg = positionals[2];
      const includeGitDiff = Boolean(flags.diff);
      const isExistingFile = targetArg && fs.existsSync(path.resolve(cwdResolved, targetArg));
      const fromPeerId = typeof flags.from === "string" ? flags.from : deriveLocalPeerId({ cwd: cwdResolved });
      const shared = await sharePeerArtifact(
        {
          name: typeof flags.name === "string" ? flags.name : undefined,
          filePath: isExistingFile ? targetArg : undefined,
          content: !includeGitDiff && !isExistingFile && targetArg ? positionals.slice(2).join(" ") : undefined,
          includeGitDiff,
          fromPeerId,
          threadId: typeof flags.thread === "string" ? flags.thread : undefined,
          cwd: cwdResolved,
          localOnly: Boolean(flags["local-only"]),
          requireCloud: Boolean(flags.cloud || (typeof flags.to === "string" && /^cloud:/i.test(flags.to.trim()))),
          allowExternalPath: Boolean(isExistingFile && path.isAbsolute(targetArg)),
        },
        { socketPath, fetchImpl },
      );
      if (typeof flags.to === "string" && flags.to.trim()) {
        const art = shared.artifact;
        const sent = await sendPeerMessage(
          {
            fromPeerId,
            toPeerId: flags.to.trim(),
            ...(location ? { location } : {}),
            body:
              typeof flags.message === "string" && flags.message.trim()
                ? flags.message.trim()
                : `Shared ${art.kind} "${art.name}" (${art.size_bytes} bytes). Fetch via: hivra peer fetch ${art.artifact_id}`,
            threadId: typeof flags.thread === "string" ? flags.thread : undefined,
            artifacts: [{ type: "artifact", value: art.artifact_id, label: art.name }],
            withGit: false,
            ping: flags["no-ping"] ? false : true,
            cwd: cwdResolved,
          },
          { socketPath, fetchImpl },
        );
        emit(
          {
            ok: true,
            artifact: art,
            cloud_synced: Boolean(shared.cloud_synced),
            ...(shared.cloud_sync_warning ? { cloud_sync_warning: shared.cloud_sync_warning } : {}),
            delivery: sent,
          },
          {
          json,
          stdout,
          lines: [`SHARED  ${art.artifact_id} (${art.name}, ${art.size_bytes} bytes) -> ${sent.envelope?.to_peer_id}`],
        });
        return 0;
      }
      emit(shared, {
        json,
        stdout,
        lines: [`SHARED  ${shared.artifact.artifact_id} (${shared.artifact.name}, ${shared.artifact.size_bytes} bytes)`],
      });
      return 0;
    }

    if (sub === "fetch") {
      const artifactId = positionals[2];
      if (!artifactId) throw new Error("Usage: hivra peer fetch <artifact-id> [--out <path>] [--json]");
      const res = await fetchPeerArtifact(artifactId, {
        outputPath: typeof flags.out === "string" ? flags.out : undefined,
        socketPath,
        fetchImpl,
      });
      emit(res, {
        json,
        stdout,
        lines: res.saved_path
          ? [`SAVED  ${res.artifact?.artifact_id || artifactId} (${res.artifact?.name || "file"}, ${res.artifact?.size_bytes || 0} bytes) -> ${res.saved_path}`]
          : [res.artifact?.content || ""],
      });
      return 0;
    }

    if (sub === "inbox") {
      const shouldAck = flags.peek ? false : Boolean(flags.ack || flags["mark-read"]);
      const explicitPeer = typeof flags.peer === "string" ? flags.peer : positionals[2] || "";
      if (explicitPeer) {
        const res = await readPeerInbox(explicitPeer, {
          ack: shouldAck,
          includeDelivered: Boolean(flags.all),
          socketPath,
        });
        emit(res, {
          json,
          stdout,
          lines:
            res.formatted?.length > 0
              ? res.formatted
              : [`No unread peer messages for ${explicitPeer}.`],
        });
        return 0;
      }
      const cwdResolved = path.resolve(typeof flags.cwd === "string" && flags.cwd.trim() ? flags.cwd : process.cwd());
      const defaultPeerId = deriveLocalPeerId({ cwd: cwdResolved });
      const onlineLocal = await listPeers({ socketPath, location: "local" }).catch(() => []);
      const targetPeerIds = new Set([defaultPeerId]);
      for (const p of onlineLocal) {
        if (p?.repo_root && path.resolve(p.repo_root) === cwdResolved) {
          targetPeerIds.add(p.peer_id);
        }
      }
      const results = await Promise.all(
        [...targetPeerIds].map((pid) =>
          readPeerInbox(pid, { ack: shouldAck, includeDelivered: Boolean(flags.all), socketPath }),
        ),
      );
      const messages = results.flatMap((r) => (Array.isArray(r?.messages) ? r.messages : []));
      const formatted = results.flatMap((r) => (Array.isArray(r?.formatted) ? r.formatted : []));
      emit(
        { ok: true, peer_id: defaultPeerId, checked_peers: [...targetPeerIds], messages, formatted },
        {
          json,
          stdout,
          lines:
            formatted.length > 0
              ? formatted
              : [`No unread peer messages for ${defaultPeerId}.`],
        },
      );
      return 0;
    }

    if (sub === "broadcast") {
      const body = positionals.slice(2).join(" ").trim();
      if (!body) throw new Error('Usage: hivra peer broadcast "<message>" [--files a,b] [--memory slug] [--with-git] [--thread <id>]');
      const res = await broadcastPeerMessage(
        {
          body,
          fromPeerId: typeof flags.from === "string" ? flags.from : deriveLocalPeerId(),
          threadId: typeof flags.thread === "string" ? flags.thread : undefined,
          kind: typeof flags.kind === "string" ? flags.kind : "note",
          cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
          files: parseAgentList(flags.files) || undefined,
          memorySlugs: parseAgentList(flags.memory) || undefined,
          withGit: Boolean(flags["with-git"]),
        },
        { socketPath, fetchImpl },
      );
      emit(res, {
        json,
        stdout,
        lines: [`BROADCAST  delivered to ${res.delivered?.length ?? 0} online peer(s) (thread: ${res.thread_id})`],
      });
      return 0;
    }

    if (sub === "alias") {
      const aliasAction = (positionals[2] || "ls").toLowerCase();
      if (aliasAction === "ls" || aliasAction === "list") {
        const aliases = await listPeerAliases({ socketPath });
        const entries = Object.entries(aliases);
        emit(
          { ok: true, count: entries.length, aliases },
          {
            json,
            stdout,
            lines:
              entries.length === 0
                ? ["No peer aliases configured. Set one with: hivra peer alias set <name> <peer_id>"]
                : entries.map(([name, target]) => `${name.padEnd(16)} -> ${target}`),
          },
        );
        return 0;
      }
      if (aliasAction === "set") {
        const aliasName = positionals[3];
        const targetPeer = positionals[4];
        if (!aliasName || !targetPeer) {
          throw new Error("Usage: hivra peer alias set <alias> <peer_id_or_name> [--local|--cloud]");
        }
        try {
          const res = await setPeerAlias({ alias: aliasName, peerId: targetPeer, location }, { socketPath });
          emit(res, {
            json,
            stdout,
            lines: [`ALIAS  ${res.alias} -> ${res.peer_id}`],
          });
          return 0;
        } catch (err) {
          if (err?.code === "ambiguous_peer") {
            emit(
              { ok: false, code: "ambiguous_peer", error: err.message, candidates: err.candidates || [] },
              { json, stdout, lines: err.message.split("\n") },
            );
            return 1;
          }
          throw err;
        }
      }
      if (aliasAction === "rm" || aliasAction === "remove" || aliasAction === "delete") {
        const aliasName = positionals[3];
        if (!aliasName) throw new Error("Usage: hivra peer alias rm <alias>");
        const res = await removePeerAlias(aliasName, { socketPath });
        emit(res, {
          json,
          stdout,
          lines: [res.removed ? `REMOVED  alias ${res.alias}` : `Alias "${res.alias}" was not set.`],
        });
        return 0;
      }
      throw new Error("Usage: hivra peer alias <ls|set|rm> [alias] [peer]");
    }

    if (sub === "watch") {
      if (!json) {
        const initialPeers = await listPeers({ socketPath, location }).catch(() => []);
        for (const line of formatGroupedPeerRoster(initialPeers)) {
          stdout.write(`${line}\n`);
        }
        stdout.write("\nWatching live agent mesh events (Ctrl+C to stop)...\n");
      }
      const controller = new AbortController();
      const onStop = () => controller.abort();
      process.once("SIGINT", onStop);
      process.once("SIGTERM", onStop);
      try {
        await streamMeshEvents({
          socketPath,
          signal: controller.signal,
          onEvent: ({ event, data }) => {
            if (event === "ready") return;
            if (location && data?.peer?.location && data.peer.location !== location) return;
            if (location && data?.location && data.location !== location) return;
            if (json) {
              stdout.write(`${JSON.stringify({ event, data })}\n`);
              return;
            }
            if (event === "peer_upsert" && data?.peer) {
              const p = data.peer;
              const tag = p.location === "cloud" ? "[CLOUD]" : "[LOCAL]";
              stdout.write(`[PEER] ${tag} ${p.peer_id}${p.alias ? ` (${p.alias})` : ""} · ${p.state}${p.summary ? ` — ${p.summary}` : ""}\n`);
            } else if (event === "message_enqueued") {
              stdout.write(`[MSG] ${data.from_peer_id} -> ${data.to_peer_id} (${data.kind})\n`);
            } else if (event === "broadcast") {
              stdout.write(`[BROADCAST] ${data.from_peer_id} -> ${data.delivered_count} peer(s)\n`);
            } else if (event === "peer_alias") {
              stdout.write(`[ALIAS] ${data.action} ${data.alias}${data.peer_id ? ` -> ${data.peer_id}` : ""}\n`);
            } else if (event.startsWith("peer_wake_")) {
              stdout.write(`[WAKE] ${event.replace("peer_wake_", "")} ${data.wake_id || ""} ${data.peer_id || data.from_peer_id || ""}${data.error ? ` — ${data.error}` : ""}\n`);
            } else if (event === "channel_message") {
              stdout.write(`[CHANNEL] #${data.channel_name || ""} ${data.message?.from_peer_id || ""}: ${String(data.message?.body || "").slice(0, 120)}\n`);
            }
          },
        });
      } finally {
        process.off("SIGINT", onStop);
        process.off("SIGTERM", onStop);
      }
      return 0;
    }

    if (sub === "join") {
      const cwdResolved = path.resolve(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
      const res = await joinMeshLocally({
        name: typeof flags.name === "string" ? flags.name : undefined,
        runtime: typeof flags.runtime === "string" ? flags.runtime : "custom",
        alias: typeof flags.alias === "string" ? flags.alias : undefined,
        summary: typeof flags.summary === "string" ? flags.summary : "Online and ready",
        cwd: cwdResolved,
        sessionRef: typeof flags.session === "string" ? flags.session : undefined,
        socketPath,
        cliDir: stateDir,
        fetchImpl,
      });
      emit(res, {
        json,
        stdout,
        lines: [
          `JOINED  ${res.peer_id}${res.alias ? ` (alias: ${res.alias})` : ""} — local mesh ready${res.cloud_enrolled ? " + cloud mesh synced" : ""}`,
        ],
      });
      return 0;
    }

    if (sub === "approve") {
      const codeArg = positionals[2];
      if (!codeArg) throw new Error("Usage: hivra peer approve <code|approve_url> [--deny] [--json]");
      const res = await approveMeshJoinCode(codeArg, {
        deny: Boolean(flags.deny),
        cliDir: stateDir,
        fetchImpl,
      });
      emit(res, {
        json,
        stdout,
        lines: [
          res.status === "denied"
            ? `DENIED  join request ${codeArg}`
            : `APPROVED  ${res.name || "Agent"} (${res.runtime || "agent"}) -> ${res.peer_id || ""}`,
        ],
      });
      return 0;
    }

    if (sub === "remove" || sub === "rm" || sub === "kick") {
      const targetArg = positionals[2];
      if (!targetArg) throw new Error("Usage: hivra peer remove <peer_id_or_alias> [--local-only] [--no-revoke] [--reason <text>] [--json]");
      const res = await removePeer(targetArg, {
        localOnly: Boolean(flags["local-only"]),
        revoke: !flags["no-revoke"],
        reason: typeof flags.reason === "string" ? flags.reason : undefined,
        location: flags.local ? "local" : flags.cloud ? "cloud" : undefined,
        socketPath,
      });
      emit(res, {
        json,
        stdout,
        lines: [
          `REMOVED  ${res.peer_id}${res.cloud?.revoked ? " (cloud access revoked)" : ""}`,
        ],
      });
      return 0;
    }

    if (sub === "invite") {
      const agentArg = positionals[2] || (typeof flags.agent === "string" ? flags.agent : "custom");
      const label = typeof flags.name === "string" ? flags.name : typeof flags.label === "string" ? flags.label : undefined;
      const alias = typeof flags.alias === "string" ? flags.alias : undefined;
      const cfg = loadCliConfig(stateDir);
      let enrollment = null;
      if (cfg?.token && cfg?.url) {
        try {
          const hub = new HubClient({ url: cfg.url, token: cfg.token, cliDir: stateDir, fetchImpl });
          enrollment = await hub.autoEnrollSharedMemory({
            label: label || `${agentArg} (via Hivra invite)`,
            clientKind: "custom_app",
            acceptConsent: flagBool(flags["accept-memory-consent"]),
          });
        } catch {
          enrollment = null;
        }
      }
      const pack = buildUniversalAgentJoinPack({
        agent: agentArg,
        label,
        alias,
        hubUrl: cfg?.url || "https://hivra.cloud",
        enrollment,
      });
      emit(pack, {
        json,
        stdout,
        lines: [
          `INVITE  ${pack.displayName} (${pack.surface}) -> peer_id: ${pack.peerId}`,
          pack.hasSingleUseNonce
            ? "NONCE   Single-use join nonce embedded (ready to paste)."
            : "NONCE   Not signed in or memory consent not yet granted — sign in with 'hivra login' to auto-embed a join nonce.",
          "",
          pack.prompt,
        ],
      });
      return 0;
    }

    if (sub === "wakes" || sub === "wake") {
      const action = positionals[2] || "ls";
      if (action === "ls" || action === "list") {
        const res = await listPeerWakes({
          peerId: typeof flags.peer === "string" ? flags.peer : undefined,
          state: typeof flags.state === "string" ? flags.state : undefined,
          socketPath,
        });
        const wakes = res.wakes || [];
        emit(res, {
          json,
          stdout,
          lines:
            wakes.length === 0
              ? ["No active or recent peer wakes."]
              : wakes.map(
                  (w) =>
                    `${w.wake_id}  ${w.state.padEnd(10)}  ${w.peer_id}  phase=${w.phase}  elapsed=${Math.round((w.elapsed_ms || 0) / 1000)}s  silent=${Math.round((w.silent_ms || 0) / 1000)}s/${w.silence_timeout_ms > 0 ? `${Math.round(w.silence_timeout_ms / 1000)}s` : "off"}${w.max_duration_ms > 0 ? `  max=${Math.round(w.max_duration_ms / 1000)}s` : "  max=unlimited"}${w.queue_position ? `  pos=#${w.queue_position}` : ""}`,
                ),
        });
        return 0;
      }
      if (action === "status" || action === "show") {
        const wakeId = positionals[3];
        if (!wakeId) throw new Error("Usage: hivra peer wakes status <wake-id>");
        const res = await getPeerWake(wakeId, { socketPath });
        emit(res, {
          json,
          stdout,
          lines: [
            `WAKE ${res.wake.wake_id} · state=${res.wake.state} · peer=${res.wake.peer_id} · phase=${res.wake.phase} · elapsed=${Math.round((res.wake.elapsed_ms || 0) / 1000)}s · silent=${Math.round((res.wake.silent_ms || 0) / 1000)}s/${res.wake.silence_timeout_ms > 0 ? `${Math.round(res.wake.silence_timeout_ms / 1000)}s` : "off"} · max=${res.wake.max_duration_ms > 0 ? `${Math.round(res.wake.max_duration_ms / 1000)}s` : "unlimited"}`,
          ],
        });
        return 0;
      }
      if (action === "cancel") {
        const wakeId = positionals[3];
        if (!wakeId) throw new Error("Usage: hivra peer wakes cancel <wake-id>");
        const res = await cancelPeerWake(wakeId, { socketPath });
        emit(res, {
          json,
          stdout,
          lines: [res.cancelled ? `CANCELLED wake ${wakeId}` : `Wake ${wakeId} is already ${res.wake?.state || "finished"}.`],
        });
        return 0;
      }
      if (action === "pause" || action === "resume") {
        const peerTarget = positionals[3];
        if (!peerTarget) throw new Error(`Usage: hivra peer wakes ${action} <peer>`);
        const res = await setPeerWakeQueuePaused(peerTarget, action === "pause", { socketPath });
        emit(res, {
          json,
          stdout,
          lines: [`${action.toUpperCase()}D wake queue for ${res.peer_id} (queued=${res.queued_count})`],
        });
        return 0;
      }
      throw new Error("Usage: hivra peer wakes <ls|status <id>|cancel <id>|pause <peer>|resume <peer>>");
    }

    if (sub === "channel" || sub === "channels") {
      const action = positionals[2] || "ls";
      if (action === "ls" || action === "list") {
        const res = await listMeshChannels({ socketPath });
        const channels = res.channels || [];
        emit(res, {
          json,
          stdout,
          lines:
            channels.length === 0
              ? ["No mesh channels yet. Create one with: hivra peer channel create <name> [--lead <peer>] [--members a,b]"]
              : channels.map(
                  (c) =>
                    `#${c.name.padEnd(18)}  mode=${c.routing_mode}  members=${c.member_count}  msgs=${c.message_count}${c.lead_peer_id ? `  lead=${c.lead_peer_id}` : ""}`,
                ),
        });
        return 0;
      }
      if (action === "create") {
        const name = positionals[3];
        if (!name) throw new Error("Usage: hivra peer channel create <name> [--title ...] [--members a,b] [--lead <peer>] [--mode lead_first|mentions|broadcast]");
        const res = await upsertMeshChannel(
          {
            name,
            title: typeof flags.title === "string" ? flags.title : undefined,
            instructions: typeof flags.instructions === "string" ? flags.instructions : undefined,
            members: parseAgentList(flags.members) || undefined,
            leadPeerId: typeof flags.lead === "string" ? flags.lead : undefined,
            routingMode: typeof flags.mode === "string" ? flags.mode : undefined,
          },
          { socketPath },
        );
        emit(res, {
          json,
          stdout,
          lines: [`CHANNEL  #${res.channel.name} · mode=${res.channel.routing_mode} · members=${res.channel.member_count}${res.channel.lead_peer_id ? ` · lead=${res.channel.lead_peer_id}` : ""}`],
        });
        return 0;
      }
      if (action === "show" || action === "read") {
        const name = positionals[3];
        if (!name) throw new Error("Usage: hivra peer channel show <name> [--limit 50]");
        const res = await getMeshChannel(name, {
          limit: flags.limit !== undefined ? Number(flags.limit) : 50,
          socketPath,
        });
        const ch = res.channel;
        emit(res, {
          json,
          stdout,
          lines: [
            `CHANNEL  #${ch.name} (${ch.title}) · mode=${ch.routing_mode} · members=${ch.members.join(", ") || "(none)"}`,
            ...(ch.messages || []).map((m) => `  [${m.created_at}] ${m.from_peer_id}: ${m.body}`),
          ],
        });
        return 0;
      }
      if (action === "join" || action === "leave") {
        const name = positionals[3];
        const peerTarget = positionals[4] || (typeof flags.peer === "string" ? flags.peer : deriveLocalPeerId());
        if (!name) throw new Error(`Usage: hivra peer channel ${action} <name> [peer]`);
        const res = await updateMeshChannelMembers(
          name,
          action === "join" ? { add: [peerTarget] } : { remove: [peerTarget] },
          { socketPath },
        );
        emit(res, {
          json,
          stdout,
          lines: [`UPDATED  #${res.channel.name} members (${res.channel.member_count}): ${res.channel.members.join(", ")}`],
        });
        return 0;
      }
      if (action === "post" || action === "send") {
        const name = positionals[3];
        const body = positionals.slice(4).join(" ").trim();
        if (!name || !body) {
          throw new Error('Usage: hivra peer channel post <name> "<message>" [--from <peer>] [--no-ping] [--files a,b]');
        }
        const res = await postMeshChannel(
          {
            name,
            body,
            fromPeerId: typeof flags.from === "string" ? flags.from : deriveLocalPeerId({ cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd() }),
            files: parseAgentList(flags.files) || undefined,
            memorySlugs: parseAgentList(flags.memory) || undefined,
            withGit: Boolean(flags["with-git"]),
            ping: flags["no-ping"] ? false : true,
            silenceTimeoutMs: flags["silence-timeout"] !== undefined ? Number(flags["silence-timeout"]) : undefined,
            maxDurationMs: flags["max-duration"] !== undefined ? Number(flags["max-duration"]) : undefined,
            cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
          },
          { socketPath },
        );
        emit(res, {
          json,
          stdout,
          lines: [
            `POSTED   #${res.channel.name} (${res.routing_reason}) -> routed to ${res.deliveries.length} peer(s)`,
            ...res.deliveries.map((d) => `  -> ${d.peer_id} (msg: ${d.message_id}, mode: ${d.ping?.mode || "inbox"})`),
          ],
        });
        return 0;
      }
      throw new Error("Usage: hivra peer channel <ls|create|show|join|leave|post> ...");
    }

    if (sub === "sessions") {
      const sessions = discoverLocalSessions({
        runtime: typeof flags.runtime === "string" ? flags.runtime : "all",
        cwd: typeof flags.cwd === "string" ? flags.cwd : null,
        limit: flags.limit !== undefined ? Number(flags.limit) : 20,
        homeDir,
      });
      emit(
        { ok: true, count: sessions.length, sessions },
        {
          json,
          stdout,
          lines:
            sessions.length === 0
              ? ["No resumable local Claude Code, Codex, or Antigravity sessions found."]
              : sessions.map(
                  (s) =>
                    `[${s.runtime.padEnd(11)}] ${s.session_id}  ${(s.updated_at || "").slice(0, 16)}  ${s.repo_label ? `(${s.repo_label}) ` : ""}${s.title}`,
                ),
        },
      );
      return 0;
    }

    throw new Error("Usage: hivra peer <ls|checkin|status|send|reply|receipt|thread|share|fetch|ask|broadcast|inbox|wakes|channel|sessions|alias|watch|invite>");
  }

  if (cmd === "move") {
    if ((sub === "cloud" || sub === "local") && !isFeatureEnabled("cloud-move", stateDir)) {
      emit(
        { ok: false, disabled: "cloud-move", error: 'Feature "cloud-move" is disabled. Enable it with: hivra features enable cloud-move' },
        { json, stdout, lines: ['DISABLED  Feature "cloud-move" is off. Run `hivra features enable cloud-move` to re-enable.'] },
      );
      return 1;
    }
    const cfg = loadCliConfig(stateDir);
    const hubClient = cfg?.token && cfg?.url ? new HubClient({ cliDir: stateDir, fetchImpl }) : null;

    if (sub === "cloud") {
      const res = await moveToCloud({
        hubClient,
        computerId: typeof flags.computer === "string" ? flags.computer : "auto",
        mode: flags.mode === "delegate" ? "delegate" : "transfer",
        runtime: typeof flags.runtime === "string" ? flags.runtime : "auto",
        sync: flags.sync === "mutagen" ? "mutagen" : "git",
        cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
        remoteCwd: typeof flags["remote-cwd"] === "string" ? flags["remote-cwd"] : "/workspace",
        homeDir,
        sessionId: typeof flags["session-id"] === "string" ? flags["session-id"] : undefined,
        summary: typeof flags.summary === "string" ? flags.summary : "",
        dryRun: flagBool(flags["dry-run"]),
        autoLaunch: Boolean(flags.launch),
        cpu: flags.cpu !== undefined ? Number(flags.cpu) : 1,
        ram: flags.ram !== undefined ? Number(flags.ram) : 2,
        prompt: typeof flags.prompt === "string" ? flags.prompt : "",
        port: flags.port !== undefined ? Number(flags.port) : undefined,
        devCmd: typeof flags["dev-cmd"] === "string" ? flags["dev-cmd"] : "",
        previewSlug: typeof flags["preview-slug"] === "string" ? flags["preview-slug"] : "",
        noStartSession: Boolean(flags["no-start-session"]),
        brainStateDir: typeof flags["brain-state-dir"] === "string" ? flags["brain-state-dir"] : undefined,
      });
      emit(res, {
        json,
        stdout,
        lines: res.dryRun
          ? [
              "DRY RUN  Move to cloud (" + res.mode + ") — runtime: " + res.manifest.runtime + ", strategy: " + res.manifest.session_strategy,
              "Excluded secret files: " + res.manifest.excluded_secret_paths.length + " | Redacted secrets: " + res.manifest.redacted_secret_matches,
            ]
          : [
              "READY  Move " + res.operation.move_id + " (" + res.operation.mode + ") -> " + res.operation.target_computer_id,
              ...(res.operation.remote_workspace_path ? ["Workspace: " + res.operation.remote_workspace_path] : []),
              ...(res.dashboardUrl ? ["Open anywhere: " + res.dashboardUrl] : []),
              ...(res.preview?.previewUrl ? ["Private Preview: " + res.preview.previewUrl] : []),
              ...(res.operation.resume_command ? ["Resume: " + res.operation.resume_command] : []),
            ],
      });
      return 0;
    }

    if (sub === "local") {
      const res = await moveToLocal({
        hubClient,
        moveId: typeof flags["move-id"] === "string" ? flags["move-id"] : positionals[2] || null,
        computerId: typeof flags.computer === "string" ? flags.computer : null,
        remoteCwd: typeof flags["remote-cwd"] === "string" ? flags["remote-cwd"] : null,
        runtime: typeof flags.runtime === "string" ? flags.runtime : null,
        mode: flags.mode === "delegate" ? "delegate" : "transfer",
        cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
        homeDir,
        applyMode: typeof flags.apply === "string" ? flags.apply : "branch",
      });
      emit(res, {
        json,
        stdout,
        lines: res.operation?.applied_branch
          ? [
              "READY  Pulled cloud changes onto branch " + res.operation.applied_branch + " (rollback ref: " + (res.operation.rollback_ref || "none") + ")",
              ...(res.operation.resume_command ? ["Resume: " + res.operation.resume_command] : []),
              "Undo anytime: hivra move rollback " + res.operation.move_id,
            ]
          : undefined,
      });
      return 0;
    }

    if (sub === "status") {
      const localMoves = listLocalMoveRecords({ homeDir });
      const targetId = positionals[2];
      if (targetId) {
        const match = localMoves.find((m) => m.move_id === targetId);
        if (!match) {
          emit({ ok: false, error: `Move "${targetId}" not found.` }, { json, stdout });
          return 1;
        }
        emit({ ok: true, move: match }, { json, stdout });
        return 0;
      }
      emit({ count: localMoves.length, moves: localMoves }, { json, stdout });
      return 0;
    }

    if (sub === "rollback") {
      const moveId = positionals[2];
      if (!moveId) throw new Error("Usage: hivra move rollback <move-id>");
      const res = rollbackLocalMove(moveId, { homeDir });
      emit(res, {
        json,
        stdout,
        lines: [`ROLLED BACK  Move ${moveId} restored to ${res.operation.rollback_ref || "previous state"}`],
      });
      return 0;
    }

    throw new Error("Usage: hivra move <cloud|local|status|rollback>");
  }

  const autoWireAgentsAfterLogin = () => {
    if (flags["no-agents"]) return null;
    try {
      const tier = typeof flags.tier === "string" && flags.tier.trim() ? flags.tier.trim() : "workspace-coop";
      return installHivraForAgents({ homeDir, stateDir, tier, installHooks: true });
    } catch {
      return null;
    }
  };

  const formatAutoWireLines = (agentResult) => {
    if (!agentResult || agentResult.installed.length === 0) return [];
    const names = agentResult.installed.map((item) => item.name).join(", ");
    return [`READY  Connected coding agents automatically: ${names} (permission: ${agentResult.tier})`];
  };

  if (cmd === "login") {
    const url = typeof flags.url === "string" ? flags.url : "https://hivra.cloud";
    if (typeof flags.token === "string" && flags.token.trim()) {
      const saved = saveCliConfig({ url, token: flags.token, email: flags.email || null }, stateDir);
      const agents = autoWireAgentsAfterLogin();
      emit({ ok: true, url: saved.config.url, filePath: saved.filePath, ...(agents ? { agents } : {}) }, {
        json,
        stdout,
        lines: [`READY  Connected CLI to ${saved.config.url}`, ...formatAutoWireLines(agents)],
      });
      return 0;
    }
    if (typeof flags.code === "string" && flags.code.trim()) {
      const res = await exchangeOneTimeCode({
        url,
        code: flags.code,
        label: typeof flags.label === "string" ? flags.label : "Hivra CLI",
        cliDir: stateDir,
        fetchImpl,
      });
      const agents = autoWireAgentsAfterLogin();
      emit({ ok: true, ...res, ...(agents ? { agents } : {}) }, {
        json,
        stdout,
        lines: [`READY  Connected CLI to ${res.url} (${res.label})`, ...formatAutoWireLines(agents)],
      });
      return 0;
    }
    if (typeof flags.email === "string" && flags.email.trim()) {
      const email = flags.email.trim();
      const passwordEnv = typeof flags["password-env"] === "string" ? flags["password-env"] : "HIVRA_OPERATOR_PASSWORD";
      const password = process.env[passwordEnv] || "";
      if (!password) {
        throw new Error(`Set ${passwordEnv} when signing in with --email (or omit --email for browser login).`);
      }
      const res = await loginSelfHost({ url, email, password, cliDir: stateDir, fetchImpl });
      const agents = autoWireAgentsAfterLogin();
      emit({ ok: true, ...res, ...(agents ? { agents } : {}) }, {
        json,
        stdout,
        lines: [`READY  Signed in to ${res.url} as ${res.email}`, ...formatAutoWireLines(agents)],
      });
      return 0;
    }

    const res = await loginWithBrowser({
      url,
      label: typeof flags.label === "string" ? flags.label : "Hivra CLI",
      cliDir: stateDir,
      fetchImpl,
      openBrowser: flags["no-browser"] !== true,
      onUserCode: ({ userCode, verificationUrl, browserOpened }) => {
        if (!json) {
          stdout.write(`\nVerification code: ${userCode}\n`);
          stdout.write(`${browserOpened ? "Opened" : "Open"} in browser: ${verificationUrl}\n`);
          stdout.write("Waiting for approval...\n");
        }
      },
    });
    const agents = autoWireAgentsAfterLogin();
    emit({ ok: true, ...res, ...(agents ? { agents } : {}) }, {
      json,
      stdout,
      lines: [`READY  Connected CLI to ${res.url} (${res.label})`, ...formatAutoWireLines(agents)],
    });
    return 0;
  }

  if (cmd === "guide") {
    const cfg = loadCliConfig(stateDir);
    const policy = readAgentPolicy({ homeDir });
    const agents = detectCodingAgents({ homeDir });
    const memStatus = getSharedMemoryLocalStatus({ cliDir: stateDir, homeDir, env: process.env });
    const activeCheckpoint = inspectActiveRepoCheckpoint({
      cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
      homeDir,
      env: process.env,
    });
    const daemonInstalled = Boolean(findCompanionBinary("hivra-sessiond", { homeDir }));
    const daemonHealth = await checkSessionDaemonHealth({ homeDir });
    let sessions = [];
    let inbox = [];
    if (daemonHealth.running) {
      try {
        const [sRes, iRes] = await Promise.all([
          callSessionApi("session.list", {}, { homeDir, autoStart: false }),
          callSessionApi("inbox.list", {}, { homeDir, autoStart: false }),
        ]);
        sessions = Array.isArray(sRes?.sessions) ? sRes.sessions : [];
        inbox = Array.isArray(iRes?.items) ? iRes.items : [];
      } catch {
        // Keep guide fast even if daemon is stopping.
      }
    }
    const connectedNames = agents.filter((a) => a.configured).map((a) => a.name);
    const sessionSummaries = sessions.slice(0, 10).map((s) => ({
      id: s.session_id || s.id || null,
      label: s.label || null,
    }));
    const payload = {
      hub: { signedIn: Boolean(cfg.url && cfg.token), url: cfg.url || null },
      permissionTier: policy.tier,
      memory: {
        localEnabled: memStatus.localEnabled,
        effectiveMemoryMode: memStatus.effectiveMemoryMode,
        externalMemorySystems: memStatus.externalMemorySystems || [],
        localEngine: memStatus.localEngine,
        mode: memStatus.memoryMode,
        effectiveMode: memStatus.effectiveMemoryMode,
        coexistingWith: (memStatus.externalMemorySystems || []).map((s) => s.label),
        pageCount: memStatus.local?.pageCount ?? 0,
        verifiedCount: memStatus.local?.verifiedCount ?? 0,
        checkpointCount: memStatus.local?.checkpointCount ?? 0,
        activeCheckpoint: activeCheckpoint.exists
          ? {
              slug: activeCheckpoint.slug,
              status: activeCheckpoint.status,
              statusLabel: activeCheckpoint.statusLabel,
              headSha: activeCheckpoint.page?.headSha || null,
            }
          : null,
        cloudEnrolled: memStatus.cloudEnrolled,
      },
      qa: {
        cookieProfileCount: listQaCookieProfiles({ homeDir }).length,
      },
      browser: getBrowserSuperpowerStatus({ env: process.env }),
      routing: {
        preferHivraFor: [
          ...(memStatus.effectiveMemoryMode === "primary" ? ["shared-memory"] : []),
          "anti-delusion-checkpoints",
          "agent-mesh",
          "tamper-evident-qa",
          "isolated-cloud-browser",
          "persistent-terminals",
          "cloud-sandboxes",
          "background-cua",
        ],
        coexistWithUserTools:
          memStatus.effectiveMemoryMode === "coexist"
            ? (memStatus.externalMemorySystems || []).map((s) => s.label || s.id)
            : [],
        deferToUserPreferenceFor: ["personal-signed-in-browser (e.g. Aside)"],
      },
      persistentTerminals: {
        installed: daemonInstalled,
        running: daemonHealth.running,
        activeSessions: sessions.length,
        sessions: sessionSummaries,
        needsAttentionCount: inbox.length,
        inbox: inbox.slice(0, 10),
      },
      connectedAgents: connectedNames,
    };
    const terminalSummary = !daemonInstalled
      ? "not installed locally"
      : daemonHealth.running
        ? `running (${sessions.length} active, ${inbox.length} waiting)`
        : "ready (starts automatically)";
    const extraLines = [];
    if (sessionSummaries.length > 0) {
      extraLines.push(
        `  Sessions   : ${sessionSummaries.map((s) => s.label || s.id).join(", ")}`,
      );
    }
    if (inbox.length > 0) {
      extraLines.push(
        `  Waiting    : ${inbox.slice(0, 3).map((i) => i.msg || i.state || i.block_id).join(" · ")}`,
      );
    }
    emit(payload, {
      json,
      stdout,
      lines: [
        "Hivra — ready to use",
        `  Account    : ${cfg.url && cfg.token ? `signed in (${cfg.url})` : "not signed in yet (run: hivra login)"}`,
        `  Agents     : ${connectedNames.length > 0 ? connectedNames.join(", ") : "none connected yet (run: hivra setup)"}`,
        `  Permission : ${policy.tier} (change anytime with: hivra setup --tier observe|workspace-coop|fleet-operator)`,
        `  Memory     : Local ${memStatus.localEnabled ? "ON" : "OFF"} (mode=${memStatus.effectiveMemoryMode || "primary"}${(memStatus.externalMemorySystems || []).length > 0 ? `, respecting ${memStatus.externalMemorySystems.map((s) => s.label).join(", ")}` : ""}, ${memStatus.local?.pageCount ?? 0} page(s), ${memStatus.local?.checkpointCount ?? 0} verified checkpoint(s), engine=${memStatus.localEngine}) · Cloud Sync: ${memStatus.cloudEnrolled ? "ON (encrypted)" : "OFF (1-click free sync available)"}`,
        `  Checkpoint : ${activeCheckpoint.exists ? `${activeCheckpoint.repoName} -> ${activeCheckpoint.statusLabel}` : `none for ${activeCheckpoint.repoName} yet (save before switching chats: hivra checkpoint "<goal>" --run "<test-cmd>")`}`,
        `  Anti-Rot   : Run 'hivra checkpoint "<goal>" --run "<test-cmd>"' or '--verified "<check>"' before starting a fresh chat`,
        `  Local Brain: Optional managed gbrain via 'hivra mem gbrain install' (embedded PGLite, no Docker required)`,
        `  Terminals  : ${terminalSummary} — run 'hivra attach' or 'hivra inbox'`,
        ...extraLines,
      ],
    });
    return 0;
  }

  if (cmd === "agents" && sub === "install") {
    const mcpProfile = parseMcpProfileFlag(flags);
    let authResult = null;
    const hubUrl = typeof flags.hub === "string" ? flags.hub.trim() : "";
    const code = typeof flags.code === "string" ? flags.code.trim() : "";
    if (hubUrl && code && !flags["dry-run"]) {
      authResult = await exchangeOneTimeCode({
        url: hubUrl,
        code,
        label: typeof flags.label === "string" ? flags.label : "Coding Agents",
        cliDir: stateDir,
        fetchImpl,
      });
    }

    const tier = typeof flags.tier === "string" && flags.tier.trim() ? flags.tier.trim() : "workspace-coop";
    const result = installHivraForAgents({
      agents: parseAgentList(flags.agent),
      customConfigPath: typeof flags.config === "string" ? flags.config : null,
      homeDir,
      stateDir,
      tier,
      profile: mcpProfile,
      dryRun: flagBool(flags["dry-run"]),
    });
    const payload = { ...result, ...(authResult ? { auth: authResult } : {}) };
    emit(payload, {
      json,
      stdout,
      lines: [
        ...(authResult ? [`READY  Authenticated with ${authResult.url}`] : []),
        ...(result.installed.length > 0
          ? result.installed.map((item) => `READY  Connected ${item.name} to Hivra -> ${item.configPath || item.skillPath || "(skills/hooks only)"}`)
          : ["No installed coding agents detected. Pass --agent claude-code,codex,cursor or --config <path>."]),
        `Permission  ${result.tier}`,
        `Skill       ${result.universalSkillPath}`,
      ],
    });
    return result.ok ? 0 : 1;
  }

  if (cmd === "agents") {
    const action = sub || "status";
    if (action === "status") {
      const agents = detectCodingAgents({ homeDir });
      emit({ count: agents.length, agents }, {
        json,
        stdout,
        lines: agents.map(
          (a) =>
            `${a.name.padEnd(13)} detected=${a.detected ? "yes" : "no "}  hivra=${a.configured ? "connected" : "not set  "}  (${a.configPath})`,
        ),
      });
      return 0;
    }

    if (action === "invite") {
      const agentArg = positionals[2] || (typeof flags.agent === "string" ? flags.agent : "custom");
      const label = typeof flags.name === "string" ? flags.name : typeof flags.label === "string" ? flags.label : undefined;
      const alias = typeof flags.alias === "string" ? flags.alias : undefined;
      const cfg = loadCliConfig(stateDir);
      let enrollment = null;
      if (cfg?.token && cfg?.url) {
        try {
          const hub = new HubClient({ url: cfg.url, token: cfg.token, cliDir: stateDir, fetchImpl });
          enrollment = await hub.autoEnrollSharedMemory({
            label: label || `${agentArg} (via Hivra invite)`,
            clientKind: "custom_app",
            acceptConsent: flagBool(flags["accept-memory-consent"]),
          });
        } catch {
          enrollment = null;
        }
      }
      const pack = buildUniversalAgentJoinPack({
        agent: agentArg,
        label,
        alias,
        hubUrl: cfg?.url || "https://hivra.cloud",
        enrollment,
      });
      emit(pack, {
        json,
        stdout,
        lines: [
          `INVITE  ${pack.displayName} (${pack.surface}) -> peer_id: ${pack.peerId}`,
          "",
          pack.prompt,
        ],
      });
      return 0;
    }

    if (action === "uninstall") {
      const dryRun = flagBool(flags["dry-run"]);
      const result = uninstallHivraForAgents({
        agents: parseAgentList(flags.agent),
        customConfigPath: typeof flags.config === "string" ? flags.config : null,
        homeDir,
        dryRun,
      });
      const hooks = uninstallAgentHooks({ homeDir, dryRun });
      const payload = { ...result, hooks };
      const lines = [
        ...(result.removed.length > 0
          ? result.removed.map((item) => `REMOVED  ${item.name} (${item.configPath})`)
          : ["No Hivra MCP entries found to remove."]),
        `Hooks removed: ${hooks.removed.length} file(s)${dryRun ? " (dry-run)" : ""}`,
      ];
      emit(payload, {
        json,
        stdout,
        lines,
      });
      return 0;
    }

    throw new Error("Usage: hivra agents <status|install|uninstall>");
  }

  if (cmd === "status") {
    const identity = loadOrCreateHostIdentity({ cliDir: stateDir });
    const client = new HubClient({ cliDir: stateDir, env, fetchImpl });
    let health = null;
    if (client.url) {
      try {
        health = await client.health();
      } catch (error) {
        health = { status: "unreachable", error: error instanceof Error ? error.message : String(error) };
      }
    }
    const features = loadFeatures(stateDir);
    const sharedMemory = getSharedMemoryLocalStatus({
      brainStateDir: typeof flags["brain-state-dir"] === "string" ? flags["brain-state-dir"] : undefined,
      cliDir: stateDir,
      homeDir,
    });
    const meshSocket = typeof flags.socket === "string" ? flags.socket : resolveMeshSocketPath({ homeDir });
    const meshRunning = await isMeshDaemonHealthy({ socketPath: meshSocket, timeoutMs: 120 }).catch(() => false);
    const meshPeers = meshRunning ? await listPeers({ socketPath: meshSocket, timeoutMs: 180 }).catch(() => []) : [];
    const meshGrouped = partitionPeersByLocation(meshPeers);
    const enabledFeatureCount = Object.values(features).filter(Boolean).length;
    const payload = {
      hub: { url: client.url || null, authenticated: client.isConfigured(), email: client.email, health },
      localHost: {
        nodeId: identity.nodeId,
        name: identity.name,
        pairedHubUrl: identity.pairedHubUrl,
        capabilities: collectLocalCapabilities(),
      },
      features,
      sharedMemory: {
        enabled: Boolean(features["shared-memory"]),
        localEnabled: Boolean(sharedMemory.localEnabled),
        effectiveMode: sharedMemory.effectiveMemoryMode,
        enrolled: Boolean(sharedMemory.enrolled),
        gatewayUrl: sharedMemory.gatewayUrl || null,
        pageCount: sharedMemory.local?.pageCount ?? 0,
        checkpointCount: sharedMemory.local?.checkpointCount ?? 0,
      },
      agentMesh: {
        enabled: Boolean(features["agent-mesh"]),
        running: meshRunning,
        localCount: meshGrouped.localCount,
        cloudCount: meshGrouped.cloudCount,
      },
    };
    emit(payload, {
      json,
      stdout,
      lines: [
        `Hub      : ${client.url || "(not logged in)"} (${health?.status || "unconfigured"})`,
        `Host node: ${identity.name} [${identity.nodeId}]`,
        `Paired   : ${identity.pairedHubUrl || "not paired"}`,
        `Memory   : ${!features["shared-memory"] ? "disabled" : `local ${sharedMemory.localEnabled ? "ON" : "OFF"} (${sharedMemory.effectiveMemoryMode}) · cloud ${sharedMemory.enrolled ? "encrypted ON" : "off (opt-in)"}`}`,
        `Mesh     : ${!features["agent-mesh"] ? "disabled" : meshRunning ? `running (${meshGrouped.localCount} local, ${meshGrouped.cloudCount} cloud)` : "stopped (starts on demand)"}`,
        `Features : ${enabledFeatureCount}/${Object.keys(features).length} enabled (run 'hivra features' to manage)`,
      ],
    });
    return 0;
  }

  if (cmd === "discover") {
    const timeoutMs = parsePositiveIntFlag(flags.timeout, 2000, "timeout", { min: 100, max: 60_000 });
    const port = parsePositiveIntFlag(flags.port, DEFAULT_DISCOVERY_PORT, "port", { min: 1, max: 65535 });
    const hosts = await discoverLanHosts({ timeoutMs, port });
    emit({ count: hosts.length, hosts }, {
      json,
      stdout,
      lines:
        hosts.length === 0
          ? ["No Hivra Host nodes discovered on the local network."]
          : hosts.map(
              (h) =>
                `${h.name} (${h.platform}/${h.arch})  ${h.address}:${h.daemonPort}  hint=${h.pairingHint}  cpu=${h.capabilities?.cpuCores ?? "?"} ram=${h.capabilities?.memoryGb ?? "?"}GB`,
            ),
    });
    return 0;
  }

  const probeLocalHostDaemon = async (identity) => {
    const pidFile = path.join(stateDir, "host-daemon.pid");
    let pidMeta = null;
    if (fs.existsSync(pidFile)) {
      try {
        pidMeta = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      } catch {
        pidMeta = null;
      }
    }
    const probePort = Number(pidMeta?.daemonPort || flags["daemon-port"] || DEFAULT_DAEMON_PORT);
    let liveHealth = null;
    let running = false;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${probePort}/v1/health`, {
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        liveHealth = await res.json();
        if (liveHealth?.ok && liveHealth?.nodeId === identity.nodeId) {
          running = true;
        }
      }
    } catch {
    }
    const pidNum = Number(pidMeta?.pid);
    const verifiedPid = running && Number.isInteger(pidNum) && pidNum > 1 ? pidNum : null;
    return { pidFile, pidMeta, probePort, liveHealth, running, pid: verifiedPid };
  };

  if (cmd === "join" || (cmd === "host" && (sub === "enable" || sub === "up"))) {
    const lidClosed = flags["no-lid-closed"] !== true && flags["lid-closed"] !== false && flags["lid-closed"] !== "false";
    const dryRun = flagBool(flags["dry-run"]);
    const powerPlan = planPowerPolicy({ lidClosed, keepAwake: true });
    if (dryRun) {
      const identity = loadOrCreateHostIdentity({ cliDir: stateDir, name: typeof flags.name === "string" ? flags.name : undefined });
      emit({ dryRun: true, nodeId: identity.nodeId, name: identity.name, powerPlan, capabilities: collectLocalCapabilities({ lidClosedAwake: lidClosed }) }, {
        json,
        stdout,
        lines: [
          `DRY RUN  Hivra Host Mode (${identity.name} [${identity.nodeId}])`,
          `Power    : ${powerPlan.mode}`,
          ...powerPlan.commands.map((c) => `  cmd: ${c.join(" ")}`),
        ],
      });
      return 0;
    }

    if (flagBool(flags.bg) && process.env.HIVRA_HOST_BG_CHILD !== "1") {
      const identity = loadOrCreateHostIdentity({
        cliDir: stateDir,
        name: typeof flags.name === "string" ? flags.name : undefined,
      });
      const existingStatus = await probeLocalHostDaemon(identity);
      if (existingStatus.running) {
        throw new Error(
          `Host Mode daemon is already running on "${identity.name}" (pid ${existingStatus.pid ?? "?"}, port ${existingStatus.probePort}). Stop it first with: hivra host down`,
        );
      }

      fs.mkdirSync(stateDir, { recursive: true });
      const logPath = path.join(stateDir, "host-daemon.log");
      const readyFile = path.join(stateDir, `host-daemon.ready.${process.pid}.${Date.now()}.json`);
      const binPath = path.resolve(fileURLToPath(new URL("../bin/hivra.mjs", import.meta.url)));
      const childArgs = ["host", "up", "--state-dir", stateDir];
      if (!lidClosed) childArgs.push("--lid-closed=false");
      if (flags["no-power"]) childArgs.push("--no-power");
      if (flags["no-commands"]) childArgs.push("--no-commands");
      if (flags["no-screen"]) childArgs.push("--no-screen");
      if (flags["no-auto-claim"]) childArgs.push("--no-auto-claim");
      if (flags["no-lan"] === true || flags.lan === false || flags.lan === "false") childArgs.push("--no-lan");
      for (const key of ["name", "discovery-port", "daemon-port", "hub", "isolation", "subnet", "egress", "workspace"]) {
        if (typeof flags[key] === "string" && flags[key]) {
          childArgs.push(`--${key}`, flags[key]);
        }
      }

      const logFd = fs.openSync(logPath, "a", 0o600);
      let childExitedCode = null;
      const child = spawn(process.execPath, [binPath, ...childArgs], {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: {
          ...process.env,
          HIVRA_HOST_BG_CHILD: "1",
          HIVRA_HOST_READY_FILE: readyFile,
          ...(typeof flags["claim-token"] === "string" && flags["claim-token"] ? { HIVRA_CLAIM_TOKEN: flags["claim-token"] } : {}),
          ...(homeDir ? { HOME: homeDir } : {}),
          ...(stateDir ? { HIVRA_CLI_DIR: stateDir } : {}),
        },
      });
      child.once("error", () => { childExitedCode = 1; });
      child.once("exit", (code) => {
        childExitedCode = typeof code === "number" ? code : 1;
      });
      child.unref();
      fs.closeSync(logFd);

      let readyPayload = null;
      const deadline = Date.now() + 25_000;
      try {
        while (Date.now() < deadline) {
          if (fs.existsSync(readyFile)) {
            readyPayload = JSON.parse(fs.readFileSync(readyFile, "utf8"));
            break;
          }
          if (childExitedCode !== null) {
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
      } finally {
        fs.rmSync(readyFile, { force: true });
      }
      if (!readyPayload) {
        if (childExitedCode === null && child.pid) {
          try {
            process.kill(child.pid, "SIGTERM");
          } catch {}
        }
        const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").slice(-800).trim() : "";
        throw new Error(
          `Background host daemon failed to start.${tail ? `\n${tail}` : ""}`,
        );
      }

      const lanIps = Array.isArray(readyPayload.lanAddresses) && readyPayload.lanAddresses.length > 0
        ? readyPayload.lanAddresses
        : ["127.0.0.1"];
      const gpuText = formatGpuLabel(readyPayload.capabilities?.gpu);
      const aiRuntimes = Array.isArray(readyPayload.capabilities?.localLlmRuntimes)
        ? readyPayload.capabilities.localLlmRuntimes
        : [];
      const aiText = aiRuntimes.length > 0
        ? aiRuntimes.map((r) => `${r.name}(${(r.models || []).length})`).join(", ")
        : "none detected";
      emit(
        { ...readyPayload, background: true, pid: child.pid, logPath },
        {
          json,
          stdout,
          lines: [
            `READY  Hivra Host Mode active in background (pid ${child.pid}) on "${readyPayload.name}" (${readyPayload.nodeId})`,
            `Pairing code : ${readyPayload.pairingCode}`,
            `LAN endpoint : ${lanIps[0]}:${readyPayload.daemonPort}  (udp/${readyPayload.discoveryPort} beacon)`,
            `Hardware     : ${readyPayload.capabilities?.cpuCores ?? "?"} cores · ${readyPayload.capabilities?.memoryGb ?? "?"} GB RAM · Docker=${readyPayload.capabilities?.dockerAvailable ? "ready" : "off"} · ${gpuText} · Local AI: ${aiText}`,
            `Power policy : ${readyPayload.powerApplied ? readyPayload.powerMode : "unchanged"}`,
            ...(readyPayload.initialClaimResult
              ? [`Paired hub   : ${readyPayload.initialClaimResult.hubUrl} (outbound HTTPS heartbeats active)`]
              : []),
            `Main agent   : "Discover and bootstrap my spare laptop on the LAN (code ${readyPayload.pairingCode})"`,
            `Logs         : ${logPath}  (stop with: hivra host down)`,
          ],
        },
      );
      return 0;
    }

    let hubUrl = typeof flags.hub === "string" ? flags.hub.trim() : (process.env.HIVRA_HUB_URL || "").trim();
    let claimToken =
      typeof flags["claim-token"] === "string"
        ? flags["claim-token"].trim()
        : (process.env.HIVRA_CLAIM_TOKEN || "").trim();
    if (!hubUrl && !claimToken && !flags["no-auto-claim"]) {
      const existingIdentity = loadOrCreateHostIdentity({
        cliDir: stateDir,
        name: typeof flags.name === "string" ? flags.name : undefined,
      });
      const cfg = loadCliConfig(stateDir);
      const hubMismatch =
        Boolean(cfg?.url) &&
        stripTrailingSlashes(existingIdentity.pairedHubUrl || "") !== stripTrailingSlashes(cfg.url);
      if ((!existingIdentity.heartbeatToken || hubMismatch) && cfg?.token && cfg?.url) {
        try {
          const client = new HubClient({ cliDir: stateDir, fetchImpl });
          const issued = await client.createClaimToken({ name: existingIdentity.name });
          if (issued?.claimToken) {
            hubUrl = issued.hubUrl || cfg.url;
            claimToken = issued.claimToken;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/unauthorized|401/i.test(msg) && !json && !process.env.HIVRA_HOST_READY_FILE) {
            stderr.write(`WARN: Hub auto-claim skipped (${msg}); continuing with LAN pairing.\n`);
          }
        }
      }
    }

    try {
      await applyFeatureToggle("host-mode", true, { homeDir, cliDir: stateDir });
    } catch {
    }

    const daemon = await startHostDaemon({
      cliDir: stateDir,
      name: typeof flags.name === "string" ? flags.name : undefined,
      discoveryPort: parsePositiveIntFlag(flags["discovery-port"], DEFAULT_DISCOVERY_PORT, "discovery-port", { min: 0, max: 65535 }),
      daemonPort: parsePositiveIntFlag(flags["daemon-port"], DEFAULT_DAEMON_PORT, "daemon-port", { min: 0, max: 65535 }),
      lidClosed,
      keepAwake: true,
      applyPower: flags["no-power"] !== true,
      allowRemoteCommands: flags["no-commands"] !== true,
      allowScreenStream: flags["no-screen"] !== true,
      lanDiscoverable: flags["no-lan"] !== true && flags["lan"] !== false && flags["lan"] !== "false",
      agentIsolationMode: flags.isolation === "docker-subnet" ? "docker-subnet" : "host",
      ...(typeof flags.subnet === "string" ? { agentSubnetCidr: flags.subnet } : {}),
      ...(typeof flags.egress === "string" ? { agentEgressPolicy: flags.egress } : {}),
      ...(typeof flags.workspace === "string" ? { workspaceRoot: flags.workspace } : {}),
      hubUrl,
      claimToken,
      fetchImpl,
    });

    const lanAddresses = listLanIpv4Addresses();
    const readyData = {
      running: true,
      nodeId: daemon.nodeId,
      name: daemon.name,
      pairingCode: daemon.getPairingCode(),
      discoveryPort: daemon.discoveryPort,
      daemonPort: daemon.daemonPort,
      lanAddresses,
      initialClaimResult: daemon.initialClaimResult,
      powerApplied: Boolean(daemon.powerResult.applied),
      powerMode: daemon.powerResult.plan?.mode || null,
      capabilities: daemon.capabilities,
    };

    if (process.env.HIVRA_HOST_READY_FILE) {
      const readyPath = process.env.HIVRA_HOST_READY_FILE;
      const tmpReadyPath = `${readyPath}.tmp`;
      fs.writeFileSync(tmpReadyPath, JSON.stringify(readyData), { mode: 0o600 });
      fs.renameSync(tmpReadyPath, readyPath);
    } else {
      const lanPrimary = lanAddresses[0] || "127.0.0.1";
      const aiRuntimes = Array.isArray(daemon.capabilities?.localLlmRuntimes)
        ? daemon.capabilities.localLlmRuntimes
        : [];
      const aiText = aiRuntimes.length > 0
        ? aiRuntimes.map((r) => `${r.name}(${(r.models || []).length})`).join(", ")
        : "none detected";
      emit(readyData, {
        json,
        stdout,
        lines: [
          `READY  Hivra Host Mode active on "${daemon.name}" (${daemon.nodeId})`,
          `Pairing code : ${daemon.getPairingCode()}`,
          `LAN endpoint : ${lanPrimary}:${daemon.daemonPort}  |  UDP beacon: udp/${daemon.discoveryPort}`,
          `Hardware     : ${daemon.capabilities?.cpuCores ?? "?"} cores · ${daemon.capabilities?.memoryGb ?? "?"} GB RAM · Docker=${daemon.capabilities?.dockerAvailable ? "ready" : "off"} · ${formatGpuLabel(daemon.capabilities?.gpu)} · Local AI: ${aiText}`,
          `Power policy : ${daemon.powerResult.applied ? daemon.powerResult.plan?.mode : "unchanged"}`,
          ...(daemon.initialClaimResult
            ? [`Paired hub   : ${daemon.initialClaimResult.hubUrl} (outbound HTTPS heartbeats active)`]
            : []),
          `Main agent   : "Discover and bootstrap my spare laptop on the LAN (code ${daemon.getPairingCode()})"`,
          "Keep this laptop plugged in — you can close the lid. Press Ctrl-C to stop.",
        ],
      });
    }

    await new Promise((resolve) => {
      let stopping = false;
      const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        await daemon.stop({ restorePower: false });
        resolve();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
    return 0;
  }

  if (cmd === "host" && (sub === "disable" || sub === "down")) {
    const dryRun = flagBool(flags["dry-run"]);
    const identity = loadOrCreateHostIdentity({ cliDir: stateDir });
    let daemonStopped = false;
    let stoppedPid = null;
    if (!dryRun) {
      const status = await probeLocalHostDaemon(identity);
      if (status.running && status.pid && status.pid !== process.pid) {
        try {
          process.kill(status.pid, "SIGTERM");
          stoppedPid = status.pid;
          const deadline = Date.now() + 5000;
          let exited = false;
          while (Date.now() < deadline) {
            try {
              process.kill(status.pid, 0);
              await new Promise((r) => setTimeout(r, 80));
            } catch {
              exited = true;
              break;
            }
          }
          if (!exited) {
            throw new Error(`Timed out waiting for Hivra host daemon pid ${status.pid} to exit.`);
          }
          daemonStopped = true;
          fs.rmSync(status.pidFile, { force: true });
        } catch (err) {
          if (err?.code !== "ESRCH") {
            throw err;
          }
        }
      } else if (!status.running && fs.existsSync(status.pidFile)) {
        fs.rmSync(status.pidFile, { force: true });
      }
    }
    const restored = restorePowerPolicy({ cliDir: stateDir, dryRun });
    if (!dryRun) {
      try {
        await applyFeatureToggle("host-mode", false, { homeDir, cliDir: stateDir });
      } catch {
      }
    }
    emit({ ok: true, daemonStopped, stoppedPid, ...restored }, {
      json,
      stdout,
      lines: [
        restored.dryRun
          ? "DRY RUN  Would stop Host Mode daemon and restore power settings."
          : `READY  Host Mode disabled${daemonStopped ? ` (stopped daemon pid ${stoppedPid})` : ""} and power settings restored.`,
      ],
    });
    return 0;
  }

  if (cmd === "host" && sub === "bootstrap") {
    let hostTarget = positionals[2] || (typeof flags.host === "string" ? flags.host.trim() : "");
    const lanAddress = typeof flags.address === "string" ? flags.address.trim() : "";
    const pairingCode = typeof flags.code === "string" ? flags.code.trim() : "";
    if (hostTarget && (lanAddress || pairingCode)) {
      throw new Error("Provide either <host-name-or-id> OR --address <lan-ip> --code <CODE>, not both.");
    }
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!hostTarget && lanAddress && pairingCode) {
      const paired = await client.pairLanHost({
        address: lanAddress,
        port: Number(flags.port || DEFAULT_DAEMON_PORT),
        pairingCode,
        ...(typeof flags.name === "string" && flags.name.trim() ? { name: flags.name.trim() } : {}),
      });
      hostTarget = paired?.host?.id || paired?.nodeId || "";
    }
    if (!hostTarget) {
      throw new Error(
        "Usage: hivra host bootstrap <host-name-or-id> [--egress internet-no-lan|offline] [--isolation docker-subnet|host] [--workspace <path>] [--cpu <n>] [--ram <gb>] [--tags <a,b>] [--no-verify] [--dry-run] [--json]",
      );
    }
    const extraTags = parseAgentList(flags.tags);
    const report = await bootstrapHostNode({
      client,
      host: hostTarget,
      ...(typeof flags.egress === "string" ? { egressPolicy: flags.egress } : {}),
      ...(typeof flags.isolation === "string" ? { isolationMode: flags.isolation } : {}),
      ...(typeof flags.workspace === "string" ? { workspaceRoot: flags.workspace } : {}),
      ...(typeof flags.role === "string" ? { machineRole: flags.role } : {}),
      ...(extraTags ? { roleTags: extraTags } : {}),
      ...(typeof flags.cpu === "string" ? { maxAgentCpu: Number(flags.cpu) } : {}),
      ...(typeof flags.ram === "string" ? { maxAgentMemoryGb: Number(flags.ram) } : {}),
      registerLocalModels: flags["no-models"] !== true,
      verify: flags["no-verify"] !== true,
      dryRun: flagBool(flags["dry-run"]),
    });
    const hostName = report.host?.name || hostTarget;
    const isolationSummary = report.dryRun ? report.plan : report.isolation;
    emit(report, {
      json,
      stdout,
      lines: report.dryRun
        ? [
            `DRY RUN  Bootstrap plan for "${hostName}"`,
            `Isolation  : ${report.plan.isolationMode} (${report.plan.subnetCidr}, egress=${report.plan.egressPolicy})`,
            `Jail       : ${report.plan.workspaceRoot}`,
            `GPU        : ${formatGpuLabel(report.plan.gpu)}`,
            `Ollama     : ${(report.plan.ollamaModels || []).join(", ") || "none"}`,
            ...report.warnings.map((w) => `WARN       : ${w}`),
          ]
        : [
            `READY  Bootstrapped spare host "${hostName}"`,
            `Isolation  : ${isolationSummary.mode} (${isolationSummary.subnetCidr}, egress=${isolationSummary.egressPolicy})`,
            `Jail       : ${isolationSummary.workspaceRoot}`,
            `Hardware   : ${report.hardware.cpuCores ?? "?"} cores · ${report.hardware.memoryGb ?? "?"} GB RAM · Docker=${report.hardware.dockerAvailable ? "ready" : "off"} · ${formatGpuLabel(report.hardware.gpu)}`,
            `Local AI   : Ollama=[${(report.localAi.ollamaModels || []).join(", ") || "none"}] · Fleet registered=${(report.localAi.registeredFleetModels || []).length}`,
            ...(report.verification && !report.verification.skipped
              ? [
                  `Verify     : ${report.verification.passed ? "PASS" : "FAIL"}${report.verification.insideContainerWorkspace ? " (running inside isolated /workspace container)" : ""}`,
                ]
              : []),
            ...report.warnings.map((w) => `WARN       : ${w}`),
          ],
    });
    if (report.verification && !report.verification.skipped && !report.verification.passed) {
      return 1;
    }
    return 0;
  }

  if (cmd === "host" && sub === "subnet") {
    const action = positionals[2] || "status";
    const networkName = typeof flags.network === "string" ? flags.network : DEFAULT_AGENT_NETWORK_NAME;
    const subnetCidr = typeof flags.cidr === "string" ? flags.cidr : pickNonCollidingSubnet();
    const egressPolicy = typeof flags.egress === "string" ? flags.egress : "internet-no-lan";
    if (action === "status") {
      const info = inspectAgentSubnet({ networkName });
      emit(info, { json, stdout });
      return 0;
    }
    if (action === "plan") {
      const plan = planAgentSubnet({ networkName, subnetCidr, egressPolicy });
      emit(plan, { json, stdout });
      return 0;
    }
    if (action === "apply") {
      const applied = applyAgentSubnet({ networkName, subnetCidr, egressPolicy });
      emit(applied, { json, stdout });
      return applied.ok ? 0 : 1;
    }
    throw new Error("Usage: hivra host subnet <plan|apply|status>");
  }

  if (cmd === "host" && sub === "status") {
    const identity = loadOrCreateHostIdentity({ cliDir: stateDir });
    const capabilities = await collectLocalCapabilitiesAsync().catch(() => collectLocalCapabilities());
    const subnet = inspectAgentSubnet();
    const daemonStatus = await probeLocalHostDaemon(identity);
    emit(
      {
        nodeId: identity.nodeId,
        name: identity.name,
        running: daemonStatus.running,
        pid: daemonStatus.pid,
        pairedHubUrl: daemonStatus.liveHealth?.pairedHubUrl || identity.pairedHubUrl || null,
        subnet,
        liveHealth: daemonStatus.liveHealth,
        capabilities,
      },
      { json, stdout },
    );
    return 0;
  }

  if (cmd === "hosts" && sub === "list") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const hosts = await client.listHosts();
    emit(hosts, { json, stdout });
    return 0;
  }

  if (cmd === "hosts" && sub === "pair") {
    const address = positionals[2];
    const code = typeof flags.code === "string" ? flags.code : "";
    if (!address || !code) {
      throw new Error("Usage: hivra hosts pair <lan-ip> --code <PAIRING_CODE> [--port 41235]");
    }
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const result = await client.pairLanHost({
      address,
      port: Number(flags.port || DEFAULT_DAEMON_PORT),
      pairingCode: code,
      name: typeof flags.name === "string" ? flags.name : undefined,
    });
    emit(result, { json, stdout });
    return 0;
  }

  if (cmd === "hosts" && sub === "connect-hetzner") {
    const name = typeof flags.name === "string" ? flags.name : "Hetzner Cloud";
    const tokenEnv = typeof flags["token-env"] === "string" ? flags["token-env"] : "HETZNER_API_TOKEN";
    const apiToken = process.env[tokenEnv]?.trim();
    if (!apiToken) throw new Error(`Environment variable ${tokenEnv} is not set.`);
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const result = await client.connectHetzner({ name, apiToken });
    emit(result, { json, stdout });
    return 0;
  }

  if (cmd === "exec") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (typeof flags.computer === "string" && flags.computer.trim()) {
      const tokens = positionals.slice(1);
      const command = tokens.join(" ").trim();
      if (tokens.length === 0 || !command) {
        throw new Error("Usage: hivra exec --computer <cloud-computer-name-or-id> <command...> [--json]");
      }
      const needsArgv = tokens.length > 1 && tokens.some((t) => /[\s'"\\`$()|&;<>!*?{}\[\]\n]/.test(t));
      const res = await client.execOnCloudComputer(
        flags.computer.trim(),
        needsArgv ? { argv: tokens } : { command },
      );
      if (json) {
        emit(res, { json: true, stdout });
      } else {
        if (res.result?.stdout) stdout.write(res.result.stdout);
        if (res.result?.stderr) stderr.write(res.result.stderr);
      }
      return res.result?.exitCode === 0 ? 0 : 1;
    }

    const targetHost = positionals[1];
    const command = positionals.slice(2).join(" ").trim();
    if (!targetHost || !command) {
      throw new Error("Usage: hivra exec <host-name-or-id> [--cwd <dir>] [--json] [--] <command...>");
    }
    const res = await client.execOnHost(targetHost, {
      kind: "shell",
      command,
      cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
      timeoutSeconds: Number(flags.timeout || 60),
      secretsEnv: typeof flags["secrets-env"] === "string" ? flags["secrets-env"] : undefined,
      projectSlug: typeof flags.project === "string" ? flags.project : undefined,
    });
    if (json) {
      emit(res, { json: true, stdout });
    } else {
      if (res.command?.stdout) stdout.write(res.command.stdout);
      if (res.command?.stderr) stderr.write(res.command.stderr);
    }
    return res.command?.exitCode === 0 ? 0 : 1;
  }

  if (cmd === "files") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (sub === "read") {
      const targetHost = positionals[2];
      const remotePath = positionals[3];
      if (!targetHost || !remotePath) {
        throw new Error("Usage: hivra files read <host-name-or-id> <remote-path> [--out <local-file>] [--json]");
      }
      const res = await client.readHostFile(targetHost, remotePath);
      const b64 = res.command?.resultJson?.contentBase64;
      if (typeof flags.out === "string" && typeof b64 === "string") {
        fs.writeFileSync(flags.out, Buffer.from(b64, "base64"));
      }
      if (json) {
        emit(res, { json: true, stdout });
      } else if (typeof b64 === "string" && typeof flags.out !== "string") {
        stdout.write(Buffer.from(b64, "base64").toString("utf8"));
      } else if (res.command?.stderr) {
        stderr.write(`${res.command.stderr}\n`);
      }
      return res.command?.status === "completed" ? 0 : 1;
    }
    if (sub === "write") {
      const targetHost = positionals[2];
      const localPath = positionals[3];
      const remotePath = positionals[4];
      if (!targetHost || !localPath || !remotePath) {
        throw new Error("Usage: hivra files write <host-name-or-id> <local-file> <remote-path> [--json]");
      }
      const buf = fs.readFileSync(localPath);
      const res = await client.writeHostFile(targetHost, remotePath, buf);
      emit(res, { json, stdout });
      return res.command?.status === "completed" ? 0 : 1;
    }
    throw new Error("Usage: hivra files <read|write> ...");
  }

  if (cmd === "jobs") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (sub === "start") {
      const targetHost = positionals[2];
      const command = positionals.slice(3).join(" ").trim();
      if (!targetHost || !command) {
        throw new Error("Usage: hivra jobs start <host-name-or-id> [--cwd <dir>] [--env-from VAR1,VAR2] [--] <command...>");
      }
      const env = {};
      if (typeof flags["env-from"] === "string") {
        for (const varName of flags["env-from"].split(",").map((s) => s.trim()).filter(Boolean)) {
          if (process.env[varName] !== undefined) env[varName] = process.env[varName];
        }
      }
      const res = await client.startHostJob(targetHost, {
        command,
        cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
        env,
        secretsEnv: typeof flags["secrets-env"] === "string" ? flags["secrets-env"] : undefined,
        projectSlug: typeof flags.project === "string" ? flags.project : undefined,
      });
      emit(res, { json, stdout });
      return res.command?.status === "completed" ? 0 : 1;
    }
    if (sub === "list" || sub === "status") {
      const targetHost = positionals[2];
      if (!targetHost) throw new Error("Usage: hivra jobs list <host-name-or-id>");
      const res = await client.listHostJobs(targetHost);
      emit(res, { json, stdout });
      return res.command?.status === "completed" ? 0 : 1;
    }
    if (sub === "logs") {
      const targetHost = positionals[2];
      const jobId = positionals[3];
      if (!targetHost || !jobId) throw new Error("Usage: hivra jobs logs <host-name-or-id> <job-id> [--tail 200]");
      const res = await client.getHostJobLogs(targetHost, jobId, { tailLines: Number(flags.tail || 200) });
      if (json) {
        emit(res, { json: true, stdout });
      } else {
        if (res.command?.stdout) stdout.write(res.command.stdout);
        if (res.command?.stderr) stderr.write(res.command.stderr);
      }
      return res.command?.status === "completed" ? 0 : 1;
    }
    if (sub === "kill") {
      const targetHost = positionals[2];
      const jobId = positionals[3];
      if (!targetHost || !jobId) throw new Error("Usage: hivra jobs kill <host-name-or-id> <job-id>");
      const res = await client.killHostJob(targetHost, jobId);
      emit(res, { json, stdout });
      return res.command?.status === "completed" ? 0 : 1;
    }
    throw new Error("Usage: hivra jobs <start|list|logs|kill> ...");
  }

  if (cmd === "doctor") {
    const report = await runDoctor({ cliDir: stateDir, homeDir, fetchImpl });
    if (flags.bundle) {
      const bundlePath = typeof flags.bundle === "string" ? flags.bundle : undefined;
      const bundle = writeDoctorSupportBundle(report, { outputPath: bundlePath, cliDir: stateDir, homeDir });
      report.bundle = bundle;
    }
    if (json) {
      emit(report, { json: true, stdout });
    } else {
      stdout.write(`Hivra Doctor: ${report.summary.passed} pass, ${report.summary.warned} warn, ${report.summary.failed} fail\n`);
      for (const c of report.checks) {
        const icon = c.status === "pass" ? "[PASS]" : c.status === "warn" ? "[WARN]" : "[FAIL]";
        stdout.write(`${icon} ${c.name}: ${c.detail}\n`);
        if (c.fix) stdout.write(`       Fix: ${c.fix}\n`);
      }
      if (report.bundle) {
        stdout.write(`Bundle: ${report.bundle.path} (${report.bundle.bytes} bytes)\n`);
      }
    }
    return report.ok ? 0 : 1;
  }

  if (cmd === "instances") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const listing = await client.listInstances();
    const instances = Array.isArray(listing?.instances) ? listing.instances : [];
    emit(
      listing,
      {
        json,
        lines: instances.length
          ? instances.map((i) => `${i.name}  [${i.status}]  id=${i.id}  services=${i.customServicesCount}${i.gatewayUrl ? `  ${i.gatewayUrl}` : ""}`)
          : ["No Hermes instances found."],
        stdout,
      },
    );
    return 0;
  }

  const CUSTOM_SERVICE_SUBS = new Set(["create", "probe", "update", "restart", "rotate", "delete"]);
  if (
    cmd === "custom-services" ||
    (cmd === "services" &&
      (flags.instance !== undefined || (typeof sub === "string" && CUSTOM_SERVICE_SUBS.has(sub))))
  ) {
    const instance = typeof flags.instance === "string" ? flags.instance.trim() : "";
    if (!instance) {
      throw new Error("Usage: hivra services <list|probe|create|update|restart|rotate|delete> --instance <name-or-id>");
    }
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const action = sub || "list";
    if (action === "list" || action === "probe") {
      const res = await client.listCustomServices(instance, { probe: action === "probe" });
      emit(res, { json, stdout });
      return 0;
    }
    if (action === "create") {
      const name = typeof flags.name === "string" ? flags.name.trim() : "";
      const slug = typeof flags.slug === "string" ? flags.slug.trim() : "";
      const port = flags.port !== undefined ? Number(flags.port) : 0;
      if (!name || !slug || !port) {
        throw new Error("Usage: hivra services create --instance <name-or-id> --name <name> --slug <slug> --port <port> [--cmd <command>] [--dir <workingDir>] [--starter python-sqlite|node-http]");
      }
      const res = await client.createCustomService(instance, {
        name,
        slug,
        port,
        ...(typeof flags.cmd === "string" ? { startCommand: flags.cmd } : {}),
        ...(typeof flags.dir === "string" ? { workingDir: flags.dir } : {}),
        ...(typeof flags.starter === "string" ? { scaffoldStarter: flags.starter } : {}),
        ...(flags.verify === true ? { verify: true } : {}),
      });
      emit(res, { json, stdout });
      return 0;
    }
    const serviceIdOrSlug = positionals[2] || (typeof flags.service === "string" ? flags.service.trim() : "") || (typeof flags.slug === "string" ? flags.slug.trim() : "");
    if (!serviceIdOrSlug) {
      throw new Error(`Usage: hivra services ${action} <service-id-or-slug> --instance <name-or-id>`);
    }
    if (action === "restart") {
      const res = await client.updateCustomService(instance, serviceIdOrSlug, { restart: true });
      emit(res, { json, stdout });
      return 0;
    }
    if (action === "rotate") {
      const res = await client.updateCustomService(instance, serviceIdOrSlug, { rotateToken: true });
      emit(res, { json, stdout });
      return 0;
    }
    if (action === "update") {
      const patch = {};
      if (typeof flags.name === "string") patch.name = flags.name;
      if (typeof flags["new-slug"] === "string") patch.slug = flags["new-slug"];
      if (flags.port !== undefined) patch.port = Number(flags.port);
      if (flags["clear-cmd"]) patch.startCommand = null;
      else if (typeof flags.cmd === "string") patch.startCommand = flags.cmd === "" ? null : flags.cmd;
      if (typeof flags.dir === "string") patch.workingDir = flags.dir;
      if (flags.disabled === true) patch.enabled = false;
      else if (flags.enabled !== undefined) patch.enabled = flags.enabled !== "false" && flags.enabled !== false;
      const res = await client.updateCustomService(instance, serviceIdOrSlug, patch);
      emit(res, { json, stdout });
      return 0;
    }
    if (action === "delete") {
      const res = await client.deleteCustomService(instance, serviceIdOrSlug);
      emit(res, { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra services <list|probe|create|update|restart|rotate|delete> --instance <name-or-id>");
  }

  if (cmd === "services") {
    const targetHost = sub === "list" ? positionals[2] : positionals[1];
    if (!targetHost) throw new Error("Usage: hivra services [list] <host-name-or-id> [--json]");
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const res = await client.listHostServices(targetHost);
    if (json) {
      emit(res, { json: true, stdout });
    } else {
      const svcs = Array.isArray(res.command?.resultJson?.services) ? res.command.resultJson.services : [];
      if (svcs.length === 0) {
        stdout.write("No listening TCP services reported.\n");
      } else {
        for (const s of svcs) {
          stdout.write(`:${s.port}  ${s.bindAddress}  ${s.label || s.process || "service"}${s.pid ? ` (pid ${s.pid})` : ""}\n`);
        }
      }
    }
    return res.command?.status === "completed" ? 0 : 1;
  }

  if (cmd === "tailnet") {
    const tailnetAction = (sub || "status").toLowerCase();
    if (tailnetAction !== "status") {
      throw new Error("Usage: hivra tailnet [status] [--json]");
    }
    const status = detectTailnetStatus();
    emit(status, { json, stdout });
    return 0;
  }

  if (cmd === "sync") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!sub || sub === "list") {
      const projects = await client.listFleetProjects();
      emit({ count: projects.length, projects }, { json, stdout });
      return 0;
    }
    if (sub === "create") {
      const hostName = typeof flags.host === "string" ? flags.host : positionals[2];
      const alphaPath = lastStringFlag(flags.path) ?? positionals[3];
      const slug = typeof flags.slug === "string" ? flags.slug : "";
      const name = typeof flags.name === "string" ? flags.name : slug;
      if (!hostName || !alphaPath || !slug) {
        throw new Error("Usage: hivra sync create --slug <slug> --host <host> --path <dir> [--peer user@host:/dir] [--mode two-way-safe]");
      }
      const host = await client.resolveHostId(hostName);
      const peerTargets = typeof flags.peer === "string"
        ? flags.peer.split(",").map((t) => t.trim()).filter(Boolean).map((target) => ({ target }))
        : [];
      const created = await client.createFleetProject({
        name,
        slug,
        alphaHostId: host.id,
        alphaPath,
        peerTargets,
        syncMode: typeof flags.mode === "string" ? flags.mode : "two-way-safe",
      });
      emit(created, { json, stdout });
      return 0;
    }
    if (sub === "now" || sub === "status" || sub === "pause" || sub === "resume") {
      const idOrSlug = positionals[2];
      if (!idOrSlug) throw new Error(`Usage: hivra sync ${sub} <project-id-or-slug>`);
      const projects = await client.listFleetProjects();
      const target = projects.find((p) => p.id === idOrSlug || p.slug === idOrSlug);
      if (!target) throw new Error(`Shared project "${idOrSlug}" not found.`);
      const action = sub === "now" ? "sync_now" : sub;
      const res = await client.triggerFleetProject(target.id, action);
      emit(res, { json, stdout });
      return 0;
    }
    if (sub === "remove" || sub === "delete") {
      const idOrSlug = positionals[2];
      if (!idOrSlug) throw new Error("Usage: hivra sync remove <project-id-or-slug>");
      const projects = await client.listFleetProjects();
      const target = projects.find((p) => p.id === idOrSlug || p.slug === idOrSlug);
      const res = await client.deleteFleetProject(target ? target.id : idOrSlug);
      emit(res, { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra sync <list|create|now|status|pause|resume|remove>");
  }

  if (cmd === "previews") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!sub || sub === "list") {
      const previews = await client.listFleetPreviews();
      emit({ count: previews.length, previews }, { json, stdout });
      return 0;
    }
    if (sub === "create") {
      const computerFlag = typeof flags.computer === "string" ? flags.computer.trim() : null;
      const hostFlag = typeof flags.host === "string" ? flags.host.trim() : null;
      if (computerFlag && hostFlag) {
        throw new Error("Pass either --host or --computer (not both).");
      }
      const computerName = computerFlag;
      const hostName = computerName ? null : (hostFlag || positionals[2]);
      const positionalPort = computerFlag || hostFlag ? positionals[2] : positionals[3];
      const port = Number(flags.port ?? positionalPort);
      const slug = typeof flags.slug === "string" ? flags.slug : "app-" + port;
      const label = typeof flags.label === "string" ? flags.label : slug;
      if ((!hostName && !computerName) || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Usage: hivra previews create (--host <host> | --computer <computer>) --port <port> [--slug <slug>] [--label <name>]");
      }
      let targetPayload;
      if (computerName) {
        const comp = await client.resolveCloudComputer(computerName);
        targetPayload = { computerId: comp.id };
      } else {
        const host = await client.resolveHostId(hostName);
        targetPayload = { hostId: host.id };
      }
      const preview = await client.createFleetPreview({
        ...targetPayload,
        label,
        slug,
        targetPort: port,
        accessMode: typeof flags.access === "string" ? flags.access : "owner-only",
      });
      emit(preview, { json, stdout });
      return 0;
    }
    if (sub === "remove" || sub === "delete") {
      const id = positionals[2];
      if (!id) throw new Error("Usage: hivra previews remove <preview-id>");
      emit(await client.deleteFleetPreview(id), { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra previews <list|create|remove>");
  }

  if (cmd === "models") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!sub || sub === "list") {
      const accounts = await client.listFleetModels();
      emit({ count: accounts.length, accounts }, { json, stdout });
      return 0;
    }
    if (sub === "env") {
      const cfg = loadCliConfig(stateDir);
      if (!cfg.url) throw new Error("Not signed in. Run `hivra login --url https://hivra.cloud` first.");
      const baseUrl = `${stripTrailingSlashes(cfg.url)}/api/infrastructure/fleet/models/v1`;
      const payload = {
        gatewayCompletionsUrl: `${baseUrl}/chat/completions`,
        OPENAI_BASE_URL: baseUrl,
        OPENAI_API_KEY: cfg.token || "<run hivra login>",
      };
      if (json) {
        emit(payload, { json: true, stdout });
      } else {
        stdout.write(`export OPENAI_BASE_URL="${payload.OPENAI_BASE_URL}"\nexport OPENAI_API_KEY="${payload.OPENAI_API_KEY}"\n`);
      }
      return 0;
    }
    if (sub === "add") {
      const provider = typeof flags.provider === "string" ? flags.provider : "";
      const label = typeof flags.label === "string" ? flags.label : provider;
      const envVar = typeof flags["api-key-env"] === "string" ? flags["api-key-env"].trim() : "";
      const apiKey = envVar ? process.env[envVar]?.trim() : undefined;
      const hostName = typeof flags.host === "string" ? flags.host : undefined;
      if (!provider) throw new Error("Usage: hivra models add --provider openai|anthropic|openrouter|ollama-host|vllm-host --label <name> [--api-key-env VAR | --host <name>]");
      let hostId;
      if (hostName) {
        hostId = (await client.resolveHostId(hostName)).id;
      }
      const models = typeof flags.models === "string" ? flags.models.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const created = await client.createFleetModelAccount({
        label,
        provider,
        ...(apiKey ? { apiKey } : {}),
        ...(hostId ? { hostId } : {}),
        models,
        priority: flags.priority !== undefined ? Number(flags.priority) : 100,
      });
      emit(created, { json, stdout });
      return 0;
    }
    if (sub === "remove" || sub === "delete") {
      const id = positionals[2];
      if (!id) throw new Error("Usage: hivra models remove <account-id>");
      emit(await client.deleteFleetModelAccount(id), { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra models <list|add|remove|env>");
  }

  if (cmd === "secrets") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!sub || sub === "list") {
      const secrets = await client.listFleetSecrets();
      emit({ count: secrets.length, secrets }, { json, stdout });
      return 0;
    }
    if (sub === "set") {
      const keyName = positionals[2];
      const fromEnv = typeof flags["from-env"] === "string" ? flags["from-env"].trim() : keyName;
      const value = fromEnv ? process.env[fromEnv] : undefined;
      if (!keyName || !value) {
        throw new Error("Usage: hivra secrets set <KEY_NAME> --from-env <LOCAL_ENV_VAR> [--env default] [--project slug]");
      }
      const saved = await client.upsertFleetSecret({
        keyName,
        value,
        environment: typeof flags.env === "string" ? flags.env : "default",
        projectSlug: typeof flags.project === "string" ? flags.project : "",
      });
      emit(saved, { json, stdout });
      return 0;
    }
    if (sub === "remove" || sub === "delete") {
      const id = positionals[2];
      if (!id) throw new Error("Usage: hivra secrets remove <secret-id>");
      emit(await client.deleteFleetSecret(id), { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra secrets <list|set|remove>");
  }

  if (cmd === "fleet") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!sub || sub === "services") {
      const services = await client.listFleetServices();
      emit({ count: services.length, services }, { json, stdout });
      return 0;
    }
    if (sub === "pin-service") {
      const hostName = typeof flags.host === "string" ? flags.host : positionals[2];
      const name = typeof flags.name === "string" ? flags.name : positionals[3];
      if (!hostName || !name) {
        throw new Error("Usage: hivra fleet pin-service --host <host> --name <name> [--kind service|nas-share|runner|dashboard|database|model-server] [--port 8080]");
      }
      const host = await client.resolveHostId(hostName);
      const pinned = await client.createFleetService({
        hostId: host.id,
        name,
        kind: typeof flags.kind === "string" ? flags.kind : "service",
        port: flags.port !== undefined ? Number(flags.port) : undefined,
        healthPath: typeof flags["health-path"] === "string" ? flags["health-path"] : undefined,
        shareUri: typeof flags["share-uri"] === "string" ? flags["share-uri"] : undefined,
        mountPoint: typeof flags["mount-point"] === "string" ? flags["mount-point"] : undefined,
      });
      emit(pinned, { json, stdout });
      return 0;
    }
    if (sub === "check-service") {
      const serviceId = positionals[2];
      if (!serviceId) throw new Error("Usage: hivra fleet check-service <service-id>");
      const checked = await client.checkFleetServiceHealth(serviceId);
      emit(checked, { json, stdout });
      return 0;
    }
    if (sub === "remove-service" || sub === "delete-service") {
      const serviceId = positionals[2];
      if (!serviceId) throw new Error("Usage: hivra fleet remove-service <service-id>");
      const removed = await client.deleteFleetService(serviceId);
      emit(removed, { json, stdout });
      return 0;
    }
    if (sub === "dispatch") {
      const command = positionals.slice(2).join(" ").trim();
      if (!command) {
        throw new Error("Usage: hivra fleet dispatch [--role main-hub|cloud-overflow] [--gpu] [--min-ram 16] [--secrets-env default] [--project slug] [--] <command...>");
      }
      const res = await client.dispatchFleetWorkload({
        command,
        cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
        preferredRole: typeof flags.role === "string" ? flags.role : undefined,
        requireGpu: Boolean(flags.gpu),
        minMemoryGb: flags["min-ram"] !== undefined ? Number(flags["min-ram"]) : undefined,
        allowCloudOverflow: flags["no-overflow"] ? false : true,
        secretsEnv: typeof flags["secrets-env"] === "string" ? flags["secrets-env"] : undefined,
        projectSlug: typeof flags.project === "string" ? flags.project : undefined,
      });
      emit(res, { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra fleet <services|pin-service|check-service|remove-service|dispatch>");
  }

  if (cmd === "auth") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!sub || sub === "keys" || sub === "list") {
      const data = await client.listCliSessions();
      emit(data, { json, stdout });
      return 0;
    }
    if (sub === "revoke") {
      const keyId = positionals[2];
      if (!keyId) throw new Error("Usage: hivra auth revoke <key-id>");
      const res = await client.revokeCliSession(keyId);
      emit(res, { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra auth <keys|revoke>");
  }

  if (cmd === "screen") {
    const targetHost = positionals[1];
    if (!targetHost) throw new Error("Usage: hivra screen <host-name-or-id> [--json]");
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const res = await client.execOnHost(targetHost, { kind: "screenshot", timeoutSeconds: 20 });
    emit(res, { json, stdout });
    return res.command?.status === "completed" ? 0 : 1;
  }

  if (cmd === "targets" && sub === "list") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    const targets = await client.listTargets();
    emit({ count: targets.length, targets }, { json, stdout });
    return 0;
  }

  if (cmd === "computers") {
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
    if (!sub || sub === "list") {
      const all = await client.listAllComputersAndHosts();
      emit({ count: all.computers.length, computers: all.computers, lanHostCount: all.lanHosts.length, lanHosts: all.lanHosts }, { json, stdout });
      return 0;
    }
    if (sub === "launch" || sub === "create") {
      const name = typeof flags.name === "string" ? flags.name.trim() : positionals[2] || "";
      if (!name) throw new Error("Usage: hivra computers launch --name <name> [--type linux-terminal] [--profile ubuntu-desktop|ubuntu-server] [--cpu 2] [--ram 4] [--target <id>]");
      const res = await client.launchCloudComputer({
        name,
        type: typeof flags.type === "string" ? flags.type : "linux-terminal",
        computerProfile: typeof flags.profile === "string" ? flags.profile : undefined,
        browser: flags["no-browser"] ? false : undefined,
        cpu: flags.cpu !== undefined ? Number(flags.cpu) : 2,
        ram: flags.ram !== undefined ? Number(flags.ram) : 4,
        targetId: typeof flags.target === "string" ? flags.target : undefined,
        launchRequestId: typeof flags["request-id"] === "string" ? flags["request-id"] : undefined,
      });
      emit(res, { json, stdout });
      return 0;
    }
    if (sub === "inspect") {
      const target = positionals[2];
      if (!target) throw new Error("Usage: hivra computers inspect <name-or-id>");
      const res = await client.inspectCloudComputer(target);
      emit(res, { json, stdout });
      return 0;
    }
    if (sub === "start" || sub === "stop" || sub === "resize" || sub === "delete") {
      const target = positionals[2];
      if (!target) throw new Error(`Usage: hivra computers ${sub} <name-or-id>${sub === "delete" ? " [--dry-run] [--yes]" : ""}`);
      if (sub === "delete" && flagBool(flags["dry-run"])) {
        emit(
          { ok: true, dryRun: true, deleted: false, action: "delete", target },
          { json, stdout, lines: [`DRY RUN  Would delete cloud computer: ${target}`] },
        );
        return 0;
      }
      const res = await client.mutateCloudComputer(target, {
        action: sub,
        cpu: flags.cpu !== undefined ? Number(flags.cpu) : undefined,
        ramGb: flags.ram !== undefined ? Number(flags.ram) : undefined,
      });
      emit(res, { json, stdout });
      return 0;
    }
    throw new Error("Usage: hivra computers <list|launch|inspect|start|stop|resize|delete>");
  }

  if (cmd === "export") {
    const workspaceDir = positionals[1];
    if (!workspaceDir) throw new Error("Usage: hivra export <workspace-dir> [--out <bundle.zip>] [--name <name>] [--json]");
    const outPath = typeof flags.out === "string" ? flags.out : undefined;
    const name = typeof flags.name === "string" ? flags.name : path.basename(path.resolve(workspaceDir));
    const res = exportAgentBundle({ workspaceDir, outputPath: outPath, name });
    if (json) {
      emit(res, { json: true, stdout });
    } else {
      stdout.write(`Exported ${res.fileCount} file(s) to ${res.path} (${res.bytes} bytes)\n`);
    }
    return 0;
  }

  if (cmd === "import") {
    const bundlePath = positionals[1];
    if (!bundlePath) throw new Error("Usage: hivra import <bundle.zip> [--dir <target-dir>] [--json]");
    const targetDir = typeof flags.dir === "string" ? flags.dir : process.cwd();
    const res = importAgentBundle({ bundlePath, targetDir });
    if (json) {
      emit(res, { json: true, stdout });
    } else {
      stdout.write(`Imported ${res.importedFiles.length} file(s) into ${res.targetDir}\n`);
    }
    return 0;
  }

  if (cmd === "egress-proxy") {
    const port = flags.port !== undefined ? Number(flags.port) : 8118;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid --port "${flags.port}" (expected integer 0..65535).`);
    }
    const rawAllow = Array.isArray(flags.allow) ? flags.allow.join(",") : typeof flags.allow === "string" ? flags.allow : "";
    const allowedDomains =
      rawAllow.trim()
        ? rawAllow.split(",").map((s) => s.trim()).filter(Boolean)
        : DEFAULT_AGENT_EGRESS_ALLOWLIST;
    let allowedConnectPorts = [443];
    if (typeof flags["connect-ports"] === "string" && flags["connect-ports"].trim()) {
      const rawPorts = flags["connect-ports"].split(",").map((s) => s.trim()).filter(Boolean);
      const parsedPorts = rawPorts.map((s) => Number(s));
      if (parsedPorts.length === 0 || parsedPorts.some((n) => !Number.isInteger(n) || n < 1 || n > 65535)) {
        throw new Error(`Invalid --connect-ports "${flags["connect-ports"]}" (expected CSV of integers 1..65535).`);
      }
      allowedConnectPorts = parsedPorts;
    }
    const proxy = createEgressAllowlistProxy({
      allowedDomains,
      allowedConnectPorts,
      onEvent: (ev) => {
        if (!ev.allowed) {
          stderr.write(`[egress-proxy] DENIED ${ev.method} ${ev.host}:${ev.port} (${ev.reason})\n`);
        }
      },
    });
    const addr = await proxy.listen(port, "127.0.0.1");
    if (json) {
      emit({ listening: `http://${addr.host}:${addr.port}`, allowedDomains, allowedConnectPorts }, { json: true, stdout });
    } else {
      stdout.write(`Hivra Egress Allowlist Proxy listening on http://${addr.host}:${addr.port} (${allowedDomains.length} allowed domains)\n`);
    }
    await new Promise((resolve) => {
      const shutdown = () => { void proxy.close().then(resolve); };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return 0;
  }

  if (cmd === "qa") {
    const qaAction = String(sub || "help").trim().toLowerCase();
    const resolveRequiredHmacKey = () => {
      if (flags["hmac-env"] === undefined) return undefined;
      const varName = typeof flags["hmac-env"] === "string" ? flags["hmac-env"].trim() : "";
      if (!varName) {
        throw new Error("--hmac-env requires an environment variable name.");
      }
      const val = process.env[varName];
      if (typeof val !== "string" || val.length === 0) {
        throw new Error(`HMAC secret environment variable "${varName}" is unset or empty.`);
      }
      return val;
    };

    if (qaAction === "init") {
      try {
        const initCwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
        const rawOut = positionals[2] || (typeof flags.out === "string" ? flags.out : "hivra-qa.json");
        const targetPath = path.resolve(initCwd, rawOut);
        const starter = buildStarterQaPlan({
          cwd: initCwd,
          env: typeof flags.env === "string" ? flags.env.trim() : "local",
          targetId: typeof flags.target === "string" ? flags.target.trim() : undefined,
          url: typeof flags.url === "string" ? flags.url.trim() : undefined,
          cookieProfile: typeof flags["cookie-profile"] === "string" ? flags["cookie-profile"].trim() : undefined,
        });
        if (!flags["dry-run"]) {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, `${JSON.stringify(starter, null, 2)}\n`, "utf8");
        }
        let relPlan = targetPath;
        try {
          relPlan = path.relative(fs.realpathSync(process.cwd()), fs.realpathSync(targetPath)) || path.basename(targetPath);
        } catch {
          relPlan = path.relative(process.cwd(), targetPath) || targetPath;
        }
        emit(
          { ok: true, dryRun: flagBool(flags["dry-run"]), path: targetPath, plan: starter },
          {
            json,
            stdout,
            lines: [
              `READY  Wrote QA plan -> ${targetPath}`,
              `  Env      : ${starter.environment.env} (${starter.scenarios.length} scenario${starter.scenarios.length === 1 ? "" : "s"})`,
              `  Run      : hivra qa run ${relPlan} --out qa-receipt.json`,
            ],
          },
        );
        return 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR  ${msg}`] });
        return 1;
      }
    }
    if (qaAction === "run") {
      try {
        const planFile = positionals[2] || (typeof flags.plan === "string" ? flags.plan : "hivra-qa.json");
        const resolvedPlan = path.resolve(planFile);
        if (!fs.existsSync(resolvedPlan)) {
          emit(
            { ok: false, error: `QA plan file not found: ${resolvedPlan}. Run 'hivra qa init' to create one.` },
            { json, stdout, lines: [`ERROR  QA plan file not found: ${resolvedPlan}. Run 'hivra qa init' first.`] },
          );
          return 1;
        }
        const planText = fs.readFileSync(resolvedPlan, "utf8");
        const hmacKey = resolveRequiredHmacKey();
        const cfg = loadCliConfig(stateDir);
        const hubClient = cfg?.url && cfg?.token ? new HubClient({ cliDir: stateDir, fetchImpl }) : null;
        const envOverride = {
          ...(typeof flags.env === "string" && flags.env.trim() ? { env: flags.env.trim() } : {}),
          ...(typeof flags.target === "string" && flags.target.trim() ? { targetId: flags.target.trim() } : {}),
          ...(typeof flags["sidecar-url"] === "string" && flags["sidecar-url"].trim()
            ? { sidecarUrl: flags["sidecar-url"].trim() }
            : {}),
        };
        const gcOverride = {};
        if (flags["expected-count"] !== undefined) gcOverride.expectedCount = flags["expected-count"];
        if (flags["actual-count"] !== undefined) gcOverride.actualCount = flags["actual-count"];
        if (flags["expect-state"] !== undefined) gcOverride.expectedState = String(flags["expect-state"]);
        if (flags["actual-state"] !== undefined) gcOverride.actualState = String(flags["actual-state"]);
        if (flags["expect-unit"] !== undefined) gcOverride.unit = String(flags["expect-unit"]);
        const res = await runQaPlan({
          planInput: planText,
          repoDir: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
          artifactDir: typeof flags.artifacts === "string" ? path.resolve(flags.artifacts) : undefined,
          receiptOutputPath: typeof flags.out === "string" ? flags.out : undefined,
          hmacKey,
          hubClient,
          sidecarToken: typeof flags.token === "string" ? flags.token : undefined,
          recordCheckpoint: Boolean(flags.checkpoint),
          checkpointGoal: typeof flags.goal === "string" ? flags.goal : "",
          goalContractOverride: Object.keys(gcOverride).length > 0 ? gcOverride : null,
          expect: flags.expect ?? [],
          cliDir: stateDir,
          homeDir,
          env: process.env,
          envOverride: Object.keys(envOverride).length > 0 ? envOverride : null,
          fetchImpl,
        });
      const payload = res.receipt?.payload || {};
      const sum = payload.summary || {};
      const scenarios = Array.isArray(payload.scenarios) ? payload.scenarios : [];
      const firstTarget = scenarios[0]?.targetLabel || (res.blockedEnv ? "blocked" : "unknown");
      const firstEnv = scenarios[0]?.env || "local";
      const scenarioLines = [];
      for (const s of scenarios) {
        const tag = s.status === "pass" ? "PASS" : s.status === "blocked_env" ? "BLOCKED" : "FAIL";
        scenarioLines.push(`    [${tag}] ${s.scenarioId} (${s.driver} -> ${s.executedAgainst}, ${s.durationMs}ms) — ${s.detail}`);
        if (s.evidence?.cookieScope) {
          const cs = s.evidence.cookieScope;
          const names = Array.isArray(cs.cookieNames) && cs.cookieNames.length > 0 ? cs.cookieNames.join(", ") : "none";
          scenarioLines.push(`           Cookies    : profile=${cs.profile} · injected=${cs.injectedCount ?? cs.matchedCount} [${names}]`);
        }
        if (Array.isArray(s.evidence?.consoleErrors) && s.evidence.consoleErrors.length > 0) {
          scenarioLines.push(`           ConsoleErr : ${s.evidence.consoleErrors.length}`);
          for (const ce of s.evidence.consoleErrors.slice(0, 3)) {
            scenarioLines.push(`             - ${ce}`);
          }
        }
        if (Array.isArray(s.evidence?.network5xx) && s.evidence.network5xx.length > 0) {
          scenarioLines.push(`           Network5xx : ${s.evidence.network5xx.length}`);
          for (const n of s.evidence.network5xx.slice(0, 3)) {
            scenarioLines.push(`             - ${n.status} ${n.url}`);
          }
        }
        if (Array.isArray(s.artifacts) && s.artifacts.length > 0) {
          for (const a of s.artifacts) {
            scenarioLines.push(`           Screenshot : ${a}`);
          }
        }
      }
      const gcFailed = Boolean(payload.goalContract?.checked && !payload.goalContract.passed);
      const statusBadge = res.ok ? "PASS   " : gcFailed ? "RED / INCOMPLETE" : res.blockedEnv ? "BLOCKED" : "FAIL   ";
      emit(res, {
        json,
        stdout,
        lines: [
          `${statusBadge} QA run ${payload.runId || ""} (${sum.passed ?? 0}/${sum.total ?? 0} passed, ${sum.failed ?? 0} failed, ${sum.blockedEnv ?? 0} blocked) · ${payload.totalDurationMs ?? 0}ms`,
          `  Env     : ${firstEnv} (${firstTarget})`,
          `  Build   : ${payload.build?.headSha?.slice(0, 12) || "unknown"}${payload.build?.dirty ? " (dirty)" : " (clean)"}`,
          `  Parity  : ${payload.targetParity?.checked ? (payload.targetParity.passed ? "PASS" : "FAIL") : "SKIP"}  ${payload.targetParity?.detail || "-"}`,
          `  Hygiene : ${payload.hygiene?.checked ? (payload.hygiene.passed ? "PASS" : "FAIL") : "SKIP"}  ${payload.hygiene?.detail || "-"}`,
          ...(payload.goalContract?.checked
            ? [`  Contract: ${payload.goalContract.summary}${gcFailed && payload.goalContract.failures?.length ? ` — ${payload.goalContract.failures.join("; ")}` : ""}`]
            : []),
          `  Scenarios:`,
          ...scenarioLines,
          `  Digest  : ${res.receipt?.integrity?.alg}:${res.receipt?.integrity?.digest}`,
          ...(res.receiptPath ? [`  Receipt : ${res.receiptPath}`] : []),
          ...(res.checkpoint ? [`  Checkpt : [${res.checkpoint.trust === "verified" ? "VERIFIED" : res.checkpoint.stamp || "RED / INCOMPLETE"}] ${res.checkpoint.slug} (${res.checkpoint.path})`] : []),
        ],
      });
      return res.ok ? 0 : 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR  ${msg}`] });
        return 1;
      }
    }
    if (qaAction === "cookies") {
      const cAction = String(positionals[2] || "list").trim().toLowerCase();
      if (cAction === "list") {
        const profiles = listQaCookieProfiles({ homeDir });
        emit(
          { ok: true, profiles },
          {
            json,
            stdout,
            lines:
              profiles.length === 0
                ? ["No local QA cookie profiles saved. Import only the domains you need with: hivra qa cookies import <profile> --file cookies.json --allow-domains app.example.com"]
                : profiles.map(
                    (p) => `- ${p.profile}: ${p.cookieCount} cookie(s) [${(p.cookieNames || []).join(", ") || "none"}] scoped strictly to [${p.allowDomains.join(", ")}]`,
                  ),
          },
        );
        return 0;
      }
      if (cAction === "import") {
        const profile = positionals[3] || (typeof flags.profile === "string" ? flags.profile : "");
        const filePath = typeof flags.file === "string" ? flags.file : "";
        const rawDomains = typeof flags["allow-domains"] === "string" ? flags["allow-domains"] : typeof flags.domain === "string" ? flags.domain : "";
        const urlFlag = typeof flags.url === "string" ? flags.url.trim() : "";
        const allowDomains = [
          ...rawDomains.split(",").map((s) => s.trim()).filter(Boolean),
          ...(urlFlag ? [urlFlag] : []),
        ];
        if (!profile || !filePath || allowDomains.length === 0) {
          emit(
            { ok: false, error: "Usage: hivra qa cookies import <profile> --file <cookies.json|cookies.txt> --allow-domains <domain1,domain2> | --url <https://...>" },
            { json, stdout, lines: ["Usage: hivra qa cookies import <profile> --file <cookies.json|cookies.txt> --allow-domains <domain1,domain2> | --url <https://...>"] },
          );
          return 1;
        }
        let res;
        try {
          res = importScopedQaCookies({ profile, filePath, allowDomains, homeDir });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR  ${msg}`] });
          return 1;
        }
        const keptDesc =
          res.cookieNames.length > 0 ? res.cookieNames.map((c) => `${c.name}@${c.domain}`).join(", ") : "none";
        const droppedDesc =
          Array.isArray(res.droppedDomains) && res.droppedDomains.length > 0
            ? res.droppedDomains.map((d) => `${d.domain} (${d.count})`).join(", ")
            : "none";
        emit(res, {
          json,
          stdout,
          lines: [
            `IMPORTED  Profile "${res.profile}" (mode ${res.fileMode || "0600"}) -> ${res.profilePath}`,
            `  Allowed domains : ${res.allowDomains.join(", ")}`,
            `  Kept (${res.importedCount})        : ${keptDesc}`,
            `  Dropped (${res.droppedUnrelatedCount})     : ${droppedDesc}  [0 raw values saved/printed]`,
            `  Use in plan     : "cookieProfile": "${res.profile}"`,
          ],
        });
        return 0;
      }
      if (cAction === "clear" || cAction === "delete") {
        const profile = positionals[3] || (typeof flags.profile === "string" ? flags.profile : "");
        if (!profile) {
          emit(
            { ok: false, error: "Usage: hivra qa cookies clear <profile>" },
            { json, stdout, lines: ["Usage: hivra qa cookies clear <profile>"] },
          );
          return 1;
        }
        const res = clearQaCookieProfile({ profile, homeDir });
        emit(res, {
          json,
          stdout,
          lines: [res.deleted ? `CLEARED  Removed local QA cookie profile "${profile}".` : `Profile "${profile}" not found.`],
        });
        return 0;
      }
      const isHelp = cAction === "help";
      emit(
        { ok: isHelp, ...(isHelp ? {} : { error: `Unknown qa cookies action: ${cAction}` }), usage: "hivra qa cookies <list|import|clear>" },
        { json, stdout, lines: [isHelp ? "Usage: hivra qa cookies <list|import|clear>" : `ERROR  Unknown qa cookies action: ${cAction}`] },
      );
      return isHelp ? 0 : 1;
    }

    if (qaAction === "verify") {
      const receiptFile = positionals[2] || (typeof flags.receipt === "string" ? flags.receipt : "");
      if (!receiptFile || !fs.existsSync(path.resolve(receiptFile))) {
        emit(
          { ok: false, error: "Usage: hivra qa verify <receipt.json> [--hmac-env VAR]" },
          { json, stdout, lines: ["Usage: hivra qa verify <receipt.json> [--hmac-env VAR]"] },
        );
        return 1;
      }
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(path.resolve(receiptFile), "utf8"));
      } catch (err) {
        const reason = `Corrupted or invalid JSON in receipt file: ${err instanceof Error ? err.message : String(err)}`;
        emit({ valid: false, ok: false, reason }, { json, stdout, lines: [`INVALID  TAMPER DETECTED — ${reason}`] });
        return 1;
      }
      let hmacKey;
      try {
        hmacKey = resolveRequiredHmacKey();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emit({ valid: false, ok: false, reason: msg }, { json, stdout, lines: [`INVALID  ${msg}`] });
        return 1;
      }
      const verdict = verifyQaReceipt(parsed, { hmacKey });
      emit(verdict, {
        json,
        stdout,
        lines: verdict.valid
          ? [
              `VALID    Signature verified (${verdict.alg}) · QA Verdict: ${verdict.verdict || (verdict.passed ? "PASS" : "FAIL")}`,
              `  Run ID : ${verdict.runId || "unknown"}`,
              `  Plan   : ${verdict.planTitle || "unknown"}`,
              `  Build  : ${verdict.build?.headSha ? `${verdict.build.headSha.slice(0, 12)}${verdict.build.dirty ? " (dirty)" : " (clean)"}` : "unknown"}`,
              `  Checks : ${verdict.coverage?.summary?.passed ?? 0}/${verdict.coverage?.summary?.total ?? 0} passed`,
              ...(verdict.goalContract?.checked ? [`  Contract: ${verdict.goalContract.summary}`] : []),
              `  Digest : ${verdict.alg}:${verdict.digest}`,
            ]
          : [`INVALID  TAMPER DETECTED — ${verdict.reason}`],
      });
      return verdict.valid && verdict.passed ? 0 : 1;
    }
    const isQaHelp = qaAction === "help";
    emit(
      { ok: isQaHelp, ...(isQaHelp ? {} : { error: `Unknown qa action: ${qaAction}` }), usage: "hivra qa <init|run|verify|cookies> [plan.json|receipt.json] [--env local|cloud_computer|ephemeral_vm] [--out receipt.json] [--hmac-env VAR]" },
      { json, stdout, lines: ["Usage: hivra qa <init|run|verify|cookies> [plan.json|receipt.json] [--env local|cloud_computer|ephemeral_vm] [--out receipt.json] [--hmac-env VAR]"] },
    );
    return isQaHelp ? 0 : 1;
  }

  if (cmd === "browser") {
    const bAction = String(sub || "status").trim().toLowerCase();
    if (bAction === "status") {
      const status = getBrowserSuperpowerStatus({ env: process.env });
      emit(status, {
        json,
        stdout,
        lines: [
          `Hivra Isolated/Cloud Browser : ${status.preferredMode}`,
          `  Cloud Sidecar : ${status.sidecarConfigured ? status.sidecarUrl : "not set (pass --sidecar-url or set HIVRA_BROWSER_SIDECAR_URL)"}`,
          `  Local Chrome  : ${status.localChromeAvailable ? status.localChromePath : "not found"}`,
          `  Note          : ${status.coexistenceNote}`,
        ],
      });
      return status.ok ? 0 : 1;
    }
    if (bAction === "goto" || bAction === "screenshot") {
      const url = positionals[2] || (typeof flags.url === "string" ? flags.url : "");
      if (!url) {
        const usage = `Usage: hivra browser ${bAction} <url> [--out shot.png] [--cookie-profile <name>] [--sidecar-url URL]`;
        emit({ ok: false, error: usage }, { json, stdout, lines: [usage] });
        return 1;
      }
      if (flags.out === true) {
        const msg = "--out requires a file path (e.g. --out ./shot.png).";
        emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR  ${msg}`] });
        return 1;
      }
      const explicitOut = typeof flags.out === "string" && flags.out.trim() ? flags.out.trim() : undefined;
      const steps = [{ action: "goto", url }];
      if (bAction === "screenshot" || explicitOut) {
        steps.push({ action: "screenshot", ...(explicitOut ? { outPath: explicitOut } : {}) });
      }
      try {
        const res = await runIsolatedBrowser({
          steps,
          artifactDir: explicitOut ? path.dirname(path.resolve(explicitOut)) : undefined,
          cookieProfile: typeof flags["cookie-profile"] === "string" ? flags["cookie-profile"] : undefined,
          homeDir,
          sidecarUrl: typeof flags["sidecar-url"] === "string" ? flags["sidecar-url"] : undefined,
          sidecarToken: typeof flags.token === "string" ? flags.token : undefined,
          fetchImpl,
        });
        const lines = [
          `${res.ok ? "OK" : "BLOCKED"}  ${res.title || res.url || url} (${res.backend || "browser"})`,
          ...(res.reason ? [`  Reason         : ${res.reason}`] : []),
          `  URL            : ${res.url || url}`,
          `  Console errors : ${res.consoleErrors?.length ?? 0}`,
          ...(res.consoleErrors || []).slice(0, 5).map((e) => `    - ${e}`),
          `  Network 5xx    : ${res.network5xx?.length ?? 0}`,
          ...(res.network5xx || []).slice(0, 5).map((n) => `    - ${n.status} ${n.url}`),
          ...(res.screenshotPath ? [`  Screenshot     : ${res.screenshotPath}`] : []),
        ];
        emit(res, { json, stdout, lines });
        return res.ok ? 0 : 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR  ${msg}`] });
        return 1;
      }
    }
    const isBrowserHelp = bAction === "help";
    emit(
      { ok: isBrowserHelp, ...(isBrowserHelp ? {} : { error: `Unknown browser action: ${bAction}` }), usage: "hivra browser <status|goto|screenshot> [url] [--out shot.png] [--cookie-profile <name>] [--sidecar-url URL]" },
      { json, stdout, lines: ["Usage: hivra browser <status|goto|screenshot> [url] [--out shot.png] [--cookie-profile <name>] [--sidecar-url URL]"] },
    );
    return isBrowserHelp ? 0 : 1;
  }

  if (cmd === "cua") {
    const sub = positionals[1] || "setup";
    const numFlag = (k) => {
      const raw = flags[k];
      if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
      if (typeof raw !== "string") return undefined;
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : undefined;
    };
    const parseBoolFlag = (val) => {
      if (val === undefined) return undefined;
      if (typeof val === "boolean") return val;
      const norm = String(val).trim().toLowerCase();
      if (norm === "false" || norm === "0" || norm === "no") return false;
      if (norm === "true" || norm === "1" || norm === "yes" || norm === "") return true;
      return Boolean(val);
    };
    const selArgs = {
      windowId: numFlag("window-id") ?? numFlag("windowId"),
      pid: numFlag("pid"),
      bundleId: typeof flags["bundle-id"] === "string" ? flags["bundle-id"] : undefined,
      appName: typeof flags.app === "string" ? flags.app : typeof flags["app-name"] === "string" ? flags["app-name"] : undefined,
      titleContains: typeof flags.title === "string" ? flags.title : undefined,
    };
    let toolName;
    let toolArgs;
    if (sub === "setup") {
      toolName = "hivra_cua_setup";
      toolArgs = { requireScreenRecording: Boolean(flags["require-screen"] || flags.screenshot) };
    } else if (sub === "windows" || sub === "ls") {
      toolName = "hivra_cua_windows";
      toolArgs = {
        includeOffscreen: flags["onscreen-only"] !== true,
        appName: selArgs.appName,
        titleContains: selArgs.titleContains,
      };
    } else if (sub === "see") {
      toolName = "hivra_cua_see";
      const seeOutPath =
        typeof flags["screenshot-path"] === "string"
          ? flags["screenshot-path"]
          : typeof flags.out === "string"
            ? flags.out
            : undefined;
      toolArgs = {
        ...selArgs,
        screenshot: Boolean(flags.screenshot || seeOutPath || flags.base64),
        screenshotPath: seeOutPath,
        screenshotBase64: Boolean(flags.base64),
        maxElements: numFlag("max-elements"),
        includeStaticText:
          flags["no-static-text"] !== undefined
            ? !parseBoolFlag(flags["no-static-text"])
            : parseBoolFlag(flags["include-static-text"]),
        maxWidth: numFlag("max-width"),
        maxHeight: numFlag("max-height"),
      };
    } else if (sub === "action") {
      toolName = "hivra_cua_action";
      const act = typeof flags.action === "string" ? flags.action : positionals[2];
      const posBase = typeof flags.action === "string" ? 2 : 3;
      const normAct = String(act || "").trim().toLowerCase();
      const modifiers =
        typeof flags.modifiers === "string" && flags.modifiers.trim()
          ? flags.modifiers.split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;
      let clearFirst;
      if (flags["no-clear"] !== undefined) clearFirst = !parseBoolFlag(flags["no-clear"]);
      else if (flags["clear-first"] !== undefined) clearFirst = parseBoolFlag(flags["clear-first"]);
      toolArgs = {
        ...selArgs,
        action: act,
        ref: typeof flags.ref === "string" ? flags.ref : undefined,
        query:
          typeof flags.query === "string"
            ? flags.query
            : (normAct === "click_text" || normAct === "fill") && positionals[posBase]
              ? positionals[posBase]
              : undefined,
        role: typeof flags.role === "string" ? flags.role : undefined,
        x: numFlag("x"),
        y: numFlag("y"),
        windowRelative: Boolean(flags["window-relative"]),
        text:
          typeof flags.text === "string"
            ? flags.text
            : normAct === "type" && positionals[posBase]
              ? positionals[posBase]
              : normAct === "fill" && positionals[posBase + 1]
                ? positionals[posBase + 1]
                : undefined,
        ...(clearFirst !== undefined ? { clearFirst } : {}),
        combo:
          typeof flags.combo === "string"
            ? flags.combo
            : normAct === "key" && positionals[posBase]
              ? positionals[posBase]
              : undefined,
        ...(modifiers ? { modifiers } : {}),
        deltaY: numFlag("delta-y"),
        deltaX: numFlag("delta-x"),
        fromX: numFlag("from-x"),
        fromY: numFlag("from-y"),
        toX: numFlag("to-x"),
        toY: numFlag("to-y"),
        delivery: flags.delivery === "foreground" ? "foreground" : "background",
        forcePointer: Boolean(flags["force-pointer"]),
        observeAfter: Boolean(flags["observe-after"]),
        screenshotAfter: Boolean(flags["screenshot-after"]),
        maxWidth: numFlag("max-width"),
        maxHeight: numFlag("max-height"),
      };
    } else if (sub === "run") {
      toolName = "hivra_cua_run";
      toolArgs = {
        ...selArgs,
        code: typeof flags.code === "string" ? flags.code : positionals.slice(2).join(" "),
        delivery: flags.delivery === "foreground" ? "foreground" : "background",
        timeoutMs: numFlag("timeout-ms"),
        maxSteps: numFlag("max-steps"),
        proofScreenshotPath: typeof flags["proof-screenshot"] === "string" ? flags["proof-screenshot"] : undefined,
      };
    } else {
      throw new Error("Usage: hivra cua <setup|windows|see|action|run> [--app <name>] [--json]");
    }
    try {
      const res = await handleCuaTool(toolName, toolArgs, { backend: cuaBackend || undefined });
      emit(res, { json: true, stdout });
      return res && res.ok === false ? 1 : 0;
    } finally {
      if (!cuaBackend) await stopAllCuaBackends().catch(() => {});
    }
  }

  if (cmd === "contract") {
    const cAction = String(sub || "status").trim().toLowerCase();
    const targetCwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
    const listVal = (v) => (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? [v] : []);
    try {
      if (cAction === "init" || cAction === "create") {
        const goal = (typeof flags.goal === "string" && flags.goal.trim()) || positionals.slice(2).join(" ").trim();
        const res = createTaskContract({
          cwd: targetCwd,
          goal,
          requirements: listVal(flags.req),
          allowedPaths: listVal(flags.allow),
          protectedPaths: listVal(flags.protect),
          riskTier: typeof flags.risk === "string" ? flags.risk.trim().toLowerCase() : "normal",
          expectedOutcomeCount: lastStringFlag(flags.expect) !== undefined ? Number(lastStringFlag(flags.expect)) : null,
          requiredGates: {
            liveQa: flagBool(flags["live-qa"]),
            blindReview: flags["blind-review"] !== undefined ? flagBool(flags["blind-review"]) : undefined,
            protectedSuite: flagBool(flags["protected-suite"]),
            mutationProbe: flagBool(flags.mutate),
          },
          cliDir: stateDir,
          homeDir,
        });
        emit({ ok: true, ...res }, {
          json,
          stdout,
          lines: [
            `LOCKED   Task contract ${res.contract.id} (risk=${res.contract.riskTier})`,
            `  Goal   : ${res.contract.goal}`,
            `  Reqs   : ${res.contract.requirements.length} requirement(s) (all start unverified)`,
            `  Path   : ${res.contractPath}`,
          ],
        });
        return 0;
      }
      if (cAction === "status" || cAction === "show") {
        const loaded = loadActiveContract({ cwd: targetCwd, contractId: typeof flags.id === "string" ? flags.id : undefined, cliDir: stateDir, homeDir });
        emit({ ok: loaded.valid, ...loaded }, {
          json,
          stdout,
          lines: !loaded.exists
            ? ["No active task contract for this repository."]
            : loaded.tampered
              ? [`TAMPERED ${loaded.error}`]
              : [
                  `CONTRACT ${loaded.contract.id} (${loaded.state?.status || "active"}, risk=${loaded.contract.riskTier})`,
                  `  Goal   : ${loaded.contract.goal}`,
                  ...loaded.contract.requirements.map((r) => {
                    const st = loaded.state?.requirementStates?.[r.id]?.status || "unverified";
                    return `  [${st.toUpperCase()}] ${r.id}: ${r.description}`;
                  }),
                ],
        });
        return loaded.valid ? 0 : 1;
      }
      if (cAction === "close") {
        const status = typeof flags.status === "string" ? flags.status.trim().toLowerCase() : "completed";
        const ownerOverride = process.env.HIVRA_OWNER_CONTRACT_OVERRIDE === "1";
        if (status === "completed" && !(flagBool(flags.force) && ownerOverride)) {
          const gate = evaluateCompletionGate({ cwd: targetCwd, cliDir: stateDir, homeDir, recordViolationsToLedger: false });
          if (!gate.authorized) {
            emit({ ok: false, gate }, {
              json,
              stdout,
              lines: [`REJECTED Cannot close contract as completed: ${gate.reasons.join(" | ")}`],
            });
            return 1;
          }
        }
        const res = closeTaskContract({ cwd: targetCwd, status, reason: typeof flags.reason === "string" ? flags.reason : "", ownerAuthorized: ownerOverride, cliDir: stateDir, homeDir });
        emit(res, { json, stdout, lines: [res.ok ? `CLOSED   Contract ${res.contractId} (${res.status})` : `ERROR    ${res.error}`] });
        return res.ok ? 0 : 1;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR    ${msg}`] });
      return 1;
    }
    emit({ ok: false, error: `Unknown contract action: ${cAction}` }, { json, stdout, lines: ["Usage: hivra contract <init|status|close> [flags]"] });
    return 1;
  }

  if (cmd === "verify") {
    const vAction = String(sub || "gate").trim().toLowerCase();
    const targetCwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
    const listVal = (v) => (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? [v] : []);
    try {
      if (vAction === "diff") {
        const contractLoad = loadActiveContract({ cwd: targetCwd, cliDir: stateDir, homeDir });
        const ledgerRules = getActiveLedgerRules({ cwd: targetCwd, homeDir });
        const res = auditWorkspaceDiff({ cwd: targetCwd, contract: contractLoad.valid ? contractLoad.contract : null, ledgerRules });
        emit(res, {
          json,
          stdout,
          lines: res.ok
            ? [`PASS     Diff audit clean (${res.stats.changedFiles.length} changed file(s), +${res.stats.addedLines}/-${res.stats.removedLines})`] 
            : [`FAIL     Diff audit found ${res.violations.length} violation(s):`, ...res.violations.map((v) => `  [${v.code}] ${v.file}${v.line ? `:${v.line}` : ""} — ${v.detail}`)],
        });
        return res.ok ? 0 : 1;
      }
      if (vAction === "run") {
        const allowedVerifyRunFlags = new Set(["cmd", "kind", "claim", "repro", "req", "cwd", "session", "json", "state-dir"]);
        const unknownVerifyFlag = Object.keys(flags).find((k) => !allowedVerifyRunFlags.has(k));
        if (unknownVerifyFlag) {
          throw new Error(`Unknown flag "--${unknownVerifyFlag}" for hivra verify run. Quote the verification command string, e.g.: hivra verify run "node --test file.test.mjs"`);
        }
        const command = (typeof flags.cmd === "string" && flags.cmd.trim()) || positionals.slice(2).join(" ").trim();
        const res = runAndRecordEvidence({
          cwd: targetCwd,
          command,
          kind: typeof flags.kind === "string" ? flags.kind.trim() : "test_runner",
          claimType: typeof flags.claim === "string" ? flags.claim.trim() : "tests_pass",
          reproPhase: typeof flags.repro === "string" ? flags.repro.trim() : null,
          requirementIds: listVal(flags.req),
          cliDir: stateDir,
          homeDir,
        });
        if (res.ok) {
          recordTrajectoryEvent({ cwd: targetCwd, sessionKey: typeof flags.session === "string" ? flags.session : "cli", event: "verify_pass", cliDir: stateDir, homeDir });
        } else if (res.receipt) {
          recordTrajectoryEvent({ cwd: targetCwd, sessionKey: typeof flags.session === "string" ? flags.session : "cli", event: "verify_fail", errorSignature: res.receipt.execution?.stderrTail || res.failureReason || "fail", cliDir: stateDir, homeDir });
        }
        emit(res, {
          json,
          stdout,
          lines: res.ok
            ? [`PASS     Recorded signed ${res.receipt.kind} receipt ${res.receipt.id} (${res.receipt.buildStamp.headSha}:${res.receipt.buildStamp.dirtyHash})`] 
            : [`FAIL     ${res.error || res.failureReason || "Verification command failed."}`],
        });
        return res.ok ? 0 : 1;
      }
      if (vAction === "import-qa") {
        const receiptPath = positionals[2] || (typeof flags.receipt === "string" ? flags.receipt : "");
        const hmacEnv = typeof flags["hmac-env"] === "string" ? flags["hmac-env"].trim() : "";
        const qaHmacKey = hmacEnv ? process.env[hmacEnv] : undefined;
        if (hmacEnv && !qaHmacKey) throw new Error(`HMAC secret env var "${hmacEnv}" is unset or empty.`);
        const res = importQaReceiptAsEvidence({
          cwd: targetCwd,
          qaReceiptPath: receiptPath ? path.resolve(targetCwd, receiptPath) : "",
          qaHmacKey,
          requireHmac: Boolean(hmacEnv),
          requirementIds: listVal(flags.req),
          cliDir: stateDir,
          homeDir,
        });
        if (res.ok) {
          recordTrajectoryEvent({ cwd: targetCwd, sessionKey: typeof flags.session === "string" ? flags.session : "cli", event: "verify_pass", cliDir: stateDir, homeDir });
        }
        emit(res, {
          json,
          stdout,
          lines: res.ok ? [`IMPORTED QA evidence kinds: ${res.importedKinds.join(", ")}`] : [`FAIL     ${res.error}`],
        });
        return res.ok ? 0 : 1;
      }
      if (vAction === "protected-register") {
        const sourceDir = positionals[2] || (typeof flags.dir === "string" ? flags.dir : "");
        const command = typeof flags.cmd === "string" ? flags.cmd : positionals.slice(3).join(" ");
        const res = registerProtectedSuite({ cwd: targetCwd, sourceDir: sourceDir ? path.resolve(targetCwd, sourceDir) : "", command, cliDir: stateDir, homeDir });
        emit(res, {
          json,
          stdout,
          lines: [`LOCKED   Registered protected suite (${res.fileCount} file(s)) -> ${res.suiteDir}`],
        });
        return 0;
      }
      if (vAction === "protected") {
        const res = runProtectedSuite({ cwd: targetCwd, requirementIds: listVal(flags.req), cliDir: stateDir, homeDir });
        if (res.ok) {
          recordTrajectoryEvent({ cwd: targetCwd, sessionKey: typeof flags.session === "string" ? flags.session : "cli", event: "verify_pass", cliDir: stateDir, homeDir });
        }
        emit(res, {
          json,
          stdout,
          lines: res.ok ? [`PASS     Protected suite passed (receipt=${res.receipt.id})`] : [`FAIL     ${res.error || `Protected suite exited ${res.exitCode}`}`],
        });
        return res.ok ? 0 : 1;
      }
      if (vAction === "mutate") {
        const testCommand = (typeof flags.cmd === "string" && flags.cmd.trim()) || positionals.slice(2).join(" ").trim();
        const maxMutants = flags["max-mutants"] !== undefined ? Number(flags["max-mutants"]) : 5;
        const res = runDiffMutationProbe({ cwd: targetCwd, testCommand, maxMutants, cliDir: stateDir, homeDir });
        emit(res, {
          json,
          stdout,
          lines: res.ok
            ? [res.skipped ? `SKIPPED  ${res.reason}` : `PASS     Mutation probe caught ${res.caught}/${res.totalMutants} mutants (score=${res.mutationScore})`] 
            : [`FAIL     ${res.error}`],
        });
        return res.ok ? 0 : 1;
      }
      if (vAction === "root-cause") {
        const diagnosis = (typeof flags.reason === "string" && flags.reason.trim()) || positionals.slice(2).join(" ").trim();
        const res = recordTrajectoryEvent({ cwd: targetCwd, sessionKey: typeof flags.session === "string" ? flags.session : "cli", event: "root_cause_ack", diagnosis, cliDir: stateDir, homeDir });
        emit({ ok: true, cleared: true, session: res.session }, { json, stdout, lines: ["CLEARED  Root-cause hold acknowledged; resume with verified fix."] });
        return 0;
      }
      if (vAction === "gate" || vAction === "status") {
        const res = evaluateCompletionGate({
          cwd: targetCwd,
          sessionKey: typeof flags.session === "string" ? flags.session : "cli",
          responseText: typeof flags.response === "string" ? flags.response : "",
          recordViolationsToLedger: !flagBool(flags["dry-run"]),
          cliDir: stateDir,
          homeDir,
        });
        emit(res, {
          json,
          stdout,
          lines: res.authorized
            ? [`AUTHORIZED (${res.status}, risk=${res.riskTier})`] 
            : [`REJECTED (${res.status}, risk=${res.riskTier})`, ...res.reasons.map((r) => `  - ${r}`)],
        });
        return res.authorized ? 0 : 1;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR    ${msg}`] });
      return 1;
    }
    emit({ ok: false, error: `Unknown verify action: ${vAction}` }, { json, stdout, lines: ["Usage: hivra verify <gate|diff|run|import-qa|protected-register|protected|mutate|root-cause>"] });
    return 1;
  }

  if (cmd === "review") {
    const rAction = String(sub || "status").trim().toLowerCase();
    const targetCwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
    const listVal = (v) => (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? [v] : []);
    try {
      if (rAction === "packet") {
        const packet = buildBlindReviewPacket({ cwd: targetCwd, cliDir: stateDir, homeDir });
        if (json) emit(packet, { json: true, stdout });
        else stdout.write(`${packet.markdown}\n`);
        return 0;
      }
      if (rAction === "record") {
        const verdict = typeof flags.verdict === "string" ? flags.verdict : positionals[2] || "";
        const res = recordReviewVerdict({
          cwd: targetCwd,
          verdict,
          reviewerModel: typeof flags.model === "string" ? flags.model : "unknown",
          reviewerId: typeof flags.reviewer === "string" ? flags.reviewer : "blind-reviewer",
          packetId: typeof flags.packet === "string" ? flags.packet : null,
          findings: listVal(flags.finding),
          cliDir: stateDir,
          homeDir,
        });
        emit({ ok: true, ...res }, {
          json,
          stdout,
          lines: [`RECORDED Blind review ${res.review.verdict} (${res.review.id}, model=${res.review.reviewerModel})`],
        });
        return 0;
      }
      if (rAction === "status") {
        const res = getFreshReviewVerdicts({ cwd: targetCwd, cliDir: stateDir, homeDir });
        emit({ ok: true, ...res }, {
          json,
          stdout,
          lines: [
            `REVIEWS  approved=${res.approved.length} rejected=${res.rejected.length} stale=${res.staleCount} (${res.stamp.headSha}:${res.stamp.dirtyHash})`,
          ],
        });
        return 0;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR    ${msg}`] });
      return 1;
    }
    emit({ ok: false, error: `Unknown review action: ${rAction}` }, { json, stdout, lines: ["Usage: hivra review <packet|record|status>"] });
    return 1;
  }

  if (cmd === "ledger") {
    const lAction = String(sub || "list").trim().toLowerCase();
    const targetCwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
    const listVal = (v) => (Array.isArray(v) ? v : typeof v === "string" && v.trim() ? [v] : []);
    try {
      if (lAction === "record") {
        const res = recordFailurePattern({
          cwd: targetCwd,
          category: typeof flags.category === "string" ? flags.category : "other",
          description: (typeof flags.reason === "string" && flags.reason) || positionals.slice(2).join(" ").trim(),
          pathGlobs: listVal(flags.path).length ? listVal(flags.path) : ["**"],
          requiresEvidence: typeof flags.require === "string" ? flags.require : null,
          diffBanPattern: typeof flags.ban === "string" ? flags.ban : null,
          autoEscalateAt: flags.threshold !== undefined ? Number(flags.threshold) : 2,
          homeDir,
        });
        emit({ ok: true, ...res }, {
          json,
          stdout,
          lines: [`RECORDED ${res.entry.patternId} (${res.entry.occurrences}x, active=${res.entry.enforcedRule.active})`],
        });
        return 0;
      }
      if (lAction === "list" || lAction === "rules") {
        const entries = listFailurePatterns({ cwd: targetCwd, activeOnly: lAction === "rules", homeDir });
        emit({ ok: true, entries }, {
          json,
          stdout,
          lines: entries.length === 0
            ? ["No failure patterns recorded for this repo."]
            : entries.map((e) => `[${e.enforcedRule?.active ? "ENFORCED" : "WATCH"}] ${e.category} (${e.occurrences}x on ${e.pathGlobs.join(",")}): ${e.description}`),
        });
        return 0;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      emit({ ok: false, error: msg }, { json, stdout, lines: [`ERROR    ${msg}`] });
      return 1;
    }
    emit({ ok: false, error: `Unknown ledger action: ${lAction}` }, { json, stdout, lines: ["Usage: hivra ledger <record|list|rules>"] });
    return 1;
  }

  if (cmd === "sandbox" || cmd === "sandboxes") {
    return runSandboxCommand({
      positionals,
      flags,
      json,
      stateDir,
      stdout,
      stderr,
      fetchImpl,
      env,
      ...(openBrowserImpl ? { openBrowserImpl } : {}),
    });
  }

  if (cmd === "access") {
    return runAccessCommand({
      positionals,
      flags,
      json,
      stateDir,
      stdout,
      stderr,
      fetchImpl,
      env,
      ...(openBrowserImpl ? { openBrowserImpl } : {}),
    });
  }

  if (cmd === "attestation") {
    return runAttestationCommand({
      positionals,
      flags,
      json,
      stateDir,
      stdout,
      stderr,
      fetchImpl,
      env,
    });
  }

  if (cmd === "design") {
    return runDesignCommand({
      positionals,
      flags,
      json,
      stateDir,
      stdout,
      stderr,
      fetchImpl,
      env,
      sleepImpl,
    });
  }

  if (cmd === "mcp") {
    startMcpStdio({ cliDir: stateDir, homeDir, fetchImpl });
    return 0;
  }

  if (cmd === "mcp-config") {
    const clientName = String(typeof flags.client === "string" ? flags.client : "t3-code").trim().toLowerCase();
    const mcpProfile = parseMcpProfileFlag(flags);
    const entry = defaultMcpServerEntry({ stateDir, profile: mcpProfile });
    let snippet;
    if (clientName === "codex" || clientName === "grok" || clientName === "grok-cli") {
      snippet = `${formatCodexTomlBlock(entry)}\n`;
    } else if (clientName === "opencode") {
      snippet = `${JSON.stringify({
        mcp: {
          hivra: {
            type: "local",
            command: [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])],
            ...(entry.env && Object.keys(entry.env).length > 0 ? { environment: entry.env } : {}),
            enabled: true,
          },
        },
      }, null, 2)}\n`;
    } else {
      snippet = `${JSON.stringify({ mcpServers: { hivra: entry } }, null, 2)}\n`;
    }
    stdout.write(snippet);
    return 0;
  }

  const knownCommands = [
    "login", "setup", "features", "cli", "mesh", "mem", "memory", "checkpoint", "contract", "verify", "review", "ledger", "peer", "move", "cua", "qa", "browser", "sandbox", "sandboxes", "access", "attestation", "design",
    "uninstall", "guide", "doctor", "status", "version", "agents", "host",
    "hosts", "computers", "exec", "files", "jobs", "instances", "services",
    "sync", "tailnet", "previews", "models", "secrets", "fleet", "auth",
    "export", "import", "egress-proxy", "discover", "mcp", "mcp-config", "help",
  ];
  const levenshtein = (a, b) => {
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
    for (let j = 1; j <= n; j += 1) dp[0][j] = j;
    for (let i = 1; i <= m; i += 1) {
      for (let j = 1; j <= n; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    return dp[m][n];
  };
  let best = null;
  let bestDist = 3;
  const typed = String(cmd || "").toLowerCase();
  for (const candidate of knownCommands) {
    const d = levenshtein(typed, candidate);
    if (d < bestDist) {
      bestDist = d;
      best = candidate;
    }
  }
  const hint = best ? ` Did you mean \`hivra ${best}\`?` : "";
  const msg = `Unknown command: ${positionals.join(" ")}.${hint} Run \`hivra help\` for usage.`;
  if (json) {
    stdout.write(`${JSON.stringify({ ok: false, command: cmd, error: msg })}\n`);
  } else {
    stderr.write(`Unknown command: ${positionals.join(" ")}.${hint}\nRun \`hivra help\` for usage.\n`);
  }
  return 2;
}
