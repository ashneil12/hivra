import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GBRAIN_PINNED_VERSION = "v0.60.791.0";
export const GBRAIN_CHANNEL = "stable";

const ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export class RunnerHttpError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "RunnerHttpError";
    this.status = status;
  }
}

export function validateOrgId(orgId) {
  if (typeof orgId !== "string" || !ORG_ID_PATTERN.test(orgId)) {
    throw new RunnerHttpError(
      "Invalid orgId: must match /^[a-zA-Z0-9_-]{1,64}$/",
      400
    );
  }
  return orgId;
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function terminateChild(child, killGraceMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };

    child.once("exit", finish);
    child.once("error", finish);

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      finish();
    }, killGraceMs);
    timer.unref?.();
  });
}

export function createGbrainSupervisor(options = {}) {
  const baseEnv = options.env || process.env;
  const mcpToken = options.mcpToken ?? baseEnv.HIVRA_GBRAIN_MCP_TOKEN;
  const assignedOrg = options.orgId ?? baseEnv.HIVRA_GBRAIN_ORG_ID;
  const multiTenant =
    options.multiTenant !== undefined
      ? Boolean(options.multiTenant)
      : baseEnv.HIVRA_GBRAIN_MULTI_TENANT === "1" || baseEnv.HIVRA_GBRAIN_MULTI_TENANT === "true";
  if (assignedOrg) validateOrgId(assignedOrg);
  const databaseUrl =
    options.databaseUrl !== undefined
      ? options.databaseUrl
      : baseEnv.GBRAIN_DATABASE_URL || null;
  if (multiTenant && !assignedOrg && databaseUrl) {
    throw new Error(
      "HIVRA_GBRAIN_MULTI_TENANT=1 uses isolated per-org PGLite storage and must not share a single GBRAIN_DATABASE_URL",
    );
  }
  const gbrainBin = options.gbrainBin || process.env.GBRAIN_BIN || "gbrain";
  const dataRoot =
    options.dataRoot || process.env.GBRAIN_DATA_ROOT || "/var/lib/hivra-gbrain";
  const envIdleTimeout = Number(baseEnv.GBRAIN_IDLE_TIMEOUT_MS);
  const idleTimeoutMs =
    typeof options.idleTimeoutMs === "number" && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : Number.isFinite(envIdleTimeout) && envIdleTimeout > 0
        ? envIdleTimeout
        : 5 * 60 * 1000;
  const reaperIntervalMs =
    typeof options.reaperIntervalMs === "number" && options.reaperIntervalMs > 0
      ? options.reaperIntervalMs
      : Math.min(Math.max(Math.floor(idleTimeoutMs / 2), 50), 30_000);
  const startupTimeoutMs = Number(options.startupTimeoutMs ?? baseEnv.GBRAIN_STARTUP_TIMEOUT_MS ?? 15_000);
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs <= 0 || startupTimeoutMs > 300_000) {
    throw new Error("GBRAIN_STARTUP_TIMEOUT_MS must be between 1 and 300000");
  }
  const healthPollIntervalMs =
    typeof options.healthPollIntervalMs === "number" &&
    options.healthPollIntervalMs > 0
      ? options.healthPollIntervalMs
      : 40;
  const killGraceMs =
    typeof options.killGraceMs === "number" && options.killGraceMs > 0
      ? options.killGraceMs
      : 3_000;

  /** @type {Map<string, { orgId: string, port: number, child: import("node:child_process").ChildProcess, startedAt: number, lastActivityAt: number, wakeMs: number, sleeping: boolean }>} */
  const workers = new Map();
  /** @type {Map<string, Promise<{ orgId: string, port: number, child: import("node:child_process").ChildProcess, startedAt: number, lastActivityAt: number, wakeMs: number, sleeping: boolean }>>} */
  const inflightWakes = new Map();
  const inflightSleeps = new Map();

  let closed = false;

  async function waitForHealth(port, child, deadlineMs, getSpawnErr = () => null) {
    const url = `http://127.0.0.1:${port}/health`;
    while (Date.now() < deadlineMs) {
      const sErr = getSpawnErr();
      if (sErr) {
        throw new RunnerHttpError(
          `gbrain worker failed to spawn: ${sErr instanceof Error ? sErr.message : String(sErr)}`,
          503
        );
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new RunnerHttpError(
          `gbrain worker exited early (code=${child.exitCode}, signal=${child.signalCode})`,
          503
        );
      }
      try {
        const res = await fetch(url, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(1_000),
        });
        const ok = res.status === 200;
        await res.body?.cancel().catch(() => {});
        if (ok) {
          return;
        }
      } catch {
        // not ready yet
      }
      await sleep(healthPollIntervalMs);
    }
    throw new RunnerHttpError(
      `Timed out waiting for gbrain health check on port ${port}`,
      504
    );
  }

  const orgTokens = new Map();

  function buildSafeChildEnv(orgHome) {
    const SAFE_BASE_ENV_KEYS = ["PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "NODE_ENV", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];
    const childEnv = {};
    for (const k of SAFE_BASE_ENV_KEYS) {
      if (typeof baseEnv[k] === "string") childEnv[k] = baseEnv[k];
    }
    childEnv.HOME = orgHome;
    childEnv.GBRAIN_HOME = orgHome;
    childEnv.GBRAIN_DISABLE_UPDATE_CHECK = "1";
    childEnv.NO_UPDATE_NOTIFIER = "1";
    return childEnv;
  }

  async function ensureMultiTenantOrgBootstrapped(orgId, orgHome) {
    const configPath = path.join(orgHome, ".gbrain", "config.json");
    const tokenPath = path.join(orgHome, ".hivra-mcp-token");
    const childEnv = buildSafeChildEnv(orgHome);

    try {
      let hasConfig = false;
      try {
        await fs.access(configPath);
        hasConfig = true;
      } catch {
        hasConfig = false;
      }

      if (!hasConfig) {
        await execFileAsync(gbrainBin, ["init", "--pglite"], {
          env: childEnv,
          timeout: Math.max(startupTimeoutMs, 45_000),
        });
      }

      let existingToken = "";
      try {
        const raw = (await fs.readFile(tokenPath, "utf8")).trim();
        if (/^gbrain_[A-Za-z0-9_-]+$/.test(raw)) {
          existingToken = raw;
          await fs.chmod(tokenPath, 0o600).catch(() => {});
        }
      } catch {
        existingToken = "";
      }

      if (!existingToken) {
        const { stdout, stderr } = await execFileAsync(
          gbrainBin,
          ["auth", "create", "hivra-runner", "--scopes", "read,write"],
          {
            env: childEnv,
            timeout: Math.max(startupTimeoutMs, 30_000),
          },
        );
        const combined = `${stdout || ""}\n${stderr || ""}`;
        const match = combined.match(/gbrain_[A-Za-z0-9_-]+/);
        if (!match) {
          throw new RunnerHttpError(`Failed to provision MCP token for org ${orgId}`, 503);
        }
        existingToken = match[0];
        const tmpPath = `${tokenPath}.tmp.${process.pid}.${Date.now()}`;
        await fs.writeFile(tmpPath, `${existingToken}\n`, { mode: 0o600 });
        await fs.rename(tmpPath, tokenPath);
        await fs.chmod(tokenPath, 0o600).catch(() => {});
      }

      orgTokens.set(orgId, existingToken);
      return existingToken;
    } catch (err) {
      if (err instanceof RunnerHttpError) throw err;
      throw new RunnerHttpError(
        `Failed to bootstrap gbrain for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`,
        503,
      );
    }
  }

  async function spawnWorker(orgId) {
    const wakeStart = Date.now();
    const port = await allocateLoopbackPort();
    const orgHome = path.resolve(dataRoot, orgId);
    const resolvedRoot = path.resolve(dataRoot);
    if (
      orgHome !== resolvedRoot &&
      !orgHome.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      throw new RunnerHttpError("Invalid orgId path resolution", 400);
    }

    await fs.mkdir(orgHome, { recursive: true, mode: 0o700 });
    await fs.chmod(orgHome, 0o700).catch(() => {});

    if (multiTenant && !assignedOrg && !mcpToken) {
      await ensureMultiTenantOrgBootstrapped(orgId, orgHome);
    }

    const token = crypto.randomBytes(32).toString("hex");
    const childEnv = buildSafeChildEnv(orgHome);
    if (!multiTenant && typeof baseEnv.HOME === "string") {
      childEnv.HOME = baseEnv.HOME;
    }
    childEnv.GBRAIN_ADMIN_BOOTSTRAP_TOKEN = token;
    const resolvedDbUrl =
      typeof options.resolveDatabaseUrl === "function"
        ? options.resolveDatabaseUrl(orgId)
        : databaseUrl
          ? (() => {
              try {
                const u = new URL(databaseUrl);
                const schemaName = `org_${orgId.replace(/[^a-z0-9_]/gi, "_")}`;
                const existingOpts = u.searchParams.get("options") || "";
                if (!/search_path=/i.test(existingOpts)) {
                  u.searchParams.set("options", `${existingOpts ? existingOpts + " " : ""}-c search_path=${schemaName}`);
                }
                return u.toString();
              } catch {
                return databaseUrl;
              }
            })()
          : null;
    if (resolvedDbUrl) {
      childEnv.GBRAIN_DATABASE_URL = resolvedDbUrl;
    }

    const args = [
      "serve",
      "--http",
      "--port",
      String(port),
      "--bind",
      "127.0.0.1",
      "--suppress-bootstrap-token",
      ...(multiTenant ? ["--surface", "full"] : []),
    ];

    const child = spawn(gbrainBin, args, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Drain stdout/stderr pipes so workers never deadlock once the 64 KiB OS pipe buffer fills.
    child.stdout?.resume();
    child.stderr?.resume();

    let spawnErr = null;
    child.once("error", (err) => {
      spawnErr = err;
    });

    const worker = {
      orgId,
      port,
      child,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      wakeMs: 0,
      sleeping: false,
      inflight: 0,
    };

    child.once("exit", () => {
      const current = workers.get(orgId);
      if (current === worker) {
        workers.delete(orgId);
      }
    });

    try {
      await waitForHealth(port, child, wakeStart + startupTimeoutMs, () => spawnErr);
      if (spawnErr) {
        throw spawnErr;
      }
      if (closed) {
        await terminateChild(child, killGraceMs);
        throw new RunnerHttpError("Supervisor is shutting down", 503);
      }
      worker.wakeMs = Date.now() - wakeStart;
      worker.lastActivityAt = Date.now();
      workers.set(orgId, worker);
      return worker;
    } catch (err) {
      await terminateChild(child, killGraceMs);
      if (err instanceof RunnerHttpError) throw err;
      throw new RunnerHttpError(
        `Failed to start gbrain worker for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`,
        503
      );
    }
  }

  function requireAssignedOrg(orgId) {
    validateOrgId(orgId);
    if (multiTenant && !assignedOrg) {
      return;
    }
    if (!assignedOrg) {
      throw new RunnerHttpError("Configure HIVRA_GBRAIN_ORG_ID for this database", 503);
    }
    if (orgId !== assignedOrg) {
      throw new RunnerHttpError("Organization is not assigned to this runner", 403);
    }
  }

  async function ensureRunning(orgId) {
    requireAssignedOrg(orgId);
    if (closed) {
      throw new RunnerHttpError("Supervisor is shutting down", 503);
    }

    while (inflightSleeps.has(orgId)) {
      await inflightSleeps.get(orgId)?.catch(() => {});
    }
    if (closed) {
      throw new RunnerHttpError("Supervisor is shutting down", 503);
    }

    const existing = workers.get(orgId);
    if (
      existing &&
      !existing.sleeping &&
      existing.child.exitCode === null &&
      existing.child.signalCode === null
    ) {
      existing.lastActivityAt = Date.now();
      return { worker: existing, coldStart: false, wakeMs: 0 };
    }

    let pending = inflightWakes.get(orgId);
    if (!pending) {
      pending = spawnWorker(orgId).finally(() => {
        if (inflightWakes.get(orgId) === pending) {
          inflightWakes.delete(orgId);
        }
      });
      inflightWakes.set(orgId, pending);
    }

    const worker = await pending;
    worker.lastActivityAt = Date.now();
    return { worker, coldStart: true, wakeMs: worker.wakeMs };
  }

  async function proxyMcp(orgId, rpcBody) {
    requireAssignedOrg(orgId);
    const { worker, coldStart, wakeMs } = await ensureRunning(orgId);
    const effectiveMcpToken = mcpToken || orgTokens.get(orgId) || "";
    if (!effectiveMcpToken) {
      throw new RunnerHttpError("Configure the assigned organization’s MCP credential", 503);
    }

    const payload =
      typeof rpcBody === "string" ? rpcBody : JSON.stringify(rpcBody ?? {});

    worker.inflight += 1;
    let res;
    let text;
    try {
      const MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;
      res = await fetch(`http://127.0.0.1:${worker.port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${effectiveMcpToken}`,
        },
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(Math.max(startupTimeoutMs, 60_000)),
      });
      const contentLength = Number(res.headers.get("content-length") || "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_MCP_RESPONSE_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new RunnerHttpError(`gbrain worker response exceeded ${MAX_MCP_RESPONSE_BYTES} bytes for org ${orgId}`, 502);
      }
      if (res.body) {
        const reader = res.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_MCP_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new RunnerHttpError(`gbrain worker response exceeded ${MAX_MCP_RESPONSE_BYTES} bytes for org ${orgId}`, 502);
          }
          chunks.push(value);
        }
        text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
      } else {
        text = await res.text();
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new RunnerHttpError(`gbrain worker request timed out for org ${orgId}`, 504);
      }
      throw new RunnerHttpError(
        `gbrain worker upstream error for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    } finally {
      worker.inflight = Math.max(0, worker.inflight - 1);
      worker.lastActivityAt = Date.now();
    }

    const contentType = res.headers.get("content-type") || "";
    let parsedBody = text;
    if (contentType.includes("application/json") || text.startsWith("{") || text.startsWith("[")) {
      try {
        parsedBody = JSON.parse(text);
      } catch {
        parsedBody = text;
      }
    }

    return {
      status: res.status,
      body: parsedBody,
      contentType: contentType.split(";")[0] === "text/event-stream" ? "text/event-stream" : "text/plain; charset=utf-8",
      wakeMs,
      coldStart,
    };
  }

  async function sleepOrg(orgId) {
    requireAssignedOrg(orgId);
    const existingSleep = inflightSleeps.get(orgId);
    if (existingSleep) {
      await existingSleep.catch(() => {});
      return { orgId, slept: false };
    }
    const pendingWake = inflightWakes.get(orgId);
    if (pendingWake) {
      await pendingWake.catch(() => {});
    }
    const raceSleep = inflightSleeps.get(orgId);
    if (raceSleep) {
      await raceSleep.catch(() => {});
      return { orgId, slept: false };
    }
    const worker = workers.get(orgId);
    if (!worker) {
      return { orgId, slept: false };
    }
    worker.sleeping = true;
    workers.delete(orgId);
    const sleepPromise = terminateChild(worker.child, killGraceMs).finally(() => {
      if (inflightSleeps.get(orgId) === sleepPromise) {
        inflightSleeps.delete(orgId);
      }
    });
    inflightSleeps.set(orgId, sleepPromise);
    await sleepPromise;
    return { orgId, slept: true };
  }

  function listStatus() {
    const now = Date.now();
    const items = [];
    for (const worker of workers.values()) {
      if (worker.sleeping || worker.child.exitCode !== null) continue;
      items.push({
        orgId: worker.orgId,
        port: worker.port,
        pid: worker.child.pid ?? null,
        startedAt: new Date(worker.startedAt).toISOString(),
        lastActivityAt: new Date(worker.lastActivityAt).toISOString(),
        idleMs: Math.max(0, now - worker.lastActivityAt),
        wakeMs: worker.wakeMs,
      });
    }
    return items;
  }

  const reaperTimer = setInterval(() => {
    const now = Date.now();
    for (const [orgId, worker] of workers.entries()) {
      if (!worker.sleeping && worker.inflight === 0 && now - worker.lastActivityAt >= idleTimeoutMs) {
        void sleepOrg(orgId).catch(() => {});
      }
    }
  }, reaperIntervalMs);
  reaperTimer.unref?.();

  async function shutdownAll() {
    closed = true;
    clearInterval(reaperTimer);
    while (inflightWakes.size > 0 || workers.size > 0 || inflightSleeps.size > 0) {
      if (inflightWakes.size > 0) {
        await Promise.allSettled([...inflightWakes.values()]);
      }
      if (workers.size > 0) {
        const activeIds = [...workers.keys()];
        await Promise.allSettled(activeIds.map((id) => sleepOrg(id)));
      }
      if (inflightSleeps.size > 0) {
        await Promise.allSettled([...inflightSleeps.values()]);
      }
    }
  }

  return {
    pinnedVersion: GBRAIN_PINNED_VERSION,
    channel: GBRAIN_CHANNEL,
    ensureRunning,
    proxyMcp,
    sleepOrg,
    listStatus,
    shutdownAll,
  };
}
