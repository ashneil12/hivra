import dns from "node:dns";
import http from "node:http";
import net from "node:net";

export const DEFAULT_AGENT_EGRESS_ALLOWLIST = [
  "github.com",
  "*.github.com",
  "api.github.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "api.openai.com",
  "api.anthropic.com",
];

const STRICT_PORT_PATTERN = /^\d{1,5}$/;

function normalizeHostForAddressCheck(rawHost) {
  let clean = String(rawHost || "").trim().toLowerCase();
  while (clean.endsWith(".")) clean = clean.slice(0, -1);
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx !== -1 && clean.includes(":")) {
    clean = clean.slice(0, zoneIdx);
  }
  while (clean.endsWith(".")) clean = clean.slice(0, -1);
  return clean;
}

export function isDomainAllowed(hostname, allowedDomains) {
  let clean = String(hostname || "").trim().toLowerCase();
  if (clean.includes("%") || clean.endsWith("..")) return false;
  if (clean.startsWith("[") && clean.endsWith("]")) clean = clean.slice(1, -1);
  if (clean.endsWith(".")) clean = clean.slice(0, -1);
  if (!clean) return false;
  for (const rawPattern of allowedDomains) {
    const pattern = String(rawPattern || "").trim().toLowerCase();
    if (!pattern || pattern === "*.") continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (!suffix) continue;
      if (clean === suffix || clean.endsWith(`.${suffix}`)) return true;
    } else if (clean === pattern) {
      return true;
    }
  }
  return false;
}

function isReservedIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(ip) {
  let addr = ip.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (addr.includes(".") && lastColon >= 0) {
    const v4Part = addr.slice(lastColon + 1);
    const octets = v4Part.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${h1}:${h2}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const full = [...left, ...Array(missing).fill("0"), ...right];
  const nums = full.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? Number.parseInt(h, 16) : -1));
  return nums.some((n) => n < 0) ? null : nums;
}

export function isReservedOrPrivateAddress(host) {
  const clean = normalizeHostForAddressCheck(host);
  if (!clean || clean === "localhost" || clean === "ip6-localhost" || clean.endsWith(".localhost")) return true;
  const family = net.isIP(clean);
  if (family === 4) return isReservedIpv4(clean);
  if (family === 0 && /^[0-9a-fx.]+$/i.test(clean)) {
    try {
      const canonical = new URL(`http://${clean}`).hostname;
      if (net.isIP(canonical) === 4) return isReservedIpv4(canonical);
    } catch {
      return true;
    }
  }
  if (family === 6) {
    const h = expandIpv6(clean);
    if (!h) return true;
    const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (allZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true; // :: and ::1
    if (allZeroPrefix && (h[5] === 0xffff || h[5] === 0)) {
      const v4 = `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
      if (isReservedIpv4(v4)) return true;
    }
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // 64:ff9b:1::/48 local NAT64
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const v4 = `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
      if (isReservedIpv4(v4)) return true;
    }
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      const v4 = `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
      if (isReservedIpv4(v4)) return true; // IPv4-translated ::ffff:0:0/96
    }
    if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo 2001:0000::/32 (RFC 4380)
    if (h[0] === 0x2002) return true; // 6to4 2002::/16
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard 100::/64
    if ((h[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((h[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((h[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
    if ((h[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
    return false;
  }
  return false;
}

function parseConnectTarget(rawTarget) {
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

export function createEgressAllowlistProxy({
  allowedDomains = DEFAULT_AGENT_EGRESS_ALLOWLIST,
  allowedConnectPorts = [443],
  allowedHttpPorts = [80],
  allowLoopbackForTests = false,
  socketTimeoutMs = 30_000,
  onEvent = null,
} = {}) {
  const allowedPortSet = new Set(allowedConnectPorts);
  const allowedHttpPortSet = new Set(allowedHttpPorts);

  const checkTarget = (host) => {
    if (!allowLoopbackForTests && isReservedOrPrivateAddress(host)) {
      return { allowed: false, reason: "private_or_reserved_blocked" };
    }
    if (!isDomainAllowed(host, allowedDomains)) {
      return { allowed: false, reason: "domain_not_in_allowlist" };
    }
    return { allowed: true, reason: null };
  };

  // Connect-time DNS lookup preventing DNS rebinding to internal/metadata IPs.
  const safeLookup = (hostname, options, callback) => {
    const opts = typeof options === "object" && options ? { ...options, all: true } : { all: true };
    dns.lookup(hostname, opts, (err, addresses) => {
      if (err) {
        callback(err, "", 4);
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: 4 }];
      if (!allowLoopbackForTests) {
        for (const entry of list) {
          if (isReservedOrPrivateAddress(entry.address)) {
            callback(new Error(`SSRF blocked: ${hostname} resolved to reserved address ${entry.address}`), "", 4);
            return;
          }
        }
      }
      if (list.length === 0) {
        callback(new Error(`DNS lookup returned no addresses for ${hostname}`), "", 4);
        return;
      }
      if (typeof options === "object" && options && options.all) {
        callback(null, list);
      } else {
        callback(null, list[0].address, list[0].family);
      }
    });
  };

  const server = http.createServer((req, res) => {
    let targetUrl;
    try {
      targetUrl = new URL(req.url || "");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad proxy request URL.");
      return;
    }

    if (targetUrl.protocol !== "http:") {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Only http:// proxy requests or HTTPS CONNECT tunnels are supported.");
      return;
    }

    const targetPort = targetUrl.port === "" ? 80 : Number(targetUrl.port);
    const portAllowed =
      Number.isInteger(targetPort) &&
      targetPort >= 1 &&
      targetPort <= 65535 &&
      (allowLoopbackForTests || allowedHttpPortSet.has(targetPort));
    const decision = !portAllowed
      ? { allowed: false, reason: "port_not_allowed" }
      : checkTarget(targetUrl.hostname);
    if (onEvent) {
      onEvent({ method: req.method, host: targetUrl.hostname, port: targetPort, ...decision });
    }
    if (!decision.allowed) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(`Egress denied: ${targetUrl.hostname} (${decision.reason})`);
      return;
    }

    const hopByHop = new Set([
      "proxy-authorization",
      "proxy-connection",
      "connection",
      "keep-alive",
      "te",
      "trailers",
      "upgrade",
    ]);
    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lower = k.toLowerCase();
      if (!hopByHop.has(lower) && lower !== "host") forwardHeaders[k] = v;
    }
    forwardHeaders.host = targetUrl.host;

    const upstream = http.request(
      {
        hostname: targetUrl.hostname,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method,
        headers: forwardHeaders,
        lookup: safeLookup,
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
      upstream.destroy(new Error("Upstream request timed out."));
    });
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end(`Upstream error: ${err.message}`);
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

  server.requestTimeout = socketTimeoutMs;
  server.headersTimeout = Math.min(10_000, socketTimeoutMs);

  server.on("connect", (req, clientSocket, head) => {
    let upstream = null;
    clientSocket.on("error", () => { if (upstream) upstream.destroy(); });
    const parsed = parseConnectTarget(req.url);
    if (!parsed) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const { host, port } = parsed;
    const decision = !allowedPortSet.has(port)
      ? { allowed: false, reason: "port_not_allowed" }
      : checkTarget(host);
    if (onEvent) {
      onEvent({ method: "CONNECT", host, port, ...decision });
    }
    if (!decision.allowed) {
      clientSocket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nEgress denied: ${host}\r\n`);
      clientSocket.destroy();
      return;
    }

    upstream = net.connect({ host, port, lookup: safeLookup }, () => {
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    clientSocket.setTimeout(socketTimeoutMs, () => {
      clientSocket.destroy();
      upstream.destroy();
    });
    upstream.setTimeout(socketTimeoutMs, () => {
      upstream.destroy();
      clientSocket.destroy();
    });
    upstream.on("error", () => clientSocket.destroy());
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
  });

  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        const onErr = (err) => reject(err);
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
