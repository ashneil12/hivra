/** @jest-environment node */
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

// The universal catalog app gateway must let an app own POST /login: the
// gateway's own connect-login handler answers 401 "this box is private" for
// every other agent kind, which broke real app logins (Grafana). Boot the
// unmodified server.js as catalog-app against a stub upstream and prove the
// app's login POST arrives, while the gateway's reserved paths stay reserved.

const TOKEN = "d".repeat(64);
const SERVER_PATH = path.join(process.cwd(), "provisioner/hivra-chat/server.js");
const SERVER_SOURCE = fs.readFileSync(SERVER_PATH, "utf8");

type Hit = { method: string; url: string; body: string };
type WsHit = { url: string; headers: http.IncomingHttpHeaders };

async function freeCatalogPort(): Promise<number> {
  for (let port = 4999; port >= 3200; port--) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = http.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error("no free catalog host port in 3200-4999");
}

describe("catalog-app gateway /login routing", () => {
  let home: string;
  let metaFile: string;
  let upstream: http.Server;
  let upstreamPort: number;
  let hits: Hit[];
  let wsHits: WsHit[];
  let sseAborted = false;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-catalog-gw-"));
    fs.mkdirSync(path.join(home, ".hivra"), { recursive: true });
    fs.writeFileSync(path.join(home, ".hivra", "api-token"), TOKEN);
    upstreamPort = await freeCatalogPort();
    hits = [];
    wsHits = [];
    sseAborted = false;
    upstream = http.createServer((req, res) => {
      if (req.url === "/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write("data: hello\n\n");
        res.on("close", () => { sseAborted = true; });
        return;
      }
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        hits.push({ method: req.method || "", url: req.url || "", body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ upstream: true, path: req.url }));
      });
    });
    const upstreamSockets = new Set<net.Socket>();
    upstream.on("connection", (socket) => { upstreamSockets.add(socket); socket.once("close", () => upstreamSockets.delete(socket)); });
    upstream.on("upgrade", (req, socket) => {
      upstreamSockets.add(socket as net.Socket);
      socket.once("close", () => upstreamSockets.delete(socket as net.Socket));
      wsHits.push({ url: req.url || "", headers: req.headers });
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    });
    upstream.listen(upstreamPort, "127.0.0.1");
    await once(upstream, "listening");
    closers.push(async () => {
      for (const socket of upstreamSockets) socket.destroy();
      if (upstream.listening) { upstream.closeAllConnections?.(); await new Promise<void>((r) => upstream.close(() => r())); }
    });
    metaFile = path.join(home, "catalog-app.json");
    fs.writeFileSync(metaFile, JSON.stringify({
      appId: "testapp", name: "TestApp", kind: "docker-web",
      hostPort: upstreamPort, healthPath: "/", proxyMode: "standard",
    }));
  });
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function boot(): Promise<number> {
    let server: http.Server | undefined;
    const realRequire = createRequire(SERVER_PATH);
    const gwSockets = new Set<net.Socket>();
    const fakeHttp = {
      ...http,
      createServer: (handler: http.RequestListener) => {
        server = http.createServer(handler);
        server.on("connection", (socket) => { gwSockets.add(socket); socket.once("close", () => gwSockets.delete(socket)); });
        return server;
      },
    };
    vm.runInNewContext(SERVER_SOURCE, {
      require: (name: string) => {
        if (name === "http") return fakeHttp;
        if (["path", "crypto", "net", "fs", "child_process", "./llm-application.js", "./guarded-files.cjs", "./agent-zero-editor.cjs", "./chat-runs.cjs", "./import-state.cjs"].includes(name)) return realRequire(name);
        throw new Error(`Unexpected guest dependency: ${name}`);
      },
      process: { env: { HOME: home, HIVRA_CHAT_PORT: "0", HIVRA_AGENT_KIND: "catalog-app", HIVRA_CATALOG_APP_META: metaFile }, once: () => undefined, getuid: () => os.userInfo().uid },
      __dirname: path.dirname(SERVER_PATH),
      console: { log: () => undefined, warn: () => undefined, error: () => undefined },
      Buffer, URL, URLSearchParams, setTimeout, clearTimeout, setImmediate,
    }, { filename: SERVER_PATH });
    if (!server) throw new Error("gateway did not create its HTTP server");
    const created = server;
    closers.push(async () => {
      for (const socket of gwSockets) socket.destroy();
      if (created.listening) { created.closeAllConnections?.(); await new Promise<void>((r) => created.close(() => r())); }
    });
    return created.listening ? Promise.resolve((created.address() as AddressInfo).port)
      : once(created, "listening").then(() => (created.address() as AddressInfo).port);
  }

  function request(port: number, method: string, pathname: string, body?: unknown, auth = true): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = http.request({
        hostname: "127.0.0.1", port, path: pathname, method, agent: false,
        headers: { Host: "box.hivra.test", ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}) },
      }, (res) => {
        let text = ""; res.setEncoding("utf8"); res.on("data", (c) => { text += c; });
        res.once("end", () => { let json: Record<string, unknown> = {}; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, text, json }); });
      });
      req.once("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  it("proxies POST /login to the catalog app instead of the connect-login deny page", async () => {
    const port = await boot();
    const res = await request(port, "POST", "/login", { username: "owner", password: "secret", next: "/" });
    expect(res.status).toBe(200);
    expect(res.json.upstream).toBe(true);
    expect(hits).toEqual([{ method: "POST", url: "/login", body: JSON.stringify({ username: "owner", password: "secret", next: "/" }) }]);
  });

  it("keeps the gateway's reserved paths away from the app", async () => {
    const port = await boot();
    hits = [];
    expect((await request(port, "GET", "/healthz", undefined, false)).status).toBe(200);
    expect((await request(port, "GET", "/connect/abc:def", undefined, false)).status).toBe(401);
    expect((await request(port, "POST", "/auth/bootstrap", "token=" + TOKEN + "&destination=/", false)).status).toBe(303);
    expect((await request(port, "POST", "/connect/grant", { label: "x" })).status).toBe(400);
    expect(hits).toEqual([]);
    // Ordinary app paths still proxy through.
    expect((await request(port, "GET", "/dashboard")).json.upstream).toBe(true);
    expect(hits.map((h) => h.url)).toEqual(["/dashboard"]);
  });

  it("proxies /app/<path> to the catalog app; only the bare entry URLs redirect", async () => {
    // A Dufs upload of a file under a share folder literally named "app"
    // sends PUT /app/report.txt. The gateway used to intercept the whole
    // /app/* prefix and answer the entry's 303 to /; the browser followed
    // it as a GET, read the root page's 200 and reported a successful
    // upload that never reached Dufs. The entry owns only its two exact
    // URLs; everything deeper is the app's own URL space.
    const port = await boot();
    const put = await request(port, "PUT", "/app/report.txt", "report-body");
    expect(put.status).toBe(200);
    expect(put.json.upstream).toBe(true);
    expect(hits).toEqual([{ method: "PUT", url: "/app/report.txt", body: "report-body" }]);

    // Read-back under the same folder, plus an ordinary filename.
    hits = [];
    expect((await request(port, "GET", "/app/report.txt")).json.upstream).toBe(true);
    expect((await request(port, "PUT", "/report.txt", "x")).json.upstream).toBe(true);
    expect(hits.map((h) => ({ method: h.method, url: h.url }))).toEqual([
      { method: "GET", url: "/app/report.txt" },
      { method: "PUT", url: "/report.txt" },
    ]);

    // The entry keeps exactly its two URLs: /app and /app/ still land on the
    // gateway (303 to / once the app answers its health probe — which is the
    // one upstream hit this block produces).
    hits = [];
    expect((await request(port, "GET", "/app")).status).toBe(303);
    expect((await request(port, "GET", "/app/")).status).toBe(303);
    expect(hits).toEqual([
      { method: "GET", url: "/", body: "" },
      { method: "GET", url: "/", body: "" },
    ]);
  });

  it("proxies catalog app /api/login/* endpoints while keeping /api/login/status and /api/login/complete on the gateway", async () => {
    const port = await boot();
    hits = [];

    const loginStatus = await request(port, "GET", "/api/login/status");
    expect(loginStatus.status).toBe(200);
    expect(loginStatus.json).toEqual({ loggedIn: true, email: null, sub: null });

    const loginComplete = await request(port, "POST", "/api/login/complete", {});
    expect(loginComplete.status).toBe(200);
    expect(loginComplete.json).toEqual({ ok: true });
    expect(hits).toEqual([]);

    const loginStart = await request(port, "POST", "/api/login/start", "email=owner%40example.com");
    expect(loginStart.status).toBe(200);
    expect(loginStart.json.upstream).toBe(true);

    const loginVerify = await request(port, "POST", "/api/login/verify", "code=123456");
    expect(loginVerify.status).toBe(200);
    expect(loginVerify.json.upstream).toBe(true);

    const appStatus = await request(port, "GET", "/api/status");
    expect(appStatus.status).toBe(200);
    expect(appStatus.json.upstream).toBe(true);

    const appRetry = await request(port, "POST", "/api/retry", "");
    expect(appRetry.status).toBe(200);
    expect(appRetry.json.upstream).toBe(true);

    expect(hits.map((h) => ({ method: h.method, url: h.url }))).toEqual([
      { method: "POST", url: "/api/login/start" },
      { method: "POST", url: "/api/login/verify" },
      { method: "GET", url: "/api/status" },
      { method: "POST", url: "/api/retry" },
    ]);
  });

  it("hardens WebSocket headers, prefix boundaries, /desktop gating, watchdog/import reservations, malformed encoding, and SSE aborts", async () => {
    const upgrade = async (port: number, pathname: string, extraHeaders: Record<string, string> = {}) => {
      const socket = net.connect(port, "127.0.0.1");
      await once(socket, "connect");
      const lines = Object.entries({
        Host: "box.hivra.test", Upgrade: "websocket", Connection: "Upgrade",
        Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test", ...extraHeaders,
      }).map(([k, v]) => `${k}: ${v}`);
      socket.write(`GET ${pathname} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      const reply = await new Promise<string>((resolve) => {
        socket.once("data", (chunk) => resolve(String(chunk)));
        socket.once("close", () => resolve("closed"));
        socket.once("error", () => resolve("closed"));
      });
      socket.destroy();
      return reply;
    };

    const port = await boot();
    hits = [];
    wsHits = [];

    // #1: Non-desktop catalog-app does not expose /desktop to unauthenticated port 8090.
    expect((await request(port, "GET", "/desktop/handoff", undefined, false)).status).toBe(404);
    expect(await upgrade(port, "/desktop/sessions/1/ws", { Authorization: "" })).toMatch(/^HTTP\/1\.1 401/);
    expect(await upgrade(port, "/desktop/sessions/1/ws")).toBe("closed");

    // #2 & #3: Catalog-app WS preserves /terminals and /vnc-stream prefixes and sends sanitized standard headers.
    expect(await upgrade(port, "/terminals/1/ws", { "X-Forwarded-Host": "evil.example", "X-Forwarded-For": "203.0.113.9" })).toMatch(/^HTTP\/1\.1 101/);
    expect(await upgrade(port, "/vnc-stream")).toMatch(/^HTTP\/1\.1 101/);
    expect(wsHits.map(w => w.url)).toEqual(["/terminals/1/ws", "/vnc-stream"]);
    expect(wsHits[0].headers.host).toBe(`127.0.0.1:${upstreamPort}`);
    expect(wsHits[0].headers["x-forwarded-host"]).toBe("box.hivra.test");
    expect(wsHits[0].headers["x-forwarded-proto"]).toBe("https");
    expect(wsHits[0].headers["x-forwarded-for"]).toBeUndefined();

    // #5a: /api/surface-watchdog and /api/import/status stay on the gateway.
    expect((await request(port, "GET", "/api/surface-watchdog")).status).toBe(404);
    expect((await request(port, "GET", "/api/import/status")).status).toBe(200);
    expect(hits).toEqual([]);

    // #7: Malformed percent-encoding returns 400 instead of crashing the gateway.
    expect((await request(port, "DELETE", "/api/mcp/%E0%A4%A")).status).toBe(400);
    expect((await request(port, "GET", "/api/sessions/%E0%A4%A")).status).toBe(400);
    expect((await request(port, "DELETE", "/api/skills/%E0%A4%A")).status).toBe(400);

    // #6.3: Closing an SSE client aborts the upstream request instead of leaking it.
    await new Promise<void>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1", port, path: "/events/stream", method: "GET", agent: false,
        headers: { Host: "box.hivra.test", Authorization: `Bearer ${TOKEN}` },
      }, (res) => {
        res.once("data", () => { req.destroy(); resolve(); });
      });
      req.once("error", () => resolve());
      req.end();
    });
    for (let i = 0; i < 40 && !sseAborted; i++) await new Promise(r => setTimeout(r, 25));
    expect(sseAborted).toBe(true);

    // #2 loopback-origin mode: rewrites only https same-box Origin (never http://) on WS.
    fs.writeFileSync(metaFile, JSON.stringify({
      appId: "testapp", name: "TestApp", kind: "docker-web",
      hostPort: upstreamPort, healthPath: "/", proxyMode: "loopback-origin",
    }));
    const lbPort = await boot();
    wsHits = [];
    expect(await upgrade(lbPort, "/live/ws", { Origin: "https://box.hivra.test", "X-Forwarded-Host": "evil.example" })).toMatch(/^HTTP\/1\.1 101/);
    expect(await upgrade(lbPort, "/live/ws", { Origin: "http://box.hivra.test" })).toMatch(/^HTTP\/1\.1 101/);
    expect(wsHits[0].headers.host).toBe(`127.0.0.1:${upstreamPort}`);
    expect(wsHits[0].headers.origin).toBe(`http://127.0.0.1:${upstreamPort}`);
    expect(wsHits[0].headers["x-forwarded-host"]).toBeUndefined();
    expect(wsHits[1].headers.origin).toBe("http://box.hivra.test");
  });
});
