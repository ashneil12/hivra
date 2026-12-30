#!/usr/bin/env node
/**
 * hivra-accessd — In-guest authenticated execution, break-glass token verifier,
 * instant session terminator, and Ed25519-signed SHA-256 hash-chain audit daemon.
 *
 * Replaces standing host-root SSH, QGA guest-exec/file-* RPCs, and host docker exec.
 * Zero external runtime dependencies (Node >= 20 ESM).
 */

import { spawn } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GENESIS_PREV_HASH = "0".repeat(64);
const AUDIT_HASH_DOMAIN = "hivra-access-audit-v1\0";
const LOCKDOWN_RECEIPT_DOMAIN = "hivra-lockdown-receipt-v1\0";
const CP_SIGN_DOMAIN = Buffer.from("hivra-break-glass-cp-v1\0", "utf8");
const OWNER_SIGN_DOMAIN = Buffer.from("hivra-break-glass-owner-v1\0", "utf8");
const REVOKE_SIGN_DOMAIN = "hivra-break-glass-revoke-v1\0";
const WORKLOAD_SIGN_DOMAIN = "hivra-owner-workload-v1\0";
const KEEPALIVE_SIGN_DOMAIN = "hivra-break-glass-keepalive-v1\0";

const FRAME_VERSION = 1;
const FLAG_HAS_OWNER_SIG = 0x01;
const ED25519_SIG_BYTES = 64;
const MAX_PAYLOAD_BYTES = 8_192;
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_FILE_READ_BYTES = 256 * 1024;
const MAX_LOG_READ_BYTES = 128 * 1024;
const DEFAULT_KILL_GRACE_MS = 3_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 30_000;
const EXEC_WATCHDOG_INTERVAL_MS = 100; // Constant interval watchdog (CodeQL-safe)
const KEEPALIVE_MAX_AGE_SECONDS = 60;
const MIN_BREAK_GLASS_TTL_SECONDS = 300;
const MAX_BREAK_GLASS_TTL_SECONDS = 14_400;
const MAX_OWNER_WORKLOAD_TTL_SECONDS = 300;
const UNAUTH_DENIED_AUDIT_WINDOW_MS = 60_000;
const UNAUTH_DENIED_AUDIT_LIMIT = 30;
const DEFAULT_AUDIT_PAGE_LIMIT = 200;
const MAX_AUDIT_PAGE_LIMIT = 1_000;

const VALID_SCOPES = new Set([
  "logs:read",
  "files:read",
  "exec:bounded",
  "shell:interactive",
  "network:diag",
]);

const VALID_GRANTEE_TYPES = new Set([
  "hivra_support",
  "team_member",
  "external_auditor",
  "owner_debug",
]);

const IP_DISPLAY_FLAGS = new Set(["-4", "-6", "-br", "-j"]);
const IP_SHOW_OBJECTS = new Set(["addr", "route", "link", "neigh"]);
const SS_READONLY_FLAGS = new Set(["-t", "-u", "-l", "-n", "-a", "-4", "-6"]);
const GETENT_HOST_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;
const SYSTEM_BIN_DIRS = Object.freeze([
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
]);
const EXEC_BASENAME_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;

const SENSITIVE_FILE_SEGMENTS = new Set([
  ".ssh",
  ".hivra-identity",
  ".gnupg",
  ".aws",
  ".kube",
  ".vault",
  ".openbao",
  ".secrets",
]);
const SENSITIVE_FILE_BASENAMES = new Set([
  ".env",
  ".netrc",
  ".npmrc",
  "id_ed25519",
  "id_rsa",
  "id_ecdsa",
  "id_dsa",
  "credentials",
  "secrets.json",
  "ed25519.key",
  "revoked-jtis.json",
]);
const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".env"];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function publicKeyFingerprintSha256(publicKeyPem) {
  const pub = createPublicKey(publicKeyPem);
  const der = pub.export({ type: "spki", format: "der" });
  return sha256Hex(der);
}

function atomicWriteMode0600(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const suffix = randomBytes(8).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${suffix}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600, encoding: "utf8" });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

function computeAuditEntryHash(entry) {
  const preimage = canonicalJson({
    actorClass: entry.actorClass,
    channel: entry.channel,
    eventAt: entry.eventAt,
    grantId: entry.grantId,
    instanceId: entry.instanceId,
    prevHash: entry.prevHash,
    seq: entry.seq,
    summary: entry.summary,
  });
  return createHash("sha256").update(AUDIT_HASH_DOMAIN, "utf8").update(preimage, "utf8").digest("hex");
}

function buildBreakGlassSignMessage(domain, env, header, payloadBytes) {
  return Buffer.concat([domain, Buffer.from(`${env}\0`, "utf8"), header, payloadBytes]);
}

function isSensitiveRelativePath(relPath) {
  const normalized = relPath
    .split(path.sep)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  for (const segment of normalized) {
    if (SENSITIVE_FILE_SEGMENTS.has(segment)) return true;
  }
  const base = normalized[normalized.length - 1] ?? "";
  if (SENSITIVE_FILE_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (SENSITIVE_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;
  return false;
}

function normalizeContainedRelativePath(rootDir, requestedPath) {
  if (typeof requestedPath !== "string" || !requestedPath.trim() || requestedPath.includes("\0")) {
    return { ok: false, reason: "Invalid path." };
  }
  if (!fs.existsSync(rootDir)) {
    return { ok: false, reason: "Root directory does not exist." };
  }
  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(realRoot, requestedPath);
  const rel = path.relative(realRoot, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, reason: "Path escapes allowed root." };
  }
  const segments = rel.split(path.sep);
  if (segments.length === 0 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, reason: "Invalid path." };
  }
  return { ok: true, realRoot, relativePath: rel, segments };
}

/**
 * Opens and reads a regular file strictly inside `rootDir` without following
 * symlinks at ANY intermediate directory or final path component (eliminates
 * intermediate-dir symlink TOCTOU while running as uid=0).
 */
function readContainedRegularFileBounded(rootDir, requestedPath, maxBytes) {
  const normalized = normalizeContainedRelativePath(rootDir, requestedPath);
  if (!normalized.ok) {
    return normalized;
  }
  if (isSensitiveRelativePath(normalized.relativePath)) {
    return { ok: false, reason: "sensitive_path_blocked" };
  }

  const { realRoot, relativePath, segments } = normalized;
  const dirFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fileFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  if (process.platform === "linux") {
    let dirFd;
    try {
      dirFd = fs.openSync(realRoot, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
    } catch {
      return { ok: false, reason: "open_failed" };
    }
    try {
      for (let i = 0; i < segments.length - 1; i += 1) {
        let nextFd;
        try {
          nextFd = fs.openSync(`/proc/self/fd/${dirFd}/${segments[i]}`, dirFlags);
        } catch (err) {
          if (err?.code === "ELOOP" || err?.code === "ENOTDIR") {
            return { ok: false, reason: "symlink_blocked" };
          }
          if (err?.code === "ENOENT") {
            return { ok: false, reason: "Target file not found." };
          }
          return { ok: false, reason: "open_failed" };
        }
        fs.closeSync(dirFd);
        dirFd = nextFd;
      }

      const fileName = segments[segments.length - 1];
      let fileFd;
      try {
        fileFd = fs.openSync(`/proc/self/fd/${dirFd}/${fileName}`, fileFlags);
      } catch (err) {
        if (err?.code === "ELOOP") {
          return { ok: false, reason: "symlink_blocked" };
        }
        if (err?.code === "ENOENT") {
          return { ok: false, reason: "Target file not found." };
        }
        return { ok: false, reason: "open_failed" };
      }
      try {
        const stat = fs.fstatSync(fileFd);
        if (!stat.isFile()) {
          return { ok: false, reason: "not_regular_file" };
        }
        const targetLen = Math.min(stat.size, maxBytes);
        const buf = Buffer.alloc(targetLen);
        let offset = 0;
        while (offset < targetLen) {
          const n = fs.readSync(fileFd, buf, offset, targetLen - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        return { ok: true, relativePath, buffer: buf.subarray(0, offset) };
      } finally {
        fs.closeSync(fileFd);
      }
    } finally {
      fs.closeSync(dirFd);
    }
  }

  // Non-Linux fallback (dev machines): verify each intermediate segment is not a symlink
  let walk = realRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    walk = path.join(walk, segments[i]);
    try {
      const st = fs.lstatSync(walk);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "symlink_blocked" };
      }
    } catch {
      return { ok: false, reason: "Target file not found." };
    }
  }
  const targetPath = path.join(walk, segments[segments.length - 1]);
  let fd;
  try {
    fd = fs.openSync(targetPath, fileFlags);
  } catch (err) {
    if (err?.code === "ELOOP") return { ok: false, reason: "symlink_blocked" };
    if (err?.code === "ENOENT") return { ok: false, reason: "Target file not found." };
    return { ok: false, reason: "open_failed" };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: "not_regular_file" };
    }
    const targetLen = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const n = fs.readSync(fd, buf, offset, targetLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, relativePath, buffer: buf.subarray(0, offset) };
  } finally {
    fs.closeSync(fd);
  }
}

export function buildPrivilegeDroppedSpawnSpec({
  resolvedExecutable,
  args,
  execUid,
  execGid,
  setprivPath = "/usr/bin/setpriv",
}) {
  if (execUid === undefined && execGid === undefined) {
    return { command: resolvedExecutable, argv: args, usesSetpriv: false };
  }
  if (execUid !== undefined && (!Number.isInteger(execUid) || execUid <= 0)) {
    throw new Error("execUid must be a positive integer when dropping privileges.");
  }
  if (execGid !== undefined && (!Number.isInteger(execGid) || execGid <= 0)) {
    throw new Error("execGid must be a positive integer when dropping privileges.");
  }
  const argv = [
    ...(execUid !== undefined ? [`--reuid=${execUid}`] : []),
    ...(execGid !== undefined ? [`--regid=${execGid}`] : []),
    "--clear-groups",
    "--no-new-privs",
    "--",
    resolvedExecutable,
    ...args,
  ];
  return { command: setprivPath, argv, usesSetpriv: true };
}

/**
 * Resolves a command name (or absolute path inside SYSTEM_BIN_DIRS) strictly
 * against entries present in read-only system binary directories.
 * Prevents executing arbitrary dropped binaries from workspace/tmp or relative paths,
 * and returns a directory-listing-derived path with no direct user-string taint.
 */
function resolveSystemExecutable(rawProgram) {
  if (typeof rawProgram !== "string" || !rawProgram || rawProgram.includes("\0")) {
    return null;
  }
  let searchDirs = SYSTEM_BIN_DIRS;
  let candidateName = rawProgram;
  if (rawProgram.includes("/")) {
    const normalized = path.posix.normalize(rawProgram);
    const dir = path.posix.dirname(normalized);
    const base = path.posix.basename(normalized);
    const matchedDir = SYSTEM_BIN_DIRS.find((allowedDir) => allowedDir === dir);
    if (!matchedDir) {
      return null;
    }
    searchDirs = [matchedDir];
    candidateName = base;
  }
  if (candidateName === "." || candidateName === ".." || !EXEC_BASENAME_PATTERN.test(candidateName)) {
    return null;
  }
  for (const dir of searchDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const matchedEntry = entries.find((entry) => entry === candidateName);
    if (!matchedEntry) continue;
    const resolvedPath = path.posix.join(dir, matchedEntry);
    try {
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) continue;
      fs.accessSync(resolvedPath, fs.constants.X_OK);
      return resolvedPath;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Strict read-only subcommand/flag validator for `network:diag`.
 * Prevents arbitrary file reads (`ip -batch`, `ss -F`, `getent shadow`) and
 * command execution (`ip netns exec`) or network mutation (`ip link/route set`).
 */
export function validateNetworkDiagCommand(program, rawArgs) {
  const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a)) : [];
  if (program === "ip") {
    let idx = 0;
    const seenFlags = new Set();
    const safeFlags = [];
    while (idx < args.length && IP_DISPLAY_FLAGS.has(args[idx])) {
      if (seenFlags.has(args[idx])) return { ok: false, reason: "duplicate_flag" };
      seenFlags.add(args[idx]);
      for (const allowedFlag of IP_DISPLAY_FLAGS) {
        if (allowedFlag === args[idx]) {
          safeFlags.push(allowedFlag);
          break;
        }
      }
      idx += 1;
    }
    const remaining = args.slice(idx);
    if (remaining.length !== 2 || !IP_SHOW_OBJECTS.has(remaining[0]) || remaining[1] !== "show") {
      return { ok: false, reason: "ip_subcommand_not_allowlisted" };
    }
    let safeObject = null;
    for (const allowedObj of IP_SHOW_OBJECTS) {
      if (allowedObj === remaining[0]) {
        safeObject = allowedObj;
        break;
      }
    }
    return { ok: true, argv: ["ip", ...safeFlags, safeObject, "show"] };
  }
  if (program === "ss") {
    if (args.length === 0 || args.length > SS_READONLY_FLAGS.size) {
      return { ok: false, reason: "ss_args_not_allowlisted" };
    }
    const seen = new Set();
    const safeFlags = [];
    for (const flag of args) {
      if (!SS_READONLY_FLAGS.has(flag) || seen.has(flag)) {
        return { ok: false, reason: "ss_flag_not_allowlisted" };
      }
      seen.add(flag);
      for (const allowedFlag of SS_READONLY_FLAGS) {
        if (allowedFlag === flag) {
          safeFlags.push(allowedFlag);
          break;
        }
      }
    }
    return { ok: true, argv: ["ss", ...safeFlags] };
  }
  if (program === "getent") {
    if (
      args.length !== 2 ||
      (args[0] !== "hosts" && args[0] !== "ahosts") ||
      !GETENT_HOST_PATTERN.test(args[1])
    ) {
      return { ok: false, reason: "getent_args_not_allowlisted" };
    }
    const safeDb = args[0] === "hosts" ? "hosts" : "ahosts";
    return { ok: true, argv: ["getent", safeDb, args[1]] };
  }
  return { ok: false, reason: "program_not_allowlisted" };
}

function redactLogText(raw) {
  return String(raw)
    .replace(/\bhbg_(?:live|canary)_[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]")
    .replace(/\bhwo_[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]")
    .replace(/\bhvsu_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\b(?:hvu|hvk|hbe1|hws1|hrs1|hwe1)_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/(\bBearer\s+)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED]");
}

function isLoopbackHost(hostname) {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload, closeConnection = false) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(closeConnection ? { Connection: "close" } : {}),
  });
  res.end(body);
}

/**
 * Verifies a loaded audit-chain.jsonl array against the guest's Ed25519 public key.
 * Fail-closed on startup so tampering or truncation cannot go undetected.
 */
function verifyLoadedAuditEntries(entries, guestPublicKey, expectedInstanceId) {
  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_PREV_HASH;
  for (const entry of entries) {
    if (
      !entry ||
      entry.instanceId !== expectedInstanceId ||
      entry.seq !== expectedSeq ||
      entry.prevHash !== expectedPrevHash
    ) {
      throw new Error(`Corrupted or tampered audit-chain.jsonl at seq ${entry?.seq ?? "unknown"}.`);
    }
    const recomputed = computeAuditEntryHash(entry);
    if (entry.entryHash !== recomputed) {
      throw new Error(`Audit hash mismatch on startup at seq ${entry.seq}.`);
    }
    const sigBytes = Buffer.from(String(entry.guestSig ?? ""), "base64url");
    if (
      sigBytes.length !== ED25519_SIG_BYTES ||
      !cryptoVerify(null, Buffer.from(`${AUDIT_HASH_DOMAIN}${entry.entryHash}`, "utf8"), guestPublicKey, sigBytes)
    ) {
      throw new Error(`Audit signature verification failed on startup at seq ${entry.seq}.`);
    }
    expectedSeq += 1;
    expectedPrevHash = entry.entryHash;
  }
}

export function createHivraAccessDaemon(config) {
  if (!config?.instanceId || !UUID_PATTERN.test(config.instanceId)) {
    throw new Error("hivra-accessd requires a valid UUID instanceId.");
  }
  if (!config.tenantId || typeof config.tenantId !== "string") {
    throw new Error("hivra-accessd requires a tenantId.");
  }
  if (!config.stateDir || typeof config.stateDir !== "string") {
    throw new Error("hivra-accessd requires a stateDir.");
  }
  if (!config.controlPlanePublicKeyPem) {
    throw new Error("hivra-accessd requires controlPlanePublicKeyPem.");
  }

  const cpPubKey = createPublicKey(config.controlPlanePublicKeyPem);
  if (cpPubKey.asymmetricKeyType !== "ed25519") {
    throw new Error("controlPlanePublicKeyPem must be an Ed25519 public key.");
  }
  const ownerPubKey = config.ownerAuthPublicKeyPem ? createPublicKey(config.ownerAuthPublicKeyPem) : null;
  if (ownerPubKey && ownerPubKey.asymmetricKeyType !== "ed25519") {
    throw new Error("ownerAuthPublicKeyPem must be an Ed25519 public key.");
  }
  const strictOwnerKeyMode = Boolean(config.strictOwnerKeyMode || ownerPubKey);
  if (strictOwnerKeyMode && !ownerPubKey) {
    throw new Error("strictOwnerKeyMode requires ownerAuthPublicKeyPem.");
  }

  const stateDir = path.resolve(config.stateDir);
  const workspaceDir = path.resolve(config.workspaceDir ?? "/var/lib/hivra-workspace");
  const logDir = path.resolve(config.logDir ?? "/var/log/hivra");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o750 });
  if (!fs.existsSync(logDir)) {
    try {
      fs.mkdirSync(logDir, { recursive: true, mode: 0o750 });
    } catch (err) {
      if (err?.code !== "EROFS" && err?.code !== "EACCES") throw err;
    }
  }

  const keyPath = path.join(stateDir, "ed25519.key");
  const pubPath = path.join(stateDir, "ed25519.pub");
  const revokedPath = path.join(stateDir, "revoked-jtis.json");
  const auditPath = path.join(stateDir, "audit-chain.jsonl");

  let guestPrivateKeyPem;
  let guestPublicKeyPem;
  if (fs.existsSync(keyPath) && fs.existsSync(pubPath)) {
    guestPrivateKeyPem = fs.readFileSync(keyPath, "utf8");
    guestPublicKeyPem = fs.readFileSync(pubPath, "utf8");
  } else {
    const pair = generateKeyPairSync("ed25519");
    guestPrivateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    guestPublicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
    atomicWriteMode0600(keyPath, guestPrivateKeyPem);
    atomicWriteMode0600(pubPath, guestPublicKeyPem);
  }

  const guestPrivateKey = createPrivateKey(guestPrivateKeyPem);
  const guestPublicKey = createPublicKey(guestPublicKeyPem);
  const guestPubkeySha256 = publicKeyFingerprintSha256(guestPublicKeyPem);
  const accessdFilePath = fileURLToPath(import.meta.url);
  const accessdSha256 = config.accessdSha256 ?? sha256Hex(fs.readFileSync(accessdFilePath));

  const revokedJtis = new Set();
  if (fs.existsSync(revokedPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(revokedPath, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("revoked-jtis must be an array");
      for (const item of parsed) {
        if (typeof item === "string" && UUID_PATTERN.test(item)) revokedJtis.add(item);
      }
    } catch {
      throw new Error("Corrupted revoked-jtis.json store.");
    }
  }

  const auditEntries = [];
  if (fs.existsSync(auditPath)) {
    const lines = fs
      .readFileSync(auditPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      auditEntries.push(JSON.parse(line));
    }
    verifyLoadedAuditEntries(auditEntries, guestPublicKey, config.instanceId);
  }

  const activeGrants = new Map(); // grantId -> { jti, exp, children: Set, keepaliveTimer, expiryTimer }
  const inFlightTerminations = new Map(); // grantId -> Promise<{ killedPids: number, idempotent: boolean }>
  let closing = false;
  const respondJson = (res, status, payload) => sendJson(res, status, payload, closing);
  const killGraceMs = config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const keepaliveIntervalMs = config.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
  const nowSecondsFn = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const keepaliveCheck = config.keepaliveCheck ?? null;
  const execUid = Number.isInteger(config.execUid) ? config.execUid : undefined;
  const execGid = Number.isInteger(config.execGid) ? config.execGid : undefined;
  const setprivPath =
    typeof config.setprivPath === "string" && config.setprivPath.trim()
      ? config.setprivPath.trim()
      : "/usr/bin/setpriv";
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    if (!(Number.isInteger(execUid) && execUid > 0 && Number.isInteger(execGid) && execGid > 0)) {
      throw new Error(
        "hivra-accessd running as root requires non-zero execUid and execGid (HIVRA_EXEC_UID/HIVRA_EXEC_GID) to drop child privileges.",
      );
    }
    if (!fs.existsSync(setprivPath)) {
      throw new Error(
        `hivra-accessd running as root requires ${setprivPath} to clear supplementary groups before exec.`,
      );
    }
  }

  let unauthDeniedWindowStart = Date.now();
  let unauthDeniedCount = 0;

  function persistRevokedJtis() {
    atomicWriteMode0600(revokedPath, JSON.stringify([...revokedJtis].sort(), null, 2));
  }

  function appendAudit(actorClass, channel, summary, grantId = null, isUnauthAttempt = false) {
    if (isUnauthAttempt) {
      const nowMs = Date.now();
      if (nowMs - unauthDeniedWindowStart > UNAUTH_DENIED_AUDIT_WINDOW_MS) {
        unauthDeniedWindowStart = nowMs;
        unauthDeniedCount = 0;
      }
      unauthDeniedCount += 1;
      if (unauthDeniedCount > UNAUTH_DENIED_AUDIT_LIMIT) {
        return null;
      }
    }
    const prev = auditEntries[auditEntries.length - 1];
    const seq = prev ? prev.seq + 1 : 1;
    const prevHash = prev ? prev.entryHash : GENESIS_PREV_HASH;
    const eventAt = new Date(nowSecondsFn() * 1000).toISOString();
    const entryHash = computeAuditEntryHash({
      instanceId: config.instanceId,
      seq,
      eventAt,
      actorClass,
      grantId,
      channel,
      summary,
      prevHash,
    });
    const guestSig = cryptoSign(
      null,
      Buffer.from(`${AUDIT_HASH_DOMAIN}${entryHash}`, "utf8"),
      guestPrivateKey,
    ).toString("base64url");
    const entry = {
      instanceId: config.instanceId,
      seq,
      eventAt,
      actorClass,
      grantId,
      channel,
      summary,
      prevHash,
      entryHash,
      guestSig,
    };
    auditEntries.push(entry);
    fs.appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, { mode: 0o600, encoding: "utf8" });
    return entry;
  }

  function buildLockdownReceipt() {
    const posture = config.lockdownPosture ?? {};
    const payload = {
      lockdownVersion: 1,
      instanceId: config.instanceId,
      recordedAt: new Date(nowSecondsFn() * 1000).toISOString(),
      luksActive: posture.luksActive === true,
      luksUuid: typeof posture.luksUuid === "string" ? posture.luksUuid : null,
      sshKeysPurged: posture.sshKeysPurged === true,
      cloudInitDisabled: posture.cloudInitDisabled === true,
      qgaExecDisabled: posture.qgaExecDisabled === true,
      serialConsoleDisabled: posture.serialConsoleDisabled === true,
      accessdSha256,
      guestPubkeySha256,
    };
    const guestSig = cryptoSign(
      null,
      Buffer.from(`${LOCKDOWN_RECEIPT_DOMAIN}${canonicalJson(payload)}`, "utf8"),
      guestPrivateKey,
    ).toString("base64url");
    return { payload, guestSig };
  }

  function verifyBreakGlassTokenLocal(rawToken, requiredScope) {
    const token = String(rawToken ?? "").trim();
    let env;
    let body;
    if (token.startsWith("hbg_live_")) {
      env = "live";
      body = token.slice("hbg_live_".length);
    } else if (token.startsWith("hbg_canary_")) {
      env = "canary";
      body = token.slice("hbg_canary_".length);
    } else {
      return { ok: false, code: "invalid_format" };
    }
    if (config.expectedEnvironment && env !== config.expectedEnvironment) {
      return { ok: false, code: "environment_mismatch" };
    }
    if (!/^[A-Za-z0-9_-]{32,}$/.test(body)) {
      return { ok: false, code: "invalid_format" };
    }

    const frame = Buffer.from(body, "base64url");
    if (frame.toString("base64url") !== body) {
      return { ok: false, code: "invalid_format" };
    }
    if (frame.length < 6 + ED25519_SIG_BYTES) return { ok: false, code: "invalid_format" };
    const header = frame.subarray(0, 6);
    const version = header.readUInt8(0);
    const flags = header.readUInt8(1);
    const payloadLen = header.readUInt32BE(2);
    if (version !== FRAME_VERSION || (flags & ~FLAG_HAS_OWNER_SIG) !== 0) {
      return { ok: false, code: "invalid_format" };
    }
    if (payloadLen === 0 || payloadLen > MAX_PAYLOAD_BYTES) {
      return { ok: false, code: "invalid_format" };
    }
    const hasOwnerSig = (flags & FLAG_HAS_OWNER_SIG) !== 0;
    const expectedLen = 6 + payloadLen + ED25519_SIG_BYTES + (hasOwnerSig ? ED25519_SIG_BYTES : 0);
    if (frame.length !== expectedLen) return { ok: false, code: "invalid_format" };

    const payloadBytes = frame.subarray(6, 6 + payloadLen);
    const cpSig = frame.subarray(6 + payloadLen, 6 + payloadLen + ED25519_SIG_BYTES);
    const ownerSig = hasOwnerSig ? frame.subarray(6 + payloadLen + ED25519_SIG_BYTES, expectedLen) : null;

    if (
      !cryptoVerify(
        null,
        buildBreakGlassSignMessage(CP_SIGN_DOMAIN, env, header, payloadBytes),
        cpPubKey,
        cpSig,
      )
    ) {
      return { ok: false, code: "invalid_signature" };
    }

    let payload;
    try {
      payload = JSON.parse(payloadBytes.toString("utf8"));
    } catch {
      return { ok: false, code: "invalid_payload" };
    }
    if (
      !payload ||
      payload.ver !== 1 ||
      payload.kind !== "break_glass" ||
      typeof payload.grantId !== "string" ||
      payload.grantId.length < 4 ||
      payload.grantId.length > 80 ||
      !UUID_PATTERN.test(String(payload.jti ?? "")) ||
      !Array.isArray(payload.scopes) ||
      payload.scopes.length === 0 ||
      payload.scopes.length > 5 ||
      payload.scopes.some((s) => !VALID_SCOPES.has(s)) ||
      !VALID_GRANTEE_TYPES.has(payload.grantee?.type) ||
      !SHA256_HEX_PATTERN.test(String(payload.guestPubkeySha256 ?? "")) ||
      !Number.isInteger(payload.iat) ||
      !Number.isInteger(payload.nbf) ||
      !Number.isInteger(payload.exp) ||
      !Number.isInteger(payload.maxConcurrentSessions) ||
      payload.maxConcurrentSessions < 1 ||
      payload.maxConcurrentSessions > 4 ||
      (payload.signerMode !== "cp_signed" && payload.signerMode !== "owner_key_and_cp")
    ) {
      return { ok: false, code: "invalid_payload" };
    }
    const ttl = payload.exp - payload.nbf;
    if (ttl < MIN_BREAK_GLASS_TTL_SECONDS || ttl > MAX_BREAK_GLASS_TTL_SECONDS) {
      return { ok: false, code: "invalid_payload" };
    }
    if (payload.nbf < payload.iat - 60 || payload.nbf > payload.iat + 300) {
      return { ok: false, code: "invalid_payload" };
    }

    if (payload.signerMode === "owner_key_and_cp" && !hasOwnerSig) {
      return { ok: false, code: "owner_signature_required" };
    }
    if (payload.signerMode === "cp_signed" && hasOwnerSig) {
      return { ok: false, code: "invalid_payload" };
    }

    if (strictOwnerKeyMode || hasOwnerSig) {
      if (!ownerPubKey || !ownerSig || payload.signerMode !== "owner_key_and_cp") {
        return { ok: false, code: "owner_signature_required" };
      }
      if (
        !cryptoVerify(
          null,
          buildBreakGlassSignMessage(OWNER_SIGN_DOMAIN, env, header, payloadBytes),
          ownerPubKey,
          ownerSig,
        )
      ) {
        return { ok: false, code: "invalid_signature" };
      }
    }

    if (revokedJtis.has(payload.jti)) return { ok: false, code: "revoked" };

    const now = nowSecondsFn();
    if (now + 15 < payload.nbf) return { ok: false, code: "not_yet_valid" };
    if (now - 15 >= payload.exp) return { ok: false, code: "expired" };
    if (payload.targetId !== config.instanceId) return { ok: false, code: "wrong_target" };
    if (payload.tenantId !== config.tenantId) return { ok: false, code: "wrong_tenant" };
    if (payload.guestPubkeySha256.toLowerCase() !== guestPubkeySha256) return { ok: false, code: "wrong_guest" };
    if (requiredScope && !payload.scopes.includes(requiredScope)) return { ok: false, code: "scope_denied" };

    return { ok: true, actorClass: "break_glass", payload };
  }

  function verifyOwnerWorkloadTokenLocal(rawToken, requiredScope) {
    const token = String(rawToken ?? "").trim();
    if (!token.startsWith("hwo_")) return { ok: false, code: "invalid_format" };
    const body = token.slice(4);
    const parts = body.split(".");
    if (parts.length !== 2) return { ok: false, code: "invalid_format" };
    const [payloadB64, sigB64] = parts;
    const payloadBytes = Buffer.from(payloadB64, "base64url");
    const sigBytes = Buffer.from(sigB64, "base64url");
    if (
      payloadBytes.toString("base64url") !== payloadB64 ||
      sigBytes.toString("base64url") !== sigB64 ||
      sigBytes.length !== ED25519_SIG_BYTES ||
      payloadBytes.length === 0 ||
      payloadBytes.length > MAX_PAYLOAD_BYTES
    ) {
      return { ok: false, code: "invalid_format" };
    }
    if (strictOwnerKeyMode && !ownerPubKey) {
      return { ok: false, code: "owner_signature_required" };
    }
    const verifyKey = strictOwnerKeyMode ? ownerPubKey : cpPubKey;
    const msg = Buffer.concat([Buffer.from(WORKLOAD_SIGN_DOMAIN, "utf8"), payloadBytes]);
    if (!cryptoVerify(null, msg, verifyKey, sigBytes)) {
      return { ok: false, code: "invalid_signature" };
    }
    let payload;
    try {
      payload = JSON.parse(payloadBytes.toString("utf8"));
    } catch {
      return { ok: false, code: "invalid_payload" };
    }
    const now = nowSecondsFn();
    if (
      !payload ||
      typeof payload.jti !== "string" ||
      !UUID_PATTERN.test(payload.jti) ||
      payload.sub !== config.tenantId ||
      payload.aud !== config.instanceId ||
      typeof payload.guestPubkeySha256 !== "string" ||
      payload.guestPubkeySha256.toLowerCase() !== guestPubkeySha256 ||
      (config.expectedEnvironment && payload.env !== config.expectedEnvironment) ||
      !Number.isInteger(payload.iat) ||
      !Number.isInteger(payload.exp)
    ) {
      return { ok: false, code: "invalid_payload" };
    }
    if (revokedJtis.has(payload.jti)) return { ok: false, code: "revoked" };
    const ttl = payload.exp - payload.iat;
    if (ttl <= 0 || ttl > MAX_OWNER_WORKLOAD_TTL_SECONDS) {
      return { ok: false, code: "invalid_payload" };
    }
    if (now + 15 < payload.iat) return { ok: false, code: "not_yet_valid" };
    if (now - 15 >= payload.exp) return { ok: false, code: "expired" };
    if (requiredScope && (!Array.isArray(payload.scopes) || !payload.scopes.includes(requiredScope))) {
      return { ok: false, code: "scope_denied" };
    }
    return { ok: true, actorClass: "owner", payload };
  }

  function authenticateRequest(req, requiredScope) {
    const header = String(req.headers.authorization ?? "");
    const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
    if (!match) {
      appendAudit("denied", requiredScope ?? "auth", { reason: "missing_bearer_token" }, null, true);
      return { ok: false, status: 401, code: "unauthorized" };
    }
    const token = match[1];
    const result = token.startsWith("hwo_")
      ? verifyOwnerWorkloadTokenLocal(token, requiredScope)
      : verifyBreakGlassTokenLocal(token, requiredScope);
    if (!result.ok) {
      appendAudit("denied", requiredScope ?? "auth", { reason: result.code }, null, true);
      const status =
        result.code === "scope_denied" ||
        result.code === "wrong_target" ||
        result.code === "wrong_tenant" ||
        result.code === "wrong_guest" ||
        result.code === "owner_signature_required"
          ? 403
          : 401;
      return { ok: false, status, code: result.code };
    }
    return result;
  }

  function signalChildGroup(child, signal) {
    if (typeof child.pid === "number" && child.pid > 0) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fallback if process group already exited.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }

  function isChildRunning(child) {
    return child.exitCode === null && child.signalCode === null;
  }

  function clearGrantTimers(state) {
    if (state.keepaliveTimer) {
      clearInterval(state.keepaliveTimer);
      state.keepaliveTimer = null;
    }
    if (state.expiryTimer) {
      clearTimeout(state.expiryTimer);
      state.expiryTimer = null;
    }
  }

  async function terminateGrantProcesses(grantId, reason, jti = null, options = {}) {
    const persistRevocation = options.persistRevocation !== false;
    const alreadyRevoked = Boolean(jti && revokedJtis.has(jti));
    let newlyPersistedRevocation = false;
    if (persistRevocation && jti && UUID_PATTERN.test(jti) && !alreadyRevoked) {
      revokedJtis.add(jti);
      persistRevokedJtis();
      newlyPersistedRevocation = true;
    }

    const existingTermination = inFlightTerminations.get(grantId);
    if (existingTermination) {
      const result = await existingTermination;
      if (newlyPersistedRevocation) {
        appendAudit("system", "grant_revoked", { grantId, jti, reason, killedPids: 0 }, grantId);
        return { killedPids: result.killedPids, idempotent: false };
      }
      return { killedPids: result.killedPids, idempotent: true };
    }

    const state = activeGrants.get(grantId);
    if (persistRevocation && alreadyRevoked && !state) {
      return { killedPids: 0, idempotent: true };
    }
    if (!persistRevocation && !state) {
      return { killedPids: 0, idempotent: true };
    }

    // Claim and remove active grant state synchronously before awaiting child exit so
    // concurrent revocations, expirations, or shutdowns never double-signal or double-audit.
    if (state) {
      activeGrants.delete(grantId);
      clearGrantTimers(state);
    }

    const terminationPromise = (async () => {
      let killedPids = 0;
      if (state) {
        const children = [...state.children];
        const waiters = [];
        for (const child of children) {
          if (isChildRunning(child)) {
            killedPids += 1;
            signalChildGroup(child, "SIGTERM");
            waiters.push(
              new Promise((resolve) => {
                let settled = false;
                const done = () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(forceKillTimer);
                  resolve();
                };
                child.once("exit", done);
                child.once("error", done);
                const forceKillTimer = setTimeout(() => {
                  if (isChildRunning(child)) {
                    signalChildGroup(child, "SIGKILL");
                  }
                  setTimeout(done, 50).unref();
                }, killGraceMs);
              }),
            );
          }
        }
        await Promise.all(waiters);
      }
      const auditChannel = persistRevocation ? "grant_revoked" : "grant_terminated";
      appendAudit(
        "system",
        auditChannel,
        { grantId, jti, reason, killedPids, persistedRevocation: persistRevocation },
        grantId,
      );
      return { killedPids, idempotent: false };
    })();

    inFlightTerminations.set(grantId, terminationPromise);
    try {
      return await terminationPromise;
    } finally {
      if (inFlightTerminations.get(grantId) === terminationPromise) {
        inFlightTerminations.delete(grantId);
      }
    }
  }

  function registerGrantChild(grantId, jti, exp, child) {
    if (revokedJtis.has(jti)) {
      signalChildGroup(child, "SIGKILL");
      return;
    }
    let state = activeGrants.get(grantId);
    if (!state) {
      state = { jti, exp, children: new Set(), keepaliveTimer: null, expiryTimer: null };
      activeGrants.set(grantId, state);
      const remainingMs = Math.min(
        Math.max(50, (exp - nowSecondsFn()) * 1000),
        MAX_BREAK_GLASS_TTL_SECONDS * 1000,
      );
      state.expiryTimer = setTimeout(() => {
        terminateGrantProcesses(grantId, "grant_expired", jti).catch(() => {});
      }, remainingMs);
      state.expiryTimer.unref();

      if (keepaliveCheck) {
        state.keepaliveTimer = setInterval(async () => {
          try {
            const active = await keepaliveCheck({ grantId, jti, instanceId: config.instanceId });
            if (!active) {
              await terminateGrantProcesses(grantId, "keepalive_denied", jti);
            }
          } catch {
            await terminateGrantProcesses(grantId, "keepalive_timeout", jti);
          }
        }, keepaliveIntervalMs);
        state.keepaliveTimer.unref();
      }
    }
    state.children.add(child);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      const current = activeGrants.get(grantId);
      if (!current || current !== state) return;
      current.children.delete(child);
      if (current.children.size === 0) {
        clearGrantTimers(current);
        activeGrants.delete(grantId);
      }
    };
    child.once("exit", cleanup);
    child.once("error", cleanup);
  }

  function runBoundedProcess(resolvedExecutable, args, auth, channel, rawTimeoutMs = 15_000) {
    return new Promise((resolve) => {
      const grantId = auth.actorClass === "break_glass" ? auth.payload.grantId : null;
      if (grantId) {
        const existing = activeGrants.get(grantId);
        if (existing && existing.children.size >= auth.payload.maxConcurrentSessions) {
          appendAudit("denied", channel, { reason: "max_concurrent_sessions", grantId }, grantId);
          resolve({ status: 429, body: { error: "max_concurrent_sessions" } });
          return;
        }
      }

      const requestedTimeoutMs =
        typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) ? rawTimeoutMs : 15_000;
      const grantRemainingMs = Math.max(100, (auth.payload.exp - nowSecondsFn()) * 1000);
      const effectiveTimeoutMs = Math.min(Math.max(requestedTimeoutMs, 100), 60_000, grantRemainingMs);

      const spawnOpts = {
        cwd: workspaceDir,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          HOME: workspaceDir,
          LANG: "C.UTF-8",
        },
      };

      const spawnSpec = buildPrivilegeDroppedSpawnSpec({
        resolvedExecutable,
        args,
        execUid,
        execGid,
        setprivPath,
      });
      if (spawnSpec.usesSetpriv && !fs.existsSync(spawnSpec.command)) {
        appendAudit("denied", channel, { reason: "exec_isolation_unavailable", grantId }, grantId);
        resolve({ status: 500, body: { error: "exec_isolation_unavailable" } });
        return;
      }

      const child = spawn(spawnSpec.command, spawnSpec.argv, spawnOpts);
      if (grantId) {
        registerGrantChild(grantId, auth.payload.jti, auth.payload.exp, child);
      }

      const stdoutChunks = [];
      const stderrChunks = [];
      let outBytes = 0;
      let errBytes = 0;

      child.stdout.on("data", (chunk) => {
        if (outBytes < MAX_OUTPUT_BYTES) {
          stdoutChunks.push(chunk.subarray(0, MAX_OUTPUT_BYTES - outBytes));
          outBytes += chunk.length;
        }
      });
      child.stderr.on("data", (chunk) => {
        if (errBytes < MAX_OUTPUT_BYTES) {
          stderrChunks.push(chunk.subarray(0, MAX_OUTPUT_BYTES - errBytes));
          errBytes += chunk.length;
        }
      });

      // Constant-interval deadline watchdog avoids user-controlled timer durations.
      const deadlineMs = Date.now() + effectiveTimeoutMs;
      const graceMs = Math.min(killGraceMs, 1_000);
      let sigtermSentAtMs = null;
      const watchdog = setInterval(() => {
        const nowMs = Date.now();
        if (sigtermSentAtMs === null) {
          if (nowMs >= deadlineMs) {
            sigtermSentAtMs = nowMs;
            signalChildGroup(child, "SIGTERM");
          }
        } else if (nowMs - sigtermSentAtMs >= graceMs) {
          if (isChildRunning(child)) {
            signalChildGroup(child, "SIGKILL");
          }
          clearInterval(watchdog);
        }
      }, EXEC_WATCHDOG_INTERVAL_MS);
      watchdog.unref();

      let settled = false;
      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        appendAudit(
          auth.actorClass,
          channel,
          { argv: [resolvedExecutable, ...args], spawnError: err.code ?? "spawn_failed" },
          grantId,
        );
        resolve({ status: 400, body: { error: "exec_failed", code: err.code ?? "spawn_failed" } });
      });

      child.once("close", (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        // Ensure no backgrounded grandchild survives in the detached process group.
        signalChildGroup(child, "SIGKILL");
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const receipt = {
          exitCode: exitCode ?? -1,
          signal: signal ?? null,
          stdoutSha256: sha256Hex(stdout),
          stderrSha256: sha256Hex(stderr),
        };
        appendAudit(auth.actorClass, channel, { argv: [resolvedExecutable, ...args], ...receipt }, grantId);
        resolve({ status: 200, body: { ...receipt, stdout, stderr } });
      });
    });
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/v1/health") {
      respondJson(res, 200, {
        status: "ok",
        instanceId: config.instanceId,
        guestPubkeySha256,
        strictOwnerKeyMode,
        activeGrants: activeGrants.size,
        auditEntries: auditEntries.length,
      });
      return;
    }

    if (method === "GET" && url.pathname === "/v1/lockdown-receipt") {
      respondJson(res, 200, {
        guestPublicKeyPem,
        receipt: buildLockdownReceipt(),
      });
      return;
    }

    if (method === "GET" && url.pathname === "/v1/audit-log") {
      const auth = authenticateRequest(req, null);
      if (!auth.ok) {
        respondJson(res, auth.status, { error: auth.code });
        return;
      }
      if (auth.actorClass === "break_glass" && !auth.payload.scopes.includes("logs:read")) {
        appendAudit("denied", "audit-log", { reason: "scope_denied" }, auth.payload.grantId);
        respondJson(res, 403, { error: "scope_denied" });
        return;
      }
      const sinceSeqRaw = Number(url.searchParams.get("sinceSeq") ?? "0");
      const limitRaw = Number(url.searchParams.get("limit") ?? String(DEFAULT_AUDIT_PAGE_LIMIT));
      const sinceSeq = Number.isInteger(sinceSeqRaw) && sinceSeqRaw >= 0 ? sinceSeqRaw : 0;
      const limit = Number.isInteger(limitRaw)
        ? Math.min(Math.max(limitRaw, 1), MAX_AUDIT_PAGE_LIMIT)
        : DEFAULT_AUDIT_PAGE_LIMIT;
      const filtered = auditEntries.filter((e) => e.seq > sinceSeq);
      const page = filtered.slice(0, limit);
      respondJson(res, 200, {
        instanceId: config.instanceId,
        guestPublicKeyPem,
        guestPubkeySha256,
        entries: page,
        hasMore: filtered.length > limit,
      });
      return;
    }

    if (method === "POST" && url.pathname === "/v1/revocations") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        respondJson(res, 400, { error: err.message });
        return;
      }
      const { grantId, jti, revokedAt, signature } = body ?? {};
      if (
        typeof grantId !== "string" ||
        !grantId ||
        typeof jti !== "string" ||
        !UUID_PATTERN.test(jti) ||
        typeof revokedAt !== "string" ||
        typeof signature !== "string"
      ) {
        appendAudit("denied", "revocation", { reason: "malformed_revocation" }, null, true);
        respondJson(res, 400, { error: "malformed_revocation" });
        return;
      }
      const message = Buffer.from(
        `${REVOKE_SIGN_DOMAIN}${canonicalJson({
          grantId,
          instanceId: config.instanceId,
          jti,
          revokedAt,
        })}`,
        "utf8",
      );
      const sigBytes = Buffer.from(signature, "base64url");
      const validCp =
        sigBytes.length === ED25519_SIG_BYTES &&
        sigBytes.toString("base64url") === signature &&
        cryptoVerify(null, message, cpPubKey, sigBytes);
      const validOwner =
        ownerPubKey !== null &&
        sigBytes.length === ED25519_SIG_BYTES &&
        sigBytes.toString("base64url") === signature &&
        cryptoVerify(null, message, ownerPubKey, sigBytes);
      if (!validCp && !validOwner) {
        appendAudit("denied", "revocation", { reason: "invalid_revocation_signature", grantId }, null, true);
        respondJson(res, 403, { error: "invalid_revocation_signature" });
        return;
      }
      const { killedPids } = await terminateGrantProcesses(grantId, "owner_revoked", jti);
      respondJson(res, 200, { status: "revoked", grantId, jti, killedPids });
      return;
    }

    if (method === "POST" && url.pathname === "/v1/logs/read") {
      const auth = authenticateRequest(req, "logs:read");
      if (!auth.ok) {
        respondJson(res, auth.status, { error: auth.code });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        respondJson(res, 400, { error: err.message });
        return;
      }
      const readRes = readContainedRegularFileBounded(logDir, body?.file, MAX_LOG_READ_BYTES);
      if (!readRes.ok) {
        appendAudit("denied", "logs:read", { reason: readRes.reason }, auth.payload?.grantId ?? null);
        respondJson(res, 403, { error: "path_denied", reason: readRes.reason });
        return;
      }
      const content = redactLogText(readRes.buffer.toString("utf8"));
      appendAudit(
        auth.actorClass,
        "logs:read",
        { file: readRes.relativePath, bytes: Buffer.byteLength(content, "utf8") },
        auth.payload?.grantId ?? null,
      );
      respondJson(res, 200, { file: readRes.relativePath, content });
      return;
    }

    if (method === "POST" && url.pathname === "/v1/files/read") {
      const auth = authenticateRequest(req, "files:read");
      if (!auth.ok) {
        respondJson(res, auth.status, { error: auth.code });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        respondJson(res, 400, { error: err.message });
        return;
      }
      const readRes = readContainedRegularFileBounded(workspaceDir, body?.path, MAX_FILE_READ_BYTES);
      if (!readRes.ok) {
        appendAudit("denied", "files:read", { reason: readRes.reason }, auth.payload?.grantId ?? null);
        respondJson(res, 403, { error: "path_denied", reason: readRes.reason });
        return;
      }
      appendAudit(
        auth.actorClass,
        "files:read",
        { path: readRes.relativePath, bytes: readRes.buffer.length },
        auth.payload?.grantId ?? null,
      );
      respondJson(res, 200, { path: readRes.relativePath, content: readRes.buffer.toString("utf8") });
      return;
    }

    if (method === "POST" && url.pathname === "/v1/exec") {
      const auth = authenticateRequest(req, "exec:bounded");
      if (!auth.ok) {
        respondJson(res, auth.status, { error: auth.code });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        respondJson(res, 400, { error: err.message });
        return;
      }
      const argv = body?.argv;
      if (
        !Array.isArray(argv) ||
        argv.length === 0 ||
        argv.length > 64 ||
        argv.some(
          (item) => typeof item !== "string" || item.length === 0 || item.length > 2048 || item.includes("\0"),
        )
      ) {
        appendAudit("denied", "exec:bounded", { reason: "invalid_argv" }, auth.payload?.grantId ?? null);
        respondJson(res, 400, { error: "invalid_argv" });
        return;
      }
      if (
        body?.timeoutMs !== undefined &&
        (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0)
      ) {
        appendAudit("denied", "exec:bounded", { reason: "invalid_timeout" }, auth.payload?.grantId ?? null);
        respondJson(res, 400, { error: "invalid_timeout" });
        return;
      }
      const resolvedExec = resolveSystemExecutable(argv[0]);
      if (!resolvedExec) {
        appendAudit("denied", "exec:bounded", { reason: "executable_not_allowed" }, auth.payload?.grantId ?? null);
        respondJson(res, 403, { error: "executable_not_allowed" });
        return;
      }
      const result = await runBoundedProcess(resolvedExec, argv.slice(1), auth, "exec:bounded", body?.timeoutMs);
      respondJson(res, result.status, result.body);
      return;
    }

    if (method === "POST" && url.pathname === "/v1/network/diag") {
      const auth = authenticateRequest(req, "network:diag");
      if (!auth.ok) {
        respondJson(res, auth.status, { error: auth.code });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        respondJson(res, 400, { error: err.message });
        return;
      }
      const validated = validateNetworkDiagCommand(String(body?.program ?? ""), body?.args);
      if (!validated.ok) {
        appendAudit(
          "denied",
          "network:diag",
          { reason: validated.reason, program: String(body?.program ?? "") },
          auth.payload?.grantId ?? null,
        );
        respondJson(res, 403, { error: validated.reason });
        return;
      }
      const [cmd, ...cmdArgs] = validated.argv;
      const resolvedDiagExec = resolveSystemExecutable(cmd);
      if (!resolvedDiagExec) {
        appendAudit("denied", "network:diag", { reason: "executable_not_found", program: cmd }, auth.payload?.grantId ?? null);
        respondJson(res, 400, { error: "exec_failed", code: "ENOENT" });
        return;
      }
      const result = await runBoundedProcess(resolvedDiagExec, cmdArgs, auth, "network:diag", 10_000);
      respondJson(res, result.status, result.body);
      return;
    }

    respondJson(res, 404, { error: "not_found" });
  }

  const server = http.createServer((req, res) => {
    if (closing) {
      respondJson(res, 503, { error: "shutting_down" });
      return;
    }
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        respondJson(res, 500, { error: "internal_error" });
      }
    });
  });

  return {
    server,
    guestPublicKeyPem,
    guestPubkeySha256,
    accessdSha256,
    buildLockdownReceipt,
    getAuditEntries: () => [...auditEntries],
    getRevokedJtis: () => new Set(revokedJtis),
    terminateGrantProcesses,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({ host, port: typeof addr === "object" && addr ? addr.port : port });
        });
      });
    },
    async close() {
      closing = true;
      const serverClosed = new Promise((resolve) => server.close(() => resolve()));
      server.closeIdleConnections?.();
      for (const [grantId, state] of [...activeGrants.entries()]) {
        await terminateGrantProcesses(grantId, "daemon_shutdown", state.jti, {
          persistRevocation: false,
        });
      }
      server.closeIdleConnections?.();
      const drainFallback = setTimeout(() => {
        server.closeAllConnections?.();
      }, 250);
      drainFallback.unref();
      try {
        await serverClosed;
      } finally {
        clearTimeout(drainFallback);
      }
    },
  };
}

export function signRevocationNotice({ grantId, instanceId, jti, revokedAt, privateKeyPem }) {
  const key = createPrivateKey(privateKeyPem);
  const message = Buffer.from(
    `${REVOKE_SIGN_DOMAIN}${canonicalJson({ grantId, instanceId, jti, revokedAt })}`,
    "utf8",
  );
  return cryptoSign(null, message, key).toString("base64url");
}

export function signKeepaliveResponse({ instanceId, grantId, jti, active, checkedAt, privateKeyPem }) {
  const key = createPrivateKey(privateKeyPem);
  const message = Buffer.from(
    `${KEEPALIVE_SIGN_DOMAIN}${canonicalJson({ active, checkedAt, grantId, instanceId, jti })}`,
    "utf8",
  );
  return cryptoSign(null, message, key).toString("base64url");
}

export function verifySignedKeepaliveResponse(body, expected, cpPubKey, nowSeconds) {
  if (
    !body ||
    body.active !== true ||
    body.instanceId !== expected.instanceId ||
    body.grantId !== expected.grantId ||
    body.jti !== expected.jti ||
    !Number.isInteger(body.checkedAt) ||
    Math.abs(nowSeconds - body.checkedAt) > KEEPALIVE_MAX_AGE_SECONDS ||
    typeof body.signature !== "string"
  ) {
    return false;
  }
  const sigBytes = Buffer.from(body.signature, "base64url");
  if (sigBytes.length !== ED25519_SIG_BYTES || sigBytes.toString("base64url") !== body.signature) {
    return false;
  }
  const message = Buffer.from(
    `${KEEPALIVE_SIGN_DOMAIN}${canonicalJson({
      active: body.active,
      checkedAt: body.checkedAt,
      grantId: body.grantId,
      instanceId: body.instanceId,
      jti: body.jti,
    })}`,
    "utf8",
  );
  return cryptoVerify(null, message, cpPubKey, sigBytes);
}

export function signOwnerWorkloadToken({
  jti,
  sub,
  aud,
  guestPubkeySha256,
  env,
  scopes,
  iat,
  exp,
  privateKeyPem,
}) {
  const key = createPrivateKey(privateKeyPem);
  const payloadBytes = Buffer.from(
    JSON.stringify({ jti, sub, aud, guestPubkeySha256, env, scopes, iat, exp }),
    "utf8",
  );
  const sig = cryptoSign(
    null,
    Buffer.concat([Buffer.from(WORKLOAD_SIGN_DOMAIN, "utf8"), payloadBytes]),
    key,
  );
  return `hwo_${payloadBytes.toString("base64url")}.${sig.toString("base64url")}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const cpPubPem =
    env.HIVRA_CP_PUBLIC_KEY_PEM ??
    (env.HIVRA_CP_PUBLIC_KEY_FILE ? fs.readFileSync(env.HIVRA_CP_PUBLIC_KEY_FILE, "utf8") : "");
  let ownerPubPem = env.HIVRA_OWNER_AUTH_PUBLIC_KEY_PEM;
  if (!ownerPubPem && env.HIVRA_OWNER_AUTH_PUBLIC_KEY_FILE) {
    if (!fs.existsSync(env.HIVRA_OWNER_AUTH_PUBLIC_KEY_FILE)) {
      throw new Error(`HIVRA_OWNER_AUTH_PUBLIC_KEY_FILE not found: ${env.HIVRA_OWNER_AUTH_PUBLIC_KEY_FILE}`);
    }
    ownerPubPem = fs.readFileSync(env.HIVRA_OWNER_AUTH_PUBLIC_KEY_FILE, "utf8");
  }

  const keepaliveUrlRaw = (env.HIVRA_KEEPALIVE_URL ?? "").trim();
  let keepaliveCheck = null;
  if (keepaliveUrlRaw) {
    const parsedKeepaliveUrl = new URL(keepaliveUrlRaw);
    const isHttps = parsedKeepaliveUrl.protocol === "https:";
    const isLoopbackHttp = parsedKeepaliveUrl.protocol === "http:" && isLoopbackHost(parsedKeepaliveUrl.hostname);
    if (!isHttps && !isLoopbackHttp) {
      throw new Error("HIVRA_KEEPALIVE_URL must use https (or http on loopback only).");
    }
    const cpKeyForKeepalive = createPublicKey(cpPubPem);
    keepaliveCheck = async ({ grantId, jti, instanceId }) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      try {
        const res = await fetch(parsedKeepaliveUrl.toString(), {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grantId, jti, instanceId }),
          signal: controller.signal,
        });
        if (!res.ok) return false;
        const body = await res.json();
        return verifySignedKeepaliveResponse(
          body,
          { instanceId, grantId, jti },
          cpKeyForKeepalive,
          Math.floor(Date.now() / 1000),
        );
      } finally {
        clearTimeout(timeout);
      }
    };
  }

  const killGraceMs = env.HIVRA_KILL_GRACE_MS ? Number(env.HIVRA_KILL_GRACE_MS) : undefined;
  const keepaliveIntervalMs = env.HIVRA_KEEPALIVE_INTERVAL_MS
    ? Number(env.HIVRA_KEEPALIVE_INTERVAL_MS)
    : undefined;
  const execUid = env.HIVRA_EXEC_UID !== undefined ? Number(env.HIVRA_EXEC_UID) : undefined;
  const execGid = env.HIVRA_EXEC_GID !== undefined ? Number(env.HIVRA_EXEC_GID) : undefined;
  const testSetprivPath =
    env.NODE_ENV === "test" &&
    (typeof process.getuid !== "function" || process.getuid() !== 0) &&
    typeof env.HIVRA_SETPRIV_PATH === "string" &&
    env.HIVRA_SETPRIV_PATH.trim()
      ? env.HIVRA_SETPRIV_PATH.trim()
      : undefined;

  const daemon = createHivraAccessDaemon({
    instanceId: env.HIVRA_INSTANCE_ID ?? "",
    tenantId: env.HIVRA_TENANT_ID ?? "",
    stateDir: env.HIVRA_ACCESSD_STATE_DIR ?? "/var/lib/hivra-accessd",
    workspaceDir: env.HIVRA_WORKSPACE_DIR ?? "/var/lib/hivra-workspace",
    logDir: env.HIVRA_LOG_DIR ?? "/var/log/hivra",
    controlPlanePublicKeyPem: cpPubPem,
    ownerAuthPublicKeyPem: ownerPubPem,
    strictOwnerKeyMode: env.HIVRA_STRICT_OWNER_KEY_MODE === "true",
    expectedEnvironment: env.HIVRA_ENV === "canary" ? "canary" : "live",
    ...(Number.isFinite(killGraceMs) && killGraceMs > 0 ? { killGraceMs } : {}),
    ...(Number.isFinite(keepaliveIntervalMs) && keepaliveIntervalMs > 0 ? { keepaliveIntervalMs } : {}),
    ...(keepaliveCheck ? { keepaliveCheck } : {}),
    ...(Number.isInteger(execUid) && execUid > 0 ? { execUid } : {}),
    ...(Number.isInteger(execGid) && execGid > 0 ? { execGid } : {}),
    ...(testSetprivPath ? { setprivPath: testSetprivPath } : {}),
    lockdownPosture: {
      luksActive: env.HIVRA_LUKS_ACTIVE === "true",
      luksUuid: env.HIVRA_LUKS_UUID ?? null,
      sshKeysPurged: env.HIVRA_SSH_KEYS_PURGED === "true",
      cloudInitDisabled: env.HIVRA_CLOUD_INIT_DISABLED === "true",
      qgaExecDisabled: env.HIVRA_QGA_EXEC_DISABLED === "true",
      serialConsoleDisabled: env.HIVRA_SERIAL_CONSOLE_DISABLED === "true",
    },
  });
  const rawPort = (env.HIVRA_ACCESSD_PORT ?? "").trim();
  const port = rawPort !== "" ? Number(rawPort) : 18081;
  const host = env.HIVRA_ACCESSD_HOST ?? "127.0.0.1";
  const shutdown = () => {
    daemon.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  daemon.listen(port, host).then(({ host: h, port: p }) => {
    process.stdout.write(`hivra-accessd listening on ${h}:${p} (${daemon.guestPubkeySha256})\n`);
  });
}
