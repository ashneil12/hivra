#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  chooseRemoteNonCollidingSubnet,
  formatGpuLabel,
} from "../services/hivra-cli/src/host-bootstrap.mjs";
import {
  assertSafeHubUrl,
  startHostDaemon,
} from "../services/hivra-cli/src/host-daemon.mjs";
import {
  collectLocalCapabilitiesAsync,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DISCOVERY_PORT,
  discoverLanHosts,
  generatePairingCode,
  listLanIpv4Addresses,
  maskPairingCode,
  normalizePlatform,
} from "../services/hivra-cli/src/lan-discovery.mjs";
import { detectTailnetStatusAsync } from "../services/hivra-cli/src/tailnet.mjs";

export const FLEET_HELP_TEXT = [
  "hivra-fleet - Spare-laptop & server Host Mode CLI, LAN discovery, and tailnet diagnostics",
  "",
  "Usage:",
  "  hivra-fleet inspect [--json]                                  (alias: status)",
  "  hivra-fleet tailnet [--json]",
  "  hivra-fleet discover [--timeout <100..10000>] [--port <port>] [--json]",
  "  hivra-fleet pair-code [--json]                                (alias: pairing-code)",
  "  hivra-fleet subnet [plan] [--existing <cidr,...>] [--cidr <cidr,...>] [--json]",
  "  hivra-fleet daemon [--name <label>] [--port <0..65535>] [--discovery-port <0..65535>]",
  "                     [--bind <0.0.0.0>] [--cli-dir <dir>] [--workspace <dir>]",
  "                     [--hub <url> --claim-token-env <VAR>]",
  "                     [--isolation host|docker-subnet] [--egress internet-no-lan|offline]",
  "                     [--no-lan] [--lid-closed|--no-lid-closed] [--json]  (alias: up)",
  "  hivra-fleet --version",
  "  hivra-fleet --help",
  "",
  "Commands:",
  "  inspect    Inspect local CPU, RAM, GPU, Docker, installed tools, LAN IPs, and tailnet state (alias: status)",
  "  tailnet    Detect active Tailscale / CGNAT IPv4 and tailnet DNS status",
  "  discover   Broadcast a LAN discovery probe to find nearby Hivra Host Mode nodes",
  "  pair-code  Generate a cryptographic one-time host pairing code and masked preview (alias: pairing-code)",
  "  subnet     Select a non-colliding Docker agent subnet avoiding local LAN interfaces (supports: subnet plan)",
  "  daemon     Start the local Host Mode daemon (Ctrl+C to stop cleanly; alias: up)",
  "",
  "Outbound NAT-friendly Python connector:",
  "  python3 services/host-connector/hivra_connector.py --help",
  "",
  "Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud",
  "",
].join("\n");

const VALUE_FLAGS = new Set([
  "timeout",
  "port",
  "discovery-port",
  "existing",
  "cidr",
  "name",
  "bind",
  "cli-dir",
  "hub",
  "claim-token-env",
  "workspace",
  "isolation",
  "egress",
]);

const BOOLEAN_FLAGS = new Set(["json", "help", "version", "no-lan", "lid-closed", "no-lid-closed"]);

function readFleetVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return "0.1.0";
}

export function parseFleetArgs(argv) {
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
        throw new Error(`Unknown flag "${token}". Run "hivra-fleet --help" for usage.`);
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
    throw new Error(`Unknown flag "--${key}". Run "hivra-fleet --help" for usage.`);
  }
  return { positionals, flags };
}

function parseIntRange(raw, label, { min = 1, max = 65535 } = {}) {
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

export async function runFleetCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const wantsJson = Array.isArray(argv) && argv.includes("--json");
  let parsed;
  try {
    parsed = parseFleetArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, wantsJson, "parse", message);
    return 2;
  }

  const { positionals, flags } = parsed;
  const rawCmd = positionals[0] || "help";
  const aliasMap = {
    status: "inspect",
    "pairing-code": "pair-code",
    up: "daemon",
  };
  const cmd = aliasMap[rawCmd] || rawCmd;
  const json = Boolean(flags.json);

  if (flags.version || cmd === "version") {
    const version = readFleetVersion();
    writeOut(stdout, json, { ok: true, command: "version", data: { name: "hivra-fleet", version } }, [
      `hivra-fleet v${version}`,
    ]);
    return 0;
  }

  if (flags.help || cmd === "help") {
    stdout.write(FLEET_HELP_TEXT);
    return 0;
  }

  const isSubnetPlan = cmd === "subnet" && positionals.length === 2 && positionals[1] === "plan";
  if (positionals.length > 1 && !isSubnetPlan) {
    writeErr(
      stdout,
      stderr,
      json,
      cmd,
      `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Run "hivra-fleet --help" for usage.`,
    );
    return 2;
  }

  try {
    if (cmd === "inspect") {
      const [capabilities, tailnet] = await Promise.all([
        collectLocalCapabilitiesAsync(),
        detectTailnetStatusAsync(),
      ]);
      const lanAddresses = listLanIpv4Addresses();
      const data = {
        hostname: os.hostname(),
        platform: normalizePlatform(process.platform),
        arch: process.arch,
        lanAddresses,
        tailnet,
        gpuLabel: formatGpuLabel(capabilities.gpu),
        capabilities,
      };
      const lines = [
        `Host: ${data.hostname} (${data.platform}/${data.arch})`,
        `Compute: ${capabilities.cpuCores} CPU cores, ${capabilities.memoryGb} GB RAM, GPU: ${data.gpuLabel}`,
        `Docker: ${capabilities.dockerAvailable ? "available" : "not detected"}`,
        `LAN IPv4: ${lanAddresses.length > 0 ? lanAddresses.join(", ") : "none detected"}`,
        `Tailnet: ${tailnet.active ? `${tailnet.ipv4 || "active"}${tailnet.dnsName ? ` (${tailnet.dnsName})` : ""}` : "inactive"}`,
        `Installed tools: ${Array.isArray(capabilities.installedTools) && capabilities.installedTools.length > 0 ? capabilities.installedTools.join(", ") : "none detected"}`,
      ];
      writeOut(stdout, json, { ok: true, command: "inspect", data }, lines);
      return 0;
    }

    if (cmd === "tailnet") {
      const status = await detectTailnetStatusAsync();
      const lines = status.active
        ? [
            `Tailnet: active`,
            `IPv4: ${status.ipv4 || "unknown"}`,
            ...(status.dnsName ? [`DNS: ${status.dnsName}`] : []),
            ...(status.tailnetName ? [`Network: ${status.tailnetName}`] : []),
          ]
        : ["Tailnet: inactive (no Tailscale interface or daemon detected)"];
      writeOut(stdout, json, { ok: true, command: "tailnet", data: status }, lines);
      return 0;
    }

    if (cmd === "pair-code") {
      const pairingCode = generatePairingCode();
      const masked = maskPairingCode(pairingCode);
      const data = { pairingCode, masked };
      writeOut(
        stdout,
        json,
        { ok: true, command: "pair-code", data },
        [`Pairing code: ${pairingCode}`, `Masked preview: ${masked}`],
      );
      return 0;
    }

    if (cmd === "subnet") {
      const rawExisting = flags.existing !== undefined ? flags.existing : flags.cidr;
      const existingSubnets =
        rawExisting !== undefined
          ? String(rawExisting)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const lanAddresses = listLanIpv4Addresses();
      const subnet = chooseRemoteNonCollidingSubnet({ existingSubnets, lanAddresses });
      const data = { subnet, lanAddresses, existingSubnets };
      writeOut(
        stdout,
        json,
        { ok: true, command: "subnet", data },
        [
          `Selected agent subnet: ${subnet}`,
          `Avoided LAN addresses: ${lanAddresses.length > 0 ? lanAddresses.join(", ") : "none"}`,
        ],
      );
      return 0;
    }

    if (cmd === "discover") {
      const timeoutMs =
        flags.timeout !== undefined
          ? parseIntRange(flags.timeout, "timeout", { min: 100, max: 10_000 })
          : 1500;
      const port =
        flags.port !== undefined
          ? parseIntRange(flags.port, "port", { min: 1, max: 65535 })
          : DEFAULT_DISCOVERY_PORT;
      const hosts = await discoverLanHosts({ timeoutMs, port });
      const data = { port, timeoutMs, count: hosts.length, hosts };
      const lines =
        hosts.length === 0
          ? [`No Hivra hosts discovered on LAN (UDP port ${port}, ${timeoutMs}ms).`]
          : [
              `Discovered ${hosts.length} Hivra host(s):`,
              ...hosts.map(
                (h) =>
                  `  - ${h.name || h.hostname || h.nodeId || "unknown"} (${h.address || "?"}:${h.daemonPort || DEFAULT_DAEMON_PORT})`,
              ),
            ];
      writeOut(stdout, json, { ok: true, command: "discover", data }, lines);
      return 0;
    }

    if (cmd === "daemon") {
      const daemonPort =
        flags.port !== undefined
          ? parseIntRange(flags.port, "port", { min: 0, max: 65535 })
          : DEFAULT_DAEMON_PORT;
      const discoveryPort =
        flags["discovery-port"] !== undefined
          ? parseIntRange(flags["discovery-port"], "discovery-port", { min: 0, max: 65535 })
          : DEFAULT_DISCOVERY_PORT;
      const bindHost = flags.bind !== undefined ? String(flags.bind) : "0.0.0.0";
      const agentIsolationMode = flags.isolation !== undefined ? String(flags.isolation) : "host";
      if (agentIsolationMode !== "host" && agentIsolationMode !== "docker-subnet") {
        throw new Error(`Invalid --isolation "${agentIsolationMode}". Use "host" or "docker-subnet".`);
      }
      const agentEgressPolicy = flags.egress !== undefined ? String(flags.egress) : "internet-no-lan";
      if (agentEgressPolicy !== "internet-no-lan" && agentEgressPolicy !== "offline") {
        throw new Error(`Invalid --egress "${agentEgressPolicy}". Use "internet-no-lan" or "offline".`);
      }
      const hubUrl =
        flags.hub !== undefined ? assertSafeHubUrl(String(flags.hub), { allowCustomHttps: true }) : "";
      let claimToken = "";
      if (flags["claim-token-env"] !== undefined) {
        const envName = String(flags["claim-token-env"]);
        if (!/^[A-Z_][A-Z0-9_]*$/.test(envName)) {
          throw new Error(`Invalid --claim-token-env "${envName}": expected an uppercase env variable name.`);
        }
        claimToken = String(env?.[envName] || "").trim();
        if (!claimToken) {
          throw new Error(`Environment variable "${envName}" is not set or empty.`);
        }
      }
      if (claimToken && !hubUrl) {
        throw new Error(`--claim-token-env requires --hub <url>.`);
      }

      const daemon = await startHostDaemon({
        cliDir: flags["cli-dir"] !== undefined ? String(flags["cli-dir"]) : undefined,
        name: flags.name !== undefined ? String(flags.name) : undefined,
        daemonPort,
        discoveryPort,
        bindHost,
        lanDiscoverable: !flags["no-lan"],
        lidClosed: !flags["no-lid-closed"],
        workspaceRoot: flags.workspace !== undefined ? String(flags.workspace) : "",
        agentIsolationMode,
        agentEgressPolicy,
        hubUrl,
        claimToken,
      });

      const livePairingCode = typeof daemon.getPairingCode === "function" ? daemon.getPairingCode() : "";
      const info = {
        nodeId: daemon.nodeId || null,
        name: daemon.name || os.hostname(),
        bindHost,
        daemonPort: daemon.daemonPort ?? daemonPort,
        discoveryPort: daemon.discoveryPort ?? discoveryPort,
        lanDiscoverable: !flags["no-lan"],
        pairingCodeMasked: maskPairingCode(livePairingCode),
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
            .then(() => (typeof daemon.stop === "function" ? daemon.stop({ restorePower: false }) : undefined))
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
            `Hivra Fleet daemon running for "${info.name}" (${info.nodeId || "local"})`,
            `  HTTP API:    http://${bindHost}:${info.daemonPort}`,
            `  LAN beacons: ${info.lanDiscoverable ? `enabled (UDP ${info.discoveryPort})` : "disabled"}`,
            `  Pair code:   ${livePairingCode || info.pairingCodeMasked}`,
            `Press Ctrl+C to stop.`,
          ],
        );
      } catch (writeErr) {
        cleanupShutdownListeners();
        await Promise.resolve()
          .then(() => (typeof daemon.stop === "function" ? daemon.stop({ restorePower: false }) : undefined))
          .catch(() => {});
        throw writeErr;
      }

      await waitForShutdown;
      return 0;
    }

    writeErr(stdout, stderr, json, cmd, `Unknown command "${cmd}". Run "hivra-fleet --help" for usage.`);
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
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") {
      if (process.exitCode == null) process.exitCode = 0;
      return;
    }
    throw err;
  });
  process.stderr.on("error", (err) => {
    if (err?.code === "EPIPE") return;
    throw err;
  });
  runFleetCli(process.argv.slice(2))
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
