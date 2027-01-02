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

// RFC 6455's sample nonce, built at run time so it never reads as a credential.
const WS_NONCE = Buffer.from("the sample nonce").toString("base64");

// The gateway's side of a Hermes computer: Hermes's own web UI mounted under
// /hermes behind the Hivra token gate, for HTTP and for its WebSockets
// (/api/ws, /api/pty), with the headers Hermes needs (its own loopback Host
// and Origin, the path prefix in X-Forwarded-Prefix) and nothing the browser
// sent that could change its idea of its public address. /hermes is the
// Webapp (Hermes's Desktop workspace in a browser) when Hermes's gateway
// serves it, entered through Hermes's own one-use sign-in link, and the
// dashboard otherwise. The unmodified gateway runs here against recording
// upstreams.

const TOKEN = "d".repeat(64);
const DASHBOARD_TOKEN = "e".repeat(64);
const SERVER_PATH = path.join(process.cwd(), "provisioner/hivra-chat/server.js");
const SERVER_SOURCE = fs.readFileSync(SERVER_PATH, "utf8");

interface Seen { url: string; headers: http.IncomingHttpHeaders }

describe("gateway Hermes mount", () => {
  let home: string;
  let state: string;
  const closers: Array<() => Promise<void>> = [];
  let hermesOutput: string | null;
  let webappOutput: string | null;
  let webappStderr: string;
  let webappExecHook: ((args: string[], callback: (error: Error | null, stdout: string, stderr?: string) => void) => boolean | { kill: (signal?: string) => void }) | null;
  let hermesCalls: string[][];
  // Hermes's own config, as `hermes config get/set` sees it.
  let hermesConfig: Record<string, string>;
  let hermesConfigSetFails: boolean;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-hermes-gateway-"));
    state = path.join(home, "state");
    fs.mkdirSync(state);
    hermesOutput = "Hermes Agent v0.23.1 (2026.11.1)\nInstall directory: /home/bux/.hermes/hermes-agent\n";
    webappOutput = `→ Reusing Hermes Webapp renderer\nOpen the Webapp with this one-use link (valid for 60 seconds):\n  http://127.0.0.1:9120/webapp/launch#ticket=${"T".repeat(43)}\n`;
    webappStderr = "";
    webappExecHook = null;
    hermesCalls = [];
    hermesConfig = { "model.default": "deepseek-v4-1-flash", "model.base_url": "https://hivra.test/api/managed-venice/v1", "model.provider": "custom" };
    hermesConfigSetFails = false;
  });
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const files = () => ({
    record: path.join(state, "agent-app.json"),
    status: path.join(state, "agent-app-update.json"),
    lock: path.join(state, "agent-app-update.lock"),
  });

  function boot(kind: string, env: Record<string, string> = {}, clock: Pick<DateConstructor, "now"> = Date): Promise<number> {
    fs.mkdirSync(path.join(home, ".hivra"), { recursive: true });
    fs.writeFileSync(path.join(home, ".hivra", "api-token"), TOKEN);
    fs.writeFileSync(path.join(home, ".hivra", "agent-kind"), `${kind}\n`);
    let server: http.Server | undefined;
    const sockets = new Set<net.Socket>();
    const realRequire = createRequire(SERVER_PATH);
    const fakeHttp = {
      ...http,
      createServer: (handler: http.RequestListener) => {
        server = http.createServer(handler);
        server.on("connection", (socket) => sockets.add(socket));
        return server;
      },
    };
    const childProcess = {
      spawn: () => ({ on: () => undefined, unref: () => undefined, stdout: { on: () => undefined }, stderr: { on: () => undefined } }),
      execFile: (file: string, args: string[], _options: unknown, callback?: (error: Error | null, stdout: string, stderr?: string) => void) => {
        if (typeof callback !== "function") return;
        if (file.endsWith("hermes")) {
          hermesCalls.push(args);
          if (args[0] === "webapp" && webappExecHook) {
            const handled = webappExecHook(args, callback);
            if (handled) return typeof handled === "object" ? handled : undefined;
          }
          if (args[0] === "config" && args[1] === "get") {
            const value = hermesConfig[args[2]];
            setImmediate(() => value === undefined ? callback(new Error(`Config key not set: ${args[2]}`), "", "") : callback(null, `${value}\n`, ""));
            return;
          }
          if (args[0] === "config" && args[1] === "set") {
            if (!hermesConfigSetFails) hermesConfig[args[2]] = args[3];
            setImmediate(() => callback(hermesConfigSetFails ? new Error("exit 1") : null, "", ""));
            return;
          }
          const output = args[0] === "webapp" ? webappOutput : hermesOutput;
          const stderr = args[0] === "webapp" ? webappStderr : "";
          setImmediate(() => output === null ? callback(new Error("not found"), "", stderr) : callback(null, output, stderr));
          return;
        }
        setImmediate(() => callback(new Error(`unexpected ${file}`), "", ""));
      },
    };
    const { record, status, lock } = files();
    vm.runInNewContext(SERVER_SOURCE, {
      require: (name: string) => {
        if (name === "http") return fakeHttp;
        if (name === "child_process") return childProcess;
        if (["fs", "path", "crypto", "net", "./llm-application.js", "./guarded-files.cjs", "./agent-zero-editor.cjs", "./chat-runs.cjs", "./import-state.cjs"].includes(name)) return realRequire(name);
        throw new Error(`Unexpected guest dependency: ${name}`);
      },
      process: {
        env: {
          HOME: home, HIVRA_CHAT_PORT: "0", HIVRA_AGENT_KIND: kind,
          HIVRA_AGENT_APP_RECORD: record, HIVRA_AGENT_APP_STATUS: status, HIVRA_AGENT_APP_LOCK: lock,
          HERMES_BIN: path.join(home, "hermes"), ...env,
        },
        once: () => undefined,
        getuid: () => os.userInfo().uid,
      },
      __dirname: path.dirname(SERVER_PATH),
      console: { log: () => undefined, warn: () => undefined, error: () => undefined },
      Buffer, Date: clock, URL, URLSearchParams, setTimeout, clearTimeout, setImmediate,
    }, { filename: SERVER_PATH });
    if (!server) throw new Error("gateway did not create its HTTP server");
    const created = server;
    closers.push(async () => {
      for (const socket of sockets) socket.destroy();
      if (created.listening) await new Promise<void>((r) => created.close(() => r()));
    });
    return created.listening ? Promise.resolve((created.address() as AddressInfo).port)
      : once(created, "listening").then(() => (created.address() as AddressInfo).port);
  }

  async function upstream(page = { type: "text/plain", body: "hermes" }, resetTicket = false, sessionHeader?: string) {
    const seen = { http: [] as Seen[], ws: [] as Seen[] };
    const sockets = new Set<net.Socket>();
    let sequence = 0;
    const minted = new Set<string>();
    const app = http.createServer((req, res) => {
      seen.http.push({ url: req.url ?? "", headers: req.headers });
      if (req.url?.split("?", 1)[0] === "/api/webapp/socket-ticket") {
        if (resetTicket) return void req.socket.destroy();
        if (page.type === "text/plain" || (sessionHeader && req.headers["x-hermes-session-token"] !== sessionHeader)) {
          res.writeHead(401).end();
          return;
        }
        if (sessionHeader) {
          const ticket = `fixture-${++sequence}`;
          minted.add(ticket);
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket }));
          return;
        }
      }
      res.writeHead(200, { "Content-Type": page.type, "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; frame-ancestors 'none'" });
      res.end(page.body);
    });
    app.on("connection", (socket) => sockets.add(socket));
    app.on("upgrade", (req, socket) => {
      seen.ws.push({ url: req.url ?? "", headers: req.headers });
      if (sessionHeader && !minted.delete(String(req.headers["sec-websocket-protocol"]).split(", ")[1]?.slice("hermes-gateway-ticket.".length))) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    });
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    const port = (app.address() as AddressInfo).port;
    const stop = async () => { for (const socket of sockets) socket.destroy(); if (app.listening) await new Promise<void>((r) => app.close(() => r())); };
    const start = async () => { minted.clear(); app.listen(port, "127.0.0.1"); await once(app, "listening"); };
    closers.push(stop);
    return { port, stop, start, ...seen };
  }

  // Nothing listens here: a computer whose Hermes gateway does not serve the Webapp.
  async function closedPort(): Promise<number> {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    return port;
  }

  async function webapp() {
    return upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Hermes</title>" });
  }

  function request(port: number, pathname: string, headers: Record<string, string> = {}, { auth = true, method = "GET", body = "" } = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1", port, path: pathname, method, agent: false,
        headers: { Host: "box.hivra.test", Accept: "application/json", ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), ...headers },
      }, (res) => {
        let text = ""; res.setEncoding("utf8"); res.on("data", (c) => { text += c; });
        res.once("end", () => { let json: Record<string, unknown> = {}; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, text, headers: res.headers, json }); });
      });
      req.once("error", reject);
      req.end(body);
    });
  }

  // The gateway checks the Webapp at start and follows it within seconds; wait
  // until /hermes reaches the expected upstream.
  async function settle(port: number, target: { http: Seen[] }) {
    for (let tries = 0; tries < 80; tries += 1) {
      const before = target.http.length;
      await request(port, "/hermes/.probe");
      if (target.http.slice(before).some((seen) => seen.url === "/.probe")) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("/hermes never reached the expected upstream");
  }

  async function upgrade(port: number, pathname: string, headers: Record<string, string>): Promise<string> {
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    const lines = Object.entries({ Host: "box.hivra.test", Upgrade: "websocket", Connection: "Upgrade", ...headers }).map(([k, v]) => `${k}: ${v}`);
    socket.write(`GET ${pathname} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    // A refused upgrade is answered or simply closed.
    const reply = await new Promise<string>((resolve) => {
      socket.once("data", (chunk) => resolve(String(chunk)));
      socket.once("close", () => resolve("closed"));
      socket.once("error", () => resolve("closed"));
    });
    socket.destroy();
    return reply;
  }

  it("strips /hermes, presents Hermes's own loopback Host and Origin, and announces the prefix", async () => {
    const app = await upstream();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(app.port), HERMES_WEBAPP_PORT: String(await closedPort()) });
    const page = await request(port, "/hermes/sessions?x=1", {
      Origin: "https://box.hivra.test",
      "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.9",
      Forwarded: "host=evil.example", "X-Forwarded-Prefix": "/evil",
      Cookie: "__Host-hivra_auth=secret; hermes_session=keep",
    });
    expect(page.status).toBe(200);
    expect(page.text).toBe("hermes");
    // The gate, not Hermes, is the access boundary: framing is allowed.
    expect(page.headers["x-frame-options"]).toBeUndefined();
    const seen = app.http[0];
    expect(seen.url).toBe("/sessions?x=1");
    expect(seen.headers.host).toBe(`127.0.0.1:${app.port}`);
    expect(seen.headers.origin).toBe(`http://127.0.0.1:${app.port}`);
    expect(seen.headers["x-forwarded-prefix"]).toBe("/hermes");
    for (const dropped of ["x-forwarded-host", "x-forwarded-proto", "x-forwarded-for", "forwarded"]) expect(seen.headers[dropped]).toBeUndefined();
    // Hivra's own credential never reaches Hermes; Hermes's own cookie does.
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers.cookie).toBe("hermes_session=keep");
  });

  it("serves the bare mount as the root and sends no Origin Hermes did not get", async () => {
    const app = await upstream();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(app.port), HERMES_WEBAPP_PORT: String(await closedPort()) });
    await request(port, "/hermes");
    await request(port, "/hermes/");
    expect(app.http.map((seen) => seen.url)).toEqual(["/", "/"]);
    expect(app.http[0].headers.origin).toBeUndefined();
  });

  it("refuses everything under /hermes without the Hivra token, HTTP and WebSocket", async () => {
    const app = await upstream();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(app.port), HERMES_WEBAPP_PORT: String(await closedPort()) });
    expect((await request(port, "/hermes/", {}, { auth: false })).status).not.toBe(200);
    expect(await upgrade(port, "/hermes/api/ws", {})).toMatch(/^HTTP\/1\.1 401/);
    expect(await upgrade(port, "/hermes/api/pty", { Authorization: "Bearer nope" })).toMatch(/^HTTP\/1\.1 401/);
    expect(app.http).toEqual([]);
    expect(app.ws).toEqual([]);
  });

  it("discovers the Desktop backend without credentials, then requires its own token for HTTP and WebSocket", async () => {
    const dashboard = await upstream({ type: "text/html", body: `<script>window.__HERMES_SESSION_TOKEN__="${DASHBOARD_TOKEN}";</script>` });
    const browser = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(browser.port) });
    const discovery = "/hermes-desktop/api/status";
    expect((await request(port, discovery, {}, { auth: false })).status).toBe(404);
    fs.writeFileSync(path.join(home, ".hivra", "hermes-desktop-token"), DASHBOARD_TOKEN + "\n", { mode: 0o600 });
    const publicStatus = await request(port, discovery, {}, { auth: false });
    expect(publicStatus.status).toBe(200);
    expect(publicStatus.json).toEqual({ auth_required: false });
    expect((await request(port, "/api/hermes-desktop-connection", {}, { auth: false })).status).toBe(401);
    const connection = (await request(port, "/api/hermes-desktop-connection")).json;
    expect(connection.path).toBe("/hermes-desktop");
    const desktopToken = connection.token;
    if (typeof desktopToken !== "string") throw new Error("Missing Desktop token");
    expect(desktopToken).toMatch(/^[a-f0-9]{64}$/);
    expect(desktopToken).not.toBe(DASHBOARD_TOKEN);
    expect((await request(port, "/hermes-desktop/api/sessions")).status).toBe(401);
    expect((await request(port, "/hermes-desktop/api/sessions?token=" + desktopToken, {}, { auth: false })).status).toBe(401);
    expect((await request(port, "/hermes-desktop/api/sessions", { "X-Hermes-Session-Token": DASHBOARD_TOKEN }, { auth: false })).status).toBe(401);
    expect((await request(port, "/hermes-desktop/api/sessions", { "X-Hermes-Session-Token": desktopToken })).status).toBe(200);
    expect(dashboard.http.find(entry => entry.url === "/api/sessions")?.headers).toMatchObject({
      "x-hermes-session-token": DASHBOARD_TOKEN,
      "x-forwarded-prefix": "/hermes-desktop",
    });
    expect(dashboard.http.find(entry => entry.url === "/api/sessions")?.headers.authorization).toBeUndefined();
    expect(browser.http.some(entry => entry.url === "/api/sessions")).toBe(false);
    expect(await upgrade(port, "/hermes-desktop/api/ws?token=wrong", {})).toMatch(/^HTTP\/1\.1 401/);
    expect(await upgrade(port, "/hermes-desktop/api/ws?token=" + DASHBOARD_TOKEN, {})).toMatch(/^HTTP\/1\.1 401/);
    expect(await upgrade(port, "/hermes-desktop/api/ws?token=" + desktopToken, {})).toMatch(/^HTTP\/1\.1 101/);
    expect(dashboard.ws.map(entry => entry.url)).toEqual(["/api/ws?token=" + DASHBOARD_TOKEN]);
    expect(browser.ws).toHaveLength(0);
  });

  it("sends bare browser sign-in to the Hermes Webapp's own sign-in", async () => {
    const app = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(await closedPort()), HERMES_WEBAPP_PORT: String(app.port) });
    expect((await request(port, "/", { Accept: "text/html" }, { auth: false })).headers.location).toBe("/hermes/");
    const signin = await request(port, "/login", { "Content-Type": "application/x-www-form-urlencoded" },
      { auth: false, method: "POST", body: new URLSearchParams({ password: "fixture-password" }).toString() });
    expect(signin.status).toBe(401);
    expect((await request(port, "/api/signin-password", { "Content-Type": "application/json" },
      { method: "POST", body: JSON.stringify({ password: "fixture-password" }) })).status).toBe(200);
    const accepted = await request(port, "/login?next=/hermes/", { "Content-Type": "application/x-www-form-urlencoded" },
      { auth: false, method: "POST", body: new URLSearchParams({ password: "fixture-password", next: "/hermes/" }).toString() });
    expect(accepted.status).toBe(303);
    expect(accepted.headers.location).toBe("/hermes-sign-in");
  });

  it.each(["/hermes/api/ws?channel=a", "/hermes/api/pty"])("proxies the WebSocket %s with Hermes's own Host and Origin", async (pathname) => {
    const app = await upstream();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(app.port), HERMES_WEBAPP_PORT: String(await closedPort()) });
    const reply = await upgrade(port, pathname, {
      Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test",
      Cookie: `__Host-hivra_auth=secret; hermes_session=keep`, "X-Forwarded-Host": "evil.example", "X-Forwarded-Prefix": "/evil",
      "Sec-WebSocket-Key": WS_NONCE, "Sec-WebSocket-Version": "13",
    });
    expect(reply).toMatch(/^HTTP\/1\.1 101/);
    const seen = app.ws[0];
    expect(seen.url).toBe(pathname.slice("/hermes".length));
    expect(seen.headers.host).toBe(`127.0.0.1:${app.port}`);
    expect(seen.headers.origin).toBe(`http://127.0.0.1:${app.port}`);
    expect(seen.headers["x-forwarded-prefix"]).toBe("/hermes");
    expect(seen.headers["x-forwarded-host"]).toBeUndefined();
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers.cookie).toBe("hermes_session=keep");
    expect(seen.headers["sec-websocket-key"]).toBe("dGhlIHNhbXBsZSBub25jZQ==");
  });

  it("shows the Webapp at /hermes once Hermes's gateway serves it, with the Webapp's own loopback Host and Origin", async () => {
    const dashboard = await upstream();
    const desk = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(desk.port) });
    await settle(port, desk);
    const page = await request(port, "/hermes/sessions/1?x=1", { Origin: "https://box.hivra.test", "X-Forwarded-Prefix": "/evil" });
    expect(page.status).toBe(200);
    expect(page.text).toContain("<title>Hermes</title>");
    // The agent page embeds it: the gate, not Hermes, decides who may frame it.
    expect(page.headers["x-frame-options"]).toBeUndefined();
    expect(page.headers["content-security-policy"]).toBe("default-src 'none'; script-src 'self'");
    const seen = desk.http[desk.http.length - 1];
    expect(seen.url).toBe("/sessions/1?x=1");
    expect(seen.headers.host).toBe(`127.0.0.1:${desk.port}`);
    expect(seen.headers.origin).toBe(`http://127.0.0.1:${desk.port}`);
    expect(seen.headers["x-forwarded-prefix"]).toBe("/hermes");
    expect(dashboard.http.filter((s) => s.url !== "/.probe")).toEqual([]);

    const reply = await upgrade(port, "/hermes/api/ws", { Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test",
      "Sec-WebSocket-Key": WS_NONCE, "Sec-WebSocket-Version": "13" });
    expect(reply).toMatch(/^HTTP\/1\.1 101/);
    expect(desk.ws[0].url).toBe("/api/ws");
    expect(desk.ws[0].headers.host).toBe(`127.0.0.1:${desk.port}`);
    expect(desk.ws[0].headers.origin).toBe(`http://127.0.0.1:${desk.port}`);
  });

  it.each(["loopback_connection_refused", "loopback_connection_reset"])(
    "diagnoses %s without recording ticket query parameters or the owner bearer",
    async (reason) => {
      const reset = reason === "loopback_connection_reset";
      const desk = reset ? await upstream({ type: "text/html", body: "Hermes" }, true) : null;
      const port = await boot("hermes", { HERMES_WEBAPP_PORT: String(desk?.port ?? await closedPort()),
        HERMES_DASHBOARD_PORT: String(await closedPort()) });
      if (desk) await settle(port, desk);
      const route = "/hermes/api/webapp/socket-ticket?opaque=private-fixture-value";
      const reply = await request(port, route, {}, { method: "POST" });
      expect(reply.status).toBe(503);
      expect(reply.headers["x-hivra-hermes-unavailable"]).toBe(reason);
      expect(reply.text).toContain(reason);
      expect(reply.text).not.toContain("being updated");
      await request(port, route, {}, { method: "POST" });
      const report = await request(port, "/api/surface-watchdog");
      expect(report.status).toBe(200);
      const failures = report.json.proxyEvents as Array<{ operation: string }>;
      expect(failures.filter(event => event.operation === "socket_ticket")).toEqual([expect.objectContaining({
        type: "hermes_proxy_unavailable", operation: "socket_ticket", reason,
        unit: "hermes-gateway.service",
      })]);
      expect(report.text).not.toContain("private-fixture-value");
      expect(report.text).not.toContain(TOKEN);
      expect((await request(port, "/api/surface-watchdog", {}, { auth: false })).status).toBe(401);
    },
  );

  it("keeps an authenticated Webapp reconnect on the gateway through a restart, even after the dashboard fallback kicks in", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    const dashboard = await upstream();
    const sessionHeader = "fixture-webapp-session";
    const web = await upstream({ type: "text/html", body: "<!doctype html><title>Hermes</title>" }, false, sessionHeader);
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await settle(port, web);
    const bootstrap = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const cookie = bootstrap.headers["set-cookie"]?.[0]?.split(";", 1)[0];
    if (!cookie) throw new Error("Expected Hivra surface cookie");
    const ticket = "/hermes/api/webapp/socket-ticket?socket=gateway";
    const origin = "https://box.hivra.test";
    const mint = (authorized = true, token = sessionHeader) => request(port, ticket, {
      ...(authorized ? { Cookie: cookie } : {}), Origin: origin, "X-Hermes-Session-Token": token,
    }, { auth: false, method: "POST" });
    const connect = (value: unknown, authorized = true) => upgrade(port, "/hermes/api/ws", {
      ...(authorized ? { Cookie: cookie } : {}), Origin: origin,
      "Sec-WebSocket-Protocol": `hermes-gateway-v1, hermes-gateway-ticket.${value}`,
    });
    const initial = await mint();
    expect(initial.status).toBe(200);
    expect(await connect(initial.json.ticket)).toMatch(/^HTTP\/1\.1 101/);

    await web.stop();
    now += 6_000;
    await settle(port, dashboard);
    expect((await mint()).status).toBe(503);
    expect((await mint(false)).status).toBe(401);
    expect(await connect(initial.json.ticket)).not.toMatch(/^HTTP\/1\.1 101/);

    await web.start();
    const renewed = await mint();
    expect(renewed.status).toBe(200);
    expect(renewed.json.ticket).not.toBe(initial.json.ticket);
    expect(await connect(renewed.json.ticket, false)).toMatch(/^HTTP\/1\.1 401/);
    expect(await connect(renewed.json.ticket)).toMatch(/^HTTP\/1\.1 101/);
    expect((await mint(true, "wrong-native-credential")).status).toBe(401);
    expect(web.http.filter(entry => entry.url === ticket.slice("/hermes".length)).map(entry => entry.headers["x-hermes-session-token"]))
      .toEqual([sessionHeader, sessionHeader, "wrong-native-credential"]);
    expect(web.ws).toHaveLength(2);
    expect(dashboard.http.filter(entry => entry.url === ticket.slice("/hermes".length))).toEqual([]);
    expect(dashboard.ws).toEqual([]);
    expect(hermesCalls.some(args => args[0] === "webapp")).toBe(false);
  });

  it("signs the owner in to the Webapp through Hermes's own one-use link, carried only in the fragment", async () => {
    const desk = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(await closedPort()), HERMES_WEBAPP_PORT: String(desk.port) });
    const signIn = await request(port, "/hermes-sign-in", { Accept: "text/html" });
    expect(signIn.status).toBe(303);
    expect(signIn.headers.location).toBe(`/hermes/webapp/launch#ticket=${"T".repeat(43)}`);
    expect(signIn.headers["cache-control"]).toBe("no-store");
    expect(signIn.headers["referrer-policy"]).toBe("no-referrer");
    expect(hermesCalls).toContainEqual(["webapp", "--no-open", "--skip-build"]);
    // A profile choice rides along in the fragment as Hermes wrote it.
    webappOutput = `  http://127.0.0.1:9120/webapp/launch#ticket=${"a".repeat(43)}&query=%3Fprofile%3Dwork\n`;
    expect((await request(port, "/hermes-sign-in")).headers.location).toBe(`/hermes/webapp/launch#ticket=${"a".repeat(43)}&query=%3Fprofile%3Dwork`);
  });

  it("opens the dashboard instead when the Webapp is not served or Hermes gives no link", async () => {
    const dashboard = await upstream();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(await closedPort()) });
    expect((await request(port, "/hermes-sign-in")).headers.location).toBe("/hermes/");
    expect(hermesCalls.some((args) => args[0] === "webapp")).toBe(false);
    await request(port, "/hermes/");
    expect(dashboard.http.map((seen) => seen.url)).toContain("/");

    const desk = await webapp();
    const other = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(desk.port) });
    webappOutput = "The Webapp is off.\n";
    expect((await request(other, "/hermes-sign-in")).headers.location).toBe("/hermes/");
    webappOutput = null;
    expect((await request(other, "/hermes-sign-in")).headers.location).toBe("/hermes/");
  });

  it("sends a Hermes entry from the surface bootstrap through the sign-in, and refuses the sign-in without the token", async () => {
    const port = await boot("hermes", { HERMES_WEBAPP_PORT: String(await closedPort()) });
    const form = (destination: string) => new URLSearchParams({ token: TOKEN, destination }).toString();
    const post = (destination: string) => request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, { auth: false, method: "POST", body: form(destination) });
    expect((await post("/hermes/")).headers.location).toBe("/hermes-sign-in");
    expect((await post("/hermes")).headers.location).toBe("/hermes-sign-in");
    expect((await post("/hermes/sessions/2")).headers.location).toBe("/hermes/sessions/2");
    expect((await request(port, "/hermes-sign-in", {}, { auth: false })).status).toBe(401);
    expect(hermesCalls.some((args) => args[0] === "webapp")).toBe(false);

    const openclaw = await boot("openclaw");
    const openclawPost = await request(openclaw, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, { auth: false, method: "POST", body: form("/hermes/") });
    expect(openclawPost.headers.location).toBe("/hermes/");
  });

  it("does not mount /hermes on a computer that does not run Hermes", async () => {
    const app = await upstream();
    const port = await boot("openclaw", { HERMES_DASHBOARD_PORT: String(app.port) });
    expect((await request(port, "/hermes/")).status).toBe(404);
    expect(await upgrade(port, "/hermes/api/ws", { Authorization: `Bearer ${TOKEN}` })).toBe("closed");
    expect(app.http).toEqual([]);
  });

  it("has no chat or login surface of its own: the owner works in Hermes's UI", async () => {
    const port = await boot("hermes");
    expect((await request(port, "/api/login/status")).json).toMatchObject({ loggedIn: true });
  });

  it("reads Hermes's own model and whether it runs on Venice, for the owner only", async () => {
    const port = await boot("hermes");
    expect((await request(port, "/api/model")).json).toEqual({ agentKind: "hermes", hermesConfig: true, model: "deepseek-v4-1-flash", provider: "venice" });
    expect((await request(port, "/api/model", {}, { auth: false })).status).toBe(401);
    hermesConfig["model.base_url"] = "https://api.venice.ai/api/v1";
    expect((await request(port, "/api/model")).json).toMatchObject({ provider: "venice" });
    hermesConfig["model.base_url"] = "https://openrouter.test/api/v1";
    expect((await request(port, "/api/model")).json).toMatchObject({ model: "deepseek-v4-1-flash", provider: "other" });
    delete hermesConfig["model.default"]; delete hermesConfig["model.base_url"];
    expect((await request(port, "/api/model")).json).toEqual({ agentKind: "hermes", hermesConfig: true, model: null, provider: "other" });
  });

  it("changes Hermes's model through Hermes's own config, and nothing else", async () => {
    const port = await boot("hermes");
    const post = (body: unknown, auth = true) => request(port, "/api/model", { "Content-Type": "application/json" }, { auth, method: "POST", body: JSON.stringify(body) });
    expect((await post({ model: "kimi-k2-6" }, false)).status).toBe(401);
    const saved = await post({ model: "kimi-k2-6" });
    expect(saved).toMatchObject({ status: 200, json: { ok: true, model: "kimi-k2-6" } });
    expect(hermesCalls).toContainEqual(["config", "set", "model.default", "kimi-k2-6"]);
    expect((await request(port, "/api/model")).json).toMatchObject({ model: "kimi-k2-6", provider: "venice" });
    expect(fs.existsSync(path.join(home, ".hivra", "agent-model"))).toBe(false);
    for (const model of ["", "bad id; rm -rf", "x".repeat(65)]) expect((await post({ model })).status).toBe(400);
    expect(hermesConfig["model.default"]).toBe("kimi-k2-6");
  });

  it("leaves a Hermes on another provider alone, and reports a model Hermes would not save", async () => {
    const port = await boot("hermes");
    const post = (model: string) => request(port, "/api/model", { "Content-Type": "application/json" }, { method: "POST", body: JSON.stringify({ model }) });
    hermesConfigSetFails = true;
    expect(await post("kimi-k2-6")).toMatchObject({ status: 500, json: { ok: false } });
    expect(hermesConfig["model.default"]).toBe("deepseek-v4-1-flash");
    hermesConfigSetFails = false;
    hermesConfig["model.base_url"] = "https://openrouter.test/api/v1";
    expect(await post("kimi-k2-6")).toMatchObject({ status: 409, json: { ok: false } });
    expect(hermesCalls.filter((call) => call[1] === "set")).toHaveLength(1);
    expect(hermesConfig["model.default"]).toBe("deepseek-v4-1-flash");
  });

  it("does not change Hermes's model while Hermes is being updated", async () => {
    fs.writeFileSync(files().lock, "");
    const port = await boot("hermes");
    const saved = await request(port, "/api/model", { "Content-Type": "application/json" }, { method: "POST", body: JSON.stringify({ model: "kimi-k2-6" }) });
    expect(saved).toMatchObject({ status: 409, json: { ok: false } });
    expect(hermesCalls.filter((call) => call[0] === "config")).toEqual([]);
  });

  it("turns Hermes's own restore points on and off through Hermes's config, for the owner only", async () => {
    const port = await boot("hermes");
    const post = (body: unknown, auth = true) => request(port, "/api/restore-points", { "Content-Type": "application/json" }, { auth, method: "POST", body: JSON.stringify(body) });
    expect((await request(port, "/api/restore-points")).json).toEqual({ agentKind: "hermes", hermesConfig: true, enabled: false });
    expect((await request(port, "/api/restore-points", {}, { auth: false })).status).toBe(401);
    expect((await post({ enabled: true }, false)).status).toBe(401);
    expect(await post({ enabled: true })).toMatchObject({ status: 200, json: { ok: true, enabled: true } });
    expect(hermesCalls).toContainEqual(["config", "set", "checkpoints.enabled", "true"]);
    expect((await request(port, "/api/restore-points")).json).toMatchObject({ enabled: true });
    expect(await post({ enabled: false })).toMatchObject({ status: 200, json: { ok: true, enabled: false } });
    expect(hermesConfig["checkpoints.enabled"]).toBe("false");
    for (const body of [{}, { enabled: "true" }, { enabled: 1 }]) expect((await post(body)).status).toBe(400);
    hermesConfigSetFails = true;
    expect(await post({ enabled: true })).toMatchObject({ status: 500, json: { ok: false } });
    expect(hermesConfig["checkpoints.enabled"]).toBe("false");
  });

  it("does not change restore points while Hermes is being updated, or on another agent", async () => {
    fs.writeFileSync(files().lock, "");
    const port = await boot("hermes");
    const saved = await request(port, "/api/restore-points", { "Content-Type": "application/json" }, { method: "POST", body: JSON.stringify({ enabled: true }) });
    expect(saved).toMatchObject({ status: 409, json: { ok: false } });
    const openclaw = await boot("openclaw");
    expect((await request(openclaw, "/api/restore-points")).status).toBe(404);
    expect((await request(openclaw, "/api/restore-points", { "Content-Type": "application/json" }, { method: "POST", body: JSON.stringify({ enabled: true }) })).status).toBe(404);
    expect(hermesCalls.filter((call) => call[0] === "config")).toEqual([]);
  });

  it("keeps the per-box model file for agents other than Hermes", async () => {
    const port = await boot("openclaw");
    const saved = await request(port, "/api/model", { "Content-Type": "application/json" }, { method: "POST", body: JSON.stringify({ model: "kimi-k2-6" }) });
    expect(saved.json).toEqual({ ok: true, model: "kimi-k2-6" });
    expect(fs.readFileSync(path.join(home, ".hivra", "agent-model"), "utf8")).toBe("kimi-k2-6\n");
    expect((await request(port, "/api/model")).json).toEqual({ agentKind: "openclaw", model: "kimi-k2-6" });
    expect(hermesCalls.filter((call) => call[0] === "config")).toEqual([]);
  });

  it("reports the version Hermes states, and its update progress toward 'latest'", async () => {
    fs.writeFileSync(files().status, JSON.stringify({ name: "hermes", state: "failed", from: "0.23.1", to: "latest", reason: "local_changes", updatedAt: "2026-11-11T10:00:00Z" }));
    const port = await boot("hermes");
    const first = (await request(port, "/api/meta")).json.agentApp as Record<string, unknown>;
    if (first.checking === true) expect(first.version).toBeUndefined();
    await new Promise((r) => setImmediate(r));
    expect((await request(port, "/api/meta")).json.agentApp).toMatchObject({
      name: "hermes", version: "0.23.1",
      update: { state: "failed", target: "latest", reason: "local_changes", updatedAt: "2026-11-11T10:00:00Z" },
      activity: { openConnections: 0 },
    });
    expect((await request(port, "/api/meta", {}, { auth: false })).json.agentApp).toBeUndefined();
  });

  it("reports no version when Hermes does not answer, and ignores a target that is not 'latest'", async () => {
    hermesOutput = null;
    fs.writeFileSync(files().status, JSON.stringify({ name: "hermes", state: "done", to: "0.99.0" }));
    const port = await boot("hermes");
    await new Promise((r) => setImmediate(r));
    const app = (await request(port, "/api/meta")).json.agentApp as Record<string, unknown>;
    expect(app.version).toBeNull();
    expect(app.update).toBeUndefined();
  });

  it("answers 'being updated' while the updater holds its lock, for HTTP and WebSocket, and counts open sockets", async () => {
    const app = await upstream();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(app.port), HERMES_WEBAPP_PORT: String(await closedPort()) });
    const open = async () => ((await request(port, "/api/meta")).json.agentApp as { activity: { openConnections: number } }).activity.openConnections;
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(`GET /hermes/api/ws HTTP/1.1\r\nHost: box.hivra.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
    await once(socket, "data");
    expect(await open()).toBe(1);
    socket.destroy();
    for (let tries = 0; tries < 40 && await open() !== 0; tries += 1) await new Promise((r) => setTimeout(r, 25));
    expect(await open()).toBe(0);

    fs.writeFileSync(files().lock, "");
    const page = await request(port, "/hermes/", { Accept: "text/html" });
    expect(page.status).toBe(503);
    expect(page.text).toContain("Hermes is being updated");
    expect(page.headers["x-hivra-hermes-unavailable"]).toBe("update_lock");
    const refused = await upgrade(port, "/hermes/api/ws", { Authorization: `Bearer ${TOKEN}` });
    expect(refused).toMatch(/^HTTP\/1\.1 503/);
    expect(refused).toContain("X-Hivra-Hermes-Unavailable: update_lock");
    expect((await request(port, "/api/surface-watchdog")).json.proxyEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: "update_lock", operation: "http" }),
      expect.objectContaining({ reason: "update_lock", operation: "websocket" }),
    ]));
  });

  it("closes loopback proxy connections instead of reusing stale keep-alive sockets", async () => {
    const seenConnections: Array<string | undefined> = [];
    let count = 0;
    const server = http.createServer((req, res) => {
      seenConnections.push(req.headers.connection);
      count += 1;
      const body = req.url === "/" ? "<!doctype html><title>Hermes</title>" : JSON.stringify({ ok: true, count });
      res.writeHead(200, {
        "Content-Type": req.url === "/" ? "text/html; charset=utf-8" : "application/json",
        Connection: "keep-alive",
      });
      res.end(body, () => {
        if (req.url !== "/") req.socket.destroy();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    const upstreamPort = (server.address() as AddressInfo).port;
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(await closedPort()), HERMES_WEBAPP_PORT: String(upstreamPort) });
    for (let tries = 0; tries < 40 && seenConnections.length === 0; tries += 1) await new Promise((r) => setTimeout(r, 15));

    const first = await request(port, "/hermes/api/status", { Connection: "keep-alive" });
    expect(first.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    const second = await request(port, "/hermes/api/status", { Connection: "keep-alive" });
    expect(second.status).toBe(200);
    expect(seenConnections.slice(-2)).toEqual(["close", "close"]);
    expect((await request(port, "/api/surface-watchdog")).json.proxyEvents).toBeUndefined();
  });

  it("hardens Hermes Desktop file downloads, traversal paths, update hold on sign-in, foreign Origin, post-restart webapp re-pin, and whitespace cookie stripping", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    const dashboard = await upstream({ type: "text/plain", body: "dashboard" });
    const sessionHeader = "fixture-webapp-session";
    const web = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Hermes</title>" }, false, sessionHeader);
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await settle(port, web);

    fs.writeFileSync(path.join(home, ".hivra", "hermes-desktop-token"), DASHBOARD_TOKEN + "\n", { mode: 0o600 });
    const desktopToken = (await request(port, "/api/hermes-desktop-connection")).json.token as string;

    // H1: GET /hermes-desktop/api/files/download strips token from forwarded query and injects dashboard header; POST with query token is rejected.
    const dlGet = await request(port, "/hermes-desktop/api/files/download?path=report.txt&token=" + desktopToken, {}, { auth: false });
    expect(dlGet.status).toBe(200);
    const seenDl = dashboard.http.find(e => e.url.startsWith("/api/files/download"));
    expect(seenDl?.url).toBe("/api/files/download?path=report.txt");
    expect(seenDl?.headers["x-hermes-session-token"]).toBe(DASHBOARD_TOKEN);
    expect((await request(port, "/hermes-desktop/api/files/download?path=report.txt&token=" + desktopToken, {}, { auth: false, method: "POST" })).status).toBe(401);

    // H2: Traversal paths under /hermes and /hermes-desktop are rejected.
    expect((await request(port, "/hermes-desktop/api/../index.html", { "X-Hermes-Session-Token": desktopToken }, { auth: false })).status).toBe(404);
    expect((await request(port, "/hermes/../api/meta")).status).toBe(404);

    // H5: Cross-origin GET does not forge loopback Origin on /hermes.
    const crossOriginBefore = web.http.length;
    expect((await request(port, "/hermes/api/sessions", { Origin: "https://evil.example" })).status).toBe(200);
    expect(web.http[crossOriginBefore].headers.origin).toBe("https://evil.example");

    // S1: Whitespace-padded __Host-hivra_auth cookie fails cookie auth AND is stripped before upstream HTTP and WS.
    const bootstrap = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const rawCookie = bootstrap.headers["set-cookie"]?.[0]?.split(";", 1)[0] ?? "";
    const paddedCookie = rawCookie.replace("=", " =");
    expect((await request(port, "/hermes/api/sessions", { Cookie: paddedCookie }, { auth: false })).status).toBe(401);
    const stripBefore = web.http.length;
    expect((await request(port, "/hermes/api/sessions", { Cookie: paddedCookie + "; hermes_session=keep" })).status).toBe(200);
    expect(web.http[stripBefore].headers.cookie).toBe("hermes_session=keep");
    const wsTicket = (await request(port, "/hermes/api/webapp/socket-ticket?socket=gateway", { "X-Hermes-Session-Token": sessionHeader }, { method: "POST" })).json.ticket;
    const wsBefore = web.ws.length;
    expect(await upgrade(port, "/hermes/api/ws", {
      Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test",
      "Sec-WebSocket-Protocol": `hermes-gateway-v1, hermes-gateway-ticket.${wsTicket}`,
      Cookie: paddedCookie + "; hermes_session=keep", "Sec-WebSocket-Key": WS_NONCE, "Sec-WebSocket-Version": "13",
    })).toMatch(/^HTTP\/1\.1 101/);
    expect(web.ws[wsBefore].headers.cookie).toBe("hermes_session=keep");

    // H3: After fallback to dashboard and webapp restart, pinned socket-ticket immediately re-pins /hermes/api/sessions to webapp.
    await web.stop();
    now += 6_000;
    await settle(port, dashboard);
    await web.start();
    const ticket = await request(port, "/hermes/api/webapp/socket-ticket?socket=gateway", { "X-Hermes-Session-Token": sessionHeader }, { method: "POST" });
    expect(ticket.status).toBe(200);
    const dashCountBefore = dashboard.http.length;
    const webCountBefore = web.http.length;
    const afterRestart = await request(port, "/hermes/api/sessions", { "X-Hermes-Session-Token": sessionHeader });
    expect(afterRestart.status).toBe(200);
    expect(dashboard.http.length).toBe(dashCountBefore);
    expect(web.http.slice(webCountBefore).some(e => e.url === "/api/sessions")).toBe(true);

    // H4: /hermes-sign-in honors update lock and does not spawn hermes webapp.
    const callsBefore = hermesCalls.length;
    fs.writeFileSync(files().lock, "");
    const locked = await request(port, "/hermes-sign-in", { Accept: "text/html" });
    expect(locked.status).toBe(503);
    expect(locked.headers["x-hivra-hermes-unavailable"]).toBe("update_lock");
    expect(hermesCalls.length).toBe(callsBefore);
  });

  it("holds /hermes-sign-in on an auto-refresh retry page during brief hermes-gateway /restart and recovers automatically", async () => {
    const now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    const dashboard = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><p>Open Hermes from your terminal</p>" });
    const web = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await settle(port, web);
    const metaBefore = await request(port, "/api/meta", {}, { auth: false });
    expect(metaBefore.json.hermesSurfaceEpoch).toBe(1);

    // Simulate Telegram /restart dropping hermes-gateway (port 9120) momentarily.
    await web.stop();
    const callsBeforeRestart = hermesCalls.length;
    const holdSignIn = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(holdSignIn.status).toBe(503);
    expect(holdSignIn.headers["retry-after"]).toBe("3");
    expect(holdSignIn.headers["x-hivra-hermes-unavailable"]).toBe("loopback_connection_refused");
    expect(holdSignIn.text).toContain('meta http-equiv="refresh" content="3;url=/hermes-sign-in"');
    expect(holdSignIn.text).not.toContain("Open Hermes from your terminal");
    expect(hermesCalls.length).toBe(callsBeforeRestart);
    expect(dashboard.http.filter((e) => e.url === "/")).toHaveLength(0);

    // Authenticated browser reload on /hermes/ bounces to /hermes-sign-in instead of landing on unsigned port 9119.
    const bootstrap = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const browserCookie = bootstrap.headers["set-cookie"]?.[0]?.split(";", 1)[0] ?? "";
    const bounced = await request(port, "/hermes/", { Cookie: browserCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate" }, { auth: false });
    expect(bounced.status).toBe(303);
    expect(bounced.headers.location).toBe("/hermes-sign-in");

    // Cookie-less bearer HTML clients (e.g. curl -L or hivra-surface-watchdog.py without key) are not trapped in a 303 auto-bounce loop.
    const bearerProbe = await request(port, "/hermes/", { Accept: "application/json, text/html" });
    expect(bearerProbe.status).toBe(200);

    // Once hermes-gateway finishes restarting, /hermes-sign-in mints a fresh launch link and /api/meta advances hermesSurfaceEpoch.
    await web.start();
    const recovered = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(recovered.status).toBe(303);
    expect(recovered.headers.location).toBe(`/hermes/webapp/launch#ticket=${"T".repeat(43)}`);
    expect((recovered.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_launch="))).toBe(false);
    const metaAfter = await request(port, "/api/meta", {}, { auth: false });
    expect(metaAfter.json.hermesSurfaceEpoch).toBe(2);
  });

  it("honors webapp.enabled in config.yaml at boot with a bounded hold window before falling back", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    fs.writeFileSync(path.join(home, ".hermes", "config.yaml"), "model:\n  default: demo\nwebapp:\n  enabled: true\n  host: 127.0.0.1\n");
    const dashboard = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Dashboard</title>" });
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(await closedPort()) }, clock);

    const held = await request(port, "/hermes-sign-in", { Accept: "text/html" });
    expect(held.status).toBe(503);
    expect(held.text).toContain('content="3;url=/hermes-sign-in"');

    // Past the 60s bounded hold window, /hermes-sign-in exits hold and falls back cleanly with a one-shot landing cookie.
    now += 61_000;
    const fallback = await request(port, "/hermes-sign-in", { Accept: "text/html" });
    expect(fallback.status).toBe(303);
    expect(fallback.headers.location).toBe("/hermes/");
    const landCookie = (fallback.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_land="));
    expect(landCookie).toBeDefined();
    const landed = await request(port, "/hermes/", { Accept: "text/html", Cookie: landCookie! });
    expect(landed.status).toBe(200);
    expect(landed.text).toContain("<title>Dashboard</title>");
  });

  it("auto-bounces authenticated /hermes and /hermes/ HTML navigations loop-safely across /hermes/webapp/launch and isolates sessions", async () => {
    const dashboard = await upstream();
    const web = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Hermes Webapp</title>" });
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) });
    await settle(port, web);

    const bootSession = async () => {
      const res = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
        auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
      });
      return res.headers["set-cookie"]?.[0]?.split(";", 1)[0] ?? "";
    };
    const cookieA = await bootSession();
    const cookieB = await bootSession();

    // Direct /hermes and /hermes/ browser navigations bounce through /hermes-sign-in.
    for (const entry of ["/hermes", "/hermes/"]) {
      const bounce = await request(port, entry, { Cookie: cookieA, Accept: "text/html", "Sec-Fetch-Mode": "navigate" }, { auth: false });
      expect(bounce.status).toBe(303);
      expect(bounce.headers.location).toBe("/hermes-sign-in");
    }

    // Non-navigation fetches (e.g. CORS/XHR) are NOT bounced.
    const corsFetch = await request(port, "/hermes/", { Cookie: cookieA, Accept: "text/html", "Sec-Fetch-Mode": "cors" }, { auth: false });
    expect(corsFetch.status).toBe(200);

    // /hermes/webapp/launch strips frame-ancestors & X-Frame-Options, forces Cache-Control: no-store, then POST /hermes/webapp/window-session sets the one-shot landing cookie.
    const launch = await request(port, "/hermes/webapp/launch", {
      Cookie: cookieA, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false });
    expect(launch.status).toBe(200);
    expect(launch.headers["x-frame-options"]).toBeUndefined();
    expect(launch.headers["content-security-policy"]).toBe("default-src 'none'; script-src 'self'");
    expect(launch.headers["cache-control"]).toBe("no-store");

    const exchanged = await request(port, "/hermes/webapp/window-session", {
      Cookie: cookieA, Origin: "https://box.hivra.test", "X-Hermes-Window-Ticket": "T".repeat(43),
    }, { auth: false, method: "POST" });
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers["cache-control"]).toBe("no-store");
    const landCookie = (exchanged.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_land="));
    expect(landCookie).toBeDefined();

    // Session B cannot redeem Session A's landing cookie.
    const wrongOwner = await request(port, "/hermes/", {
      Cookie: `${cookieB}; ${landCookie}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate",
    }, { auth: false });
    expect(wrongOwner.status).toBe(303);
    expect(wrongOwner.headers.location).toBe("/hermes-sign-in");

    // Session A lands on /hermes/ WITHOUT a Referer header (matching Referrer-Policy: no-referrer) with zero loop and scrubs gateway cookies upstream.
    const beforeLand = web.http.length;
    const landed = await request(port, "/hermes/?profile=work", {
      Cookie: `${cookieA}; ${landCookie}; hermes_session=keep`, Accept: "text/html", "Sec-Fetch-Mode": "navigate",
    }, { auth: false });
    expect(landed.status).toBe(200);
    expect(landed.text).toContain("Hermes Webapp");
    expect((landed.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_land=;") && c.includes("Max-Age=0"))).toBe(true);
    expect(web.http[beforeLand].headers.cookie).toBe("hermes_session=keep");
    expect(web.http[beforeLand].url).toBe("/?profile=work");

    // Subsequent reload (even replaying the consumed cookie) bounces back to /hermes-sign-in cleanly.
    const reload = await request(port, "/hermes/", {
      Cookie: `${cookieA}; ${landCookie}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate",
    }, { auth: false });
    expect(reload.status).toBe(303);
    expect(reload.headers.location).toBe("/hermes-sign-in");
  });

  it("handles non-loopback webapp sign-in gates and bounded transient hermes webapp startup failures without logging tickets", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    const web = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(await closedPort()), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await settle(port, web);

    // Non-loopback webapp.host (e.g. Tailscale/LAN) prints a dashboard sign-in URL instead of /webapp/launch#ticket=...
    webappOutput = "Open the Webapp and sign in with your dashboard account: https://tailnet.example:9120\n";
    const gated = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(gated.status).toBe(303);
    expect(gated.headers.location).toBe("/hermes/");
    const gatedLand = (gated.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_land="));
    expect(gatedLand).toBeDefined();
    expect((await request(port, "/hermes/", { Accept: "text/html", "Sec-Fetch-Mode": "navigate", Cookie: gatedLand! })).status).toBe(200);

    // Transient gateway startup message holds with 503 auto-refresh, then recovers cleanly once a ticket is printed.
    webappOutput = "The gateway is still starting the Webapp. Run hermes webapp --status again in a moment.\n";
    const starting = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(starting.status).toBe(503);
    expect(starting.headers["x-hivra-hermes-unavailable"]).toBe("loopback_connection_error");
    expect(starting.text).toContain('content="3;url=/hermes-sign-in"');

    const freshTicket = "Z".repeat(43);
    webappOutput = `  http://127.0.0.1:9120/webapp/launch#ticket=${freshTicket}\n`;
    const ok = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(ok.status).toBe(303);
    expect(ok.headers.location).toBe(`/hermes/webapp/launch#ticket=${freshTicket}`);
    const watchdog = await request(port, "/api/surface-watchdog");
    expect(watchdog.text).not.toContain(freshTicket);

    // Persistent failure with active auto-refresh exits the bounded 60s hold window instead of looping forever.
    webappOutput = null;
    expect((await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" })).status).toBe(503);
    now += 30_000;
    expect((await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" })).status).toBe(503);
    now += 31_000;
    const escaped = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(escaped.status).toBe(303);
    expect(escaped.headers.location).toBe("/hermes/");
  });

  it("mints a loopback launch ticket for port 9119 dashboard fallback without exposing hermes-desktop-token", async () => {
    const mintedTicket = "D".repeat(43);
    const seenDashboard: Seen[] = [];
    const sockets = new Set<net.Socket>();
    const dashboardServer = http.createServer((req, res) => {
      seenDashboard.push({ url: req.url ?? "", headers: req.headers });
      if (req.method === "POST" && req.url === "/api/webapp/window-ticket") {
        if (req.headers["x-hermes-session-token"] !== DASHBOARD_TOKEN) { res.writeHead(401).end(); return; }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: mintedTicket }));
        return;
      }
      if (req.method === "POST" && req.url === "/webapp/window-session") {
        if (req.headers["x-hermes-window-ticket"] !== mintedTicket) { res.writeHead(403).end(); return; }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ token: "dashboard-session" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; frame-ancestors 'none'",
      }).end("<!doctype html><title>Hermes Dashboard</title>");
    });
    dashboardServer.on("connection", (s) => sockets.add(s));
    dashboardServer.listen(0, "127.0.0.1");
    await once(dashboardServer, "listening");
    const dashboardPort = (dashboardServer.address() as AddressInfo).port;
    closers.push(async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r) => dashboardServer.close(() => r())); });

    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboardPort), HERMES_WEBAPP_PORT: String(await closedPort()) });
    fs.writeFileSync(path.join(home, ".hivra", "hermes-desktop-token"), DASHBOARD_TOKEN + "\n", { mode: 0o600 });

    const bootstrap = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const bootstrapCookies = (bootstrap.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]);
    const sessionCookie = bootstrapCookies.find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const entryCookie = bootstrapCookies.find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    expect(entryCookie).toBeTruthy();

    // /hermes-sign-in mints a ticket on port 9119 via cross-site iframe bootstrap entry cookie without leaking DASHBOARD_TOKEN.
    const signIn = await request(port, "/hermes-sign-in", {
      Cookie: `${sessionCookie}; ${entryCookie}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site",
    }, { auth: false });
    expect(signIn.status).toBe(303);
    expect(signIn.headers.location).toBe(`/hermes/webapp/launch#ticket=${mintedTicket}`);
    expect(JSON.stringify(signIn.headers)).not.toContain(DASHBOARD_TOKEN);
    const launchCookie = (signIn.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_launch="));
    expect(launchCookie).toBeDefined();
    // Do not clear __Host-hivra_hermes_entry on 303 so concurrent tabs sharing the jar are not bricked.
    expect((signIn.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry=;") && c.includes("Max-Age=0"))).toBe(false);

    // GET /hermes/webapp/launch and POST /hermes/webapp/window-session route to port 9119 (not closed 9120), stripping frame-ancestors & gateway cookies.
    const launchPage = await request(port, "/hermes/webapp/launch", { Cookie: `${sessionCookie}; ${launchCookie}`, Accept: "text/html" }, { auth: false });
    expect(launchPage.status).toBe(200);
    expect(launchPage.headers["x-frame-options"]).toBeUndefined();
    expect(launchPage.headers["content-security-policy"]).toBe("default-src 'none'; script-src 'self'");
    expect(seenDashboard.find((e) => e.url === "/webapp/launch")?.headers.cookie).toBeUndefined();

    // Concurrent sibling tab sharing launchCookie on port 9119 also succeeds through launch + window-session without clobbering.
    const exchanged = await request(port, "/hermes/webapp/window-session", {
      Cookie: `${sessionCookie}; ${launchCookie}`, Origin: "https://box.hivra.test", "X-Hermes-Window-Ticket": mintedTicket,
    }, { auth: false, method: "POST" });
    expect(exchanged.status).toBe(200);
    expect(exchanged.json).toEqual({ token: "dashboard-session" });
    const setCookies = exchanged.headers["set-cookie"] ?? [];
    expect(setCookies.some((c) => c.startsWith("__Host-hivra_hermes_launch=;") && c.includes("Max-Age=0"))).toBe(false);
    const exchangedTab2 = await request(port, "/hermes/webapp/window-session", {
      Cookie: `${sessionCookie}; ${launchCookie}`, Origin: "https://box.hivra.test", "X-Hermes-Window-Ticket": mintedTicket,
    }, { auth: false, method: "POST" });
    expect(exchangedTab2.status).toBe(200);
    expect(exchangedTab2.json).toEqual({ token: "dashboard-session" });
    const landCookie = setCookies.map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_land="));
    expect(landCookie).toBeDefined();

    // Landing on /hermes/ with the one-shot land cookie loads the signed-in dashboard directly.
    const landed = await request(port, "/hermes/", {
      Cookie: `${sessionCookie}; ${landCookie}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate",
    }, { auth: false });
    expect(landed.status).toBe(200);
    expect(landed.text).toContain("Hermes Dashboard");
    expect(landed.text).not.toContain(DASHBOARD_TOKEN);
  });

  it("hardens client-aborted /hermes/* requests, mid-body port 9119 ticket resets, background /api/meta reads, and non-navigate /hermes-sign-in CSRF", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    const dashboardSockets = new Set<net.Socket>();
    const brokenTicketDashboard = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/webapp/window-ticket") {
        // Send 200 headers then immediately destroy socket mid-body to verify no hang.
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100" });
        res.write('{"ticket":');
        res.socket?.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Fallback Dashboard</title>");
    });
    brokenTicketDashboard.on("connection", (s) => dashboardSockets.add(s));
    brokenTicketDashboard.listen(0, "127.0.0.1");
    await once(brokenTicketDashboard, "listening");
    const brokenDashPort = (brokenTicketDashboard.address() as AddressInfo).port;
    closers.push(async () => { for (const s of dashboardSockets) s.destroy(); await new Promise<void>((r) => brokenTicketDashboard.close(() => r())); });

    // Stalling upstream endpoint on Webapp for testing client-aborted request isolation.
    const webSockets = new Set<net.Socket>();
    const webSeen: string[] = [];
    const webSeenCookies: Array<string | undefined> = [];
    const webServer = http.createServer((req, res) => {
      webSeen.push(req.url ?? "");
      webSeenCookies.push(req.headers.cookie);
      if (req.url === "/slow") {
        // Never reply; client aborts before headers arrive.
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Webapp OK</title>");
    });
    webServer.on("connection", (s) => webSockets.add(s));
    webServer.listen(0, "127.0.0.1");
    await once(webServer, "listening");
    const webPort = (webServer.address() as AddressInfo).port;
    closers.push(async () => { for (const s of webSockets) s.destroy(); await new Promise<void>((r) => webServer.close(() => r())); });

    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(brokenDashPort), HERMES_WEBAPP_PORT: String(webPort) }, clock);
    // Wait for initial probe to mark webapp serving.
    for (let i = 0; i < 40 && webSeen.length === 0; i += 1) await new Promise((r) => setTimeout(r, 15));
    const epochBeforeAbort = (await request(port, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch;
    expect(epochBeforeAbort).toBe(1);

    // Client-aborted request to /hermes/slow must NOT flip hermesWebappServing=false or misroute subsequent requests to 9119.
    await new Promise<void>((resolve) => {
      const req = http.request({
        hostname: "127.0.0.1", port, path: "/hermes/slow", method: "GET", agent: false,
        headers: { Host: "box.hivra.test", Authorization: `Bearer ${TOKEN}` },
      });
      req.on("error", () => resolve());
      req.end();
      setTimeout(() => { req.destroy(); resolve(); }, 30);
    });
    await new Promise((r) => setTimeout(r, 30));
    const afterAbort = await request(port, "/hermes/api/ping");
    expect(afterAbort.status).toBe(200);
    expect(afterAbort.text).toContain("Webapp OK");
    expect((await request(port, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch).toBe(epochBeforeAbort);

    // Background /api/meta reads (X-Hivra-Background: 1) must NOT trigger checkHermesWebapp probes.
    const probesBeforeBg = webSeen.filter((u) => u === "/").length;
    now += 10_000;
    expect((await request(port, "/api/meta", { "X-Hivra-Background": "1" }, { auth: false })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    expect(webSeen.filter((u) => u === "/").length).toBe(probesBeforeBg);

    // Cookie-authenticated Fetch Metadata & cross-site navigation CSRF defense on /hermes-sign-in.
    const bootstrapA = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const cookiesA = (bootstrapA.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]);
    const sessionCookie = cookiesA.find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const entryCookieA = cookiesA.find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    const bootstrapB = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const sessionCookieB = (bootstrapB.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";

    const callsBeforeCsrf = hermesCalls.length;
    expect((await request(port, "/hermes-sign-in", { Cookie: sessionCookie, "Sec-Fetch-Mode": "cors" }, { auth: false })).status).toBe(403);
    expect((await request(port, "/hermes-sign-in", { Cookie: sessionCookie, "Sec-Fetch-Mode": "no-cors" }, { auth: false })).status).toBe(403);
    // Absent Sec-Fetch-Mode fails closed even with Accept: text/html.
    expect((await request(port, "/hermes-sign-in", { Cookie: sessionCookie, Accept: "application/json" }, { auth: false })).status).toBe(403);
    expect((await request(port, "/hermes-sign-in", { Cookie: sessionCookie, Accept: "text/html" }, { auth: false })).status).toBe(403);
    // Cross-site / same-site top-level navigation without a session-bound entry cookie is rejected with 403 (zero subprocess spawns).
    expect((await request(port, "/hermes-sign-in", { Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" }, { auth: false })).status).toBe(403);
    expect((await request(port, "/hermes-sign-in", { Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-site" }, { auth: false })).status).toBe(403);
    // Session B cannot redeem Session A's entry cookie.
    expect((await request(port, "/hermes-sign-in", { Cookie: `${sessionCookieB}; ${entryCookieA}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" }, { auth: false })).status).toBe(403);
    expect(hermesCalls.length).toBe(callsBeforeCsrf);

    // Rejected non-navigate request carrying a pending entry cookie must NOT consume/burn it before the real navigation arrives.
    const corsWithEntry = await request(port, "/hermes-sign-in", {
      Cookie: `${sessionCookie}; ${entryCookieA}`, "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Site": "cross-site",
    }, { auth: false });
    expect(corsWithEntry.status).toBe(403);
    expect((corsWithEntry.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(false);

    // Same-origin / user-initiated ("none") navigations never consume or clear a sibling tab's pending entry cookie.
    const sameOriginWithEntry = await request(port, "/hermes-sign-in", {
      Cookie: `${sessionCookie}; ${entryCookieA}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false });
    expect(sameOriginWithEntry.status).toBe(303);
    expect((sameOriginWithEntry.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(false);
    expect((await request(port, "/hermes-sign-in", { Cookie: `${sessionCookie}; ${entryCookieA}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none" }, { auth: false })).status).toBe(303);
    // Valid cross-site bootstrap entry cookie supports bounded concurrent tab reuse (up to HERMES_SIGNIN_MAX_CONCURRENT=4) then rejects 403.
    for (let i = 0; i < 4; i += 1) {
      expect((await request(port, "/hermes-sign-in", { Cookie: `${sessionCookie}; ${entryCookieA}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" }, { auth: false })).status).toBe(303);
    }
    expect((await request(port, "/hermes-sign-in", { Cookie: `${sessionCookie}; ${entryCookieA}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" }, { auth: false })).status).toBe(403);

    // Query-bearing /hermes/?... bootstrap also mints __Host-hivra_hermes_entry so cross-site iframe auto-bounce succeeds.
    const bootstrapQuery = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/?profile=work" }).toString(),
    });
    expect((bootstrapQuery.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(true);

    // Cross-site iframe hold refresh chain re-mints __Host-hivra_hermes_entry on 503 hold so recovery continues seamlessly.
    const bootstrapHold = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const holdCookies = (bootstrapHold.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]);
    const holdSession = holdCookies.find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const holdEntry1 = holdCookies.find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    webappOutput = "The gateway is still starting the Webapp.\n";
    const iframeHold = await request(port, "/hermes-sign-in", {
      Cookie: `${holdSession}; ${holdEntry1}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site",
    }, { auth: false });
    expect(iframeHold.status).toBe(503);
    const holdEntry2 = (iframeHold.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    expect(holdEntry2).toBeTruthy();
    expect(holdEntry2).not.toBe(holdEntry1);
    webappOutput = `  http://127.0.0.1:9120/webapp/launch#ticket=${"T".repeat(43)}\n`;
    const iframeRecovered = await request(port, "/hermes-sign-in", {
      Cookie: `${holdSession}; ${holdEntry2}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site",
    }, { auth: false });
    expect(iframeRecovered.status).toBe(303);

    // Upstream HTTP scrubbing strips __Host-hivra_hermes_entry alongside other gateway cookies.
    const entryStripBefore = webSeen.length;
    expect((await request(port, "/hermes/api/ping", { Cookie: `${holdSession}; ${holdEntry2}; hermes_session=keep` }, { auth: false })).status).toBe(200);
    expect(webSeen.length).toBeGreaterThan(entryStripBefore);
    expect(webSeenCookies[webSeenCookies.length - 1]).toBe("hermes_session=keep");

    // Mid-body socket reset on port 9119 /api/webapp/window-ticket resolves cleanly to /hermes/ fallback instead of hanging.
    const fallbackPort = await boot("hermes", { HERMES_DASHBOARD_PORT: String(brokenDashPort), HERMES_WEBAPP_PORT: String(await closedPort()) });
    fs.writeFileSync(path.join(home, ".hivra", "hermes-desktop-token"), DASHBOARD_TOKEN + "\n", { mode: 0o600 });
    const fallbackSignIn = await request(fallbackPort, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(fallbackSignIn.status).toBe(303);
    expect(fallbackSignIn.headers.location).toBe("/hermes/");
  });

  it("uses agent:false, coalesces probes, ignores stale probe completions, detects WS ECONNREFUSED, and settles /api/meta immediately on recovery", async () => {
    const now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    const dashboard = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Dashboard</title>" });
    const probeHeaders: http.IncomingHttpHeaders[] = [];
    let delayProbes = false;
    const pendingProbes: Array<() => void> = [];
    const webSockets = new Set<net.Socket>();
    const webServer = http.createServer((req, res) => {
      if (req.url === "/") {
        probeHeaders.push(req.headers);
        const finish = () => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Hermes Webapp</title>");
        };
        if (delayProbes) {
          pendingProbes.push(finish);
          return;
        }
        finish();
        return;
      }
      if (req.url?.split("?", 1)[0] === "/api/webapp/socket-ticket") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: "ws-ticket-1" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Hermes API</title>");
    });
    webServer.on("connection", (s) => webSockets.add(s));
    webServer.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    });
    webServer.listen(0, "127.0.0.1");
    await once(webServer, "listening");
    const webPort = (webServer.address() as AddressInfo).port;
    const stopWeb = async () => { for (const s of webSockets) s.destroy(); if (webServer.listening) await new Promise<void>((r) => webServer.close(() => r())); };
    const startWeb = async () => { webServer.listen(webPort, "127.0.0.1"); await once(webServer, "listening"); };
    closers.push(stopWeb);

    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(webPort) }, clock);
    for (let i = 0; i < 40 && probeHeaders.length === 0; i += 1) await new Promise((r) => setTimeout(r, 15));
    expect(probeHeaders[0]?.connection).toBe("close");
    expect((await request(port, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch).toBe(1);

    // Stop 9120 and trigger ONLY a pinned WebSocket reconnect (ECONNREFUSED) — no HTTP request or /hermes-sign-in.
    await stopWeb();
    const wsDrop = await upgrade(port, "/hermes/api/ws", {
      Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test",
      "Sec-WebSocket-Protocol": "hermes-gateway-v1, hermes-gateway-ticket.ws-ticket-1",
      "Sec-WebSocket-Key": WS_NONCE, "Sec-WebSocket-Version": "13",
    });
    expect(wsDrop).toBe("closed");

    // Restart 9120 and call GET /api/meta directly (within <5s, without hitting /hermes-sign-in): must return epoch 2 on THAT very request.
    await startWeb();
    const probesBeforeRecovery = probeHeaders.length;
    delayProbes = true;
    const [metaA, metaB] = [
      request(port, "/api/meta", {}, { auth: false }),
      request(port, "/api/meta", {}, { auth: false }),
    ];
    for (let i = 0; i < 40 && pendingProbes.length === 0; i += 1) await new Promise((r) => setTimeout(r, 15));
    // Both concurrent /api/meta calls coalesced onto ONE loopback probe.
    expect(probeHeaders.length - probesBeforeRecovery).toBe(1);
    for (const release of pendingProbes.splice(0)) release();
    const [resA, resB] = await Promise.all([metaA, metaB]);
    expect(resA.json.hermesSurfaceEpoch).toBe(2);
    expect(resB.json.hermesSurfaceEpoch).toBe(2);

    // Out-of-order probe safety: if a slow probe is in flight while a pinned socket-ticket confirms 9120 is up,
    // failing the slow probe afterwards must NOT flip hermesWebappServing=false.
    delayProbes = false;
    await stopWeb();
    await upgrade(port, "/hermes/api/ws", {
      Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test",
      "Sec-WebSocket-Protocol": "hermes-gateway-v1, hermes-gateway-ticket.ws-ticket-1",
      "Sec-WebSocket-Key": WS_NONCE, "Sec-WebSocket-Version": "13",
    });
    await startWeb();
    let destroySlowProbe: (() => void) | null = null;
    const slowSockets = new Set<net.Socket>();
    await stopWeb();
    const raceServer = http.createServer((req, res) => {
      if (req.url === "/") {
        destroySlowProbe = () => res.socket?.destroy();
        return;
      }
      if (req.url?.split("?", 1)[0] === "/api/webapp/socket-ticket") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: "ws-ticket-2" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Still Webapp</title>");
    });
    raceServer.on("connection", (s) => slowSockets.add(s));
    raceServer.listen(webPort, "127.0.0.1");
    await once(raceServer, "listening");
    closers.push(async () => { for (const s of slowSockets) s.destroy(); if (raceServer.listening) await new Promise<void>((r) => raceServer.close(() => r())); });

    const slowMeta = request(port, "/api/meta", {}, { auth: false });
    for (let i = 0; i < 40 && !destroySlowProbe; i += 1) await new Promise((r) => setTimeout(r, 15));
    // Pinned socket-ticket succeeds while the probe is still hanging -> marks webapp UP and advances epoch.
    const ticketRes = await request(port, "/hermes/api/webapp/socket-ticket", {}, { method: "POST" });
    expect(ticketRes.status).toBe(200);
    // Now destroy the stale hanging probe -> must NOT overwrite hermesWebappServing=false.
    destroySlowProbe!();
    const settledMeta = await slowMeta;
    expect(settledMeta.json.hermesSurfaceEpoch).toBe(3);
    const followUp = await request(port, "/hermes/api/check");
    expect(followUp.status).toBe(200);
    expect(followUp.text).toContain("Still Webapp");
  });

  it("does not latch stale hermesWebappDownSince at cold boot/idle for standby VMs (holds 60s on restart and keeps epoch=1 when healthy)", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    fs.writeFileSync(path.join(home, ".hermes", "config.yaml"), "webapp:\n  enabled: true\n");
    const dashboard = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Dashboard</title>" });
    const web = await webapp();
    await web.stop();

    // Case (a): Boot at t=0 with 9120 closed, start 9120 at t=5s, idle until t=65s, then stop 9120 (/restart) and hit /hermes-sign-in -> must hold 503.
    const portA = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await new Promise((r) => setTimeout(r, 40));
    now += 5_000;
    await web.start();
    now += 60_000;
    await web.stop();
    const heldAfterIdle = await request(portA, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(heldAfterIdle.status).toBe(503);
    expect(heldAfterIdle.headers["retry-after"]).toBe("3");
    expect(heldAfterIdle.headers["x-hivra-hermes-unavailable"]).toBe("loopback_connection_refused");

    // Case (b): Boot at t=0 with 9120 closed, start 9120 at t=5s, idle until t=65s, keep 9120 UP, call GET /api/meta -> must stay epoch=1 (no spurious reload).
    const portB = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await new Promise((r) => setTimeout(r, 40));
    now += 5_000;
    await web.start();
    now += 60_000;
    expect((await request(portB, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch).toBe(1);
    now += 6_000;
    expect((await request(portB, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch).toBe(1);
  });

  it("avoids split-brain routing on 'The Webapp is off' (including stderr), bounds port 9119 concurrency, and handles execFile throws/stale failures", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    const dashboard = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Dashboard 9119</title>" });
    const web = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await settle(port, web);

    // 1. "The Webapp is off" written to stderr clears hermesWebappServing so follow-up /hermes/api/* routes to port 9119 (no split-brain).
    webappOutput = "";
    webappStderr = "The Webapp is off.\n";
    const offSignIn = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(offSignIn.status).toBe(303);
    expect(offSignIn.headers.location).toBe("/hermes/");
    const dashBefore = dashboard.http.length;
    const webBefore = web.http.length;
    const apiFollowUp = await request(port, "/hermes/api/sessions");
    expect(apiFollowUp.status).toBe(200);
    expect(apiFollowUp.text).toContain("Dashboard 9119");
    expect(dashboard.http.length).toBe(dashBefore + 1);
    expect(web.http.length).toBe(webBefore);

    // Re-enable webapp for execFile robustness tests.
    webappStderr = "";
    webappOutput = `  http://127.0.0.1:9120/webapp/launch#ticket=${"T".repeat(43)}\n`;
    now += 6_000;
    await settle(port, web);

    // 2. Synchronous throw from execFile must NOT leak hermesSignInInFlight slots and must exit bounded 60s hold.
    webappExecHook = () => { throw new Error("spawn EAGAIN"); };
    for (let i = 0; i < 6; i += 1) {
      const thrown = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
      expect(thrown.status).toBe(503);
    }
    now += 30_000;
    expect((await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" })).status).toBe(503);
    now += 31_000;
    const escapedThrow = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(escapedThrow.status).toBe(303);
    expect(escapedThrow.headers.location).toBe("/hermes/");
    webappExecHook = null;
    const recoveredAfterThrow = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(recoveredAfterThrow.status).toBe(303);
    expect(recoveredAfterThrow.headers.location).toBe(`/hermes/webapp/launch#ticket=${"T".repeat(43)}`);

    // 3. Transient failure written to stderr holds 503, and an idle gap (>60s) expires stale hermesSignInFailedSince so the next incident still gets a fresh hold.
    webappOutput = null;
    webappStderr = "The gateway is still starting the Webapp.\n";
    expect((await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" })).status).toBe(503);
    now += 61_000;
    expect((await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" })).status).toBe(503);

    // 4. Concurrency cap (4) bounds port 9119 fallback mintHermesDashboardTicket calls.
    const mintHolders: Array<() => void> = [];
    let maxConcurrentMints = 0;
    let activeMints = 0;
    const slowDashSockets = new Set<net.Socket>();
    const slowDash = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/webapp/window-ticket") {
        activeMints += 1;
        maxConcurrentMints = Math.max(maxConcurrentMints, activeMints);
        mintHolders.push(() => {
          activeMints -= 1;
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: "M".repeat(43) }));
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Slow Dash</title>");
    });
    slowDash.on("connection", (s) => slowDashSockets.add(s));
    slowDash.listen(0, "127.0.0.1");
    await once(slowDash, "listening");
    const slowDashPort = (slowDash.address() as AddressInfo).port;
    closers.push(async () => { for (const s of slowDashSockets) s.destroy(); await new Promise<void>((r) => slowDash.close(() => r())); });

    fs.writeFileSync(path.join(home, ".hivra", "hermes-desktop-token"), DASHBOARD_TOKEN + "\n", { mode: 0o600 });
    const boundedPort = await boot("hermes", { HERMES_DASHBOARD_PORT: String(slowDashPort), HERMES_WEBAPP_PORT: String(await closedPort()) });
    const burst = Array.from({ length: 6 }, () => request(boundedPort, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" }));
    for (let i = 0; i < 40 && mintHolders.length < 4; i += 1) await new Promise((r) => setTimeout(r, 15));
    expect(maxConcurrentMints).toBe(4);
    for (const release of mintHolders.splice(0)) release();
    const results = await Promise.all(burst);
    expect(results.filter((r) => r.status === 303)).toHaveLength(4);
    expect(results.filter((r) => r.status === 503)).toHaveLength(2);
    // Concurrency shedding must NOT pollute /api/surface-watchdog with false hermes_proxy_unavailable incidents.
    expect((await request(boundedPort, "/api/surface-watchdog")).json.proxyEvents).toBeUndefined();
    // Slots released cleanly after burst.
    const afterBurstPromise = request(boundedPort, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    for (let i = 0; i < 40 && mintHolders.length < 1; i += 1) await new Promise((r) => setTimeout(r, 15));
    for (const release of mintHolders.splice(0)) release();
    expect((await afterBurstPromise).status).toBe(303);

    // 5. If hermesWebappServing flips false mid-flight during a failing execFile (non-HTML / past hold), route via fallbackToDashboard() (port 9119 ticket).
    const portMidFlight = await boot("hermes", { HERMES_DASHBOARD_PORT: String(slowDashPort), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await settle(portMidFlight, web);
    let failExec: (() => void) | null = null;
    webappExecHook = (_args, cb) => {
      failExec = () => cb(new Error("exit 1"), "", "boom");
      return true;
    };
    const midFlightReq = request(portMidFlight, "/hermes-sign-in", { Accept: "application/json" });
    for (let i = 0; i < 40 && !failExec; i += 1) await new Promise((r) => setTimeout(r, 15));
    await web.stop();
    await upgrade(portMidFlight, "/hermes/api/ws", {
      Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test",
      "Sec-WebSocket-Protocol": "hermes-gateway-v1, hermes-gateway-ticket.t",
      "Sec-WebSocket-Key": WS_NONCE, "Sec-WebSocket-Version": "13",
    });
    failExec!();
    for (let i = 0; i < 40 && mintHolders.length < 1; i += 1) await new Promise((r) => setTimeout(r, 15));
    for (const release of mintHolders.splice(0)) release();
    const midFlightRes = await midFlightReq;
    expect(midFlightRes.status).toBe(303);
    expect(midFlightRes.headers.location).toBe(`/hermes/webapp/launch#ticket=${"M".repeat(43)}`);
    webappExecHook = null;
  });

  it("re-checks update_lock across async execFile, mintHermesDashboardTicket, and proxyHttp error paths (including mid-body resets)", async () => {
    const webSockets = new Set<net.Socket>();
    let releaseResetReq: (() => void) | null = null;
    const webServer = http.createServer((req, res) => {
      if (req.url === "/stall-reset") {
        releaseResetReq = () => res.socket?.destroy();
        return;
      }
      if (req.url === "/mid-body-reset") {
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "100" });
        res.write("partial");
        setTimeout(() => res.socket?.destroy(), 15);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Webapp</title>");
    });
    webServer.on("connection", (s) => webSockets.add(s));
    webServer.listen(0, "127.0.0.1");
    await once(webServer, "listening");
    const webPort = (webServer.address() as AddressInfo).port;
    closers.push(async () => { for (const s of webSockets) s.destroy(); await new Promise<void>((r) => webServer.close(() => r())); });

    const dashSockets = new Set<net.Socket>();
    let releaseMint: (() => void) | null = null;
    const dashServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/webapp/window-ticket") {
        releaseMint = () => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: "L".repeat(43) }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Dash</title>");
    });
    dashServer.on("connection", (s) => dashSockets.add(s));
    dashServer.listen(0, "127.0.0.1");
    await once(dashServer, "listening");
    const dashPort = (dashServer.address() as AddressInfo).port;
    closers.push(async () => { for (const s of dashSockets) s.destroy(); await new Promise<void>((r) => dashServer.close(() => r())); });

    // 1. Mid-flight update_lock during execFile callback -> 503 update_lock (Retry-After: 15), not 303.
    const portWeb = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashPort), HERMES_WEBAPP_PORT: String(webPort) });
    await new Promise((r) => setTimeout(r, 40));
    let finishExec: (() => void) | null = null;
    webappExecHook = (_args, cb) => {
      finishExec = () => cb(null, `  http://127.0.0.1:9120/webapp/launch#ticket=${"U".repeat(43)}\n`, "");
      return true;
    };
    const execReq = request(portWeb, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    for (let i = 0; i < 40 && !finishExec; i += 1) await new Promise((r) => setTimeout(r, 15));
    fs.writeFileSync(files().lock, "");
    finishExec!();
    const execRes = await execReq;
    expect(execRes.status).toBe(503);
    expect(execRes.headers["retry-after"]).toBe("15");
    expect(execRes.headers["x-hivra-hermes-unavailable"]).toBe("update_lock");
    fs.unlinkSync(files().lock);
    webappExecHook = null;

    // 2. Mid-flight update_lock during proxyHttp upstream error -> 503 update_lock (Retry-After: 15), no false loopback_connection_reset.
    const proxyReq = request(portWeb, "/hermes/stall-reset", { Accept: "text/html" });
    for (let i = 0; i < 40 && !releaseResetReq; i += 1) await new Promise((r) => setTimeout(r, 15));
    fs.writeFileSync(files().lock, "");
    const triggerLockedReset = releaseResetReq!;
    releaseResetReq = null;
    triggerLockedReset();
    const proxyRes = await proxyReq;
    expect(proxyRes.status).toBe(503);
    expect(proxyRes.headers["retry-after"]).toBe("15");
    expect(proxyRes.headers["x-hivra-hermes-unavailable"]).toBe("update_lock");
    fs.unlinkSync(files().lock);

    // 3. Mid-body upstream reset after headersSent does not throw ERR_HTTP_HEADERS_SENT, flip serving=false, or break subsequent requests.
    const epochBeforeReset = (await request(portWeb, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch;
    await new Promise<void>((resolve) => {
      const req = http.request({
        hostname: "127.0.0.1", port: portWeb, path: "/hermes/mid-body-reset", method: "GET", agent: false,
        headers: { Host: "box.hivra.test", Authorization: `Bearer ${TOKEN}` },
      }, (res) => {
        res.on("data", () => undefined);
        res.on("end", () => resolve());
        res.on("close", () => resolve());
        res.on("error", () => resolve());
      });
      req.on("error", () => resolve());
      req.end();
    });
    expect((await request(portWeb, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch).toBe(epochBeforeReset);
    // Single-connection pre-header ECONNRESET while 9120 is healthy triggers re-probe without causing a 5s split-brain or spurious epoch bump.
    const singleResetReq = request(portWeb, "/hermes/stall-reset", { Accept: "application/json" });
    for (let i = 0; i < 40 && !releaseResetReq; i += 1) await new Promise((r) => setTimeout(r, 15));
    const triggerReset = releaseResetReq!;
    releaseResetReq = null;
    triggerReset();
    expect((await singleResetReq).status).toBe(503);
    expect((await request(portWeb, "/hermes/api/ok")).text).toContain("Webapp");
    expect((await request(portWeb, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch).toBe(epochBeforeReset);

    // 4. Mid-flight update_lock during mintHermesDashboardTicket callback -> 503 update_lock (Retry-After: 15), not 303.
    fs.writeFileSync(path.join(home, ".hivra", "hermes-desktop-token"), DASHBOARD_TOKEN + "\n", { mode: 0o600 });
    const portDash = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashPort), HERMES_WEBAPP_PORT: String(await closedPort()) });
    const mintReq = request(portDash, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    for (let i = 0; i < 40 && !releaseMint; i += 1) await new Promise((r) => setTimeout(r, 15));
    fs.writeFileSync(files().lock, "");
    releaseMint!();
    const mintRes = await mintReq;
    expect(mintRes.status).toBe(503);
    expect(mintRes.headers["retry-after"]).toBe("15");
    expect(mintRes.headers["x-hivra-hermes-unavailable"]).toBe("update_lock");
    expect(mintRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(mintRes.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'");
  });

  it("rejects double-slash /hermes// paths, serves unframeable top-level click-to-continue interstitials, throttles /api/meta recovery probes, handles mid-launch 503s, and kills disconnected execFile children", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    fs.writeFileSync(path.join(home, ".hermes", "config.yaml"), "webapp:\n  enabled: true\n");
    const dashboard = await upstream({ type: "text/html; charset=utf-8", body: "<!doctype html><title>Dashboard</title>" });
    const web = await webapp();
    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashboard.port), HERMES_WEBAPP_PORT: String(web.port) }, clock);
    await settle(port, web);

    const bootstrap = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const sessionCookie = (bootstrap.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";

    // 1. Double-slash /hermes// paths are rejected with 404 (and WS upgrade closed) so they cannot bypass Hermes route guards.
    expect((await request(port, "/hermes//", { Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate" }, { auth: false })).status).toBe(404);
    expect((await request(port, "/hermes//webapp/launch", { Cookie: sessionCookie, Accept: "text/html" }, { auth: false })).status).toBe(404);
    expect((await request(port, "/hermes//webapp/window-session", { Cookie: sessionCookie, Origin: "https://box.hivra.test" }, { auth: false, method: "POST" })).status).toBe(404);
    expect((await request(port, "/hermes//api/webapp/socket-ticket", {}, { method: "POST" })).status).toBe(404);
    expect(await upgrade(port, "/hermes//api/ws", {
      Authorization: `Bearer ${TOKEN}`, Origin: "https://box.hivra.test",
      "Sec-WebSocket-Protocol": "hermes-gateway-v1, hermes-gateway-ticket.t",
      "Sec-WebSocket-Key": WS_NONCE, "Sec-WebSocket-Version": "13",
    })).toBe("closed");

    // 2. Authenticated cross-site/same-site top-level link (Sec-Fetch-Dest: document) -> 303 /hermes-sign-in -> unframeable 200 click-to-continue interstitial (zero spawns).
    const callsBeforeInterstitial = hermesCalls.length;
    const topLevelBounce = await request(port, "/hermes/", {
      Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "document",
    }, { auth: false });
    expect(topLevelBounce.status).toBe(303);
    expect(topLevelBounce.headers.location).toBe("/hermes-sign-in");
    for (const site of ["cross-site", "same-site"]) {
      const interstitial = await request(port, "/hermes-sign-in", {
        Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": site, "Sec-Fetch-Dest": "document",
      }, { auth: false });
      expect(interstitial.status).toBe(200);
      expect(interstitial.headers["cache-control"]).toBe("no-store");
      expect(interstitial.headers["referrer-policy"]).toBe("no-referrer");
      expect(interstitial.headers["x-frame-options"]).toBe("DENY");
      expect(interstitial.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(interstitial.text).toContain('href="/hermes-sign-in"');
      expect(interstitial.text).not.toContain("http-equiv=\"refresh\"");
      expect(interstitial.text).not.toContain("<script");
    }
    // iframe / absent Sec-Fetch-Dest without entry cookie stays bare 403.
    expect((await request(port, "/hermes-sign-in", {
      Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false })).status).toBe(403);
    expect((await request(port, "/hermes-sign-in", {
      Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site",
    }, { auth: false })).status).toBe(403);
    expect(hermesCalls.length).toBe(callsBeforeInterstitial);

    // Clicking the interstitial link issues a same-origin navigation and signs in cleanly.
    const clicked = await request(port, "/hermes-sign-in", {
      Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "document",
    }, { auth: false });
    expect(clicked.status).toBe(303);

    // Legacy cookie-jar HTML client omitting Sec-Fetch-Mode is NOT bounced into a 303 -> 403 dead-end.
    const legacyHtml = await request(port, "/hermes/", { Cookie: sessionCookie, Accept: "text/html" }, { auth: false });
    expect(legacyHtml.status).toBe(200);

    // /index.html bootstrap also mints __Host-hivra_hermes_entry.
    const bootIndex = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/index.html" }).toString(),
    });
    expect((bootIndex.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(true);

    // 3. Cross-site iframe mid-launch 503 (both ECONNREFUSED and update_lock) re-mints __Host-hivra_hermes_entry ONLY with valid __Host-hivra_hermes_launch.
    const bootIframe = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const iframeCookies = (bootIframe.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]);
    const iframeSession = iframeCookies.find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const iframeEntry = iframeCookies.find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    const iframeSignIn = await request(port, "/hermes-sign-in", {
      Cookie: `${iframeSession}; ${iframeEntry}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(iframeSignIn.status).toBe(303);
    const iframeLaunch = (iframeSignIn.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_launch=")) ?? "";
    expect(iframeLaunch).toBeTruthy();

    // update_lock on GET /hermes/webapp/launch redirects to 15;url=/hermes-sign-in (not expired #ticket=...) and re-mints entry cookie.
    fs.writeFileSync(files().lock, "");
    const launchLocked = await request(port, "/hermes/webapp/launch", {
      Cookie: `${iframeSession}; ${iframeLaunch}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(launchLocked.status).toBe(503);
    expect(launchLocked.headers["x-hivra-hermes-unavailable"]).toBe("update_lock");
    expect(launchLocked.headers["referrer-policy"]).toBe("no-referrer");
    expect(launchLocked.headers["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(launchLocked.text).toContain('content="15;url=/hermes-sign-in"');
    const lockRecoveredEntry = (launchLocked.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    expect(lockRecoveredEntry).toBeTruthy();
    fs.unlinkSync(files().lock);

    // Follow meta-refresh back into /hermes-sign-in with recovered entry cookie -> new launch cookie -> drop port 9120 mid-launch.
    const iframeSignIn2 = await request(port, "/hermes-sign-in", {
      Cookie: `${iframeSession}; ${lockRecoveredEntry}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(iframeSignIn2.status).toBe(303);
    const iframeLaunch2 = (iframeSignIn2.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_launch=")) ?? "";
    expect(iframeLaunch2).toBeTruthy();
    await web.stop();
    const midLaunchDown = await request(port, "/hermes/webapp/launch", {
      Cookie: `${iframeSession}; ${iframeLaunch2}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(midLaunchDown.status).toBe(503);
    expect(midLaunchDown.text).toContain('content="3;url=/hermes-sign-in"');
    const midLaunchEntry = (midLaunchDown.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    expect(midLaunchEntry).toBeTruthy();

    // Unsolicited cross-site GET /hermes/webapp/launch WITHOUT valid __Host-hivra_hermes_launch bounces 303 /hermes-sign-in (never serving a frameable 503 meta-refresh pivot) and mints ZERO entry cookie.
    const unsolicitedLaunchDown = await request(port, "/hermes/webapp/launch", {
      Cookie: iframeSession, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(unsolicitedLaunchDown.status).toBe(303);
    expect(unsolicitedLaunchDown.headers.location).toBe("/hermes-sign-in");
    expect((unsolicitedLaunchDown.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(false);
    // Replaying the consumed mid-launch entry cookie twice proves 1-for-1 (no 1->4 amplification).
    expect((await request(port, "/hermes-sign-in", {
      Cookie: `${iframeSession}; ${midLaunchEntry}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false })).status).toBe(503);
    expect((await request(port, "/hermes-sign-in", {
      Cookie: `${iframeSession}; ${midLaunchEntry}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false })).status).toBe(403);

    // Cross-site iframe landing on GET /hermes/ with valid __Host-hivra_hermes_land during update_lock redirects 15;url=/hermes-sign-in and trades land -> fresh 1-use entry cookie,
    // while an unsolicited cross-site iframe on GET /hermes/ during update_lock bounces 303 /hermes-sign-in (no meta-refresh pivot).
    await web.start();
    const exchangedForLock = await request(port, "/hermes/webapp/window-session", {
      Cookie: iframeSession, Origin: "https://box.hivra.test", "X-Hermes-Window-Ticket": "T".repeat(43),
    }, { auth: false, method: "POST" });
    expect(exchangedForLock.status).toBe(200);
    const landForLock = (exchangedForLock.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_land=")) ?? "";
    expect(landForLock).toBeTruthy();
    fs.writeFileSync(files().lock, "");
    const unsolicitedRootLocked = await request(port, "/hermes/", {
      Cookie: iframeSession, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(unsolicitedRootLocked.status).toBe(303);
    expect(unsolicitedRootLocked.headers.location).toBe("/hermes-sign-in");
    const landLocked = await request(port, "/hermes/", {
      Cookie: `${iframeSession}; ${landForLock}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(landLocked.status).toBe(503);
    expect(landLocked.headers["x-hivra-hermes-unavailable"]).toBe("update_lock");
    expect(landLocked.text).toContain('content="15;url=/hermes-sign-in"');
    const landLockEntry = (landLocked.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    expect(landLockEntry).toBeTruthy();
    expect((landLocked.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_land=;") && c.includes("Max-Age=0"))).toBe(true);
    fs.unlinkSync(files().lock);
    // Recovered 1-use entry cookie completes /hermes-sign-in once, then rejects replay (zero 1->4 amplification).
    const landLockRecovered = await request(port, "/hermes-sign-in", {
      Cookie: `${iframeSession}; ${landLockEntry}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(landLockRecovered.status).toBe(303);
    expect((await request(port, "/hermes-sign-in", {
      Cookie: `${iframeSession}; ${landLockEntry}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false })).status).toBe(403);
    // Same-origin /hermes-sign-in carrying a sibling tab's launch cookie must NOT emit Max-Age=0 to wipe it.
    const landLockLaunch = (landLockRecovered.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_launch=")) ?? "";
    expect(landLockLaunch).toBeTruthy();
    const sameOriginPreservesLaunch = await request(port, "/hermes-sign-in", {
      Cookie: `${iframeSession}; ${landLockLaunch}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false });
    expect(sameOriginPreservesLaunch.status).toBe(303);
    expect((sameOriginPreservesLaunch.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_launch="))).toBe(false);

    // Drop web again to test /api/meta recovery cooldown cleanly.
    await web.stop();
    expect((await request(port, "/hermes/webapp/launch", { Accept: "text/html" })).status).toBe(503);

    // 4. Unauthenticated GET /api/meta eagerRecovery enforces >= 500ms failed-probe cooldown and skips probing during update_lock.
    // First /api/meta after ECONNREFUSED probes immediately (1 failed probe).
    const downMeta1 = await request(port, "/api/meta", {}, { auth: false });
    expect(downMeta1.status).toBe(200);
    // Restart web now, then hit /api/meta within <500ms: cooldown must suppress immediate probe (epoch stays unchanged).
    await web.start();
    const webBeforeCooldown = web.http.length;
    now += 200;
    expect((await request(port, "/api/meta", {}, { auth: false })).status).toBe(200);
    expect((await request(port, "/api/meta", {}, { auth: false })).status).toBe(200);
    expect(web.http.length).toBe(webBeforeCooldown);
    // During update_lock, even past cooldown + stale window, /api/meta must NOT probe.
    fs.writeFileSync(files().lock, "");
    now += 6_000;
    expect((await request(port, "/api/meta", {}, { auth: false })).status).toBe(200);
    expect(web.http.length).toBe(webBeforeCooldown);
    fs.unlinkSync(files().lock);
    // Once lock clears and cooldown elapsed, /api/meta probes once and recovers.
    const recoveredMeta = await request(port, "/api/meta", {}, { auth: false });
    expect(recoveredMeta.status).toBe(200);
    expect(recoveredMeta.json.hermesSurfaceEpoch).toBe(Number(downMeta1.json.hermesSurfaceEpoch) + 1);
    expect(web.http.length).toBe(webBeforeCooldown + 1);

    // 5. Client disconnect mid-execFile sends SIGTERM to activeChild and releases hermesSignInInFlight slots cleanly.
    const killedSignals: Array<string | undefined> = [];
    const pendingCallbacks: Array<() => void> = [];
    webappExecHook = (_args, cb) => {
      const done = () => cb(new Error("killed"), "", "");
      pendingCallbacks.push(done);
      return { kill: (sig?: string) => { killedSignals.push(sig); setImmediate(done); } };
    };
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((resolve) => {
        const req = http.request({
          hostname: "127.0.0.1", port, path: "/hermes-sign-in", method: "GET", agent: false,
          headers: { Host: "box.hivra.test", Authorization: `Bearer ${TOKEN}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
        });
        req.on("error", () => resolve());
        req.end();
        setTimeout(() => { req.destroy(); resolve(); }, 25);
      });
    }
    for (let i = 0; i < 40 && killedSignals.length < 4; i += 1) await new Promise((r) => setTimeout(r, 15));
    expect(killedSignals).toEqual(["SIGTERM", "SIGTERM", "SIGTERM", "SIGTERM"]);
    await new Promise((r) => setTimeout(r, 20));
    webappExecHook = null;
    const afterDisconnects = await request(port, "/hermes-sign-in", { Accept: "text/html", "Sec-Fetch-Mode": "navigate" });
    expect(afterDisconnects.status).toBe(303);

    // 6. Trace A: concurrent POST /auth/bootstrap (/hermes/ followed by /box-terminal/ carrying existing auth cookie) reuses the valid session without breaking cross-site /hermes-sign-in.
    const traceABootHermes = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const traceACookies = (traceABootHermes.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]);
    const traceASession = traceACookies.find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const traceAEntry = traceACookies.find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    expect(traceASession).toBeTruthy();
    expect(traceAEntry).toBeTruthy();
    const traceABootTerm = await request(port, "/auth/bootstrap", {
      Cookie: traceASession, "Content-Type": "application/x-www-form-urlencoded",
    }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/box-terminal/" }).toString(),
    });
    expect(traceABootTerm.status).toBe(303);
    const traceATermSession = (traceABootTerm.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    expect(traceATermSession).toBe(traceASession);
    const traceASignIn = await request(port, "/hermes-sign-in", {
      Cookie: `${traceATermSession}; ${traceAEntry}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false });
    expect(traceASignIn.status).toBe(303);

    // 7. Trace B / Scenario A & B: same-origin hold refresh does not consume/clear a sibling tab's entry cookie,
    // and two concurrent cross-site /hermes-sign-in navigations sharing the latest bootstrap jar both succeed (while a second session still gets 403 and 30s TTL expires cleanly).
    const bootConcurrent1 = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const bootConcurrent2 = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const sessionC1 = (bootConcurrent1.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const cookiesC2 = (bootConcurrent2.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]);
    const sessionC2 = cookiesC2.find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const entryC2 = cookiesC2.find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    expect(sessionC1).not.toBe(sessionC2);
    // Same-origin /hermes-sign-in with entryC2 in jar must not consume or clear entryC2.
    const sameOriginSibling = await request(port, "/hermes-sign-in", {
      Cookie: `${sessionC2}; ${entryC2}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false });
    expect(sameOriginSibling.status).toBe(303);
    expect((sameOriginSibling.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(false);
    // Two concurrent cross-site /hermes-sign-in navigations sharing (sessionC2, entryC2) both succeed.
    const [tab1Res, tab2Res] = await Promise.all([
      request(port, "/hermes-sign-in", {
        Cookie: `${sessionC2}; ${entryC2}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
      }, { auth: false }),
      request(port, "/hermes-sign-in", {
        Cookie: `${sessionC2}; ${entryC2}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
      }, { auth: false }),
    ]);
    expect(tab1Res.status).toBe(303);
    expect(tab2Res.status).toBe(303);
    // Different session (sessionC1) presenting entryC2 is still rejected with 403.
    expect((await request(port, "/hermes-sign-in", {
      Cookie: `${sessionC1}; ${entryC2}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false })).status).toBe(403);
    // After 30s TTL elapses, remaining uses on entryC2 expire cleanly to 403.
    now += 31_000;
    expect((await request(port, "/hermes-sign-in", {
      Cookie: `${sessionC2}; ${entryC2}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false })).status).toBe(403);

    // 8. Post-bootId-reset / stale-cookie concurrent POST /auth/bootstrap (/hermes/ + /box-terminal/) coalesce onto one fresh CSPRNG session,
    // and live sessions past 6h refresh TTL without rotating out from under in-flight iframes.
    const staleCookie = `__Host-hivra_auth=${"a".repeat(64)}`;
    const [resetHermes, resetTerm] = await Promise.all([
      request(port, "/auth/bootstrap", { Cookie: staleCookie, "Content-Type": "application/x-www-form-urlencoded" }, {
        auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
      }),
      request(port, "/auth/bootstrap", { Cookie: staleCookie, "Content-Type": "application/x-www-form-urlencoded" }, {
        auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/box-terminal/" }).toString(),
      }),
    ]);
    const resetHermesCookies = (resetHermes.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]);
    const resetSessionA = resetHermesCookies.find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    const resetEntryA = resetHermesCookies.find((c) => c.startsWith("__Host-hivra_hermes_entry=")) ?? "";
    const resetSessionB = (resetTerm.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    expect(resetSessionA).not.toBe(staleCookie);
    expect(resetSessionB).toBe(resetSessionA);
    expect((await request(port, "/hermes-sign-in", {
      Cookie: `${resetSessionB}; ${resetEntryA}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe",
    }, { auth: false })).status).toBe(303);
    // Past 7h into the 12h session, bootstrap extends TTL in-place without rotating the session cookie.
    now += 7 * 60 * 60 * 1000;
    const extendedBoot = await request(port, "/auth/bootstrap", { Cookie: resetSessionA, "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/box-terminal/" }).toString(),
    });
    expect((extendedBoot.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_auth="))).toBe(resetSessionA);

    // 9. Same-origin POST /login leaves ZERO armed cross-site __Host-hivra_hermes_entry cookies in the jar.
    expect((await request(port, "/api/signin-password", { "Content-Type": "application/json" }, {
      method: "POST", body: JSON.stringify({ password: "TestPassword123!" }),
    })).status).toBe(200);
    const sameOriginLogin = await request(port, "/login", {
      "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate",
    }, {
      auth: false, method: "POST", body: new URLSearchParams({ password: "TestPassword123!", next: "/hermes/" }).toString(),
    });
    expect(sameOriginLogin.status).toBe(303);
    expect(sameOriginLogin.headers.location).toBe("/hermes-sign-in");
    expect((sameOriginLogin.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(false);

    // 10. Percent-encoded unreserved ASCII under /hermes and /hermes-desktop cannot bypass exact-string route guards.
    expect((await request(port, "/hermes/%77ebapp/launch", { Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin" }, { auth: false })).status).toBe(404);
    expect((await request(port, "/hermes-desktop/api/%61uth/me", {}, { auth: false })).status).toBe(404);
    // Legitimate non-unreserved percent-encoding (e.g. %20 space) remains mounted.
    expect((await request(port, "/hermes/api/sessions/my%20chat", { Cookie: sessionCookie }, { auth: false })).status).toBe(200);
  });

  it("clears stale port-9119 launch cookies on same-origin/direct port-9120 recovery and preserves launch cookies across non-navigation 503 holds", async () => {
    let now = Date.now();
    const clock = class extends Date { static override now() { return now; } };
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    fs.writeFileSync(path.join(home, ".hermes", "config.yaml"), "webapp:\n  enabled: true\n");
    fs.mkdirSync(path.join(home, ".hivra"), { recursive: true });
    fs.writeFileSync(path.join(home, ".hivra", "hermes-desktop-token"), `${DASHBOARD_TOKEN}\n`, { mode: 0o600 });

    const dashTicket = "9".repeat(43);
    const webTicket = "w".repeat(43);
    const dashWindowSessions: string[] = [];
    const webWindowSessions: string[] = [];
    const dashServer = http.createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?", 1)[0];
      if (req.method === "POST" && urlPath === "/api/webapp/window-ticket") {
        if (req.headers["x-hermes-session-token"] === DASHBOARD_TOKEN) {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: dashTicket }));
          return;
        }
        res.writeHead(401).end("unauthorized");
        return;
      }
      if (req.method === "POST" && urlPath === "/webapp/window-session") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ticket?: string };
          dashWindowSessions.push(String(parsed.ticket ?? ""));
          if (parsed.ticket === dashTicket) {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, backend: "dashboard" }));
          } else {
            res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_dashboard_ticket" }));
          }
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Dashboard</title>");
    });
    dashServer.listen(0, "127.0.0.1");
    await once(dashServer, "listening");
    const dashPort = (dashServer.address() as AddressInfo).port;
    closers.push(() => new Promise<void>((r) => dashServer.close(() => r())));

    let webUp = true;
    const webSockets = new Set<net.Socket>();
    const webServer = http.createServer((req, res) => {
      if (!webUp) { req.socket.destroy(); return; }
      const urlPath = (req.url ?? "/").split("?", 1)[0];
      if (req.method === "POST" && urlPath === "/webapp/window-session") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ticket?: string };
          webWindowSessions.push(String(parsed.ticket ?? ""));
          if (parsed.ticket === webTicket) {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, backend: "webapp" }));
          } else {
            res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_webapp_ticket" }));
          }
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end("<!doctype html><title>Webapp</title>");
    });
    webServer.on("connection", (s) => webSockets.add(s));
    webServer.listen(0, "127.0.0.1");
    await once(webServer, "listening");
    const webPort = (webServer.address() as AddressInfo).port;
    const stopWeb = async () => { webUp = false; for (const s of webSockets) s.destroy(); if (webServer.listening) await new Promise<void>((r) => webServer.close(() => r())); };
    const startWeb = async () => { webUp = true; webServer.listen(webPort, "127.0.0.1"); await once(webServer, "listening"); };
    closers.push(stopWeb);

    webappExecHook = (_args, cb) => {
      setImmediate(() => cb(null, `http://127.0.0.1:${webPort}/webapp/launch#ticket=${webTicket}\n`, ""));
      return { kill: () => undefined };
    };

    const port = await boot("hermes", { HERMES_DASHBOARD_PORT: String(dashPort), HERMES_WEBAPP_PORT: String(webPort) }, clock);
    const bootRes = await request(port, "/auth/bootstrap", { "Content-Type": "application/x-www-form-urlencoded" }, {
      auth: false, method: "POST", body: new URLSearchParams({ token: TOKEN, destination: "/hermes/" }).toString(),
    });
    const sessionCookie = (bootRes.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_auth=")) ?? "";
    expect(sessionCookie).toBeTruthy();

    // Wait for initial port-9120 startup probe to mark webapp serving.
    expect((await request(port, "/hermes-sign-in", {
      Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false })).status).toBe(303);

    // Take port 9120 down past the 60s hold window so /hermes-sign-in falls back to port 9119 with a multi-use launch cookie.
    await stopWeb();
    now += 10_000;
    const holdRes = await request(port, "/hermes-sign-in", {
      Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false });
    expect(holdRes.status).toBe(503);
    now += 61_000;
    const fallback9119 = await request(port, "/hermes-sign-in", {
      Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false });
    expect(fallback9119.status).toBe(303);
    expect(fallback9119.headers.location).toBe(`/hermes/webapp/launch#ticket=${dashTicket}`);
    const launch9119 = (fallback9119.headers["set-cookie"] ?? []).map((c) => c.split(";", 1)[0]).find((c) => c.startsWith("__Host-hivra_hermes_launch=")) ?? "";
    expect(launch9119).toBeTruthy();

    // Land on port 9119 (uses 1 of 4 launch cookie slots, leaving 3 remaining in the jar).
    const dashWs = await request(port, "/hermes/webapp/window-session", {
      Cookie: `${sessionCookie}; ${launch9119}`, Origin: "https://box.hivra.test", "Content-Type": "application/json",
    }, { auth: false, method: "POST", body: JSON.stringify({ ticket: dashTicket }) });
    expect(dashWs.status).toBe(200);
    expect(dashWindowSessions).toEqual([dashTicket]);

    // Non-navigation GET (cors) and HEAD during update_lock must NOT burn the pending launch cookie or mint an entry cookie.
    fs.writeFileSync(files().lock, "");
    for (const method of ["GET", "HEAD"] as const) {
      const nonNavLocked = await request(port, "/hermes/webapp/launch", {
        Cookie: `${sessionCookie}; ${launch9119}`, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site",
      }, { auth: false, method });
      expect(nonNavLocked.status).toBe(503);
      expect((nonNavLocked.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_entry="))).toBe(false);
    }
    fs.unlinkSync(files().lock);

    // Port 9120 recovers within 60s; same-origin /hermes-sign-in carrying the stale 9119 launch cookie clears it
    // and deletes the stale server-side token so window-session routes to port 9120 (200), never 9119 (401).
    await startWeb();
    now += 5_000;
    const recover9120 = await request(port, "/hermes-sign-in", {
      Cookie: `${sessionCookie}; ${launch9119}`, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin",
    }, { auth: false });
    expect(recover9120.status).toBe(303);
    expect(recover9120.headers.location).toBe(`/hermes/webapp/launch#ticket=${webTicket}`);
    expect((recover9120.headers["set-cookie"] ?? []).some((c) => c.startsWith("__Host-hivra_hermes_launch=;") && c.includes("Max-Age=0"))).toBe(true);

    // Even if a concurrent same-origin request still sends the old 9119 launch cookie header, server-side deletion prevents hijacking.
    const webWs = await request(port, "/hermes/webapp/window-session", {
      Cookie: `${sessionCookie}; ${launch9119}`, Origin: "https://box.hivra.test", "Content-Type": "application/json",
    }, { auth: false, method: "POST", body: JSON.stringify({ ticket: webTicket }) });
    expect(webWs.status).toBe(200);
    expect(webWindowSessions).toEqual([webTicket]);
    expect(dashWindowSessions).toEqual([dashTicket]);

    // While healthy (hermesWebappServing === true), a stale /api/meta during update_lock must NOT probe port 9120 or flip down.
    await stopWeb();
    fs.writeFileSync(files().lock, "");
    now += 10_000;
    const epochBeforeHealthyLock = (await request(port, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch;
    await startWeb();
    fs.unlinkSync(files().lock);
    now += 10_000;
    expect((await request(port, "/api/meta", {}, { auth: false })).json.hermesSurfaceEpoch).toBe(epochBeforeHealthyLock);

    // Normal same-origin / Sec-Fetch-Site: none port-9120 sign-in without a stale 9119 launch cookie emits zero Set-Cookie headers.
    for (const site of ["same-origin", "none"]) {
      const clean9120 = await request(port, "/hermes-sign-in", {
        Cookie: sessionCookie, Accept: "text/html", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": site,
      }, { auth: false });
      expect(clean9120.status).toBe(303);
      expect(clean9120.headers["set-cookie"]).toBeUndefined();
    }
  });
});
