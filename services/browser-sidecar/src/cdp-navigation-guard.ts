// Navigation & egress SSRF guard for browser-sidecar CDP mode
// (`AGENT_CDP_ENABLED=true`).
//
// In Playwright HTTP API mode, `installNavigationRouteGuard` and
// `gotoWithNavigationGuard` enforce `navigation-guard.ts` on every page
// navigation, subresource, redirect, and WebSocket. In default-ON CDP mode,
// the Hermes agent drives a standalone Chrome launched by `docker/cdp-proxy.mjs`,
// which previously had no navigation-guard layer at all.
//
// This module gives CDP Chrome two complementary layers backed by the exact
// same `isBlockedNavigationHost()` policy:
//   1. `--host-resolver-rules` sinkholing cloud metadata names, internal/Docker
//      TLDs, and sibling container hostnames to `~NOTFOUND`.
//   2. A local HTTP + CONNECT proxy bound to `127.0.0.1:0` (`--proxy-server`
//      + `--proxy-bypass-list=<-loopback>`) that inspects every HTTP request
//      and CONNECT tunnel target (including IPv4/IPv6 literals, non-canonical
//      IPv4 forms, redirects, subresources, and WebSockets) and performs
//      connect-time DNS validation to defeat DNS rebinding.

import dns, { type LookupAddress, type LookupAllOptions, type LookupOneOptions } from "node:dns";
import http from "node:http";
import net from "node:net";
import { BLOCKED_SIBLING_SERVICES, isBlockedNavigationHost } from "./navigation-guard.js";

const STRICT_PORT_PATTERN = /^\d{1,5}$/;

const HOP_BY_HOP_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailers",
  "upgrade",
]);

/**
 * Chromium `--host-resolver-rules` value sinkholing metadata endpoints,
 * internal/Docker TLDs, and sibling container names to `~NOTFOUND`.
 *
 * Intentionally excludes `127.0.0.1` so Chrome can still reach the local
 * `--proxy-server=http://127.0.0.1:<port>` guard; `--proxy-bypass-list=<-loopback>`
 * ensures all page traffic to loopback/localhost still goes through the proxy
 * and is rejected with 403.
 */
export function buildCdpHostResolverRules(): string {
  const rules: string[] = [
    "MAP 169.254.169.254 ~NOTFOUND",
    "MAP 169.254.170.2 ~NOTFOUND",
    "MAP fd00:ec2::254 ~NOTFOUND",
    "MAP metadata.google.internal ~NOTFOUND",
    "MAP metadata.tencentyun.com ~NOTFOUND",
    "MAP instance-data ~NOTFOUND",
    "MAP *.internal ~NOTFOUND",
    "MAP *.local ~NOTFOUND",
    "MAP *.localhost ~NOTFOUND",
    "MAP *.docker ~NOTFOUND",
    "MAP *.default ~NOTFOUND",
    "MAP *.home.arpa ~NOTFOUND",
    "MAP *.bridge ~NOTFOUND",
    "MAP *.lan ~NOTFOUND",
    "MAP *.hermes_net ~NOTFOUND",
    "MAP *.*_net ~NOTFOUND",
    "MAP *.*-net ~NOTFOUND",
  ];
  for (const svc of BLOCKED_SIBLING_SERVICES) {
    rules.push(`MAP ${svc} ~NOTFOUND`);
    rules.push(`MAP *-${svc} ~NOTFOUND`);
  }
  return rules.join(", ");
}

/**
 * Chromium launch arguments wiring both the local navigation-guard proxy and
 * `--host-resolver-rules` for CDP Chrome. Never includes `--no-sandbox`.
 */
export function buildCdpGuardChromiumArgs(guardPort: number): string[] {
  if (!Number.isInteger(guardPort) || guardPort < 1 || guardPort > 65535) {
    throw new Error(`invalid CDP navigation guard port: ${guardPort}`);
  }
  return [
    `--proxy-server=http://127.0.0.1:${guardPort}`,
    // `<-loopback>` disables Chromium's implicit loopback bypass so page
    // requests to 127.0.0.1 / localhost / [::1] (e.g. sidecar :8789, noVNC
    // :6080, Chrome CDP :9223) hit the local guard proxy and are rejected.
    "--proxy-bypass-list=<-loopback>",
    `--host-resolver-rules=${buildCdpHostResolverRules()}`,
    // Prevent WebRTC ICE/UDP from bypassing the HTTP proxy.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
}

function canonicalizeHostForGuard(rawHost: string): string | null {
  const trimmed = String(rawHost || "").trim();
  if (!trimmed) return null;
  // Bracket bare IPv6 literals so WHATWG URL parsing handles IPv4 normalization
  // (e.g. decimal `2130706433`, hex `0x7f000001`, octal `0177.0.0.1`, short `127.1`)
  // and canonical IPv6 expansion uniformly.
  const bracketed = trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
  try {
    const parsed = new URL(`http://${bracketed}/`);
    return parsed.hostname;
  } catch {
    return trimmed;
  }
}

export function parseCdpConnectTarget(rawTarget: string | undefined): { host: string; port: number } | null {
  const text = String(rawTarget || "").trim();
  if (!text) return null;
  if (text.startsWith("[")) {
    const closeIdx = text.indexOf("]");
    if (closeIdx < 0) return null;
    const host = text.slice(1, closeIdx);
    const rest = text.slice(closeIdx + 1);
    if (!rest.startsWith(":")) return null;
    const portStr = rest.slice(1);
    if (!STRICT_PORT_PATTERN.test(portStr)) return null;
    const port = Number.parseInt(portStr, 10);
    return port >= 1 && port <= 65535 && host.length > 0 ? { host, port } : null;
  }
  const colonIdx = text.lastIndexOf(":");
  if (colonIdx <= 0 || text.indexOf(":") !== colonIdx) return null;
  const host = text.slice(0, colonIdx);
  const portStr = text.slice(colonIdx + 1);
  if (!STRICT_PORT_PATTERN.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535 && host.length > 0 ? { host, port } : null;
}

export type CdpGuardLookupFn = (
  hostname: string,
  options: LookupOneOptions | LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;

export interface CdpNavigationGuardProxyOptions {
  socketTimeoutMs?: number;
  tunnelIdleTimeoutMs?: number;
  isBlockedHost?: (host: string) => boolean;
  lookup?: CdpGuardLookupFn;
  onBlocked?: (info: { method: string; host: string; port: number; reason: string }) => void;
  onError?: (err: Error) => void;
}

export interface CdpNavigationGuardProxy {
  server: http.Server;
  listen(port?: number, host?: string): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

/**
 * Local HTTP + CONNECT proxy for CDP Chrome enforcing `isBlockedNavigationHost`
 * on every outbound request, CONNECT tunnel, and connect-time DNS resolution.
 */
export function createCdpNavigationGuardProxy(
  options: CdpNavigationGuardProxyOptions = {},
): CdpNavigationGuardProxy {
  const socketTimeoutMs = options.socketTimeoutMs ?? 30_000;
  // Established HTTPS/WebSocket/SSE tunnels in interactive Chrome tabs can stay
  // silent for minutes; 0 disables forced idle tear-down once connected.
  const tunnelIdleTimeoutMs = options.tunnelIdleTimeoutMs ?? 0;
  const isBlockedHost = options.isBlockedHost ?? isBlockedNavigationHost;
  const baseLookup: CdpGuardLookupFn = options.lookup ?? (dns.lookup as unknown as CdpGuardLookupFn);
  const onBlocked = options.onBlocked;
  const onError = options.onError;
  // Dedicated Agent avoids sharing http.globalAgent keep-alive sockets with
  // cdp-proxy.mjs's DevTools forwarding.
  const upstreamAgent = new http.Agent({ keepAlive: false });

  const isTargetBlocked = (rawHost: string): boolean => {
    if (isBlockedHost(rawHost)) return true;
    const canonical = canonicalizeHostForGuard(rawHost);
    if (!canonical) return true;
    return isBlockedHost(canonical);
  };

  // Connect-time DNS validation preventing DNS rebinding to loopback,
  // link-local/IMDS, or the sidecar's own interface addresses.
  const safeLookup: CdpGuardLookupFn = (hostname, opts, callback) => {
    if (isTargetBlocked(hostname)) {
      callback(new Error(`SSRF blocked: ${hostname}`), [], 4);
      return;
    }
    const lookupOpts: LookupAllOptions =
      typeof opts === "object" && opts ? { ...opts, all: true, verbatim: true } : { all: true, verbatim: true };
    baseLookup(hostname, lookupOpts, (err, addresses) => {
      if (err) {
        callback(err, [], 4);
        return;
      }
      const list: LookupAddress[] = Array.isArray(addresses)
        ? addresses
        : typeof addresses === "string" && addresses
          ? [{ address: addresses, family: net.isIP(addresses) === 6 ? 6 : 4 }]
          : [];
      if (list.length === 0) {
        callback(new Error(`DNS lookup returned no addresses for ${hostname}`), [], 4);
        return;
      }
      for (const entry of list) {
        if (isBlockedHost(entry.address)) {
          callback(new Error(`SSRF blocked: ${hostname} resolved to blocked address ${entry.address}`), [], 4);
          return;
        }
      }
      if (typeof opts === "object" && opts && opts.all) {
        callback(null, list);
      } else {
        callback(null, list[0].address, list[0].family);
      }
    });
  };

  const server = http.createServer((req, res) => {
    let targetUrl: URL;
    try {
      targetUrl = new URL(req.url || "");
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("bad proxy request");
      return;
    }
    if (targetUrl.protocol !== "http:") {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("unsupported proxy scheme");
      return;
    }
    const targetPort = targetUrl.port === "" ? 80 : Number(targetUrl.port);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("invalid port");
      return;
    }
    if (isTargetBlocked(targetUrl.hostname)) {
      onBlocked?.({ method: req.method || "GET", host: targetUrl.hostname, port: targetPort, reason: "blocked_host" });
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("blocked destination");
      return;
    }

    const forwardHeaders: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lower = k.toLowerCase();
      if (!HOP_BY_HOP_HEADERS.has(lower) && lower !== "host") {
        forwardHeaders[k] = v;
      }
    }
    forwardHeaders.host = targetUrl.host;

    const connectHost = targetUrl.hostname.replace(/^\[/, "").replace(/\]$/, "");
    const upstream = http.request(
      {
        hostname: connectHost,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method,
        headers: forwardHeaders,
        agent: upstreamAgent,
        lookup: safeLookup as unknown as typeof dns.lookup,
        timeout: socketTimeoutMs,
      },
      (upRes) => {
        upRes.on("error", () => {
          if (!res.destroyed) res.destroy();
        });
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      },
    );

    upstream.on("timeout", () => {
      upstream.destroy(new Error("upstream request timed out"));
    });
    upstream.on("error", (err) => {
      const isBlocked = err.message.startsWith("SSRF blocked:");
      if (isBlocked) {
        onBlocked?.({ method: req.method || "GET", host: targetUrl.hostname, port: targetPort, reason: "blocked_dns" });
      }
      if (!res.headersSent) {
        res.writeHead(isBlocked ? 403 : 502, { "content-type": "text/plain" });
        res.end(isBlocked ? "blocked destination" : `upstream error: ${err.message}`);
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    req.on("aborted", () => upstream.destroy());
    res.on("error", () => upstream.destroy());
    res.on("close", () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  });

  // Do not impose a short server.requestTimeout that aborts slow HTTP uploads
  // or long-lived streams; keep headersTimeout bounded to prevent slowloris.
  server.requestTimeout = 0;
  server.headersTimeout = Math.min(10_000, socketTimeoutMs);

  server.on("connect", (req, clientSocket, head) => {
    let upstream: net.Socket | null = null;
    clientSocket.on("error", () => {
      if (upstream) upstream.destroy();
    });
    const parsed = parseCdpConnectTarget(req.url);
    if (!parsed) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const { host, port } = parsed;
    if (isTargetBlocked(host)) {
      onBlocked?.({ method: "CONNECT", host, port, reason: "blocked_host" });
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    const canonical = canonicalizeHostForGuard(host) || host;
    const connectHost = canonical.replace(/^\[/, "").replace(/\]$/, "");
    let established = false;
    upstream = net.connect(
      { host: connectHost, port, lookup: safeLookup as unknown as typeof dns.lookup },
      () => {
        if (clientSocket.destroyed) {
          upstream?.destroy();
          return;
        }
        established = true;
        // Clear the connect-handshake timeout once tunneled so long-lived
        // wss:// WebSockets, SSE streams, and HTTP/2 connections survive idle periods.
        upstream?.setTimeout(tunnelIdleTimeoutMs);
        if (clientSocket instanceof net.Socket) {
          clientSocket.setTimeout(tunnelIdleTimeoutMs);
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) upstream?.write(head);
        upstream?.pipe(clientSocket);
        clientSocket.pipe(upstream!);
      },
    );

    if (clientSocket instanceof net.Socket) {
      clientSocket.setTimeout(socketTimeoutMs, () => {
        clientSocket.destroy();
        upstream?.destroy();
      });
    }
    upstream.setTimeout(socketTimeoutMs, () => {
      upstream?.destroy();
      clientSocket.destroy();
    });
    upstream.on("error", (err) => {
      if (!established && !clientSocket.destroyed) {
        const isBlocked = err.message.startsWith("SSRF blocked:");
        if (isBlocked) {
          onBlocked?.({ method: "CONNECT", host, port, reason: "blocked_dns" });
        }
        clientSocket.end(
          isBlocked
            ? "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            : "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
      } else {
        clientSocket.destroy();
      }
    });
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream?.destroy());
  });

  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        const onErr = (err: Error) => reject(err);
        server.once("error", onErr);
        server.listen(port, host, () => {
          server.removeListener("error", onErr);
          server.on("error", (err) => onError?.(err));
          const addr = server.address();
          resolve({ host, port: typeof addr === "object" && addr ? addr.port : port });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        upstreamAgent.destroy();
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
    },
  };
}
