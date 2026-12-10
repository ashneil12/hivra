import "server-only";

export const HIVRA_CUSTOM_SERVICES_PROXY_SOURCE = String.raw`#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");

const LISTEN_HOST = process.env.HIVRA_CUSTOM_PROXY_HOST || "127.0.0.1";
const LISTEN_PORT = Number(process.env.HIVRA_CUSTOM_PROXY_PORT || 8080);
const UPSTREAM_HOST = process.env.HIVRA_CHAT_UPSTREAM_HOST || "127.0.0.1";
const UPSTREAM_PORT = Number(process.env.HIVRA_CHAT_UPSTREAM_PORT || 8081);
const MANIFEST_PATH =
  process.env.HIVRA_CUSTOM_MANIFEST_PATH || "/home/bux/.hivra/custom-services/manifest.json";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const TOKEN_RE = /^hsvc_[a-f0-9]{64}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SERVICE_PATH_RE = /^\/services\/([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)(\/.*)?$/;
const OPEN_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const RESERVED_PORTS = new Set([
  6080, 7681, 7682, 8080, 8081, 8642, 8787, 8788, 8789, 9090, 9119, 9120, 9222, 9223, 9224,
]);
const STRIP_SERVICE_HEADER_EXACT = new Set([
  "authorization",
  "x-hivra-service-token",
  "x-hivra-service",
  "cookie",
  "origin",
  "forwarded",
  "x-real-ip",
  "host",
]);

function isReservedPort(port) {
  if (port === LISTEN_PORT || port === UPSTREAM_PORT) return true;
  if (RESERVED_PORTS.has(port)) return true;
  if (port >= 8650 && port <= 8670) return true;
  return false;
}

function shouldStripServiceHeader(lowerName) {
  return (
    STRIP_SERVICE_HEADER_EXACT.has(lowerName) ||
    lowerName.startsWith("x-forwarded-") ||
    lowerName.startsWith("cf-")
  );
}

let cachedIno = -1n;
let cachedMtimeNs = -1n;
let cachedSize = -1n;
let cachedMap = new Map();

function loadServiceMap() {
  let fd = -1;
  try {
    fd = fs.openSync(MANIFEST_PATH, OPEN_NOFOLLOW);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      cachedIno = -1n;
      cachedMtimeNs = -1n;
      cachedSize = -1n;
      cachedMap = new Map();
      return cachedMap;
    }
    if (st.ino === cachedIno && st.mtimeNs === cachedMtimeNs && st.size === cachedSize) {
      return cachedMap;
    }
    const raw = fs.readFileSync(fd, "utf8");
    const parsed = JSON.parse(raw);
    const next = new Map();
    if (parsed && Array.isArray(parsed.services)) {
      for (const entry of parsed.services) {
        if (!entry || typeof entry !== "object") continue;
        const slug = typeof entry.slug === "string" ? entry.slug.trim().toLowerCase() : "";
        const port = Number(entry.port);
        const enabled = entry.enabled === true;
        const tokenSha256 =
          typeof entry.tokenSha256 === "string" ? entry.tokenSha256.trim().toLowerCase() : "";
        if (
          !SLUG_RE.test(slug) ||
          !Number.isInteger(port) ||
          port < 1024 ||
          port > 65535 ||
          isReservedPort(port) ||
          !SHA256_HEX_RE.test(tokenSha256)
        ) {
          continue;
        }
        next.set(slug, {
          slug,
          port,
          enabled,
          tokenHashBuf: Buffer.from(tokenSha256, "hex"),
        });
      }
    }
    cachedIno = st.ino;
    cachedMtimeNs = st.mtimeNs;
    cachedSize = st.size;
    cachedMap = next;
    return cachedMap;
  } catch {
    cachedIno = -1n;
    cachedMtimeNs = -1n;
    cachedSize = -1n;
    cachedMap = new Map();
    return cachedMap;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function extractPresentedToken(headers) {
  const auth = typeof headers.authorization === "string" ? headers.authorization.trim() : "";
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
  if (bearer) return bearer[1];
  const headerToken =
    typeof headers["x-hivra-service-token"] === "string"
      ? headers["x-hivra-service-token"].trim()
      : "";
  return headerToken || "";
}

function hasUnsafePathSegment(pathname) {
  if (pathname.includes("\\")) return true;
  const parts = pathname.split("/");
  for (const part of parts) {
    let decoded;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return true;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return true;
    }
  }
  return false;
}

function matchServiceRoute(rawUrl) {
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const query = qIdx >= 0 ? rawUrl.slice(qIdx) : "";
  if (pathname !== "/services" && !pathname.startsWith("/services/")) {
    return null;
  }
  if (hasUnsafePathSegment(pathname)) {
    return { slug: null, strippedUrl: "/" + query };
  }
  const m = SERVICE_PATH_RE.exec(pathname);
  if (!m) {
    return { slug: null, strippedUrl: "/" + query };
  }
  const slug = m[1];
  const rest = m[2] || "/";
  return { slug, strippedUrl: (rest.startsWith("/") ? rest : "/" + rest) + query };
}

function authenticateService(req, slug) {
  if (!slug) return { ok: false, status: 404, error: "service_not_found" };
  const services = loadServiceMap();
  const entry = services.get(slug);
  if (!entry || !entry.enabled) {
    return { ok: false, status: 404, error: "service_not_found" };
  }
  const presented = extractPresentedToken(req.headers);
  if (!TOKEN_RE.test(presented)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  const presentedHash = crypto.createHash("sha256").update(presented, "utf8").digest();
  if (
    presentedHash.length !== entry.tokenHashBuf.length ||
    !crypto.timingSafeEqual(presentedHash, entry.tokenHashBuf)
  ) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true, entry };
}

function writeJsonError(res, status, error, isServiceRoute) {
  if (res.writableEnded) return;
  if (res.headersSent) {
    try {
      res.destroy();
    } catch {}
    return;
  }
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (isServiceRoute) {
    headers["access-control-allow-origin"] = "*";
  }
  if (status === 401) {
    headers["www-authenticate"] = 'Bearer realm="hivra-custom-service"';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify({ error }));
}

function proxyHttpRequest(req, res, targetHost, targetPort, targetPath, serviceSlug) {
  const isService = Boolean(serviceSlug);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (isService && shouldStripServiceHeader(lower)) continue;
    headers[k] = v;
  }
  if (isService) {
    headers.host = targetHost + ":" + targetPort;
    headers["x-hivra-service"] = serviceSlug;
    headers["x-forwarded-prefix"] = "/services/" + serviceSlug;
  }
  const upstream = http.request(
    {
      host: targetHost,
      port: targetPort,
      method: req.method,
      path: targetPath,
      headers,
    },
    (upRes) => {
      const respHeaders = Object.assign({}, upRes.headers);
      if (isService) {
        respHeaders["access-control-allow-origin"] = "*";
      }
      res.writeHead(upRes.statusCode || 502, respHeaders);
      if (typeof res.flushHeaders === "function") {
        try {
          res.flushHeaders();
        } catch {}
      }
      upRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    writeJsonError(res, isService ? 502 : 503, isService ? "service_unavailable" : "gateway_unavailable", isService);
  });
  res.on("close", () => {
    if (!res.writableEnded) {
      try {
        upstream.destroy();
      } catch {}
    }
  });
  req.on("aborted", () => {
    try {
      upstream.destroy();
    } catch {}
  });
  req.pipe(upstream);
}

function proxyUpgrade(req, socket, head, targetHost, targetPort, targetPath, serviceSlug) {
  const isService = Boolean(serviceSlug);
  let upstreamConnected = false;
  const upstream = net.connect(targetPort, targetHost, () => {
    upstreamConnected = true;
    let raw = req.method + " " + targetPath + " HTTP/1.1\r\n";
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1];
      const lower = name.toLowerCase();
      if (isService && shouldStripServiceHeader(lower)) {
        continue;
      }
      raw += name + ": " + value + "\r\n";
    }
    if (isService) {
      raw += "Host: " + targetHost + ":" + targetPort + "\r\n";
      raw += "X-Hivra-Service: " + serviceSlug + "\r\n";
      raw += "X-Forwarded-Prefix: /services/" + serviceSlug + "\r\n";
    }
    raw += "\r\n";
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => {
    if (!upstreamConnected) {
      try {
        socket.write(
          isService
            ? "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"
            : "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
        );
      } catch {}
    }
    socket.destroy();
  });
  socket.on("error", () => {
    try {
      upstream.destroy();
    } catch {}
  });
}

const server = http.createServer((req, res) => {
  const rawUrl = req.url || "/";
  const match = matchServiceRoute(rawUrl);
  if (match) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "Authorization, X-Hivra-Service-Token, Content-Type",
        "access-control-max-age": "86400",
      });
      res.end();
      return;
    }
    const auth = authenticateService(req, match.slug);
    if (!auth.ok) {
      return writeJsonError(res, auth.status, auth.error, true);
    }
    return proxyHttpRequest(req, res, "127.0.0.1", auth.entry.port, match.strippedUrl, auth.entry.slug);
  }
  return proxyHttpRequest(req, res, UPSTREAM_HOST, UPSTREAM_PORT, rawUrl, null);
});

server.on("upgrade", (req, socket, head) => {
  const rawUrl = req.url || "/";
  const match = matchServiceRoute(rawUrl);
  if (match) {
    const auth = authenticateService(req, match.slug);
    if (!auth.ok) {
      const statusLine =
        auth.status === 401
          ? "HTTP/1.1 401 Unauthorized\r\nCache-Control: no-store\r\nWWW-Authenticate: Bearer realm=\"hivra-custom-service\"\r\nConnection: close\r\n\r\n"
          : "HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
      try {
        socket.write(statusLine);
      } catch {}
      socket.destroy();
      return;
    }
    return proxyUpgrade(req, socket, head, "127.0.0.1", auth.entry.port, match.strippedUrl, auth.entry.slug);
  }
  return proxyUpgrade(req, socket, head, UPSTREAM_HOST, UPSTREAM_PORT, rawUrl, null);
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  process.stdout.write("HIVRA_CUSTOM_SERVICES_PROXY_LISTENING " + LISTEN_HOST + ":" + LISTEN_PORT + "\n");
});
`;
