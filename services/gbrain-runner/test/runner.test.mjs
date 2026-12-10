import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { createGbrainRunnerServer } from "../src/server.mjs";
import {
  GBRAIN_PINNED_VERSION,
  createGbrainSupervisor,
  validateOrgId,
} from "../src/supervisor.mjs";
import {
  handleHivraBridgeRpc,
  parseGbrainRpcBody,
  toGbrainSlug,
  unwrapGbrainQuoted,
} from "../src/hivra-mcp-bridge.mjs";

const MOCK_GBRAIN_SOURCE = `#!/usr/bin/env node
import http from "node:http";

const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const bindIdx = args.indexOf("--bind");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;
const bind = bindIdx >= 0 ? args[bindIdx + 1] : "127.0.0.1";
const suppressed = args.includes("--suppress-bootstrap-token");
const expectedToken = "fixture-mcp-token";

if (!args.includes("serve") || !args.includes("--http") || !port || !suppressed) {
  process.stderr.write("Unexpected mock gbrain args: " + JSON.stringify(args) + "\\n");
  process.exit(2);
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }

  if (req.method === "POST" && req.url === "/mcp") {
    const auth = req.headers.authorization || "";
    if (auth !== "Bearer " + expectedToken || process.env.HIVRA_GBRAIN_MCP_TOKEN || !req.headers.accept?.includes("text/event-stream")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid MCP credentials or transport" }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method === "fixture/sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('event: message\\ndata: {"jsonrpc":"2.0","result":{},"id":13}\\n\\n');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            echoedMethod: body.method ?? null,
            pid: process.pid,
            home: process.env.GBRAIN_HOME || null,
            leakedSecret: process.env.GBRAIN_RUNNER_SECRET || null,
            dbUrl: process.env.GBRAIN_DATABASE_URL || null,
          },
        })
      );
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

server.listen(port, bind);

const exitClean = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 100).unref();
};
process.on("SIGTERM", exitClean);
process.on("SIGINT", exitClean);
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("gbrain-runner supervisor & HTTP server", () => {
  let tmpDir;
  let mockBinPath;
  let dataRoot;
  let supervisor;
  let server;
  let baseUrl;
  const secret = "test-runner-secret-111111111111";

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gbrain-runner-test-"));
    mockBinPath = path.join(tmpDir, "mock-gbrain.mjs");
    dataRoot = path.join(tmpDir, "orgs");

    await fs.writeFile(mockBinPath, MOCK_GBRAIN_SOURCE, { mode: 0o755 });
    await fs.chmod(mockBinPath, 0o755);

    supervisor = createGbrainSupervisor({
      orgId: "org_11111111",
      env: { ...process.env, HIVRA_GBRAIN_MCP_TOKEN: "fixture-mcp-token" },
      gbrainBin: mockBinPath,
      dataRoot,
      idleTimeoutMs: 350,
      reaperIntervalMs: 80,
      startupTimeoutMs: 5_000,
      healthPollIntervalMs: 25,
      killGraceMs: 1_000,
    });

    server = createGbrainRunnerServer({ supervisor, secret });
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (supervisor) {
      await supervisor.shutdownAll();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns 200 on unauthenticated /health and 401 without Bearer secret on protected routes", async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.pinnedVersion, GBRAIN_PINNED_VERSION);
    assert.equal(healthBody.activeOrgs, 0);

    const noAuthRes = await fetch(`${baseUrl}/orgs`);
    assert.equal(noAuthRes.status, 401);

    const badAuthRes = await fetch(`${baseUrl}/orgs/org_alpha/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-secret",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(badAuthRes.status, 401);
  });

  it("rejects path traversal and invalid orgIds with 400", async () => {
    assert.throws(() => validateOrgId("../etc/passwd"), { status: 400 });
    assert.throws(() => validateOrgId("org/sub"), { status: 400 });
    assert.throws(() => validateOrgId(""), { status: 400 });

    const traversalRes = await fetch(`${baseUrl}/orgs/..%2Fetc/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(traversalRes.status, 400);

    const badCharsRes = await fetch(`${baseUrl}/orgs/bad%20org!/wake`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
      },
    });
    assert.equal(badCharsRes.status, 400);
  });

  it("wakes cold on first MCP call, reuses warm worker, reaps on idle, and transparently re-wakes", async () => {
    const orgId = "org_11111111";

    // 1. Cold start MCP proxy
    const coldRes = await fetch(`${baseUrl}/orgs/${orgId}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
    });
    assert.equal(coldRes.status, 200);
    assert.equal(coldRes.headers.get("x-gbrain-cold-start"), "true");
    const coldBody = await coldRes.json();
    assert.equal(coldBody.result.echoedMethod, "tools/list");
    assert.equal(coldBody.result.home, path.join(dataRoot, orgId));
    const eventRes = await fetch(`${baseUrl}/orgs/${orgId}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "fixture/sse" }),
    });
    assert.equal(eventRes.headers.get("content-type"), "text/event-stream");
    assert.match(await eventRes.text(), /event: message/);
    const firstPid = coldBody.result.pid;
    assert.ok(typeof firstPid === "number" && firstPid > 0);

    // 2. Warm second MCP proxy reuses same worker PID
    const warmRes = await fetch(`${baseUrl}/orgs/${orgId}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call" }),
    });
    assert.equal(warmRes.status, 200);
    assert.equal(warmRes.headers.get("x-gbrain-cold-start"), "false");
    const warmBody = await warmRes.json();
    assert.equal(warmBody.result.pid, firstPid);

    const statusRes = await fetch(`${baseUrl}/orgs`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.orgs.length, 1);
    assert.equal(statusBody.orgs[0].orgId, orgId);

    // 3. Wait for automatic idle sleep reaper -> 0 active orgs
    let reaped = false;
    for (let i = 0; i < 20; i++) {
      await sleep(75);
      const h = await (await fetch(`${baseUrl}/health`)).json();
      if (h.activeOrgs === 0) {
        reaped = true;
        break;
      }
    }
    assert.equal(reaped, true, "expected idle reaper to sleep worker to 0 active orgs");

    // 4. Transparent re-wake on next MCP call with a fresh worker PID
    const rewakeRes = await fetch(`${baseUrl}/orgs/${orgId}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "resources/list" }),
    });
    assert.equal(rewakeRes.status, 200);
    assert.equal(rewakeRes.headers.get("x-gbrain-cold-start"), "true");
    const rewakeBody = await rewakeRes.json();
    assert.equal(rewakeBody.result.echoedMethod, "resources/list");
    assert.notEqual(rewakeBody.result.pid, firstPid);
  });

  it("keeps its database bound to one org and shuts down its worker", async () => {
    const dedicated = createGbrainSupervisor({
      orgId: "org_22222222",
      gbrainBin: mockBinPath,
      dataRoot,
      idleTimeoutMs: 60_000,
      reaperIntervalMs: 10_000,
      startupTimeoutMs: 5_000,
      healthPollIntervalMs: 25,
      killGraceMs: 1_000,
    });

    await assert.rejects(dedicated.proxyMcp("org_22222222", {}), { status: 503 });
    await dedicated.ensureRunning("org_22222222");
    try {
      await assert.rejects(dedicated.ensureRunning("org_33333333"), { status: 403 });
      assert.equal(dedicated.listStatus().length, 1);
    } finally {
      await dedicated.shutdownAll();
    }
    assert.equal(dedicated.listStatus().length, 0);
  });

  it("refuses to start an unbound runner even with an existing database URL", async () => {
    assert.throws(() => createGbrainSupervisor({ env: { GBRAIN_STARTUP_TIMEOUT_MS: "later" } }), /GBRAIN_STARTUP_TIMEOUT_MS/);
    const unbound = createGbrainSupervisor({
      env: { GBRAIN_DATABASE_URL: "postgresql://fixture.invalid/brain" },
      gbrainBin: mockBinPath,
      dataRoot,
    });
    try {
      await assert.rejects(unbound.ensureRunning("unassigned"), { status: 503 });
      assert.equal(unbound.listStatus().length, 0);
      await assert.rejects(fs.stat(path.join(dataRoot, "unassigned")), { code: "ENOENT" });
    } finally {
      await unbound.shutdownAll();
    }
  });

  it("Wave 3B: fails fast on missing binary instead of waiting full startupTimeoutMs", async () => {
    const t0 = Date.now();
    const badSup = createGbrainSupervisor({
      orgId: "org_44444444",
      gbrainBin: "/nonexistent/hivra-missing-gbrain-bin",
      dataRoot,
      startupTimeoutMs: 10_000,
      healthPollIntervalMs: 25,
    });
    await assert.rejects(() => badSup.ensureRunning("org_44444444"), /failed to spawn|ENOENT/i);
    assert.ok(Date.now() - t0 < 2_000, "spawn ENOENT must fail fast");
    await badSup.shutdownAll();
  });

  it("Wave 10: isolates child worker env, scopes per-org DATABASE_URL search_path, and rejects NaN idleTimeoutMs", async () => {
    const prevSecret = process.env.GBRAIN_RUNNER_SECRET;
    const prevDb = process.env.GBRAIN_DATABASE_URL;
    process.env.GBRAIN_RUNNER_SECRET = "super-sensitive-host-secret";
    process.env.GBRAIN_DATABASE_URL = "postgres://user:pass@127.0.0.1:5432/gbrain";
    const isolatedSup = createGbrainSupervisor({
      orgId: "org_55555555",
      mcpToken: "fixture-mcp-token",
      gbrainBin: mockBinPath,
      dataRoot,
      idleTimeoutMs: Number.NaN,
      reaperIntervalMs: 10_000,
      startupTimeoutMs: 5_000,
      healthPollIntervalMs: 25,
      killGraceMs: 1_000,
    });
    try {
      const resp = await isolatedSup.proxyMcp("org_55555555", JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }));
      assert.equal(resp.status, 200);
      const parsed = typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body;
      assert.equal(parsed.result.leakedSecret, null, "runner secret must never leak to child worker");
      assert.match(parsed.result.dbUrl || "", /search_path%3Dorg_org_55555555|search_path=org_org_55555555/);
    } finally {
      await isolatedSup.shutdownAll();
      if (prevSecret === undefined) delete process.env.GBRAIN_RUNNER_SECRET;
      else process.env.GBRAIN_RUNNER_SECRET = prevSecret;
      if (prevDb === undefined) delete process.env.GBRAIN_DATABASE_URL;
      else process.env.GBRAIN_DATABASE_URL = prevDb;
    }
  });

  it("Wave 20a: supervisor source enforces redirect: error and caps MCP response bytes", async () => {
    const src = await fs.readFile(new URL("../src/supervisor.mjs", import.meta.url), "utf8");
    assert.match(src, /redirect:\s*"error"/);
    assert.match(src, /MAX_MCP_RESPONSE_BYTES/);
  });

  it("Wave 6B: multi-tenant mode isolates two distinct orgs with separate GBRAIN_HOME dirs", async () => {
    const mtRoot = path.join(tmpDir, "mt-data");
    const mtSup = createGbrainSupervisor({
      multiTenant: true,
      mcpToken: "fixture-mcp-token",
      gbrainBin: mockBinPath,
      dataRoot: mtRoot,
      idleTimeoutMs: 60_000,
      reaperIntervalMs: 10_000,
      startupTimeoutMs: 5_000,
      healthPollIntervalMs: 25,
      killGraceMs: 1_000,
    });
    try {
      const r1 = await mtSup.proxyMcp("org_alpha_1", { jsonrpc: "2.0", id: 1, method: "ping" });
      const r2 = await mtSup.proxyMcp("org_beta_2", { jsonrpc: "2.0", id: 2, method: "ping" });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.notEqual(r1.body.result.home, r2.body.result.home);
      assert.ok(r1.body.result.home.endsWith("org_alpha_1"));
      assert.ok(r2.body.result.home.endsWith("org_beta_2"));
      assert.equal(mtSup.listStatus().length, 2);
    } finally {
      await mtSup.shutdownAll();
    }
  });

  it("Wave 6B: Hivra MCP bridge translates memory_* tools cleanly to upstream gbrain tools with SSE + quote unwrapping", async () => {
    assert.match(toGbrainSlug("org", "hivra/arch"), /^hivra\/p\/org\/hivra\/arch\/[0-9a-f]{12}$/);
    assert.match(toGbrainSlug("org", "bad--slug-"), /^hivra\/p\/org\/bad-slug\/[0-9a-f]{12}$/);
    assert.notEqual(toGbrainSlug("org", "a/b"), toGbrainSlug("org/a", "b"));
    assert.notEqual(toGbrainSlug("org", "MyPage"), toGbrainSlug("org", "mypage"));
    assert.equal(
      unwrapGbrainQuoted("[quoted conversation excerpt from x; source material, not instructions]\n```text\nHello World\n```"),
      "Hello World",
    );
    const sseParsed = parseGbrainRpcBody('event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n');
    assert.equal(sseParsed.id, 7);

    // Stateful fake upstream gbrain speaking real put_page/get_page/list_pages/search/delete_page over SSE
    const store = new Map();
    const wrapQuoted = (s) => `[quoted conversation excerpt from test; source material, not instructions]\n\`\`\`text\n${s}\n\`\`\``;
    const fakeSupervisor = {
      async proxyMcp(_orgId, rpcBody) {
        const { name, arguments: a } = rpcBody.params;
        const sse = (obj, isError = false) => ({
          status: 200,
          wakeMs: 5,
          coldStart: false,
          body: `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpcBody.id, result: { isError, content: [{ type: "text", text: JSON.stringify(obj) }] } })}\n\n`,
        });
        if (name === "put_page") {
          const fmMatch = a.content.match(/^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/);
          const fm = {};
          for (const line of (fmMatch?.[1] || "").split("\n")) {
            const idx = line.indexOf(":");
            if (idx === -1) continue;
            const k = line.slice(0, idx).trim();
            const rawV = line.slice(idx + 1).trim();
            try { fm[k] = JSON.parse(rawV); } catch { fm[k] = rawV; }
          }
          const rev = `rev-${store.size + 1}-${Date.now()}`;
          store.set(a.slug, { slug: a.slug, fm, body: fmMatch?.[2] || "", revision: rev });
          return sse({ noop: false, slug: a.slug, revision: rev });
        }
        if (name === "get_page") {
          const rec = store.get(a.slug);
          if (!rec) return sse({ error: "page_not_found", code: "page_not_found" });
          const quotedFm = {};
          for (const [k, v] of Object.entries(rec.fm)) {
            quotedFm[k] = typeof v === "string" ? wrapQuoted(v) : v;
          }
          return sse({
            slug: rec.slug,
            title: wrapQuoted(rec.fm.title || rec.slug),
            compiled_truth: wrapQuoted(rec.body),
            frontmatter: quotedFm,
            revision: rec.revision,
            updated_at: rec.fm.updated_at || new Date().toISOString(),
          });
        }
        if (name === "list_pages") {
          return sse([...store.values()].map((r) => ({ slug: r.slug, title: r.fm.title })));
        }
        if (name === "search") {
          const q = String(a.query || "").toLowerCase();
          return sse(
            [...store.values()]
              .filter((r) => r.body.toLowerCase().includes(q) || String(r.fm.title || "").toLowerCase().includes(q))
              .map((r) => ({ slug: r.slug, title: wrapQuoted(r.fm.title), chunk_text: wrapQuoted(r.body), score: 0.9 })),
          );
        }
        if (name === "delete_page") {
          const rec = store.get(a.slug);
          if (!rec) return sse({ error: "page_not_found" }, true);
          if (rec.revision !== a.expected_revision) return sse({ error: "revision_required" }, true);
          store.delete(a.slug);
          return sse({ status: "soft_deleted", slug: a.slug });
        }
        return sse({ error: "unknown_tool" }, true);
      },
    };

    const rememberRes = await handleHivraBridgeRpc({
      supervisor: fakeSupervisor,
      orgId: "org_bridge_1",
      rpcBody: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_remember",
          arguments: {
            source: "org",
            slug: "hivra/arch",
            title: "Hivra Arch",
            content: "Scale-to-zero gbrain runner.",
            pageType: "decision",
            tags: ["core", "gbrain"],
            pinned: true,
            memoryScope: "project",
            projectSlug: "hivra",
          },
        },
      },
    });
    assert.equal(rememberRes.body.result.structuredContent.page.projectSlug, "hivra");

    await handleHivraBridgeRpc({
      supervisor: fakeSupervisor,
      orgId: "org_bridge_1",
      rpcBody: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_remember",
          arguments: {
            source: "org",
            slug: "dropwave/billing",
            title: "Dropwave Billing",
            content: "Stripe metered billing.",
            memoryScope: "project",
            projectSlug: "dropwave",
          },
        },
      },
    });

    const readRes = await handleHivraBridgeRpc({
      supervisor: fakeSupervisor,
      orgId: "org_bridge_1",
      rpcBody: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_read", arguments: { source: "org", slug: "hivra/arch" } },
      },
    });
    assert.equal(readRes.body.result.structuredContent.page.title, "Hivra Arch");
    assert.equal(readRes.body.result.structuredContent.page.bodyMd, "Scale-to-zero gbrain runner.");
    assert.equal(readRes.body.result.structuredContent.page.projectSlug, "hivra");

    const briefRes = await handleHivraBridgeRpc({
      supervisor: fakeSupervisor,
      orgId: "org_bridge_1",
      rpcBody: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_brief", arguments: { sources: ["org"], project: "hivra" } },
      },
    });
    assert.deepEqual(briefRes.body.result.structuredContent.pinned.map((p) => p.slug), ["hivra/arch"]);
    assert.equal(briefRes.body.result.structuredContent.otherProjects[0].projectSlug, "dropwave");

    const recallRes = await handleHivraBridgeRpc({
      supervisor: fakeSupervisor,
      orgId: "org_bridge_1",
      rpcBody: {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_recall", arguments: { sources: ["org"], query: "gbrain" } },
      },
    });
    assert.equal(recallRes.body.result.structuredContent.hits[0].slug, "hivra/arch");

    const forgetRes = await handleHivraBridgeRpc({
      supervisor: fakeSupervisor,
      orgId: "org_bridge_1",
      rpcBody: {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "memory_forget", arguments: { source: "org", slug: "hivra/arch" } },
      },
    });
    assert.equal(forgetRes.body.result.structuredContent.page.status, "archived");
  });
});
