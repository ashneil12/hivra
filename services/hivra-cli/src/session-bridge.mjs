import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const PERMISSION_TIERS = ["observe", "workspace-coop", "fleet-operator"];

const PERMISSION_TIER_RANK = {
  observe: 0,
  "workspace-coop": 1,
  "fleet-operator": 2,
};

export function parseWakeTierCap(env = process.env) {
  if (typeof env?.HIVRA_WAKE_TIER_CAP !== "string") return null;
  const raw = env.HIVRA_WAKE_TIER_CAP.trim().toLowerCase();
  if (!raw) return null;
  // Fail closed to "observe" on malformed/unknown non-empty cap values.
  return Object.prototype.hasOwnProperty.call(PERMISSION_TIER_RANK, raw) ? raw : "observe";
}

const READ_ONLY_METHODS = new Set([
  "health",
  "server.version",
  "server.status",
  "session.list",
  "session.view",
  "block.inspect",
  "block.capture",
  "block.wait",
  "inbox.list",
  "forward.list",
  "ui.pending",
  "action.list",
  "api.list",
  "api.describe",
]);

export function normalizePermissionTier(tier) {
  const normalized = String(tier || "").trim().toLowerCase();
  if (!PERMISSION_TIERS.includes(normalized)) {
    throw new Error(
      `Invalid permission tier "${tier}". Choose one of: ${PERMISSION_TIERS.join(", ")}.`,
    );
  }
  return normalized;
}

export function resolveAgentPolicyPath({ homeDir, env = process.env } = {}) {
  const explicitHome = typeof homeDir === "string" && homeDir.trim() ? homeDir.trim() : null;
  const effectiveHome = explicitHome || os.homedir();
  const rawXdg = typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME.trim() : "";
  const isInheritedAmbientXdg =
    Boolean(explicitHome) &&
    explicitHome !== os.homedir() &&
    Boolean(rawXdg) &&
    rawXdg === String(process.env.XDG_CONFIG_HOME || "").trim();
  const xdgConfig = rawXdg && !isInheritedAmbientXdg ? rawXdg : path.join(effectiveHome, ".config");
  return path.join(xdgConfig, "hivra", "agent-policy.json");
}

export function readAgentPolicy({ homeDir = os.homedir(), env = process.env, ignoreWakeTierCap = false } = {}) {
  const policyPath = resolveAgentPolicyPath({ homeDir, env });
  let disk = { tier: "observe", exists: false, path: policyPath };
  if (fs.existsSync(policyPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(policyPath, "utf8"));
      const tier = typeof parsed?.tier === "string" ? parsed.tier.trim().toLowerCase() : "";
      if (PERMISSION_TIERS.includes(tier)) {
        disk = { tier, exists: true, path: policyPath, updatedAt: parsed.updated_at || null };
      } else {
        disk = { tier: "observe", exists: true, path: policyPath, invalid: true };
      }
    } catch {
      // Fall back to safe read-only default on corrupt policy file.
      disk = { tier: "observe", exists: true, path: policyPath, invalid: true };
    }
  }
  const base = { ...disk, diskTier: disk.tier, diskExists: disk.exists };
  if (ignoreWakeTierCap) return base;
  const cap = parseWakeTierCap(env);
  if (!cap) return base;
  if (!disk.exists) {
    // Only enforce observe lockout on missing-policy machines when cap itself is "observe".
    return {
      ...base,
      tier: "observe",
      wakeTierCap: cap,
      exists: cap === "observe",
    };
  }
  const clampedRank = Math.min(PERMISSION_TIER_RANK[disk.tier] ?? 0, PERMISSION_TIER_RANK[cap] ?? 0);
  const clampedTier = PERMISSION_TIERS[clampedRank] || "observe";
  return {
    ...base,
    tier: clampedTier,
    wakeTierCap: cap,
    exists: true,
  };
}

export function writeAgentPolicy(tier, { homeDir = os.homedir(), env = process.env } = {}) {
  const validated = normalizePermissionTier(tier);
  const policyPath = resolveAgentPolicyPath({ homeDir, env });
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(policyPath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error(`Refusing to write agent policy to non-regular or symlinked path: ${policyPath}`);
  }
  fs.mkdirSync(path.dirname(policyPath), { recursive: true, mode: 0o700 });
  const payload = {
    tier: validated,
    updated_at: new Date().toISOString(),
  };
  const tmp = `${policyPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Ignore on platforms without POSIX chmod.
    }
    fs.renameSync(tmp, policyPath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
  return { tier: validated, path: policyPath };
}

export function resolveSessionSocketPath({ homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof env?.HIVRA_SERVER === "string" && env.HIVRA_SERVER.trim()) {
    return env.HIVRA_SERVER.trim();
  }
  if (typeof env?.HIVRA_RUNTIME_DIR === "string" && env.HIVRA_RUNTIME_DIR.trim()) {
    return path.join(env.HIVRA_RUNTIME_DIR.trim(), "sessiond.sock");
  }
  if (typeof env?.XDG_RUNTIME_DIR === "string" && env.XDG_RUNTIME_DIR.trim()) {
    return path.join(env.XDG_RUNTIME_DIR.trim(), "hivra", "sessiond.sock");
  }
  return path.join(homeDir, ".local", "state", "hivra", "run", "sessiond.sock");
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const companionBinaryCache = new Map();
const COMPANION_CACHE_TTL_MS = 10_000;
const MAX_COMPANION_CACHE_ENTRIES = 128;

export function findCompanionBinary(name, { homeDir = os.homedir(), env = process.env } = {}) {
  const pathKey = typeof env?.PATH === "string" ? env.PATH : "";
  const cacheKey = `${name}\0${homeDir}\0${pathKey}`;
  const cached = companionBinaryCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.checkedAt < COMPANION_CACHE_TTL_MS) {
    if (!cached.bin || fs.existsSync(cached.bin)) {
      return cached.bin;
    }
  }

  const pathDirs = pathKey ? pathKey.split(path.delimiter).filter(Boolean) : [];
  const binNames = process.platform === "win32" && !path.extname(name) ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  const searchDirs = [path.join(homeDir, ".local", "bin"), path.join(homeDir, ".hivra", "bin"), ...pathDirs];
  const candidates = [];
  for (const dir of searchDirs) {
    for (const bn of binNames) candidates.push(path.join(dir, bn));
  }
  const seen = new Set();
  let found = null;
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutableFile(candidate)) {
      found = candidate;
      break;
    }
  }
  companionBinaryCache.delete(cacheKey);
  if (companionBinaryCache.size >= MAX_COMPANION_CACHE_ENTRIES) {
    for (const [k, v] of companionBinaryCache) {
      if (now - v.checkedAt >= COMPANION_CACHE_TTL_MS) companionBinaryCache.delete(k);
    }
    while (companionBinaryCache.size >= MAX_COMPANION_CACHE_ENTRIES) {
      const oldest = companionBinaryCache.keys().next().value;
      if (oldest === undefined) break;
      companionBinaryCache.delete(oldest);
    }
  }
  companionBinaryCache.set(cacheKey, { bin: found, checkedAt: now });
  return found;
}

function unixHttpRequest({ socketPath, method = "GET", reqPath, body = null, token = "", timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {};
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const MAX_RESP_BYTES = 16 * 1024 * 1024;
    const req = http.request({ socketPath, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      let totalBytes = 0;
      res.on("error", reject);
      res.on("data", (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESP_BYTES) {
          req.destroy(new Error("Terminal daemon response exceeded maximum allowed size."));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = { raw };
        }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out talking to Hivra terminal daemon after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

export async function checkSessionDaemonHealth({
  socketPath,
  homeDir = os.homedir(),
  env = process.env,
  timeoutMs = 400,
} = {}) {
  const resolvedSocket = socketPath || resolveSessionSocketPath({ homeDir, env });
  if (!fs.existsSync(resolvedSocket)) {
    return { running: false, socketPath: resolvedSocket };
  }
  try {
    const res = await unixHttpRequest({
      socketPath: resolvedSocket,
      method: "GET",
      reqPath: "/v1/health",
      timeoutMs,
    });
    if (res.status >= 200 && res.status < 300) {
      return {
        running: true,
        socketPath: resolvedSocket,
        ...(res.body && typeof res.body === "object" ? res.body : {}),
      };
    }
    return { running: false, socketPath: resolvedSocket, status: res.status };
  } catch {
    return { running: false, socketPath: resolvedSocket };
  }
}

export async function ensureSessionDaemon({
  socketPath,
  homeDir = os.homedir(),
  env = process.env,
  tier,
  binaryPath,
  timeoutMs = 2500,
} = {}) {
  const resolvedSocket = socketPath || resolveSessionSocketPath({ homeDir, env });
  const initial = await checkSessionDaemonHealth({ socketPath: resolvedSocket, homeDir, env, timeoutMs: 400 });
  if (initial.running) {
    return { started: false, socketPath: resolvedSocket, health: initial };
  }

  const daemonBin = binaryPath || findCompanionBinary("hivra-sessiond", { homeDir, env });
  if (!daemonBin) {
    throw new Error(
      "Hivra's local persistent terminal daemon (hivra-sessiond) is not installed on this machine yet. Cloud sandboxes and paired hosts still work; to enable persistent local terminals, install hivra-sessiond into ~/.local/bin.",
    );
  }

  const maxSunPathBytes = process.platform === "darwin" ? 104 : 108;
  if (process.platform !== "win32" && Buffer.byteLength(resolvedSocket, "utf8") >= maxSunPathBytes) {
    throw new Error(
      `Session daemon socket path exceeds Unix sun_path limit (${maxSunPathBytes} bytes): ${resolvedSocket}. Set HIVRA_SERVER or HIVRA_RUNTIME_DIR to a shorter directory.`,
    );
  }

  fs.mkdirSync(path.dirname(resolvedSocket), { recursive: true, mode: 0o700 });
  const effectiveTier = tier || readAgentPolicy({ homeDir, env }).tier;
  const child = spawn(
    daemonBin,
    ["--socket", resolvedSocket, "--auto-exit", "--tier", effectiveTier],
    {
      detached: true,
      stdio: "ignore",
      env: { ...env },
    },
  );
  let spawnError = null;
  let earlyExit = null;
  child.once("error", (err) => { spawnError = err; });
  child.once("exit", (code, signal) => { earlyExit = { code, signal }; });
  child.unref();

  const pollSteps = [15, 25, 40, 60, 80];
  let stepIdx = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(`Failed to spawn hivra-sessiond: ${spawnError.message}`);
    }
    if (earlyExit) {
      const healthNow = await checkSessionDaemonHealth({ socketPath: resolvedSocket, homeDir, env, timeoutMs: 250 });
      if (healthNow.running) {
        return { started: true, socketPath: resolvedSocket, health: healthNow };
      }
      throw new Error(
        `hivra-sessiond exited prematurely (code=${earlyExit.code ?? "null"}, signal=${earlyExit.signal ?? "null"}) before becoming ready at ${resolvedSocket}.`,
      );
    }
    const delay = pollSteps[Math.min(stepIdx, pollSteps.length - 1)];
    stepIdx += 1;
    await new Promise((r) => setTimeout(r, delay));
    const health = await checkSessionDaemonHealth({ socketPath: resolvedSocket, homeDir, env, timeoutMs: 350 });
    if (health.running) {
      return { started: true, socketPath: resolvedSocket, health };
    }
  }
  throw new Error(`Could not start Hivra's persistent terminal daemon at ${resolvedSocket}.`);
}

function assertMethodPermitted(method, { homeDir = os.homedir(), env = process.env, tier } = {}) {
  if (READ_ONLY_METHODS.has(method)) {
    return;
  }
  const activeTier = tier ? normalizePermissionTier(tier) : readAgentPolicy({ homeDir, env }).tier;
  if (activeTier === "observe") {
    throw new Error(
      `Permission denied: this machine is currently set to read-only ("observe") mode for coding agents, so "${method}" is blocked. Ask the user for permission to upgrade by running: hivra setup --tier workspace-coop`,
    );
  }
}

const DAEMON_UNAVAILABLE_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ENOTSOCK",
  "ECONNRESET",
  "EPIPE",
]);

function isDaemonUnavailableError(err) {
  return Boolean(err && typeof err.code === "string" && DAEMON_UNAVAILABLE_CODES.has(err.code));
}

async function requestWithAutoStart(reqOpts, { socketPath, homeDir, env, tier, autoStart }) {
  try {
    return await unixHttpRequest({ socketPath, ...reqOpts });
  } catch (err) {
    if (!autoStart || !isDaemonUnavailableError(err)) {
      throw err;
    }
    await ensureSessionDaemon({ socketPath, homeDir, env, tier });
    return await unixHttpRequest({ socketPath, ...reqOpts });
  }
}

export async function callSessionApi(
  method,
  params = {},
  {
    socketPath,
    homeDir = os.homedir(),
    env = process.env,
    tier,
    token = env?.HIVRA_SESSIOND_TOKEN || "",
    autoStart = true,
    timeoutMs = 15000,
  } = {},
) {
  assertMethodPermitted(method, { homeDir, env, tier });
  const resolvedSocket = socketPath || resolveSessionSocketPath({ homeDir, env });
  const res = await requestWithAutoStart(
    {
      method: "POST",
      reqPath: "/v1/api/call",
      body: { method, params },
      token,
      timeoutMs,
    },
    { socketPath: resolvedSocket, homeDir, env, tier, autoStart },
  );
  if (res.status >= 400 || (res.body && res.body.ok === false)) {
    const msg = res.body?.error || `Session daemon returned HTTP ${res.status}`;
    const err = new Error(msg);
    err.code = res.body?.code || "session_error";
    err.status = res.status;
    throw err;
  }
  return res.body?.result ?? res.body;
}

export async function listSessionApi({
  socketPath,
  homeDir = os.homedir(),
  env = process.env,
  token = env?.HIVRA_SESSIOND_TOKEN || "",
  autoStart = true,
} = {}) {
  const resolvedSocket = socketPath || resolveSessionSocketPath({ homeDir, env });
  const res = await requestWithAutoStart(
    {
      method: "GET",
      reqPath: "/v1/api/list",
      token,
    },
    { socketPath: resolvedSocket, homeDir, env, autoStart },
  );
  if (res.status >= 400) {
    throw new Error(res.body?.error || `Session daemon returned HTTP ${res.status}`);
  }
  return res.body?.result ?? res.body;
}

export async function describeSessionApi(
  methodName,
  {
    socketPath,
    homeDir = os.homedir(),
    env = process.env,
    token = env?.HIVRA_SESSIOND_TOKEN || "",
    autoStart = true,
  } = {},
) {
  const resolvedSocket = socketPath || resolveSessionSocketPath({ homeDir, env });
  const res = await requestWithAutoStart(
    {
      method: "GET",
      reqPath: `/v1/api/describe?method=${encodeURIComponent(String(methodName || ""))}`,
      token,
    },
    { socketPath: resolvedSocket, homeDir, env, autoStart },
  );
  if (res.status >= 400) {
    throw new Error(res.body?.error || `Session daemon returned HTTP ${res.status}`);
  }
  return res.body?.result ?? res.body;
}

export function runSessionCliPassthrough(
  argv,
  {
    homeDir = os.homedir(),
    env = process.env,
    stderr = process.stderr,
    spawnSyncImpl = spawnSync,
  } = {},
) {
  const bin = findCompanionBinary("hivra-session", { homeDir, env });
  if (!bin) {
    if (argv[0] === "hook") {
      return 0;
    }
    stderr.write(
      "Persistent local terminals require the hivra-session companion binary (not found in ~/.local/bin or PATH).\n" +
        "Build it from services/hivra-sessiond or run hivra doctor to check your setup.\n",
    );
    return 1;
  }
  const result = spawnSyncImpl(bin, argv, { stdio: "inherit", env });
  if (result.error) {
    stderr.write(`Failed to run hivra-session: ${result.error.message}\n`);
    return 1;
  }
  return typeof result.status === "number" ? result.status : 0;
}
