import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCdpChromeGuardArgs,
  buildCdpHostResolverRules,
  createCdpNavigationGuardProxy,
  type CdpNavigationGuardProxy,
} from "../src/browser/cdp-navigation-guard.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function httpViaProxy(proxyPort: number, targetUrl: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode || 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function connectViaProxy(proxyPort: number, authority: string): Promise<{ statusLine: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, "127.0.0.1", () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        sock.off("data", onData);
        const statusLine = buf.slice(0, buf.indexOf("\r\n"));
        resolve({ statusLine, socket: sock });
      }
    };
    sock.on("data", onData);
    sock.on("error", reject);
  });
}

describe("CDP-mode Chrome navigation guard args", () => {
  it("forces loopback through the guard proxy and maps metadata & sibling names to ~NOTFOUND", () => {
    const prev = process.env.HERMES_CONTAINER_PREFIX;
    process.env.HERMES_CONTAINER_PREFIX = "box-42";
    try {
      const args = buildCdpChromeGuardArgs(41234);
      expect(args).toContain("--proxy-server=http://127.0.0.1:41234");
      expect(args).toContain("--proxy-bypass-list=<-loopback>");
      expect(args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
      const resolverFlag = args.find((a) => a.startsWith("--host-resolver-rules="));
      expect(resolverFlag).toBeDefined();
      for (const rule of [
        "MAP metadata.google.internal ~NOTFOUND",
        "MAP host.docker.internal ~NOTFOUND",
        "MAP gateway.docker.internal ~NOTFOUND",
        "MAP gateway ~NOTFOUND",
        "MAP *-gateway ~NOTFOUND",
        "MAP warden ~NOTFOUND",
        "MAP *-warden ~NOTFOUND",
        "MAP *.hermes_net ~NOTFOUND",
        "MAP *.internal ~NOTFOUND",
        "MAP *.localhost ~NOTFOUND",
        "MAP box-42 ~NOTFOUND",
        "MAP box-42-* ~NOTFOUND",
      ]) {
        expect(resolverFlag).toContain(rule);
      }
      expect(() => buildCdpChromeGuardArgs(0)).toThrow(/invalid CDP guard proxy port/);
    } finally {
      if (prev === undefined) delete process.env.HERMES_CONTAINER_PREFIX;
      else process.env.HERMES_CONTAINER_PREFIX = prev;
    }
  });

  it("wires the navigation guard proxy and Chrome guard args into docker/cdp-proxy.mjs", () => {
    const src = readFileSync(join(packageRoot, "docker", "cdp-proxy.mjs"), "utf8");
    expect(src).toContain('from "./dist/browser/cdp-navigation-guard.js"');
    expect(src).toContain("createCdpNavigationGuardProxy");
    expect(src).toContain("...buildCdpChromeGuardArgs(guardProxyPort)");
  });

  it("builds deduplicated host resolver rules", () => {
    const rules = buildCdpHostResolverRules().split(", ");
    expect(new Set(rules).size).toBe(rules.length);
  });
});

describe("createCdpNavigationGuardProxy", () => {
  const openProxies: CdpNavigationGuardProxy[] = [];
  const openServers: http.Server[] = [];

  afterEach(async () => {
    for (const p of openProxies.splice(0)) await p.close();
    for (const s of openServers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://127.0.0.1:9223/json/version",
    "http://[::1]:8789/health",
    "http://[::ffff:127.0.0.1]:8789/health",
    "http://gateway:8642/",
    "http://agent-inst-123-gateway:8642/",
    "http://agent-inst-123-gateway.hermes_net:8642/",
    "http://warden.hermes_net:7070/keys",
    "http://host.docker.internal:80/",
    "http://gateway.docker.internal:80/",
    "http://metadata.google.internal/computeMetadata/v1/",
  ])("blocks HTTP proxy requests to %s with 403", async (targetUrl) => {
    const proxy = createCdpNavigationGuardProxy();
    openProxies.push(proxy);
    const { port } = await proxy.listen(0, "127.0.0.1");

    const res = await httpViaProxy(port, targetUrl);
    expect(res.status).toBe(403);
    expect(res.body).toContain("blocked destination");
  });

  it.each([
    "169.254.169.254:80",
    "[fd00:ec2::254]:80",
    "127.0.0.1:9223",
    "[::1]:6080",
    "gateway:8642",
    "agent-inst-123-gateway:8642",
    "agent-inst-123-gateway.hermes_net:8642",
    "host.docker.internal:443",
    "metadata.google.internal:80",
  ])("blocks CONNECT tunnels to %s with 403", async (authority) => {
    const proxy = createCdpNavigationGuardProxy();
    openProxies.push(proxy);
    const { port } = await proxy.listen(0, "127.0.0.1");

    const { statusLine, socket } = await connectViaProxy(port, authority);
    socket.destroy();
    expect(statusLine).toBe("HTTP/1.1 403 Forbidden");
  });

  it("blocks DNS rebinding when a public domain resolves to metadata or loopback", async () => {
    const proxy = createCdpNavigationGuardProxy({
      dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }],
    });
    openProxies.push(proxy);
    const { port } = await proxy.listen(0, "127.0.0.1");

    const httpRes = await httpViaProxy(port, "http://rebind.example.com/latest/meta-data/");
    expect(httpRes.status).toBe(403);

    const { statusLine, socket } = await connectViaProxy(port, "rebind.example.com:443");
    socket.destroy();
    expect(statusLine).toBe("HTTP/1.1 403 Forbidden");
  });

  it("forwards allowed destinations using the pinned DNS result without a second lookup", async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.headers.host}`);
    });
    openServers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    let dnsCalls = 0;
    const proxy = createCdpNavigationGuardProxy({
      // Allow 127.0.0.1 ONLY in this test fixture so the proxy can reach our local test server,
      // while still enforcing the real host check for every blocked host.
      isBlockedHost: (host) => host !== "127.0.0.1" && host !== "allowed.example.com",
      dnsLookup: async () => {
        dnsCalls += 1;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    });
    openProxies.push(proxy);
    const { port } = await proxy.listen(0, "127.0.0.1");

    const res = await httpViaProxy(port, `http://allowed.example.com:${upstreamPort}/hello`);
    expect(res.status).toBe(200);
    expect(res.body).toBe(`ok:allowed.example.com:${upstreamPort}`);
    expect(dnsCalls).toBe(1);

    const { statusLine, socket } = await connectViaProxy(port, `allowed.example.com:${upstreamPort}`);
    expect(statusLine).toBe("HTTP/1.1 200 Connection Established");
    const tunneled = await new Promise<string>((resolve, reject) => {
      let data = "";
      socket.on("data", (c) => {
        data += c.toString("utf8");
        if (data.includes(`ok:allowed.example.com:${upstreamPort}`)) resolve(data);
      });
      socket.on("error", reject);
      socket.write(`GET /tunnel HTTP/1.1\r\nHost: allowed.example.com:${upstreamPort}\r\nConnection: close\r\n\r\n`);
    });
    socket.destroy();
    expect(tunneled).toContain(`ok:allowed.example.com:${upstreamPort}`);
    expect(dnsCalls).toBe(2);
  });

  it("strips RFC 9110 Connection-nominated hop-by-hop headers and survives throwing callbacks without crashing", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    const upstream = http.createServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    openServers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    const proxy = createCdpNavigationGuardProxy({
      isBlockedHost: (host) => host !== "127.0.0.1" && host !== "allowed.example.com",
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    openProxies.push(proxy);
    const { port } = await proxy.listen(0, "127.0.0.1");

    const res = await new Promise<{ status: number }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "GET",
          path: `http://allowed.example.com:${upstreamPort}/hop`,
          headers: {
            connection: "keep-alive, x-secret-hop",
            "x-secret-hop": "must-not-forward",
            "x-keep-me": "yes",
          },
        },
        (r) => {
          r.resume();
          r.on("end", () => resolve({ status: r.statusCode || 0 }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(res.status).toBe(200);
    expect(seenHeaders["x-secret-hop"]).toBeUndefined();
    expect(seenHeaders["x-keep-me"]).toBe("yes");

    const throwingProxy = createCdpNavigationGuardProxy({
      onDecision: () => {
        throw new Error("boom");
      },
    });
    openProxies.push(throwingProxy);
    const { port: throwingPort } = await throwingProxy.listen(0, "127.0.0.1");
    const errRes = await httpViaProxy(throwingPort, "http://169.254.169.254/");
    expect(errRes.status).toBe(502);
  });
});
