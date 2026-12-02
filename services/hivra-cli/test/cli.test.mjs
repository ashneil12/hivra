import assert from "node:assert/strict";
import { HubClient, loginSelfHost } from "../src/hub-client.mjs";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadCliConfig, saveCliConfig } from "../src/config.mjs";
import { startHostDaemon } from "../src/host-daemon.mjs";
import { discoverLanHosts, maskPairingCode } from "../src/lan-discovery.mjs";
import { handleMcpMessage } from "../src/mcp-server.mjs";
import { planPowerPolicy } from "../src/power-policy.mjs";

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
      timeoutMs: 600,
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
