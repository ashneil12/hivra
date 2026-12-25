// Navigation/SSRF egress guard for CDP-mode Chromium (docker/cdp-proxy.mjs).
//
// In Playwright mode, navigation-guard.ts enforces SSRF blocks via context.route,
// routeWebSocket, and post-goto redirect-chain checks. In default-ON CDP mode
// (AGENT_CDP_ENABLED=true), the agent drives a standalone Chrome over DevTools,
// which bypasses Playwright's route hooks.
//
// This module restores parity with two layers:
//   1. `buildCdpHostResolverRules()` maps cloud metadata, localhost, Docker
//      internal hosts, and sibling container names to ~NOTFOUND inside Chrome's
//      HostResolver (defense-in-depth against non-proxied DNS leaks).
//   2. `createCdpNavigationGuardProxy()` runs a loopback-only HTTP + CONNECT
//      proxy that Chrome is launched against via `--proxy-server` and
//      `--proxy-bypass-list=<-loopback>`. Every HTTP request and CONNECT tunnel
//      is validated against `isBlockedNavigationHost` (both pre-DNS hostname and
//      all resolved DNS IPs), and connects directly to the validated IP to close
//      DNS-rebinding TOCTOU windows.

import { lookup as defaultDnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import http from "node:http";
import net from "node:net";
import {
  DOCKER_INTERNAL_HOSTS,
  isBlockedNavigationHost,
  SIBLING_SERVICE_NAMES,
} from "../navigation-guard.js";

const STRICT_PORT_PATTERN = /^\d{1,5}$/;
const DNS_TIMEOUT_MS = 5_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;

const HOP_BY_HOP_HEADERS = new Set<string>([
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailers",
  "upgrade",
]);

function normalizeHostForIpCheck(raw: string): string {
  let out = raw.trim().toLowerCase();
  if (out.startsWith("[")) out = out.slice(1);
  if (out.endsWith("]")) out = out.slice(0, -1);
  const zoneIdx = out.indexOf("%");
  if (zoneIdx !== -1) out = out.slice(0, zoneIdx);
  while (out.endsWith(".")) out = out.slice(0, -1);
  return out;
}

export function buildCdpHostResolverRules(): string {
  const patterns: string[] = [
    "localhost",
    "*.localhost",
    "metadata.google.internal",
    "metadata.tencentyun.com",
    "instance-data",
    ...DOCKER_INTERNAL_HOSTS,
    "*.internal",
    "*.local",
    "*.hermes_net",
    "*.default",
    "*.bridge",
    "*.docker",
    "*.lan",
    "*.home.arpa",
  ];
  for (const svc of SIBLING_SERVICE_NAMES) {
    patterns.push(svc, `*-${svc}`);
  }
  const ownPrefix = process.env.HERMES_CONTAINER_PREFIX?.trim().toLowerCase();
  if (ownPrefix) {
    patterns.push(ownPrefix, `${ownPrefix}-*`);
  }
  return Array.from(new Set(patterns))
    .map((pattern) => `MAP ${pattern} ~NOTFOUND`)
    .join(", ");
}

export function buildCdpChromeGuardArgs(guardPort: number): string[] {
  if (!Number.isInteger(guardPort) || guardPort < 1 || guardPort > 65535) {
    throw new Error(`invalid CDP guard proxy port: ${guardPort}`);
  }
  return [
    `--proxy-server=http://127.0.0.1:${guardPort}`,
    "--proxy-bypass-list=<-loopback>",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--host-resolver-rules=${buildCdpHostResolverRules()}`,
  ];
}

function parseConnectTarget(rawTarget: string | undefined): { host: string; port: number } | null {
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
    return port >= 1 && port <= 65535 ? { host, port } : null;
  }
  const colonIdx = text.lastIndexOf(":");
  if (colonIdx <= 0 || text.indexOf(":") !== colonIdx) return null;
  const host = text.slice(0, colonIdx);
  const portStr = text.slice(colonIdx + 1);
  if (!STRICT_PORT_PATTERN.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535 ? { host, port } : null;
}

export interface CdpGuardProxyOptions {
  dnsLookup?: (hostname: string) => Promise<LookupAddress[]>;
  socketTimeoutMs?: number;
  isBlockedHost?: (hostname: string) => boolean;
  onDecision?: (decision: {
    method: string;
    host: string;
    port: number;
    allowed: boolean;
    reason: string | null;
  }) => void;
}

export interface CdpNavigationGuardProxy {
  server: http.Server;
  listen(port?: number, host?: string): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export function createCdpNavigationGuardProxy(
  options: CdpGuardProxyOptions = {},
): CdpNavigationGuardProxy {
  const socketTimeoutMs = options.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS;
  const checkBlocked = options.isBlockedHost ?? isBlockedNavigationHost;
  const resolveDns =
    options.dnsLookup ??
    ((hostname: string) => defaultDnsLookup(hostname, { all: true }));

  async function resolveAllowedTarget(
    rawHost: string,
  ): Promise<{ allowed: true; addresses: LookupAddress[] } | { allowed: false; reason: string }> {
    if (checkBlocked(rawHost)) {
      return { allowed: false, reason: "blocked_host" };
    }
    const clean = normalizeHostForIpCheck(rawHost);
    if (!clean) return { allowed: false, reason: "empty_host" };
    const ipFamily = net.isIP(clean);
    if (ipFamily === 4 || ipFamily === 6) {
      return { allowed: true, addresses: [{ address: clean, family: ipFamily }] };
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const records = await Promise.race([
        resolveDns(clean),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("DNS lookup timed out")), DNS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (!records || records.length === 0) {
        return { allowed: false, reason: "dns_empty" };
      }
      for (const rec of records) {
        if (!rec?.address || checkBlocked(rec.address)) {
          return { allowed: false, reason: "resolved_to_blocked_ip" };
        }
      }
      return { allowed: true, addresses: records };
    } catch {
      return { allowed: false, reason: "dns_error" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function makePinnedLookup(addresses: LookupAddress[]) {
    return (
      _hostname: string,
      opts: unknown,
      cb?: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
    ) => {
      const callback = typeof opts === "function"
        ? (opts as (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void)
        : cb;
      if (!callback) return;
      const wantAll = typeof opts === "object" && opts !== null && Boolean((opts as { all?: boolean }).all);
      if (wantAll) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    };
  }

  const server = http.createServer((req, res) => {
    let clientClosed = false;
    let upstream: http.ClientRequest | null = null;
    const abortUpstream = () => {
      clientClosed = true;
      if (upstream) upstream.destroy();
    };
    req.on("aborted", abortUpstream);
    req.on("error", abortUpstream);
    res.on("error", abortUpstream);
    res.on("close", () => {
      if (!res.writableEnded) abortUpstream();
    });

    void (async () => {
      try {
        let targetUrl: URL;
        try {
          targetUrl = new URL(req.url || "");
        } catch {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(400, { "content-type": "text/plain" });
            res.end("invalid proxy request URL");
          }
          return;
        }
        if (targetUrl.protocol !== "http:") {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(400, { "content-type": "text/plain" });
            res.end("unsupported proxy scheme");
          }
          return;
        }
        const targetPort = targetUrl.port === "" ? 80 : Number(targetUrl.port);
        if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(400, { "content-type": "text/plain" });
            res.end("invalid port");
          }
          return;
        }

        const decision = await resolveAllowedTarget(targetUrl.hostname);
        if (clientClosed || req.destroyed || res.destroyed) return;
        options.onDecision?.({
          method: req.method || "GET",
          host: targetUrl.hostname,
          port: targetPort,
          allowed: decision.allowed,
          reason: decision.allowed ? null : decision.reason,
        });
        if (!decision.allowed) {
          const status = decision.reason === "dns_error" || decision.reason === "dns_empty" ? 502 : 403;
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(status, { "content-type": "text/plain" });
            res.end(status === 403 ? "blocked destination" : "upstream resolution failed");
          }
          return;
        }

        const dynamicHopByHop = new Set<string>(HOP_BY_HOP_HEADERS);
        const connHeader = req.headers?.connection;
        const connValues = Array.isArray(connHeader) ? connHeader : connHeader ? [connHeader] : [];
        for (const raw of connValues) {
          for (const token of raw.split(",")) {
            const trimmed = token.trim().toLowerCase();
            if (trimmed) dynamicHopByHop.add(trimmed);
          }
        }
        const forwardHeaders: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(req.headers || {})) {
          const lower = k.toLowerCase();
          if (!dynamicHopByHop.has(lower) && lower !== "host" && v !== undefined) {
            forwardHeaders[k] = v;
          }
        }
        forwardHeaders.host = targetUrl.host;

        upstream = http.request(
          {
            hostname: normalizeHostForIpCheck(targetUrl.hostname),
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: req.method,
            headers: forwardHeaders,
            lookup: makePinnedLookup(decision.addresses) as never,
            timeout: socketTimeoutMs,
          },
          (upRes) => {
            upRes.on("error", () => {
              if (!res.destroyed) res.destroy();
            });
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(upRes.statusCode || 502, upRes.headers);
              upRes.pipe(res);
            } else {
              upRes.destroy();
            }
          },
        );

        upstream.on("timeout", () => {
          upstream?.destroy(new Error("upstream request timed out"));
        });
        upstream.on("error", () => {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(502, { "content-type": "text/plain" });
            res.end("upstream error");
          } else if (!res.destroyed) {
            res.destroy();
          }
        });
        req.pipe(upstream);
      } catch {
        if (!res.headersSent && !res.destroyed) {
          try {
            res.writeHead(502, { "content-type": "text/plain" });
            res.end("proxy error");
          } catch {
            res.destroy();
          }
        } else if (!res.destroyed) {
          res.destroy();
        }
      }
    })();
  });

  server.requestTimeout = socketTimeoutMs;
  server.headersTimeout = Math.min(10_000, socketTimeoutMs);

  server.on("connect", (req, clientSocket, head) => {
    let clientClosed = false;
    let established = false;
    let upstream: net.Socket | null = null;
    const onClientEnd = () => {
      clientClosed = true;
      if (upstream) upstream.destroy();
    };
    clientSocket.on("error", onClientEnd);
    clientSocket.on("close", onClientEnd);

    void (async () => {
      try {
        const parsed = parseConnectTarget(req.url);
        if (!parsed) {
          if (!clientSocket.destroyed) {
            clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          }
          return;
        }
        const { host, port } = parsed;
        const decision = await resolveAllowedTarget(host);
        if (clientClosed || clientSocket.destroyed) return;
        options.onDecision?.({
          method: "CONNECT",
          host,
          port,
          allowed: decision.allowed,
          reason: decision.allowed ? null : decision.reason,
        });
        if (!decision.allowed) {
          const statusLine =
            decision.reason === "dns_error" || decision.reason === "dns_empty"
              ? "HTTP/1.1 502 Bad Gateway"
              : "HTTP/1.1 403 Forbidden";
          const body = statusLine.includes("403") ? "blocked destination\r\n" : "upstream resolution failed\r\n";
          if (!clientSocket.destroyed) {
            clientSocket.end(
              `${statusLine}\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
            );
          }
          return;
        }

        const cleanHost = normalizeHostForIpCheck(host);
        upstream = net.connect(
          {
            host: cleanHost,
            port,
            lookup: makePinnedLookup(decision.addresses) as never,
            autoSelectFamily: true,
          },
          () => {
            if (clientClosed || clientSocket.destroyed) {
              upstream?.destroy();
              return;
            }
            established = true;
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
        upstream.on("error", () => {
          if (clientSocket.destroyed) return;
          if (!established) {
            clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          } else {
            clientSocket.destroy();
          }
        });
        upstream.on("close", () => clientSocket.destroy());
      } catch {
        upstream?.destroy();
        if (!clientSocket.destroyed) {
          if (!established) {
            try {
              clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            } catch {
              clientSocket.destroy();
            }
          } else {
            clientSocket.destroy();
          }
        }
      }
    })();
  });

  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        const onErr = (err: Error) => reject(err);
        server.once("error", onErr);
        server.listen(port, host, () => {
          server.removeListener("error", onErr);
          const addr = server.address();
          resolve({ host, port: typeof addr === "object" && addr ? addr.port : port });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
    },
  };
}
