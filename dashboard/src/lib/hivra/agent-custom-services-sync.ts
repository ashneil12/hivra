import "server-only";

import {
  buildGuestCustomServicesManifestJson,
  CUSTOM_SERVICE_MAX_PORT,
  CUSTOM_SERVICE_MIN_PORT,
  CUSTOM_SERVICE_RESERVED_SLUGS,
  CUSTOM_SERVICE_SLUG_REGEX,
  HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
  isReservedCustomServicePort,
  normalizeCustomServiceWorkingDir,
  type PublicCustomService,
  type RuntimeCustomService,
} from "@/lib/custom-services";
import type { CustomServiceScaffoldFile } from "@/lib/services/custom-services-sync";

const RESTART_NONCE_RE = /^[A-Za-z0-9._-]{1,64}$/;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function systemdExecQuote(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error("Systemd command contains invalid control characters.");
  }
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")
    .replace(/\$/g, () => "$$");
  return `"${escaped}"`;
}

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

export interface HivraAgentCustomServicesSyncInput {
  services: readonly RuntimeCustomService[];
  scaffold?: CustomServiceScaffoldFile;
}

const GUEST_ATOMIC_WRITER_NODE = String.raw`
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const modeArg = process.argv[2] || "apply";
const HOME_ROOT = "/home/bux";
const MANIFEST_PATH = "/home/bux/.hivra/custom-services/manifest.json";
const BACKUP_PATH = "/home/bux/.hivra/custom-services/.manifest.json.bak";
const OPEN_READ_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

function assertSafeUnderHome(targetPath) {
  const normalized = path.posix.normalize(targetPath);
  if (normalized !== HOME_ROOT && !normalized.startsWith(HOME_ROOT + "/")) {
    throw new Error("path outside /home/bux: " + targetPath);
  }
  const rel = path.posix.relative(HOME_ROOT, normalized);
  const parts = rel ? rel.split("/") : [];
  let cur = HOME_ROOT;
  for (const part of parts) {
    cur = path.posix.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error("refusing symlink in path: " + cur);
      }
    } catch (err) {
      if (err && err.code === "ENOENT") break;
      throw err;
    }
  }
  return normalized;
}

function readRegularIfExists(targetPath) {
  const safePath = assertSafeUnderHome(targetPath);
  let fd = -1;
  try {
    fd = fs.openSync(safePath, OPEN_READ_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("refusing non-regular file: " + safePath);
    return fs.readFileSync(fd, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function atomicWrite(targetPath, content, mode, exclusiveCreate) {
  const safePath = assertSafeUnderHome(targetPath);
  fs.mkdirSync(path.posix.dirname(safePath), { recursive: true, mode: 0o750 });
  if (exclusiveCreate) {
    try {
      fs.lstatSync(safePath);
      return "skipped_existing";
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  } else {
    try {
      const st = fs.lstatSync(safePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error("refusing unsafe target: " + safePath);
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  }
  const tmpPath = safePath + ".tmp." + crypto.randomBytes(8).toString("hex");
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(tmpPath, flags, mode);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, safePath);
  return "created";
}

if (modeArg === "rollback") {
  const prev = readRegularIfExists(BACKUP_PATH);
  if (prev !== null) {
    atomicWrite(MANIFEST_PATH, prev, 0o600, false);
    try { fs.unlinkSync(assertSafeUnderHome(BACKUP_PATH)); } catch {}
  } else {
    try { fs.unlinkSync(assertSafeUnderHome(MANIFEST_PATH)); } catch {}
  }
  process.exit(0);
}

if (modeArg === "cleanup-backup") {
  try { fs.unlinkSync(assertSafeUnderHome(BACKUP_PATH)); } catch {}
  process.exit(0);
}

const spec = JSON.parse(Buffer.from(fs.readFileSync(0, "utf8").trim(), "base64").toString("utf8"));
const existingManifest = readRegularIfExists(MANIFEST_PATH);
if (existingManifest !== null) {
  atomicWrite(BACKUP_PATH, existingManifest, 0o600, false);
} else {
  try { fs.unlinkSync(assertSafeUnderHome(BACKUP_PATH)); } catch {}
}

atomicWrite(MANIFEST_PATH, spec.manifestJson, 0o600, false);

for (const dir of spec.ensureDirs || []) {
  const safeDir = assertSafeUnderHome(dir);
  fs.mkdirSync(safeDir, { recursive: true, mode: 0o750 });
}

if (spec.scaffold) {
  const status = atomicWrite(
    path.posix.join(spec.scaffold.workingDir, spec.scaffold.filename),
    spec.scaffold.content,
    0o755,
    true,
  );
  process.stdout.write("STARTER_SCAFFOLDED=" + status + "\n");
}
`;

function buildServiceUnitFile(service: RuntimeCustomService, workingDir: string): string {
  const nonce = service.restartNonce ?? "0";
  if (!RESTART_NONCE_RE.test(nonce)) {
    throw new Error("Invalid custom service restart nonce.");
  }
  if (!service.startCommand || /[\0\r\n]/.test(service.startCommand)) {
    throw new Error("Invalid custom service start command.");
  }
  const dataDir = `${workingDir}/data`;
  const lines = [
    "[Unit]",
    `Description=Hivra custom service (${service.slug})`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `# restart-nonce: ${nonce}`,
    "Type=simple",
    "User=bux",
    "Group=bux",
    "NoNewPrivileges=yes",
    `WorkingDirectory=${workingDir}`,
    "Environment=HOME=/home/bux",
    "Environment=HOST=127.0.0.1",
    `Environment=PORT=${service.port}`,
    `Environment=HIVRA_SERVICE_SLUG=${service.slug}`,
    `Environment=HIVRA_SERVICE_DATA_DIR=${dataDir}`,
    "Environment=PATH=/usr/local/bin:/home/bux/.bun/bin:/home/bux/.npm-global/bin:/home/bux/.local/bin:/usr/bin:/bin",
    `ExecStart=/bin/sh -lc ${systemdExecQuote(service.startCommand)}`,
    "Restart=always",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ];
  return lines.join("\n");
}

const PROXY_SERVICE_UNIT = [
  "[Unit]",
  "Description=Hivra custom services scoped HTTPS proxy",
  "After=network-online.target bux-hivra-chat.service",
  "Wants=network-online.target",
  "",
  "[Service]",
  "Type=simple",
  "User=bux",
  "Group=bux",
  "NoNewPrivileges=yes",
  "Environment=HOME=/home/bux",
  "Environment=HIVRA_CUSTOM_PROXY_HOST=127.0.0.1",
  "Environment=HIVRA_CUSTOM_PROXY_PORT=8080",
  "Environment=HIVRA_CHAT_UPSTREAM_HOST=127.0.0.1",
  "Environment=HIVRA_CHAT_UPSTREAM_PORT=8081",
  "Environment=HIVRA_CUSTOM_MANIFEST_PATH=/home/bux/.hivra/custom-services/manifest.json",
  "ExecStart=/usr/bin/node /opt/bux/hivra-custom-services/proxy.cjs",
  "Restart=always",
  "RestartSec=2",
  "",
  "[Install]",
  "WantedBy=multi-user.target",
  "",
].join("\n");

const CHAT_DROPIN_CONF = [
  "[Service]",
  "Environment=HIVRA_CHAT_PORT=8081",
  "",
].join("\n");

export function buildHivraAgentCustomServicesSyncScript(
  input: HivraAgentCustomServicesSyncInput,
): string {
  const validServices = input.services.filter(
    (svc) =>
      CUSTOM_SERVICE_SLUG_REGEX.test(svc.slug) &&
      !CUSTOM_SERVICE_RESERVED_SLUGS.has(svc.slug) &&
      Number.isInteger(svc.port) &&
      svc.port >= CUSTOM_SERVICE_MIN_PORT &&
      svc.port <= CUSTOM_SERVICE_MAX_PORT &&
      !isReservedCustomServicePort(svc.port),
  );

  const ensureDirs: string[] = [];
  const unitPayloads: Array<{ unitName: string; contentB64: string }> = [];

  for (const svc of validServices) {
    const dirCheck = normalizeCustomServiceWorkingDir(
      svc.workingDir,
      HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
    );
    if (!dirCheck.ok) {
      throw new Error(dirCheck.error);
    }
    ensureDirs.push(dirCheck.value, `${dirCheck.value}/data`);
    if (svc.enabled && svc.startCommand) {
      const unitName = `hivra-custom-svc-${svc.slug}.service`;
      const unitBody = buildServiceUnitFile(svc, dirCheck.value);
      unitPayloads.push({
        unitName,
        contentB64: Buffer.from(unitBody, "utf8").toString("base64"),
      });
    }
  }

  let validatedScaffold: CustomServiceScaffoldFile | undefined;
  if (input.scaffold) {
    const dirCheck = normalizeCustomServiceWorkingDir(
      input.scaffold.workingDir,
      HIVRA_AGENT_CUSTOM_SERVICE_ROOT,
    );
    if (!dirCheck.ok) {
      throw new Error(dirCheck.error);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(input.scaffold.filename)) {
      throw new Error("Invalid starter filename");
    }
    validatedScaffold = {
      workingDir: dirCheck.value,
      filename: input.scaffold.filename,
      content: input.scaffold.content,
    };
    ensureDirs.push(dirCheck.value, `${dirCheck.value}/data`);
  }

  const manifestJson = buildGuestCustomServicesManifestJson(validServices);
  const writerSpecB64 = Buffer.from(
    JSON.stringify({
      manifestJson,
      ensureDirs: [...new Set(ensureDirs)],
      ...(validatedScaffold ? { scaffold: validatedScaffold } : {}),
    }),
    "utf8",
  ).toString("base64");

  const writerNodeB64 = Buffer.from(GUEST_ATOMIC_WRITER_NODE, "utf8").toString("base64");
  const proxySourceB64 = Buffer.from(HIVRA_CUSTOM_SERVICES_PROXY_SOURCE, "utf8").toString("base64");
  const proxyUnitB64 = Buffer.from(PROXY_SERVICE_UNIT, "utf8").toString("base64");
  const chatDropinB64 = Buffer.from(CHAT_DROPIN_CONF, "utf8").toString("base64");

  const desiredUnits = unitPayloads.map((u) => u.unitName);
  const unitInstallLines: string[] = [];
  for (const unit of unitPayloads) {
    const unitPath = `/etc/systemd/system/${unit.unitName}`;
    unitInstallLines.push(
      `UNIT_PATH=${shellQuote(unitPath)}`,
      'UNIT_TMP="$(mktemp /tmp/hivra-custom-unit.XXXXXX)"',
      `printf '%s' ${shellQuote(unit.contentB64)} | base64 -d > "$UNIT_TMP"`,
      'chmod 0644 "$UNIT_TMP"',
      'if [ ! -f "$UNIT_PATH" ] || ! cmp -s "$UNIT_TMP" "$UNIT_PATH"; then',
      '  mv -f "$UNIT_TMP" "$UNIT_PATH"',
      `  CHANGED_UNITS="$CHANGED_UNITS ${unit.unitName}"`,
      "else",
      '  rm -f "$UNIT_TMP"',
      "fi",
    );
  }

  return [
    "set -euo pipefail",
    'if ! id -u bux >/dev/null 2>&1; then echo "bux user missing" >&2; exit 1; fi',
    'NODE="$(command -v node || echo /usr/bin/node)"',
    'if [ ! -x "$NODE" ]; then echo "node binary missing" >&2; exit 1; fi',
    'exec 9>/run/hivra-custom-services.lock',
    'flock -w 30 9',
    "run_as_agent() {",
    '  if [ "$(id -u)" -eq 0 ]; then',
    '    sudo -u bux -H env HOME=/home/bux PATH="/usr/local/bin:/usr/bin:/bin:/home/bux/.local/bin" sh -c \'exec "$@"\' _ "$@"',
    "  else",
    '    "$@"',
    "  fi",
    "}",
    'WRITER_TMP="$(mktemp /tmp/hivra-cs-writer.XXXXXX)"',
    'PROXY_BAK=""',
    'PUNIT_BAK=""',
    'DROPIN_BAK=""',
    'PROXY_WAS_ACTIVE=0',
    'if systemctl is-active --quiet hivra-custom-services-proxy.service 2>/dev/null; then PROXY_WAS_ACTIVE=1; fi',
    'if [ -f /opt/bux/hivra-custom-services/proxy.cjs ] && [ ! -L /opt/bux/hivra-custom-services/proxy.cjs ]; then',
    '  PROXY_BAK="$(mktemp /tmp/hivra-cs-proxy.bak.XXXXXX)"',
    '  cp /opt/bux/hivra-custom-services/proxy.cjs "$PROXY_BAK"',
    "fi",
    'if [ -f /etc/systemd/system/hivra-custom-services-proxy.service ] && [ ! -L /etc/systemd/system/hivra-custom-services-proxy.service ]; then',
    '  PUNIT_BAK="$(mktemp /tmp/hivra-cs-punit.bak.XXXXXX)"',
    '  cp /etc/systemd/system/hivra-custom-services-proxy.service "$PUNIT_BAK"',
    "fi",
    'if [ -f /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf ] && [ ! -L /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf ]; then',
    '  DROPIN_BAK="$(mktemp /tmp/hivra-cs-dropin.bak.XXXXXX)"',
    '  cp /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf "$DROPIN_BAK"',
    "fi",
    'cleanup() { rm -f "$WRITER_TMP" "$PROXY_BAK" "$PUNIT_BAK" "$DROPIN_BAK"; }',
    "trap cleanup EXIT",
    `printf '%s' ${shellQuote(writerNodeB64)} | base64 -d > "$WRITER_TMP"`,
    'chmod 0644 "$WRITER_TMP"',
    `printf '%s' ${shellQuote(writerSpecB64)} | run_as_agent "$NODE" "$WRITER_TMP" apply`,
    // Install/update scoped proxy binary & systemd unit (root-owned in /opt/bux/hivra-custom-services)
    "install -d -o root -g root -m 0755 /opt/bux/hivra-custom-services",
    "install -d -o root -g root -m 0755 /etc/systemd/system/bux-hivra-chat.service.d",
    'PROXY_CHANGED=0',
    'DROPIN_CHANGED=0',
    'TMP_PROXY="$(mktemp /tmp/hivra-cs-proxy.XXXXXX)"',
    `printf '%s' ${shellQuote(proxySourceB64)} | base64 -d > "$TMP_PROXY"`,
    'chmod 0644 "$TMP_PROXY"',
    'if [ ! -f /opt/bux/hivra-custom-services/proxy.cjs ] || ! cmp -s "$TMP_PROXY" /opt/bux/hivra-custom-services/proxy.cjs; then',
    '  mv -f "$TMP_PROXY" /opt/bux/hivra-custom-services/proxy.cjs',
    "  PROXY_CHANGED=1",
    "else",
    '  rm -f "$TMP_PROXY"',
    "fi",
    'TMP_PUNIT="$(mktemp /tmp/hivra-cs-punit.XXXXXX)"',
    `printf '%s' ${shellQuote(proxyUnitB64)} | base64 -d > "$TMP_PUNIT"`,
    'chmod 0644 "$TMP_PUNIT"',
    'if [ ! -f /etc/systemd/system/hivra-custom-services-proxy.service ] || ! cmp -s "$TMP_PUNIT" /etc/systemd/system/hivra-custom-services-proxy.service; then',
    '  mv -f "$TMP_PUNIT" /etc/systemd/system/hivra-custom-services-proxy.service',
    "  PROXY_CHANGED=1",
    "else",
    '  rm -f "$TMP_PUNIT"',
    "fi",
    'TMP_DROPIN="$(mktemp /tmp/hivra-cs-dropin.XXXXXX)"',
    `printf '%s' ${shellQuote(chatDropinB64)} | base64 -d > "$TMP_DROPIN"`,
    'chmod 0644 "$TMP_DROPIN"',
    'if [ ! -f /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf ] || ! cmp -s "$TMP_DROPIN" /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf; then',
    '  mv -f "$TMP_DROPIN" /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf',
    "  DROPIN_CHANGED=1",
    "else",
    '  rm -f "$TMP_DROPIN"',
    "fi",
    "systemctl daemon-reload",
    // Activate proxy + bux-hivra-chat on 8081 safely with full rollback if healthz fails
    "rollback_proxy() {",
    '  if [ "$PROXY_WAS_ACTIVE" -eq 0 ]; then',
    "    systemctl disable --now hivra-custom-services-proxy.service >/dev/null 2>&1 || true",
    "    rm -f /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf",
    "    systemctl daemon-reload || true",
    "    systemctl restart bux-hivra-chat.service || true",
    "  else",
    '    if [ -n "$PROXY_BAK" ] && [ -f "$PROXY_BAK" ]; then',
    '      cp "$PROXY_BAK" /opt/bux/hivra-custom-services/proxy.cjs || true',
    "      chmod 0644 /opt/bux/hivra-custom-services/proxy.cjs || true",
    "    fi",
    '    if [ -n "$PUNIT_BAK" ] && [ -f "$PUNIT_BAK" ]; then',
    '      cp "$PUNIT_BAK" /etc/systemd/system/hivra-custom-services-proxy.service || true',
    "      chmod 0644 /etc/systemd/system/hivra-custom-services-proxy.service || true",
    "    fi",
    '    if [ -n "$DROPIN_BAK" ] && [ -f "$DROPIN_BAK" ]; then',
    '      cp "$DROPIN_BAK" /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf || true',
    "      chmod 0644 /etc/systemd/system/bux-hivra-chat.service.d/20-custom-services.conf || true",
    "    fi",
    "    systemctl daemon-reload || true",
    '    if [ "$DROPIN_CHANGED" -eq 1 ]; then systemctl restart bux-hivra-chat.service || true; fi',
    "    systemctl restart hivra-custom-services-proxy.service || true",
    "  fi",
    '  run_as_agent "$NODE" "$WRITER_TMP" rollback || true',
    "}",
    'if [ "$DROPIN_CHANGED" -eq 1 ]; then',
    "  systemctl restart bux-hivra-chat.service",
    "fi",
    "systemctl enable hivra-custom-services-proxy.service >/dev/null 2>&1 || true",
    'if [ "$PROXY_CHANGED" -eq 1 ] || ! systemctl is-active --quiet hivra-custom-services-proxy.service; then',
    "  systemctl restart hivra-custom-services-proxy.service",
    "fi",
    "HEALTH_OK=0",
    "for _i in 1 2 3 4 5 6 7 8 9 10; do",
    '  if [ "$(curl -sS --max-time 2 -o /dev/null -w "%{http_code}" http://127.0.0.1:8080/healthz 2>/dev/null || true)" = "200" ]; then',
    "    HEALTH_OK=1",
    "    break",
    "  fi",
    "  sleep 1",
    "done",
    'if [ "$HEALTH_OK" -ne 1 ]; then',
    "  rollback_proxy",
    '  echo "CUSTOM_SERVICES_PROXY_HEALTH_FAILED" >&2',
    "  exit 1",
    "fi",
    'run_as_agent "$NODE" "$WRITER_TMP" cleanup-backup || true',
    // Only reconcile per-service systemd units after proxy health check passes
    'CHANGED_UNITS=""',
    ...unitInstallLines,
    `DESIRED_UNITS=${shellQuote(` ${desiredUnits.join(" ")} `)}`,
    'for existing in /etc/systemd/system/hivra-custom-svc-*.service; do',
    '  [ -e "$existing" ] || continue',
    '  base="$(basename "$existing")"',
    '  case "$DESIRED_UNITS" in',
    '    *" $base "*) ;;',
    '    *)',
    '      systemctl disable --now "$base" >/dev/null 2>&1 || true',
    '      rm -f "$existing"',
    "      ;;",
    "  esac",
    "done",
    "systemctl daemon-reload",
    ...unitPayloads.flatMap((u) => [
      `systemctl enable ${shellQuote(u.unitName)} >/dev/null 2>&1 || true`,
      `case " $CHANGED_UNITS " in`,
      `  *" ${u.unitName} "*) systemctl restart ${shellQuote(u.unitName)} || true ;;`,
      `  *) systemctl start ${shellQuote(u.unitName)} || true ;;`,
      "esac",
    ]),
    'echo "SUPERVISOR_MOUNT=present"',
    'echo "CUSTOM_SERVICES_SYNC_OK"',
  ].join("\n");
}

export function buildHivraAgentCustomServicesProbeScript(
  services: ReadonlyArray<Pick<PublicCustomService, "slug" | "port">>,
): string {
  const safeServices = services
    .filter(
      (svc) =>
        CUSTOM_SERVICE_SLUG_REGEX.test(svc.slug) &&
        Number.isInteger(svc.port) &&
        svc.port >= CUSTOM_SERVICE_MIN_PORT &&
        svc.port <= CUSTOM_SERVICE_MAX_PORT,
    )
    .map((svc) => ({ slug: svc.slug, port: svc.port }));

  const specB64 = Buffer.from(JSON.stringify(safeServices), "utf8").toString("base64");
  const probeNode = String.raw`
const { execFileSync } = require("node:child_process");
const net = require("node:net");

const services = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));

function checkPort(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port, timeout: 1500 });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("timeout", () => {
      sock.destroy();
      resolve(false);
    });
    sock.once("error", () => {
      sock.destroy();
      resolve(false);
    });
  });
}

(async () => {
  const out = {};
  for (const svc of services) {
    const listening = await checkPort(svc.port);
    let logTail = "";
    try {
      logTail = execFileSync(
        "journalctl",
        ["-u", "hivra-custom-svc-" + svc.slug + ".service", "-n", "15", "--no-pager", "-o", "cat"],
        { encoding: "utf8", timeout: 2500 },
      ).trim();
    } catch {}
    out[svc.slug] = { listening, loopbackOnly: false, logTail };
  }
  process.stdout.write("HIVRA_CUSTOM_SERVICES_PROBE " + JSON.stringify(out) + "\n");
})();
`;
  const probeNodeB64 = Buffer.from(probeNode, "utf8").toString("base64");

  return [
    "set -euo pipefail",
    'NODE="$(command -v node || echo /usr/bin/node)"',
    'TMP_PROBE="$(mktemp /tmp/hivra-cs-probe.XXXXXX)"',
    'trap \'rm -f "$TMP_PROBE"\' EXIT',
    `printf '%s' ${shellQuote(probeNodeB64)} | base64 -d > "$TMP_PROBE"`,
    `"$NODE" "$TMP_PROBE" ${shellQuote(specB64)}`,
  ].join("\n");
}
