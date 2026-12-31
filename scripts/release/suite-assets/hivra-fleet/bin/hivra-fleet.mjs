#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  attachEpipeHandlers,
  createHelpResolver,
  formatActionableError,
  formatRootHelp,
  hasJsonFlagBeforeDashDash,
  OSS_CLOUD_FOOTER,
  parseIpv4CidrList,
} from "../services/hivra-cli/src/cli-ergonomics.mjs";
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

const FLEET_HELP_RESOLVER = createHelpResolver({
  bin: "hivra-fleet",
  aliases: {
    status: "inspect",
    "pairing-code": "pair-code",
    up: "daemon",
  },
  rootHelp: formatRootHelp({
    title: "hivra-fleet - Spare-laptop & server Host Mode CLI, LAN discovery, and tailnet diagnostics",
    usage: [
      "hivra-fleet inspect [--json]                                  (alias: status)",
      "hivra-fleet tailnet [--json]",
      "hivra-fleet discover [--timeout <100..10000>] [--port <port>] [--json]",
      "hivra-fleet pair-code [--json]                                (alias: pairing-code)",
      "hivra-fleet subnet [plan] [--existing <cidr,...>] [--cidr <cidr,...>] [--json]",
      "hivra-fleet daemon [--name <label>] [--port <0..65535>] [--discovery-port <0..65535>] [--dry-run] [--json]  (alias: up)",
      "hivra-fleet <command> --help",
      "hivra-fleet --version [--json]",
    ],
    commands: [
      ["inspect", "Inspect local CPU, RAM, GPU, Docker, installed tools, LAN IPs, and tailnet state (alias: status)"],
      ["tailnet", "Detect active Tailscale / CGNAT IPv4 and tailnet DNS status"],
      ["discover", "Broadcast a LAN discovery probe to find nearby Hivra Host Mode nodes"],
      ["pair-code", "Generate a cryptographic one-time host pairing code and masked preview (alias: pairing-code)"],
      ["subnet", "Select a non-colliding Docker agent subnet avoiding local LAN interfaces (supports: subnet plan)"],
      ["daemon", "Start the local Host Mode daemon (Ctrl+C to stop cleanly; alias: up)"],
    ],
    examples: [
      "hivra-fleet inspect --json",
      "hivra-fleet subnet plan --existing 192.168.1.0/24 --json",
      "hivra-fleet daemon --name studio-node --no-lan --dry-run --json",
    ],
    notes: [
      "Outbound NAT-friendly Python connector:",
      "  python3 services/host-connector/hivra_connector.py --help",
    ],
    footer: OSS_CLOUD_FOOTER,
  }),
  subcommands: {
    inspect: {
      summary: "Inspect local CPU, RAM, GPU, Docker, installed tools, LAN IPs, and tailnet state",
      usage: ["hivra-fleet inspect [--json]", "hivra-fleet status [--json]"],
      options: [["--json", "Emit structured JSON output"]],
      examples: [
        "hivra-fleet inspect",
        "hivra-fleet inspect --json",
        "hivra-fleet status --json",
      ],
    },
    tailnet: {
      summary: "Detect active Tailscale / CGNAT IPv4 and tailnet DNS status",
      usage: ["hivra-fleet tailnet [--json]"],
      options: [["--json", "Emit structured JSON output"]],
      examples: [
        "hivra-fleet tailnet",
        "hivra-fleet tailnet --json",
      ],
    },
    discover: {
      summary: "Broadcast a LAN discovery probe to find nearby Hivra Host Mode nodes",
      usage: ["hivra-fleet discover [--timeout <100..10000>] [--port <1..65535>] [--json]"],
      options: [
        ["--timeout <ms>", "Discovery probe timeout in ms (100..10000, default: 1500)"],
        ["--port <port>", `UDP discovery port (1..65535, default: ${DEFAULT_DISCOVERY_PORT})`],
        ["--json", "Emit structured JSON output"],
      ],
      examples: [
        "hivra-fleet discover --timeout 1200",
        "hivra-fleet discover --timeout 1500 --json",
      ],
    },
    "pair-code": {
      summary: "Generate a cryptographic one-time host pairing code and masked preview",
      usage: ["hivra-fleet pair-code [--json]", "hivra-fleet pairing-code [--json]"],
      options: [["--json", "Emit structured JSON output"]],
      examples: [
        "hivra-fleet pair-code",
        "hivra-fleet pair-code --json",
      ],
    },
    subnet: {
      summary: "Select a non-colliding Docker agent subnet avoiding local LAN interfaces",
      usage: ["hivra-fleet subnet [plan] [--existing <cidr,...>] [--cidr <cidr,...>] [--json]"],
      options: [
        ["--existing <cidr,...>", "Comma-separated existing IPv4 CIDRs to avoid (e.g. 192.168.1.0/24,10.0.0.0/24)"],
        ["--cidr <cidr,...>", "Alias for --existing"],
        ["--json", "Emit structured JSON output"],
      ],
      examples: [
        "hivra-fleet subnet plan --json",
        "hivra-fleet subnet plan --existing 192.168.1.0/24 --json",
        "hivra-fleet subnet --existing 10.0.0.0/24,172.16.0.0/16 --json",
      ],
    },
    daemon: {
      summary: "Start the local Host Mode daemon (or preview config with --dry-run)",
      usage: [
        "hivra-fleet daemon [--name <label>] [--port <0..65535>] [--discovery-port <0..65535>]",
        "                   [--bind <0.0.0.0>] [--cli-dir <dir>] [--workspace <dir>]",
        "                   [--hub <url> --claim-token-env <VAR>]",
        "                   [--isolation host|docker-subnet] [--egress internet-no-lan|offline]",
        "                   [--no-lan] [--lid-closed|--no-lid-closed] [--dry-run] [--json]",
      ],
      options: [
        ["--name <label>", "Host label advertised on LAN and hub"],
        ["--port <0..65535>", `HTTP daemon port (0 for ephemeral, default: ${DEFAULT_DAEMON_PORT})`],
        ["--discovery-port <0..65535>", `UDP LAN discovery port (default: ${DEFAULT_DISCOVERY_PORT})`],
        ["--bind <addr>", "Bind interface address (default: 0.0.0.0)"],
        ["--cli-dir <dir>", "Override state directory for PID and host identity"],
        ["--workspace <dir>", "Default workspace root"],
        ["--isolation <mode>", "Agent isolation mode: host or docker-subnet"],
        ["--egress <policy>", "Egress policy: internet-no-lan or offline"],
        ["--hub <url>", "Hub URL for startup claim (requires --claim-token-env)"],
        ["--claim-token-env <VAR>", "Env var holding one-time claim token"],
        ["--no-lan", "Disable UDP LAN discovery beacons"],
        ["--lid-closed / --no-lid-closed", "Enable or disable lid-closed sleep prevention"],
        ["--dry-run", "Validate configuration and print planned daemon settings without starting"],
        ["--json", "Emit structured JSON output"],
      ],
      examples: [
        "hivra-fleet daemon --name studio-node --bind 127.0.0.1 --port 0 --no-lan --dry-run --json",
        "hivra-fleet daemon --name lab-box --isolation docker-subnet --egress internet-no-lan --json",
      ],
    },
  },
});

export const FLEET_HELP_TEXT = FLEET_HELP_RESOLVER.getRootHelp();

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

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "no-lan",
  "lid-closed",
  "no-lid-closed",
  "dry-run",
]);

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
  const flags = Object.create(null);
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

function parseIntRange(raw, label, { min = 1, max = 65535, example } = {}) {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      formatActionableError(
        `Invalid --${label} "${raw}": expected integer between ${min} and ${max}.`,
        example,
      ),
    );
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(
      formatActionableError(
        `Invalid --${label} "${raw}": expected integer between ${min} and ${max}.`,
        example,
      ),
    );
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
  const wantsJson = hasJsonFlagBeforeDashDash(argv);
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

  const writeHelpText = (text) => {
    const clean = text.endsWith("\n") ? text.slice(0, -1) : text;
    if (json) {
      stdout.write(`${JSON.stringify({ ok: true, help: clean })}\n`);
    } else {
      stdout.write(`${clean}\n`);
    }
  };

  if (flags.help || cmd === "help") {
    if (cmd === "help" && positionals[1]) {
      const subHelp = FLEET_HELP_RESOLVER.getSubcommandHelp(positionals[1]);
      if (!subHelp) {
        writeErr(stdout, stderr, json, "help", `Unknown command "${positionals[1]}". Run "hivra-fleet --help" for usage.`);
        return 2;
      }
      writeHelpText(subHelp);
      return 0;
    }
    if (flags.help && positionals[0] && cmd !== "help") {
      const subHelp = FLEET_HELP_RESOLVER.getSubcommandHelp(positionals[0], positionals[1]);
      if (!subHelp) {
        writeErr(stdout, stderr, json, cmd, `Unknown command "${positionals[0]}". Run "hivra-fleet --help" for usage.`);
        return 2;
      }
      writeHelpText(subHelp);
      return 0;
    }
    writeHelpText(FLEET_HELP_TEXT);
    return 0;
  }

  const isSubnetPlan = cmd === "subnet" && positionals.length === 2 && positionals[1] === "plan";
  if (positionals.length > 1 && !isSubnetPlan) {
    writeErr(
      stdout,
      stderr,
      json,
      cmd,
      `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}. Run "hivra-fleet ${cmd} --help" for usage.`,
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
      if (flags.existing !== undefined && flags.cidr !== undefined) {
        throw new Error(
          formatActionableError(
            "Pass either --existing or --cidr, not both.",
            "hivra-fleet subnet plan --existing 192.168.1.0/24 --json",
          ),
        );
      }
      const flagName = flags.existing !== undefined ? "existing" : "cidr";
      const rawExisting = flags.existing !== undefined ? flags.existing : flags.cidr;
      const existingSubnets =
        rawExisting !== undefined
          ? parseIpv4CidrList(rawExisting, {
              flagName,
              example: "hivra-fleet subnet plan --existing 192.168.1.0/24 --json",
            })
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
          ? parseIntRange(flags.timeout, "timeout", {
              min: 100,
              max: 10_000,
              example: "hivra-fleet discover --timeout 1500 --json",
            })
          : 1500;
      const port =
        flags.port !== undefined
          ? parseIntRange(flags.port, "port", {
              min: 1,
              max: 65535,
              example: `hivra-fleet discover --port ${DEFAULT_DISCOVERY_PORT} --json`,
            })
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
          ? parseIntRange(flags.port, "port", {
              min: 0,
              max: 65535,
              example: "hivra-fleet daemon --port 41235 --no-lan --json",
            })
          : DEFAULT_DAEMON_PORT;
      const discoveryPort =
        flags["discovery-port"] !== undefined
          ? parseIntRange(flags["discovery-port"], "discovery-port", {
              min: 0,
              max: 65535,
              example: `hivra-fleet daemon --discovery-port ${DEFAULT_DISCOVERY_PORT} --json`,
            })
          : DEFAULT_DISCOVERY_PORT;
      const bindHost = flags.bind !== undefined ? String(flags.bind) : "0.0.0.0";
      const agentIsolationMode = flags.isolation !== undefined ? String(flags.isolation) : "host";
      if (agentIsolationMode !== "host" && agentIsolationMode !== "docker-subnet") {
        throw new Error(
          formatActionableError(
            `Invalid --isolation "${agentIsolationMode}". Use "host" or "docker-subnet".`,
            "hivra-fleet daemon --isolation docker-subnet --no-lan --json",
          ),
        );
      }
      const agentEgressPolicy = flags.egress !== undefined ? String(flags.egress) : "internet-no-lan";
      if (agentEgressPolicy !== "internet-no-lan" && agentEgressPolicy !== "offline") {
        throw new Error(
          formatActionableError(
            `Invalid --egress "${agentEgressPolicy}". Use "internet-no-lan" or "offline".`,
            "hivra-fleet daemon --egress internet-no-lan --no-lan --json",
          ),
        );
      }
      const hubUrl =
        flags.hub !== undefined ? assertSafeHubUrl(String(flags.hub), { allowCustomHttps: true }) : "";
      let claimToken = "";
      if (flags["claim-token-env"] !== undefined) {
        const envName = String(flags["claim-token-env"]);
        if (!/^[A-Z_][A-Z0-9_]*$/.test(envName)) {
          throw new Error(
            formatActionableError(
              `Invalid --claim-token-env "${envName}": expected an uppercase env variable name.`,
              "hivra-fleet daemon --hub https://hivra.cloud --claim-token-env HIVRA_CLAIM_TOKEN",
            ),
          );
        }
        claimToken = String(env?.[envName] || "").trim();
        if (!claimToken) {
          throw new Error(
            formatActionableError(
              `Environment variable "${envName}" is not set or empty.`,
              `export ${envName}=<token> && hivra-fleet daemon --hub https://hivra.cloud --claim-token-env ${envName}`,
            ),
          );
        }
      }
      if (claimToken && !hubUrl) {
        throw new Error(
          formatActionableError(
            `--claim-token-env requires --hub <url>.`,
            "hivra-fleet daemon --hub https://hivra.cloud --claim-token-env HIVRA_CLAIM_TOKEN",
          ),
        );
      }

      if (flags["dry-run"]) {
        const plan = {
          dryRun: true,
          name: flags.name !== undefined ? String(flags.name) : os.hostname(),
          bindHost,
          daemonPort,
          discoveryPort,
          lanDiscoverable: !flags["no-lan"],
          lidClosed: !flags["no-lid-closed"],
          workspaceRoot: flags.workspace !== undefined ? String(flags.workspace) : "",
          agentIsolationMode,
          agentEgressPolicy,
          hubUrl: hubUrl || null,
          claimTokenConfigured: Boolean(claimToken),
        };
        writeOut(
          stdout,
          json,
          { ok: true, command: "daemon", status: "dry-run", data: plan },
          [
            `DRY RUN: Hivra Fleet daemon configuration valid for "${plan.name}"`,
            `  HTTP API:    http://${plan.bindHost}:${plan.daemonPort}`,
            `  LAN beacons: ${plan.lanDiscoverable ? `enabled (UDP ${plan.discoveryPort})` : "disabled"}`,
            `  Isolation:   ${plan.agentIsolationMode} (egress: ${plan.agentEgressPolicy})`,
          ],
        );
        return 0;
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
      } catch (writeError) {
        cleanupShutdownListeners();
        await Promise.resolve()
          .then(() => (typeof daemon.stop === "function" ? daemon.stop({ restorePower: false }) : undefined))
          .catch(() => {});
        throw writeError;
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
  attachEpipeHandlers(process.stdout, process.stderr);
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
