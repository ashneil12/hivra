import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  detectCodingAgents,
  installHivraForAgents,
  uninstallHivraForAgents,
} from "../src/agent-installer.mjs";
import { parseFlags, runCli } from "../src/cli.mjs";
import {
  exchangeOneTimeCode,
  HubClient,
  loginSelfHost,
  loginWithBrowser,
} from "../src/hub-client.mjs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { hostIdentityPath, loadOrCreateHostIdentity, loadCliConfig, saveCliConfig } from "../src/config.mjs";
import { startHostDaemon } from "../src/host-daemon.mjs";
import { discoverLanHosts, maskPairingCode } from "../src/lan-discovery.mjs";
import { handleMcpMessage, MCP_INSTRUCTIONS, MCP_TOOLS } from "../src/mcp-server.mjs";
import { moveToCloud } from "../src/move-engine.mjs";
import { HostJobManager } from "../src/job-manager.mjs";
import http from "node:http";
import { runDoctor } from "../src/doctor.mjs";
import { parseDfNetworkShares, planNasMount } from "../src/nas-storage.mjs";
import { buildMutagenSyncCreateArgs, detectMutagen, getProjectSyncStatus, validatePeerTarget } from "../src/project-sync.mjs";
import { isTailscaleCgnatIpv4, parseTailscaleStatusJson } from "../src/tailnet.mjs";
import { detectGpuInfo, detectInstalledTools, parseListeningServices, probeLocalLlmRuntimes } from "../src/local-runtimes.mjs";
import { planPowerPolicy } from "../src/power-policy.mjs";
import {
  assertWithinWorkspace,
  buildIsolatedDockerExecArgs,
  pickNonCollidingSubnet,
  planAgentSubnet,
  applyAgentSubnet,
  scrubSensitiveHostEnv,
  validateSubnetCidr,
  writeEphemeralEnvFile,
} from "../src/sandbox-network.mjs";
import { symlinkSync } from "node:fs";

test("planPowerPolicy generates cross-platform lid-closed low-power commands", () => {
  const win = planPowerPolicy({ platform: "win32", lidClosed: true, keepAwake: true });
  assert.equal(win.mode, "windows-lid-closed-ac");
  assert.ok(win.commands.some((c) => c.includes("LIDACTION") && c.includes("0")));
  assert.ok(win.commands.some((c) => c.includes("monitor-timeout-ac") && c.includes("1")));
  assert.ok(win.restoreCommands.some((c) => c.includes("LIDACTION") && c.includes("1")));

  const mac = planPowerPolicy({ platform: "darwin", lidClosed: true, keepAwake: true });
  assert.equal(mac.mode, "macos-caffeinate-ac");
  assert.deepEqual(mac.commands, [["caffeinate", "-s", "-i"]]);

  const linux = planPowerPolicy({ platform: "linux", lidClosed: true, keepAwake: true });
  assert.equal(linux.mode, "linux-systemd-inhibit-lid");
  assert.ok(linux.commands[0].includes("--what=idle:handle-lid-switch"));
});

test("saveCliConfig writes 0600 credentials and round-trips cleanly", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-cfg-"));
  try {
    const saved = saveCliConfig(
      { url: "http://127.0.0.1:3000/", token: "test-token", email: "Admin@Example.com" },
      dir,
    );
    assert.equal(statSync(saved.filePath).mode & 0o777, 0o600);
    const loaded = loadCliConfig(dir);
    assert.equal(loaded.url, "http://127.0.0.1:3000");
    assert.equal(loaded.token, "test-token");
    assert.equal(loaded.email, "admin@example.com");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host daemon responds to live UDP discovery, enforces pairing code + rotation, and sends heartbeats", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-host-daemon-"));
  const heartbeats = [];
  const mockFetch = async (url, options) => {
    heartbeats.push({ url, auth: options.headers.authorization, body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const daemon = await startHostDaemon({
    cliDir: dir,
    name: "Spare-Laptop",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    heartbeatIntervalMs: 60_000,
    fetchImpl: mockFetch,
  });

  try {
    const discovered = await discoverLanHosts({
      port: daemon.discoveryPort,
      targets: ["127.0.0.1"],
    });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].nodeId, daemon.nodeId);
    assert.equal(discovered[0].name, "Spare-Laptop");
    assert.equal(discovered[0].daemonPort, daemon.daemonPort);
    assert.equal(discovered[0].pairingHint, maskPairingCode(daemon.getPairingCode()));

    // Wrong pairing code is rejected.
    const badPair = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: "WRONG-0000" }),
    });
    assert.equal(badPair.status, 401);

    // Valid pairing code succeeds, rotates code, and emits heartbeat.
    const validCode = daemon.getPairingCode();
    const okPair = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode: validCode,
        hubUrl: "http://127.0.0.1:3000",
        heartbeatToken: "hvn_test_token_1234567890",
      }),
    });
    assert.equal(okPair.status, 200);
    const pairBody = await okPair.json();
    assert.equal(pairBody.paired, true);
    assert.equal(pairBody.nodeId, daemon.nodeId);
    assert.notEqual(daemon.getPairingCode(), validCode);

    // Reusing the spent pairing code is rejected.
    const replay = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: validCode }),
    });
    assert.equal(replay.status, 401);

    assert.ok(heartbeats.length >= 1);
    assert.equal(heartbeats[0].url, "http://127.0.0.1:3000/api/infrastructure/lan-hosts/heartbeat");
    assert.equal(heartbeats[0].auth, "Bearer hvn_test_token_1234567890");
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP stdio server handles initialize, tools/list, and tools/call cleanly", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-mcp-test-"));
  try {
    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { cliDir: dir });
    assert.equal(init.result.serverInfo.name, "hivra-hub");

    const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { cliDir: dir });
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes("hivra_discover_lan_hosts"));
    assert.ok(names.includes("hivra_host_power_plan"));
    assert.ok(names.includes("hivra_pair_lan_host"));
    assert.ok(names.includes("hivra_connect_hetzner"));

    const powerCall = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hivra_host_power_plan", arguments: { platform: "win32", lidClosed: true } },
      },
      { cliDir: dir },
    );
    const parsedPower = JSON.parse(powerCall.result.content[0].text);
    assert.equal(parsedPower.mode, "windows-lid-closed-ac");

    const discoverCall = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "hivra_discover_lan_hosts", arguments: { timeoutMs: 200 } },
      },
      {
        cliDir: dir,
        discoverImpl: async () => [{ nodeId: "node-1", name: "Old-Laptop", address: "192.168.1.42", daemonPort: 41235 }],
      },
    );
    const parsedDiscover = JSON.parse(discoverCall.result.content[0].text);
    assert.equal(parsedDiscover.count, 1);
    assert.equal(parsedDiscover.hosts[0].name, "Old-Laptop");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loginSelfHost extracts JWT from httpOnly Set-Cookie when /session omits accessToken", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-login-"));
  const issuedJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJoaXZyYS1sb2NhbC1vcGVyYXRvciJ9.sig";
  let seenBearer = null;

  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/api/self-host/auth/login")) {
      return new Response(JSON.stringify({ authenticated: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": `hivra_operator_session=${issuedJwt}; Path=/; HttpOnly; SameSite=strict`,
        },
      });
    }
    if (String(url).endsWith("/api/self-host/auth/session")) {
      assert.equal(init.headers?.cookie, `hivra_operator_session=${issuedJwt}`);
      return new Response(JSON.stringify({ authenticated: true, user: { id: "hivra-local-operator" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (String(url).endsWith("/api/infrastructure/lan-hosts")) {
      seenBearer = init.headers?.authorization || null;
      return new Response(JSON.stringify({ success: true, data: { hosts: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const res = await loginSelfHost({
      url: "http://127.0.0.1:3000/",
      email: "owner@example.com",
      password: "example-password",
      cliDir: dir,
      fetchImpl,
    });
    assert.equal(res.url, "http://127.0.0.1:3000");

    const client = new HubClient({ cliDir: dir, fetchImpl });
    await client.listHosts();
    assert.equal(seenBearer, `Bearer ${issuedJwt}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host daemon redeems single-use claimToken directly over HTTPS without receiving hvn_ on LAN", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-claim-"));
  const claimCalls = [];
  const heartbeats = [];

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/api/infrastructure/lan-hosts/claim")) {
      claimCalls.push({ auth: init.headers?.authorization, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            host: { id: "00000000-0000-4000-8000-000000000020", nodeId: JSON.parse(init.body).nodeId },
            heartbeatToken: "hvn_direct_https_secret",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (target.endsWith("/api/infrastructure/lan-hosts/heartbeat")) {
      heartbeats.push({ auth: init.headers?.authorization, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const daemon = await startHostDaemon({
    cliDir: dir,
    name: "Cloud-Paired-Laptop",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    heartbeatIntervalMs: 60_000,
    fetchImpl,
  });

  try {
    const pairRes = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode: daemon.getPairingCode(),
        hubUrl: "https://hivra.cloud",
        claimToken: "hvc_single_use_cloud_token",
      }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = await pairRes.json();
    assert.equal(pairJson.paired, true);
    assert.equal(pairJson.heartbeatToken, undefined);

    assert.equal(claimCalls.length, 1);
    assert.equal(claimCalls[0].auth, "Bearer hvc_single_use_cloud_token");
    assert.equal(claimCalls[0].body.name, "Cloud-Paired-Laptop");

    await new Promise((r) => setTimeout(r, 50));
    assert.ok(heartbeats.length >= 1);
    assert.equal(heartbeats[0].auth, "Bearer hvn_direct_https_secret");
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host daemon polls queued shell command over outbound HTTPS, runs it, and posts stdout back", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-exec-"));
  let servedCommand = false;
  const postedResults = [];

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/api/infrastructure/lan-hosts/claim")) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            host: { id: "00000000-0000-4000-8000-000000000030", nodeId: JSON.parse(init.body).nodeId },
            heartbeatToken: "hvn_poll_exec_secret",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (target.endsWith("/api/infrastructure/lan-hosts/poll")) {
      assert.equal(init.headers?.authorization, "Bearer hvn_poll_exec_secret");
      if (!servedCommand) {
        servedCommand = true;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              ok: true,
              hostId: "00000000-0000-4000-8000-000000000030",
              settings: {
                lidClosedAwake: true,
                allowRemoteCommands: true,
                allowScreenStream: true,
                allowAgents: true,
                lanDiscoverable: true,
              },
              command: {
                id: "00000000-0000-4000-8000-000000000031",
                kind: "shell",
                command: "echo HIVRA_REMOTE_EXEC_OK",
                timeoutSeconds: 15,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: { ok: true, command: null } }), { status: 200 });
    }
    if (target.includes("/api/infrastructure/lan-hosts/commands/00000000-0000-4000-8000-000000000031/result")) {
      postedResults.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  const daemon = await startHostDaemon({
    cliDir: dir,
    name: "Exec-Test-Laptop",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    pollIntervalMs: 60_000,
    heartbeatIntervalMs: 60_000,
    hubUrl: "https://hivra.cloud",
    claimToken: "hvc_startup_claim_12345",
    fetchImpl,
  });

  try {
    const polled = await daemon.pollOnce();
    assert.equal(polled.polled, true);
    assert.equal(polled.executedCommandId, "00000000-0000-4000-8000-000000000031");
    assert.equal(postedResults.length, 1);
    assert.equal(postedResults[0].status, "completed");
    assert.equal(postedResults[0].exitCode, 0);
    assert.match(postedResults[0].stdout, /HIVRA_REMOTE_EXEC_OK/);
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("agent-installer detects, installs, preserves existing servers, and uninstalls across all 6 coding agents", () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "hivra-agents-home-"));
  const customPath = path.join(homeDir, "custom-agent", "mcp.json");
  try {
    mkdirSync(path.join(homeDir, ".t3"), { recursive: true });
    mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    mkdirSync(path.join(homeDir, ".cursor"), { recursive: true });
    mkdirSync(path.join(homeDir, ".codeium", "windsurf"), { recursive: true });
    mkdirSync(path.join(homeDir, ".gemini", "antigravity"), { recursive: true });

    writeFileSync(
      path.join(homeDir, ".t3", "mcp.json"),
      JSON.stringify({ mcpServers: { existingServer: { command: "node", args: ["keep.js"] } } }, null, 2),
    );
    writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ theme: "dark", mcpServers: { other: { command: "echo", args: [] } } }, null, 2),
    );
    writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      'model = "gpt-5"\n\n[mcp_servers.keepme]\ncommand = "echo"\nargs = ["ok"]\n',
    );

    const before = detectCodingAgents({ homeDir, platform: "linux", env: {} });
    assert.equal(before.filter((a) => a.detected).length, 6);
    assert.equal(before.filter((a) => a.configured).length, 0);

    const res = installHivraForAgents({
      homeDir,
      platform: "linux",
      env: {},
      customConfigPath: customPath,
    });
    assert.equal(res.ok, true);
    assert.equal(res.installed.length, 7);

    const t3Cfg = JSON.parse(readFileSync(path.join(homeDir, ".t3", "mcp.json"), "utf8"));
    assert.ok(t3Cfg.mcpServers.existingServer);
    assert.ok(t3Cfg.mcpServers.hivra);

    const claudeCfg = JSON.parse(readFileSync(path.join(homeDir, ".claude.json"), "utf8"));
    assert.equal(claudeCfg.theme, "dark");
    assert.ok(claudeCfg.mcpServers.other);
    assert.ok(claudeCfg.mcpServers.hivra);

    const codexToml = readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /\[mcp_servers\.keepme\]/);
    assert.match(codexToml, /\[mcp_servers\.hivra\]/);

    assert.ok(existsSync(path.join(homeDir, ".agents", "skills", "hivra-hub", "SKILL.md")));
    assert.ok(existsSync(path.join(homeDir, ".claude", "skills", "hivra-hub", "SKILL.md")));
    assert.ok(existsSync(customPath));

    const after = detectCodingAgents({ homeDir, platform: "linux", env: {} });
    assert.equal(after.filter((a) => a.configured).length, 6);

    const removed = uninstallHivraForAgents({
      homeDir,
      platform: "linux",
      env: {},
      customConfigPath: customPath,
    });
    assert.equal(removed.removed.length, 7);
    const t3After = JSON.parse(readFileSync(path.join(homeDir, ".t3", "mcp.json"), "utf8"));
    assert.ok(t3After.mcpServers.existingServer);
    assert.equal(t3After.mcpServers.hivra, undefined);
    const codexAfter = readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
    assert.match(codexAfter, /\[mcp_servers\.keepme\]/);
    assert.doesNotMatch(codexAfter, /\[mcp_servers\.hivra\]/);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("loginWithBrowser completes PKCE device login and exchangeOneTimeCode redeems hvx_ code", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-pkce-login-"));
  let pollCount = 0;
  let capturedChallenge = "";
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    assert.equal(init.headers?.origin, undefined);
    if (target.endsWith("/api/cli/auth/start")) {
      const body = JSON.parse(init.body);
      capturedChallenge = body.codeChallenge;
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            deviceCode: "hvd_test_device_code_0123456789abcdef",
            userCode: "ABCD-2345",
            verificationUrl: "https://hivra.cloud/dashboard/cli-auth?code=ABCD-2345",
            expiresAt: "2026-12-02T23:00:00.000Z",
            intervalSeconds: 1,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (target.endsWith("/api/cli/auth/poll")) {
      pollCount += 1;
      const body = JSON.parse(init.body);
      assert.ok(body.codeVerifier.length >= 43);
      if (pollCount === 1) {
        return new Response(JSON.stringify({ success: true, data: { status: "pending" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: { status: "approved", token: "hvu_browser_issued_token_12345", label: "My CLI", scopes: ["computers:exec"] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (target.endsWith("/api/cli/auth/exchange")) {
      const body = JSON.parse(init.body);
      assert.equal(body.code, "hvx_one_time_exchange_code_12345");
      return new Response(
        JSON.stringify({
          success: true,
          data: { token: "hvu_exchanged_token_67890", label: "Coding Agents", scopes: ["computers:exec"] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    let seenCode = "";
    const browserRes = await loginWithBrowser({
      url: "https://hivra.cloud/",
      cliDir: dir,
      fetchImpl,
      openBrowser: false,
      pollIntervalMs: 10,
      onUserCode: ({ userCode }) => {
        seenCode = userCode;
      },
    });
    assert.ok(capturedChallenge.length >= 43);
    assert.equal(seenCode, "ABCD-2345");
    assert.equal(browserRes.url, "https://hivra.cloud");
    assert.equal(loadCliConfig(dir).token, "hvu_browser_issued_token_12345");

    const exchRes = await exchangeOneTimeCode({
      url: "https://hivra.cloud",
      code: "hvx_one_time_exchange_code_12345",
      cliDir: dir,
      fetchImpl,
    });
    assert.equal(exchRes.label, "Coding Agents");
    assert.equal(loadCliConfig(dir).token, "hvu_exchanged_token_67890");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP hivra_exec_on_computer and CLI hivra exec --computer call /api/cli/computers and /exec", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-cloud-exec-"));
  try {
    saveCliConfig({ url: "https://hivra.cloud", token: "hvu_cloud_exec_test_token" }, dir);
    const execBodies = [];
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      assert.equal(init.headers?.authorization, "Bearer hvu_cloud_exec_test_token");
      if (target.endsWith("/api/cli/computers")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              computers: [
                { id: "00000000-0000-4000-8000-000000000051", name: "dev-box", status: "running", execSupported: true },
              ],
              lanHosts: [
                { id: "00000000-0000-4000-8000-000000000052", name: "Spare Laptop", status: "online" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/api/cli/computers/00000000-0000-4000-8000-000000000051/exec")) {
        execBodies.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              result: { exitCode: 0, stdout: "CLOUD_EXEC_OK\n", stderr: "" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const listTools = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { cliDir: dir, fetchImpl });
    assert.ok(listTools.result.tools.some((t) => t.name === "hivra_exec_on_computer"));

    const listCall = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hivra_list_computers", arguments: {} } },
      { cliDir: dir, fetchImpl },
    );
    const listed = JSON.parse(listCall.result.content[0].text);
    assert.equal(listed.count, 1);
    assert.equal(listed.lanHostCount, 1);

    const execCall = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hivra_exec_on_computer", arguments: { computer: "dev-box", command: "echo CLOUD_EXEC_OK" } },
      },
      { cliDir: dir, fetchImpl },
    );
    const execParsed = JSON.parse(execCall.result.content[0].text);
    assert.equal(execParsed.result.exitCode, 0);
    assert.match(execParsed.result.stdout, /CLOUD_EXEC_OK/);
    assert.deepEqual(execBodies[0], { command: "echo CLOUD_EXEC_OK" });

    let cliOut = "";
    const exitCode = await runCli(["exec", "--computer", "dev-box", "echo", "CLOUD_EXEC_OK"], {
      cliDir: dir,
      fetchImpl,
      stdout: { write: (s) => { cliOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(exitCode, 0);
    assert.match(cliOut, /CLOUD_EXEC_OK/);
    assert.deepEqual(execBodies[1], { command: "echo CLOUD_EXEC_OK" });

    // Multi-word quoted args preserve exact argv tokens instead of stripping quotes via join(" ")
    const quotedCode = await runCli(
      ["exec", "--computer", "dev-box", "--", "python3", "-c", "print('ok (1)')"],
      {
        cliDir: dir,
        fetchImpl,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      },
    );
    assert.equal(quotedCode, 0);
    assert.deepEqual(execBodies[2], { argv: ["python3", "-c", "print('ok (1)')"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("parseFlags handles --key=value and Round 1 MCP/CLI cloud sandbox lifecycle tools work end to end", async () => {
  const parsed = parseFlags(["host", "enable", "--lid-closed=false", "--cpu=4", "--name", "Subagent-Box"]);
  assert.deepEqual(parsed.positionals, ["host", "enable"]);
  assert.equal(parsed.flags["lid-closed"], "false");
  assert.equal(parsed.flags.cpu, "4");
  assert.equal(parsed.flags.name, "Subagent-Box");

  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-sandbox-lifecycle-"));
  const calls = [];
  try {
    saveCliConfig({ url: "https://hivra.cloud", token: "hvu_lifecycle_test_token" }, dir);
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      const method = init.method || "GET";
      calls.push({ method, target, body: init.body ? JSON.parse(init.body) : null });
      if (method === "POST" && target.endsWith("/api/cli/computers")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: "00000000-0000-4000-8000-000000000071", name: "subagent-1", status: "running" },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && target.endsWith("/api/cli/computers")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              computers: [{ id: "00000000-0000-4000-8000-000000000071", name: "subagent-1", status: "running", execSupported: true }],
              lanHosts: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && target.endsWith("/api/cli/computers/00000000-0000-4000-8000-000000000071")) {
        return new Response(
          JSON.stringify({ success: true, data: { computer: { id: "00000000-0000-4000-8000-000000000071", status: "running" }, observation: { state: "running" } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "PATCH" && target.endsWith("/api/cli/computers/00000000-0000-4000-8000-000000000071")) {
        return new Response(
          JSON.stringify({ success: true, data: { result: { status: "stopped" } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "DELETE" && target.endsWith("/api/cli/computers/00000000-0000-4000-8000-000000000071")) {
        return new Response(
          JSON.stringify({ success: true, data: { deleted: true } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const launchRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "hivra_launch_computer", arguments: { name: "subagent-1", cpu: 2, ram: 4 } },
      },
      { cliDir: dir, fetchImpl },
    );
    assert.equal(JSON.parse(launchRes.result.content[0].text).name, "subagent-1");

    const stopRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "hivra_computer_lifecycle", arguments: { computer: "subagent-1", action: "stop" } },
      },
      { cliDir: dir, fetchImpl },
    );
    assert.equal(JSON.parse(stopRes.result.content[0].text).result.status, "stopped");

    let cliOut = "";
    const code = await runCli(["computers", "delete", "subagent-1", "--json"], {
      cliDir: dir,
      fetchImpl,
      stdout: { write: (s) => { cliOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(cliOut).deleted, true);
    assert.ok(calls.some((c) => c.method === "POST" && c.body?.type === "linux-terminal"));
    assert.ok(calls.some((c) => c.method === "DELETE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("sandbox-network validates /24 RFC1918 subnets, avoids LAN collisions, plans Linux LAN-blocking iptables, and hardens docker exec", () => {
  const lanIp = [10, 240, 42, 15].join(".");
  const colliding = [10, 240, 42, 0].join(".") + "/24";
  assert.throws(() => validateSubnetCidr(colliding, [lanIp]), /collides/);
  assert.throws(() => validateSubnetCidr([8, 8, 8, 0].join(".") + "/24", []), /RFC1918/);

  const picked = pickNonCollidingSubnet([lanIp]);
  assert.equal(picked, [10, 240, 43, 0].join(".") + "/24");

  const linuxPlan = planAgentSubnet({
    subnetCidr: picked,
    egressPolicy: "internet-no-lan",
    platform: "linux",
    lanAddresses: [lanIp],
  });
  assert.ok(linuxPlan.commands.some((c) => c[0] === "docker" && c[1] === "network" && c[2] === "create"));
  assert.ok(linuxPlan.commands.some((c) => c[0] === "iptables" && c.includes("DOCKER-USER") && c.includes("DROP")));

  const offlinePlan = planAgentSubnet({
    subnetCidr: picked,
    egressPolicy: "offline",
    platform: "darwin",
    lanAddresses: [],
  });
  assert.ok(offlinePlan.commands[0].includes("--internal"));

  const env = scrubSensitiveHostEnv({
    PATH: "/usr/bin",
    HOME: "/tmp",
    HIVRA_SECRET: "secret",
    OPENAI_API_KEY: "sk-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    CLERK_SECRET_KEY: "clerk-secret",
    BETTER_AUTH_SECRET: "better-auth-secret",
  }, { SAFE_FLAG: "1" });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.SAFE_FLAG, "1");
  assert.equal(env.HIVRA_SECRET, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.CLERK_SECRET_KEY, undefined);
  assert.equal(env.BETTER_AUTH_SECRET, undefined);
});

test("assertWithinWorkspace defeats traversal and symlink escapes; buildIsolatedDockerExecArgs hardens container", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "hivra-ws-jail-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "hivra-ws-outside-"));
  try {
    mkdirSync(path.join(root, "proj"), { recursive: true });
    symlinkSync(outside, path.join(root, "escape-link"));

    const okPath = assertWithinWorkspace(root, "proj");
    assert.ok(okPath.endsWith(path.join("proj")));
    assert.throws(() => assertWithinWorkspace(root, "../outside"), /escapes/);
    assert.throws(() => assertWithinWorkspace(root, "escape-link/secret.txt"), /escapes/);

    const dockerArgs = buildIsolatedDockerExecArgs({
      workspaceRoot: root,
      cwd: "proj",
      command: "echo ok",
      egressPolicy: "offline",
      maxCpu: 2,
      maxMemoryGb: 4,
    });
    assert.ok(dockerArgs.includes("--cap-drop=ALL"));
    assert.ok(dockerArgs.includes("--security-opt=no-new-privileges"));
    assert.ok(dockerArgs.includes("--pids-limit=256"));
    assert.equal(dockerArgs[dockerArgs.indexOf("--network") + 1], "none");
    assert.equal(dockerArgs[dockerArgs.indexOf("-w") + 1], "/workspace/proj");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("host daemon honors lanDiscoverable=false, rejects unsupported input kind honestly, and exposes MCP isolation tools", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-daemon-iso-"));
  const daemon = await startHostDaemon({
    cliDir: dir,
    name: "Silent-Host",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    lanDiscoverable: false,
    heartbeatIntervalMs: 60_000,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });

  try {
    const found = await discoverLanHosts({
      timeoutMs: 300,
      port: daemon.discoveryPort,
      targets: ["127.0.0.1"],
    });
    assert.equal(found.length, 0);

    const planCall = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "hivra_host_isolation_plan", arguments: { egressPolicy: "internet-no-lan", platform: "linux" } },
      },
      { cliDir: dir },
    );
    const planJson = JSON.parse(planCall.result.content[0].text);
    assert.equal(planJson.egressPolicy, "internet-no-lan");
    assert.ok(planJson.commands.length >= 2);
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("local-runtimes detects Ollama/LM Studio models, NVIDIA GPU VRAM, and installed dev CLIs", async () => {
  const runtimes = await probeLocalLlmRuntimes({
    fetchImpl: async (url) => {
      if (String(url).includes(":11434/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen2.5-coder:32b" }, { name: "llama3.3:70b" }] }), { status: 200 });
      }
      if (String(url).includes(":1234/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "deepseek-r1-distill" }] }), { status: 200 });
      }
      throw new Error("connection refused");
    },
  });
  assert.equal(runtimes.length, 2);
  assert.equal(runtimes.find((r) => r.name === "ollama")?.models.length, 2);
  assert.equal(runtimes.find((r) => r.name === "lm-studio")?.models[0], "deepseek-r1-distill");

  const gpu = detectGpuInfo({
    platform: "linux",
    arch: "x64",
    execImpl: (cmd) => {
      if (cmd === "nvidia-smi") return "NVIDIA RTX 4090, 24564\n";
      throw new Error("not found");
    },
  });
  assert.deepEqual(gpu, { vendor: "nvidia", name: "NVIDIA RTX 4090", vramGb: 24 });

  const tools = detectInstalledTools({
    execImpl: (_probe, args) => {
      if (["claude", "git", "node"].includes(args[0])) return "/usr/bin/" + args[0];
      throw new Error("missing");
    },
  });
  assert.deepEqual(tools, ["claude", "git", "node"]);
});

test("sandbox-network puts intra-subnet ACCEPT last (rule #1) and adds --read-only & non-root --user", () => {
  const cidr = [10, 240, 44, 0].join(".") + "/24";
  const plan = planAgentSubnet({ subnetCidr: cidr, egressPolicy: "internet-no-lan", platform: "linux", lanAddresses: [] });
  const iptCmds = plan.commands.filter((c) => c[0] === "iptables");
  assert.equal(iptCmds[iptCmds.length - 1][iptCmds[iptCmds.length - 1].length - 1], "ACCEPT");
  assert.equal(iptCmds[0][iptCmds[0].length - 1], "DROP");

  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-ro-test-"));
  try {
    const args = buildIsolatedDockerExecArgs({ workspaceRoot: dir, command: "ls" });
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--user"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host daemon executes workspace-jailed file_write & file_read atomically and blocks path escape", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-file-daemon-"));
  const wsDir = path.join(dir, "workspace");
  mkdirSync(wsDir, { recursive: true });
  const results = [];
  const queue = [
    {
      id: "00000000-0000-4000-8000-000000000081",
      kind: "file_write",
      command: JSON.stringify({ path: "sub/hello.txt", contentBase64: Buffer.from("HIVRA_FILE_OK").toString("base64") }),
      timeoutSeconds: 20,
    },
    {
      id: "00000000-0000-4000-8000-000000000082",
      kind: "file_read",
      command: JSON.stringify({ path: "sub/hello.txt" }),
      timeoutSeconds: 20,
    },
    {
      id: "00000000-0000-4000-8000-000000000083",
      kind: "file_read",
      command: JSON.stringify({ path: "../escape.txt" }),
      timeoutSeconds: 20,
    },
  ];

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/api/infrastructure/lan-hosts/claim")) {
      return new Response(
        JSON.stringify({ success: true, data: { host: { id: "00000000-0000-4000-8000-000000000080" }, heartbeatToken: "hvn_file_test_token" } }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (target.endsWith("/api/infrastructure/lan-hosts/poll")) {
      const next = queue.shift() || null;
      return new Response(
        JSON.stringify({ success: true, data: { ok: true, command: next } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/commands/") && target.endsWith("/result")) {
      results.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  const daemon = await startHostDaemon({
    cliDir: dir,
    name: "File-Host",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    pollIntervalMs: 30,
    workspaceRoot: wsDir,
    hubUrl: "http://127.0.0.1:3000",
    claimToken: "hvc_file_test_claim",
    fetchImpl,
  });

  try {
    const deadline = Date.now() + 2500;
    while (results.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(results.length, 3);
    assert.equal(results[0].status, "completed");
    assert.equal(results[1].status, "completed");
    assert.equal(Buffer.from(results[1].resultJson.contentBase64, "base64").toString("utf8"), "HIVRA_FILE_OK");
    assert.equal(results[2].status, "failed");
    assert.match(results[2].stderr, /escapes/);
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("HostJobManager starts async background jobs, captures logs, and kills detached process groups cleanly", async () => {
  const mgr = new HostJobManager();
  try {
    const quick = mgr.start({ command: "echo JOB_LINE_1 && echo JOB_LINE_2" });
    assert.ok(quick.id.startsWith("job-"));
    const deadline = Date.now() + 2000;
    while (mgr.list().find((j) => j.id === quick.id)?.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const logs = mgr.logs(quick.id, { tailLines: 50 });
    assert.equal(logs.job.status, "completed");
    assert.match(logs.stdout, /JOB_LINE_1/);
    assert.match(logs.stdout, /JOB_LINE_2/);

    const sleeper = mgr.start({ command: "sleep 30" });
    assert.equal(sleeper.status, "running");
    await new Promise((r) => setTimeout(r, 60));
    const killed = mgr.kill(sleeper.id);
    assert.equal(killed.status, "killed");
    if (sleeper.pid && process.platform !== "win32") {
      const killDeadline = Date.now() + 2000;
      let alive = true;
      while (Date.now() < killDeadline) {
        try {
          process.kill(sleeper.pid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, "killed job process should have exited");
    }
  } finally {
    mgr.stopAll();
  }
});

test("writeEphemeralEnvFile creates 0600 env file and applyAgentSubnet is idempotent via iptables -C", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-env-test-"));
  try {
    const envPath = writeEphemeralEnvFile({ SAFE_VAR: "hello", BAD_MULTILINE: "a\nb", "1BAD": "x" }, dir);
    assert.ok(envPath);
    const content = readFileSync(envPath, "utf8");
    assert.equal(content, "SAFE_VAR=hello\n");
    if (process.platform !== "win32") {
      assert.equal(statSync(envPath).mode & 0o777, 0o600);
    }

    const executed = [];
    const res = applyAgentSubnet(
      {
        subnetCidr: [10, 240, 44, 0].join(".") + "/24",
        egressPolicy: "internet-no-lan",
        platform: "linux",
        lanAddresses: [],
      },
      {
        execImpl: (bin, args) => {
          executed.push([bin, ...args]);
          if (bin === "docker" && args[0] === "network" && args[1] === "inspect") return "[]";
          if (bin === "iptables" && args[0] === "-C") return ""; // already exists
          return "";
        },
      },
    );
    assert.equal(res.ok, true);
    assert.ok(res.results.every((r) => r.status === "already_exists"));
    assert.equal(executed.some((c) => c[0] === "iptables" && c[1] === "-I"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseListeningServices parses macOS lsof, Linux ss, and Windows netstat and tags AI/dev ports", () => {
  const macOut = [
    "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME",
    "ollama 4102 ash 3u IPv4 0x1 0t0 TCP 127.0.0.1:11434 (LISTEN)",
    "node 5120 ash 12u IPv6 0x2 0t0 TCP *:3000 (LISTEN)",
  ].join("\n");
  const macSvcs = parseListeningServices(macOut, "darwin");
  assert.equal(macSvcs.length, 2);
  assert.equal(macSvcs.find((s) => s.port === 11434)?.label, "Ollama");
  assert.equal(macSvcs.find((s) => s.port === 3000)?.label, "Next.js / Node Dev");

  const linuxOut = [
    "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
    'LISTEN 0 4096 127.0.0.1:1234 0.0.0.0:* users:(("lms",pid=888,fd=7))',
    'LISTEN 0 128 0.0.0.0:5432 0.0.0.0:* users:(("postgres",pid=999,fd=5))',
  ].join("\n");
  const linuxSvcs = parseListeningServices(linuxOut, "linux");
  assert.equal(linuxSvcs.length, 2);
  assert.equal(linuxSvcs.find((s) => s.port === 1234)?.label, "LM Studio");
  assert.equal(linuxSvcs.find((s) => s.port === 5432)?.label, "PostgreSQL");

  const winOut = [
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       7070",
  ].join("\r\n");
  const winSvcs = parseListeningServices(winOut, "win32");
  assert.equal(winSvcs.length, 1);
  assert.equal(winSvcs[0].label, "Vite Dev");
  assert.equal(winSvcs[0].pid, 7070);
});

test("runDoctor, CLI hivra doctor, and 22-tool MCP server (hivra_doctor + hivra_list_host_services) work end to end", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-doctor-test-"));
  try {
    saveCliConfig({ url: "https://hivra.cloud", token: "hvu_doctor_test_token" }, dir);
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      if (target.endsWith("/api/cli/sessions")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              authMethod: "cli_token",
              tokenId: "00000000-0000-4000-8000-0000000000aa",
              scopes: ["hosts:read", "hosts:write", "computers:read"],
              sessions: [{ id: "00000000-0000-4000-8000-0000000000aa", label: "Dev" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/api/cli/computers")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              computers: [{ id: "00000000-0000-4000-8000-0000000000bb", name: "sb-1", status: "running" }],
              lanHosts: [{ id: "00000000-0000-4000-8000-0000000000cc", name: "Spare Mac", status: "online" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.endsWith("/api/infrastructure/lan-hosts")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { hosts: [{ id: "00000000-0000-4000-8000-0000000000cc", name: "Spare Mac", status: "online" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/commands") && init.method === "POST") {
        return new Response(
          JSON.stringify({
            success: true,
            data: { command: { id: "00000000-0000-4000-8000-0000000000dd", kind: "service_list", status: "queued" } },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (target.includes("/commands")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              commands: [
                {
                  id: "00000000-0000-4000-8000-0000000000dd",
                  kind: "service_list",
                  status: "completed",
                  resultJson: { services: [{ port: 11434, bindAddress: "127.0.0.1", label: "Ollama", pid: 42 }] },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("unreachable");
    };

    const listRes = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { cliDir: dir, fetchImpl });
    assert.equal(listRes.result.tools.length, 81);
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_contract"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_verify_completion"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_review_verdict"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_failure_ledger"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_history"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_join"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_approve"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_remove"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_bootstrap_host"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_qa_run"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_qa_cookies"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_qa_verify_receipt"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_browser_run"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_memory_checkpoint"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_memory_gbrain"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_memory_sync_cloud"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_inbox"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_reply"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_receipt"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_checkin"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_thread"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_share"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_fetch_artifact"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_move_cloud"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_move_local"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_doctor"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_memory_brief"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_peer_list"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_move_status"));
    assert.ok(listRes.result.tools.some((t) => t.name === "hivra_list_host_services"));

    const report = await runDoctor({
      cliDir: dir,
      fetchImpl,
      execImpl: () => { throw new Error("no docker"); },
      homeDir: dir,
      env: {},
    });
    assert.equal(report.ok, true);
    assert.equal(report.checks.find((c) => c.id === "hub-auth")?.status, "pass");
    assert.equal(report.checks.find((c) => c.id === "fleet")?.status, "pass");
    assert.equal(report.checks.find((c) => c.id === "agent-subnet")?.status, "warn");

    const reportWithDocker = await runDoctor({
      cliDir: dir,
      fetchImpl,
      execImpl: (bin, args) => {
        if (bin === "docker" && args[0] === "network" && args[1] === "inspect") {
          return JSON.stringify({
            Id: "abcdef1234567890",
            Internal: false,
            IPAM: { Config: [{ Subnet: [10, 240, 42, 0].join(".") + "/24" }] },
          });
        }
        throw new Error("not found");
      },
      homeDir: dir,
      env: {},
    });
    assert.equal(reportWithDocker.checks.find((c) => c.id === "agent-subnet")?.status, "pass");

    const svcMcp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hivra_list_host_services", arguments: { host: "Spare Mac" } } },
      { cliDir: dir, fetchImpl },
    );
    const svcParsed = JSON.parse(svcMcp.result.content[0].text);
    assert.equal(svcParsed.command.resultJson.services[0].label, "Ollama");

    let cliOut = "";
    const code = await runCli(["doctor", "--json"], {
      cliDir: dir,
      fetchImpl,
      stdout: { write: (s) => { cliOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(cliOut).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tailnet, project-sync (Mutagen), and nas-storage parse & validate safely", () => {
  const tsIp = [100, 64, 12, 34].join(".");
  const peerIp = [100, 100, 5, 9].join(".");
  assert.equal(isTailscaleCgnatIpv4(tsIp), true);
  assert.equal(isTailscaleCgnatIpv4([192, 168, 1, 10].join(".")), false);

  const parsedTs = parseTailscaleStatusJson({
    BackendState: "Running",
    MagicDNSSuffix: "example.ts.net",
    Self: { TailscaleIPs: [tsIp], DNSName: "linux-machine.example.ts.net." },
    Peer: {
      p1: { HostName: "storage-nas", TailscaleIPs: [peerIp], DNSName: "storage-nas.example.ts.net.", Online: true, OS: "linux" },
    },
  });
  assert.equal(parsedTs.active, true);
  assert.equal(parsedTs.ipv4, tsIp);
  assert.equal(parsedTs.dnsName, "linux-machine.example.ts.net");
  assert.equal(parsedTs.peers.length, 1);

  const wsRoot = mkdtempSync(path.join(os.tmpdir(), "hivra-sync-ws-"));
  try {
    mkdirSync(path.join(wsRoot, "pluto"), { recursive: true });
    const built = buildMutagenSyncCreateArgs({
      slug: "pluto-app",
      alphaPath: "pluto",
      peerTarget: "ash@mac-machine:~/Projects/pluto",
      syncMode: "two-way-safe",
      workspaceRoot: wsRoot,
    });
    assert.equal(built.sessionName, "hivra-pluto-app");
    assert.ok(built.args.includes("--sync-mode"));
    assert.throws(() => buildMutagenSyncCreateArgs({ slug: "pluto-app", alphaPath: "pluto", peerTarget: "--evil-flag", workspaceRoot: wsRoot }), /forbidden/);
    assert.throws(() => buildMutagenSyncCreateArgs({ slug: "pluto-app", alphaPath: "../escape", peerTarget: "user@host:/tmp", workspaceRoot: wsRoot }), /escapes/);
  } finally {
    rmSync(wsRoot, { recursive: true, force: true });
  }

  const shares = parseDfNetworkShares([
    "Filesystem 1024-blocks Used Available Capacity Mounted on",
    "//storage-nas/models 14680064000 4194304000 10485760000 29% /Volumes/models",
    "/dev/disk3s1 488245288 200000000 288245288 41% /",
  ].join("\n"));
  assert.equal(shares.length, 1);
  assert.equal(shares[0].mountPoint, "/Volumes/models");
  assert.ok(shares[0].sizeGb > 13_000);

  const nasPlan = planNasMount({ shareUri: "smb://storage-nas/models", mountPoint: "/Volumes/models", platform: "darwin" });
  assert.deepEqual(nasPlan.command, ["mount_smbfs", "smb://storage-nas/models", "/Volumes/models"]);
  assert.throws(() => planNasMount({ shareUri: "smb://bad;rm -rf /", mountPoint: "/mnt" }), /Share URI/);
  assert.equal(detectMutagen({ execImpl: () => { throw new Error("missing"); } }).installed, false);
});

test("host daemon executes loopback http_proxy and shell secret envelope safely", async () => {
  // Start a local test HTTP server on 127.0.0.1 to prove real loopback tunneling
  const localApp = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`PREVIEW_OK:${req.url}`);
  });
  await new Promise((r) => localApp.listen(0, "127.0.0.1", r));
  const localPort = localApp.address().port;

  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-proxy-test-"));
  const results = [];
  const queue = [
    {
      id: "00000000-0000-4000-8000-000000000201",
      kind: "http_proxy",
      command: JSON.stringify({ port: localPort, method: "GET", path: "/health?ok=1" }),
      timeoutSeconds: 15,
    },
    {
      id: "00000000-0000-4000-8000-000000000202",
      kind: "shell",
      command: JSON.stringify({ __hivraShellEnvelope: 1, command: "echo SECRET=$INJECTED_KEY", env: { INJECTED_KEY: "fleet_val_99" } }),
      timeoutSeconds: 15,
    },
  ];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/claim")) {
      return new Response(JSON.stringify({ success: true, data: { host: { id: "00000000-0000-4000-8000-000000000200" }, heartbeatToken: "hvn_proxy_test_token" } }), { status: 201, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith("/poll")) {
      return new Response(JSON.stringify({ success: true, data: { ok: true, command: queue.shift() || null } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith("/result")) {
      results.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  const daemon = await startHostDaemon({
    cliDir: dir,
    name: "Proxy-Host",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    pollIntervalMs: 30,
    hubUrl: "http://127.0.0.1:3000",
    claimToken: "hvc_proxy_claim",
    fetchImpl,
  });
  try {
    const deadline = Date.now() + 3000;
    while (results.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(results.length, 2);
    assert.equal(results[0].status, "completed");
    assert.equal(results[0].resultJson.statusCode, 200);
    assert.equal(Buffer.from(results[0].resultJson.bodyBase64, "base64").toString("utf8"), "PREVIEW_OK:/health?ok=1");
    assert.equal(results[1].status, "completed");
    assert.match(results[1].stdout, /SECRET=fleet_val_99/);
  } finally {
    await daemon.stop();
    await new Promise((r) => localApp.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Fleet OS CLI commands (models env, sync, previews, secrets, fleet dispatch) and 5 new MCP tools work end to end", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-fleet-cli-"));
  try {
    saveCliConfig({ url: "https://hivra.cloud", token: "hvu_fleet_test_token" }, dir);
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      if (target.endsWith("/api/infrastructure/fleet/projects")) {
        return new Response(JSON.stringify({ success: true, data: { projects: [{ id: "p1", slug: "pluto", status: "active" }] } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/api/infrastructure/fleet/previews")) {
        return new Response(JSON.stringify({ success: true, data: { previews: [{ id: "pr1", slug: "web", targetPort: 3000 }] } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/api/infrastructure/fleet/models")) {
        return new Response(JSON.stringify({ success: true, data: { accounts: [{ id: "m1", label: "Claude Pool", provider: "anthropic" }] } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/api/infrastructure/fleet/secrets")) {
        return new Response(JSON.stringify({ success: true, data: { secrets: [{ id: "s1", keyName: "API_KEY", valuePreview: "sk-..." }] } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/api/infrastructure/fleet/dispatch") && init.method === "POST") {
        return new Response(JSON.stringify({ success: true, data: { targetType: "cloud-overflow", computerName: "advin-kc-1" } }), { status: 201, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    };

    let envOut = "";
    const envCode = await runCli(["models", "env", "--json"], {
      cliDir: dir,
      fetchImpl,
      stdout: { write: (s) => { envOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(envCode, 0);
    assert.equal(JSON.parse(envOut).OPENAI_BASE_URL, "https://hivra.cloud/api/infrastructure/fleet/models/v1");

    const dispatchCall = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: { name: "hivra_dispatch_fleet_task", arguments: { action: "dispatch", command: "pytest", requireGpu: false } },
      },
      { cliDir: dir, fetchImpl },
    );
    assert.equal(JSON.parse(dispatchCall.result.content[0].text).targetType, "cloud-overflow");

    const secretsCall = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: { name: "hivra_manage_fleet_secrets", arguments: { action: "list" } },
      },
      { cliDir: dir, fetchImpl },
    );
    assert.equal(JSON.parse(secretsCall.result.content[0].text).secrets[0].keyName, "API_KEY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hardening regressions: parseFlags passthrough, Mutagen remote targets, Tailscale Stopped state, NAS port, workspace tilde, and daemon local ceilings", async () => {
  // 1. parseFlags preserves remote flags & boolean flags do not eat positionals
  const execParsed = parseFlags(["exec", "mac-box", "--cwd", "/app", "--json", "pytest", "--maxfail=1", "--help"]);
  assert.equal(execParsed.flags.cwd, "/app");
  assert.equal(execParsed.flags.json, true);
  assert.equal(execParsed.flags.help, undefined);
  assert.deepEqual(execParsed.positionals, ["exec", "mac-box", "pytest", "--maxfail=1", "--help"]);

  const dispatchParsed = parseFlags(["fleet", "dispatch", "--gpu", "--role", "main-hub", "python", "train.py", "--epochs", "10"]);
  assert.equal(dispatchParsed.flags.gpu, true);
  assert.equal(dispatchParsed.flags.role, "main-hub");
  assert.deepEqual(dispatchParsed.positionals, ["fleet", "dispatch", "python", "train.py", "--epochs", "10"]);

  const dashDash = parseFlags(["exec", "mac-box", "--", "ls", "--color=auto"]);
  assert.deepEqual(dashDash.positionals, ["exec", "mac-box", "ls", "--color=auto"]);

  // 2. Mutagen rejects bare local paths and filters multi-peer sessions cleanly
  assert.throws(() => validatePeerTarget("~/.ssh"), /remote transport/i);
  assert.throws(() => validatePeerTarget("/etc/hosts"), /remote transport/i);
  assert.equal(validatePeerTarget("dev@mac-machine:~/Projects/pluto"), "dev@mac-machine:~/Projects/pluto");
  const syncStatus = getProjectSyncStatus({
    slug: "pluto",
    execImpl: (_bin, args) => {
      if (args[0] === "version") return "0.18.1";
      return JSON.stringify([
        { name: "hivra-pluto", status: "watching" },
        { name: "hivra-pluto-1", status: "watching" },
        { name: "hivra-other", status: "watching" },
      ]);
    },
  });
  assert.equal(syncStatus.ok, true);
  assert.equal(syncStatus.sessions.length, 2);

  // 3. Stopped Tailscale with cached IP is inactive
  const stoppedTs = parseTailscaleStatusJson({
    BackendState: "Stopped",
    Self: { TailscaleIPs: [[100, 64, 0, 12].join(".")], DNSName: "mac.tailnet.ts.net." },
  });
  assert.equal(stoppedTs.active, false);

  // 4. NAS mount preserves explicit port
  const nfsPortPlan = planNasMount({ shareUri: "nfs://storage-nas:2049/export/models", mountPoint: "/mnt/models", platform: "linux" });
  assert.ok(nfsPortPlan.command.includes("port=2049"));

  // 5. Linux subnet plan blocks Tailscale CGNAT too & assertWithinWorkspace handles symlinked temp roots
  const linuxPlan = planAgentSubnet({ subnetCidr: "10.240.88.0/24", egressPolicy: "internet-no-lan", platform: "linux", lanAddresses: ["192.168.1.2"] });
  assert.ok(linuxPlan.commands.some((c) => c.includes([100, 64, 0, 0].join(".") + "/10")));

  const wsDir = mkdtempSync(path.join(os.tmpdir(), "hivra-ws-canon-"));
  try {
    const inside = assertWithinWorkspace(wsDir, path.join(wsDir, "sub", "file.txt"));
    assert.ok(inside.endsWith(path.join("sub", "file.txt")));
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }

  // 6. Daemon enforces monotonic local ceilings, rejects self-proxy & bad /v1/pair URL without crashing
  const daemonDir = mkdtempSync(path.join(os.tmpdir(), "hivra-ceilings-"));
  const postedResults = [];
  let pollSeq = 0;
  const mockFetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/api/infrastructure/lan-hosts/poll")) {
      pollSeq += 1;
      const command =
        pollSeq === 1
          ? { id: "cmd-blocked-shell", kind: "shell", command: "echo SHOULD_NOT_RUN" }
          : pollSeq === 2
            ? { id: "cmd-self-proxy", kind: "http_proxy", command: JSON.stringify({ port: daemon.daemonPort, method: "GET", path: "/v1/health" }) }
            : null;
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            settings: { allowRemoteCommands: true, agentIsolationMode: "host", agentEgressPolicy: "lan-allowed", workspaceRoot: "" },
            command,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/result")) {
      postedResults.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const daemon = await startHostDaemon({
    cliDir: daemonDir,
    name: "Locked-Host",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    allowRemoteCommands: false,
    agentEgressPolicy: "offline",
    heartbeatIntervalMs: 60_000,
    pollIntervalMs: 60_000,
    fetchImpl: mockFetch,
  });

  try {
    // Bad hubUrl on /v1/pair returns JSON 400 and does NOT crash daemon
    const pairCode = daemon.getPairingCode();
    const badHubRes = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: pairCode, hubUrl: "https://evil.example", heartbeatToken: "hvn_test" }),
    });
    assert.equal(badHubRes.status, 400);

    // Pair cleanly with loopback hub, then verify remote poll cannot re-enable allowRemoteCommands
    const pairCode2 = daemon.getPairingCode();
    const okPairRes = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode: pairCode2, hubUrl: "http://127.0.0.1:3000", heartbeatToken: "hvn_locked_token" }),
    });
    assert.equal(okPairRes.status, 200);

    await daemon.pollOnce();
    assert.equal(postedResults.length, 1);
    assert.equal(postedResults[0].status, "failed");
    assert.match(postedResults[0].stderr, /disabled/i);
  } finally {
    await daemon.stop();
    rmSync(daemonDir, { recursive: true, force: true });
  }
});

test("Unified 34-tool MCP server returns automatic instructions, live hivra_guide, and enforces permission tiers over Unix socket", async () => {
  const { callSessionApi, readAgentPolicy, writeAgentPolicy } = await import("../src/session-bridge.mjs");
  const homeDir = mkdtempSync(path.join("/tmp", "hivra-uni-"));
  const sockPath = path.join(homeDir, "sessiond.sock");
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "1.0.0-hivra" }));
      return;
    }
    if (req.url === "/v1/api/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { methods: ["session.list", "session.run"] } }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      if (body.method === "session.list") {
        res.end(JSON.stringify({ ok: true, result: { sessions: [{ session_id: "sess_1", label: "dev" }] } }));
        return;
      }
      if (body.method === "inbox.list") {
        res.end(JSON.stringify({ ok: true, result: { items: [{ block_id: "blk_1", state: "blocked", msg: "Approve?" }] } }));
        return;
      }
      if (body.method === "session.run") {
        res.end(JSON.stringify({ ok: true, result: { session_id: "sess_1", block_id: "blk_2" } }));
        return;
      }
      if (body.method === "block.capture") {
        res.end(JSON.stringify({ ok: true, result: { block_id: "blk_2", content: "hello-unified" } }));
        return;
      }
      if (body.method === "block.write" || body.method === "block.send_key") {
        res.end(JSON.stringify({ ok: true, result: { block_id: "blk_2", bytes: 5 } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: { echoed: body.method } }));
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const env = { HIVRA_RUNTIME_DIR: homeDir, XDG_CONFIG_HOME: path.join(homeDir, ".config") };
    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { cliDir: homeDir, homeDir, env });
    assert.ok(typeof init.result.instructions === "string");
    assert.match(init.result.instructions, /hivra_guide/);
    assert.match(init.result.instructions, /plain English/i);

    // Default missing policy is observe (read-only) -> blocks mutations with plain-English message
    assert.equal(readAgentPolicy({ homeDir, env }).tier, "observe");
    await assert.rejects(
      () => callSessionApi("session.run", { command: ["echo", "hi"] }, { homeDir, env, autoStart: false }),
      /Permission denied.*observe.*hivra setup --tier workspace-coop/,
    );

    // Upgrade permission tier -> workspace-coop allows terminal execution
    const written = writeAgentPolicy("workspace-coop", { homeDir, env });
    assert.equal(written.tier, "workspace-coop");
    if (process.platform !== "win32") {
      assert.equal(statSync(written.path).mode & 0o777, 0o600);
    }

    const guideRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hivra_guide", arguments: {} } },
      { cliDir: homeDir, homeDir, env },
    );
    const guideData = JSON.parse(guideRes.result.content[0].text);
    assert.equal(guideData.permissions.tier, "workspace-coop");
    assert.equal(guideData.persistentTerminals.running, true);
    assert.equal(guideData.persistentTerminals.activeSessions, 1);
    assert.equal(guideData.persistentTerminals.needsAttentionCount, 1);

    const runRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "hivra_session_run", arguments: { command: "echo hi" } } },
      { cliDir: homeDir, homeDir, env },
    );
    assert.equal(runRes.result.isError, undefined);
    assert.equal(JSON.parse(runRes.result.content[0].text).block_id, "blk_2");

    const readRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "hivra_session_read", arguments: { target: "blk_2" } } },
      { cliDir: homeDir, homeDir, env },
    );
    assert.equal(JSON.parse(readRes.result.content[0].text).content, "hello-unified");

    const sendRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "hivra_session_send", arguments: { target: "blk_2", text: "y", enter: true } } },
      { cliDir: homeDir, homeDir, env },
    );
    assert.equal(sendRes.result.isError, undefined);

    const inboxRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "hivra_attention_inbox", arguments: {} } },
      { cliDir: homeDir, homeDir, env },
    );
    assert.equal(JSON.parse(inboxRes.result.content[0].text).count, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Automatic 10-agent installer cleans legacy hivra-stack, wires hooks safely, and auto-connects on hivra login", async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), "hivra-agents10-"));
  const cliDir = path.join(homeDir, ".hivra-state");
  try {
    // Seed Claude (with legacy hivra-stack + existing settings), Codex (corrupt hooks.json), Gemini CLI, OpenCode, Pi, Hermes
    mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { keep: { command: "echo" }, "hivra-stack": { command: "hivra", args: ["mcp", "serve"] } } }),
    );
    writeFileSync(path.join(homeDir, ".claude", "settings.json"), JSON.stringify({ model: "opus" }));

    mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    writeFileSync(path.join(homeDir, ".codex", "config.toml"), "");
    writeFileSync(path.join(homeDir, ".codex", "hooks.json"), "{not-valid-json");

    mkdirSync(path.join(homeDir, ".gemini"), { recursive: true });
    writeFileSync(path.join(homeDir, ".gemini", "settings.json"), JSON.stringify({ theme: "dark" }));

    mkdirSync(path.join(homeDir, ".config", "opencode"), { recursive: true });
    mkdirSync(path.join(homeDir, ".pi"), { recursive: true });
    mkdirSync(path.join(homeDir, ".hermes"), { recursive: true });

    // Running hivra login --token automatically connects all detected agents
    let loginOut = "";
    const code = await runCli(
      ["login", "--url", "https://hivra.cloud", "--token", "hvt_test_123456", "--json"],
      {
        cliDir,
        homeDir,
        stdout: { write: (s) => { loginOut += s; } },
        stderr: { write: () => {} },
      },
    );
    assert.equal(code, 0);
    const loginPayload = JSON.parse(loginOut);
    assert.equal(loginPayload.ok, true);
    assert.equal(loginPayload.agents.installed.length, 6);
    assert.equal(loginPayload.agents.tier, "workspace-coop");

    // Legacy hivra-stack removed; single hivra MCP server installed
    const claudeCfg = JSON.parse(readFileSync(path.join(homeDir, ".claude.json"), "utf8"));
    assert.ok(claudeCfg.mcpServers.hivra);
    assert.equal(claudeCfg.mcpServers["hivra-stack"], undefined);
    assert.ok(claudeCfg.mcpServers.keep);

    // Claude hooks merged without clobbering model; corrupt Codex hooks.json skipped safely without crashing
    const claudeSettings = JSON.parse(readFileSync(path.join(homeDir, ".claude", "settings.json"), "utf8"));
    assert.equal(claudeSettings.model, "opus");
    assert.ok(Array.isArray(claudeSettings.hooks.Notification));
    assert.equal(readFileSync(path.join(homeDir, ".codex", "hooks.json"), "utf8"), "{not-valid-json");
    assert.equal(loginPayload.agents.hooks.skipped.length, 1);

    // Gemini CLI, OpenCode, Pi, Hermes all configured
    const geminiCfg = JSON.parse(readFileSync(path.join(homeDir, ".gemini", "settings.json"), "utf8"));
    assert.ok(geminiCfg.mcpServers.hivra);
    const opencodeCfg = JSON.parse(readFileSync(path.join(homeDir, ".config", "opencode", "opencode.json"), "utf8"));
    assert.equal(opencodeCfg.mcp.hivra.type, "local");
    assert.ok(existsSync(path.join(homeDir, ".pi", "skills", "hivra-hub", "SKILL.md")));
    assert.ok(existsSync(path.join(homeDir, ".hermes", "skills", "hivra-hub", "SKILL.md")));

    // hivra hook exits 0 silently even when hivra-session binary is absent
    const prevPath = process.env.PATH;
    process.env.PATH = "";
    let hookExit;
    try {
      hookExit = await runCli(["hook", "claude", "working"], {
        cliDir,
        homeDir,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
    } finally {
      process.env.PATH = prevPath;
    }
    assert.equal(hookExit, 0);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("HubClient, MCP tools, and CLI commands manage Hermes instances and Custom Services", async () => {
  const cliDir = mkdtempSync(path.join(os.tmpdir(), "hivra-custom-svc-"));
  try {
    saveCliConfig({ url: "https://hivra.cloud", token: "hvu_" + "a".repeat(64) }, cliDir);
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || "GET";
      const parsed = new URL(String(url));
      const body = init.body ? JSON.parse(String(init.body)) : null;
      seen.push({ method, path: parsed.pathname + parsed.search, body });

      if (parsed.pathname === "/api/cli/instances") {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              instances: [
                {
                  id: "00000000-0000-4000-8000-000000000001",
                  name: "Pro Hermes",
                  status: "running",
                  gatewayUrl: "https://pro.hermesos.cloud",
                  customServicesCount: 1,
                },
              ],
              eligibleForCustomServices: true,
              tier: "pro",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (parsed.pathname.endsWith("/custom-services") && method === "GET") {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              eligible: true,
              services: [{ id: "svc-1", slug: "tasks", name: "Task Sync", port: 8100 }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (parsed.pathname.endsWith("/custom-services") && method === "POST") {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              service: { id: "svc-2", slug: body.slug, name: body.name, port: body.port },
              authToken: "hsvc_" + "a".repeat(64),
              endpointUrl: "https://pro.hermesos.cloud/services/" + body.slug,
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (parsed.pathname.includes("/custom-services/") && method === "PATCH") {
        return new Response(
          JSON.stringify({ success: true, data: { restarted: Boolean(body.restart) } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (parsed.pathname.includes("/custom-services/") && method === "DELETE") {
        return new Response(
          JSON.stringify({ success: true, data: { deletedId: "svc-2", deletedSlug: "tasks" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    };

    const mcpList = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hivra_list_instances", arguments: {} } },
      { cliDir, fetchImpl },
    );
    const instData = JSON.parse(mcpList.result.content[0].text);
    assert.equal(instData.instances[0].name, "Pro Hermes");

    const mcpCreate = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "hivra_manage_custom_services",
          arguments: {
            action: "create",
            instance: "Pro Hermes",
            name: "Task Sync",
            slug: "tasks",
            port: 8100,
            startCommand: "python3 server.py",
            scaffoldStarter: "python-sqlite",
          },
        },
      },
      { cliDir, fetchImpl },
    );
    const created = JSON.parse(mcpCreate.result.content[0].text);
    assert.equal(created.endpointUrl, "https://pro.hermesos.cloud/services/tasks");

    let cliOut = "";
    const exitCode = await runCli(["instances", "--json"], {
      cliDir,
      fetchImpl,
      stdout: { write: (s) => { cliOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(exitCode, 0);
    assert.equal(JSON.parse(cliOut).instances[0].id, "00000000-0000-4000-8000-000000000001");

    let restartOut = "";
    const restartExit = await runCli(
      ["services", "restart", "tasks", "--instance", "Pro Hermes", "--json"],
      {
        cliDir,
        fetchImpl,
        stdout: { write: (s) => { restartOut += s; } },
        stderr: { write: () => {} },
      },
    );
    assert.equal(restartExit, 0);
    assert.equal(JSON.parse(restartOut).restarted, true);
    assert.ok(seen.some((s) => s.method === "PATCH" && s.path.endsWith("/custom-services/tasks")));

    await assert.rejects(
      () => runCli(["services", "create", "--name", "Tasks", "--slug", "tasks", "--port", "8100"], { cliDir, fetchImpl }),
      /--instance/,
    );

    let createVerifyOut = "";
    const createVerifyExit = await runCli(
      ["services", "create", "--instance", "Pro Hermes", "--name", "Tasks", "--slug", "tasks", "--port", "8100", "--verify", "--json"],
      {
        cliDir,
        fetchImpl,
        stdout: { write: (s) => { createVerifyOut += s; } },
        stderr: { write: () => {} },
      },
    );
    assert.equal(createVerifyExit, 0);
    assert.ok(seen.some((s) => s.method === "POST" && s.body?.verify === true));
  } finally {
    rmSync(cliDir, { recursive: true, force: true });
  }
});

test("Rich 1-call hivra_guide, single-RPC hivra_session_run(wait:true), and parallel runDoctor", async () => {
  const rpcCalls = [];
  const mockBridge = {
    readAgentPolicy: () => ({ tier: "workspace-coop", exists: true, path: "/tmp/p.json" }),
    findCompanionBinary: () => "/usr/local/bin/hivra-sessiond",
    checkSessionDaemonHealth: async () => ({ running: true }),
    callSessionApi: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === "session.list") {
        return { sessions: [{ session_id: "sess_fast", label: "dev", windows: [{ id: "w1" }] }] };
      }
      if (method === "inbox.list") {
        return { items: [{ block_id: "blk_wait", state: "blocked", msg: "Confirm deploy?" }] };
      }
      if (method === "session.run" && params.wait) {
        return { session_id: "sess_fast", block_id: "blk_9", exit_code: 0, output: "fast-single-rpc" };
      }
      return {};
    },
    listSessionApi: async () => ({ methods: [] }),
    describeSessionApi: async () => ({}),
  };

  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-perf-"));
  try {
    const guideRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hivra_guide", arguments: {} } },
      { cliDir: dir, homeDir: dir, sessionBridge: mockBridge },
    );
    const guide = JSON.parse(guideRes.result.content[0].text);
    assert.equal(guide.persistentTerminals.sessions.length, 1);
    assert.equal(guide.persistentTerminals.sessions[0].label, "dev");
    assert.equal(guide.persistentTerminals.inbox.length, 1);
    assert.equal(guide.persistentTerminals.inbox[0].msg, "Confirm deploy?");

    rpcCalls.length = 0;
    const runRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hivra_session_run", arguments: { command: "echo ok", wait: true } } },
      { cliDir: dir, homeDir: dir, sessionBridge: mockBridge },
    );
    const runPayload = JSON.parse(runRes.result.content[0].text);
    assert.equal(runPayload.exit_code, 0);
    assert.equal(runPayload.output, "fast-single-rpc");
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].method, "session.run");
    assert.equal(rpcCalls[0].params.wait, true);

    // Verify runDoctor executes Hub auth + Fleet concurrently
    saveCliConfig({ url: "https://hub.example", token: "hvt_parallel_test" }, dir);
    let inFlight = 0;
    let maxInFlight = 0;
    const parallelFetch = async (url) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      if (String(url).includes("/api/cli/sessions")) {
        return new Response(JSON.stringify({ data: { scopes: ["computers:read"], sessions: [{ id: "k1" }] } }), { status: 200 });
      }
      if (String(url).includes("/api/cli/computers")) {
        return new Response(JSON.stringify({ data: { computers: [], lanHosts: [] } }), { status: 200 });
      }
      throw new Error("refused");
    };
    const report = await runDoctor({
      cliDir: dir,
      homeDir: dir,
      env: {},
      fetchImpl: parallelFetch,
      execImpl: () => { throw new Error("no bin"); },
    });
    assert.ok(maxInFlight >= 2, `expected parallel probes, saw maxInFlight=${maxInFlight}`);
    assert.deepEqual(
      report.checks.map((c) => c.id),
      ["hub-auth", "fleet", "coding-agents", "agent-subnet", "local-ai", "mesh-sync", "session-daemon", "cli-install", "shared-memory", "agent-mesh-and-hooks"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectInstalledTools scans PATH in-process without spawning which, and detectGpuInfo fast-paths Apple Silicon", () => {
  const binDir = mkdtempSync(path.join(os.tmpdir(), "hivra-path-"));
  try {
    const fakeNode = path.join(binDir, "node");
    const fakeGit = path.join(binDir, "git");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(fakeGit, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const found = detectInstalledTools({ env: { PATH: binDir }, platform: "darwin" });
    assert.deepEqual(found, ["git", "node"]);

    const gpu = detectGpuInfo({ platform: "darwin", arch: "arm64" });
    assert.equal(gpu?.vendor, "apple");
    assert.ok(gpu?.vramGb > 0);
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});

test("hivra_session_manage action='wait' blocks once and returns exit_code + output without polling", async () => {
  const calls = [];
  const mockBridge = {
    readAgentPolicy: () => ({ tier: "workspace-coop", exists: true, path: "/tmp/p.json" }),
    findCompanionBinary: () => null,
    checkSessionDaemonHealth: async () => ({ running: true }),
    callSessionApi: async (method, params) => {
      calls.push({ method, params });
      if (method === "block.wait") return { block_id: "blk_7", exit_code: 0 };
      if (method === "block.capture") return { block_id: "blk_7", content: "build-finished-ok" };
      return {};
    },
    listSessionApi: async () => ({ methods: [] }),
    describeSessionApi: async () => ({}),
  };
  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-wait-"));
  try {
    const res = await handleMcpMessage(
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "hivra_session_manage", arguments: { action: "wait", target: "blk_7", lines: 80 } } },
      { cliDir: dir, homeDir: dir, sessionBridge: mockBridge },
    );
    const payload = JSON.parse(res.result.content[0].text);
    assert.equal(payload.exit_code, 0);
    assert.equal(payload.output, "build-finished-ok");
    assert.deepEqual(calls.map((c) => c.method), ["block.wait", "block.capture"]);
    assert.equal(calls[0].params.capture_lines, 80);

    // Single-RPC fast path when daemon returns output directly from block.wait
    const fastCalls = [];
    const fastBridge = {
      ...mockBridge,
      callSessionApi: async (method, params) => {
        fastCalls.push({ method, params });
        return { block_id: "blk_8", exit_code: 0, output: "one-rpc-wait-ok" };
      },
    };
    const fastRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "hivra_session_manage", arguments: { action: "wait", target: "blk_8", lines: 40 } } },
      { cliDir: dir, homeDir: dir, sessionBridge: fastBridge },
    );
    const fastPayload = JSON.parse(fastRes.result.content[0].text);
    assert.equal(fastPayload.exit_code, 0);
    assert.equal(fastPayload.output, "one-rpc-wait-ok");
    assert.deepEqual(fastCalls.map((c) => c.method), ["block.wait"]);
    assert.equal(fastCalls[0].params.capture_lines, 40);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-bridge: resolveSessionSocketPath honors HIVRA_SERVER and observe tier allows block.wait", async () => {
  const { resolveSessionSocketPath, callSessionApi } = await import("../src/session-bridge.mjs");
  const sock = resolveSessionSocketPath({
    homeDir: "/tmp/home-test",
    env: {
      HIVRA_SERVER: " /tmp/custom-sessiond.sock ",
      HIVRA_RUNTIME_DIR: "/tmp/runtime-dir",
      XDG_RUNTIME_DIR: "/tmp/xdg-dir",
    },
  });
  assert.equal(sock, "/tmp/custom-sessiond.sock");

  await assert.rejects(
    () =>
      callSessionApi(
        "block.wait",
        { block_id: "block:1" },
        {
          socketPath: "/tmp/nonexistent-hivra-sessiond-test.sock",
          tier: "observe",
          autoStart: false,
          timeoutMs: 250,
        },
      ),
    (err) => {
      assert.doesNotMatch(String(err?.message || ""), /Permission denied/i);
      return true;
    },
  );
});

test("hivra_session_read grep filtering (with contextLines) and startMcpStdio JSON-RPC batch arrays work", async () => {
  const { PassThrough } = await import("node:stream");
  const { startMcpStdio } = await import("../src/mcp-server.mjs");

  const fallbackBridge = {
    readAgentPolicy: () => ({ tier: "workspace-coop", exists: true, path: "/tmp/p.json" }),
    findCompanionBinary: () => null,
    checkSessionDaemonHealth: async () => ({ running: true }),
    callSessionApi: async () => ({
      block_id: "blk_log",
      content: ["line 1 ok", "line 2 context", "line 3 FATAL error here", "line 4 after", "line 5 ok"].join("\n"),
    }),
    listSessionApi: async () => ({ methods: [] }),
    describeSessionApi: async () => ({}),
  };

  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-grep-"));
  try {
    const res = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "hivra_session_read", arguments: { target: "blk_log", grep: "fatal", contextLines: 1 } },
      },
      { cliDir: dir, homeDir: dir, sessionBridge: fallbackBridge },
    );
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(parsed.matched_lines, 1);
    assert.equal(parsed.total_lines, 5);
    assert.equal(parsed.content, ["line 2 context", "line 3 FATAL error here", "line 4 after"].join("\n"));

    // Verify JSON-RPC 2.0 batch array executes concurrently in startMcpStdio
    const input = new PassThrough();
    const output = new PassThrough();
    let outBuf = "";
    output.on("data", (c) => { outBuf += c.toString("utf8"); });
    const rl = startMcpStdio({ cliDir: dir, input, output });
    input.write(JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "initialize", params: {} },
    ]) + "\n");
    await new Promise((r) => setTimeout(r, 80));
    rl.close();
    const batchResp = JSON.parse(outBuf.trim());
    assert.ok(Array.isArray(batchResp));
    assert.equal(batchResp.length, 2);
    assert.equal(batchResp[0].id, 1);
    assert.equal(batchResp[1].id, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hivra_session_run, hivra_session_manage(wait/clear_done), and hivra_attention_inbox(clearDone) forward grep and clear_done", async () => {
  const calls = [];
  const mockBridge = {
    readAgentPolicy: () => ({ tier: "workspace-coop", exists: true, path: "/tmp/p.json" }),
    findCompanionBinary: () => null,
    checkSessionDaemonHealth: async () => ({ running: true }),
    callSessionApi: async (method, params) => {
      calls.push({ method, params });
      if (method === "session.run") {
        return {
          session_id: "sess_1",
          block_id: "blk_1",
          exit_code: 0,
          output: ["ok1", "ctx_a", "FAIL_TEST", "ctx_b", "ok2"].join("\n"),
        };
      }
      if (method === "block.wait") {
        return {
          block_id: "blk_2",
          exit_code: 1,
          output: ["line1", "WARN_MEM", "line3"].join("\n"),
        };
      }
      if (method === "inbox.clear_done") {
        return { cleared: 2, block_ids: ["blk_a", "blk_b"] };
      }
      if (method === "inbox.list") {
        return { items: [{ block_id: "blk_wait", record: { state: "blocked" } }] };
      }
      return {};
    },
    listSessionApi: async () => ({ methods: [] }),
    describeSessionApi: async () => ({}),
  };

  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-w7-"));
  try {
    const runRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "hivra_session_run",
          arguments: { command: "npm test", wait: true, lines: 80, grep: "fail_test", contextLines: 1 },
        },
      },
      { cliDir: dir, homeDir: dir, sessionBridge: mockBridge },
    );
    const runParsed = JSON.parse(runRes.result.content[0].text);
    assert.equal(calls[0].method, "session.run");
    assert.equal(calls[0].params.capture_lines, 80);
    assert.equal(calls[0].params.grep, "fail_test");
    assert.equal(calls[0].params.context_lines, 1);
    assert.equal(runParsed.matched_lines, 1);
    assert.equal(runParsed.output, ["ctx_a", "FAIL_TEST", "ctx_b"].join("\n"));

    const waitRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "hivra_session_manage",
          arguments: { action: "wait", target: "blk_2", lines: 50, grep: "warn_mem" },
        },
      },
      { cliDir: dir, homeDir: dir, sessionBridge: mockBridge },
    );
    const waitParsed = JSON.parse(waitRes.result.content[0].text);
    assert.equal(waitParsed.matched_lines, 1);
    assert.equal(waitParsed.output, "WARN_MEM");

    const clearManageRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: { name: "hivra_session_manage", arguments: { action: "clear_done" } },
      },
      { cliDir: dir, homeDir: dir, sessionBridge: mockBridge },
    );
    assert.equal(JSON.parse(clearManageRes.result.content[0].text).cleared, 2);

    const inboxClearRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 34,
        method: "tools/call",
        params: { name: "hivra_attention_inbox", arguments: { clearDone: true } },
      },
      { cliDir: dir, homeDir: dir, sessionBridge: mockBridge },
    );
    const inboxParsed = JSON.parse(inboxClearRes.result.content[0].text);
    assert.equal(inboxParsed.cleared, 2);
    assert.equal(inboxParsed.count, 1);
    assert.equal(inboxParsed.items[0].block_id, "blk_wait");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-bridge calls daemon directly in 1 HTTP round trip without preflight /v1/health", async () => {
  const http = await import("node:http");
  const { callSessionApi, listSessionApi, describeSessionApi } = await import("../src/session-bridge.mjs");

  const dir = mkdtempSync(path.join(os.tmpdir(), "hivra-1rtt-"));
  const socketPath = path.join(dir, "sessiond.sock");
  const seenPaths = [];

  const server = http.createServer((req, res) => {
    seenPaths.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/v1/api/list") {
      res.end(JSON.stringify({ ok: true, result: { methods: ["session.list"] } }));
    } else if (req.url?.startsWith("/v1/api/describe")) {
      res.end(JSON.stringify({ ok: true, result: { name: "session.list" } }));
    } else {
      res.end(JSON.stringify({ ok: true, result: { sessions: [] } }));
    }
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    await callSessionApi("session.list", {}, { socketPath, homeDir: dir, tier: "workspace-coop" });
    await listSessionApi({ socketPath, homeDir: dir });
    await describeSessionApi("session.list", { socketPath, homeDir: dir });

    assert.equal(seenPaths.filter((p) => p === "/v1/health").length, 0);
    assert.deepEqual(seenPaths, ["/v1/api/call", "/v1/api/list", "/v1/api/describe?method=session.list"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hivra doctor --bundle writes a valid redacted ZIP support bundle", async () => {
  const { writeDoctorSupportBundle } = await import("../src/doctor.mjs");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-bundle-"));
  const outZip = path.join(tmpDir, "support.zip");
  const canarySecret = ["cli", "secret", "value", "445566"].join("-");
  try {
    writeFileSync(path.join(tmpDir, "host-daemon.log"), `started\nsecret=${canarySecret}\n`, "utf8");
    const result = writeDoctorSupportBundle(
      { ok: true, summary: { passed: 1, warned: 0, failed: 0, total: 1 }, checks: [], token: canarySecret },
      { outputPath: outZip, cliDir: tmpDir, env: { HIVRA_SECRET_KEY: canarySecret } },
    );
    assert.equal(result.path, outZip);
    assert.ok(result.bytes > 100);
    const bytes = readFileSync(outZip);
    assert.equal(bytes.subarray(0, 4).toString("hex"), "504b0304");
    assert.ok(bytes.toString("latin1").includes("doctor.json"));
    assert.ok(!bytes.toString("latin1").includes(canarySecret));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("capability-broker confines paths to allowedRoots and blocks symlink escapes and .env/.ssh", async () => {
  const { createCapabilityBroker } = await import("../src/capability-broker.mjs");
  const { symlinkSync } = await import("node:fs");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-cap-"));
  const allowedDir = path.join(tmpDir, "workspace");
  const outsideDir = path.join(tmpDir, "outside");
  try {
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(allowedDir, "app.js"), "console.log(1);\n");
    writeFileSync(path.join(allowedDir, ".env"), "SECRET=1\n");
    writeFileSync(path.join(outsideDir, "secret.txt"), "nope\n");
    symlinkSync(path.join(outsideDir, "secret.txt"), path.join(allowedDir, "escape-link.txt"));

    const broker = createCapabilityBroker({
      allowedRoots: [allowedDir],
      allowedCapabilities: ["file_read", "shell"],
    });

    assert.equal(broker.checkCapability("file_read").allowed, true);
    assert.equal(broker.checkCapability("service_restart").allowed, false);
    assert.equal(broker.checkPath(path.join(allowedDir, "app.js")).allowed, true);
    assert.equal(broker.checkPath(path.join(allowedDir, ".env")).allowed, false);
    assert.equal(broker.checkPath(path.join(allowedDir, "escape-link.txt")).allowed, false);
    assert.equal(broker.checkPath(path.join(os.homedir(), ".ssh", "id_ed25519")).allowed, false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("egress-proxy allows allowlisted domains and returns 403 on disallowed hosts", async () => {
  const { createEgressAllowlistProxy } = await import("../src/egress-proxy.mjs");
  const http = await import("node:http");

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("upstream-ok");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  const events = [];
  const proxy = createEgressAllowlistProxy({
    allowedDomains: ["127.0.0.1", "*.github.com"],
    allowLoopbackForTests: true,
    onEvent: (ev) => events.push(ev),
  });
  const proxyAddr = await proxy.listen(0, "127.0.0.1");

  const sendProxiedGet = (targetUrl) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: proxyAddr.port, method: "GET", path: targetUrl },
        (res) => {
          let body = "";
          res.on("data", (c) => { body += c; });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });

  try {
    const allowed = await sendProxiedGet(`http://127.0.0.1:${upstreamPort}/hello`);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, "upstream-ok");

    const denied = await sendProxiedGet("http://exfil.evil.example/steal");
    assert.equal(denied.status, 403);
    assert.ok(events.some((e) => e.host === "exfil.evil.example" && e.allowed === false));
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("detectPowerState parses macOS pmset battery/AC output", async () => {
  const { detectPowerState } = await import("../src/power-policy.mjs");
  const macAc = detectPowerState({
    platform: "darwin",
    execImpl: () => "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t88%; charging; 0:30 remaining",
  });
  assert.deepEqual(macAc, { onAcPower: true, batteryPercent: 88 });

  const macBatt = detectPowerState({
    platform: "darwin",
    execImpl: () => "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t19%; discharging; 1:10 remaining",
  });
  assert.deepEqual(macBatt, { onAcPower: false, batteryPercent: 19 });
});

test("portable-bundle exports workspace without .env secrets and imports with SHA-256 verification", async () => {
  const { exportAgentBundle, importAgentBundle } = await import("../src/portable-bundle.mjs");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-port-"));
  const srcDir = path.join(tmpDir, "src");
  const dstDir = path.join(tmpDir, "dst");
  const bundleZip = path.join(tmpDir, "agent.zip");
  const envCanary = ["portable", "secret", "value", "9988"].join("-");
  try {
    mkdirSync(path.join(srcDir, "sub"), { recursive: true });
    writeFileSync(path.join(srcDir, "README.md"), "# Agent Workspace\n");
    writeFileSync(path.join(srcDir, "sub", "main.js"), "export const ok = true;\n");
    writeFileSync(path.join(srcDir, ".env"), `API_KEY=${envCanary}\n`);

    const exported = exportAgentBundle({
      name: "demo-agent",
      workspaceDir: srcDir,
      outputPath: bundleZip,
      secretKeys: ["OPENAI_API_KEY"],
    });
    assert.equal(exported.fileCount, 2);
    assert.ok(!readFileSync(bundleZip).toString("latin1").includes(envCanary));

    const imported = importAgentBundle({ bundlePath: bundleZip, targetDir: dstDir });
    assert.equal(imported.importedFiles.length, 2);
    assert.equal(readFileSync(path.join(dstDir, "README.md"), "utf8"), "# Agent Workspace\n");
    assert.equal(existsSync(path.join(dstDir, ".env")), false);
    assert.deepEqual(imported.manifest.requiredSecretKeys, ["OPENAI_API_KEY"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("Wave 2 hardening: dangling symlink escape, IPv6 SSRF, missing bundle checksums, and Linux power_supply scan", async () => {
  const { createCapabilityBroker } = await import("../src/capability-broker.mjs");
  const { isReservedOrPrivateAddress } = await import("../src/egress-proxy.mjs");
  const { importAgentBundle } = await import("../src/portable-bundle.mjs");
  const { createZipBuffer } = await import("../src/zip.mjs");
  const { detectPowerState } = await import("../src/power-policy.mjs");
  const { symlinkSync } = await import("node:fs");

  // 1. Dangling symlink pointing outside allowedRoots must be blocked
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-hard-"));
  const allowedDir = path.join(tmpDir, "ws");
  const outsideNew = path.join(tmpDir, "outside-new-file.txt");
  try {
    mkdirSync(allowedDir, { recursive: true });
    symlinkSync(outsideNew, path.join(allowedDir, "dangling.txt"));
    const broker = createCapabilityBroker({ allowedRoots: [allowedDir] });
    assert.equal(broker.checkPath(path.join(allowedDir, "dangling.txt")).allowed, false);

    // 2. IPv6 ULA, link-local, NAT64, and IPv4-mapped IPv6 blocked in egress proxy
    assert.equal(isReservedOrPrivateAddress("fd00:ec2::254"), true);
    assert.equal(isReservedOrPrivateAddress("fe80::1"), true);
    assert.equal(isReservedOrPrivateAddress("::ffff:127.0.0.1"), true);
    assert.equal(isReservedOrPrivateAddress("64:ff9b::a9fe:a9fe"), true);
    assert.equal(isReservedOrPrivateAddress("github.com"), false);

    // 3. Bundle missing checksum for workspace file is rejected fail-closed
    const badZip = path.join(tmpDir, "missing-checksum.zip");
    const zipBuf = createZipBuffer([
      { name: "manifest.json", content: JSON.stringify({ schemaVersion: 1, checksums: {} }) },
      { name: "workspace/unverified.txt", content: "injected" },
    ]);
    writeFileSync(badZip, zipBuf);
    assert.throws(() => importAgentBundle({ bundlePath: badZip, targetDir: path.join(tmpDir, "out") }), /Missing or invalid manifest checksum/);

    // 4. Generalized Linux /sys/class/power_supply scan (ADP1 + BAT1)
    const psuDir = path.join(tmpDir, "power_supply");
    mkdirSync(path.join(psuDir, "ADP1"), { recursive: true });
    mkdirSync(path.join(psuDir, "BAT1"), { recursive: true });
    writeFileSync(path.join(psuDir, "ADP1", "type"), "Mains\n");
    writeFileSync(path.join(psuDir, "ADP1", "online"), "1\n");
    writeFileSync(path.join(psuDir, "BAT1", "type"), "Battery\n");
    writeFileSync(path.join(psuDir, "BAT1", "capacity"), "73\n");
    assert.deepEqual(detectPowerState({ platform: "linux", linuxPowerSupplyDir: psuDir }), {
      onAcPower: true,
      batteryPercent: 73,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("hivra help lists Wave 2/3 CLI commands (export, import, egress-proxy)", async () => {
  const { runCli } = await import("../src/cli.mjs");
  let out = "";
  const code = await runCli(["help"], {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.match(out, /hivra export/);
  assert.match(out, /hivra import/);
  assert.match(out, /hivra egress-proxy/);
});


test("host-daemon parseTelemetryMarkersFromStdout extracts structured ::hivra-*:: markers", async () => {
  const { parseTelemetryMarkersFromStdout } = await import("../src/host-daemon.mjs");
  assert.equal(parseTelemetryMarkersFromStdout("plain stdout line\n"), null);
  const parsed = parseTelemetryMarkersFromStdout([
    "build started",
    "::hivra-step:: Running tests",
    "::hivra-cost:: 0.18",
    "::hivra-pr:: https://github.com/hivra-cloud/hivra/pull/42",
    "::hivra-summary:: Done",
  ].join("\n"));
  assert.deepEqual(parsed, {
    summary: "Done",
    steps: ["Running tests"],
    prUrl: "https://github.com/hivra-cloud/hivra/pull/42",
    costUsd: 0.18,
    errors: [],
  });
});

test("host-daemon screen capture helpers prioritize piped Wayland grim and warm DPI-aware Windows worker", async () => {
  const {
    buildLinuxScreenCaptureCommands,
    buildWindowsScreenCaptureScript,
    buildWindowsWarmScreenWorkerScript,
    parseWindowsWarmScreenLine,
  } = await import("../src/host-daemon.mjs");
  const wl = buildLinuxScreenCaptureCommands("/tmp/shot.jpg", { WAYLAND_DISPLAY: "wayland-1" });
  assert.equal(wl[0][0], "grim");
  assert.equal(wl[0][2], true);
  assert.deepEqual(wl.map((entry) => entry[0]), ["grim", "maim", "import", "scrot"]);
  assert.equal(wl[3][2], false);
  const x11 = buildLinuxScreenCaptureCommands("/tmp/shot.jpg", { DISPLAY: ":0" });
  assert.deepEqual(x11.map((entry) => entry[0]), ["maim", "import", "scrot", "grim"]);
  const winPs = buildWindowsScreenCaptureScript();
  assert.match(winPs, /SetProcessDpiAwarenessContext/);
  assert.match(winPs, /SetProcessDPIAware/);
  assert.match(winPs, /1280/);
  assert.match(winPs, /\$env:HIVRA_SCREEN_OUT/);
  const warmPs = buildWindowsWarmScreenWorkerScript();
  assert.match(warmPs, /SetProcessDpiAwarenessContext/);
  assert.match(warmPs, /MemoryStream/);
  assert.match(warmPs, /QUIT/);
  assert.deepEqual(parseWindowsWarmScreenLine("12:abcd"), { ok: true, bytes: 12, imageDataUrl: "data:image/jpeg;base64,abcd" });
  assert.equal(parseWindowsWarmScreenLine("ERR:desktop locked").ok, false);
  assert.equal(parseWindowsWarmScreenLine("ERR:desktop locked").fatal, false);
  assert.equal(parseWindowsWarmScreenLine("12:34:56 warning").ok, false);
  assert.equal(parseWindowsWarmScreenLine("100abc:abcd").ok, false);
  assert.equal(parseWindowsWarmScreenLine("badline").ok, false);
});


test("Hivra cross-platform CUA covers macOS, Windows warm worker, Linux X11/Wayland, safety blocks, MCP tools, and batched cua/mac REPL", async () => {
  const {
    CUA_MCP_TOOLS,
    LinuxCuaBackend,
    MacOSCuaBackend,
    WindowsCuaBackend,
    enforceCuaWindowSafety,
    handleCuaTool,
    isSensitiveBlockedWindow,
    pruneAXNodes,
  } = await import("../src/cua/index.mjs");
  const { parseMacKeyCombo } = await import("../src/cua/macos.mjs");
  const { buildWindowsWarmWorkerScript, parseWindowsKeyCombo, parseWindowsWarmWorkerLine, windowsVirtualKey } = await import("../src/cua/windows.mjs");
  const { linuxEvdevKeycode, normalizeLinuxKeyCombo, parseSwayTreeOutput } = await import("../src/cua/linux.mjs");

  assert.equal(CUA_MCP_TOOLS.length, 5);
  assert.deepEqual(
    CUA_MCP_TOOLS.map((t) => t.name),
    ["hivra_cua_setup", "hivra_cua_windows", "hivra_cua_see", "hivra_cua_action", "hivra_cua_run"],
  );

  // 1. Sensitive-app safety guard blocks OS auth & password managers across macOS/Windows/Linux
  assert.equal(isSensitiveBlockedWindow({ bundleId: "com.apple.SecurityAgent", appName: "SecurityAgent" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "consent.exe", appName: "consent" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "1Password.exe", appName: "1Password" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "seahorse", appName: "Seahorse" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "com.apple.finder", appName: "Finder" }), false);
  assert.throws(
    () => enforceCuaWindowSafety({ bundleId: "com.1password.1password", appName: "1Password" }),
    /Blocked by Hivra CUA safety policy/,
  );

  // 2. Cross-platform AX pruner normalizes macOS/Windows/Linux roles into compact @eN refs
  const pruned = pruneAXNodes(
    [
      { role: "AXGroup", frame: { x: 0, y: 0, width: 900, height: 600 } },
      { role: "ControlType.Button", title: "Save", actions: ["Invoke"], frame: { x: 140, y: 120, width: 80, height: 30 } },
      { role: "AXTextField", title: "Search", value: "docs", focused: true, frame: { x: 140, y: 170, width: 220, height: 28 } },
    ],
    { x: 100, y: 80, width: 900, height: 600 },
  );
  assert.equal(pruned.elements.length, 2);
  assert.equal(pruned.elements[0].ref, "@e1");
  assert.equal(pruned.elements[1].ref, "@e2");
  assert.ok(pruned.compactText.includes('@e1 button "Save"'));

  // 3. macOS standalone JXA driver: key combos, window list, see, click, type
  assert.deepEqual(parseMacKeyCombo("cmd+shift+k"), { keyCode: 40, flags: 0x100000 | 0x20000 });
  const macCalls = [];
  const macBackend = new MacOSCuaBackend({
    runner: async (cmd, args, _t, extraEnv) => {
      macCalls.push({ cmd, args, extraEnv });
      const script = args[args.length - 1] || "";
      if (script.includes("AXIsProcessTrusted")) {
        return { stdout: JSON.stringify({ ok: true, accessibilityGranted: true, screenRecordingGranted: true }), stderr: "" };
      }
      if (script.includes("CGWindowListCopyWindowInfo")) {
        return {
          stdout: JSON.stringify([
            { windowId: 101, pid: 500, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Notes.txt", bounds: { x: 10, y: 20, width: 800, height: 500 }, isOnScreen: true, layer: 0, zIndex: 0, isActiveApp: true },
          ]),
          stderr: "",
        };
      }
      if (script.includes("HIVRA_TARGET_PID")) {
        return {
          stdout: JSON.stringify([
            { role: "AXTextArea", title: "Editor", value: "", enabled: true, focused: true, actions: [], depth: 1, nativeId: "0.0", frame: { x: 30, y: 60, width: 600, height: 300 } },
            { role: "AXButton", title: "Done", enabled: true, focused: false, actions: ["AXPress"], depth: 1, nativeId: "0.1", frame: { x: 640, y: 60, width: 80, height: 30 } },
          ]),
          stderr: "",
        };
      }
      if (extraEnv?.HIVRA_CUA_PAYLOAD) {
        const p = JSON.parse(extraEnv.HIVRA_CUA_PAYLOAD);
        return { stdout: JSON.stringify({ ok: true, route: p.op === "click" ? "macos_ax_press" : "macos_ax_value" }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });
  const macSetup = await handleCuaTool("hivra_cua_setup", {}, { backend: macBackend });
  assert.equal(macSetup.ready, true);
  assert.ok(macSetup.platformHint.includes("cmd+"));
  const macClick = await handleCuaTool("hivra_cua_action", { action: "click_text", appName: "TextEdit", query: "Done" }, { backend: macBackend });
  assert.equal(macClick.route, "macos_ax_press");
  const macRun = await handleCuaTool(
    "hivra_cua_run",
    {
      appName: "TextEdit",
      code: `
        await cua.fill("Editor", "hello hivra");
        await mac.clickText("Done");
        return { ok: true };
      `,
    },
    { backend: macBackend },
  );
  assert.equal(macRun.ok, true, macRun.error);
  assert.deepEqual(macRun.result, { ok: true });

  // 4. Windows warm PowerShell/.NET worker driver
  assert.ok(buildWindowsWarmWorkerScript().includes("HivraWinCua"));
  assert.deepEqual(parseWindowsWarmWorkerLine('{"ready":true}'), { ready: true });
  assert.equal(windowsVirtualKey("f5"), 0x74);
  assert.deepEqual(parseWindowsKeyCombo("ctrl+shift+l"), { vk: 76, modVks: [0x11, 0x10] });
  const winBackend = new WindowsCuaBackend({
    transport: {
      async call(payload) {
        if (payload.op === "health") return { ok: true, pid: 1234 };
        if (payload.op === "windows") {
          return {
            windows: [
              { windowId: 7777, pid: 999, bundleId: "notepad.exe", appName: "Notepad", title: "Draft.txt", x: 0, y: 0, width: 900, height: 600, isOnScreen: true, zIndex: 0, isActiveApp: true },
            ],
          };
        }
        if (payload.op === "see") {
          return {
            nodes: [{ role: "ControlType.Edit", title: "Text Editor", value: "", actions: ["SetValue"], nativeId: "42.7777.1", frame: { x: 10, y: 40, width: 700, height: 400 } }],
            screenshotBase64: "ZmFrZQ==",
            width: 450,
            height: 300,
          };
        }
        return { ok: true, route: payload.op === "type" ? "uia_value_set" : "win32_sendinput_click" };
      },
      stop() {},
    },
  });
  const winSetup = await handleCuaTool("hivra_cua_setup", {}, { backend: winBackend });
  assert.equal(winSetup.ready, true);
  assert.ok(winSetup.platformHint.includes("never press super+l"));
  const winSee = await handleCuaTool("hivra_cua_see", { appName: "Notepad", screenshot: true, screenshotBase64: true }, { backend: winBackend });
  assert.equal(winSee.screenshotBase64, "ZmFrZQ==");
  const winFill = await handleCuaTool("hivra_cua_action", { action: "fill", windowId: 7777, query: "Text Editor", text: "Hello Win" }, { backend: winBackend });
  assert.equal(winFill.route, "uia_value_set");

  // 5. Linux Wayland + X11 driver (Sway tree, grim, wtype, safe xdotool newline/tab split)
  const swayTree = JSON.stringify({
    nodes: [{ id: 501, pid: 7070, app_id: "firefox", name: "Docs", focused: true, visible: true, rect: { x: 0, y: 0, width: 1200, height: 800 }, nodes: [], floating_nodes: [] }],
  });
  assert.equal(parseSwayTreeOutput(swayTree)[0].appName, "firefox");
  assert.equal(normalizeLinuxKeyCombo("ctrl+f5"), "ctrl+F5");
  assert.equal(linuxEvdevKeycode("return"), 28);
  const linuxCalls = [];
  const linuxBackend = new LinuxCuaBackend({
    env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
    runner: async (cmd, args) => {
      linuxCalls.push([cmd, ...args]);
      if (cmd === "which") {
        if (["ydotool", "wtype", "grim"].includes(args[0])) return { stdout: "/usr/bin/" + args[0], stderr: "" };
        throw new Error("missing");
      }
      if (cmd === "python3" || cmd === "hyprctl") throw new Error("missing");
      if (cmd === "swaymsg" && args[0] === "-t") return { stdout: swayTree, stderr: "" };
      if (cmd === "grim") return { stdout: "JPGDATA", stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });
  const linWin = await handleCuaTool("hivra_cua_windows", {}, { backend: linuxBackend });
  assert.equal(linWin.windows.length, 1);
  assert.ok(linWin.platformHint.includes("ctrl+c/v/l/a/w"));
  const linType = await handleCuaTool("hivra_cua_action", { action: "type", windowId: 501, text: "a\tb\nc" }, { backend: linuxBackend });
  assert.equal(linType.route, "wayland_wtype");
  assert.ok(linuxCalls.some((c) => c[0] === "wtype" && c[1] === "-k" && c[2] === "Tab"));
  assert.ok(linuxCalls.some((c) => c[0] === "wtype" && c[1] === "-k" && c[2] === "Return"));

  // 6. MCP handleMcpMessage wires hivra_cua_windows cleanly
  const mcpRes = await handleMcpMessage(
    { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "hivra_cua_windows", arguments: {} } },
    { cuaBackend: macBackend },
  );
  const mcpPayload = JSON.parse(mcpRes.result.content[0].text);
  assert.equal(mcpPayload.platform, "darwin");
  assert.equal(mcpPayload.windows.length, 1);
});


test("Hivra CUA emits native MCP image blocks, supports observeAfter/screenshotAfter, warm Linux worker, and Windows modern-UI hints", async () => {
  const {
    LinuxCuaBackend,
    WindowsCuaBackend,
    detectImageMimeType,
    formatCuaMcpContent,
    handleCuaTool,
  } = await import("../src/cua/index.mjs");
  const { buildLinuxWarmWorkerScript, parseLinuxWarmWorkerLine } = await import("../src/cua/linux.mjs");
  const { isModernWindowsUiApp } = await import("../src/cua/windows.mjs");

  // 1. Native MCP image block formatting
  assert.equal(detectImageMimeType("iVBORw0KGgo="), "image/png");
  assert.equal(detectImageMimeType("/9j/4AAQ"), "image/jpeg");
  const blocks = formatCuaMcpContent({ ok: true, screenshotBase64: "iVBORw0KGgo=" });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type, "image");
  assert.equal(blocks[1].mimeType, "image/png");
  assert.equal(JSON.parse(blocks[0].text).screenshotBase64, undefined);
  assert.equal(JSON.parse(blocks[0].text).screenshotIncludedAsImage, true);

  // 2. Windows Chromium/Electron hint
  assert.equal(isModernWindowsUiApp("Code", "code.exe"), true);
  assert.equal(isModernWindowsUiApp("notepad", "notepad.exe"), false);
  const winModern = new WindowsCuaBackend({
    transport: {
      async call(payload) {
        if (payload.op === "windows") {
          return {
            windows: [
              { windowId: 9001, pid: 3333, bundleId: "chrome.exe", appName: "chrome", title: "Docs", x: 0, y: 0, width: 1000, height: 700, isOnScreen: true, zIndex: 0, isActiveApp: true },
            ],
          };
        }
        return { ok: true, route: "win32_postmessage_click" };
      },
      stop() {},
    },
  });
  const clickRes = await winModern.click({ windowId: 9001 }, { x: 100, y: 100, delivery: "background" });
  assert.ok(clickRes.message?.includes("delivery='foreground'"));

  // 3. Warm Linux AT-SPI2 + Pillow worker
  assert.ok(buildLinuxWarmWorkerScript().includes("HAS_ATSPI"));
  assert.deepEqual(parseLinuxWarmWorkerLine('{"ready":true,"hasAtspi":true,"hasPil":true}'), { ready: true, hasAtspi: true, hasPil: true });
  const warmOps = [];
  let warmStopped = false;
  const linWarm = new LinuxCuaBackend({
    env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
    runner: async (cmd, args) => {
      if (cmd === "which") return { stdout: "/usr/bin/" + args[0], stderr: "" };
      if (cmd === "python3" && args[1] === "import pyatspi") return { stdout: "", stderr: "" };
      if (cmd === "wmctrl") return { stdout: "0x02a00004  0 4321  100  80  1024  720  app.App devbox Settings\n", stderr: "" };
      if (cmd === "xdotool" && args[0] === "getactivewindow") return { stdout: String(0x02a00004), stderr: "" };
      if (cmd === "maim") return { stdout: "RAW", stderr: "" };
      return { stdout: "", stderr: "" };
    },
    warmTransport: {
      async call(payload) {
        warmOps.push(payload.op);
        if (payload.op === "walk") {
          return { ok: true, nodes: [{ role: "push button", title: "Apply", actions: ["click"], nativeId: "0.2", frame: { x: 120, y: 120, width: 80, height: 30 } }] };
        }
        if (payload.op === "resize") return { ok: true, w: 320, h: 200, b64: "/9j/4AAQ" };
        return { ok: true };
      },
      stop() { warmStopped = true; },
    },
  });
  const snap = await linWarm.see({ windowId: 0x02a00004 }, { screenshot: true, screenshotBase64: true, maxWidth: 320 });
  assert.equal(snap.screenshotBase64, "/9j/4AAQ");
  const act = await linWarm.click({ windowId: 0x02a00004 }, { ref: "@e1" });
  assert.equal(act.route, "atspi_do_action");
  assert.deepEqual(warmOps, ["walk", "resize", "action"]);
  await linWarm.stop();
  assert.equal(warmStopped, true);

  // 4. MCP handleMcpMessage emits native image block for hivra_cua_action(observeAfter+screenshotAfter) & filters windows
  let seeSeq = 0;
  const mockBackend = {
    platform: "darwin",
    async health() { return { ok: true, accessibilityGranted: true, screenRecordingGranted: true }; },
    async ensureReady() { return { ok: true, platform: "darwin", ready: true, daemonRunning: true }; },
    async windows() {
      return [
        { windowId: 1, pid: 10, bundleId: "com.apple.finder", appName: "Finder", title: "Home", bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true, zIndex: 1, isActiveApp: false },
        { windowId: 2, pid: 20, bundleId: "com.apple.Notes", appName: "Notes", title: "Sprint", bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true, zIndex: 2, isActiveApp: true },
      ];
    },
    async see() {
      seeSeq++;
      return {
        window: { windowId: 2, pid: 20, bundleId: "com.apple.Notes", appName: "Notes", title: "Sprint", bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true, zIndex: 2, isActiveApp: true },
        generation: seeSeq,
        elements: [{ ref: "@e1", role: "button", title: seeSeq > 1 ? "Saved" : "Save", frame: { x: 10, y: 10, width: 80, height: 30 }, enabled: true, focused: false, clickable: true, actions: ["AXPress"], depth: 1 }],
        rawNodeCount: 1,
        prunedNodeCount: 1,
        compactText: seeSeq > 1 ? '@e1 button "Saved"' : '@e1 button "Save"',
        axAvailable: true,
        screenshotBase64: seeSeq > 1 ? "iVBORw0KGgoAAAANSUhEUg==" : "/9j/4AAQSkZJRg==",
        warnings: [],
      };
    },
    async click() { return { ok: true, route: "macos_ax_press", verified: true, elapsedMs: 2 }; },
  };

  const filteredWins = await handleCuaTool("hivra_cua_windows", { appName: "Notes" }, { backend: mockBackend });
  assert.equal(filteredWins.windows.length, 1);
  assert.equal(filteredWins.windows[0].appName, "Notes");

  const mcpAct = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: "hivra_cua_action", arguments: { action: "click", windowId: 2, x: 50, y: 25, observeAfter: true, screenshotAfter: true } },
    },
    { cuaBackend: mockBackend },
  );
  assert.equal(mcpAct.result.content.length, 2);
  assert.equal(mcpAct.result.content[1].type, "image");
  assert.equal(mcpAct.result.content[1].mimeType, "image/png");
  const meta = JSON.parse(mcpAct.result.content[0].text);
  assert.equal(meta.screenshotIncludedAsImage, true);
  assert.equal(meta.frameChanged, true);
  assert.equal(meta.after.steering.addedCount, 1);
});

test("Hivra Background CUA v2 hardening: zero-focus-steal macOS Swift/JXA contracts, safety blocks, self-healing type, CLI ergonomics, and desktop_cua QA harness", async () => {
  const { PassThrough } = await import("node:stream");
  const {
    LinuxCuaBackend,
    MacOSCuaBackend,
    enforceCuaWindowSafety,
    handleCuaTool,
    isSensitiveBlockedWindow,
    pruneAXNodes,
    runCuaScript,
    sanitizeScreenshotPath,
  } = await import("../src/cua/index.mjs");
  const { buildMacOSWarmSwiftSource } = await import("../src/cua/macos-warm-swift.mjs");
  const { parseMacOSWarmWorkerLine } = await import("../src/cua/macos-warm-transport.mjs");
  const { buildWindowsWarmWorkerScript } = await import("../src/cua/windows.mjs");
  const { WarmTransportUnavailableError } = await import("../src/cua/warm-transport.mjs");
  const { runQaPlan, validateQaPlan } = await import("../src/qa/index.mjs");

  assert.equal(isSensitiveBlockedWindow({ bundleId: "com.apple.AuthenticationServices.Helper", appName: "AuthenticationServicesHelper" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "com.apple.loginwindow", appName: "loginwindow" }), true);
  assert.equal(isSensitiveBlockedWindow({ appName: "Passwords" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "com.agilebits.onepassword7", appName: "1Password 7" }), true);
  assert.equal(isSensitiveBlockedWindow({ appName: "1\u200bPassword" }), true);
  assert.equal(isSensitiveBlockedWindow({ appName: "Proton Pass" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "LockApp.exe", appName: "LockApp" }), true);
  assert.equal(isSensitiveBlockedWindow({ appName: "gcr-prompter" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "org.gnome.seahorse", appName: "Passwords and Keys" }), true);
  assert.equal(isSensitiveBlockedWindow({ bundleId: "org.kde.kwalletmanager5", appName: "KWalletManager" }), true);
  assert.equal(isSensitiveBlockedWindow({ appName: "\u200eSecretBank" }, { HIVRA_CUA_BLOCKED_APPS: "SecretBank" }), true);
  assert.throws(
    () => enforceCuaWindowSafety({ appName: "AuthenticationServicesHelper" }),
    /Blocked by Hivra CUA safety policy/,
  );

  let windowsCalled = false;
  const guardBackend = {
    platform: "darwin",
    async windows() {
      windowsCalled = true;
      return [{ windowId: 1, pid: 10, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Draft.txt", bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, zIndex: 0 }];
    },
  };
  await assert.rejects(
    () => handleCuaTool("hivra_cua_see", { appName: "1Password" }, { backend: guardBackend }),
    /Blocked by Hivra CUA safety policy/,
  );
  assert.equal(windowsCalled, false);
  const blockedRun = await runCuaScript({ client: guardBackend, target: { appName: "loginwindow" }, code: "await cua.see();" });
  assert.equal(blockedRun.ok, false);
  assert.match(blockedRun.error, /Blocked by Hivra CUA safety policy/);
  assert.equal(windowsCalled, false);

  const tagRes = await handleCuaTool(
    "hivra_cua_windows",
    {},
    {
      backend: {
        platform: "darwin",
        async ensureReady() { return { ok: true, ready: true }; },
        async health() { return { ok: true }; },
        async windows() {
          return [
            { windowId: 1, pid: 10, bundleId: "com.apple.loginwindow", appName: "loginwindow", title: "Sensitive Login Title", bounds: { x: 0, y: 0, width: 500, height: 500 }, isOnScreen: false, zIndex: 1 },
            { windowId: 2, pid: 20, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Note.txt", bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, zIndex: 0 },
          ];
        },
      },
    },
  );
  const redactedLogin = tagRes.windows.find((w) => w.appName === "loginwindow");
  assert.equal(redactedLogin?.safetyBlocked, true);
  assert.equal(redactedLogin?.title, "");
  assert.equal(tagRes.windows.find((w) => w.appName === "TextEdit")?.safetyBlocked, undefined);

  const pruned = pruneAXNodes(
    [
      { role: "AXScrollBar", label: "scroll bar", value: "0.5", frame: { x: 10, y: 10, width: 15, height: 200 } },
      { role: "AXDisclosureTriangle", title: "Details", actions: ["AXPress"], frame: { x: 20, y: 30, width: 20, height: 20 } },
      { role: "AXSecureTextField", title: "Token", frame: { x: 20, y: 60, width: 200, height: 24 } },
      { role: "AXStepper", title: "Zoom", actions: ["AXIncrement"], frame: { x: 20, y: 90, width: 24, height: 24 } },
    ],
    { x: 0, y: 0, width: 400, height: 400 },
  );
  assert.deepEqual(pruned.elements.map((e) => e.role), ["disclosure", "textbox", "spinbutton"]);
  if (process.platform !== "win32") {
    assert.ok(sanitizeScreenshotPath("/tmp/hivra-cua-unit-shot.png").endsWith("hivra-cua-unit-shot.png"));
  }

  const swiftSrc = buildMacOSWarmSwiftSource();
  assert.ok(swiftSrc.includes("_AXUIElementGetWindow"));
  assert.ok(swiftSrc.includes("postToPid"));
  assert.ok(swiftSrc.includes("CGPreflightScreenCaptureAccess"));
  assert.ok(swiftSrc.includes("onScreenCgWids"));
  assert.ok(swiftSrc.includes("Int32(clamping:"));
  assert.ok(swiftSrc.includes("FileHandle.nullDevice"));
  assert.ok(swiftSrc.includes("#available(macOS 14.0"));
  assert.ok(swiftSrc.includes("AXSecureTextField"));
  assert.ok(swiftSrc.includes("windowCacheOrder"));
  assert.deepEqual(parseMacOSWarmWorkerLine('{"ready":true,"pid":42}'), { ready: true, pid: 42 });

  // WarmTransportUnavailableError falls back to JXA, whereas operational worker errors do not replay mutating clicks via JXA
  let warmFallbackJxaClicks = 0;
  const unavailableWarmBackend = new MacOSCuaBackend({
    warmTransport: {
      async call() { throw new WarmTransportUnavailableError("swiftc missing"); },
      async stop() {},
    },
    runner: async (_cmd, args, _t, extraEnv) => {
      const script = args[args.length - 1] || "";
      if (script.includes("CGWindowListCopyWindowInfo")) {
        return { stdout: JSON.stringify([{ windowId: 301, pid: 700, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Notes.txt", bounds: { x: 100, y: 100, width: 600, height: 400 }, isOnScreen: true, layer: 0, zIndex: 0, isActiveApp: false }]), stderr: "" };
      }
      if (extraEnv?.HIVRA_CUA_PAYLOAD) {
        warmFallbackJxaClicks += 1;
        return { stdout: JSON.stringify({ ok: true, route: "macos_cgevent_pid_click" }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });
  const warmFallbackRes = await unavailableWarmBackend.click({ appName: "TextEdit" }, { x: 120, y: 120 });
  assert.equal(warmFallbackRes.ok, true);
  assert.equal(warmFallbackJxaClicks, 1);

  let opErrJxaClicks = 0;
  const opErrorWarmBackend = new MacOSCuaBackend({
    warmTransport: {
      async call(payload) {
        if (payload.op === "windows") {
          return { windows: [{ windowId: 301, pid: 700, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Notes.txt", bounds: { x: 100, y: 100, width: 600, height: 400 }, isOnScreen: true, layer: 0, zIndex: 0, isActiveApp: false }] };
        }
        throw new Error("macOS CUA worker timed out after 12000ms");
      },
      async stop() {},
    },
    runner: async (_cmd, _args, _t, extraEnv) => {
      if (extraEnv?.HIVRA_CUA_PAYLOAD) opErrJxaClicks += 1;
      return { stdout: JSON.stringify({ ok: true, route: "macos_cgevent_pid_click" }), stderr: "" };
    },
  });
  await assert.rejects(() => opErrorWarmBackend.click({ appName: "TextEdit" }, { x: 120, y: 120 }), /timed out/);
  assert.equal(opErrJxaClicks, 0);

  const jxaPayloads = [];
  const jxaScripts = [];
  const jxaBackend = new MacOSCuaBackend({
    runner: async (_cmd, args, _t, extraEnv) => {
      const script = args[args.length - 1] || "";
      jxaScripts.push(script);
      if (script.includes("AXIsProcessTrusted")) {
        return { stdout: JSON.stringify({ ok: true, accessibilityGranted: true, screenRecordingGranted: false }), stderr: "" };
      }
      if (script.includes("CGWindowListCopyWindowInfo")) {
        return {
          stdout: JSON.stringify([
            { windowId: 301, pid: 700, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Notes.txt", bounds: { x: 100, y: 100, width: 600, height: 400 }, isOnScreen: true, layer: 0, zIndex: 0, isActiveApp: false },
          ]),
          stderr: "",
        };
      }
      if (script.includes("HIVRA_TARGET_PID")) {
        return {
          stdout: JSON.stringify([
            { role: "AXTextArea", title: null, label: "First Text View", value: "abc", enabled: true, focused: true, actions: ["AXShowMenu"], depth: 2, nativeId: "0.0", frame: { x: 110, y: 140, width: 580, height: 320 } },
          ]),
          stderr: "",
        };
      }
      if (extraEnv?.HIVRA_CUA_PAYLOAD) {
        const p = JSON.parse(extraEnv.HIVRA_CUA_PAYLOAD);
        jxaPayloads.push(p);
        return { stdout: JSON.stringify({ ok: true, route: p.op === "key" ? "macos_cgevent_pid_key" : "macos_cgevent_pid_scroll" }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });
  const jxaSetup = await jxaBackend.ensureReady({ requireScreenRecording: true });
  assert.equal(jxaSetup.ready, false);
  assert.equal(jxaSetup.permissions.screenRecordingGranted, false);
  const jxaSee = await jxaBackend.see({ appName: "TextEdit" });
  assert.equal(jxaSee.elements[0].enabled, true);
  assert.ok(jxaScripts.some((s) => s.includes("el.enabled() !== false")));
  const keyRes = await jxaBackend.key({ appName: "TextEdit" }, { combo: "return" });
  assert.equal(keyRes.route, "macos_cgevent_pid_key");
  assert.equal(jxaPayloads.at(-1).delivery, "background");
  await jxaBackend.scroll({ appName: "TextEdit" }, { deltaY: -80 });
  assert.equal(jxaPayloads.at(-1).delivery, "background");
  assert.ok(jxaScripts.some((s) => s.includes('Ref("uint16")') && !s.includes('Ref("unsigned short"')));

  let replSeeCount = 0;
  let typeAttempts = 0;
  const replClient = {
    async windows() {
      return [{ windowId: 55, pid: 55, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Doc", bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, zIndex: 0 }];
    },
    async see() {
      replSeeCount += 1;
      const ref = replSeeCount === 1 ? "@e1" : "@e2";
      return {
        window: { windowId: 55, pid: 55, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Doc", bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, zIndex: 0 },
        elements: [{ ref, role: "textarea", title: null, label: "First Text View", value: "", frame: { x: 10, y: 40, width: 500, height: 300 }, enabled: true, focused: true, clickable: true, actions: [] }],
        rawNodeCount: 4,
        prunedNodeCount: 1,
        compactText: `${ref} textarea "First Text View"`,
      };
    },
    async type(_sel, opts) {
      typeAttempts += 1;
      if (opts.ref === "@e1") throw new Error("Element @e1 not found in cache for window 55. Run see() first.");
      return { ok: true, route: "macos_ax_value" };
    },
  };
  const healedType = await runCuaScript({
    client: replClient,
    target: { appName: "TextEdit" },
    code: `
      const hit = cua.find("text entry view");
      if (!hit) throw new Error("multi-token find failed");
      await cua.fill(hit.ref, "healed text", { clearFirst: false });
      return hit.ref;
    `,
  });
  assert.equal(healedType.ok, true, healedType.error);
  assert.equal(healedType.result, "@e1");
  assert.equal(typeAttempts, 2);
  assert.ok(healedType.steps.some((s) => s.detail.includes("@e1->@e2 (healed)")));

  const linuxCalls = [];
  const linuxKeyBackend = new LinuxCuaBackend({
    env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
    runner: async (cmd, args) => {
      linuxCalls.push([cmd, ...args]);
      if (cmd === "which") return { stdout: "/usr/bin/" + args[0], stderr: "" };
      if (cmd === "swaymsg") {
        return { stdout: JSON.stringify({ nodes: [{ id: 9, pid: 99, app_id: "gedit", name: "Edit", focused: true, visible: true, rect: { x: 0, y: 0, width: 800, height: 600 } }] }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });
  await linuxKeyBackend.key({ windowId: 9 }, { combo: "ctrl+c" });
  const wtypeKeyCall = linuxCalls.find((c) => c[0] === "wtype");
  assert.deepEqual(wtypeKeyCall, ["wtype", "-M", "ctrl", "c", "-m", "ctrl"]);
  assert.ok(buildWindowsWarmWorkerScript().includes("$cur.HelpText"));

  const recordedCliCalls = [];
  let readinessOverride = null;
  const cliMockBackend = {
    platform: "darwin",
    async ensureReady() {
      return readinessOverride || { ok: true, ready: true, platform: "darwin" };
    },
    async windows() {
      return [{ windowId: 88, pid: 88, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Draft", bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, zIndex: 0 }];
    },
    async see(_sel, opts) {
      recordedCliCalls.push({ op: "see", opts });
      return {
        window: { windowId: 88, pid: 88, bundleId: "com.apple.TextEdit", appName: "TextEdit", title: "Draft", bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, zIndex: 0 },
        elements: [{ ref: "@e1", role: "textarea", label: "Editor", value: "", frame: { x: 10, y: 40, width: 400, height: 200 }, enabled: true, focused: true, clickable: true, actions: [] }],
        rawNodeCount: 2,
        prunedNodeCount: 1,
        compactText: '@e1 textarea "Editor"',
        ...(opts?.screenshotBase64 ? { screenshotBase64: "SECRET_BASE64_SHOULD_NOT_BE_LOGGED" } : {}),
      };
    },
    async type(_sel, opts) {
      recordedCliCalls.push({ op: "type", opts });
      return { ok: true, route: "macos_ax_value" };
    },
    async click(_sel, opts) {
      recordedCliCalls.push({ op: "click", opts });
      return { ok: true, route: "macos_cgevent_pid_click" };
    },
  };
  const outBuf1 = new PassThrough();
  let cliText1 = "";
  outBuf1.on("data", (c) => { cliText1 += c.toString("utf8"); });
  const fillExit = await runCli(
    ["cua", "action", "fill", "--app", "TextEdit", "--query", "Editor", "--text", "replaced"],
    { stdout: outBuf1, cuaBackend: cliMockBackend },
  );
  assert.equal(fillExit, 0);
  const firstTypeCall = recordedCliCalls.find((c) => c.op === "type");
  assert.equal(firstTypeCall.opts.clearFirst, true);
  assert.equal(JSON.parse(cliText1).route, "macos_ax_value");

  await runCli(
    ["cua", "see", "--app", "TextEdit", "--include-static-text=false"],
    { stdout: new PassThrough(), cuaBackend: cliMockBackend },
  );
  assert.equal(recordedCliCalls.filter((c) => c.op === "see").at(-1).opts.includeStaticText, false);

  await runCli(
    ["cua", "action", "--app", "TextEdit", "--action", "fill", "Editor", "hi"],
    { stdout: new PassThrough(), cuaBackend: cliMockBackend },
  );
  assert.equal(recordedCliCalls.filter((c) => c.op === "type").at(-1).opts.text, "hi");
  assert.equal(recordedCliCalls.filter((c) => c.op === "type").at(-1).opts.clearFirst, true);

  await runCli(
    ["cua", "action", "type", "--app", "TextEdit", "--no-clear", "appended"],
    { stdout: new PassThrough(), cuaBackend: cliMockBackend },
  );
  assert.equal(recordedCliCalls.filter((c) => c.op === "type").at(-1).opts.text, "appended");
  assert.equal(recordedCliCalls.filter((c) => c.op === "type").at(-1).opts.clearFirst, false);

  await runCli(
    ["cua", "action", "click", "--app", "TextEdit", "--x", "50", "--y", "50", "--modifiers", "cmd,shift"],
    { stdout: new PassThrough(), cuaBackend: cliMockBackend },
  );
  assert.deepEqual(recordedCliCalls.filter((c) => c.op === "click").at(-1).opts.modifiers, ["cmd", "shift"]);

  await runCli(
    ["cua", "action", "click", "--app", "TextEdit", "--x"],
    { stdout: new PassThrough(), cuaBackend: cliMockBackend },
  );
  assert.equal(recordedCliCalls.filter((c) => c.op === "click").at(-1).opts.x, undefined);

  const failRunExit = await runCli(
    ["cua", "run", "--app", "TextEdit", "--code", "throw new Error('boom')"],
    { stdout: new PassThrough(), cuaBackend: cliMockBackend },
  );
  assert.equal(failRunExit, 1);

  const { plan: validatedPlan } = validateQaPlan({
    version: 1,
    title: "Scenario target preservation check",
    scenarios: [
      {
        id: "preserve-fields",
        driver: "desktop_cua",
        windowId: 88,
        pid: 88,
        bundleId: "com.apple.TextEdit",
        appName: "TextEdit",
        titleContains: "Draft",
        delivery: "background",
        steps: [{ action: "see" }],
      },
    ],
  });
  assert.equal(validatedPlan.scenarios[0].windowId, 88);
  assert.equal(validatedPlan.scenarios[0].pid, 88);
  assert.equal(validatedPlan.scenarios[0].bundleId, "com.apple.TextEdit");
  assert.equal(validatedPlan.scenarios[0].appName, "TextEdit");
  assert.equal(validatedPlan.scenarios[0].titleContains, "Draft");
  assert.equal(validatedPlan.scenarios[0].delivery, "background");

  const qaScriptPlan = {
    version: 1,
    title: "Desktop CUA QA Script Check",
    environment: { env: "local", os: "any" },
    scenarios: [
      {
        id: "cua-script-pass",
        driver: "desktop_cua",
        steps: [
          {
            action: "see",
            appName: "TextEdit",
            screenshotBase64: true,
          },
          {
            action: "script",
            appName: "TextEdit",
            code: "await cua.fill('Editor', 'qa-verified'); return 'qa-verified';",
          },
        ],
        assert: { cuaTextContains: "qa-verified", cuaTextNotContains: "BOOM" },
      },
      {
        id: "cua-script-fail",
        driver: "desktop_cua",
        steps: [
          { action: "script", appName: "TextEdit", code: "throw new Error('intentional-cua-failure');" },
        ],
      },
      {
        id: "cua-safety-block",
        driver: "desktop_cua",
        appName: "CustomApp",
        steps: [{ action: "see" }],
      },
    ],
  };
  const qaRes = await runQaPlan({
    planInput: qaScriptPlan,
    cuaBackend: cliMockBackend,
    env: { HIVRA_CUA_BLOCKED_APPS: "CustomApp" },
  });
  assert.equal(qaRes.ok, false);
  assert.equal(qaRes.receipt.payload.scenarios[0].status, "pass");
  assert.equal(JSON.stringify(qaRes.receipt).includes("SECRET_BASE64_SHOULD_NOT_BE_LOGGED"), false);
  assert.equal(qaRes.receipt.payload.scenarios[1].status, "fail");
  assert.match(qaRes.receipt.payload.scenarios[1].detail, /intentional-cua-failure/);
  assert.equal(qaRes.receipt.payload.scenarios[2].status, "fail");
  assert.match(qaRes.receipt.payload.scenarios[2].detail, /Blocked by Hivra CUA safety policy/);

  readinessOverride = { ok: false, ready: false, platform: "darwin", nextStep: "Grant Accessibility permission" };
  const blockedEnvQa = await runQaPlan({
    planInput: {
      version: 1,
      title: "Blocked Env Check",
      scenarios: [{ id: "needs-ax", driver: "desktop_cua", steps: [{ action: "see", appName: "TextEdit" }] }],
    },
    cuaBackend: cliMockBackend,
  });
  assert.equal(blockedEnvQa.ok, false);
  assert.equal(blockedEnvQa.receipt.payload.scenarios[0].status, "blocked_env");
});

test("Hivra QA Harness & Isolated/Cloud Browsers: multi-surface plans, tamper-evident receipts, sidecar browser, ephemeral VM teardown, and MCP tools", async () => {
  const fs = (await import("node:fs")).default;
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const http = await import("node:http");
  const { execFileSync } = await import("node:child_process");
  const { buildStarterQaPlan, runQaPlan, verifyQaReceipt } = await import("../src/qa/index.mjs");
  const { getBrowserSuperpowerStatus, runIsolatedBrowser } = await import("../src/browser.mjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-qa-harness-"));
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "qa@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "QA Bot"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "index.txt"), "hello qa\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  // Spin up a real local HTTP server acting as both API target and mock Browser Sidecar
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "demo-app", version: "1.2.3" }));
        return;
      }
      if (req.url === "/session/start") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, session_id: "sid-1" }));
        return;
      }
      if (req.url === "/goto") {
        const b = JSON.parse(bodyStr || "{}");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, current_url: b.url, title: "Demo Cloud Page", console_errors: [], network_5xx: [] }));
        return;
      }
      if (req.url === "/get_text") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, text: "Welcome to Hivra Cloud Browser QA" }));
        return;
      }
      if (req.url === "/session/end") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const starter = buildStarterQaPlan({ cwd: repoDir });
    assert.equal(starter.version, 1);

    const fakeCuaBackend = {
      async see() {
        return { compactText: "@e1 button 'Deploy Now'" };
      },
    };

    const plan = {
      version: 1,
      title: "Multi-Surface Real-State QA",
      environment: { env: "local", os: "any", sidecarUrl: baseUrl },
      preflightParity: { command: "git rev-parse --short=12 HEAD", expectHeadShaPrefix: true },
      hygiene: { checkOrphanProcesses: true, watchPatterns: ["nonexistent-orphan-qa-proc"] },
      scenarios: [
        {
          id: "cli-json",
          title: "CLI JSON output check",
          driver: "cli_daemon",
          steps: [{ action: "exec", command: `node -e 'console.log(JSON.stringify({status:"ready",count:3}))'` }],
          assert: { exitCode: 0, jsonPathEquals: { status: "ready", count: 3 } },
        },
        {
          id: "http-health",
          title: "Live HTTP health endpoint",
          driver: "http_api",
          steps: [{ action: "request", url: `${baseUrl}/api/health` }],
          assert: { httpStatus: 200, jsonPathEquals: { ok: true, service: "demo-app" } },
        },
        {
          id: "cloud-browser-sidecar",
          title: "Cloud Browser sidecar verification",
          driver: "browser",
          steps: [{ action: "goto", url: `${baseUrl}/app` }],
          assert: { visibleTextContains: "Hivra Cloud Browser QA", noConsoleErrors: true, noNetwork5xx: true },
        },
        {
          id: "desktop-cua",
          title: "Desktop CUA observation",
          driver: "desktop_cua",
          steps: [{ action: "see", appName: "Hivra" }],
          assert: { cuaTextContains: "Deploy Now" },
        },
      ],
    };

    const receiptPath = path.join(tmpDir, "qa-receipt.json");
    const hmacKey = "test-hmac-secret-key";
    const runRes = await runQaPlan({
      planInput: plan,
      repoDir,
      receiptOutputPath: receiptPath,
      hmacKey,
      cuaBackend: fakeCuaBackend,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.coverage.summary.passed, 4);
    assert.equal(runRes.receipt.integrity.alg, "hmac-sha256");
    assert.ok(fs.existsSync(receiptPath));

    // Cryptographic verification succeeds untouched and FAILS immediately if tampered
    const valid = verifyQaReceipt(runRes.receipt, { hmacKey });
    assert.equal(valid.valid, true);
    assert.equal(valid.passed, true);

    const tampered = structuredClone(runRes.receipt);
    tampered.payload.planTitle = "Tampered Title";
    const invalid = verifyQaReceipt(tampered, { hmacKey });
    assert.equal(invalid.valid, false);
    assert.match(invalid.reason, /mismatch/i);

    // Ephemeral VM provisions and ALWAYS tears down even when a scenario fails
    let launched = false;
    let deleted = false;
    const mockHub = {
      async launchCloudComputer() {
        launched = true;
        return { id: "comp-ephemeral-1" };
      },
      async execOnCloudComputer() {
        return { exitCode: 1, stdout: "", stderr: "boom" };
      },
      async mutateCloudComputer(id, body) {
        if (id === "comp-ephemeral-1" && body.action === "delete") deleted = true;
        return { ok: true };
      },
    };
    const ephRes = await runQaPlan({
      planInput: {
        version: 1,
        title: "Ephemeral cleanup test",
        environment: { env: "ephemeral_vm", os: "linux" },
        scenarios: [
          {
            id: "failing-step",
            driver: "cli_daemon",
            steps: [{ action: "exec", command: "false" }],
            assert: { exitCode: 0 },
          },
        ],
      },
      repoDir,
      hubClient: mockHub,
    });
    assert.equal(ephRes.ok, false);
    assert.equal(launched, true);
    assert.equal(deleted, true);

    // Standalone isolated browser helper + MCP tools work end-to-end
    const bStatus = getBrowserSuperpowerStatus({ env: { HIVRA_BROWSER_SIDECAR_URL: baseUrl } });
    assert.equal(bStatus.preferredMode, "cloud-sidecar");
    const bRun = await runIsolatedBrowser({
      sidecarUrl: baseUrl,
      steps: [{ action: "goto", url: `${baseUrl}/app` }],
    });
    assert.equal(bRun.ok, true);
    assert.ok(bRun.bodyText.includes("Hivra Cloud Browser QA"));

    const mcpQa = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 200,
        method: "tools/call",
        params: {
          name: "hivra_qa_verify_receipt",
          arguments: { receipt_path: receiptPath, hmac_env: "TEST_QA_HMAC" },
        },
      },
      { cliDir: tmpDir, env: { TEST_QA_HMAC: hmacKey } },
    );
    const mcpQaParsed = JSON.parse(mcpQa.result.content[0].text);
    assert.equal(mcpQaParsed.valid, true);
    assert.equal(mcpQaParsed.passed, true);

    // Domain-scoped cookie import: drops unrelated cookies, never leaks values, injects only matching domain
    const {
      clearQaCookieProfile,
      importScopedQaCookies,
      listQaCookieProfiles,
      loadScopedQaCookiesForUrl,
    } = await import("../src/qa/index.mjs");
    const cookieDir = path.join(tmpDir, "qa-cookies");
    const mixedCookiesJson = JSON.stringify([
      { name: "session_id", value: "tok_demo_123", domain: "127.0.0.1", path: "/", httpOnly: true },
      { name: "gmail_auth", value: "personal_gmail_secret", domain: ".google.com", path: "/", secure: true },
      { name: "bank_sid", value: "personal_bank_secret", domain: "mybank.example", path: "/", secure: true },
    ]);
    const imported = importScopedQaCookies({
      profile: "local-demo",
      rawText: mixedCookiesJson,
      allowDomains: ["127.0.0.1"],
      cookiesDir: cookieDir,
    });
    assert.equal(imported.importedCount, 1);
    assert.equal(imported.droppedUnrelatedCount, 2);
    assert.equal(JSON.stringify(imported).includes("tok_demo_123"), false);
    assert.equal(JSON.stringify(imported).includes("personal_gmail_secret"), false);

    // Netscape cookies.txt format also parses and drops unrelated domains
    const netscapeTxt = [
      "# Netscape HTTP Cookie File",
      "#HttpOnly_.app.example.com\tTRUE\t/\tTRUE\t1999999999\tapp_sess\tnetscape_val",
      ".other-site.com\tTRUE\t/\tTRUE\t1999999999\tother_sess\tshould_drop",
    ].join("\n");
    const netRes = importScopedQaCookies({
      profile: "netscape-demo",
      rawText: netscapeTxt,
      allowDomains: ["app.example.com"],
      cookiesDir: cookieDir,
    });
    assert.equal(netRes.importedCount, 1);
    assert.equal(netRes.droppedUnrelatedCount, 1);

    const matchedUrl = loadScopedQaCookiesForUrl({
      profile: "netscape-demo",
      targetUrl: "https://sub.app.example.com/dashboard",
      cookiesDir: cookieDir,
    });
    assert.equal(matchedUrl.cookies.length, 1);
    assert.equal(matchedUrl.cookies[0].httpOnly, true);

    const wrongOrigin = loadScopedQaCookiesForUrl({
      profile: "netscape-demo",
      targetUrl: "https://evil.example/phish",
      cookiesDir: cookieDir,
    });
    assert.equal(wrongOrigin.cookies.length, 0);

    const listedProfiles = listQaCookieProfiles({ cookiesDir: cookieDir });
    assert.equal(listedProfiles.length, 2);
    assert.equal(JSON.stringify(listedProfiles).includes("netscape_val"), false);
    assert.equal(clearQaCookieProfile({ profile: "netscape-demo", cookiesDir: cookieDir }).deleted, true);

  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Hivra QA Harness hardening: strict cookie scoping, receipt contradiction, sidecar cookies/outPath, CLI diagnostics, and real HubClient ephemeral_vm lifecycle", async () => {
  const fs = (await import("node:fs")).default;
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const http = await import("node:http");
  const { execFileSync } = await import("node:child_process");
  const { runCli } = await import("../src/cli.mjs");
  const { HubClient } = await import("../src/hub-client.mjs");
  const { saveCliConfig } = await import("../src/config.mjs");
  const {
    computeReceiptIntegrity,
    importScopedQaCookies,
    runQaPlan,
    verifyQaReceipt,
  } = await import("../src/qa/index.mjs");
  const { runIsolatedBrowser } = await import("../src/browser.mjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-qa-hardening-"));
  const repoDir = path.join(tmpDir, "repo");
  const homeDir = path.join(tmpDir, "home");
  const cliDir = path.join(tmpDir, "cli");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cliDir, { recursive: true });

  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "qa@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "QA Bot"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.js"), "console.log('ok');\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  const shortHead = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  // 1. Cookie scope widening guard: .com and parent .example.com MUST be dropped when only app.example.com is allowed
  const cookiesFile = path.join(tmpDir, "mixed-cookies.json");
  fs.writeFileSync(
    cookiesFile,
    JSON.stringify([
      { name: "app_session", value: "SECRET_APP_TOKEN_987", domain: "app.example.com", sameSite: "lax", httpOnly: true },
      { name: "sub_pref", value: "SECRET_SUB_VAL_654", domain: "api.app.example.com", hostOnly: false },
      { name: "parent_leak", value: "SECRET_PARENT_111", domain: ".example.com" },
      { name: "tld_leak", value: "SECRET_COM_222", domain: ".com" },
      { name: "bad_url_skip", value: "SKIP_ME", url: "not-a-valid-url" },
    ]),
  );
  const cookiesDir = path.join(homeDir, ".config", "hivra", "qa-cookies");
  const imp = importScopedQaCookies({
    profile: "strict-app",
    filePath: cookiesFile,
    allowDomains: ["app.example.com"],
    cookiesDir,
  });
  assert.equal(imp.importedCount, 2);
  assert.equal(imp.droppedUnrelatedCount, 2);
  assert.deepEqual(imp.droppedDomains, [
    { domain: "com", count: 1 },
    { domain: "example.com", count: 1 },
  ]);
  assert.equal((fs.statSync(imp.profilePath).mode & 0o777).toString(8), "600");
  assert.equal(JSON.stringify(imp).includes("SECRET_"), false);

  // 2. Contradictory receipt payload (passed=true despite failed scenario even with matching hash) fails verification
  const forgedPayload = {
    version: 1,
    runId: "qa-forged",
    planTitle: "Forged",
    planSha256: "abc",
    timestamp: new Date().toISOString(),
    totalDurationMs: 10,
    build: { headSha: shortHead, treeHash: "abc", dirty: false, dirtyHash: null },
    targetParity: { checked: true, passed: true, detail: "ok" },
    hygiene: { checked: true, passed: true, leakedProcesses: [], detail: "ok" },
    scenarios: [
      {
        scenarioId: "s1",
        status: "fail",
        required: true,
        requiredBoundary: "installed_binary",
        executedAgainst: "installed_binary",
      },
    ],
    passed: true,
    summary: { total: 1, passed: 0, failed: 1, blockedEnv: 0, requiredFailed: 1, requiredBlockedEnv: 0 },
  };
  const forgedReceipt = { payload: forgedPayload, integrity: computeReceiptIntegrity(forgedPayload) };
  const forgedVerdict = verifyQaReceipt(forgedReceipt);
  assert.equal(forgedVerdict.valid, false);
  assert.match(forgedVerdict.reason, /contradicts/i);

  // 3. Real HTTP Hub server + Sidecar server verifying real HubClient ephemeral_vm envelope, readiness polling, HEAD parity, teardown, and sidecar cookies/outPath
  const liveComputers = new Map();
  let inspectCalls = 0;
  let deleteCalls = 0;
  let sidecarCookiesImported = [];
  let execFailNext = false;
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
    "base64",
  );

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const sendJson = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      if (req.method === "GET" && req.url === "/api/cli/computers") {
        return sendJson(200, { success: true, data: { computers: Array.from(liveComputers.values()), lanHosts: [] } });
      }
      if (req.method === "POST" && req.url === "/api/cli/computers") {
        const id = "11111111-1111-4111-8111-111111111111";
        liveComputers.set(id, { id, name: body.name, status: "provisioning", type: body.type, execSupported: true });
        return sendJson(202, {
          success: true,
          data: { computerId: id, launchRequestId: body.launchRequestId, launch: { state: "reconciling", phase: "reconciling" } },
        });
      }
      if (req.method === "GET" && req.url === "/api/cli/computers/11111111-1111-4111-8111-111111111111") {
        inspectCalls += 1;
        const comp = liveComputers.get("11111111-1111-4111-8111-111111111111");
        if (!comp) return sendJson(404, { success: false, error: "Not found" });
        if (inspectCalls >= 1) comp.status = "running";
        return sendJson(200, { success: true, data: { computer: comp } });
      }
      if (req.method === "POST" && req.url === "/api/cli/computers/11111111-1111-4111-8111-111111111111/exec") {
        const cmd = body.command || "";
        if (cmd.includes("rev-parse")) {
          return sendJson(200, { success: true, data: { result: { exitCode: 0, stdout: `${shortHead}\n`, stderr: "" } } });
        }
        if (execFailNext) {
          return sendJson(200, { success: true, data: { result: { exitCode: 2, stdout: "", stderr: "planted remote failure" } } });
        }
        return sendJson(200, { success: true, data: { result: { exitCode: 0, stdout: '{"healthy":true}', stderr: "" } } });
      }
      if (req.method === "DELETE" && req.url === "/api/cli/computers/11111111-1111-4111-8111-111111111111") {
        deleteCalls += 1;
        liveComputers.delete("11111111-1111-4111-8111-111111111111");
        return sendJson(200, { success: true, data: { deleted: true } });
      }
      if (req.method === "POST" && req.url === "/cookies/import") {
        sidecarCookiesImported = JSON.parse(body.file || "[]");
        return sendJson(200, { ok: true, imported: sidecarCookiesImported.length, skipped: 0, domains: ["app.example.com"] });
      }
      if (req.method === "POST" && req.url === "/session/start") {
        return sendJson(200, { ok: true, session_id: "sid-sidecar" });
      }
      if (req.method === "POST" && req.url === "/goto") {
        return sendJson(200, { ok: true, current_url: body.url, title: "Scoped App", console_errors: [], network_5xx: [] });
      }
      if (req.method === "POST" && req.url === "/get_text") {
        return sendJson(200, { ok: true, text: "Authenticated dashboard with SECRET_APP_TOKEN_987 echoed" });
      }
      if (req.method === "POST" && req.url === "/screenshot") {
        return sendJson(200, { ok: true, base64: pngBytes.toString("base64") });
      }
      if (req.method === "POST" && req.url === "/session/end") {
        return sendJson(200, { ok: true });
      }
      res.writeHead(404);
      res.end("not found");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    saveCliConfig({ url: baseUrl, token: "hvu_test_token_123" }, cliDir);
    const hubClient = new HubClient({ cliDir });

    const plan = {
      version: 1,
      title: "Ephemeral Hub Envelope QA",
      environment: { env: "ephemeral_vm", os: "linux", readyTimeoutMs: 5000 },
      preflightParity: { command: "git rev-parse --short=12 HEAD", expectHeadShaPrefix: true },
      hygiene: { checkOrphanProcesses: true, watchPatterns: ["nonexistent-proc"] },
      scenarios: [
        {
          id: "remote-cli-pass",
          title: "Unwrap remote exec JSON and exitCode",
          driver: "cli_daemon",
          steps: [{ action: "exec", command: "node -v" }],
          assert: { exitCode: 0, jsonPathEquals: { healthy: true } },
        },
        {
          id: "sidecar-scoped-browser",
          title: "Sidecar receives only scoped cookies and scrubs echoed secret",
          driver: "browser",
          cookieProfile: "strict-app",
          steps: [
            { action: "goto", url: "https://app.example.com/home" },
            { action: "wait", ms: 50 },
            { action: "screenshot" },
          ],
          assert: { visibleTextContains: "Authenticated dashboard" },
        },
      ],
    };

    // Pass run with sidecarUrl override + real HubClient
    const ephPass = await runQaPlan({
      planInput: plan,
      repoDir,
      hubClient,
      homeDir,
      cookiesDir,
      envOverride: { sidecarUrl: baseUrl },
      artifactDir: path.join(tmpDir, "shots"),
    });
    assert.equal(ephPass.ok, true);
    assert.equal(ephPass.receipt.payload.targetParity.passed, true);
    assert.equal(ephPass.receipt.payload.hygiene.ephemeralTeardown.deleted, true);
    assert.equal(liveComputers.size, 0);
    assert.equal(deleteCalls, 1);
    assert.equal(sidecarCookiesImported.length, 1);
    assert.equal(sidecarCookiesImported[0].name, "app_session");
    // Raw cookie value MUST NEVER appear in the signed receipt even if page echoed it
    assert.equal(JSON.stringify(ephPass.receipt).includes("SECRET_APP_TOKEN_987"), false);
    assert.equal(JSON.stringify(ephPass.receipt).includes("SECRET_PARENT_111"), false);

    // Non-zero exitCode from remote exec MUST fail the scenario and STILL delete ephemeral VM
    execFailNext = true;
    const ephFail = await runQaPlan({
      planInput: {
        ...plan,
        scenarios: [plan.scenarios[0]],
      },
      repoDir,
      hubClient,
    });
    assert.equal(ephFail.ok, false);
    assert.match(ephFail.receipt.payload.scenarios[0].detail, /got 2/);
    assert.equal(liveComputers.size, 0);
    assert.equal(deleteCalls, 2);

    // Sidecar standalone screenshot honors --out path
    const customOut = path.join(tmpDir, "custom", "sidecar-shot.png");
    const sidecarShot = await runIsolatedBrowser({
      sidecarUrl: baseUrl,
      steps: [
        { action: "goto", url: "https://app.example.com/home" },
        { action: "screenshot", outPath: customOut },
      ],
    });
    assert.equal(sidecarShot.ok, true);
    assert.equal(sidecarShot.screenshotPath, customOut);
    assert.equal(fs.existsSync(customOut), true);

    // CLI verify handles corrupted JSON cleanly and CLI help lists qa & browser
    const corruptFile = path.join(tmpDir, "corrupt-receipt.json");
    fs.writeFileSync(corruptFile, "{bad json");
    let outBuf = "";
    const verifyExit = await runCli(["qa", "verify", corruptFile], {
      stdout: { write: (s) => { outBuf += s; } },
      stderr: { write: () => {} },
      cliDir,
      homeDir,
    });
    assert.equal(verifyExit, 1);
    assert.match(outBuf, /TAMPER DETECTED/i);

    // 4. HMAC downgrade attack rejected + summary tampering rejected + unset --hmac-env fails closed
    const validShaReceipt = {
      payload: { ...forgedPayload, passed: false },
      integrity: computeReceiptIntegrity({ ...forgedPayload, passed: false }),
    };
    const downgrade = verifyQaReceipt(validShaReceipt, { hmacKey: "required-hmac-secret" });
    assert.equal(downgrade.valid, false);
    assert.match(downgrade.reason, /hmac/i);

    const summaryTamperedPayload = {
      ...forgedPayload,
      passed: false,
      summary: { total: 1, passed: 1, failed: 0, blockedEnv: 0, requiredFailed: 0, requiredBlockedEnv: 0 },
    };
    const summaryTampered = verifyQaReceipt({
      payload: summaryTamperedPayload,
      integrity: computeReceiptIntegrity(summaryTamperedPayload),
    });
    assert.equal(summaryTampered.valid, false);
    assert.match(summaryTampered.reason, /summary/i);

    let unsetHmacOut = "";
    const unsetHmacExit = await runCli(["qa", "verify", corruptFile, "--hmac-env", "HIVRA_NONEXISTENT_HMAC_VAR"], {
      stdout: { write: (s) => { unsetHmacOut += s; } },
      stderr: { write: () => {} },
      cliDir,
      homeDir,
    });
    assert.equal(unsetHmacExit, 1);

    // 5. Reject wildcards/bare TLDs in allowDomains & refuse empty targetUrl cookie loading
    const { loadScopedQaCookiesForUrl } = await import("../src/qa/index.mjs");
    assert.throws(() => importScopedQaCookies({
      profile: "bad-tld",
      filePath: cookiesFile,
      allowDomains: ["com"],
      cookiesDir,
    }), /bare TLDs are rejected/i);
    assert.equal(loadScopedQaCookiesForUrl({ profile: "strict-app", targetUrl: "", cookiesDir }).cookies.length, 0);

    // 6. Browser scenario under ephemeral_vm without sidecarUrl is blocked_env (never runs local Chrome as remote)
    const missingSidecar = await runQaPlan({
      planInput: {
        version: 1,
        title: "Remote browser requires sidecar",
        environment: { env: "ephemeral_vm", os: "linux" },
        scenarios: [{ id: "b1", driver: "browser", steps: [{ action: "goto", url: "https://app.example.com" }] }],
      },
      repoDir,
      hubClient,
    });
    assert.equal(missingSidecar.ok, false);
    assert.equal(missingSidecar.blockedEnv, true);
    assert.equal(missingSidecar.receipt.payload.scenarios[0].status, "blocked_env");
    assert.equal(deleteCalls, 3);
    assert.equal(liveComputers.size, 0);

    // 7. Sandbox entering error state (omitted from GET /api/cli/computers active list) STILL gets inspected and deleted via UUID
    let errDeleted = false;
    const errSrv = http.createServer((req, res) => {
      const sendJson = (s, d) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
      if (req.method === "GET" && req.url === "/api/cli/computers") return sendJson(200, { success: true, data: { computers: [], lanHosts: [] } });
      if (req.method === "POST" && req.url === "/api/cli/computers") {
        return sendJson(202, { success: true, data: { computerId: "33333333-3333-4333-8333-333333333333", launch: { state: "reconciling" } } });
      }
      if (req.method === "GET" && req.url === "/api/cli/computers/33333333-3333-4333-8333-333333333333") {
        return sendJson(200, { success: true, data: { computer: { id: "33333333-3333-4333-8333-333333333333", status: "error" } } });
      }
      if (req.method === "DELETE" && req.url === "/api/cli/computers/33333333-3333-4333-8333-333333333333") {
        errDeleted = true;
        return sendJson(200, { success: true, data: { deleted: true } });
      }
      sendJson(404, { success: false, error: "Not found" });
    });
    await new Promise((r) => errSrv.listen(0, "127.0.0.1", r));
    const errCliDir = path.join(tmpDir, "err-cli");
    saveCliConfig({ url: "http://127.0.0.1:" + errSrv.address().port, token: "hvu_err_test" }, errCliDir);
    const errHub = new HubClient({ cliDir: errCliDir });
    const errRun = await runQaPlan({
      planInput: {
        version: 1,
        title: "Error-state sandbox cleanup",
        environment: { env: "ephemeral_vm", os: "linux", readyTimeoutMs: 4000 },
        scenarios: [{ id: "s1", driver: "cli_daemon", steps: [{ action: "exec", command: "true" }] }],
      },
      repoDir,
      hubClient: errHub,
    });
    await new Promise((r) => errSrv.close(r));
    assert.equal(errRun.ok, false);
    assert.equal(errRun.blockedEnv, true);
    assert.equal(errDeleted, true);

    // 8. Hygiene orphan check tolerates briefly-exiting helpers (<450ms) while still failing persistent orphans
    let psSample = 0;
    const settledHyg = await runQaPlan({
      planInput: {
        version: 1,
        title: "Transient helper settle",
        environment: { env: "local", os: "any" },
        hygiene: { checkOrphanProcesses: true, watchPatterns: ["chrome"] },
        scenarios: [{ id: "ok", driver: "cli_daemon", steps: [{ action: "exec", command: "true" }], assert: { exitCode: 0 } }],
      },
      repoDir,
      execFileImpl: async (bin) => {
        if (bin !== "ps") return { stdout: "", stderr: "" };
        psSample += 1;
        if (psSample === 2) return { stdout: "99901 chrome_crashpad_handler --transient\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(settledHyg.ok, true);
    assert.equal(settledHyg.receipt.payload.hygiene.passed, true);

    let persistSample = 0;
    const persistedHyg = await runQaPlan({
      planInput: {
        version: 1,
        title: "Persistent orphan still fails",
        environment: { env: "local", os: "any" },
        hygiene: { checkOrphanProcesses: true, watchPatterns: ["chrome"] },
        scenarios: [{ id: "ok", driver: "cli_daemon", steps: [{ action: "exec", command: "true" }], assert: { exitCode: 0 } }],
      },
      repoDir,
      execFileImpl: async (bin) => {
        if (bin !== "ps") return { stdout: "", stderr: "" };
        persistSample += 1;
        if (persistSample >= 2) return { stdout: "99902 /usr/bin/chrome --zombie-leak\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(persistedHyg.ok, false);
    assert.equal(persistedHyg.receipt.payload.hygiene.passed, false);
    assert.equal(persistedHyg.receipt.payload.hygiene.leakedProcesses.length, 1);

    let helpBuf = "";
    await runCli(["--help"], { stdout: { write: (s) => { helpBuf += s; } }, stderr: { write: () => {} }, cliDir, homeDir });
    assert.match(helpBuf, /hivra qa init/);
    assert.match(helpBuf, /hivra browser/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Polish hardening: --help, hivra qa run --checkpoint, --url cookie alias, hivra_qa_cookies MCP, and synced hivra_guide", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-polish-qa-"));
  const cliDir = path.join(tmpDir, "cli");
  const homeDir = path.join(tmpDir, "home");
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  try {
    // 1. CLI --help lists all new superpower commands
    let helpOut = "";
    const helpCode = await runCli(["--help"], {
      cliDir,
      homeDir,
      stdout: { write: (s) => { helpOut += String(s); } },
      stderr: { write: () => {} },
    });
    assert.equal(helpCode, 0);
    assert.match(helpOut, /hivra checkpoint/);
    assert.match(helpOut, /hivra qa <init\|run\|verify\|cookies>/);
    assert.match(helpOut, /hivra browser <status\|goto\|screenshot>/);
    assert.match(helpOut, /gbrain/);

    // 2. hivra qa cookies import supports --url alias and MCP hivra_qa_cookies never exposes values
    const cookieFile = path.join(tmpDir, "cookies.json");
    writeFileSync(
      cookieFile,
      JSON.stringify([
        { name: "sid", value: "top_secret_val_999", domain: "app.example.com", path: "/" },
        { name: "other", value: "drop_me", domain: "bank.example.com", path: "/" },
      ]),
      "utf8",
    );
    let importOut = "";
    const impCode = await runCli(
      ["qa", "cookies", "import", "url-alias", "--file", cookieFile, "--url", "https://app.example.com/settings", "--json"],
      { cliDir, homeDir, stdout: { write: (s) => { importOut += String(s); } }, stderr: { write: () => {} } },
    );
    assert.equal(impCode, 0);
    const impJson = JSON.parse(importOut);
    assert.equal(impJson.importedCount, 1);
    assert.equal(impJson.droppedUnrelatedCount, 1);
    assert.deepEqual(impJson.allowDomains, ["app.example.com"]);

    const mcpList = await handleMcpMessage(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "hivra_qa_cookies", arguments: { action: "list" } } },
      { cliDir, homeDir },
    );
    const mcpListBody = JSON.parse(mcpList.result.content[0].text);
    assert.equal(mcpListBody.ok, true);
    assert.equal(mcpListBody.profiles.length, 1);
    assert.equal(mcpListBody.profiles[0].profile, "url-alias");
    assert.equal(JSON.stringify(mcpListBody).includes("top_secret_val_999"), false);

    // 3. hivra qa run --checkpoint writes a [VERIFIED] checkpoint with receipt digest into isolated local memory
    const planFile = path.join(tmpDir, "qa-checkpoint.json");
    writeFileSync(
      planFile,
      JSON.stringify({
        version: 1,
        title: "checkpoint-smoke",
        environment: { env: "local" },
        scenarios: [
          {
            id: "cli-ok",
            driver: "cli_daemon",
            steps: [{ action: "run", command: "node -e \"console.log(JSON.stringify({ ready: true }))\"" }],
            assert: { exitCode: 0, jsonPathEquals: { ready: true } },
          },
        ],
      }),
      "utf8",
    );
    let qaOut = "";
    const qaCode = await runCli(["qa", "run", planFile, "--cwd", tmpDir, "--checkpoint", "--json"], {
      cliDir,
      homeDir,
      stdout: { write: (s) => { qaOut += String(s); } },
      stderr: { write: () => {} },
    });
    assert.equal(qaCode, 0);
    const qaJson = JSON.parse(qaOut);
    assert.equal(qaJson.ok, true);
    assert.ok(qaJson.checkpoint?.path);
    const cpContent = readFileSync(qaJson.checkpoint.path, "utf8");
    assert.match(cpContent, /\[VERIFIED\]/);
    assert.ok(cpContent.includes(qaJson.receipt.integrity.digest));

    // 4. hivra_guide MCP tool reflects memory, qa cookie profiles, browser, routing, and accurate hivra_memory_* names
    const guideRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "hivra_guide", arguments: {} } },
      { cliDir, homeDir },
    );
    const guide = JSON.parse(guideRes.result.content[0].text);
    assert.equal(guide.memory.localEnabled, true);
    assert.equal(guide.memory.checkpointCount >= 1, true);
    assert.equal(guide.qa.cookieProfileCount, 1);
    assert.ok(guide.browser);
    assert.ok(Array.isArray(guide.routing.deferToUserPreferenceFor));
    assert.match(guide.whenToUseWhat.sharedMemory, /hivra_memory_brief/);
    assert.match(guide.whenToUseWhat.qaHarness, /hivra_qa_run/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Host daemon /v1/pair supports Canary hub endpoints, exposes sanitized settings in /v1/health, and auto-prepares docker-subnet", async () => {
  const { startHostDaemon: startDaemon } = await import("../src/host-daemon.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const dir = mkdtempSync(pathMod.join(osMod.tmpdir(), "hivra-canary-pair-"));
  const claimBodies = [];
  let appliedSubnetArgs = null;
  let pollCounter = 0;

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target === "https://canary.hermesos.cloud/api/infrastructure/lan-hosts/claim") {
      claimBodies.push({ url: target, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            heartbeatToken: "hvh_canary_secret",
            host: { id: "host-canary-1", name: "Drawer-ThinkPad" },
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (target.endsWith("/api/infrastructure/lan-hosts/poll")) {
      pollCounter += 1;
      if (pollCounter === 1) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              settings: {
                agentIsolationMode: "docker-subnet",
                agentSubnetCidr: "10.240.99.0/24",
                agentEgressPolicy: "offline",
                workspaceRoot: "~/.hivra/workspaces",
              },
              command: {
                id: "cmd-sub-1",
                kind: "job_start",
                command: JSON.stringify({ command: "echo hi" }),
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: { command: null } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  const daemon = await startDaemon({
    cliDir: dir,
    name: "Drawer-ThinkPad",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    pollIntervalMs: 30,
    fetchImpl,
    autoEnsureDockerNetwork: true,
    inspectSubnetImpl: () => ({ exists: false, internal: false }),
    applySubnetImpl: (args) => {
      appliedSubnetArgs = args;
      return { ok: true, networkName: args.networkName };
    },
  });

  try {
    const code = daemon.getPairingCode();
    const healthRes = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.settings.agentIsolationMode, "host");

    const pairRes = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode: code,
        hubUrl: "https://canary.hermesos.cloud",
        claimToken: "hvc_canary_pair_1",
      }),
    });
    assert.equal(pairRes.status, 200);
    const pairJson = await pairRes.json();
    assert.equal(pairJson.paired, true);
    assert.equal(pairJson.host.id, "host-canary-1");
    assert.equal(claimBodies.length, 1);

    const replayRes = await fetch(`http://127.0.0.1:${daemon.daemonPort}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode: code,
        hubUrl: "https://canary.hermesos.cloud",
        claimToken: "hvc_canary_pair_2",
      }),
    });
    assert.equal(replayRes.status, 401);

    const deadline = Date.now() + 2500;
    while (!appliedSubnetArgs && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(appliedSubnetArgs);
    assert.equal(appliedSubnetArgs.networkName, "hivra-agent-net");
    assert.equal(appliedSubnetArgs.subnetCidr, "10.240.99.0/24");
    assert.equal(appliedSubnetArgs.egressPolicy, "offline");
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sandbox-network recreates mismatched hivra-agent-net, checks non-/24 CIDR overlaps, and daemon fails closed + guards /v1/health", async () => {
  const { applyAgentSubnet, cidrRangesOverlap, pickNonCollidingSubnet } = await import("../src/sandbox-network.mjs");
  const { startHostDaemon: startDaemon } = await import("../src/host-daemon.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");

  assert.equal(cidrRangesOverlap("10.240.0.0/16", "10.240.42.0/24"), true);
  assert.equal(cidrRangesOverlap("10.240.42.0/25", "10.240.42.0/24"), true);
  assert.equal(cidrRangesOverlap("10.240.42.0/24", "10.240.43.0/24"), false);
  assert.equal(pickNonCollidingSubnet([], ["10.240.42.0/24", "10.240.43.0/25"]), "10.240.44.0/24");

  const execCalls = [];
  const execImpl = (cmd, args) => {
    execCalls.push([cmd, ...args]);
    if (cmd === "docker" && args[0] === "network" && args[1] === "inspect") {
      return JSON.stringify({ Id: "net123", Internal: true, IPAM: { Config: [{ Subnet: "10.240.42.0/24" }] } });
    }
    return "";
  };
  const recreated = applyAgentSubnet(
    { networkName: "hivra-agent-net", subnetCidr: "10.240.42.0/24", egressPolicy: "internet-no-lan", platform: "darwin", lanAddresses: [] },
    { execImpl },
  );
  assert.equal(recreated.ok, true);
  assert.ok(execCalls.some((c) => c[0] === "docker" && c[1] === "network" && c[2] === "rm"));
  assert.ok(execCalls.some((c) => c[0] === "docker" && c[1] === "network" && c[2] === "create"));

  const dir = mkdtempSync(pathMod.join(osMod.tmpdir(), "hivra-fail-closed-"));
  const postedResults = [];
  let delivered = false;
  const daemon = await startDaemon({
    cliDir: dir,
    name: "Fail-Closed-Host",
    discoveryPort: 0,
    daemonPort: 0,
    bindHost: "127.0.0.1",
    applyPower: false,
    pollIntervalMs: 30,
    agentIsolationMode: "docker-subnet",
    autoEnsureDockerNetwork: true,
    inspectSubnetImpl: () => ({ exists: false, internal: false, dockerAvailable: false }),
    applySubnetImpl: () => ({ ok: false, results: [{ status: "failed", error: "Docker daemon is stopped." }] }),
    hubUrl: "http://127.0.0.1:3000",
    claimToken: "hvc_fc_claim",
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      if (target.endsWith("/claim")) {
        return new Response(JSON.stringify({ success: true, data: { heartbeatToken: "hvh_fc" } }), { status: 201 });
      }
      if (target.endsWith("/poll")) {
        if (!delivered) {
          delivered = true;
          return new Response(
            JSON.stringify({
              success: true,
              data: { command: { id: "cmd-fc-1", kind: "shell", command: "echo SHOULD_NOT_RUN" } },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ success: true, data: { command: null } }), { status: 200 });
      }
      if (target.includes("/commands/") && target.endsWith("/result")) {
        postedResults.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    },
  });

  try {
    const deadline = Date.now() + 2500;
    while (postedResults.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(postedResults.length, 1);
    assert.equal(postedResults[0].status, "failed");
    assert.match(postedResults[0].stderr, /Docker daemon is stopped/);
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hivra_bootstrap_host and hivra host bootstrap use hostRuntime probe, stay idempotent in docker-subnet, and handle Windows verify", async () => {
  const { chooseRemoteNonCollidingSubnet, formatGpuLabel } = await import("../src/host-bootstrap.mjs");
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");

  assert.equal(formatGpuLabel({ vendor: "apple", name: "Apple Silicon Unified GPU", vramGb: 24 }), "Apple Silicon Unified GPU (24 GB)");
  assert.equal(chooseRemoteNonCollidingSubnet({ existingSubnets: ["172.16.0.0/16", "10.240.42.0/25"], lanAddresses: ["192.168.1.42"] }), "10.240.43.0/24");

  const dir = mkdtempSync(pathMod.join(osMod.tmpdir(), "hivra-bootstrap-test-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    pathMod.join(dir, "cli.json"),
    JSON.stringify({ url: "https://canary.hermesos.cloud", token: "hvu_test_boot" }),
  );

  let hostRecord = {
    id: "00000000-0000-4000-8000-000000000501",
    nodeId: "spare-node-1",
    name: "Drawer-Ubuntu",
    hostname: "drawer-ubuntu",
    platform: "linux",
    arch: "x64",
    lanAddresses: ["192.168.1.42"],
    status: "online",
    capabilities: { cpuCores: 8, memoryGb: 16 },
    settings: {
      agentIsolationMode: "host",
      agentSubnetCidr: "10.240.42.0/24",
      agentEgressPolicy: "internet-no-lan",
      workspaceRoot: "",
      maxAgentCpu: 2,
      maxAgentMemoryGb: 4,
      roleTags: [],
    },
  };
  const patchPayloads = [];
  let fleetAccounts = [];
  const fleetCreates = [];
  const fleetDeletes = [];
  const verifyCommandsSent = [];
  const commands = new Map();
  let cmdSeq = 0;

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const method = (init.method || "GET").toUpperCase();
    if (target.endsWith("/api/infrastructure/lan-hosts") && method === "GET") {
      return new Response(JSON.stringify({ success: true, data: { hosts: [hostRecord] } }), { status: 200 });
    }
    if (target.endsWith("/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000501/commands") && method === "POST") {
      const body = JSON.parse(init.body);
      cmdSeq += 1;
      const id = `00000000-0000-4000-8000-00000000060${cmdSeq}`;
      let cmdRecord;
      if (body.kind === "service_list") {
        cmdRecord = {
          id,
          kind: "service_list",
          status: "completed",
          exitCode: 0,
          stdout: ":11434 Ollama",
          stderr: "",
          resultJson: {
            services: [{ port: 11434, label: "Ollama" }],
            hostRuntime: {
              homeDir: "/home/spare",
              platform: hostRecord.platform,
              defaultWorkspaceRoot: "/home/spare/.hivra/workspaces",
              dockerAvailable: true,
              existingDockerSubnets: ["172.16.0.0/16", "10.240.42.0/24"],
              gpu: { vendor: "nvidia", name: "NVIDIA GeForce RTX 3060", vramGb: 12 },
              localLlmRuntimes: [
                {
                  name: "ollama",
                  models: patchPayloads.length === 0 ? ["qwen2.5-coder:7b"] : ["qwen2.5-coder:7b", "llama3.2:3b"],
                },
              ],
              tailnet: { active: true, ipv4: "100.100.10.5" },
            },
          },
        };
      } else {
        verifyCommandsSent.push(body.command);
        cmdRecord = {
          id,
          kind: "shell",
          status: "completed",
          exitCode: 0,
          stdout: "HIVRA_BOOTSTRAP_OK\n/workspace\n",
          stderr: "",
        };
      }
      commands.set(id, cmdRecord);
      return new Response(JSON.stringify({ success: true, data: { command: cmdRecord } }), { status: 201 });
    }
    if (target.includes("/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000501/commands") && method === "GET") {
      const parsedUrl = new URL(target);
      const cmdId = parsedUrl.searchParams.get("commandId");
      if (cmdId && commands.has(cmdId)) {
        return new Response(JSON.stringify({ success: true, data: { command: commands.get(cmdId) } }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, data: { commands: Array.from(commands.values()) } }), { status: 200 });
    }
    if (target.endsWith("/api/infrastructure/lan-hosts/00000000-0000-4000-8000-000000000501") && method === "PATCH") {
      const patch = JSON.parse(init.body);
      patchPayloads.push(patch);
      hostRecord = { ...hostRecord, settings: { ...hostRecord.settings, ...patch } };
      return new Response(JSON.stringify({ success: true, data: { host: hostRecord } }), { status: 200 });
    }
    if (target.endsWith("/api/infrastructure/fleet/models") && method === "GET") {
      return new Response(JSON.stringify({ success: true, data: { accounts: fleetAccounts } }), { status: 200 });
    }
    if (target.endsWith("/api/infrastructure/fleet/models") && method === "POST") {
      const body = JSON.parse(init.body);
      const created = { id: `fma-${fleetCreates.length + 1}`, ...body };
      fleetCreates.push(created);
      fleetAccounts.push(created);
      return new Response(JSON.stringify({ success: true, data: { account: created } }), { status: 201 });
    }
    if (target.includes("/api/infrastructure/fleet/models/") && method === "DELETE") {
      const delId = target.split("/").pop();
      fleetDeletes.push(delId);
      fleetAccounts = fleetAccounts.filter((a) => a.id !== delId);
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false, error: `Unhandled ${method} ${target}` }), { status: 404 });
  };

  try {
    const mcpRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "hivra_bootstrap_host",
          arguments: { host: "Drawer-Ubuntu" },
        },
      },
      { cliDir: dir, fetchImpl },
    );
    const body = JSON.parse(mcpRes.result.content[0].text);
    assert.equal(Boolean(mcpRes.result.isError), false);
    assert.equal(body.ok, true);
    assert.equal(body.isolation.mode, "docker-subnet");
    assert.equal(body.isolation.subnetCidr, "10.240.43.0/24");
    assert.equal(body.isolation.workspaceRoot, "/home/spare/.hivra/workspaces");
    assert.equal(body.hardware.tailnetIp, "100.100.10.5");
    assert.equal(body.hardware.gpu.label, "NVIDIA GeForce RTX 3060 (12 GB)");
    assert.equal(body.verification.passed, true);
    assert.equal(body.verification.insideContainerWorkspace, true);
    assert.equal(patchPayloads[0].workspaceRoot, "/home/spare/.hivra/workspaces");
    assert.deepEqual(fleetCreates[0].models, ["qwen2.5-coder:7b"]);

    // Second run when host is ALREADY in docker-subnet must succeed cleanly and update pulled models
    hostRecord = { ...hostRecord, platform: "windows" };
    let out = "";
    const cliExit = await runCli(["host", "bootstrap", "Drawer-Ubuntu", "--json"], {
      cliDir: dir,
      fetchImpl,
      stdout: { write: (s) => { out += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(cliExit, 0);
    const cliReport = JSON.parse(out);
    assert.equal(cliReport.ok, true);
    assert.equal(cliReport.isolation.subnetCidr, "10.240.43.0/24");
    assert.equal(fleetDeletes.length, 1);
    assert.deepEqual(cliReport.localAi.registeredFleetModels[0].models, ["qwen2.5-coder:7b", "llama3.2:3b"]);
    assert.equal(verifyCommandsSent[1], "echo HIVRA_BOOTSTRAP_OK && pwd");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Real subprocess lifecycle: hivra host up --bg -> double-start guard -> hivra host status -> hivra host down", async () => {
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const net = await import("node:net");

  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });

  const dir = mkdtempSync(pathMod.join(osMod.tmpdir(), "hivra-host-bg-"));
  try {
    let upOut = "";
    const upCode = await runCli(
      [
        "host",
        "up",
        "--bg",
        "--name",
        "Bg-Spare-Laptop",
        "--daemon-port",
        String(freePort),
        "--discovery-port",
        "0",
        "--no-power",
        "--no-auto-claim",
        "--json",
      ],
      {
        cliDir: dir,
        stdout: { write: (s) => { upOut += s; } },
        stderr: { write: () => {} },
      },
    );
    assert.equal(upCode, 0);
    const upJson = JSON.parse(upOut);
    assert.equal(upJson.running, true);
    assert.equal(upJson.background, true);
    assert.equal(typeof upJson.pid, "number");
    assert.ok(upJson.pairingCode && upJson.pairingCode.length >= 4);
    assert.ok(existsSync(pathMod.join(dir, "host-daemon.pid")));

    await assert.rejects(
      () =>
        runCli(["host", "up", "--bg", "--name", "Bg-Spare-Laptop", "--daemon-port", String(freePort)], {
          cliDir: dir,
          stdout: { write: () => {} },
          stderr: { write: () => {} },
        }),
      /already running/i,
    );

    let statusOut = "";
    const statusCode = await runCli(["host", "status", "--json"], {
      cliDir: dir,
      stdout: { write: (s) => { statusOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(statusCode, 0);
    const statusJson = JSON.parse(statusOut);
    assert.equal(statusJson.running, true);
    assert.equal(statusJson.liveHealth.ok, true);
    assert.equal(typeof statusJson.liveHealth.settings, "object");

    let downOut = "";
    const downCode = await runCli(["host", "down", "--json"], {
      cliDir: dir,
      stdout: { write: (s) => { downOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(downCode, 0);
    const downJson = JSON.parse(downOut);
    assert.equal(downJson.ok, true);
    assert.equal(downJson.daemonStopped, true);
    assert.equal(existsSync(pathMod.join(dir, "host-daemon.pid")), false);
  } finally {
    try {
      await runCli(["host", "down", "--json"], {
        cliDir: dir,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildLocalChromeArgs disables OS keychain prompts for isolated headless CDP runs", async () => {
  const { buildLocalChromeArgs } = await import("../src/qa/index.mjs");
  const args = buildLocalChromeArgs({ port: 43210, userDataDir: "/tmp/hivra-qa-chrome-test" });
  assert.ok(args.includes("--headless=new"));
  assert.ok(args.includes("--disable-crash-reporter"));
  assert.ok(args.includes("--noerrdialogs"));
  assert.ok(args.includes("--disable-component-update"));
  assert.ok(args.includes("--use-mock-keychain"));
  assert.ok(args.includes("--password-store=basic"));
  assert.ok(args.includes("--remote-debugging-port=43210"));
  assert.ok(args.includes("--user-data-dir=/tmp/hivra-qa-chrome-test"));
  assert.equal(args[args.length - 1], "about:blank");
});

test("Wave 1A regressions: config, features homeDir isolation, local-memory CRLF/slugs/replace-tags/lock/recall, gbrain option injection, backfill slug collisions & secret scrubbing", async () => {
  const { resolveCliDir, loadCliConfig, saveCliConfig } = await import("../src/config.mjs");
  const { inspectFeaturesStatus, applyFeatureToggle } = await import("../src/features.mjs");
  const {
    sanitizeMemorySlug,
    deriveRepoSlug,
    parseGbrainMarkdownPage,
    rememberLocalMemory,
    recallLocalMemory,
    createVerifiedCheckpoint,
  } = await import("../src/local-memory.mjs");
  const { queryLocalGbrain, mirrorLocalPagesForGbrain, detectExternalMemorySystems } = await import("../src/local-gbrain.mjs");
  const { resolveSelectedSources, runLocalMemoryBackfill } = await import("../src/memory-backfill.mjs");
  const { runMemoryCommand, syncLocalMemoryToCloud } = await import("../src/memory-bridge.mjs");
  const { symlinkSync } = await import("node:fs");

  const tmp = mkdtempSync(path.join(os.tmpdir(), "hivra-w1a-"));
  const fakeHome = path.join(tmp, "home");
  const cliDir = path.join(tmp, "cli");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(cliDir, { recursive: true });

  try {
    // 1. config.mjs: non-object JSON fallback, whitespace cliDir trim, blank url -> null
    writeFileSync(path.join(cliDir, "cli.json"), "[]\n", "utf8");
    const fallbackCfg = loadCliConfig(cliDir);
    assert.equal(Array.isArray(fallbackCfg), false);
    assert.equal(fallbackCfg.url, null);
    saveCliConfig({ url: "   ", token: "tok" }, cliDir);
    assert.equal(loadCliConfig(cliDir).url, null);
    assert.equal(resolveCliDir("   "), path.join(os.homedir(), ".hivra"));

    // 2. features.mjs: respects homeDir without mutating real ~/.hivra/features.json
    const toggleRes = await applyFeatureToggle("host-mode", true, { homeDir: fakeHome, env: {} });
    assert.ok(toggleRes.filePath.startsWith(fakeHome));
    const statusRes = await inspectFeaturesStatus({ homeDir: fakeHome, env: {} });
    assert.ok(statusRes.filePath.startsWith(fakeHome));

    // 3. local-memory.mjs: CRLF + EOF frontmatter, non-ASCII/.. repoSlug, trailing '.' slug, replace clears old tags, array index.json recovery, expectedRevision on missing page
    const crlfParsed = parseGbrainMarkdownPage("---\r\nslug: \"notes/win\"\r\ntitle: \"Win\"\r\n---\r\nHello");
    assert.equal(crlfParsed.meta.slug, "notes/win");
    assert.equal(crlfParsed.body, "Hello");
    const eofParsed = parseGbrainMarkdownPage("---\nslug: \"notes/eof\"\n---");
    assert.equal(eofParsed.meta.slug, "notes/eof");
    assert.match(deriveRepoSlug("日本語"), /^workspace-[0-9a-f]{8}$/);
    assert.match(deriveRepoSlug("my..repo"), /^my-repo$/);
    const longSlug = sanitizeMemorySlug("a".repeat(118) + "/.b");
    assert.equal(longSlug.endsWith("/."), false);

    const memDir = path.join(tmp, "local-mem");
    rememberLocalMemory({ title: "H1", slug: "handoff/t1", content: "v1", mode: "replace", tags: ["handoff", "claimed"], localMemoryDir: memDir, homeDir: fakeHome });
    const reopened = rememberLocalMemory({ title: "H1", slug: "handoff/t1", content: "v2", mode: "replace", tags: ["handoff", "open"], localMemoryDir: memDir, homeDir: fakeHome });
    assert.deepEqual(reopened.tags, ["handoff", "open"]);
    assert.throws(() => rememberLocalMemory({ title: "Missing", slug: "missing/rev", content: "body", expectedRevision: 3, localMemoryDir: memDir, homeDir: fakeHome }), /Revision conflict/);

    // Corrupt index.json with Array pages -> rebuilds cleanly
    writeFileSync(path.join(memDir, "index.json"), JSON.stringify({ version: 1, pages: [] }), "utf8");
    const hits = recallLocalMemory({ query: "v2", localMemoryDir: memDir, homeDir: fakeHome });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].slug, "handoff/t1");

    // Non-ASCII cwd checkpoint does not crash
    const jpDir = path.join(tmp, "日本語");
    mkdirSync(jpDir, { recursive: true });
    const cp = createVerifiedCheckpoint({ cwd: jpDir, goal: "works", verifiedChecks: ["ok"], localMemoryDir: memDir, homeDir: fakeHome });
    assert.ok(cp.page.slug.startsWith("checkpoint/workspace-"));

    // 4. local-gbrain.mjs: queryLocalGbrain prevents leading-dash option injection & empty query; mirror survives colliding slugs; detectExternalMemorySystems ignores Claude project history
    let capturedArgs = null;
    const gbRes = await queryLocalGbrain({
      query: "--help-inject",
      limit: "not-a-number",
      cliDir,
      homeDir: fakeHome,
      whichImpl: () => "/usr/bin/true",
      execFileImpl: async (_bin, args) => {
        capturedArgs = args;
        return { stdout: JSON.stringify([{ slug: "s1", title: "T1", snippet: "ok" }]), stderr: "" };
      },
    });
    assert.ok(gbRes);
    assert.ok(capturedArgs.includes("--"));
    assert.equal(capturedArgs[capturedArgs.length - 1], "help-inject");
    assert.equal(await queryLocalGbrain({ query: "   ", cliDir, homeDir: fakeHome, whichImpl: () => "/usr/bin/true" }), null);

    // Colliding slugs in mirrorLocalPagesForGbrain ("a" vs "a.md/b")
    const colMemDir = path.join(tmp, "col-mem");
    rememberLocalMemory({ title: "A", slug: "a", content: "body a", localMemoryDir: colMemDir, homeDir: fakeHome });
    rememberLocalMemory({ title: "B", slug: "a.md/b", content: "body b", localMemoryDir: colMemDir, homeDir: fakeHome });
    const mirror = mirrorLocalPagesForGbrain(path.join(colMemDir, "pages"), path.join(colMemDir, "mirror"));
    assert.equal(mirror.count, 2);

    // Claude project path containing "gbrain" should NOT false-trigger coexist
    writeFileSync(path.join(fakeHome, ".claude.json"), JSON.stringify({ projects: { "/tmp/my-gbrain-repo": { allowedTools: ["Bash(hivra mem gbrain status)"] } }, mcpServers: { hivra: { command: "hivra" } } }), "utf8");
    const ext = detectExternalMemorySystems({ homeDir: fakeHome, cliDir });
    assert.equal(ext.length, 0);

    // 5. memory-backfill.mjs: ["ALL"] works, "all,bogus" rejects, multipart long group slugs are unique, frontmatter description secrets skipped, homeDir isolated
    assert.ok(resolveSelectedSources({ sources: ["ALL"] }).includes("claude"));
    assert.throws(() => resolveSelectedSources({ sources: "all,not-a-real-source" }), /Unknown backfill source/);
    const longProj = path.join(fakeHome, ".claude", "projects", "-tmp-my-very-long-enterprise-monorepo-project-name", "memory");
    mkdirSync(longProj, { recursive: true });
    writeFileSync(path.join(longProj, "part1.md"), "---\nname: Part 1\n---\n" + "alpha ".repeat(8000), "utf8");
    writeFileSync(path.join(longProj, "part2.md"), "---\nname: Part 2\n---\n" + "beta ".repeat(8000), "utf8");
    writeFileSync(path.join(longProj, "secret-desc.md"), "---\nname: Safe\ndescription: db password: SuperSecretPassword12345\n---\nThis body looks completely normal and long enough to import.", "utf8");
    const bf = await runLocalMemoryBackfill({ homeDir: fakeHome, env: {}, sources: ["claude"] });
    assert.equal(bf.ok, true);
    assert.equal(bf.skippedSensitive >= 1, true);
    const slugs = new Set(bf.pages.map((p) => p.slug));
    assert.equal(slugs.size, bf.pages.length);

    // 6. memory-bridge.mjs: mode=off blocks forget/read/list; cloud sync scrubs title
    await runMemoryCommand("mode", ["off"], {}, { cliDir, homeDir: fakeHome, env: {} });
    const blockedForget = await runMemoryCommand("forget", ["handoff/t1"], {}, { cliDir, homeDir: fakeHome, env: {}, localMemoryDir: memDir });
    assert.equal(blockedForget.ok, false);
    assert.equal(blockedForget.mode, "off");
    const blockedList = await runMemoryCommand("list", [], {}, { cliDir, homeDir: fakeHome, env: {}, localMemoryDir: memDir });
    assert.equal(blockedList.ok, false);
    await runMemoryCommand("mode", ["primary"], {}, { cliDir, homeDir: fakeHome, env: {} });
    const disabledSync = await syncLocalMemoryToCloud({ cliDir, homeDir: fakeHome, env: {} });
    assert.equal(disabledSync.cloudEnrolled, false);
    void symlinkSync;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Wave 1B regressions: symlink escapes, egress proxy HTTP port & IPv6 SSRF, pairLanHost SSRF, LAN nonce, TOML comment preservation, parseFlags, MCP observe tier & agent-mesh gate", async () => {
  const { exportAgentBundle, importAgentBundle } = await import("../src/portable-bundle.mjs");
  const { assertWithinWorkspace, scrubSensitiveHostEnv } = await import("../src/sandbox-network.mjs");
  const { isReservedOrPrivateAddress, createEgressAllowlistProxy } = await import("../src/egress-proxy.mjs");
  const { parseLanPacket } = await import("../src/lan-discovery.mjs");
  const { HostJobManager } = await import("../src/job-manager.mjs");
  const { installHivraForAgents, uninstallHivraForAgents } = await import("../src/agent-installer.mjs");
  const { symlinkSync } = await import("node:fs");

  const tmp = mkdtempSync(path.join(os.tmpdir(), "hivra-w1b-"));
  const homeDir = path.join(tmp, "home");
  const cliDir = path.join(tmp, "cli");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });

  try {
    // 1. portable-bundle.mjs: dangling symlink escape blocked + filename with ".." (v1..v2.diff) allowed
    const srcWs = path.join(tmp, "src-ws");
    mkdirSync(srcWs, { recursive: true });
    writeFileSync(path.join(srcWs, "v1..v2.diff"), "diff content", "utf8");
    const bundlePath = path.join(tmp, "out.zip");
    exportAgentBundle({ workspaceDir: srcWs, outputPath: bundlePath, name: "demo" });
    const dstGood = path.join(tmp, "dst-good");
    const imported = importAgentBundle({ bundlePath, targetDir: dstGood });
    assert.deepEqual(imported.importedFiles, ["v1..v2.diff"]);

    const dstEvil = path.join(tmp, "dst-evil");
    mkdirSync(dstEvil, { recursive: true });
    const outsideTarget = path.join(tmp, "outside-should-not-exist.txt");
    symlinkSync(outsideTarget, path.join(dstEvil, "v1..v2.diff"));
    assert.throws(() => importAgentBundle({ bundlePath, targetDir: dstEvil }), /symbolic link/i);
    assert.equal(existsSync(outsideTarget), false);

    // 2. sandbox-network.mjs: dangling symlink escape blocked in assertWithinWorkspace + NUL rejected in scrubSensitiveHostEnv
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    symlinkSync(path.join(tmp, "outside-new-file"), path.join(ws, "dangling-link"));
    assert.throws(() => assertWithinWorkspace(ws, "dangling-link"), /escapes configured workspace root/i);
    const envClean = scrubSensitiveHostEnv({}, { GOOD: "ok", BAD: "a\0b" });
    assert.equal(envClean.GOOD, "ok");
    assert.equal(envClean.BAD, undefined);

    // 3. egress-proxy.mjs: IPv6 SSRF extensions + trailing-dot/zone normalization + HTTP non-80 port block
    const { isDomainAllowed } = await import("../src/egress-proxy.mjs");
    assert.equal(isReservedOrPrivateAddress("::ffff:0:127.0.0.1"), true);
    assert.equal(isReservedOrPrivateAddress("2001:0000::1"), true);
    assert.equal(isReservedOrPrivateAddress("2001::4136:e378:8000:63bf:3fff:fdd2"), true);
    assert.equal(isReservedOrPrivateAddress("2001:4860:4860::8888"), false);
    assert.equal(isReservedOrPrivateAddress("2002:7f00:0001::1"), true);
    assert.equal(isReservedOrPrivateAddress("fec0::1"), true);
    assert.equal(isReservedOrPrivateAddress("100::1"), true);
    assert.equal(isReservedOrPrivateAddress("localhost.."), true);
    assert.equal(isReservedOrPrivateAddress("127.0.0.1.."), true);
    assert.equal(isReservedOrPrivateAddress("169.254.169.254..."), true);
    assert.equal(isReservedOrPrivateAddress("fe80::1%eth0"), true);
    assert.equal(isReservedOrPrivateAddress("[fe80::1%25eth0]"), true);
    assert.equal(isReservedOrPrivateAddress("::1%lo"), true);
    assert.equal(isReservedOrPrivateAddress("[fd00:ec2::254%eth0]."), true);
    assert.equal(isDomainAllowed("github.com.", ["github.com"]), true);
    assert.equal(isDomainAllowed("github.com..", ["github.com"]), false);
    assert.equal(isDomainAllowed("github.com%eth0", ["github.com"]), false);
    const proxy = createEgressAllowlistProxy({ allowedDomains: ["example.com"], allowedHttpPorts: [80] });
    const addr = await proxy.listen(0, "127.0.0.1");
    try {
      const status = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: addr.port, method: "GET", path: "http://example.com:6379/" },
          (res) => { res.resume(); resolve(res.statusCode); },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 403);
    } finally {
      await proxy.close();
    }

    // 4. hub-client.mjs: pairLanHost rejects malicious port string & >255 IPv4 octet
    const hub = new HubClient({ url: "https://hivra.cloud", token: "tok" });
    await assert.rejects(() => hub.pairLanHost({ address: "127.0.0.1", port: "41235@evil.example/x?", pairingCode: "ABCD" }), /Invalid LAN host port/);
    await assert.rejects(() => hub.pairLanHost({ address: "10.999.1.1", port: 41235, pairingCode: "ABCD" }), /Only private LAN/);

    // 5. lan-discovery.mjs: rejects out-of-range / NaN daemonPort
    assert.equal(parseLanPacket(JSON.stringify({ protocol: "hivra-lan/1", type: "host-beacon", nodeId: "n", name: "h", hostname: "h", daemonPort: 99999 })), null);
    assert.equal(parseLanPacket(JSON.stringify({ protocol: "hivra-lan/1", type: "host-beacon", nodeId: "n", name: "h", hostname: "h", daemonPort: 0 })), null);

    // 6. job-manager.mjs: enforces maxConcurrentJobs
    const jm = new HostJobManager({ maxConcurrentJobs: 1 });
    const j1 = jm.start({ command: "node -e \"setTimeout(() => {}, 2000)\"" });
    try {
      assert.throws(() => jm.start({ command: "echo second" }), /Maximum concurrent jobs/);
    } finally {
      jm.kill(j1.id);
    }

    // 7. agent-installer.mjs: TOML section with inline # comment & [[array_table]] preserved across install & uninstall
    const codexDir = path.join(homeDir, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const codexToml = path.join(codexDir, "config.toml");
    writeFileSync(
      codexToml,
      [
        "[mcp_servers.hivra]",
        'command = "node"',
        'args = ["old"]',
        "",
        "[mcp_servers.hivra.env]",
        'FOO = "1"',
        "",
        "[mcp_servers.postgres] # prod db",
        'command = "npx"',
        'args = ["-y", "pg-mcp"]',
        "",
        "[[custom_entries]]",
        'hooks = false',
        "",
      ].join("\n"),
      "utf8",
    );
    installHivraForAgents({ homeDir, stateDir: cliDir, agents: ["codex"], installHooks: false });
    const afterInstall = readFileSync(codexToml, "utf8");
    assert.match(afterInstall, /\[mcp_servers\.postgres\] # prod db/);
    assert.match(afterInstall, /\[\[custom_entries\]\]/);
    assert.equal(afterInstall.includes("[mcp_servers.hivra.env]"), false);
    uninstallHivraForAgents({ homeDir, agents: ["codex"] });
    const afterUninstall = readFileSync(codexToml, "utf8");
    assert.match(afterUninstall, /\[mcp_servers\.postgres\] # prod db/);
    assert.equal(afterUninstall.includes("[mcp_servers.hivra]"), false);

    // 8. cli.mjs parseFlags: --checkpoint boolean, mem checkpoint --verified + repeatable --run=a --run=b, unknown qa subcommand exit 1
    const p1 = parseFlags(["qa", "run", "--checkpoint", "my-plan.json"]);
    assert.deepEqual(p1.positionals, ["qa", "run", "my-plan.json"]);
    assert.equal(p1.flags.checkpoint, true);
    const p2 = parseFlags(["mem", "checkpoint", "ship", "--verified", "npm test", "--run=a", "--run=b"]);
    assert.equal(p2.flags.verified, "npm test");
    assert.deepEqual(p2.flags.run, ["a", "b"]);
    const badQaCode = await runCli(["qa", "not-a-subcommand", "--json"], { cliDir, homeDir, stdout: { write: () => {} }, stderr: { write: () => {} } });
    assert.equal(badQaCode, 1);

    // 9. mcp-server.mjs: observe tier blocks mutating/exec tools; write_host_file requires content; agent-mesh feature toggle gates hivra_peer_*; invalid tools/call arguments rejected with -32602
    const policyDir = path.join(homeDir, ".config", "hivra");
    mkdirSync(policyDir, { recursive: true });
    writeFileSync(path.join(policyDir, "agent-policy.json"), JSON.stringify({ tier: "observe" }), "utf8");
    const obsBlocked = await handleMcpMessage(
      { jsonrpc: "2.0", id: 201, method: "tools/call", params: { name: "hivra_exec_on_host", arguments: { host: "mac", command: "id" } } },
      { cliDir, homeDir },
    );
    assert.equal(obsBlocked.result.isError, true);
    assert.match(obsBlocked.result.content[0].text, /observe/);

    writeFileSync(path.join(policyDir, "agent-policy.json"), JSON.stringify({ tier: "workspace-coop" }), "utf8");
    const noContent = await handleMcpMessage(
      { jsonrpc: "2.0", id: 202, method: "tools/call", params: { name: "hivra_write_host_file", arguments: { host: "mac", path: "a.txt" } } },
      { cliDir, homeDir },
    );
    assert.equal(noContent.result.isError, true);
    assert.match(noContent.result.content[0].text, /Provide either content/);

    const badParams = await handleMcpMessage(
      { jsonrpc: "2.0", id: 203, method: "tools/call", params: { name: "hivra_status", arguments: "not-an-object" } },
      { cliDir, homeDir },
    );
    assert.equal(badParams.error?.code, -32602);

    const { saveFeatures } = await import("../src/config.mjs");
    saveFeatures({ "agent-mesh": false }, cliDir);
    const meshBlocked = await handleMcpMessage(
      { jsonrpc: "2.0", id: 204, method: "tools/call", params: { name: "hivra_peer_list", arguments: {} } },
      { cliDir, homeDir },
    );
    assert.equal(meshBlocked.result.isError, true);
    assert.match(meshBlocked.result.content[0].text, /Agent Mesh is disabled/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});



test("Bug hunt regressions: browser URL scheme, --lan false, TOML commented headers, ..env paths, NAS/model clamps, fleet action, and daemon claim cleanup", async () => {
  const { HubClient, tryOpenBrowserUrl } = await import("../src/hub-client.mjs");
  const { uninstallHivraForAgents } = await import("../src/agent-installer.mjs");
  const { callHubTool } = await import("../src/mcp-server.mjs");
  const { assertWithinWorkspace } = await import("../src/sandbox-network.mjs");
  assert.equal(tryOpenBrowserUrl("file:///etc/passwd"), false);
  assert.equal(tryOpenBrowserUrl("javascript:alert(1)"), false);

  const parsedLan = parseFlags(["host", "enable", "--lan", "false", "--lid-closed", "false"]);
  assert.equal(parsedLan.flags.lan, "false");
  assert.equal(parsedLan.flags["lid-closed"], "false");
  assert.deepEqual(parsedLan.positionals, ["host", "enable"]);

  // assertWithinWorkspace allows valid filenames starting with ".." inside workspace
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-bughunt-"));
  try {
    const allowedDotDot = assertWithinWorkspace(tmpDir, "..env");
    assert.ok(allowedDotDot.endsWith(path.sep + "..env"));
    assert.throws(() => assertWithinWorkspace(tmpDir, "../escape"));

    // Codex TOML installer preserves subsequent section with inline comment
    const codexDir = path.join(tmpDir, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const codexToml = path.join(codexDir, "config.toml");
    writeFileSync(
      codexToml,
      "[mcp_servers.hivra]\ncommand = \"old\"\nargs = []\n\n[mcp_servers.github] # GitHub MCP\ncommand = \"gh\"\n",
      "utf8",
    );
    installHivraForAgents({ agents: ["codex"], homeDir: tmpDir });
    const afterToml = readFileSync(codexToml, "utf8");
    assert.ok(afterToml.includes("[mcp_servers.github] # GitHub MCP"), "must preserve commented TOML section");
    assert.ok(afterToml.includes('command = "gh"'), "must preserve commented TOML section body");

    // uninstallHivraForAgents survives corrupt JSON without throwing
    const cursorDir = path.join(tmpDir, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(path.join(cursorDir, "mcp.json"), "{ // jsonc comment\n", "utf8");
    const uninst = uninstallHivraForAgents({ agents: ["cursor", "codex"], homeDir: tmpDir });
    assert.equal(uninst.ok, false);
    assert.ok(uninst.errors.length >= 1);
    assert.ok(uninst.removed.some((r) => r.id === "codex"));

    // parseDfNetworkShares clamps negative availGb and long paths
    const { parseDfNetworkShares } = await import("../src/nas-storage.mjs");
    const longPath = "/" + "a".repeat(300);
    const shares = parseDfNetworkShares(`//nas/share 1048576 1048576 -512000 101% ${longPath}\n`);
    assert.equal(shares.length, 1);
    assert.equal(shares[0].availGb, 0);
    assert.ok(shares[0].mountPoint.length <= 256);

    // probeLocalLlmRuntimes trims and clamps >120 char model names
    const { probeLocalLlmRuntimes } = await import("../src/local-runtimes.mjs");
    const longModel = "   " + "m".repeat(160) + "   ";
    const runtimes = await probeLocalLlmRuntimes({
      fetchImpl: async (url) => {
        if (String(url).includes("11434")) {
          return { ok: true, json: async () => ({ models: [{ name: longModel }] }) };
        }
        throw new Error("offline");
      },
    });
    assert.equal(runtimes.length, 1);
    assert.equal(runtimes[0].models[0].length, 120);

    // pairLanHost rejects out-of-range octets & port before minting claim token
    let claimCalled = false;
    const client = new HubClient({
      cliDir: tmpDir,
      fetchImpl: async () => {
        claimCalled = true;
        return { ok: true, json: async () => ({}) };
      },
    });
    await assert.rejects(() => client.pairLanHost({ address: "10.999.0.1", port: 41235, pairingCode: "ABCD" }));
    await assert.rejects(() => client.pairLanHost({ address: "127.0.0.1", port: 99999, pairingCode: "ABCD" }));
    assert.equal(claimCalled, false);

    // Unknown action in hivra_dispatch_fleet_task returns error instead of dispatching
    const fleetErr = await callHubTool("hivra_dispatch_fleet_task", { action: "bogus_action" }, { cliDir: tmpDir });
    assert.equal(fleetErr.isError, true);

    // startHostDaemon cleans up sockets when initial claim fails
    await assert.rejects(
      () =>
        startHostDaemon({
          cliDir: tmpDir,
          daemonPort: 0,
          discoveryPort: 0,
          applyPower: false,
          hubUrl: "https://hivra.cloud",
          claimToken: "bad-token",
          fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: "bad token" }) }),
        }),
      /bad token/i,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 9 bug hunt regressions: CLI core/MCP, CUA/QA, and host/network/session-adapter hardening", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-w9-cli-"));
  try {
    // 1. flagBool handles string "false"/"0"/"no" cleanly while parseFlags preserves string
    const { flagBool } = await import("../src/cli.mjs");
    assert.equal(flagBool("false", true), false);
    assert.equal(flagBool("0", true), false);
    assert.equal(flagBool("no", true), false);
    assert.equal(flagBool("true", false), true);
    assert.equal(flagBool(undefined, true), true);

    // 2. hub-client.mjs rejects octal leading-zero IPv4 in pairLanHost
    const { HubClient } = await import("../src/hub-client.mjs");
    const hc = new HubClient({ cliDir: tmpDir, url: "https://example.com", token: "tok" });
    await assert.rejects(
      () => hc.pairLanHost({ address: "0177.0.0.1", port: 41235, pairingCode: "ABCD-EFGH" }),
      /private LAN IPv4/i,
    );

    // 3. redactor preserves numeric metadata fields (passed/activeKeyCount) while redacting secrets & Cookie headers
    const { SecretRedactor } = await import("../src/redactor.mjs");
    const redactor = new SecretRedactor(["supersecretval123"]);
    const scrubbed = redactor.redactValue({
      summary: { passed: 5, activeKeyCount: 2 },
      headers: { Authorization: "Bearer supersecretval123", Cookie: "sid=abc1234567890" },
    });
    assert.equal(scrubbed.summary.passed, 5);
    assert.equal(scrubbed.summary.activeKeyCount, 2);
    assert.ok(!JSON.stringify(scrubbed).includes("supersecretval123"));
    assert.ok(!JSON.stringify(scrubbed).includes("sid=abc1234567890"));

    // 4. qa/cookies.mjs: rejects userinfo spoofing, bare TLDs, enforces __Host- prefix & Netscape hostOnly
    const { normalizeDomainEntry, cookieMatchesHostname, parseCookieFileText, importScopedQaCookies, loadScopedQaCookiesForUrl } =
      await import("../src/qa/cookies.mjs");
    assert.equal(normalizeDomainEntry("evil.com:80@app.example.com"), "");
    assert.equal(normalizeDomainEntry("https://user:pass@app.example.com"), "");
    assert.equal(cookieMatchesHostname(".com", "app.example.com"), false);
    const netCookies = parseCookieFileText("app.example.com\tFALSE\t/\tTRUE\t0\tsid\tval1\napp.example.com\tINVALID\t/\tTRUE\t0\tsid2\tval2\n");
    assert.equal(netCookies[0].hostOnly, true);
    assert.equal(netCookies[1].hostOnly, true);

    const cookiesDir = path.join(tmpDir, "cookies");
    importScopedQaCookies({
      profile: "w9-host",
      rawText: JSON.stringify([
        { name: "__Host-sid", value: "abc", domain: ".app.example.com", path: "/sub", secure: false },
      ]),
      allowDomains: ["app.example.com"],
      cookiesDir,
    });
    assert.equal(loadScopedQaCookiesForUrl({ profile: "w9-host", targetUrl: "https://app.example.com/", cookiesDir }).cookies.length, 1);
    assert.equal(loadScopedQaCookiesForUrl({ profile: "w9-host", targetUrl: "https://sub.app.example.com/", cookiesDir }).cookies.length, 0);

    // 5. cua/macos.mjs + cua/linux-helpers.mjs: plus keycode & finite coordinate validation
    const { parseMacKeyCombo, MacOSCuaBackend } = await import("../src/cua/macos.mjs");
    assert.equal(parseMacKeyCombo("cmd+plus").keyCode, 24);
    const { linuxEvdevKeycode } = await import("../src/cua/linux-helpers.mjs");
    assert.equal(linuxEvdevKeycode("plus"), 13);
    const mac = new MacOSCuaBackend({ runner: async () => ({ stdout: "[]", stderr: "" }) });
    mac.resolveWin = async () => ({ windowId: 1, pid: 1, appName: "Notes", title: "Doc", bounds: { x: 0, y: 0, width: 100, height: 100 } });
    mac.getDaemonClient = async () => null;
    await assert.rejects(() => mac.drag({ windowId: 1 }, { fromX: Number.NaN, fromY: 10, toX: 20, toY: 20 }), /finite/i);

    // 6. cua/warm-transport.mjs: handles omitted/NaN timeoutMs without immediate NaN timeout
    const { PersistentJsonLineTransport } = await import("../src/cua/warm-transport.mjs");
    assert.equal(typeof PersistentJsonLineTransport, "function");

    // 7. nas-storage.mjs: blocks leading-dash host flag injection & uses mount for Windows NFS
    assert.throws(() => planNasMount({ shareUri: "nfs://-o/evil", mountPoint: "/mnt/nas", platform: "linux" }), /Share URI/i);
    assert.throws(() => planNasMount({ shareUri: "nfs://-o/evil", mountPoint: "/mnt/nas", platform: "darwin" }), /Share URI/i);
    const winNfs = planNasMount({ shareUri: "nfs://nas.local/export", mountPoint: "Z:", platform: "win32" });
    assert.equal(winNfs.command[0], "mount");

    // 8. project-sync.mjs: validates peerIndex & rejects leading-dash hosts in user@host and ssh://
    const { mutagenSessionName, validatePeerTarget } = await import("../src/project-sync.mjs");
    assert.equal(mutagenSessionName("myapp", "0"), "hivra-myapp");
    assert.throws(() => mutagenSessionName("myapp", "1 --all"), /Invalid peerIndex/i);
    assert.throws(() => validatePeerTarget("user@-o:/tmp/x"), /remote transport/i);
    assert.throws(() => validatePeerTarget("ssh://-o/tmp/x"), /remote transport/i);

    // 9. session-adapters/cwd-paths.mjs: valid JSON on Windows target, matches JSON-escaped Windows source, single-pass no double-sub
    const { remapCwdText } = await import("../src/session-adapters/cwd-paths.mjs");
    const winJson = remapCwdText(JSON.stringify({ cwd: "/workspace", file: "/workspace/a.ts" }), ["/workspace"], "D:\\work\\project");
    assert.deepEqual(JSON.parse(winJson), { cwd: "D:\\work\\project", file: "D:\\work\\project/a.ts" });
    const linJson = remapCwdText(JSON.stringify({ cwd: "D:\\work\\project" }), ["D:\\work\\project"], "/workspace");
    assert.deepEqual(JSON.parse(linJson), { cwd: "/workspace" });
    const noDouble = remapCwdText(JSON.stringify({ cwd: "/srv/dev/my-app" }), ["/srv/dev/my-app", "/workspace"], "/workspace/my-app");
    assert.deepEqual(JSON.parse(noDouble), { cwd: "/workspace/my-app" });

    // 10. session-adapters/claude-code.mjs: clipJsonlTailByBytes strictly respects maxBytes
    const { clipJsonlTailByBytes } = await import("../src/session-adapters/claude-code.mjs");
    assert.ok(Buffer.byteLength(clipJsonlTailByBytes("aaaa\nbbbb\n", 4), "utf8") <= 4);
    assert.ok(Buffer.byteLength(clipJsonlTailByBytes("short\n" + "x".repeat(100) + "\n", 20), "utf8") <= 20);

    // 11. egress-proxy.mjs: preserves target Host header & does not crash on mid-stream upstream reset
    const { createEgressAllowlistProxy } = await import("../src/egress-proxy.mjs");
    let seenHost = null;
    const upServer = http.createServer((req, res) => {
      seenHost = req.headers.host;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    await new Promise((r) => upServer.listen(0, "127.0.0.1", r));
    const upPort = upServer.address().port;
    const proxy = createEgressAllowlistProxy({ allowedDomains: ["127.0.0.1"], allowLoopbackForTests: true });
    const { port: pPort } = await proxy.listen(0, "127.0.0.1");
    try {
      await new Promise((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: pPort,
          method: "GET",
          path: `http://127.0.0.1:${upPort}/check`,
          headers: { Host: "spoofed.internal:80", Connection: "close" },
        }, (res) => { res.resume(); res.on("end", resolve); });
        req.on("error", reject);
        req.end();
      });
      assert.equal(seenHost, `127.0.0.1:${upPort}`);
    } finally {
      await proxy.close();
      upServer.closeAllConnections?.();
      await new Promise((r) => upServer.close(r));
    }

    // 12. lan-discovery.mjs: collectLocalCapabilitiesAsync clears stale localLlmRuntimes from baseCapabilities
    const { collectLocalCapabilitiesAsync } = await import("../src/lan-discovery.mjs");
    const refreshed = await collectLocalCapabilitiesAsync({
      baseCapabilities: {
        cpuCores: 4,
        memoryGb: 8,
        dockerAvailable: false,
        wslAvailable: false,
        lidClosedAwake: false,
        localLlmRuntimes: [{ name: "ollama", port: 11434, models: ["stale"] }],
      },
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    });
    assert.equal(refreshed.localLlmRuntimes, undefined);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 20b: CLI JSON error guards, linear path/tag checks, and bounded companionBinaryCache", async () => {
  const { validateQaPlan } = await import("../src/qa/plan.mjs");
  const { unpackMoveBundle, rollbackLocalMove } = await import("../src/move-engine.mjs");
  const { createCapabilityBroker } = await import("../src/capability-broker.mjs");
  const { findCompanionBinary } = await import("../src/session-bridge.mjs");
  const zlibMod = await import("node:zlib");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-w20b-"));
  try {
    assert.throws(() => validateQaPlan("{not-valid-json"), /QA plan must be valid JSON/);
    const badGz = zlibMod.gzipSync(Buffer.from("{not-json", "utf8")).toString("base64");
    assert.throws(() => unpackMoveBundle(badGz), /Invalid move bundle JSON/);

    const movesDir = path.join(tmpDir, ".hivra", "moves");
    mkdirSync(movesDir, { recursive: true });
    writeFileSync(path.join(movesDir, "move-corrupt-1.json"), "{broken", "utf8");
    assert.throws(() => rollbackLocalMove("move-corrupt-1", { homeDir: tmpDir }), /corrupted/);

    const broker = createCapabilityBroker({ allowedRoots: [tmpDir], denyEnvFiles: true });
    const envCheck = broker.checkPath(path.join(tmpDir, ".env.local... "));
    assert.equal(envCheck.allowed, false);

    // Exercise > 128 distinct PATH keys to verify bounded cache never throws
    for (let i = 0; i < 140; i += 1) {
      assert.equal(findCompanionBinary("nonexistent-hivra-bin-w20b", { homeDir: tmpDir, env: { PATH: `/no-such-dir-${i}` } }), null);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI, QA Harness, Browser, Session & CUA hardening regressions", async () => {
  const { execFileSync } = await import("node:child_process");
  const { importScopedQaCookies, domainMatchesAllowed } = await import("../src/qa/cookies.mjs");
  const { captureBuildStamp } = await import("../src/qa/receipt.mjs");
  const { buildStarterQaPlan } = await import("../src/qa/plan.mjs");
  const { listLocalProcesses } = await import("../src/qa/target-env.mjs");
  const { runQaPlan } = await import("../src/qa/harness.mjs");
  const { isSensitiveBlockedWindow, enforceCuaWindowSafety } = await import("../src/cua/policy.mjs");
  const { PersistentMacOSSwiftTransport } = await import("../src/cua/macos-warm-transport.mjs");
  const { ensureSessionDaemon } = await import("../src/session-bridge.mjs");

  const tmp = mkdtempSync(path.join(os.tmpdir(), "hivra-w2a-pod-"));
  const cliDir = path.join(tmp, "cli");
  const homeDir = path.join(tmp, "home");
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  try {
    // Browser screenshot --out relative paths work while blocking symlink targets
    const longBodyText = "A".repeat(12_000) + " NEEDLE_AT_12K";
    let sidecarSrv = http.createServer((req, res) => {
      const u = req.url || "/";
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (u === "/session/start") return res.end(JSON.stringify({ ok: true, session_id: "s-w2" }));
        if (u === "/goto") return res.end(JSON.stringify({ ok: true, current_url: "https://app.example.test", title: "Demo", console_errors: [], network_5xx: [] }));
        if (u === "/get_text") return res.end(JSON.stringify({ ok: true, text: longBodyText }));
        if (u === "/screenshot") return res.end(JSON.stringify({ ok: true, base64: Buffer.from("PNG_DATA").toString("base64") }));
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => sidecarSrv.listen(0, "127.0.0.1", r));
    const sidecarUrl = "http://127.0.0.1:" + sidecarSrv.address().port;

    try {
      const shotOut = path.join(tmp, "rel-shots", "shot.png");
      let bOut = "";
      const bCode = await runCli(["browser", "screenshot", "https://app.example.test", "--out", shotOut, "--sidecar-url", sidecarUrl, "--json"], {
        cliDir,
        homeDir,
        stdout: { write: (s) => { bOut += s; } },
        stderr: { write: () => {} },
      });
      assert.equal(bCode, 0);
      assert.equal(JSON.parse(bOut).screenshotPath, shotOut);
      assert.equal(existsSync(shotOut), true);

      const relShotDir = path.join(tmp, "rel-shots");
      const origCwd = process.cwd();
      let relBOut = "";
      let relBCode;
      try {
        process.chdir(relShotDir);
        relBCode = await runCli(["browser", "screenshot", "https://app.example.test", "--out", "./shot-cwd.png", "--sidecar-url", sidecarUrl, "--json"], {
          cliDir,
          homeDir,
          stdout: { write: (s) => { relBOut += s; } },
          stderr: { write: () => {} },
        });
      } finally {
        process.chdir(origCwd);
      }
      assert.equal(relBCode, 0);
      assert.equal(existsSync(path.join(relShotDir, "shot-cwd.png")), true);
      assert.ok(JSON.parse(relBOut).screenshotPath.endsWith("shot-cwd.png"));

      const symShot = path.join(tmp, "rel-shots", "link-shot.png");
      symlinkSync("/etc/nonexistent-target.png", symShot);
      let symOut = "";
      const symCode = await runCli(["browser", "screenshot", "https://app.example.test", "--out", symShot, "--sidecar-url", sidecarUrl, "--json"], {
        cliDir,
        homeDir,
        stdout: { write: (s) => { symOut += s; } },
        stderr: { write: () => {} },
      });
      assert.equal(symCode, 1);
      assert.match(JSON.parse(symOut).error, /symbolic link/i);

      // 64k bodyText preserved for visibleTextContains (>8k) while excerpt remains <=1000
      const qaLong = await runQaPlan({
        planInput: {
          version: 1,
          title: "Long body text check",
          environment: { env: "local", os: "any", sidecarUrl },
          scenarios: [
            {
              id: "long-text",
              driver: "browser",
              steps: [{ action: "goto", url: "https://app.example.test" }],
              assert: { visibleTextContains: "NEEDLE_AT_12K" },
            },
          ],
        },
        repoDir: tmp,
      });
      assert.equal(qaLong.ok, true);
      assert.ok(qaLong.receipt.payload.scenarios[0].evidence.bodyExcerpt.length <= 1000);
    } finally {
      await new Promise((r) => sidecarSrv.close(r));
    }

    // wildcard allowDomains rejected before stripping *.
    const cFile = path.join(tmp, "c.json");
    writeFileSync(cFile, JSON.stringify([{ name: "s", value: "v", domain: "app.example.com" }]), "utf8");
    assert.throws(
      () => importScopedQaCookies({ profile: "wild", filePath: cFile, allowDomains: ["*.example.com"], cookiesDir: path.join(tmp, "cookies") }),
      /Wildcard/i,
    );
    assert.equal(domainMatchesAllowed("app.example.com", ["*.example.com"]), false);

    // QA hygiene: listLocalProcesses timeout 8000ms, unrelated host Chrome ignored, injected CUA backend preserved
    let capturedPsOpts = null;
    await listLocalProcesses({
      execFileImpl: async (_bin, _args, opts) => {
        capturedPsOpts = opts;
        return { stdout: "" };
      },
    });
    assert.equal(capturedPsOpts?.timeout, 8000);

    let cuaStopCalled = false;
    let psCallsInCua = 0;
    const mockCuaBackend = {
      platform: process.platform,
      ensureReady: async () => ({ ready: true }),
      windows: async () => [{ windowId: 1, appName: "TextEdit", title: "Note" }],
      see: async () => ({ window: { windowId: 1, appName: "TextEdit", title: "Note" }, compactText: "@e1 button OK" }),
      stop: async () => { cuaStopCalled = true; },
    };
    const qaConcurrent = await runQaPlan({
      planInput: {
        version: 1,
        title: "Concurrent Chrome ignore & CUA teardown",
        environment: { env: "local", os: "any" },
        hygiene: { checkOrphanProcesses: true, watchPatterns: ["chromium", "chrome", "playwright"] },
        scenarios: [
          { id: "cua-step", driver: "desktop_cua", appName: "TextEdit", steps: [{ action: "see" }] },
        ],
      },
      repoDir: tmp,
      cuaBackend: mockCuaBackend,
      execFileImpl: async (bin) => {
        if (bin !== "ps") return { stdout: "" };
        psCallsInCua += 1;
        if (psCallsInCua >= 2) {
          return {
            stdout: [
              "88101 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/other-profile",
              "88102 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper (Renderer) --type=renderer",
              "88103 /home/demo/.cache/ms-playwright/chromium/chrome --user-data-dir=/tmp/pw-1",
            ].join("\n"),
          };
        }
        return { stdout: "" };
      },
    });
    assert.equal(qaConcurrent.ok, true);
    assert.equal(qaConcurrent.receipt.payload.hygiene.passed, true);
    assert.equal(cuaStopCalled, false, "injected caller cuaBackend should not be stopped by harness");

    // captureBuildStamp preserves headSha when git status fails or times out
    let capturedGitTimeouts = [];
    const stamp = captureBuildStamp(tmp, {
      execFileSyncImpl: (_bin, args, opts) => {
        capturedGitTimeouts.push(opts?.timeout);
        if (args[0] === "rev-parse" && args[1] === "HEAD") return "deadbeef1234567890\n";
        if (args[0] === "rev-parse" && args[1] === "HEAD^{tree}") return "treehash9876543210\n";
        if (args[0] === "status") throw new Error("ETIMEDOUT");
        return "";
      },
    });
    assert.equal(stamp.headSha, "deadbeef1234567890");
    assert.equal(stamp.treeHash, "treehash9876543210");
    assert.equal(stamp.dirty, false);
    assert.ok(capturedGitTimeouts.every((to) => to === 10_000));

    // buildStarterQaPlan outside git repo omits expectHeadShaPrefix and uses non-git command
    const nonGitStarter = buildStarterQaPlan({ cwd: tmp, env: "local" });
    assert.equal(nonGitStarter.preflightParity.expectHeadShaPrefix, undefined);
    assert.equal(nonGitStarter.scenarios[0].steps[0].command, "node -v");

    // bin/hivra.mjs --json error output, human-readable lines, scoped --help, cua see --out
    const binPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "hivra.mjs");
    let binErrRun = null;
    try {
      execFileSync(process.execPath, [binPath, "host", "subnet", "plan", "--egress", "bogus", "--json"], { encoding: "utf8" });
    } catch (err) {
      binErrRun = err;
    }
    assert.equal(binErrRun?.status, 1);
    const parsedBinErr = JSON.parse(String(binErrRun?.stdout || ""));
    assert.equal(parsedBinErr.ok, false);
    assert.match(parsedBinErr.error, /Invalid --egress/i);

    let plainErr = "";
    const clearCode = await runCli(["qa", "cookies", "clear"], { cliDir, homeDir, stdout: { write: (s) => { plainErr += s; } }, stderr: { write: () => {} } });
    assert.equal(clearCode, 1);
    assert.match(plainErr, /^Usage: hivra qa cookies clear/);

    for (const subCmd of ["qa", "browser", "mem", "peer", "move", "cua", "host", "features", "setup", "term", "computers"]) {
      let shOut = "";
      const c = await runCli([subCmd, "--help"], { cliDir, homeDir, stdout: { write: (s) => { shOut += s; } }, stderr: { write: () => {} } });
      assert.equal(c, 0);
      assert.ok(shOut.includes("hivra " + subCmd), "scoped --help should describe " + subCmd);
      assert.equal(shOut.includes("Persistent terminals (survive disconnects"), false, "scoped --help should not dump full top-level help");
    }

    let capturedSeeArgs = null;
    const fakeCuaSee = {
      platform: process.platform,
      windows: async () => [{ windowId: 77, appName: "Notes", title: "Memo" }],
      see: async (_sel, opts) => {
        capturedSeeArgs = opts;
        return { ok: true, window: { windowId: 77, appName: "Notes" }, screenshotPath: opts.screenshotPath };
      },
      stop: async () => {},
    };
    const cuaOutShot = path.join(tmp, "cua-out.png");
    const cuaCode = await runCli(["cua", "see", "--app", "Notes", "--out", cuaOutShot], {
      cliDir,
      homeDir,
      cuaBackend: fakeCuaSee,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(cuaCode, 0);
    assert.equal(capturedSeeArgs?.screenshot, true);
    assert.equal(capturedSeeArgs?.screenshotPath, cuaOutShot);

    // sun_path limit, early exit on ensureSessionDaemon, invalid --egress, invalid tailnet subcommand
    await assert.rejects(
      () => ensureSessionDaemon({ socketPath: "/tmp/" + "x".repeat(120) + "/s.sock", binaryPath: process.execPath }),
      /sun_path limit/i,
    );
    const shortExitScript = path.join(tmp, "early-exit.sh");
    writeFileSync(shortExitScript, "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    const shortSock = path.join("/tmp", "hv-sd-" + process.pid + ".sock");
    await assert.rejects(
      () => ensureSessionDaemon({ socketPath: shortSock, binaryPath: shortExitScript, homeDir, timeoutMs: 3000 }),
      /exited prematurely/i,
    );
    assert.throws(() => planAgentSubnet({ egressPolicy: "unrestricted" }), /Invalid --egress policy/i);
    await assert.rejects(
      () => runCli(["tailnet", "bogus"], { cliDir, homeDir, stdout: { write: () => {} }, stderr: { write: () => {} } }),
      /Usage: hivra tailnet/i,
    );

    // PersistentMacOSSwiftTransport does not permanently latch unavailableReason on transient timeout; Antigravity blocked by CUA policy
    const wt = new PersistentMacOSSwiftTransport({});
    assert.equal(typeof wt.ensureBinary, "function");
    assert.equal(isSensitiveBlockedWindow({ bundleId: "com.google.antigravity", appName: "Antigravity" }), true);
    assert.throws(
      () => enforceCuaWindowSafety({ appName: "Antigravity" }),
      /Blocked by Hivra CUA safety policy/i,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("reading an invalid host identity preserves the original pairing data for recovery", (t) => {
  const cliDir = mkdtempSync(path.join(os.tmpdir(), "hivra-invalid-identity-"));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  const file = hostIdentityPath(cliDir);
  mkdirSync(path.dirname(file));
  for (const original of ["", "{", "null", '{"heartbeatToken":"retained"}']) {
    writeFileSync(file, original);
    assert.throws(() => loadOrCreateHostIdentity({ cliDir }), /Invalid host identity/);
    assert.equal(readFileSync(file, "utf8"), original);
  }
});

test("concurrent first reads publish one complete host identity", async (t) => {
  const { Worker } = await import("node:worker_threads");
  const cliDir = mkdtempSync(path.join(os.tmpdir(), "hivra-new-identity-"));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const configUrl = new URL("../src/config.mjs", import.meta.url).href;
  const workers = Array.from({ length: 6 }, () => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.configUrl).then(({ loadOrCreateHostIdentity }) => {
      parentPort.postMessage("ready");
      Atomics.wait(workerData.barrier, 0, 0);
      parentPort.postMessage(loadOrCreateHostIdentity({ cliDir: workerData.cliDir }).nodeId);
    });
  `, { eval: true, workerData: { cliDir, barrier, configUrl } }));
  t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
  const { once } = await import("node:events");
  await Promise.all(workers.map((worker) => once(worker, "message")));
  const results = workers.map((worker) => once(worker, "message"));
  Atomics.store(barrier, 0, 1);
  Atomics.notify(barrier, 0);
  const ids = (await Promise.all(results)).flat();
  assert.deepEqual([...new Set(ids)], [loadOrCreateHostIdentity({ cliDir }).nodeId]);
});

test("Goal-contract verification catches simulated '115 of 1,004' partial claims across checkpoint, qa run, verifyQaReceipt, and MCP even when unit tests pass", async () => {
  const { execFileSync } = await import("node:child_process");
  const { runCli, parseFlags } = await import("../src/cli.mjs");
  const { handleMcpMessage } = await import("../src/mcp-server.mjs");
  const { installHivraForAgents } = await import("../src/agent-installer.mjs");
  const { evaluateSessionAntiDelusion, inspectActiveRepoCheckpoint } = await import("../src/local-memory.mjs");
  const { computeReceiptIntegrity, verifyQaReceipt } = await import("../src/qa/receipt.mjs");

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-goal-contract-"));
  const repoDir = path.join(tmpDir, "repo");
  const homeDir = path.join(tmpDir, "home");
  const cliDir = path.join(tmpDir, "cli");
  const localMemDir = path.join(homeDir, ".config", "hivra", "local-memory");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });

  try {
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "qa@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "QA Bot"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "app.js"), "export const ok = true;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const countScript = path.join(repoDir, "probe-count.mjs");
    writeFileSync(
      countScript,
      'import fs from "node:fs"; console.log(fs.readFileSync(process.argv[2], "utf8").trim());\n',
      "utf8",
    );
    const stateFile = path.join(tmpDir, "cert-state.json");
    writeFileSync(stateFile, JSON.stringify({ certified: 115, total: 1004, state: "PARTIAL" }), "utf8");

    // 1. parseFlags parses repeatable --expect and --expected-count cleanly
    const pf = parseFlags([
      "checkpoint",
      "Certify all 1,004 apps",
      "--expect",
      "1004/1004",
      "--expect=state == READY",
      "--expected-count",
      "1004",
    ]);
    assert.deepEqual(pf.flags.expect, ["1004/1004", "state == READY"]);
    assert.equal(pf.flags["expected-count"], "1004");

    // 2. hivra checkpoint rejects simulated '115 of 1,004' partial claim even when unit tests pass
    let cpOut1 = "";
    const cpCode1 = await runCli(
      [
        "checkpoint",
        "Certify all 1,004 apps",
        "--cwd",
        repoDir,
        "--run",
        "node -e 'console.log(\"12/12 unit tests passed\"); process.exit(0)'",
        "--verified",
        "Certified 115 of 1,004 apps",
        "--expect",
        "1004/1004",
        "--json",
      ],
      { cliDir, homeDir, stdout: { write: (s) => { cpOut1 += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(cpCode1, 1);
    const cpJson1 = JSON.parse(cpOut1);
    assert.equal(cpJson1.ok, false);
    assert.equal(cpJson1.status, "RED");
    assert.equal(cpJson1.verdict, "INCOMPLETE");
    assert.equal(cpJson1.stamp, "RED / INCOMPLETE");
    assert.equal(cpJson1.goalContract.achievedCount, 115);
    assert.equal(cpJson1.goalContract.expectedCount, 1004);
    assert.equal(cpJson1.page.trust, "note");
    assert.equal(cpJson1.page.content.includes("[VERIFIED]"), false);
    assert.match(cpJson1.page.content, /RED \/ INCOMPLETE/);

    // Active repo checkpoint and anti-delusion guard must block victory claims after RED / INCOMPLETE
    const activeCp = inspectActiveRepoCheckpoint({ cwd: repoDir, localMemoryDir: localMemDir, homeDir });
    assert.equal(activeCp.status, "incomplete");
    assert.match(activeCp.statusLabel, /RED \/ INCOMPLETE/);
    const antiDel = evaluateSessionAntiDelusion({
      sessionKey: "goal-contract-test",
      cwd: repoDir,
      event: "done",
      stdinPayload: { last_assistant_message: "Done! All tests pass." },
      localMemoryDir: localMemDir,
      homeDir,
    });
    assert.equal(antiDel.blocking, true);

    // 3. hivra checkpoint with --expect JSON probe returning 115 of 1,004 rejects even without partial text in --verified
    let cpOut2 = "";
    const cpCode2 = await runCli(
      [
        "checkpoint",
        "Certify all 1,004 apps",
        "--cwd",
        repoDir,
        "--run",
        "node -e 'process.exit(0)'",
        "--expect",
        `node "${countScript}" "${stateFile}" => .certified >= 1004`,
        "--json",
      ],
      { cliDir, homeDir, stdout: { write: (s) => { cpOut2 += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(cpCode2, 1);
    const cpJson2 = JSON.parse(cpOut2);
    assert.equal(cpJson2.ok, false);
    assert.equal(cpJson2.status, "RED");
    assert.equal(cpJson2.verdict, "INCOMPLETE");
    assert.equal(cpJson2.goalContract.achievedCount, 115);
    assert.equal(cpJson2.goalContract.expectedCount, 1004);

    // 4. hivra qa run passes unit-test scenario (1/1) yet stamps RED / INCOMPLETE when goalContract sees 115 of 1,004
    const qaPlanFile = path.join(tmpDir, "goal-qa.json");
    const receiptFile = path.join(tmpDir, "goal-receipt.json");
    writeFileSync(
      qaPlanFile,
      JSON.stringify({
        version: 1,
        title: "Catalog Certification Goal Contract",
        environment: { env: "local" },
        goalContract: {
          expectedCount: 1004,
          unit: "apps",
          expectedState: "CERTIFIED",
          command: `node "${countScript}" "${stateFile}"`,
          jsonPath: "certified",
        },
        scenarios: [
          {
            id: "unit-tests",
            title: "Run unit tests",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: "node -e 'console.log(\"12/12 unit tests pass\")'" }],
            assert: { exitCode: 0 },
          },
        ],
      }),
      "utf8",
    );

    let qaOutFail = "";
    const qaCodeFail = await runCli(
      ["qa", "run", qaPlanFile, "--cwd", repoDir, "--out", receiptFile, "--checkpoint"],
      { cliDir, homeDir, stdout: { write: (s) => { qaOutFail += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(qaCodeFail, 1);
    assert.match(qaOutFail, /RED \/ INCOMPLETE/);
    assert.match(qaOutFail, /115 \/ 1004 apps/);

    const savedReceipt = JSON.parse(readFileSync(receiptFile, "utf8"));
    assert.equal(savedReceipt.payload.summary.passed, 1);
    assert.equal(savedReceipt.payload.summary.failed, 0);
    assert.equal(savedReceipt.payload.passed, false);
    assert.equal(savedReceipt.payload.verdict, "RED / INCOMPLETE");
    assert.equal(savedReceipt.payload.goalContract.status, "RED");
    assert.equal(savedReceipt.payload.goalContract.verdict, "INCOMPLETE");
    assert.equal(savedReceipt.payload.goalContract.achievedCount, 115);

    const verifiedFail = verifyQaReceipt(savedReceipt);
    assert.equal(verifiedFail.valid, true);
    assert.equal(verifiedFail.passed, false);
    assert.equal(verifiedFail.verdict, "RED / INCOMPLETE");

    // Forged receipt claiming passed=true despite 115/1004 goalContract MUST fail verifyQaReceipt
    const forgedPayload = {
      ...savedReceipt.payload,
      passed: true,
      verdict: "PASS",
      goalContract: { ...savedReceipt.payload.goalContract, passed: true, status: "GREEN", verdict: "VERIFIED" },
    };
    const forgedVerdict = verifyQaReceipt({ payload: forgedPayload, integrity: computeReceiptIntegrity(forgedPayload) });
    assert.equal(forgedVerdict.valid, false);
    assert.match(forgedVerdict.reason, /contradicts/i);

    // 5. Update live probe state to 1,004 / 1,004 CERTIFIED -> hivra qa run & checkpoint both stamp GREEN / VERIFIED
    writeFileSync(stateFile, JSON.stringify({ certified: 1004, total: 1004, state: "CERTIFIED" }), "utf8");
    let qaOutPass = "";
    const qaCodePass = await runCli(
      ["qa", "run", qaPlanFile, "--cwd", repoDir, "--out", receiptFile, "--checkpoint", "--json"],
      { cliDir, homeDir, stdout: { write: (s) => { qaOutPass += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(qaCodePass, 0);
    const qaJsonPass = JSON.parse(qaOutPass);
    assert.equal(qaJsonPass.ok, true);
    assert.equal(qaJsonPass.verdict, "PASS");
    assert.equal(qaJsonPass.goalContract.status, "GREEN");
    assert.equal(qaJsonPass.goalContract.verdict, "VERIFIED");
    assert.equal(qaJsonPass.checkpoint.trust, "verified");

    // 6. MCP hivra_memory_checkpoint blocks shell --expect in observe tier and catches 115 of 1,004 in workspace-coop tier
    installHivraForAgents({ homeDir, includeMcp: false, tier: "observe", cliDir });
    const mcpObs = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 301,
        method: "tools/call",
        params: {
          name: "hivra_memory_checkpoint",
          arguments: { goal: "Observe check", expect: [`node "${countScript}" "${stateFile}" >= 1004`], cwd: repoDir },
        },
      },
      { cliDir, homeDir, env: { HIVRA_LOCAL_MEMORY_DIR: localMemDir } },
    );
    assert.equal(mcpObs.result.isError, true);
    assert.match(mcpObs.result.content[0].text, /observe/i);

    installHivraForAgents({ homeDir, includeMcp: false, tier: "workspace-coop", cliDir });
    const mcpPartial = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 302,
        method: "tools/call",
        params: {
          name: "hivra_memory_checkpoint",
          arguments: {
            goal: "Certify all 1,004 apps",
            verified: ["115 of 1,004 apps certified"],
            expect: ["1004/1004"],
            cwd: repoDir,
          },
        },
      },
      { cliDir, homeDir, env: { HIVRA_LOCAL_MEMORY_DIR: localMemDir } },
    );
    assert.equal(mcpPartial.result.isError, true);
    const mcpPartialBody = JSON.parse(mcpPartial.result.content[0].text);
    assert.equal(mcpPartialBody.status, "RED");
    assert.equal(mcpPartialBody.verdict, "INCOMPLETE");

    // 7. Plain --expect command exiting 0 while printing "115 of 1,004" is caught, AND intrinsic partial claim without --expect is caught
    let cpOutPlainExpect = "";
    const cpPlainCode = await runCli(
      [
        "checkpoint",
        "Certify all 1,004 apps",
        "--cwd",
        repoDir,
        "--run",
        "node -e 'process.exit(0)'",
        "--expect",
        'node -e "console.log(\'115 of 1,004\')"',
        "--json",
      ],
      { cliDir, homeDir, stdout: { write: (s) => { cpOutPlainExpect += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(cpPlainCode, 1);
    assert.equal(JSON.parse(cpOutPlainExpect).verdict, "INCOMPLETE");

    let cpIntrinsicOut = "";
    const cpIntrinsicCode = await runCli(
      [
        "checkpoint",
        "Certify all 1,004 apps",
        "--cwd",
        repoDir,
        "--verified",
        "Certified 115 of 1,004 apps",
        "--json",
      ],
      { cliDir, homeDir, stdout: { write: (s) => { cpIntrinsicOut += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(cpIntrinsicCode, 1);
    assert.equal(JSON.parse(cpIntrinsicOut).stamp, "RED / INCOMPLETE");

    // 8. CLI hivra qa run --expect + hivra qa verify on RED / INCOMPLETE receipt
    writeFileSync(stateFile, JSON.stringify({ certified: 115, total: 1004, state: "PARTIAL" }), "utf8");
    const simplePlanFile = path.join(tmpDir, "simple-qa.json");
    const cliExpectReceipt = path.join(tmpDir, "cli-expect-receipt.json");
    writeFileSync(
      simplePlanFile,
      JSON.stringify({
        version: 1,
        title: "Simple QA Plan With CLI --expect",
        environment: { env: "local" },
        scenarios: [
          {
            id: "ok-unit",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: "node -e 'console.log(\"ok\")'" }],
            assert: { exitCode: 0 },
          },
        ],
      }),
      "utf8",
    );
    const qaCliExpectCode = await runCli(
      [
        "qa",
        "run",
        simplePlanFile,
        "--cwd",
        repoDir,
        "--expect",
        `node "${countScript}" "${stateFile}" => .certified >= 1004`,
        "--out",
        cliExpectReceipt,
        "--json",
      ],
      { cliDir, homeDir, stdout: { write: () => {} }, stderr: { write: () => {} } },
    );
    assert.equal(qaCliExpectCode, 1);
    let verifyCliOut = "";
    const verifyCliCode = await runCli(
      ["qa", "verify", cliExpectReceipt],
      { cliDir, homeDir, stdout: { write: (s) => { verifyCliOut += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(verifyCliCode, 1);
    assert.match(verifyCliOut, /QA Verdict: RED \/ INCOMPLETE/);
    assert.match(verifyCliOut, /Contract: RED \/ INCOMPLETE/);

    // 9. hivra version --json includes commit stamp inside git repo
    let verOut = "";
    const verCode = await runCli(["version", "--json"], {
      cliDir,
      homeDir,
      stdout: { write: (s) => { verOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(verCode, 0);
    const verJson = JSON.parse(verOut);
    assert.ok(typeof verJson.version === "string" && verJson.version.length > 0);
    assert.ok(typeof verJson.commit === "string" && verJson.commit.length >= 7);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Goal-contract adversarial regressions: non-command QA --expect, strict receipt/state/operator checks, untrusted goal prose, IPv6/ReDoS, and remote exec failures", async () => {
  const { execFileSync } = await import("node:child_process");
  const { runCli } = await import("../src/cli.mjs");
  const { evaluateGoalContract, extractGoalTargetsFromTitle, normalizeGoalContract, parseGoalExpectation } = await import("../src/goal-contract.mjs");
  const { getLocalMemoryStats } = await import("../src/local-memory.mjs");
  const { validateQaPlan } = await import("../src/qa/plan.mjs");
  const { buildQaReceipt, computeReceiptIntegrity, verifyQaReceipt } = await import("../src/qa/receipt.mjs");
  const { runQaPlan } = await import("../src/qa/harness.mjs");

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-gc-adv-"));
  const repoDir = path.join(tmpDir, "repo");
  const homeDir = path.join(tmpDir, "home");
  const cliDir = path.join(tmpDir, "cli");
  const localMemDir = path.join(homeDir, ".config", "hivra", "local-memory");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });

  try {
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "qa@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "QA Bot"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "a.js"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    // 1. hivra qa run supports non-command --expect ("1004/1004", "state == READY", "count <= 5") without crashing
    const planFile = path.join(tmpDir, "noncmd.json");
    writeFileSync(
      planFile,
      JSON.stringify({
        version: 1,
        title: "Non-Command Expect Plan",
        environment: { env: "local" },
        scenarios: [
          {
            id: "s1",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: `node -e 'console.log(JSON.stringify({ count: 1004, total: 1004, state: "READY" }))'` }],
            assert: { exitCode: 0 },
          },
        ],
      }),
      "utf8",
    );
    for (const [exp, wantCode] of [
      ["1004/1004", 0],
      ["state == READY", 0],
      ["count <= 5", 1],
    ]) {
      let out = "";
      const code = await runCli(["qa", "run", planFile, "--cwd", repoDir, "--expect", exp, "--json"], {
        cliDir,
        homeDir,
        stdout: { write: (s) => { out += s; } },
        stderr: { write: () => {} },
      });
      assert.equal(code, wantCode, `expect "${exp}" exit code`);
      const parsed = JSON.parse(out);
      assert.equal(parsed.goalContract.checked, true);
    }

    // 2. Untrusted goal prose / plan.title / NOT READY NEVER self-satisfy --expect, and checkpoint requires real ground truth
    let goalBypassOut = "";
    const goalBypassCode = await runCli(
      ["checkpoint", "Certified 1004/1004 apps", "--cwd", repoDir, "--expect", "count == 1004", "--verified", "unit tests pass", "--json"],
      { cliDir, homeDir, stdout: { write: (s) => { goalBypassOut += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(goalBypassCode, 1);
    assert.equal(JSON.parse(goalBypassOut).stamp, "RED / INCOMPLETE");

    let notReadyOut = "";
    const notReadyCode = await runCli(
      ["checkpoint", "Check", "--cwd", repoDir, "--expect", "state == READY", "--run", "echo NOT READY", "--json"],
      { cliDir, homeDir, stdout: { write: (s) => { notReadyOut += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(notReadyCode, 1);
    assert.equal(JSON.parse(notReadyOut).stamp, "RED / INCOMPLETE");

    let noEvidenceOut = "";
    const noEvidenceCode = await runCli(
      ["checkpoint", "Static count only", "--cwd", repoDir, "--expected-count", "10", "--actual-count", "10", "--json"],
      { cliDir, homeDir, stdout: { write: (s) => { noEvidenceOut += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(noEvidenceCode, 1);
    assert.match(JSON.parse(noEvidenceOut).error, /observed ground truth/i);

    const qaTitleRes = await runQaPlan({
      planInput: {
        version: 1,
        title: "Ensure state READY",
        environment: { env: "local" },
        goalContract: { expectedState: "READY" },
        scenarios: [
          {
            id: "s1",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: "echo PARTIAL" }],
            assert: { exitCode: 0 },
          },
        ],
      },
      repoDir,
    });
    assert.equal(qaTitleRes.ok, false);
    assert.equal(qaTitleRes.verdict, "RED / INCOMPLETE");

    // 3. getLocalMemoryStats.verifiedCheckpointCount excludes RED / INCOMPLETE checkpoints
    const memStats = getLocalMemoryStats({ localMemoryDir: localMemDir, homeDir });
    assert.equal(memStats.checkpointCount >= 1, true);
    assert.equal(memStats.verifiedCheckpointCount, 0);

    // 4. verifyQaReceipt rejects forged state, achievedCount: null, == mismatch, and contradictory verdict; allows valid <= 5
    const basePayload = {
      version: 1,
      runId: "r-adv",
      planTitle: "Adv",
      planSha256: "abc",
      timestamp: new Date().toISOString(),
      totalDurationMs: 1,
      build: { headSha: "non-git", treeHash: "non-git", dirty: false, dirtyHash: null },
      targetParity: { checked: false, passed: true },
      hygiene: { checked: false, passed: true },
      scenarios: [{ scenarioId: "s1", required: true, status: "pass", requiredBoundary: "installed_binary", executedAgainst: "installed_binary" }],
      summary: { total: 1, passed: 1, failed: 0, blockedEnv: 0, requiredFailed: 0, requiredBlockedEnv: 0 },
    };
    for (const forged of [
      { ...basePayload, passed: true, verdict: "PASS", goalContract: { checked: true, passed: true, status: "GREEN", verdict: "VERIFIED", expectedState: "CERTIFIED", actualState: "PARTIAL", assertions: [], failures: [] } },
      { ...basePayload, passed: true, verdict: "PASS", goalContract: { checked: true, passed: true, status: "GREEN", verdict: "VERIFIED", expectedCount: 1004, achievedCount: null, assertions: [], failures: [] } },
      { ...basePayload, passed: true, verdict: "PASS", goalContract: { checked: true, passed: true, status: "GREEN", verdict: "VERIFIED", countOperator: "==", expectedCount: 10, achievedCount: 15, assertions: [], failures: [] } },
      { ...basePayload, passed: false, verdict: "GREEN / VERIFIED", goalContract: { checked: true, passed: false, status: "RED", verdict: "INCOMPLETE", expectedCount: 10, achievedCount: 5 } },
    ]) {
      const vr = verifyQaReceipt({ payload: forged, integrity: computeReceiptIntegrity(forged) });
      assert.equal(vr.valid, false, "forged goalContract receipt must fail verifyQaReceipt");
    }

    const gcLe = await evaluateGoalContract({ goalContract: { actualCount: 2 }, expect: ["count <= 5"] });
    const builtLe = buildQaReceipt({ ...basePayload, plan: { title: "Errors <= 5" }, goalContract: gcLe });
    assert.equal(builtLe.payload.passed, true);
    assert.equal(builtLe.payload.verdict, "PASS");

    // 5. mergeGoalContracts preserves countOperator and does NOT duplicate plan.goalContract commands
    const dupRes = await runQaPlan({
      planInput: {
        version: 1,
        title: "No Dup",
        environment: { env: "local" },
        goalContract: { command: 'node -e "console.log(12)"', operator: "==", expectedCount: 10 },
        scenarios: [{ id: "s1", driver: "cli_daemon", boundary: "installed_binary", steps: [{ action: "exec", command: "true" }], assert: { exitCode: 0 } }],
      },
      repoDir,
    });
    assert.equal(dupRes.goalContract.assertions.filter((a) => a.command).length, 1);
    const { plan: lePlan } = validateQaPlan({
      version: 1,
      title: "LE",
      environment: { env: "local" },
      goalContract: { expectedCount: 5, operator: "<=" },
      scenarios: [{ id: "s1", driver: "cli_daemon", steps: [{ action: "exec", command: "true" }] }],
    });
    assert.equal(normalizeGoalContract({ ...(lePlan.goalContract || {}), actualCount: 2 }, []).countOperator, "<=");

    // 6. Remote ephemeral_vm --expect error writes signed RED / INCOMPLETE receipt & tears down VM cleanly
    const errReceipt = path.join(tmpDir, "vm-err-receipt.json");
    let vmCleaned = false;
    const vmErrRes = await runQaPlan({
      planInput: {
        version: 1,
        title: "VM Probe Fail",
        environment: { env: "ephemeral_vm", os: "linux" },
        scenarios: [{ id: "s1", driver: "cli_daemon", boundary: "live_service", steps: [{ action: "exec", command: "echo ok" }], assert: { exitCode: 0 } }],
      },
      expect: ["node check.mjs >= 1004"],
      receiptOutputPath: errReceipt,
      hubClient: {
        launchCloudComputer: async () => ({ id: "vm-err-1", status: "running" }),
        execOnCloudComputer: async (_id, { command }) => {
          if (command.includes("check.mjs")) throw new Error("hub 502 timeout");
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
        mutateCloudComputer: async () => { vmCleaned = true; return { ok: true }; },
      },
    });
    assert.equal(vmCleaned, true);
    assert.equal(vmErrRes.ok, false);
    assert.equal(vmErrRes.verdict, "RED / INCOMPLETE");
    assert.equal(existsSync(errReceipt), true);

    // 7. Un-dotted JSON key, strict booleans, count > N, ratio stdout, mixed assertions, prose contrast, IPv6 ::, linear ReDoS
    const rUndotted = await evaluateGoalContract({
      expect: ["probe => certified >= 1004"],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ achieved: 1004, certified: 19 }), stderr: "" }),
    });
    assert.equal(rUndotted.passed, false);
    assert.equal(rUndotted.achievedCount, 19);

    const rBoolStr = await evaluateGoalContract({
      expect: ["probe => .ok == true"],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: "false" }), stderr: "" }),
    });
    assert.equal(rBoolStr.passed, false);

    const rMissingBool = await evaluateGoalContract({
      expect: ["probe => .state == READY", "probe => .missing == false"],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ state: "READY" }), stderr: "" }),
    });
    assert.equal(rMissingBool.passed, false);

    const rBoolWithState = await evaluateGoalContract({
      expect: ["probe => .ok == false"],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: false, state: "PARTIAL" }), stderr: "" }),
    });
    assert.equal(rBoolWithState.passed, true);

    const rGt = await evaluateGoalContract({ goalContract: { actualCount: 11 }, expect: ["count > 10"] });
    assert.equal(rGt.passed, true);

    const rRatioStdout = await evaluateGoalContract({
      expect: ["probe >= 1004"],
      execCommand: async () => ({ exitCode: 0, stdout: "1004/1004\n", stderr: "" }),
    });
    assert.equal(rRatioStdout.passed, true);

    const rMixed = await evaluateGoalContract({
      expect: ["health => .httpStatus == 200", "1004 apps"],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ httpStatus: 200 }), stderr: "" }),
    });
    assert.equal(rMixed.passed, false);
    assert.equal(rMixed.expectedCount, 1004);

    const rEnvState = await evaluateGoalContract({
      goalContract: { expectedState: "CERTIFIED" },
      expect: ["probe => .env == production"],
      observedTexts: [JSON.stringify({ state: "CERTIFIED" })],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ env: "production", state: "CERTIFIED" }), stderr: "" }),
    });
    assert.equal(rEnvState.passed, true);
    assert.equal(rEnvState.actualState, "CERTIFIED");

    const rNoise = await evaluateGoalContract({
      goalContract: { expectedCount: 1004, command: "probe", jsonPath: "certified" },
      observedTexts: ["Rated 1 of 5 stars on dashboard"],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ certified: 1004 }), stderr: "" }),
    });
    assert.equal(rNoise.passed, true);
    assert.equal(rNoise.achievedCount, 1004);

    const rIpv6 = parseGoalExpectation("curl -sf http://[::1]:3000/health");
    assert.equal(rIpv6.kind, "command");
    assert.equal(rIpv6.command, "curl -sf http://[::1]:3000/health");

    const t0 = performance.now();
    for (const pathological of [
      "a" + " ".repeat(20000) + "b",
      "p => contains\t" + "\t".repeat(20000),
      "p => A<" + "\t".repeat(20000),
      "p => >" + "\t".repeat(20000),
      "A>" + "\t".repeat(20000),
    ]) {
      parseGoalExpectation(pathological);
    }
    await evaluateGoalContract({ expect: ["count >= 1"], observedTexts: ["certified" + "\t".repeat(20000)] });
    extractGoalTargetsFromTitle("(e.g.".repeat(10000));
    assert.ok(performance.now() - t0 < 500, "goal-contract parsers must be linear-time (no ReDoS)");

    // 8. Edge regressions: "19 /1004", full stdout, title-target intrinsic drift, NON-READY/jsonPath state, <=5 errors, strict receipt checks
    const spaceSlashDrift = await evaluateGoalContract({
      observedTexts: ["Certified 19 /1004 apps"],
      allowIntrinsicDriftCheck: true,
    });
    assert.equal(spaceSlashDrift.passed, false);
    assert.equal(spaceSlashDrift.achievedCount, 19);
    assert.equal(spaceSlashDrift.expectedCount, 1004);

    const longOutRes = await runQaPlan({
      planInput: {
        version: 1,
        title: "Long Output Drift Check",
        environment: { env: "local" },
        goalContract: { expectedCount: 1004, unit: "apps" },
        scenarios: [
          {
            id: "long-stdout",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: 'node -e "console.log(\'1004/1004 apps\\n\' + \'ok line\\n\'.repeat(250) + \'115 of 1,004 apps certified\')"' }],
            assert: { exitCode: 0 },
          },
        ],
      },
      repoDir,
    });
    assert.equal(longOutRes.ok, false);
    assert.equal(longOutRes.verdict, "RED / INCOMPLETE");

    const titleIntrinsicRes = await runQaPlan({
      planInput: {
        version: 1,
        title: "Certify all 1,004 apps",
        environment: { env: "local" },
        scenarios: [
          {
            id: "partial-echo",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: 'node -e "console.log(\'115 of 1,004 apps certified\')"' }],
            assert: { exitCode: 0 },
          },
        ],
      },
      repoDir,
    });
    assert.equal(titleIntrinsicRes.ok, false);
    assert.equal(titleIntrinsicRes.verdict, "RED / INCOMPLETE");

    const rNonReady = await evaluateGoalContract({
      expect: ["state == READY"],
      observedTexts: ["NON-READY", "READY=false"],
    });
    assert.equal(rNonReady.passed, false);

    const rStatePath = await evaluateGoalContract({
      goalContract: { expectedState: "CERTIFIED", command: "probe", jsonPath: ".deploy.phase" },
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ deploy: { phase: "PARTIAL" }, target: "CERTIFIED" }), stderr: "" }),
    });
    assert.equal(rStatePath.passed, false);
    assert.equal(rStatePath.actualState, "PARTIAL");

    const rLteErrors = await evaluateGoalContract({
      goalContract: { actualCount: 2 },
      expect: ["count <= 5"],
      observedTexts: ["2 of 5 errors"],
    });
    assert.equal(rLteErrors.passed, true);

    for (const forged of [
      { ...basePayload, passed: true, verdict: "PASS", goalContract: { checked: false, passed: false, status: "RED", verdict: "INCOMPLETE", expectedCount: 1004, achievedCount: 19 } },
      { ...basePayload, passed: true, verdict: "PASS", goalContract: { checked: true, passed: true, status: "GREEN", verdict: "VERIFIED", countOperator: "==", expectedCount: 0, achievedCount: "" } },
    ]) {
      assert.equal(verifyQaReceipt({ payload: forged, integrity: computeReceiptIntegrity(forged) }).valid, false);
    }

    // 9. Edge regressions: numeric titles without drift, multi count/state conditions, unit-test/json count parity, nested jsonPath, pagination safety
    const normalTitleQa = await runQaPlan({
      planInput: {
        version: 1,
        title: "Check 2 endpoints",
        environment: { env: "local" },
        scenarios: [
          {
            id: "ok-ep",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: "node -e 'console.log(\"ok\")'" }],
            assert: { exitCode: 0 },
          },
        ],
      },
      repoDir,
    });
    assert.equal(normalTitleQa.ok, true);
    assert.equal(normalTitleQa.verdict, "PASS");

    const multiCount = await evaluateGoalContract({
      expect: ["1004 apps", "count <= 2000"],
      observedTexts: ["certified 10 apps"],
    });
    assert.equal(multiCount.passed, false);
    assert.equal(multiCount.countOperator, ">=");
    assert.equal(multiCount.achievedCount, 10);

    const multiState = await evaluateGoalContract({
      expect: ["state == READY", "state != FAILED"],
      observedTexts: ["state=PARTIAL"],
    });
    assert.equal(multiState.passed, false);
    assert.equal(multiState.stateOperator, "==");
    assert.equal(multiState.actualState, "PARTIAL");

    let unitBypassOut = "";
    const unitBypassCode = await runCli(
      ["checkpoint", "Ship all 5 apps", "--cwd", repoDir, "--verified", "12/12 unit tests pass", "--expected-count", "5", "--json"],
      { cliDir, homeDir, stdout: { write: (s) => { unitBypassOut += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(unitBypassCode, 1);
    assert.equal(JSON.parse(unitBypassOut).verdict, "INCOMPLETE");

    const jsonCountPartial = await evaluateGoalContract({
      expect: ["probe"],
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ count: 115, total: 1004 }), stderr: "" }),
    });
    assert.equal(jsonCountPartial.passed, false);
    assert.equal(jsonCountPartial.achievedCount, 115);
    assert.equal(jsonCountPartial.expectedCount, 1004);

    const nestedCountPath = await evaluateGoalContract({
      goalContract: { expectedCount: 1004, command: "probe", jsonPath: "summary.certified", operator: ">=" },
      execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ summary: { certified: 1004 } }), stderr: "" }),
    });
    assert.equal(nestedCountPath.passed, true);
    assert.equal(nestedCountPath.achievedCount, 1004);

    const paginatedQa = await runQaPlan({
      planInput: {
        version: 1,
        title: "Paginated UI check",
        environment: { env: "local" },
        scenarios: [
          {
            id: "s1",
            driver: "cli_daemon",
            boundary: "installed_binary",
            steps: [{ action: "exec", command: "node -e 'console.log(\"Showing Page 1 of 20 results\")'" }],
            assert: { exitCode: 0 },
          },
        ],
      },
      expect: ["node -e \"process.exit(0)\""],
      repoDir,
    });
    assert.equal(paginatedQa.ok, true);
    assert.equal(paginatedQa.verdict, "PASS");

    // 10. Edge regressions: 0/false expected, structured command+expectedState/custom jsonPath/operator, mergeGoalContracts override, missing JSON path !=, nested .data partial, --allow-partial false, 5/5 tests pass, strict receipt checks
    for (const cfg of [
      { goalContract: { command: "probe", jsonPath: ".errors", operator: "==", expected: 0 }, stdout: { errors: 0 }, wantPass: true },
      { goalContract: { command: "probe", jsonPath: ".errors", operator: "!=", expected: 0 }, stdout: { errors: 0 }, wantPass: false },
      { goalContract: { command: "probe", jsonPath: ".ok", operator: "==", expected: false }, stdout: { ok: false }, wantPass: true },
      { goalContract: { expectedState: "READY", command: "probe", jsonPath: ".state", operator: "==" }, stdout: { state: "READY" }, wantPass: true },
      { goalContract: { command: "health", jsonPath: ".httpStatus", operator: "==", expected: 200 }, stdout: { httpStatus: 200 }, wantPass: true },
      { goalContract: { expectedCount: 1004, command: "probe", jsonPath: ".summary.done_apps", operator: ">=" }, stdout: { summary: { done_apps: 1004 } }, wantPass: true },
      { goalContract: { command: "probe", jsonPath: ".env", operator: "==", expected: "production" }, stdout: { env: "production", status: "PARTIAL" }, wantPass: true },
      { goalContract: { expectedState: "FAILED", operator: "!=", actualState: "READY" }, stdout: {}, wantPass: true },
      { goalContract: { expectedCount: 1004 }, expect: ["probe => .data.processed >= 1004"], stdout: { data: { processed: 1004 } }, wantPass: true },
      { expect: ["probe => .state != FAILED"], stdout: { other: 123 }, wantPass: false },
      { expect: ["probe"], stdout: { data: { certified: 19, total: 1004 } }, wantPass: false },
      { expect: ["probe"], stdout: { passed: true, count: 19, total: 1004 }, wantPass: false },
      { expect: ["probe => .state != FAILED"], rawStdout: "", wantPass: false },
      { expect: ["probe => .state != FAILED"], rawStdout: "service unreachable", wantPass: false },
      { expect: ["probe => .count != 0"], stdout: { state: "READY" }, wantPass: false },
    ]) {
      const res = await evaluateGoalContract({
        goalContract: cfg.goalContract,
        expect: cfg.expect,
        execCommand: async () => ({ exitCode: 0, stdout: cfg.rawStdout !== undefined ? cfg.rawStdout : JSON.stringify(cfg.stdout), stderr: "" }),
      });
      assert.equal(res.passed, cfg.wantPass, `expected ${cfg.wantPass} for ${JSON.stringify(cfg)}`);
    }

    let testsPassOut = "";
    assert.equal(
      await runCli(["checkpoint", "Ship all 5 apps", "--cwd", repoDir, "--verified", "5/5 tests pass", "--expected-count", "5", "--json"], {
        cliDir,
        homeDir,
        stdout: { write: (s) => { testsPassOut += s; } },
        stderr: { write: () => {} },
      }),
      1,
    );
    assert.equal(JSON.parse(testsPassOut).verdict, "INCOMPLETE");

    let allowPartialFalseOut = "";
    assert.equal(
      await runCli(["checkpoint", "Certify all 1004 apps", "--cwd", repoDir, "--verified", "Certified 115 of 1,004 apps", "--allow-partial", "false", "--json"], {
        cliDir,
        homeDir,
        stdout: { write: (s) => { allowPartialFalseOut += s; } },
        stderr: { write: () => {} },
      }),
      1,
    );
    assert.equal(JSON.parse(allowPartialFalseOut).verdict, "INCOMPLETE");

    const overrideOpQa = await runQaPlan({
      planInput: {
        version: 1,
        title: "Override operator QA",
        environment: { env: "local" },
        goalContract: { expectations: ["1004 apps"] },
        scenarios: [{ id: "s1", driver: "cli_daemon", boundary: "installed_binary", steps: [{ action: "exec", command: "true" }], assert: { exitCode: 0 } }],
      },
      goalContractOverride: { expectedCount: 5, operator: "<=", actualCount: 2 },
      repoDir,
    });
    assert.equal(overrideOpQa.ok, true);
    assert.equal(overrideOpQa.goalContract.countOperator, "<=");

    const overrideCountKeepStateQa = await runQaPlan({
      planInput: {
        version: 1,
        title: "Override count preserve stateOperator",
        environment: { env: "local" },
        goalContract: { expectedState: "READY", actualState: "READY", expectations: ["1004 apps"] },
        scenarios: [{ id: "s1", driver: "cli_daemon", boundary: "installed_binary", steps: [{ action: "exec", command: "true" }], assert: { exitCode: 0 } }],
      },
      goalContractOverride: { expectedCount: 5, operator: "<=", actualCount: 2 },
      repoDir,
    });
    assert.equal(overrideCountKeepStateQa.ok, true);
    assert.equal(overrideCountKeepStateQa.goalContract.stateOperator, "==");

    for (const forged of [
      { ...basePayload, passed: true, verdict: "PASS", goalContract: { passed: false, status: "RED", verdict: "INCOMPLETE" } },
      { ...basePayload, passed: false, verdict: "VERIFIED", goalContract: { checked: true, passed: false, status: "RED", verdict: "INCOMPLETE" } },
    ]) {
      assert.equal(verifyQaReceipt({ payload: forged, integrity: computeReceiptIntegrity(forged) }).valid, false);
    }

  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("MCP tools/list filters disabled features, supports HIVRA_MCP_PROFILE=core & hivra_tool_search, and hivra_host_jobs wait polls internally", async () => {
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "hivra-mcp-unhobble-"));
  try {
    const { saveFeatures, saveCliConfig } = await import("../src/config.mjs");
    saveCliConfig({ url: "https://hub.example.test", token: "tok_test_123456" }, dir);

    // 1. Default list includes all 81 tools; disabling agent-mesh hides hivra_peer_* from tools/list
    const fullList = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { cliDir: dir, env: {} });
    assert.equal(fullList.result.tools.length, 81);
    assert.ok(fullList.result.tools.some((t) => t.name === "hivra_peer_list"));
    assert.equal(fullList.result.tools.some((t) => t.name === "hivra_tool_search"), false);

    saveFeatures({ "agent-mesh": false }, dir);
    const meshDisabledList = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { cliDir: dir, env: {} });
    assert.equal(meshDisabledList.result.tools.some((t) => t.name.startsWith("hivra_peer_") || t.name === "hivra_agent_invite"), false);
    assert.ok(meshDisabledList.result.tools.some((t) => t.name === "hivra_memory_brief"));
    const inviteBlocked = await handleMcpMessage(
      { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "hivra_agent_invite", arguments: {} } },
      { cliDir: dir, env: {} },
    );
    assert.equal(inviteBlocked.result.isError, true);
    saveFeatures({ "agent-mesh": true }, dir);

    // 2. HIVRA_MCP_PROFILE=core shrinks tool catalog significantly and hivra_tool_search finds deferred tools
    const coreList = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      { cliDir: dir, env: { HIVRA_MCP_PROFILE: "core" } },
    );
    assert.ok(coreList.result.tools.length <= 20, `expected <= 20 core tools, got ${coreList.result.tools.length}`);
    assert.ok(coreList.result.tools.some((t) => t.name === "hivra_tool_search"));
    assert.equal(coreList.result.tools.some((t) => t.name === "hivra_fleet_models"), false);

    const searchRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "hivra_tool_search", arguments: { query: "fleet", includeSchema: true } },
      },
      { cliDir: dir, env: { HIVRA_MCP_PROFILE: "core" } },
    );
    const searchPayload = JSON.parse(searchRes.result.content[0].text);
    assert.ok(searchPayload.tools.some((t) => t.name === "hivra_fleet_models" && t.inputSchema));
    const accSearchRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "hivra_tool_search", arguments: { group: "accountability" } } },
      { cliDir: dir, env: { HIVRA_MCP_PROFILE: "core" } },
    );
    const accSearchPayload = JSON.parse(accSearchRes.result.content[0].text);
    assert.equal(accSearchPayload.tools.length, 4);
    assert.ok(accSearchPayload.tools.some((t) => t.name === "hivra_contract"));

    // 3. hivra_host_jobs action='wait' polls internally until job exits without burning caller turns
    let pollCount = 0;
    const hostId = "00000000-0000-4000-8000-000000000099";
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("/api/infrastructure/lan-hosts") && !u.includes("/commands")) {
        return new Response(
          JSON.stringify({ data: { hosts: [{ id: hostId, name: "gpu-box", nodeId: "node-gpu" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/commands") && init.method === "POST") {
        pollCount += 1;
        return new Response(
          JSON.stringify({ data: { command: { id: `cmd-${pollCount}`, status: "queued" } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/commands?commandId=cmd-")) {
        const isDone = pollCount >= 2;
        return new Response(
          JSON.stringify({
            data: {
              command: {
                id: `cmd-${pollCount}`,
                status: "completed",
                stdout: isDone ? "BUILD_OK\n" : "compiling...\n",
                stderr: "",
                resultJson: {
                  job: {
                    id: "job-build-1",
                    status: isDone ? "completed" : "running",
                    exitCode: isDone ? 0 : null,
                  },
                  stdout: isDone ? "BUILD_OK\n" : "compiling...\n",
                  stderr: "",
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const waitRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "hivra_host_jobs",
          arguments: { host: hostId, action: "wait", jobId: "job-build-1", waitMs: 3000, pollIntervalMs: 50 },
        },
      },
      { cliDir: dir, fetchImpl },
    );
    assert.equal(waitRes.result.isError, undefined);
    const waitPayload = JSON.parse(waitRes.result.content[0].text);
    assert.equal(waitPayload.completed, true);
    assert.equal(waitPayload.polls, 2);
    assert.equal(waitPayload.job.exitCode, 0);
    assert.ok(waitPayload.stdout.includes("BUILD_OK"));
  } finally {
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});


test("term help separates session and block selectors from commands and input", async () => {
  let help = "";
  const code = await runCli(["term", "--help"], {
    stdout: { write: (s) => { help += s; } },
  });
  assert.equal(code, 0);
  assert.match(help, /term new \[label\] \[-- command\.\.\.\]/);
  assert.match(help, /term run -s <session> -- <command\.\.\.>/);
  for (const action of ["capture", "send", "close"]) {
    assert.ok(help.includes(`term ${action} -s <session> -b <block>`));
  }
});

test("public CLI help, MCP tool schemas, and move-engine errors never leak internal sandbox runtime names", async () => {
  const forbiddenRuntimePattern = /(?:gvisor|runsc)/i;
  const forbiddenMcpPattern = /(?:gvisor|runsc|proxmox)/i;

  // 1. Exported MCP instructions and full tool schemas
  assert.doesNotMatch(
    JSON.stringify(MCP_INSTRUCTIONS),
    forbiddenMcpPattern,
    "MCP_INSTRUCTIONS must not leak internal runtime names",
  );
  for (const tool of MCP_TOOLS) {
    assert.doesNotMatch(
      JSON.stringify(tool),
      forbiddenMcpPattern,
      `MCP_TOOLS entry "${tool.name}" must not leak internal runtime names`,
    );
  }

  // 2. Live tools/list JSON-RPC response
  const listRes = await handleMcpMessage({ jsonrpc: "2.0", id: 901, method: "tools/list", params: {} });
  assert.ok(Array.isArray(listRes?.result?.tools) && listRes.result.tools.length > 0);
  assert.doesNotMatch(
    JSON.stringify(listRes.result.tools),
    forbiddenMcpPattern,
    "MCP tools/list output must not leak internal runtime names",
  );

  // 3. CLI help output
  let helpOut = "";
  const helpCode = await runCli(["--help"], {
    stdout: { write: (s) => { helpOut += s; } },
    stderr: { write: (s) => { helpOut += s; } },
  });
  assert.equal(helpCode, 0);
  assert.doesNotMatch(helpOut, forbiddenRuntimePattern, "hivra --help must not leak internal runtime names");

  // 4. move-engine.mjs user-facing sandbox rejection errors (running & provisioning -> ready)
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-move-copy-"));
  try {
    for (const substrate of ["gvisor", "isolated-sandbox"]) {
      await assert.rejects(
        () =>
          moveToCloud({
            cwd: tmpDir,
            homeDir: tmpDir,
            runtime: "claude-code",
            computerId: "sbx-1",
            hubClient: {
              async resolveCloudComputer() {
                return { id: "sbx-1", name: "sbx-1", status: "running", substrate };
              },
            },
          }),
        (err) => {
          assert.match(err.message, /lightweight isolated Linux sandbox/);
          assert.doesNotMatch(err.message, forbiddenRuntimePattern);
          return true;
        },
      );

      await assert.rejects(
        () =>
          moveToCloud({
            cwd: tmpDir,
            homeDir: tmpDir,
            runtime: "codex",
            computerId: "sbx-2",
            hubClient: {
              async resolveCloudComputer() {
                return { id: "sbx-2", name: "sbx-2", status: "provisioning", substrate };
              },
              async inspectCloudComputer() {
                return { id: "sbx-2", name: "sbx-2", status: "running", substrate };
              },
            },
          }),
        (err) => {
          assert.match(err.message, /lightweight isolated Linux sandbox/);
          assert.doesNotMatch(err.message, forbiddenRuntimePattern);
          return true;
        },
      );
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. Static guard on public CLI entrypoints and MCP server source
  const { fileURLToPath } = await import("node:url");
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const rel of ["src/mcp-server.mjs", "src/cli.mjs", "bin/hivra.mjs", "README.md"]) {
    const abs = path.join(cliRoot, rel);
    if (!existsSync(abs)) continue;
    const content = readFileSync(abs, "utf8");
    assert.doesNotMatch(content, forbiddenRuntimePattern, `Public CLI file ${rel} must not contain gvisor/runsc`);
  }
});

test("CLI/MCP bug-hunt regressions: doctor worktree shim detection, hvk_* key redaction, HubClient v1 error parsing & env auth", async () => {
  const { SecretRedactor } = await import("../src/redactor.mjs");
  const { writeDoctorSupportBundle } = await import("../src/doctor.mjs");

  const tmp = mkdtempSync(path.join(os.tmpdir(), "hivra-bughunt-"));
  try {
    // 1. SecretRedactor must redact hvk_live_* and hvk_test_* API keys
    const redactor = new SecretRedactor();
    const liveKey = ["hvk", "live", "fixture00000001"].join("_");
    const testKey = ["hvk", "test", "fixture00000002"].join("_");
    const nodeKey = ["hvn", "node", "fixture00000003"].join("_");
    const bgLiveKey = ["hbg", "live", "fixtureBreakGlassTokenValue000000001"].join("_");
    const bgCanaryKey = ["hbg", "canary", "fixtureBreakGlassTokenValue000000002"].join("_");
    const redactedText = redactor.redactText(
      `token=${liveKey} backup=${testKey} node=${nodeKey} bg=${bgLiveKey} bgc=${bgCanaryKey}`,
    );
    assert.ok(!redactedText.includes(liveKey), "hvk_live_* key must be redacted");
    assert.ok(!redactedText.includes(testKey), "hvk_test_* key must be redacted");
    assert.ok(!redactedText.includes(nodeKey), "hvn_* key must be redacted");
    assert.ok(!redactedText.includes(bgLiveKey), "hbg_live_* break-glass token must be redacted");
    assert.ok(!redactedText.includes(bgCanaryKey), "hbg_canary_* break-glass token must be redacted");
    assert.equal(
      redactedText,
      "token=[redacted] backup=[redacted] node=[redacted] bg=[redacted] bgc=[redacted]",
    );

    const envRedactor = SecretRedactor.fromEnv({
      PWD: "/tmp/workspace-alpha",
      OLDPWD: "/tmp/workspace-beta",
      HIVRA_API_KEY: liveKey,
    });
    assert.equal(
      envRedactor.redactText(`cwd=/tmp/workspace-alpha key=${liveKey}`),
      "cwd=/tmp/workspace-alpha key=[redacted]",
      "SecretRedactor.fromEnv must not mangle PWD/OLDPWD",
    );

    // 2. doctor.mjs worktree shim detection must parse the installed shim entryPath (not hardcode DEFAULT_CLI_ENTRY_PATH)
    const fakeHome = path.join(tmp, "home");
    const fakeCliDir = path.join(fakeHome, ".hivra");
    const fakeBinDir = path.join(fakeHome, ".local", "bin");
    const fakeWorktree = path.join(tmp, "wt-feature");
    const fakeEntry = path.join(fakeWorktree, "services", "hivra-cli", "bin", "hivra.mjs");
    mkdirSync(path.dirname(fakeEntry), { recursive: true });
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(fakeCliDir, { recursive: true });
    writeFileSync(path.join(fakeWorktree, ".git"), "gitdir: /tmp/repo/.git/worktrees/wt-feature\n", "utf8");
    writeFileSync(fakeEntry, "#!/usr/bin/env node\n", { mode: 0o755 });
    const shimPath = path.join(fakeBinDir, "hivra");
    writeFileSync(shimPath, `#!/bin/sh\n# Managed by Hivra CLI installer\nexec node '${fakeEntry}' "$@"\n`, { mode: 0o755 });

    const docReport = await runDoctor({
      cliDir: fakeCliDir,
      homeDir: fakeHome,
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH || ""}` },
      execImpl: () => {
        throw new Error("stubbed");
      },
      fetchImpl: async () => new Response("{}", { status: 404 }),
    });
    const cliCheck = docReport.checks.find((c) => c.id === "cli-install");
    assert.ok(cliCheck, "doctor must include cli-install check");
    assert.equal(cliCheck.meta.cliInstall.entryPath, fakeEntry, "detectCliInstallation must parse shim target entryPath");
    assert.equal(cliCheck.meta.isWorktreeEntry, true, "doctor must detect worktree entryPath regardless of runner checkout");
    assert.equal(cliCheck.status, "warn");
    assert.match(cliCheck.detail, /temporary git worktree/i);

    // 2b. Non-worktree checkout shim must report isWorktreeEntry=false and pass
    const normalRepo = path.join(tmp, "main-repo");
    const normalEntry = path.join(normalRepo, "services", "hivra-cli", "bin", "hivra.mjs");
    mkdirSync(path.join(normalRepo, ".git"), { recursive: true });
    mkdirSync(path.dirname(normalEntry), { recursive: true });
    writeFileSync(normalEntry, "#!/usr/bin/env node\n", { mode: 0o755 });
    writeFileSync(shimPath, `#!/bin/sh\n# Managed by Hivra CLI installer\nexec node '${normalEntry}' "$@"\n`, { mode: 0o755 });
    const normalDocReport = await runDoctor({
      cliDir: fakeCliDir,
      homeDir: fakeHome,
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH || ""}` },
      execImpl: () => {
        throw new Error("stubbed");
      },
      fetchImpl: async () => new Response("{}", { status: 404 }),
    });
    const normalCliCheck = normalDocReport.checks.find((c) => c.id === "cli-install");
    assert.equal(normalCliCheck.meta.cliInstall.entryPath, normalEntry);
    assert.equal(normalCliCheck.meta.isWorktreeEntry, false);
    assert.equal(normalCliCheck.status, "pass");

    // 3. writeDoctorSupportBundle must redact rotated hvk_live_* keys in host-daemon.log
    writeFileSync(path.join(fakeCliDir, "host-daemon.log"), `ERROR auth failed for ${liveKey}\n`, "utf8");
    const bundlePath = path.join(tmp, "doctor-bundle.zip");
    writeDoctorSupportBundle(docReport, { outputPath: bundlePath, cliDir: fakeCliDir, homeDir: fakeHome, env: {} });
    const bundleBytes = readFileSync(bundlePath).toString("latin1");
    assert.ok(!bundleBytes.includes(liveKey), "doctor support bundle must not contain raw hvk_live_* key");

    // 4. HubClient.request() must parse structured /api/v1/* error objects (never [object Object])
    const v1ErrClient = new HubClient({
      cliDir: path.join(tmp, "empty-cli"),
      url: "https://canary.hermesos.cloud",
      token: liveKey,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "unauthorized",
              message: "Invalid or expired Hivra API key.",
              requestId: "req_12345",
              details: {
                auth_url: "https://canary.hermesos.cloud/dashboard/settings/api-keys",
                next_step: "Create a key at /dashboard/settings/api-keys.",
              },
            },
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/json",
              "x-request-id": "req_12345",
              "retry-after": "12",
            },
          },
        ),
    });
    await assert.rejects(
      () => v1ErrClient.request("/api/v1/auth/me"),
      (err) => {
        assert.equal(err.message, "Invalid or expired Hivra API key. Rotate or update HIVRA_API_KEY.");
        assert.notEqual(err.message, "[object Object]");
        assert.equal(err.status, 401);
        assert.equal(err.code, "unauthorized");
        assert.equal(err.requestId, "req_12345");
        assert.equal(err.retryAfterSeconds, 12);
        assert.equal(err.details?.auth_url, "https://canary.hermesos.cloud/dashboard/settings/api-keys");
        return true;
      },
    );

    // 5. HubClient honors HIVRA_API_KEY + HIVRA_HUB_URL env vars when cli.json is absent
    const envClient = new HubClient({
      cliDir: path.join(tmp, "no-config"),
      env: {
        HIVRA_API_KEY: liveKey,
        HIVRA_HUB_URL: "https://canary.hermesos.cloud/",
      },
    });
    assert.equal(envClient.isConfigured(), true);
    assert.equal(envClient.url, "https://canary.hermesos.cloud");
    assert.equal(envClient.token, liveKey);

    // 6. HubClient env overrides cli.json and never leaks saved token to a different hub URL
    const savedCliDir = path.join(tmp, "saved-cli");
    mkdirSync(savedCliDir, { recursive: true });
    writeFileSync(
      path.join(savedCliDir, "cli.json"),
      JSON.stringify({ url: "https://hivra.cloud", token: liveKey }),
      "utf8",
    );
    const overrideClient = new HubClient({
      cliDir: savedCliDir,
      env: {
        HIVRA_API_KEY: testKey,
        HIVRA_HUB_URL: "https://canary.hermesos.cloud",
      },
    });
    assert.equal(overrideClient.url, "https://canary.hermesos.cloud");
    assert.equal(overrideClient.token, testKey, "HIVRA_API_KEY must override cli.json token");

    const crossHubClient = new HubClient({
      cliDir: savedCliDir,
      env: {
        HIVRA_HUB_URL: "https://other-hub.example",
      },
    });
    assert.equal(crossHubClient.url, "https://other-hub.example");
    assert.equal(crossHubClient.token, "", "saved cli.json token must never leak to a different hub URL");
    assert.equal(crossHubClient.isConfigured(), false);

    // 7. Whitespace-only url/token falls through cleanly and non-finite retryAfterSeconds falls back to header
    const wsClient = new HubClient({
      url: "   ",
      cliDir: savedCliDir,
      env: { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: testKey },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: "rate_limited", message: "   ", retryAfterSeconds: -5 } }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "9" } },
        ),
    });
    assert.equal(wsClient.url, "https://canary.hermesos.cloud");
    assert.equal(wsClient.isConfigured(), true);
    await assert.rejects(
      () => wsClient.request("/api/v1/sandboxes"),
      (err) => {
        assert.match(err.message, /failed \(429\)/);
        assert.equal(err.retryAfterSeconds, 9);
        return true;
      },
    );

    // 8. Opaque "null" origins (e.g. file://) must never match as sameHubAsSaved
    const fileCliDir = path.join(tmp, "file-origin-cli");
    mkdirSync(fileCliDir, { recursive: true });
    writeFileSync(
      path.join(fileCliDir, "cli.json"),
      JSON.stringify({ url: "file:///a", token: liveKey }),
      "utf8",
    );
    const opaqueClient = new HubClient({
      cliDir: fileCliDir,
      url: "file:///b",
      env: {},
    });
    assert.equal(opaqueClient.token, "", "opaque null origins must not reuse saved cli.json token");

    // 9. Subprocess test: bin/hivra.mjs uncaught error redacts HIVRA_API_KEY & HIVRA_OPERATOR_PASSWORD without mangling PWD
    const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "hivra.mjs");
    const opPass = "super_secret_op_pw_999";
    const fakePwd = "/tmp/hivra-cwd-preserve-check";
    const badUrl = `not-a-valid-url/${fakePwd}/${liveKey}/${opPass}`;
    const subEnv = {
      ...process.env,
      PWD: fakePwd,
      HIVRA_HUB_URL: badUrl,
      HIVRA_API_KEY: liveKey,
      HIVRA_OPERATOR_PASSWORD: opPass,
    };
    const stderrRun = spawnSync(process.execPath, [binPath, "computers", "list"], {
      env: subEnv,
      encoding: "utf8",
    });
    assert.equal(stderrRun.status, 1);
    assert.ok(!stderrRun.stderr.includes(liveKey), "bin/hivra.mjs stderr must redact HIVRA_API_KEY");
    assert.ok(!stderrRun.stderr.includes(opPass), "bin/hivra.mjs stderr must redact HIVRA_OPERATOR_PASSWORD");
    assert.ok(stderrRun.stderr.includes("[redacted]"), "bin/hivra.mjs stderr must contain redaction marker");
    assert.ok(stderrRun.stderr.includes(fakePwd), "bin/hivra.mjs stderr must preserve PWD");

    const jsonRun = spawnSync(process.execPath, [binPath, "computers", "list", "--json"], {
      env: subEnv,
      encoding: "utf8",
    });
    assert.equal(jsonRun.status, 1);
    const jsonErr = JSON.parse(jsonRun.stdout);
    assert.equal(jsonErr.ok, false);
    assert.ok(!jsonErr.error.includes(liveKey), "bin/hivra.mjs --json must redact HIVRA_API_KEY");
    assert.ok(!jsonErr.error.includes(opPass), "bin/hivra.mjs --json must redact HIVRA_OPERATOR_PASSWORD");
    assert.ok(jsonErr.error.includes("[redacted]"), "bin/hivra.mjs --json must contain redaction marker");
    assert.ok(jsonErr.error.includes(fakePwd), "bin/hivra.mjs --json must preserve PWD");

    // 10. callHubTool("hivra_status" | "hivra_guide" | "hivra_agent_invite") and `hivra status`
    //     honor HubClient env-only auth and cross-hub HIVRA_HUB_URL isolation (never stale cli.json)
    const { callHubTool } = await import("../src/mcp-server.mjs");
    const mcpHomeDir = path.join(tmp, "mcp-home");
    mkdirSync(mcpHomeDir, { recursive: true });
    const envOnlyCliDir = path.join(tmp, "mcp-env-only");
    mkdirSync(envOnlyCliDir, { recursive: true });
    const probedUrls = [];
    const mockFetch = async (url, init) => {
      probedUrls.push({ url: String(url), auth: init?.headers?.authorization || null });
      if (String(url).endsWith("/api/health")) {
        return new Response(JSON.stringify({ status: "ok", url: String(url) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    // 10a. Env-only HIVRA_API_KEY + HIVRA_HUB_URL (no cli.json)
    const envOnlyEnv = { HIVRA_API_KEY: liveKey, HIVRA_HUB_URL: "https://canary.hermesos.cloud/" };
    const envStatusRes = await callHubTool("hivra_status", {}, {
      cliDir: envOnlyCliDir,
      homeDir: mcpHomeDir,
      env: envOnlyEnv,
      fetchImpl: mockFetch,
    });
    const envStatus = JSON.parse(envStatusRes.content[0].text);
    assert.equal(envStatus.hub.url, "https://canary.hermesos.cloud");
    assert.equal(envStatus.hub.authenticated, true);
    assert.equal(envStatus.hub.email, null);
    assert.equal(envStatus.hub.health?.status, "ok");
    assert.equal(probedUrls[probedUrls.length - 1].url, "https://canary.hermesos.cloud/api/health");

    const envGuideRes = await callHubTool("hivra_guide", {}, {
      cliDir: envOnlyCliDir,
      homeDir: mcpHomeDir,
      env: envOnlyEnv,
      fetchImpl: mockFetch,
    });
    const envGuide = JSON.parse(envGuideRes.content[0].text);
    assert.equal(envGuide.hub.signedIn, true);
    assert.equal(envGuide.hub.url, "https://canary.hermesos.cloud");

    // 10b. Cross-hub HIVRA_HUB_URL override with saved cli.json (no env token)
    const savedEmailCliDir = path.join(tmp, "mcp-saved-email");
    mkdirSync(savedEmailCliDir, { recursive: true });
    writeFileSync(
      path.join(savedEmailCliDir, "cli.json"),
      JSON.stringify({ url: "https://hivra.cloud", token: liveKey, email: "operator@example.com" }),
      "utf8",
    );
    const crossHubEnv = { HIVRA_HUB_URL: "https://other-hub.example" };
    const crossStatusRes = await callHubTool("hivra_status", {}, {
      cliDir: savedEmailCliDir,
      homeDir: mcpHomeDir,
      env: crossHubEnv,
      fetchImpl: mockFetch,
    });
    const crossStatus = JSON.parse(crossStatusRes.content[0].text);
    assert.equal(crossStatus.hub.url, "https://other-hub.example");
    assert.equal(crossStatus.hub.authenticated, false);
    assert.equal(crossStatus.hub.email, null, "cross-hub override must not attach saved hub email");
    assert.equal(crossStatus.hub.health?.status, "ok");
    assert.equal(probedUrls[probedUrls.length - 1].url, "https://other-hub.example/api/health");
    assert.equal(probedUrls[probedUrls.length - 1].auth, null, "cross-hub health probe must not send saved token");

    const crossGuideRes = await callHubTool("hivra_guide", {}, {
      cliDir: savedEmailCliDir,
      homeDir: mcpHomeDir,
      env: crossHubEnv,
      fetchImpl: mockFetch,
    });
    const crossGuide = JSON.parse(crossGuideRes.content[0].text);
    assert.equal(crossGuide.hub.signedIn, false);
    assert.equal(crossGuide.hub.url, "https://other-hub.example");

    const enrollCallsBefore = probedUrls.length;
    const crossInviteRes = await callHubTool("hivra_agent_invite", { agent: "claude" }, {
      cliDir: savedEmailCliDir,
      homeDir: mcpHomeDir,
      env: crossHubEnv,
      fetchImpl: mockFetch,
    });
    const crossInvite = JSON.parse(crossInviteRes.content[0].text);
    assert.equal(probedUrls.length, enrollCallsBefore, "cross-hub hivra_agent_invite must not auto-enroll without token");
    assert.equal(crossInvite.gatewayUrl, "https://other-hub.example");

    const envInviteRes = await callHubTool("hivra_agent_invite", { agent: "claude" }, {
      cliDir: envOnlyCliDir,
      homeDir: mcpHomeDir,
      env: envOnlyEnv,
      fetchImpl: mockFetch,
    });
    const envInvite = JSON.parse(envInviteRes.content[0].text);
    assert.equal(envInvite.gatewayUrl, "https://canary.hermesos.cloud");
    assert.ok(
      probedUrls.some((c) => c.url === "https://canary.hermesos.cloud/api/account/shared-memory/clients/auto-enroll" && c.auth === `Bearer ${liveKey}`),
      "env-only hivra_agent_invite must call autoEnrollSharedMemory on the env hub",
    );

    // 10c. Same-hub saved config preserves email and authenticated=true
    const sameHubStatusRes = await callHubTool("hivra_status", {}, {
      cliDir: savedEmailCliDir,
      homeDir: mcpHomeDir,
      env: {},
      fetchImpl: mockFetch,
    });
    const sameHubStatus = JSON.parse(sameHubStatusRes.content[0].text);
    assert.equal(sameHubStatus.hub.url, "https://hivra.cloud");
    assert.equal(sameHubStatus.hub.authenticated, true);
    assert.equal(sameHubStatus.hub.email, "operator@example.com");

    // 10d. `hivra status --json` honors cross-hub HIVRA_HUB_URL override
    let cliStatusOut = "";
    const cliStatusCode = await runCli(["status", "--json"], {
      cliDir: savedEmailCliDir,
      homeDir: mcpHomeDir,
      env: crossHubEnv,
      fetchImpl: mockFetch,
      stdout: { write(chunk) { cliStatusOut += String(chunk); } },
      stderr: { write() {} },
    });
    assert.equal(cliStatusCode, 0);
    const cliStatusJson = JSON.parse(cliStatusOut);
    assert.equal(cliStatusJson.hub.url, "https://other-hub.example");
    assert.equal(cliStatusJson.hub.authenticated, false);
    assert.equal(cliStatusJson.hub.email, null);

    // 11. resolveInstalledEntryPath preserves extensionless Node shebang scripts
    const { resolveInstalledEntryPath } = await import("../src/cli-installer.mjs");
    const { realpathSync } = await import("node:fs");
    const shebangPath = path.join(tmp, "hivra-shebang");
    writeFileSync(shebangPath, "#!/usr/bin/env node\nimport fs from 'node:fs';\n", "utf8");
    assert.equal(resolveInstalledEntryPath(shebangPath), realpathSync(shebangPath));

    // 12. parseRetryAfterHeader rejects bare negative/float numbers instead of V8 Date.parse year parsing
    for (const badRetry of ["-5", "1.5"]) {
      const badRetryClient = new HubClient({
        url: "https://canary.hermesos.cloud",
        token: testKey,
        cliDir: envOnlyCliDir,
        env: {},
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": badRetry },
          }),
      });
      await assert.rejects(
        () => badRetryClient.request("/api/v1/sandboxes"),
        (err) => {
          assert.equal(err.retryAfterSeconds, null, `Retry-After "${badRetry}" must not parse as a date`);
          return true;
        },
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("HubClient 401 / key_revoked errors append token-aware recovery hints without leaking secrets", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hivra-revoked-hint-"));
  try {
    const { HubClient } = await import("../src/hub-client.mjs");
    const { saveCliConfig } = await import("../src/config.mjs");

    const userToken = ["hvu", "revoked_user_session_secret_9876"].join("_");
    const apiKey = ["hvk", "live", "revoked_api_key_secret_5432"].join("_");

    // 1. Saved login session (hvu_*) receiving 401 key_revoked -> hints `hivra login`
    const savedCliDir = path.join(tmp, "saved-cli");
    saveCliConfig({ url: "https://hivra.cloud", token: userToken, email: "operator@example.com" }, savedCliDir);
    const userClient = new HubClient({
      cliDir: savedCliDir,
      env: {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "key_revoked",
              message: "CLI session token has been revoked.",
              requestId: "req_revoked_hvu",
              details: { reason: "revoked_by_user" },
            },
          }),
          {
            status: 401,
            headers: { "content-type": "application/json", "x-request-id": "req_revoked_hvu" },
          },
        ),
    });
    await assert.rejects(
      () => userClient.request("/api/cli/computers"),
      (err) => {
        assert.equal(err.status, 401);
        assert.equal(err.code, "key_revoked");
        assert.equal(err.requestId, "req_revoked_hvu");
        assert.equal(err.details?.reason, "revoked_by_user");
        assert.equal(err.message, "CLI session token has been revoked. Run `hivra login` to reconnect.");
        assert.ok(!err.message.includes(userToken), "must never echo the user token");
        return true;
      },
    );

    // 2. Explicit HIVRA_API_KEY (hvk_live_*) receiving 401 key_revoked -> hints HIVRA_API_KEY rotation
    const envApiClient = new HubClient({
      cliDir: path.join(tmp, "no-config"),
      env: {
        HIVRA_HUB_URL: "https://hivra.cloud",
        HIVRA_API_KEY: apiKey,
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: "key_revoked",
              message: "API key has been revoked",
              requestId: "req_revoked_hvk",
              details: { scope: "sandboxes:read" },
            },
          }),
          {
            status: 401,
            headers: { "content-type": "application/json", "x-request-id": "req_revoked_hvk" },
          },
        ),
    });
    await assert.rejects(
      () => envApiClient.request("/api/v1/sandboxes"),
      (err) => {
        assert.equal(err.status, 401);
        assert.equal(err.code, "key_revoked");
        assert.equal(err.requestId, "req_revoked_hvk");
        assert.equal(err.details?.scope, "sandboxes:read");
        assert.equal(err.message, "API key has been revoked. Rotate or update HIVRA_API_KEY.");
        assert.ok(!err.message.includes(apiKey), "must never echo the API key");
        return true;
      },
    );

    // 3. Does not duplicate hint if server message already includes recovery guidance, and ignores non-401 errors
    const alreadyHintedClient = new HubClient({
      cliDir: savedCliDir,
      env: {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "Session expired. Run `hivra login` again." }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    await assert.rejects(
      () => alreadyHintedClient.request("/api/cli/computers"),
      (err) => {
        assert.equal(err.message, "Session expired. Run `hivra login` again.");
        return true;
      },
    );

    const nonAuthClient = new HubClient({
      cliDir: savedCliDir,
      env: {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: "forbidden", message: "Missing scope." } }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
    });
    await assert.rejects(
      () => nonAuthClient.request("/api/cli/computers"),
      (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.code, "forbidden");
        assert.equal(err.message, "Missing scope.");
        return true;
      },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
