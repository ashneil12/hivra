import { loadCliConfig, loadOrCreateHostIdentity, saveCliConfig } from "./config.mjs";
import { startHostDaemon } from "./host-daemon.mjs";
import { HubClient, loginSelfHost } from "./hub-client.mjs";
import { collectLocalCapabilities, DEFAULT_DAEMON_PORT, DEFAULT_DISCOVERY_PORT, discoverLanHosts } from "./lan-discovery.mjs";
import { startMcpStdio } from "./mcp-server.mjs";
import { planPowerPolicy, restorePowerPolicy } from "./power-policy.mjs";

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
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
    "Hivra CLI — control plane hub, spare-laptop Host Mode, LAN discovery, and MCP server.",
    "",
    "Commands:",
    "  hivra login --url <url> --email <email> [--password-env <VAR> | --token <TOKEN>]",
    "  hivra status [--json]",
    "  hivra discover [--timeout <ms>] [--json]",
    "  hivra host enable [--name <name>] [--lid-closed] [--hub <url> --claim-token <hvc_...>] [--dry-run] [--json]   (alias: hivra join)",
    "  hivra host disable [--restore-power] [--dry-run] [--json]",
    "  hivra host status [--json]",
    "  hivra hosts list [--json]",
    "  hivra hosts pair <lan-ip> --code <CODE> [--port 41235] [--name <name>] [--json]",
  "  hivra exec <host-name-or-id> <command...> [--cwd <dir>] [--json]",
  "  hivra screen <host-name-or-id> [--json]",
    "  hivra hosts connect-hetzner --name <name> --token-env <VAR> [--json]",
    "  hivra targets list [--json]",
    "  hivra computers list [--json]",
    "  hivra mcp",
    "  hivra mcp-config [--client claude|codex|cursor]",
  ].join("\n");
}

export async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, cliDir } = {}) {
  const { positionals, flags } = parseFlags(argv);
  const json = Boolean(flags.json);
  const stateDir = typeof flags["state-dir"] === "string" ? flags["state-dir"] : cliDir;
  const cmd = positionals[0];
  const sub = positionals[1];

  if (!cmd || cmd === "help" || flags.help) {
    stdout.write(`${helpText()}\n`);
    return 0;
  }

  if (cmd === "login") {
    const url = typeof flags.url === "string" ? flags.url : "";
    if (!url) throw new Error("Missing --url <hub-url>.");
    if (typeof flags.token === "string" && flags.token.trim()) {
      const saved = saveCliConfig({ url, token: flags.token, email: flags.email || null }, stateDir);
      emit({ ok: true, url: saved.config.url, filePath: saved.filePath }, {
        json,
        stdout,
        lines: [`READY  Connected CLI to ${saved.config.url}`],
      });
      return 0;
    }
    const email = typeof flags.email === "string" ? flags.email : "";
    const passwordEnv = typeof flags["password-env"] === "string" ? flags["password-env"] : "HIVRA_OPERATOR_PASSWORD";
    const password = process.env[passwordEnv] || "";
    if (!email || !password) {
      throw new Error(`Provide --email and set ${passwordEnv} (or use --token).`);
    }
    const res = await loginSelfHost({ url, email, password, cliDir: stateDir });
    emit({ ok: true, ...res }, {
      json,
      stdout,
      lines: [`READY  Signed in to ${res.url} as ${res.email}`],
    });
    return 0;
  }

  if (cmd === "status") {
    const cfg = loadCliConfig(stateDir);
    const identity = loadOrCreateHostIdentity({ cliDir: stateDir });
    const client = new HubClient({ cliDir: stateDir });
    let health = null;
    if (cfg.url) {
      try {
        health = await client.health();
      } catch (error) {
        health = { status: "unreachable", error: error instanceof Error ? error.message : String(error) };
      }
    }
    const payload = {
      hub: { url: cfg.url, authenticated: Boolean(cfg.token), email: cfg.email, health },
      localHost: {
        nodeId: identity.nodeId,
        name: identity.name,
        pairedHubUrl: identity.pairedHubUrl,
        capabilities: collectLocalCapabilities(),
      },
    };
    emit(payload, {
      json,
      stdout,
      lines: [
        `Hub      : ${cfg.url || "(not logged in)"} (${health?.status || "unconfigured"})`,
        `Host node: ${identity.name} [${identity.nodeId}]`,
        `Paired   : ${identity.pairedHubUrl || "not paired"}`,
      ],
    });
    return 0;
  }

  if (cmd === "discover") {
    const timeoutMs = Number(flags.timeout || 2000);
    const port = Number(flags.port || DEFAULT_DISCOVERY_PORT);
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

  if (cmd === "join" || (cmd === "host" && sub === "enable")) {
    const lidClosed = flags["lid-closed"] !== "false";
    const dryRun = Boolean(flags["dry-run"]);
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

    const hubUrl = typeof flags.hub === "string" ? flags.hub.trim() : (process.env.HIVRA_HUB_URL || "").trim();
    const claimToken =
      typeof flags["claim-token"] === "string"
        ? flags["claim-token"].trim()
        : (process.env.HIVRA_CLAIM_TOKEN || "").trim();
    const daemon = await startHostDaemon({
      cliDir: stateDir,
      name: typeof flags.name === "string" ? flags.name : undefined,
      discoveryPort: Number(flags["discovery-port"] || DEFAULT_DISCOVERY_PORT),
      daemonPort: Number(flags["daemon-port"] || DEFAULT_DAEMON_PORT),
      lidClosed,
      keepAwake: true,
      applyPower: flags["no-power"] !== true,
      allowRemoteCommands: flags["no-commands"] !== true,
      allowScreenStream: flags["no-screen"] !== true,
      hubUrl,
      claimToken,
    });

    emit(
      {
        running: true,
        nodeId: daemon.nodeId,
        name: daemon.name,
        pairingCode: daemon.getPairingCode(),
        discoveryPort: daemon.discoveryPort,
        daemonPort: daemon.daemonPort,
        capabilities: daemon.capabilities,
      },
      {
        json,
        stdout,
        lines: [
          `READY  Hivra Host Mode active on "${daemon.name}" (${daemon.nodeId})`,
          `Pairing code : ${daemon.getPairingCode()}`,
          `LAN beacon   : udp/${daemon.discoveryPort}  |  Pair HTTP: tcp/${daemon.daemonPort}`,
          `Power policy : ${daemon.powerResult.applied ? daemon.powerResult.plan?.mode : "unchanged"}`,
          ...(daemon.initialClaimResult
            ? [`Paired hub   : ${daemon.initialClaimResult.hubUrl} (outbound HTTPS heartbeats active)`]
            : []),
          "Keep this laptop plugged in — you can close the lid. Press Ctrl-C to stop.",
        ],
      },
    );

    await new Promise((resolve) => {
      const shutdown = async () => {
        await daemon.stop({ restorePower: false });
        resolve();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return 0;
  }

  if (cmd === "host" && sub === "disable") {
    const restored = restorePowerPolicy({ cliDir: stateDir, dryRun: Boolean(flags["dry-run"]) });
    emit({ ok: true, ...restored }, {
      json,
      stdout,
      lines: [restored.dryRun ? "DRY RUN  Would restore power settings." : "READY  Host Mode power settings restored."],
    });
    return 0;
  }

  if (cmd === "host" && sub === "status") {
    const identity = loadOrCreateHostIdentity({ cliDir: stateDir });
    const capabilities = collectLocalCapabilities();
    emit({ nodeId: identity.nodeId, name: identity.name, pairedHubUrl: identity.pairedHubUrl, capabilities }, { json, stdout });
    return 0;
  }

  if (cmd === "hosts" && sub === "list") {
    const client = new HubClient({ cliDir: stateDir });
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
    const client = new HubClient({ cliDir: stateDir });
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
    const client = new HubClient({ cliDir: stateDir });
    const result = await client.connectHetzner({ name, apiToken });
    emit(result, { json, stdout });
    return 0;
  }

  if (cmd === "exec") {
    const targetHost = positionals[1];
    const command = positionals.slice(2).join(" ").trim();
    if (!targetHost || !command) {
      throw new Error("Usage: hivra exec <host-name-or-id> <command...> [--cwd <dir>] [--json]");
    }
    const client = new HubClient({ cliDir: stateDir });
    const res = await client.execOnHost(targetHost, {
      kind: "shell",
      command,
      cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
      timeoutSeconds: Number(flags.timeout || 60),
    });
    if (json) {
      emit(res, { json: true, stdout });
    } else {
      if (res.command?.stdout) stdout.write(res.command.stdout);
      if (res.command?.stderr) stderr.write(res.command.stderr);
    }
    return res.command?.exitCode === 0 ? 0 : 1;
  }

  if (cmd === "screen") {
    const targetHost = positionals[1];
    if (!targetHost) throw new Error("Usage: hivra screen <host-name-or-id> [--json]");
    const client = new HubClient({ cliDir: stateDir });
    const res = await client.execOnHost(targetHost, { kind: "screenshot", timeoutSeconds: 20 });
    emit(res, { json, stdout });
    return res.command?.status === "completed" ? 0 : 1;
  }

  if (cmd === "targets" && sub === "list") {
    const client = new HubClient({ cliDir: stateDir });
    const targets = await client.listTargets();
    emit({ count: targets.length, targets }, { json, stdout });
    return 0;
  }

  if (cmd === "computers" && sub === "list") {
    const client = new HubClient({ cliDir: stateDir });
    const computers = await client.listComputers();
    emit({ count: computers.length, computers }, { json, stdout });
    return 0;
  }

  if (cmd === "mcp") {
    startMcpStdio({ cliDir: stateDir });
    return 0;
  }

  if (cmd === "mcp-config") {
    const clientName = typeof flags.client === "string" ? flags.client : "claude";
    const snippet =
      clientName === "codex"
        ? `[mcp_servers.hivra]\ncommand = "node"\nargs = ["services/hivra-cli/bin/hivra.mjs", "mcp"]\n`
        : `${JSON.stringify({ mcpServers: { hivra: { command: "node", args: ["services/hivra-cli/bin/hivra.mjs", "mcp"] } } }, null, 2)}\n`;
    stdout.write(snippet);
    return 0;
  }

  stderr.write(`Unknown command: ${positionals.join(" ")}\nRun \`hivra help\` for usage.\n`);
  return 1;
}
