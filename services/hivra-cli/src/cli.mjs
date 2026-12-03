import fs from "node:fs";
import { runDoctor } from "./doctor.mjs";
import {
  defaultMcpServerEntry,
  detectCodingAgents,
  installHivraForAgents,
  uninstallHivraForAgents,
} from "./agent-installer.mjs";
import { loadCliConfig, loadOrCreateHostIdentity, saveCliConfig } from "./config.mjs";
import { startHostDaemon } from "./host-daemon.mjs";
import {
  exchangeOneTimeCode,
  HubClient,
  loginSelfHost,
  loginWithBrowser,
} from "./hub-client.mjs";
import { collectLocalCapabilities, DEFAULT_DAEMON_PORT, DEFAULT_DISCOVERY_PORT, discoverLanHosts } from "./lan-discovery.mjs";
import { startMcpStdio } from "./mcp-server.mjs";
import { planPowerPolicy, restorePowerPolicy } from "./power-policy.mjs";
import {
  applyAgentSubnet,
  DEFAULT_AGENT_NETWORK_NAME,
  inspectAgentSubnet,
  pickNonCollidingSubnet,
  planAgentSubnet,
} from "./sandbox-network.mjs";

export function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      if (eqIdx !== -1) {
        const key = body.slice(0, eqIdx);
        flags[key] = body.slice(eqIdx + 1);
      } else {
        const key = body;
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i += 1;
        }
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
    "Hivra CLI — control plane hub, spare-laptop Host Mode, LAN discovery, coding-agent installer, and MCP server.",
    "",
    "Commands:",
    "  hivra login --url <url> [--label <name>] [--no-browser] [--email <email> --password-env <VAR> | --token <TOKEN>]",
    "  hivra agents status [--json]",
    "  hivra agents install [--hub <url> --code <hvx_...>] [--agent t3-code,claude-code,codex,cursor,windsurf,antigravity|all] [--config <path>] [--dry-run] [--json]",
    "  hivra agents uninstall [--agent <id>] [--config <path>] [--dry-run] [--json]",
    "  hivra status [--json]",
    "  hivra doctor [--json]",
    "  hivra discover [--timeout <ms>] [--json]",
    "  hivra host enable [--name <name>] [--lid-closed] [--hub <url> --claim-token <hvc_...>] [--dry-run] [--json]   (alias: hivra join)",
    "  hivra host disable [--restore-power] [--dry-run] [--json]",
    "  hivra host status [--json]",
    "  hivra host subnet <plan|apply|status> [--cidr 10.240.42.0/24] [--egress internet-no-lan|offline|lan-allowed] [--json]",
    "  hivra hosts list [--json]",
    "  hivra hosts pair <lan-ip> --code <CODE> [--port 41235] [--name <name>] [--json]",
    "  hivra exec <host-name-or-id> <command...> [--cwd <dir>] [--json]",
    "  hivra exec --computer <cloud-computer-name-or-id> <command...> [--json]",
    "  hivra screen <host-name-or-id> [--json]",
    "  hivra files read <host-name-or-id> <remote-path> [--out <local-file>] [--json]",
    "  hivra files write <host-name-or-id> <local-file> <remote-path> [--json]",
    "  hivra jobs start <host-name-or-id> <command...> [--cwd <dir>] [--env-from VAR1,VAR2] [--json]",
    "  hivra jobs list|logs|kill <host-name-or-id> [job-id] [--tail 200] [--json]",
    "  hivra services [list] <host-name-or-id> [--json]",
    "  hivra auth keys|revoke <key-id> [--json]",
    "  hivra hosts connect-hetzner --name <name> --token-env <VAR> [--json]",
    "  hivra targets list [--json]",
    "  hivra computers list [--json]",
    "  hivra computers launch --name <name> [--type linux-terminal] [--cpu 2] [--ram 4] [--target <id>] [--json]",
    "  hivra computers inspect <name-or-id> [--json]",
    "  hivra computers start|stop|resize|delete <name-or-id> [--cpu <n>] [--ram <gb>] [--json]",
    "  hivra mcp",
    "  hivra mcp-config [--client t3-code|claude|codex|cursor|windsurf|antigravity]",
  ].join("\n");
}

function parseAgentList(flagValue) {
  if (typeof flagValue !== "string" || !flagValue.trim()) return null;
  return flagValue
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function runCli(
  argv,
  { stdout = process.stdout, stderr = process.stderr, cliDir, homeDir, fetchImpl = globalThis.fetch } = {},
) {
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
    const url = typeof flags.url === "string" ? flags.url : "https://hivra.cloud";
    if (typeof flags.token === "string" && flags.token.trim()) {
      const saved = saveCliConfig({ url, token: flags.token, email: flags.email || null }, stateDir);
      emit({ ok: true, url: saved.config.url, filePath: saved.filePath }, {
        json,
        stdout,
        lines: [`READY  Connected CLI to ${saved.config.url}`],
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
      emit({ ok: true, ...res }, {
        json,
        stdout,
        lines: [`READY  Connected CLI to ${res.url} (${res.label})`],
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
      emit({ ok: true, ...res }, {
        json,
        stdout,
        lines: [`READY  Signed in to ${res.url} as ${res.email}`],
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
    emit({ ok: true, ...res }, {
      json,
      stdout,
      lines: [`READY  Connected CLI to ${res.url} (${res.label})`],
    });
    return 0;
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

    if (action === "install") {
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

      const result = installHivraForAgents({
        agents: parseAgentList(flags.agent),
        customConfigPath: typeof flags.config === "string" ? flags.config : null,
        homeDir,
        stateDir,
        dryRun: Boolean(flags["dry-run"]),
      });
      const payload = { ...result, ...(authResult ? { auth: authResult } : {}) };
      emit(payload, {
        json,
        stdout,
        lines: [
          ...(authResult ? [`READY  Authenticated with ${authResult.url}`] : []),
          ...(result.installed.length > 0
            ? result.installed.map((item) => `READY  Wired Hivra MCP into ${item.name} -> ${item.configPath}`)
            : ["No installed coding agents detected. Pass --agent t3-code,claude-code,cursor or --config <path>."]),
          `Skill  ${result.universalSkillPath}`,
        ],
      });
      return result.ok ? 0 : 1;
    }

    if (action === "uninstall") {
      const result = uninstallHivraForAgents({
        agents: parseAgentList(flags.agent),
        customConfigPath: typeof flags.config === "string" ? flags.config : null,
        homeDir,
        dryRun: Boolean(flags["dry-run"]),
      });
      emit(result, {
        json,
        stdout,
        lines:
          result.removed.length > 0
            ? result.removed.map((item) => `REMOVED  ${item.name} (${item.configPath})`)
            : ["No Hivra MCP entries found to remove."],
      });
      return 0;
    }

    throw new Error("Usage: hivra agents <status|install|uninstall>");
  }

  if (cmd === "status") {
    const cfg = loadCliConfig(stateDir);
    const identity = loadOrCreateHostIdentity({ cliDir: stateDir });
    const client = new HubClient({ cliDir: stateDir, fetchImpl });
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
      lanDiscoverable: flags["lan"] !== "false",
      agentIsolationMode: flags.isolation === "docker-subnet" ? "docker-subnet" : "host",
      ...(typeof flags.subnet === "string" ? { agentSubnetCidr: flags.subnet } : {}),
      ...(typeof flags.egress === "string" ? { agentEgressPolicy: flags.egress } : {}),
      ...(typeof flags.workspace === "string" ? { workspaceRoot: flags.workspace } : {}),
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
    const capabilities = collectLocalCapabilities();
    emit({ nodeId: identity.nodeId, name: identity.name, pairedHubUrl: identity.pairedHubUrl, capabilities }, { json, stdout });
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
      const command = positionals.slice(1).join(" ").trim();
      if (!command) {
        throw new Error("Usage: hivra exec --computer <cloud-computer-name-or-id> <command...> [--json]");
      }
      const res = await client.execOnCloudComputer(flags.computer.trim(), { command });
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
      throw new Error("Usage: hivra exec <host-name-or-id> <command...> [--cwd <dir>] [--json]");
    }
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
        throw new Error("Usage: hivra jobs start <host-name-or-id> <command...> [--cwd <dir>] [--env-from VAR1,VAR2]");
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
    const report = await runDoctor({ cliDir: stateDir, fetchImpl });
    if (json) {
      emit(report, { json: true, stdout });
    } else {
      stdout.write(`Hivra Doctor: ${report.summary.passed} pass, ${report.summary.warned} warn, ${report.summary.failed} fail\n`);
      for (const c of report.checks) {
        const icon = c.status === "pass" ? "[PASS]" : c.status === "warn" ? "[WARN]" : "[FAIL]";
        stdout.write(`${icon} ${c.name}: ${c.detail}\n`);
        if (c.fix) stdout.write(`       Fix: ${c.fix}\n`);
      }
    }
    return report.ok ? 0 : 1;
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
      if (!name) throw new Error("Usage: hivra computers launch --name <name> [--type linux-terminal] [--cpu 2] [--ram 4] [--target <id>]");
      const res = await client.launchCloudComputer({
        name,
        type: typeof flags.type === "string" ? flags.type : "linux-terminal",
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
      if (!target) throw new Error(`Usage: hivra computers ${sub} <name-or-id>`);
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

  if (cmd === "mcp") {
    startMcpStdio({ cliDir: stateDir, fetchImpl });
    return 0;
  }

  if (cmd === "mcp-config") {
    const clientName = typeof flags.client === "string" ? flags.client : "t3-code";
    const entry = defaultMcpServerEntry({ stateDir });
    const snippet =
      clientName === "codex"
        ? `[mcp_servers.hivra]\ncommand = "${entry.command}"\nargs = [${entry.args.map((a) => `"${a}"`).join(", ")}]\n`
        : `${JSON.stringify({ mcpServers: { hivra: entry } }, null, 2)}\n`;
    stdout.write(snippet);
    return 0;
  }

  stderr.write(`Unknown command: ${positionals.join(" ")}\nRun \`hivra help\` for usage.\n`);
  return 1;
}
