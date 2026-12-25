import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCdpGuardChromiumArgs,
  buildCdpHostResolverRules,
  createCdpNavigationGuardProxy,
  parseCdpConnectTarget,
  type CdpNavigationGuardProxy,
} from "../src/cdp-navigation-guard.js";
import { isBlockedNavigationHostWithOwnAddresses } from "../src/navigation-guard.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function sendRawProxyRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(payload);
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\r\n\r\n")) {
        socket.end();
      }
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

describe("CDP navigation guard args & host-resolver-rules", () => {
  it("builds --host-resolver-rules sinkholing metadata, Docker TLDs, and sibling containers", () => {
    const rules = buildCdpHostResolverRules();
    expect(rules).toContain("MAP 169.254.169.254 ~NOTFOUND");
    expect(rules).toContain("MAP fd00:ec2::254 ~NOTFOUND");
    expect(rules).toContain("MAP metadata.google.internal ~NOTFOUND");
    expect(rules).toContain("MAP *.internal ~NOTFOUND");
    expect(rules).toContain("MAP *.home.arpa ~NOTFOUND");
    expect(rules).toContain("MAP *.bridge ~NOTFOUND");
    expect(rules).toContain("MAP *.lan ~NOTFOUND");
    expect(rules).toContain("MAP *.hermes_net ~NOTFOUND");
    expect(rules).toContain("MAP *.*_net ~NOTFOUND");
    expect(rules).toContain("MAP gateway ~NOTFOUND");
    expect(rules).toContain("MAP *-gateway ~NOTFOUND");
    expect(rules).toContain("MAP warden ~NOTFOUND");
    expect(rules).toContain("MAP *-warden ~NOTFOUND");
    expect(rules).toContain("MAP autoheal ~NOTFOUND");
    expect(rules).toContain("MAP *-browser-sidecar ~NOTFOUND");
    // Must never sinkhole 127.0.0.1 so Chrome can reach the local guard proxy.
    expect(rules).not.toContain("MAP 127.0.0.1");
  });

  it("builds Chromium flags wiring the local guard proxy without bypassing loopback or disabling sandbox", () => {
    const args = buildCdpGuardChromiumArgs(41234);
    expect(args).toContain("--proxy-server=http://127.0.0.1:41234");
    expect(args).toContain("--proxy-bypass-list=<-loopback>");
    expect(args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(args.some((a) => a.startsWith("--host-resolver-rules="))).toBe(true);
    expect(args).not.toContain("--no-sandbox");
    expect(() => buildCdpGuardChromiumArgs(0)).toThrow();
  });

  it("wires the navigation guard into docker/cdp-proxy.mjs", () => {
    const src = readFileSync(join(packageRoot, "docker", "cdp-proxy.mjs"), "utf8");
    expect(src).toContain("createCdpNavigationGuardProxy");
    expect(src).toContain("buildCdpGuardChromiumArgs");
    expect(src).toContain("./dist/cdp-navigation-guard.js");
  });

  it("parses CONNECT targets strictly", () => {
    expect(parseCdpConnectTarget("example.com:443")).toEqual({ host: "example.com", port: 443 });
    expect(parseCdpConnectTarget("[fd00:ec2::254]:443")).toEqual({ host: "fd00:ec2::254", port: 443 });
    expect(parseCdpConnectTarget("bad:port")).toBeNull();
    expect(parseCdpConnectTarget("example.com:0")).toBeNull();
    expect(parseCdpConnectTarget("example.com:70000")).toBeNull();
    expect(parseCdpConnectTarget("")).toBeNull();
  });
});

describe("createCdpNavigationGuardProxy", () => {
  let proxy: CdpNavigationGuardProxy | null = null;
  let upstream: http.Server | null = null;

  afterEach(async () => {
    if (proxy) {
      await proxy.close();
      proxy = null;
    }
    if (upstream) {
      await new Promise<void>((resolve) => upstream!.close(() => resolve()));
      upstream = null;
    }
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:8789/health",
    "http://localhost:9223/json/version",
    "http://[::1]:6080/websockify",
    "http://[::ffff:169.254.169.254]/latest/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://gateway:8080/",
    "http://agent-abc-gateway:8080/",
    "http://warden.hermes_net:7070/keys",
    "http://host.docker.internal:80/",
    "http://2130706433:8789/health",
  ])("rejects HTTP proxy requests to blocked target %s with 403", async (url) => {
    const blocked: Array<{ method: string; host: string; reason: string }> = [];
    proxy = createCdpNavigationGuardProxy({
      onBlocked: (info) => blocked.push(info),
    });
    const { port } = await proxy.listen();
    const raw = await sendRawProxyRequest(
      port,
      `GET ${url} HTTP/1.1\r\nHost: target\r\nConnection: close\r\n\r\n`,
    );
    expect(raw.startsWith("HTTP/1.1 403")).toBe(true);
    expect(blocked.length).toBe(1);
    expect(blocked[0].reason).toBe("blocked_host");
  });

  it.each([
    "169.254.169.254:443",
    "127.0.0.1:9223",
    "localhost:6080",
    "[::1]:8789",
    "[fd00:ec2::254]:443",
    "[::ffff:169.254.169.254]:443",
    "gateway:443",
    "agent-abc-warden:7070",
    "warden.hermes_net:7070",
    "host.docker.internal:443",
    "2130706433:9223",
    "0x7f000001:8789",
  ])("rejects CONNECT tunnels to blocked target %s with 403", async (target) => {
    proxy = createCdpNavigationGuardProxy();
    const { port } = await proxy.listen();
    const raw = await sendRawProxyRequest(
      port,
      `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`,
    );
    expect(raw.startsWith("HTTP/1.1 403 Forbidden")).toBe(true);
  });

  it("blocks DNS rebinding on both HTTP and CONNECT when any resolved IP is blocked", async () => {
    const blocked: Array<{ method: string; host: string; reason: string }> = [];
    proxy = createCdpNavigationGuardProxy({
      lookup: (_host, _opts, cb) => {
        cb(null, [
          { address: "93.184.216.34", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ]);
      },
      onBlocked: (info) => blocked.push(info),
    });
    const { port } = await proxy.listen();

    const httpResp = await sendRawProxyRequest(
      port,
      "GET http://rebind.example.com/latest HTTP/1.1\r\nHost: rebind.example.com\r\nConnection: close\r\n\r\n",
    );
    expect(httpResp.startsWith("HTTP/1.1 403")).toBe(true);

    const connectResp = await sendRawProxyRequest(
      port,
      "CONNECT rebind.example.com:443 HTTP/1.1\r\nHost: rebind.example.com:443\r\n\r\n",
    );
    expect(connectResp.startsWith("HTTP/1.1 403 Forbidden")).toBe(true);
    expect(blocked.map((b) => b.reason)).toEqual(["blocked_dns", "blocked_dns"]);
  });

  it("forwards allowed HTTP requests and CONNECT tunnels cleanly", async () => {
    upstream = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.headers.host}:${req.url}`);
    });
    await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", () => resolve()));
    const upPort = (upstream.address() as net.AddressInfo).port;

    // Allow our synthetic public test hostname to dial the local test upstream.
    proxy = createCdpNavigationGuardProxy({
      isBlockedHost: (host) => host === "169.254.169.254",
      lookup: (_host, opts, cb) => {
        if (typeof opts === "object" && opts?.all) {
          cb(null, [{ address: "127.0.0.1", family: 4 }]);
        } else {
          cb(null, "127.0.0.1", 4);
        }
      },
    });
    const { port } = await proxy.listen();

    const httpResp = await sendRawProxyRequest(
      port,
      `GET http://public.example:${upPort}/hello HTTP/1.1\r\nHost: public.example:${upPort}\r\nConnection: close\r\n\r\n`,
    );
    expect(httpResp).toContain("HTTP/1.1 200 OK");
    expect(httpResp).toContain(`ok:public.example:${upPort}:/hello`);

    const tunnelResp = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write(`CONNECT public.example:${upPort} HTTP/1.1\r\nHost: public.example:${upPort}\r\n\r\n`);
      });
      let buf = "";
      let sentInner = false;
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        buf += chunk;
        if (!sentInner && buf.includes("200 Connection Established\r\n\r\n")) {
          sentInner = true;
          sock.write(`GET /via-tunnel HTTP/1.1\r\nHost: public.example:${upPort}\r\nConnection: close\r\n\r\n`);
        }
      });
      sock.on("end", () => resolve(buf));
      sock.on("error", reject);
    });
    expect(tunnelResp).toContain("HTTP/1.1 200 Connection Established");
    expect(tunnelResp).toContain(`ok:public.example:${upPort}:/via-tunnel`);
  });

  it("blocks IPv4-mapped own interface addresses (preventing CDP/sidecar self-access)", async () => {
    const own = new Set(["172.18.0.5"]);
    proxy = createCdpNavigationGuardProxy({
      isBlockedHost: (h) => isBlockedNavigationHostWithOwnAddresses(h, own),
    });
    const { port } = await proxy.listen();

    const httpResp = await sendRawProxyRequest(
      port,
      "GET http://[::ffff:172.18.0.5]:9224/json/version HTTP/1.1\r\nHost: [::ffff:172.18.0.5]:9224\r\nConnection: close\r\n\r\n",
    );
    expect(httpResp.startsWith("HTTP/1.1 403")).toBe(true);

    const connectResp = await sendRawProxyRequest(
      port,
      "CONNECT [::ffff:ac12:5]:9224 HTTP/1.1\r\nHost: [::ffff:ac12:5]:9224\r\n\r\n",
    );
    expect(connectResp.startsWith("HTTP/1.1 403 Forbidden")).toBe(true);
  });

  it("keeps established CONNECT tunnels alive past connect socketTimeoutMs (WebSockets/SSE)", async () => {
    upstream = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`still-alive:${req.url}`);
    });
    await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", () => resolve()));
    const upPort = (upstream.address() as net.AddressInfo).port;

    proxy = createCdpNavigationGuardProxy({
      socketTimeoutMs: 60,
      isBlockedHost: () => false,
      lookup: (_host, opts, cb) => {
        if (typeof opts === "object" && opts?.all) {
          cb(null, [{ address: "127.0.0.1", family: 4 }]);
        } else {
          cb(null, "127.0.0.1", 4);
        }
      },
    });
    const { port } = await proxy.listen();

    const resp = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write(`CONNECT stream.example:${upPort} HTTP/1.1\r\nHost: stream.example:${upPort}\r\n\r\n`);
      });
      let buf = "";
      let sentAfterIdle = false;
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => {
        buf += chunk;
        if (!sentAfterIdle && buf.includes("200 Connection Established\r\n\r\n")) {
          sentAfterIdle = true;
          // Stay silent longer than socketTimeoutMs (60ms) before sending traffic.
          setTimeout(() => {
            sock.write(`GET /after-idle HTTP/1.1\r\nHost: stream.example:${upPort}\r\nConnection: close\r\n\r\n`);
          }, 120);
        }
      });
      sock.on("end", () => resolve(buf));
      sock.on("error", reject);
    });
    expect(resp).toContain("HTTP/1.1 200 Connection Established");
    expect(resp).toContain("still-alive:/after-idle");
  });
});
