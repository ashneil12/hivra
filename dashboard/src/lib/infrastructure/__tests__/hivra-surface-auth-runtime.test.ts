import crypto from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const FIXTURE_TOKEN = "a".repeat(64);
const BOX_HOST = "box.hivra.test";
const BOX_ORIGIN = `https://${BOX_HOST}`;
const DASHBOARD_ORIGIN = "https://canary.hivra.test";
const AUTH_COOKIE = "__Host-hivra_auth";

type HttpResult = {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
};

describe("Hivra guest surface authentication runtime", () => {
  let gateway: http.Server | undefined;
  let upstream: http.Server | undefined;
  let gatewayPort = 0;
  let upstreamPort = 0;
  let upstreamUpgradeCount = 0;
  const sockets = new Set<Socket>();
  // Every evaluation of the guest module is one gateway process lifetime.
  const extraGateways: http.Server[] = [];

  function trackSockets(server: http.Server) {
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
  }

  async function listen(server: http.Server): Promise<number> {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  }

  async function close(server: http.Server | undefined): Promise<void> {
    if (!server?.listening) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }

  // Evaluate the complete, unmodified guest module. Only filesystem and
  // process creation are isolated; requests, routing, crypto, cookies, and
  // WebSocket handshakes exercise the real server on ephemeral loopback ports.
  // Do not inherit process.env or read the developer's HOME/credentials.
  // The fixture offers no sign-in store the gateway can trust (no user id, no
  // ~/.hivra), so sign-ins live in each evaluation only: the fallback a real
  // gateway uses when its store cannot be saved. Restarts with a saved store
  // run real processes in hivra-surface-session-store.test.ts.
  async function evaluateGuest(env: Record<string, string> = {}): Promise<http.Server> {
    const serverPath = path.join(process.cwd(), "provisioner/hivra-chat/server.js");
    const source = readFileSync(serverPath, "utf8");
    const fixtureFs = {
      readFileSync: (filename: string) => {
        if (filename === "/home/bux/.hivra/api-token") return FIXTURE_TOKEN;
        if (filename === "/home/bux/.hivra/agent-zero-login") return "AUTH_LOGIN=fixture\nAUTH_PASSWORD=fixture\n";
        throw Object.assign(new Error("Fixture file does not exist"), { code: "ENOENT" });
      },
    };
    const rejectProcess = () => { throw new Error("Auth tests must not start a real agent or shell"); };
    let created: http.Server | undefined;
    vm.runInNewContext(source, {
      require: (name: string) => {
        switch (name) {
          case "http":
            return {
              ...http,
              createServer: (handler: http.RequestListener) => {
                created = http.createServer(handler);
                trackSockets(created);
                return created;
              },
            };
          case "fs": return fixtureFs;
          case "path": return path;
          case "child_process": return { spawn: rejectProcess, execFile: rejectProcess };
          case "net": return net;
          case "crypto": return crypto;
          case "./llm-application.js": return createRequire(serverPath)(name);
          case "./guarded-files.cjs":
          case "./agent-zero-editor.cjs":
          // Loaded for chat runtimes; it touches the disk only when a run starts.
          case "./chat-runs.cjs":
          case "./import-state.cjs": return createRequire(serverPath)(name);
          default: throw new Error(`Unexpected guest dependency: ${name}`);
        }
      },
      process: {
        env: {
          HIVRA_CHAT_PORT: "0",
          HIVRA_AGENT_KIND: "generic",
          AEON_DASHBOARD_PORT: String(upstreamPort),
          ...env,
        },
      },
      __dirname: path.dirname(serverPath),
      console: { log: () => undefined, warn: () => undefined, error: () => undefined },
      Buffer,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
    }, { filename: serverPath, timeout: 2_000 });
    if (!created) throw new Error("Guest did not create its HTTP server");
    if (!created.listening) await once(created, "listening");
    return created;
  }

  function request(
    pathname: string,
    options: { method?: string; headers?: OutgoingHttpHeaders; body?: string; port?: number } = {},
  ): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: options.port ?? gatewayPort,
        path: pathname,
        method: options.method ?? "GET",
        agent: false,
        headers: { Host: BOX_HOST, ...options.headers },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.once("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.once("error", reject);
      });
      req.once("error", reject);
      req.setTimeout(2_000, () => req.destroy(new Error("Guest auth request timed out")));
      req.end(options.body);
    });
  }

  function upgrade(pathname: string, headers: OutgoingHttpHeaders): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: gatewayPort,
        path: pathname,
        agent: false,
        headers: {
          Host: BOX_HOST,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": Buffer.alloc(16, 1).toString("base64"),
          "Sec-WebSocket-Version": "13",
          ...headers,
        },
      });
      req.once("upgrade", (res, socket) => {
        socket.destroy();
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: "" });
      });
      req.once("response", (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.once("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.once("error", reject);
      });
      req.once("error", reject);
      req.setTimeout(2_000, () => req.destroy(new Error("Guest auth WebSocket request timed out")));
      req.end();
    });
  }

  function bootstrap(destination = "/aeon/?view=compact", token = FIXTURE_TOKEN, port?: number) {
    return request("/auth/bootstrap", {
      port,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: DASHBOARD_ORIGIN,
      },
      body: new URLSearchParams({ token, destination }).toString(),
    });
  }

  async function sessionCookie(): Promise<string> {
    const result = await bootstrap();
    expect(result.status).toBe(303);
    const cookie = result.headers["set-cookie"]?.[0];
    expect(cookie).toBeDefined();
    return cookie!.split(";")[0];
  }

  beforeAll(async () => {
    // A harmless loopback surface lets the actual HTTP/WS proxy demonstrate
    // successful cookie auth without needing ttyd, Chrome, a VM, or an agent CLI.
    upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("fixture surface reached");
    });
    trackSockets(upstream);
    upstream.on("upgrade", (req, socket) => {
      upstreamUpgradeCount += 1;
      const accept = crypto.createHash("sha1")
        .update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    upstreamPort = await listen(upstream);
    gateway = await evaluateGuest();
    gatewayPort = (gateway.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([close(gateway), close(upstream), ...extraGateways.map(close)]);
  });

  it("advertises POST-cookie surface auth on the public capability endpoint", async () => {
    const result = await request("/api/meta");
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({
      agentKind: "generic",
      surfaceAuth: "post-cookie-v1",
    });
    expect(result.headers["access-control-allow-origin"]).toBe("*");
    expect(result.body).not.toContain(FIXTURE_TOKEN);
  });

  it("advertises one stable, uncached bootId (the sign-in epoch) while the gateway runs", async () => {
    const first = await request("/api/meta");
    const second = await request("/api/meta");
    const bootId = JSON.parse(first.body).bootId;
    expect(bootId).toMatch(/^[a-f0-9]{32}$/);
    expect(JSON.parse(second.body).bootId).toBe(bootId);
    expect(first.headers["cache-control"]).toBe("no-store");
    // Public metadata: the identity is not the bearer and not a session.
    expect(FIXTURE_TOKEN).not.toContain(bootId);
    const cookie = await sessionCookie();
    expect(cookie).not.toContain(bootId);
  });

  it("changes bootId on restart when the sign-ins could not be saved and are gone", async () => {
    const before = JSON.parse((await request("/api/meta")).body).bootId;
    const cookie = await sessionCookie();
    expect((await request("/aeon/", { headers: { Cookie: cookie } })).status).toBe(200);

    // Re-evaluating the module is a fresh gateway process (systemd restart)
    // with nothing saved from the previous one.
    const restarted = await evaluateGuest();
    extraGateways.push(restarted);
    const port = (restarted.address() as AddressInfo).port;
    const after = JSON.parse((await request("/api/meta", { port })).body).bootId;
    expect(after).toMatch(/^[a-f0-9]{32}$/);
    expect(after).not.toBe(before);
    // This is the failure the dashboard watches bootId for: the frame's old
    // cookie is now a 401 until it re-submits its bootstrap form.
    expect((await request("/aeon/", { port, headers: { Cookie: cookie } })).status).toBe(401);
    const renewed = await bootstrap("/aeon/", FIXTURE_TOKEN, port);
    expect(renewed.status).toBe(303);
    const renewedCookie = renewed.headers["set-cookie"]![0].split(";")[0];
    expect((await request("/aeon/", { port, headers: { Cookie: renewedCookie } })).status).toBe(200);
    expect(JSON.parse((await request("/api/meta", { port })).body).bootId).toBe(after);
  });

  it("rejects a long-lived bearer in a terminal URL without minting a cookie", async () => {
    const result = await request(`/terminal/?token=${FIXTURE_TOKEN}`);
    expect(result.status).toBe(401);
    expect(result.headers["set-cookie"]).toBeUndefined();
    expect(result.headers.location).toBeUndefined();
    expect(result.body).not.toContain(FIXTURE_TOKEN);
  });

  it("bootstraps a cross-origin form into an opaque host-scoped cookie and a clean local redirect", async () => {
    const destination = "/aeon/?view=compact";
    const result = await bootstrap(destination);
    expect(result.status).toBe(303);
    expect(result.headers.location).toBe(destination);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.headers["referrer-policy"]).toBe("no-referrer");
    const cookie = result.headers["set-cookie"]?.[0] ?? "";
    expect(cookie).toMatch(new RegExp(`^${AUTH_COOKIE}=[a-f0-9]{64};`));
    expect(cookie).not.toContain(FIXTURE_TOKEN);
    expect(cookie).toContain("; Path=/");
    expect(cookie).toContain("; HttpOnly");
    expect(cookie).toContain("; Secure");
    expect(cookie).toContain("; SameSite=None");
    expect(cookie).toContain("; Partitioned");
    expect(cookie).toContain("; Max-Age=43200");
    expect(cookie.toLowerCase()).not.toContain("domain=");
    expect(JSON.stringify(result.headers)).not.toContain(FIXTURE_TOKEN);

    const surface = await request(destination, { headers: { Cookie: cookie.split(";")[0] } });
    expect(surface.status).toBe(200);
    expect(surface.body).toBe("fixture surface reached");
  });

  it("requires the body bearer to bootstrap, even when an existing session cookie is supplied", async () => {
    const cookie = await sessionCookie();
    const result = await request("/auth/bootstrap", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "incorrect", destination: "/aeon/" }).toString(),
    });
    expect(result.status).toBe(401);
    expect(result.headers["set-cookie"]).toBeUndefined();
    expect(result.headers.location).toBeUndefined();
  });

  it.each([
    "https://attacker.example/",
    "//attacker.example/",
    "/\\attacker.example/",
    "/aeon/\r\nX-Injected: yes",
    "",
  ])("rejects an unsafe bootstrap destination %j", async (destination) => {
    const result = await bootstrap(destination);
    expect(result.status).toBe(401);
    expect(result.headers["set-cookie"]).toBeUndefined();
    expect(result.headers.location).toBeUndefined();
  });

  it.each([undefined, "http://box.hivra.test", DASHBOARD_ORIGIN, "https://sibling.hivra.test"])(
    "rejects cookie-authenticated mutations from an absent or foreign origin %j",
    async (origin) => {
      const cookie = await sessionCookie();
      const result = await request("/api/login/complete", {
        method: "POST",
        headers: { Cookie: cookie, ...(origin ? { Origin: origin } : {}) },
      });
      expect(result.status).toBe(401);
    },
  );

  it("allows a cookie-authenticated mutation from the box's own HTTPS origin", async () => {
    const cookie = await sessionCookie();
    const result = await request("/api/login/complete", {
      method: "POST",
      headers: { Cookie: cookie, Origin: BOX_ORIGIN },
    });
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ ok: true });
  });

  it("keeps explicit bearer-header API calls working across dashboard origins", async () => {
    const result = await request("/api/login/complete", {
      method: "POST",
      headers: { Authorization: `Bearer ${FIXTURE_TOKEN}`, Origin: DASHBOARD_ORIGIN },
    });
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ ok: true });
  });

  it("does not accept a raw bearer value as a session cookie", async () => {
    const result = await request("/api/login/status", {
      headers: { Cookie: `${AUTH_COOKIE}=${FIXTURE_TOKEN}` },
    });
    expect(result.status).toBe(401);
  });

  it("rejects query-token and cross-origin cookie WebSockets before reaching the surface", async () => {
    const before = upstreamUpgradeCount;
    const cookie = await sessionCookie();
    const attempts = [
      await upgrade(`/aeon/ws?token=${FIXTURE_TOKEN}`, { Origin: BOX_ORIGIN }),
      await upgrade("/aeon/ws", { Cookie: cookie }),
      await upgrade("/aeon/ws", { Cookie: cookie, Origin: DASHBOARD_ORIGIN }),
    ];
    expect(attempts.map((result) => result.status)).toEqual([401, 401, 401]);
    expect(upstreamUpgradeCount).toBe(before);
  });

  it("allows the embedded surface's own-origin cookie WebSocket", async () => {
    const before = upstreamUpgradeCount;
    const cookie = await sessionCookie();
    const result = await upgrade("/aeon/ws", { Cookie: cookie, Origin: BOX_ORIGIN });
    expect(result.status).toBe(101);
    expect(result.headers.upgrade).toBe("websocket");
    expect(upstreamUpgradeCount).toBe(before + 1);
  });

  it("mints a connect grant only for the management bearer, never for a surface cookie", async () => {
    const cookie = await sessionCookie();
    const body = JSON.stringify({ username: "hivra", password: "b".repeat(64), destination: "/aeon/" });
    const headers = { "Content-Type": "application/json" };
    expect((await request("/connect/grant", { method: "POST", headers, body })).status).toBe(401);
    expect((await request("/connect/grant", { method: "POST", headers: { ...headers, Cookie: cookie }, body })).status).toBe(401);
    const granted = await request("/connect/grant", {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body,
    });
    expect(granted.status).toBe(200);
    const parsed = JSON.parse(granted.body);
    expect(parsed.ok).toBe(true);
    expect(parsed.expiresAt).toBeGreaterThan(Date.now());
    expect(JSON.stringify(granted.headers)).not.toContain("b".repeat(64));
  });

  it.each([
    { username: "hivra", password: "not-hex", destination: "/aeon/" },
    { username: "bad user!", password: "b".repeat(64), destination: "/aeon/" },
    { username: "hivra", password: "b".repeat(64), destination: "https://attacker.example/" },
    { username: "hivra", password: "b".repeat(64), destination: "//attacker.example/" },
    { username: "hivra", password: "b".repeat(64), destination: "/aeon/\r\nX-Injected: yes" },
  ])("rejects a malformed or unsafe connect grant %j", async (payload) => {
    const result = await request("/connect/grant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body: JSON.stringify(payload),
    });
    expect(result.status).toBe(400);
  });

  it("clamps a connect grant's lifetime into its bounds", async () => {
    const granted = await request("/connect/grant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body: JSON.stringify({ username: "hivra", password: "c".repeat(64), destination: "/aeon/", ttlMs: 1 }),
    });
    expect(granted.status).toBe(200);
    const expiresAt = JSON.parse(granted.body).expiresAt;
    expect(expiresAt).toBeGreaterThanOrEqual(Date.now() + 59_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 61_000);
  });

  it("redeems a connect link into the same surface cookie the dashboard bootstrap mints", async () => {
    const username = "hivra";
    const password = "d".repeat(64);
    const granted = await request("/connect/grant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body: JSON.stringify({ username, password, destination: "/aeon/" }),
    });
    expect(granted.status).toBe(200);

    const redeem = await request(`/connect/${username}:${password}`);
    expect(redeem.status).toBe(303);
    expect(redeem.headers.location).toBe("/aeon/");
    const cookie = redeem.headers["set-cookie"]?.[0] ?? "";
    expect(cookie).toMatch(new RegExp(`^${AUTH_COOKIE}=[a-f0-9]{64};`));
    expect(cookie).toContain("; HttpOnly");
    expect(cookie).toContain("; Secure");
    expect(cookie).toContain("; SameSite=None");
    expect(cookie).toContain("; Partitioned");

    const surface = await request("/aeon/", { headers: { Cookie: cookie.split(";")[0] } });
    expect(surface.status).toBe(200);
    expect(surface.body).toBe("fixture surface reached");
  });

  it.each([
    "/connect/hivra:wrong-password",
    "/connect/hivra:not-hex-at-all",
    "/connect/unknown-user:" + "e".repeat(64),
    "/connect/no-separator",
    "/connect/",
  ])("denies an unredeemable connect link %j without a cookie or redirect", async (pathname) => {
    const result = await request(pathname);
    expect(result.status).toBe(401);
    expect(result.headers["set-cookie"]).toBeUndefined();
    expect(result.headers.location).toBeUndefined();
  });

  it("redeems Agent Zero's native sign-in form against the same grant", async () => {
    const username = "hivra";
    const password = "f".repeat(64);
    await request("/connect/grant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body: JSON.stringify({ username, password, destination: "/agent-zero/" }),
    });

    // The A0 desktop app's remote-instance client POSTs exactly this shape.
    const login = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password, next: "/agent-zero" }).toString(),
    });
    expect(login.status).toBe(303);
    expect(login.headers.location).toBe("/agent-zero");
    const cookie = login.headers["set-cookie"]?.[0] ?? "";
    expect(cookie).toMatch(new RegExp(`^${AUTH_COOKIE}=[a-f0-9]{64};`));

    // A0's default next="/" means "the surface the grant was minted for".
    const defaulted = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password, next: "/" }).toString(),
    });
    expect(defaulted.status).toBe(303);
    expect(defaulted.headers.location).toBe("/agent-zero/");
  });

  it("rejects a sign-in form with the wrong password or an unsafe next", async () => {
    const username = "hivra";
    const password = "0".repeat(64);
    await request("/connect/grant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body: JSON.stringify({ username, password, destination: "/aeon/" }),
    });
    const wrong = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password: "9".repeat(64), next: "/aeon/" }).toString(),
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    // next is never trusted over the box's own path rules.
    const unsafe = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password, next: "https://attacker.example/" }).toString(),
    });
    expect(unsafe.status).toBe(303);
    expect(unsafe.headers.location).toBe("/aeon/");
  });

  it("revokes every connect grant on DELETE /connect/grant", async () => {
    const username = "hivra";
    const password = "1".repeat(64);
    await request("/connect/grant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body: JSON.stringify({ username, password, destination: "/aeon/" }),
    });
    expect((await request(`/connect/${username}:${password}`)).status).toBe(303);

    // Revocation itself needs the management bearer.
    expect((await request("/connect/grant", { method: "DELETE" })).status).toBe(401);
    const revoked = await request("/connect/grant", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${FIXTURE_TOKEN}` },
    });
    expect(revoked.status).toBe(200);
    expect((await request(`/connect/${username}:${password}`)).status).toBe(401);
    const login = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password, next: "/aeon/" }).toString(),
    });
    expect(login.status).toBe(401);
  });

  it("sends an unauthenticated browser navigation to the sign-in page, keeps a 401 for clients", async () => {
    const navigates = await request("/aeon/", { headers: { Accept: "text/html,application/xhtml+xml" } });
    expect(navigates.status).toBe(303);
    expect(navigates.headers.location).toBe("/login?next=%2Faeon%2F");
    expect(navigates.headers["set-cookie"]).toBeUndefined();
    // A non-browser client keeps the machine-readable refusal.
    const client = await request("/aeon/");
    expect(client.status).toBe(401);
    expect(client.headers.location).toBeUndefined();
  });

  it("serves the sign-in page on GET /login and forwards an already signed-in browser", async () => {
    const page = await request("/login?next=" + encodeURIComponent("/aeon/"));
    expect(page.status).toBe(200);
    expect(page.body).toContain('action="/login"');
    expect(page.body).toContain('name="password"');
    expect(page.headers["content-security-policy"]).toContain("form-action 'self'");
    // Unsafe next values are never echoed into the form or honoured.
    const unsafe = await request("/login?next=" + encodeURIComponent("https://attacker.example/"));
    expect(unsafe.status).toBe(200);
    expect(unsafe.body).not.toContain("attacker.example");

    const cookie = await sessionCookie();
    const signedIn = await request("/login?next=" + encodeURIComponent("/aeon/"), { headers: { Cookie: cookie } });
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.location).toBe("/aeon/");
  });

  it("lets the management bearer set, read and clear the direct sign-in password only", async () => {
    const body = JSON.stringify({ password: "a-direct-signin-password" });
    const headers = { "Content-Type": "application/json" };
    expect((await request("/api/signin-password", { method: "POST", headers, body })).status).toBe(401);
    const cookie = await sessionCookie();
    expect((await request("/api/signin-password", { method: "POST", headers: { ...headers, Cookie: cookie }, body })).status).toBe(401);

    const auth = { ...headers, Authorization: `Bearer ${FIXTURE_TOKEN}` };
    for (const bad of ["short", "has a space", "x".repeat(129)]) {
      const rejected = await request("/api/signin-password", { method: "POST", headers: auth, body: JSON.stringify({ password: bad }) });
      expect(rejected.status).toBe(400);
    }
    const set = await request("/api/signin-password", { method: "POST", headers: auth, body });
    expect(set.status).toBe(200);
    expect(JSON.parse(set.body)).toMatchObject({ ok: true, set: true });
    const status = await request("/api/signin-password", { headers: { Authorization: `Bearer ${FIXTURE_TOKEN}` } });
    expect(JSON.parse(status.body)).toEqual({ set: true });
  });

  it("parses Bearer headers in linear time without ReDoS on long whitespace", async () => {
    const startedAt = Date.now();
    const bad = await request("/api/signin-password", {
      headers: { Authorization: `Bearer${" ".repeat(8_000)}` },
    });
    expect(bad.status).toBe(401);
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    const spaced = await request("/api/signin-password", {
      headers: { Authorization: `Bearer   ${FIXTURE_TOKEN}` },
    });
    expect(spaced.status).toBe(200);
  });

  it("signs a browser in with the owner password, then refuses it after removal", async () => {
    const login = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "a-direct-signin-password", next: "/aeon/" }).toString(),
    });
    expect(login.status).toBe(303);
    expect(login.headers.location).toBe("/aeon/");
    const cookie = login.headers["set-cookie"]?.[0] ?? "";
    expect(cookie).toMatch(new RegExp(`^${AUTH_COOKIE}=[a-f0-9]{64};`));
    const surface = await request("/aeon/", { headers: { Cookie: cookie.split(";")[0] } });
    expect(surface.status).toBe(200);
    expect(surface.body).toBe("fixture surface reached");

    // A wrong password gets the page back at 401; the right one still works after.
    const wrong = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "not-the-password", next: "/aeon/" }).toString(),
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toContain("Wrong password.");
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    const retried = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "a-direct-signin-password", next: "/aeon/" }).toString(),
    });
    expect(retried.status).toBe(303);

    const cleared = await request("/api/signin-password", { method: "DELETE", headers: { Authorization: `Bearer ${FIXTURE_TOKEN}` } });
    expect(cleared.status).toBe(200);
    expect(JSON.parse(cleared.body)).toEqual({ ok: true, set: false });
    const removed = await request("/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "a-direct-signin-password", next: "/aeon/" }).toString(),
    });
    expect(removed.status).toBe(401);
  });

  it("does not expose Agent Zero root extension or Socket.IO aliases on another runtime", async () => {
    const headers = { Authorization: `Bearer ${FIXTURE_TOKEN}` };
    for (const [pathname, method] of [["/extensions/webui/fixture.js", "GET"], ["/socket.io/?EIO=4&transport=polling", "GET"], ["/socket.io/?EIO=4&transport=polling", "POST"]]) {
      expect((await request(pathname, { method, headers })).status).toBe(404);
    }
    const before = upstreamUpgradeCount;
    await expect(upgrade("/socket.io/?EIO=4&transport=websocket", headers)).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(upstreamUpgradeCount).toBe(before);
  });

  // Agent Zero changed its / document from the app shell (v2.2) to a splash
  // bootstrap that installs the real document from /ui/index (v2.15+). The
  // gateway must keep serving the pinned app document on both layouts.
  const A0_APP_DOC = [
    "<!doctype html><html><body>",
    '<script type="module" src="index.js"></script>',
    '<script type="module" src="js/initFw.js"></script>',
    "</body></html>",
  ].join("");
  const A0_SPLASH_DOC =
    '<!doctype html><html><body><script>const APP_DOCUMENT_PATH = "/ui/index"</script></body></html>';

  function a0Upstream(layout: "splash" | "direct", seen: string[]) {
    return http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === "POST" && req.url === "/login") {
        res.writeHead(303, { "Set-Cookie": "session=a0-session", Location: "/" });
        return res.end();
      }
      if (req.method === "GET" && (req.url === "/index.html" || (layout === "direct" && req.url === "/"))) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(A0_APP_DOC);
      }
      if (req.method === "GET" && req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(A0_SPLASH_DOC);
      }
      res.writeHead(404);
      res.end();
    });
  }

  async function agentZeroGateway(layout: "splash" | "direct", seen: string[]) {
    const a0 = a0Upstream(layout, seen);
    trackSockets(a0);
    const a0Port = await listen(a0);
    const a0Gateway = await evaluateGuest({
      HIVRA_AGENT_KIND: "agent-zero",
      AGENT_ZERO_PORT: String(a0Port),
    });
    extraGateways.push(a0Gateway);
    const port = (a0Gateway.address() as AddressInfo).port;
    const signin = await bootstrap("/agent-zero/", FIXTURE_TOKEN, port);
    expect(signin.status).toBe(303);
    const cookie = signin.headers["set-cookie"]![0].split(";")[0];
    return { a0, port, cookie };
  }

  it("serves the pinned Agent Zero document through the newer splash layout", async () => {
    const seen: string[] = [];
    const { a0, port, cookie } = await agentZeroGateway("splash", seen);
    const result = await request("/agent-zero/", { port, headers: { Cookie: cookie } });
    expect(result.status).toBe(200);
    expect(result.body).toContain('src="/index.js"');
    expect(result.body).toContain('src="/js/initFw.js"');
    expect(result.body).not.toContain("APP_DOCUMENT_PATH");
    // The splash at / failed the pinned contract, so the canonical document
    // path was fetched instead.
    expect(seen).toContain("GET /index.html");
    await close(a0);
  });

  it("opens the native Agent Zero sign-in from the bare box URL", async () => {
    const seen: string[] = [];
    const { a0, port } = await agentZeroGateway("direct", seen);
    const entry = await request("/", { port, headers: { Accept: "text/html" } });
    expect(entry.status).toBe(303);
    expect(entry.headers.location).toBe("/agent-zero/");
    const signIn = await request("/agent-zero/", { port, headers: { Accept: "text/html" } });
    expect(signIn.headers.location).toBe("/login?next=%2Fagent-zero%2F");
    const password = "agent-zero-owner-fixture";
    const saved = await request("/api/signin-password", { port, method: "POST",
      headers: { Authorization: `Bearer ${FIXTURE_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ password }) });
    expect(saved.status).toBe(200);
    const accepted = await request("/login", { port, method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password, next: "/agent-zero/" }).toString() });
    expect(accepted.status).toBe(303);
    expect(accepted.headers.location).toBe("/agent-zero/");
    const cookie = accepted.headers["set-cookie"]?.[0]?.split(";")[0];
    if (!cookie) throw new Error("Direct sign-in did not set a cookie");
    const native = await request("/agent-zero/", { port, headers: { Cookie: cookie } });
    expect(native.body).toContain('src="/js/initFw.js"');
    await close(a0);
  });

  it("keeps an Agent Zero runtime login failure from redirecting to the gateway's sign-in again", async () => {
    const upstream = http.createServer((req, res) => {
      if (req.method === "POST") return res.writeHead(401).end();
      return res.writeHead(302, { Location: "/login?next=/" }).end();
    });
    trackSockets(upstream);
    const upstreamPort = await listen(upstream);
    const agentZero = await evaluateGuest({ HIVRA_AGENT_KIND: "agent-zero", AGENT_ZERO_PORT: String(upstreamPort) });
    extraGateways.push(agentZero);
    const port = (agentZero.address() as AddressInfo).port;
    try {
      const native = await request("/agent-zero/", { port, headers: { Authorization: `Bearer ${FIXTURE_TOKEN}` } });
      expect(native.status).toBe(502);
      expect(native.headers.location).toBeUndefined();
    } finally {
      await close(upstream);
    }
  });

  it("still serves the pinned Agent Zero document directly on the older layout", async () => {
    const seen: string[] = [];
    const { a0, port, cookie } = await agentZeroGateway("direct", seen);
    const result = await request("/agent-zero/", { port, headers: { Cookie: cookie } });
    expect(result.status).toBe(200);
    expect(result.body).toContain('src="/index.js"');
    expect(result.body).toContain('src="/js/initFw.js"');
    // The document at / satisfied the contract; no fallback fetch happened.
    expect(seen).not.toContain("GET /index.html");
    await close(a0);
  });

  it("rejects the Agent Zero document when no entry path satisfies the contract", async () => {
    const seen: string[] = [];
    const a0 = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>unrecognized</body></html>");
    });
    trackSockets(a0);
    const a0Port = await listen(a0);
    const a0Gateway = await evaluateGuest({
      HIVRA_AGENT_KIND: "agent-zero",
      AGENT_ZERO_PORT: String(a0Port),
    });
    extraGateways.push(a0Gateway);
    const port = (a0Gateway.address() as AddressInfo).port;
    const signin = await bootstrap("/agent-zero/", FIXTURE_TOKEN, port);
    const cookie = signin.headers["set-cookie"]![0].split(";")[0];
    // Every canonical path is tried before the contract failure is answered.
    const result = await request("/agent-zero/", { port, headers: { Cookie: cookie } });
    expect(result.status).toBe(502);
    expect(result.body).toBe("native entry document unavailable");
    for (const candidate of ["GET /", "GET /index.html", "GET /ui/index"]) {
      expect(seen).toContain(candidate);
    }
    // A document fetch with a browser Accept header gets a retrying page
    // instead: the app may be healthy under an unrecognised layout.
    const page = await request("/agent-zero/", { port, headers: { Cookie: cookie, Accept: "text/html" } });
    expect(page.status).toBe(503);
    expect(page.body).toContain("does not recognise");
    await close(a0);
  });

  it("serves the pinned Agent Zero document from the third entry candidate", async () => {
    const seen: string[] = [];
    const a0 = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === "GET" && req.url === "/ui/index") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(A0_APP_DOC);
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(A0_SPLASH_DOC);
    });
    trackSockets(a0);
    const a0Port = await listen(a0);
    const a0Gateway = await evaluateGuest({
      HIVRA_AGENT_KIND: "agent-zero",
      AGENT_ZERO_PORT: String(a0Port),
    });
    extraGateways.push(a0Gateway);
    const port = (a0Gateway.address() as AddressInfo).port;
    const signin = await bootstrap("/agent-zero/", FIXTURE_TOKEN, port);
    const cookie = signin.headers["set-cookie"]![0].split(";")[0];
    const result = await request("/agent-zero/", { port, headers: { Cookie: cookie } });
    expect(result.status).toBe(200);
    expect(result.body).toContain('src="/index.js"');
    expect(result.body).toContain('src="/js/initFw.js"');
    expect(result.body).not.toContain("APP_DOCUMENT_PATH");
    for (const candidate of ["GET /", "GET /index.html", "GET /ui/index"]) {
      expect(seen).toContain(candidate);
    }
    await close(a0);
  });

  it("answers an agent-app upstream failure as updating, not a dead 502", async () => {
    // No upstream at all: the port is closed, as during an app's own
    // self-update restart (which never writes the managed updater's lock).
    const closed = http.createServer((_req, res) => res.end());
    const deadPort = await listen(closed);
    await close(closed);
    const a0Gateway = await evaluateGuest({
      HIVRA_AGENT_KIND: "agent-zero",
      AGENT_ZERO_PORT: String(deadPort),
    });
    extraGateways.push(a0Gateway);
    const port = (a0Gateway.address() as AddressInfo).port;
    const signin = await bootstrap("/agent-zero/", FIXTURE_TOKEN, port);
    const cookie = signin.headers["set-cookie"]![0].split(";")[0];
    const result = await request("/agent-zero/", { port, headers: { Cookie: cookie, Accept: "text/html" } });
    expect(result.status).toBe(503);
    expect(result.body).toContain("being updated");
    expect(result.headers["retry-after"]).toBe("15");
    const plain = await request("/agent-zero/", { port, headers: { Cookie: cookie } });
    expect(plain.status).toBe(503);
    expect(plain.body).toContain("being updated");
    // The same hold covers every agent-app mount, not just Agent Zero: an
    // Aeon surface whose dashboard port is down answers the same way.
    const aeonGateway = await evaluateGuest({
      HIVRA_AGENT_KIND: "aeon",
      AEON_DASHBOARD_PORT: String(deadPort),
    });
    extraGateways.push(aeonGateway);
    const aeonPort = (aeonGateway.address() as AddressInfo).port;
    const aeonSignin = await bootstrap("/aeon/", FIXTURE_TOKEN, aeonPort);
    const aeonCookie = aeonSignin.headers["set-cookie"]![0].split(";")[0];
    const aeon = await request("/aeon/", { port: aeonPort, headers: { Cookie: aeonCookie, Accept: "text/html" } });
    expect(aeon.status).toBe(503);
    expect(aeon.body).toContain("Aeon is being updated");
  });

  it("redirects a direct hit on the newer bootstrap document path back to the mount root", async () => {
    const seen: string[] = [];
    const { a0, port, cookie } = await agentZeroGateway("splash", seen);
    const result = await request("/agent-zero/ui/index", { port, headers: { Cookie: cookie } });
    expect(result.status).toBe(302);
    expect(result.headers.location).toBe("/agent-zero/");
    // Nothing was forwarded upstream for the redirected request.
    expect(seen.filter((entry) => entry === "GET /ui/index")).toHaveLength(0);
    await close(a0);
  });

  it("requires same-box HTTPS Referer for Aeon re-homing and protects reserved Hivra routes", async () => {
    const seen: string[] = [];
    const aeonUpstream = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ aeon: true, url: req.url }));
    });
    const aeonUpPort = await listen(aeonUpstream);
    try {
      const aeonGateway = await evaluateGuest({
        HIVRA_AGENT_KIND: "aeon",
        AEON_DASHBOARD_PORT: String(aeonUpPort),
      });
      extraGateways.push(aeonGateway);
      const port = (aeonGateway.address() as AddressInfo).port;

      // Cross-origin Referer must NOT hijack /api/meta or /api/strategy to Aeon.
      const metaForeign = await request("/api/meta", { port, headers: { Referer: "https://evil.example/aeon/" } });
      expect(metaForeign.status).toBe(200);
      expect(JSON.parse(metaForeign.body).agentKind).toBe("aeon");
      expect((await request("/api/strategy", { port, headers: { Authorization: `Bearer ${FIXTURE_TOKEN}`, Referer: "https://evil.example/aeon/" } })).status).toBe(404);
      expect(seen).toEqual([]);

      // Same-box HTTPS Referer still re-homes /api/strategy, while keeping /api/meta on the gateway.
      const metaSame = await request("/api/meta", { port, headers: { Referer: `${BOX_ORIGIN}/aeon/` } });
      expect(metaSame.status).toBe(200);
      expect(JSON.parse(metaSame.body).agentKind).toBe("aeon");
      const strat = await request("/api/strategy", { port, headers: { Authorization: `Bearer ${FIXTURE_TOKEN}`, Referer: `${BOX_ORIGIN}/aeon/` } });
      expect(strat.status).toBe(200);
      expect(seen).toEqual(["GET /aeon/api/strategy"]);
    } finally {
      await close(aeonUpstream);
    }
  });

  it("serializes concurrent POST /login bursts with 429 and rejects leading-dash MCP server names", async () => {
    const fresh = await evaluateGuest();
    extraGateways.push(fresh);
    const port = (fresh.address() as AddressInfo).port;
    const first = await request("/login", {
      port,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "hivra", password: "wrong-password-1" }).toString(),
    });
    expect(first.status).toBe(401);
    const [p1, p2] = await Promise.all([
      request("/login", {
        port,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username: "hivra", password: "wrong-password-2" }).toString(),
      }),
      request("/login", {
        port,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username: "hivra", password: "wrong-password-3" }).toString(),
      }),
    ]);
    expect([p1.status, p2.status].sort()).toEqual([401, 429]);

    const badMcp = await request("/api/mcp", {
      port,
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${FIXTURE_TOKEN}` },
      body: JSON.stringify({ name: "-flag", command: "node", args: [] }),
    });
    expect(badMcp.status).toBe(400);
  });
});
