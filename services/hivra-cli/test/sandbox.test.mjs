import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCli } from "../src/cli.mjs";
import { runDoctor } from "../src/doctor.mjs";
import { saveCliConfig } from "../src/config.mjs";
import {
  SANDBOX_HELP_TEXT,
  normalizeSandboxRepoFlag,
  parseExposePortsFlags,
} from "../src/sandbox.mjs";

const SAMPLE_ID = "11111111-1111-4111-8111-111111111111";
const SAMPLE_ID_2 = "22222222-2222-4222-8222-222222222222";
const FORBIDDEN_PUBLIC_REGEX = /\b(?:gvisor|runsc|proxmox|web craft studio)\b/i;

function makeBufferStream() {
  let buf = "";
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

function makeSandbox(overrides = {}) {
  return {
    id: SAMPLE_ID,
    name: "dev-sandbox",
    status: "running",
    isolation: "isolated_cloud_sandbox",
    placement: "hivra_cloud",
    image: "python-3.13",
    preset: "ubuntu-dev",
    workspacePath: "/workspace",
    size: "small",
    resources: { cpu: 1, ramGb: 2 },
    capabilities: {
      canExec: true,
      canStart: false,
      canStop: true,
      canResize: false,
      canStream: false,
      canExposePorts: false,
    },
    bootMs: 240,
    warmPoolHit: true,
    exposedPorts: [3000],
    attach: {
      cliCommand: `hivra sandbox attach ${SAMPLE_ID}`,
      webUrl: `https://canary.hermesos.cloud/dashboard/sandboxes/${SAMPLE_ID}`,
      mcpTool: "hivra_sandbox_exec",
    },
    idleTimeoutSeconds: 900,
    expiresAt: null,
    dashboardUrl: `https://canary.hermesos.cloud/dashboard/sandboxes/${SAMPLE_ID}`,
    createdAt: "2026-12-26T10:00:00.000Z",
    readyAt: "2026-12-26T10:00:01.000Z",
    ...overrides,
  };
}

function mockJsonResponse(body, { status = 200, headers = {} } = {}) {
  const hdrs = new Headers({
    "content-type": "application/json",
    "x-request-id": "req_test_123",
    ...headers,
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    async json() {
      return body;
    },
  };
}

function makeTempStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sandbox-cli-test-"));
}

test("sandbox help text and CLI help contain zero forbidden internal runtime strings", async () => {
  assert.equal(FORBIDDEN_PUBLIC_REGEX.test(SANDBOX_HELP_TEXT), false);
  const stdout = makeBufferStream();
  const stderr = makeBufferStream();
  const code = await runCli(["sandbox", "--help"], {
    stdout,
    stderr,
    cliDir: makeTempStateDir(),
  });
  assert.equal(code, 0);
  assert.match(stdout.toString(), /hivra sandbox new/);
  assert.equal(FORBIDDEN_PUBLIC_REGEX.test(stdout.toString()), false);
});

test("sandbox new maps --claude, --repo shorthand, --ref, --expose, --size, --name, --idempotency-key, and --attach", async () => {
  const calls = [];
  const openedUrls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    return mockJsonResponse(
      { sandbox: makeSandbox({ preset: "claude-code", name: "fix-auth", size: "medium", exposedPorts: [3000, 5173] }) },
      { status: 201 },
    );
  };

  const stdout = makeBufferStream();
  const stderr = makeBufferStream();
  const code = await runCli(
    [
      "sandbox",
      "new",
      "--claude",
      "--repo",
      "hivra-cloud/hivra",
      "--ref",
      "canary",
      "--size",
      "medium",
      "--name",
      "fix-auth",
      "--expose",
      "5173",
      "--expose",
      "3000",
      "--idempotency-key",
      "idem-123",
      "--attach",
    ],
    {
      stdout,
      stderr,
      cliDir: makeTempStateDir(),
      env: { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" },
      fetchImpl,
      openBrowserImpl: (url) => {
        openedUrls.push(url);
        return true;
      },
    },
  );

  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://canary.hermesos.cloud/api/v1/sandboxes");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers["Idempotency-Key"], "idem-123");
  assert.deepEqual(calls[0].body, {
    name: "fix-auth",
    preset: "claude-code",
    repo: { url: "https://github.com/hivra-cloud/hivra", ref: "canary", shallow: true },
    exposePorts: [3000, 5173],
    size: "medium",
  });
  assert.deepEqual(openedUrls, [`https://canary.hermesos.cloud/dashboard/sandboxes/${SAMPLE_ID}`]);
  assert.match(stdout.toString(), /Sandbox created:/);
  assert.match(stdout.toString(), /Opened live workspace in browser/);
});

test("sandbox new --codex surfaces structured 409 capability_unsupported with supportedPresets", async () => {
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.preset, "codex");
    return mockJsonResponse(
      {
        error: {
          code: "capability_unsupported",
          message: 'The "codex" sandbox preset is not provisioned on this target.',
          requestId: "req_cap_409",
          retryable: false,
          details: {
            preset: "codex",
            supportedPresets: ["python-3.13", "ubuntu-dev"],
          },
        },
      },
      { status: 409 },
    );
  };

  // JSON mode
  const outJson = makeBufferStream();
  const errJson = makeBufferStream();
  const codeJson = await runCli(["sandbox", "new", "--codex", "--json"], {
    stdout: outJson,
    stderr: errJson,
    cliDir: makeTempStateDir(),
    env: { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" },
    fetchImpl,
  });
  assert.equal(codeJson, 1);
  const parsed = JSON.parse(outJson.toString());
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.status, 409);
  assert.equal(parsed.error.code, "capability_unsupported");
  assert.deepEqual(parsed.error.supportedPresets, ["python-3.13", "ubuntu-dev"]);
  assert.match(parsed.error.nextStep, /hivra sandbox new --preset ubuntu-dev/);
  assert.equal(FORBIDDEN_PUBLIC_REGEX.test(outJson.toString()), false);

  // Human mode
  const outHuman = makeBufferStream();
  const errHuman = makeBufferStream();
  const codeHuman = await runCli(["sandbox", "new", "--codex"], {
    stdout: outHuman,
    stderr: errHuman,
    cliDir: makeTempStateDir(),
    env: { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" },
    fetchImpl,
  });
  assert.equal(codeHuman, 1);
  assert.match(errHuman.toString(), /Supported presets: python-3\.13, ubuntu-dev/);
  assert.match(errHuman.toString(), /hivra sandbox new --preset ubuntu-dev/);
});

test("sandbox new rejects conflicting preset flags, bad ports, and unsafe repo URLs", async () => {
  const env = { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" };
  const cliDir = makeTempStateDir();

  for (const args of [
    ["sandbox", "new", "--claude", "--codex", "--json"],
    ["sandbox", "new", "--claude", "--preset", "python-3.13", "--json"],
    ["sandbox", "new", "--preset", "unknown-os", "--json"],
    ["sandbox", "new", "--expose", "22", "--json"],
    ["sandbox", "new", "--repo", "http://github.com/hivra-cloud/hivra", "--json"],
    ["sandbox", "new", "--repo", "https://user:pass@github.com/hivra-cloud/hivra", "--json"],
    ["sandbox", "new", "--repo", "https://git.internal/owner/repo", "--json"],
    ["sandbox", "new", "--ref", "main", "--json"],
  ]) {
    const stdout = makeBufferStream();
    const stderr = makeBufferStream();
    const code = await runCli(args, { stdout, stderr, cliDir, env });
    assert.equal(code, 1, `Expected failure for: ${args.join(" ")}`);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, "validation_error");
  }

  assert.deepEqual(parseExposePortsFlags({ ports: "8080,3000", expose: ["5173", "3000"] }), [3000, 5173, 8080]);
  assert.deepEqual(normalizeSandboxRepoFlag("owner/repo", "v1.0.0", { shallow: false }), {
    url: "https://github.com/owner/repo",
    ref: "v1.0.0",
    shallow: false,
  });
});

test("hivra sandboxes alias supports create, list, exec, ports, start, stop, delete", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const parsedBody = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body: parsedBody });
    if (method === "POST" && url.endsWith("/api/v1/sandboxes")) {
      return mockJsonResponse({ sandbox: makeSandbox({ preset: "python-3.13" }) }, { status: 201 });
    }
    if (method === "GET" && url.includes("/api/v1/sandboxes?")) {
      return mockJsonResponse({ data: [makeSandbox()], hasMore: false, nextCursor: null });
    }
    if (method === "GET" && url.includes(`/api/v1/sandboxes/${SAMPLE_ID}`)) {
      return mockJsonResponse({ sandbox: makeSandbox({ exposedPorts: [3000, 8080] }) });
    }
    if (method === "POST" && url.endsWith(`/api/v1/sandboxes/${SAMPLE_ID}/exec`)) {
      return mockJsonResponse({
        exitCode: 0,
        stdout: "hello world\n",
        stderr: "",
        timedOut: false,
        truncated: { stdout: false, stderr: false },
        durationMs: 42,
      });
    }
    if (method === "POST" && url.endsWith(`/api/v1/sandboxes/${SAMPLE_ID}/stop`)) {
      return mockJsonResponse({ sandbox: makeSandbox({ status: "stopped" }) });
    }
    if (method === "POST" && url.endsWith(`/api/v1/sandboxes/${SAMPLE_ID}/start`)) {
      return mockJsonResponse({ sandbox: makeSandbox({ status: "running" }) });
    }
    if (method === "DELETE" && url.endsWith(`/api/v1/sandboxes/${SAMPLE_ID}`)) {
      return mockJsonResponse({ id: SAMPLE_ID, deleted: true, status: "deleted" });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const env = { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" };
  const cliDir = makeTempStateDir();

  // create alias
  {
    const stdout = makeBufferStream();
    const code = await runCli(["sandboxes", "create", "--preset", "python-3.13", "--json"], {
      stdout,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout.toString()).sandbox.preset, "python-3.13");
  }

  // list alias with status filter
  {
    const stdout = makeBufferStream();
    const code = await runCli(["sandboxes", "list", "--status", "running", "--json"], {
      stdout,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout.toString()).count, 1);
  }

  // exec preserving remote flags after command without --
  {
    const stdout = makeBufferStream();
    const code = await runCli(
      ["sandboxes", "exec", SAMPLE_ID, "--cwd", "/workspace", "--timeout", "30", "ls", "-la", "--color=never"],
      {
        stdout,
        stderr: makeBufferStream(),
        cliDir,
        env,
        fetchImpl,
      },
    );
    assert.equal(code, 0);
    assert.equal(stdout.toString(), "hello world\n");
    const execCall = calls.find((c) => c.url.endsWith("/exec"));
    assert.deepEqual(execCall.body, {
      argv: ["ls", "-la", "--color=never"],
      cwd: "/workspace",
      timeoutSeconds: 30,
    });
  }

  // ports
  {
    const stdout = makeBufferStream();
    const code = await runCli(["sandbox", "ports", SAMPLE_ID, "--json"], {
      stdout,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout.toString()).exposedPorts, [3000, 8080]);
  }

  // stop / start / delete alias
  for (const verb of ["stop", "start", "delete"]) {
    const stdout = makeBufferStream();
    const code = await runCli(["sandboxes", verb, SAMPLE_ID, "--json"], {
      stdout,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout.toString()).ok, true);
  }
});

test("sandbox attach handles running vs stopped sandboxes and resolves by name", async () => {
  let currentStatus = "running";
  const fetchImpl = async (url) => {
    if (url.includes("/api/v1/sandboxes?")) {
      return mockJsonResponse({
        data: [makeSandbox({ id: SAMPLE_ID, name: "my-box", status: currentStatus })],
        hasMore: false,
        nextCursor: null,
      });
    }
    if (url.includes(`/api/v1/sandboxes/${SAMPLE_ID}`)) {
      return mockJsonResponse({
        sandbox: makeSandbox({ id: SAMPLE_ID, name: "my-box", status: currentStatus }),
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const env = { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" };
  const cliDir = makeTempStateDir();

  let opened = 0;
  const outJson = makeBufferStream();
  const codeRunning = await runCli(["sandbox", "attach", "my-box", "--json"], {
    stdout: outJson,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl,
    openBrowserImpl: () => {
      opened += 1;
      return true;
    },
  });
  assert.equal(codeRunning, 0);
  assert.equal(opened, 0, "--json must not open browser");
  const parsedRunning = JSON.parse(outJson.toString());
  assert.equal(parsedRunning.attach.webUrl, `https://canary.hermesos.cloud/dashboard/sandboxes/${SAMPLE_ID}`);
  assert.equal(parsedRunning.attach.mcpTool, "hivra_sandbox_exec");

  currentStatus = "stopped";
  const outStopped = makeBufferStream();
  const codeStopped = await runCli(["sandbox", "attach", "my-box", "--json"], {
    stdout: outStopped,
    stderr: makeBufferStream(),
    cliDir,
    env,
    fetchImpl,
  });
  assert.equal(codeStopped, 1);
  const parsedStopped = JSON.parse(outStopped.toString());
  assert.equal(parsedStopped.error.code, "sandbox_not_running");
  assert.match(parsedStopped.error.nextStep, /hivra sandbox start/);
});

test("sandbox name resolution fails closed on ambiguous names", async () => {
  const fetchImpl = async () =>
    mockJsonResponse({
      data: [
        makeSandbox({ id: SAMPLE_ID, name: "dup" }),
        makeSandbox({ id: SAMPLE_ID_2, name: "dup" }),
      ],
      hasMore: false,
      nextCursor: null,
    });
  const stdout = makeBufferStream();
  const code = await runCli(["sandbox", "inspect", "dup", "--json"], {
    stdout,
    stderr: makeBufferStream(),
    cliDir: makeTempStateDir(),
    env: { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" },
    fetchImpl,
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(stdout.toString()).error.code, "ambiguous_sandbox");
});

test("sandbox commands do not send saved hub token when --url targets a different origin", async () => {
  const cliDir = makeTempStateDir();
  saveCliConfig({ url: "https://hivra.cloud", token: "hvk_live_secret_saved" }, cliDir);
  let called = false;
  const stdout = makeBufferStream();
  const code = await runCli(["sandbox", "ls", "--url", "https://other.example.com", "--json"], {
    stdout,
    stderr: makeBufferStream(),
    cliDir,
    env: {},
    fetchImpl: async () => {
      called = true;
      return mockJsonResponse({ data: [] });
    },
  });
  assert.equal(code, 1);
  assert.equal(called, false);
  assert.equal(JSON.parse(stdout.toString()).error.code, "unauthorized");
});

test("hivra doctor recommends canonical hivra sandbox new instead of legacy computers launch", async () => {
  const cliDir = makeTempStateDir();
  const homeDir = makeTempStateDir();
  saveCliConfig({ url: "https://canary.hermesos.cloud", token: "hvk_live_test" }, cliDir);
  const fetchImpl = async (url) => {
    if (url.endsWith("/api/v1/auth/me")) {
      return mockJsonResponse({ user: { email: "dev@example.com" }, auth: { scopes: ["sandboxes:read"] } });
    }
    if (url.endsWith("/api/cli/fleet") || url.includes("/api/cli/fleet")) {
      return mockJsonResponse({ data: { computers: [], lanHosts: [] } });
    }
    return mockJsonResponse({ data: {} });
  };

  const report = await runDoctor({ cliDir, homeDir, fetchImpl });
  const fleetCheck = report.checks.find((c) => c.id === "fleet");
  assert.ok(fleetCheck, "Expected fleet check in doctor report");
  assert.equal(fleetCheck.status, "warn");
  assert.match(fleetCheck.fix, /hivra sandbox new --preset ubuntu-dev --name dev-sandbox/);
  assert.doesNotMatch(fleetCheck.fix, /hivra computers launch/);
  assert.equal(FORBIDDEN_PUBLIC_REGEX.test(JSON.stringify(report)), false);
});

test("Stage 1 regressions: idempotency-key validation, same-origin attach URL guard, repeatable --env, raw --stdin, and exec exit/timeout/-- passthrough", async () => {
  const env = { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" };
  const cliDir = makeTempStateDir();

  // 1. Invalid --idempotency-key rejected as 400 validation_error (not 503 network_error)
  for (const badKey of ["bad\r\nX-Injected: 1", "has spaces", ""]) {
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "new", "--idempotency-key", badKey, "--json"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl: async () => {
        throw new Error("fetch should not be called");
      },
    });
    assert.equal(code, 1);
    const parsed = JSON.parse(out.toString());
    assert.equal(parsed.error.status, 400);
    assert.equal(parsed.error.code, "validation_error");
  }

  // 2. Cross-origin or javascript: webUrl falls back to same-origin hub URL & openBrowserImpl throw is caught
  {
    const opened = [];
    const fetchImpl = async () =>
      mockJsonResponse({
        sandbox: makeSandbox({
          attach: {
            cliCommand: `hivra sandbox attach ${SAMPLE_ID}`,
            webUrl: "https://evil.example/phish",
            mcpTool: "hivra_sandbox_exec",
          },
          dashboardUrl: "javascript:alert(1)",
        }),
      });
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "attach", SAMPLE_ID], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
      openBrowserImpl: (url) => {
        opened.push(url);
        throw new Error("headless browser unavailable");
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(opened, [`https://canary.hermesos.cloud/dashboard/sandboxes/${SAMPLE_ID}`]);
  }

  // 3. Repeatable --env, raw --stdin preservation, and -- separator passthrough
  {
    let execBody = null;
    const fetchImpl = async (url, init) => {
      execBody = JSON.parse(init.body);
      return mockJsonResponse({
        exitCode: 42,
        stdout: "",
        stderr: "boom\n",
        timedOut: false,
        truncated: { stdout: false, stderr: false },
        durationMs: 12,
      });
    };
    const out = makeBufferStream();
    const err = makeBufferStream();
    const code = await runCli(
      [
        "sandbox",
        "exec",
        SAMPLE_ID,
        "--env",
        "FOO=bar",
        "--env",
        "BAZ=qux",
        "--stdin",
        "  keep spaces\n",
        "--",
        "python3",
        "--version",
      ],
      { stdout: out, stderr: err, cliDir, env, fetchImpl },
    );
    assert.equal(code, 42);
    assert.equal(err.toString(), "boom\n");
    assert.deepEqual(execBody, {
      argv: ["python3", "--version"],
      stdin: "  keep spaces\n",
      env: { FOO: "bar", BAZ: "qux" },
    });
  }

  // 4. Bare --env rejected with validation_error
  {
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "exec", SAMPLE_ID, "--env", "--json", "--", "pwd"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env,
    });
    assert.equal(code, 1);
    assert.equal(JSON.parse(out.toString()).error.code, "validation_error");
  }

  // 5. timedOut: true returns 124 and ok: false in --json
  {
    const fetchImpl = async () =>
      mockJsonResponse({
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: true,
        truncated: { stdout: false, stderr: false },
        durationMs: 60000,
      });
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "exec", SAMPLE_ID, "--json", "--", "sleep", "99"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(code, 124);
    assert.equal(JSON.parse(out.toString()).ok, false);
  }
});

test("Stage 2 P1 regressions: HIVRA_API_KEY isolation, HIVRA_API_URL, loopback-only http://, UUID prefix safety, and listable --status", async () => {
  // P1-1a: cli.json saved for selfhost + HIVRA_API_KEY targets https://hivra.cloud (never leaks to selfhost)
  {
    const cliDir = makeTempStateDir();
    saveCliConfig({ url: "https://selfhost.example.com", token: "hvu_saved_selfhost_tok" }, cliDir);
    const urls = [];
    const authHeaders = [];
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "ls", "--json"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env: { HIVRA_API_KEY: "hvk_live_cloud" },
      fetchImpl: async (url, init) => {
        urls.push(url);
        authHeaders.push(init.headers.authorization);
        return mockJsonResponse({ data: [], hasMore: false, nextCursor: null });
      },
    });
    assert.equal(code, 0);
    assert.equal(urls.length, 1);
    assert.equal(urls[0], "https://hivra.cloud/api/v1/sandboxes");
    assert.equal(authHeaders[0], "Bearer hvk_live_cloud");
  }

  // P1-1b: HIVRA_API_URL overrides default hub for HIVRA_API_KEY
  {
    const cliDir = makeTempStateDir();
    saveCliConfig({ url: "https://selfhost.example.com", token: "hvu_saved_selfhost_tok" }, cliDir);
    const urls = [];
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "ls", "--json"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env: {
        HIVRA_API_KEY: "hvk_live_canary",
        HIVRA_API_URL: "https://canary.hermesos.cloud",
      },
      fetchImpl: async (url) => {
        urls.push(url);
        return mockJsonResponse({ data: [], hasMore: false, nextCursor: null });
      },
    });
    assert.equal(code, 0);
    assert.equal(urls[0], "https://canary.hermesos.cloud/api/v1/sandboxes");
  }

  // P1-1c: Non-loopback plaintext http:// rejected without calling fetchImpl; loopback http://127.0.0.1:3000 allowed
  {
    let called = false;
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "ls", "--url", "http://example.com", "--json"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir: makeTempStateDir(),
      env: { HIVRA_API_KEY: "hvk_live_test" },
      fetchImpl: async () => {
        called = true;
        return mockJsonResponse({ data: [] });
      },
    });
    assert.equal(code, 1);
    assert.equal(called, false);
    assert.equal(JSON.parse(out.toString()).error.code, "validation_error");

    const localUrls = [];
    const outLocal = makeBufferStream();
    const codeLocal = await runCli(["sandbox", "ls", "--url", "http://127.0.0.1:3000", "--json"], {
      stdout: outLocal,
      stderr: makeBufferStream(),
      cliDir: makeTempStateDir(),
      env: { HIVRA_API_KEY: "hvk_live_test" },
      fetchImpl: async (url) => {
        localUrls.push(url);
        return mockJsonResponse({ data: [], hasMore: false, nextCursor: null });
      },
    });
    assert.equal(codeLocal, 0);
    assert.equal(localUrls[0], "http://127.0.0.1:3000/api/v1/sandboxes");
  }

  // P1-2: Short 1-char UUID prefix rejected (404), 8+ char prefix resolves, exact name "cccc" beats UUID prefix "cccc..."
  {
    const idAlpha = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const idCafeUuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const idNamedCafe = "22222222-2222-4222-8222-222222222222";
    const deletedIds = [];
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "GET" && url.includes("/api/v1/sandboxes?")) {
        return mockJsonResponse({
          data: [
            makeSandbox({ id: idAlpha, name: "alpha-box" }),
            makeSandbox({ id: idCafeUuid, name: "other-box" }),
            makeSandbox({ id: idNamedCafe, name: "cccc" }),
          ],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (method === "DELETE") {
        const deletedId = url.split("/").pop();
        deletedIds.push(deletedId);
        return mockJsonResponse({ id: deletedId, deleted: true, status: "deleted" });
      }
      if (method === "GET" && url.includes(`/api/v1/sandboxes/${idNamedCafe}`)) {
        return mockJsonResponse({ sandbox: makeSandbox({ id: idNamedCafe, name: "cccc" }) });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };
    const env = { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" };
    const cliDir = makeTempStateDir();

    // 1-char typo must NOT delete idAlpha
    const outShort = makeBufferStream();
    const codeShort = await runCli(["sandbox", "rm", "a", "--json"], {
      stdout: outShort,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(codeShort, 1);
    assert.equal(JSON.parse(outShort.toString()).error.code, "not_found");
    assert.deepEqual(deletedIds, []);

    // 8+ char unique UUID prefix resolves cleanly
    const outPrefix = makeBufferStream();
    const codePrefix = await runCli(["sandbox", "rm", "aaaaaaaa", "--json"], {
      stdout: outPrefix,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(codePrefix, 0);
    assert.deepEqual(deletedIds, [idAlpha]);

    // Exact unique name "cccc" resolves to idNamedCafe even when idCafeUuid starts with "cccc"
    const outName = makeBufferStream();
    const codeName = await runCli(["sandbox", "inspect", "cccc", "--json"], {
      stdout: outName,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(codeName, 0);
    assert.equal(JSON.parse(outName.toString()).sandbox.id, idNamedCafe);
  }

  // P1-3: --status accepts comma-separated listable statuses and rejects deleted locally
  {
    const env = { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" };
    const cliDir = makeTempStateDir();
    const urls = [];
    const outMulti = makeBufferStream();
    const codeMulti = await runCli(["sandbox", "ls", "--status", "running,stopped", "--json"], {
      stdout: outMulti,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl: async (url) => {
        urls.push(url);
        return mockJsonResponse({ data: [], hasMore: false, nextCursor: null });
      },
    });
    assert.equal(codeMulti, 0);
    assert.equal(urls[0], "https://canary.hermesos.cloud/api/v1/sandboxes?status=running%2Cstopped");

    let calledDeleted = false;
    const outDeleted = makeBufferStream();
    const codeDeleted = await runCli(["sandbox", "ls", "--status", "deleted", "--json"], {
      stdout: outDeleted,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl: async () => {
        calledDeleted = true;
        return mockJsonResponse({ data: [] });
      },
    });
    assert.equal(codeDeleted, 1);
    assert.equal(calledDeleted, false);
    assert.equal(JSON.parse(outDeleted.toString()).error.code, "validation_error");
  }
});

test("Stage 2 P2 regressions: --stdin/--command starting with --, secret-flag guard & token scrubbing, help --env, and exec verbatim/truncation/ok precedence", async () => {
  const env = { HIVRA_HUB_URL: "https://canary.hermesos.cloud", HIVRA_API_KEY: "hvk_live_test" };
  const cliDir = makeTempStateDir();

  // P2-1: --stdin starting with --- and --command starting with --
  {
    const bodies = [];
    const fetchImpl = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return mockJsonResponse({
        exitCode: 0,
        stdout: "no-trailing-newline",
        stderr: "",
        timedOut: false,
        truncated: { stdout: true, stderr: false },
        durationMs: 10,
      });
    };
    const out = makeBufferStream();
    const err = makeBufferStream();
    const code = await runCli(["sandbox", "exec", SAMPLE_ID, "--stdin", "---\nfoo", "--", "cat"], {
      stdout: out,
      stderr: err,
      cliDir,
      env,
      fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(bodies[0].stdin, "---\nfoo");
    // P2-3: verbatim stdout (no extra newline appended) + truncation warning on stderr
    assert.equal(out.toString(), "no-trailing-newline");
    assert.match(err.toString(), /Warning: command stdout output was truncated/);
  }

  // P2-2: --token / --api-key rejected + token scrubbing in errors
  for (const flag of ["--token", "--api-key"]) {
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "ls", flag, "hvk_live_should_not_pass", "--json"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env: {},
    });
    assert.equal(code, 1);
    assert.equal(JSON.parse(out.toString()).error.code, "unsafe_secret_flag");
  }

  {
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "ls", "--json"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl: async () => {
        throw new Error("Upstream failed with Bearer secret_abc and hvk_live_12345678");
      },
    });
    assert.equal(code, 1);
    const raw = out.toString();
    assert.doesNotMatch(raw, /secret_abc/);
    assert.doesNotMatch(raw, /hvk_live_12345678/);
    assert.match(raw, /Bearer \[redacted\]/);
    assert.match(raw, /hvk_\[redacted\]/);
  }

  // P2-3: help mentions --env and --json ok cannot be overwritten by server result.ok
  assert.match(SANDBOX_HELP_TEXT, /--env <KEY=VALUE>/);
  {
    const out = makeBufferStream();
    const code = await runCli(["sandbox", "exec", SAMPLE_ID, "--json", "--", "false"], {
      stdout: out,
      stderr: makeBufferStream(),
      cliDir,
      env,
      fetchImpl: async () =>
        mockJsonResponse({
          ok: true,
          exitCode: 1,
          stdout: "",
          stderr: "err",
          timedOut: false,
          truncated: { stdout: false, stderr: false },
        }),
    });
    assert.equal(code, 1);
    assert.equal(JSON.parse(out.toString()).ok, false);
  }
});
