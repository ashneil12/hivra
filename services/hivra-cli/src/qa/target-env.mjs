import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class QaEnvironmentBlockedError extends Error {
  constructor(env, os, message) {
    super(message);
    this.name = "QaEnvironmentBlockedError";
    this.env = env;
    this.os = os;
  }
}

export function unwrapCloudExecResult(res, durationMs = 0) {
  const r = res && typeof res === "object" && res.result && typeof res.result === "object" ? res.result : res;
  if (!r || typeof r !== "object") {
    return { exitCode: 1, stdout: "", stderr: "Empty or malformed cloud exec result.", durationMs };
  }
  const rawCode = r.exitCode;
  const exitCode =
    typeof rawCode === "number" && Number.isFinite(rawCode)
      ? rawCode
      : r.ok === true
        ? 0
        : 1;
  return {
    exitCode,
    stdout: String(r.stdout || ""),
    stderr: String(r.stderr || ""),
    durationMs,
  };
}

export async function runLocalShellCommand(command, { cwd = process.cwd(), timeoutMs = 30_000, env = process.env, execFileImpl = execFileAsync } = {}) {
  const start = Date.now();
  const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/c", command] : ["-c", command];
  try {
    const res = await execFileImpl(shellBin, shellArgs, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    return {
      exitCode: 0,
      stdout: String(res?.stdout || ""),
      stderr: String(res?.stderr || ""),
      durationMs: Date.now() - start,
    };
  } catch (err) {
    return {
      exitCode: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || err?.message || ""),
      durationMs: Date.now() - start,
    };
  }
}

export async function listLocalProcesses({ execFileImpl = execFileAsync } = {}) {
  if (process.platform === "win32") return [];
  try {
    const res = await execFileImpl("ps", ["-eo", "pid=,command="], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
    return String(res?.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const sp = line.indexOf(" ");
        if (sp <= 0) return null;
        const pid = Number(line.slice(0, sp));
        const command = line.slice(sp + 1).trim();
        return Number.isFinite(pid) && command ? { pid, command } : null;
      })
      .filter(Boolean);
  } catch (err) {
    throw new Error(`Failed to enumerate local processes: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertRemoteExecOptsSupported(opts) {
  if (opts?.cwd && opts.cwd !== "/workspace") {
    throw new Error(`Remote cloud sandbox exec does not support custom cwd ("${opts.cwd}"). Run 'cd ... && ...' inside the command.`);
  }
  if (opts?.env && typeof opts.env === "object" && Object.keys(opts.env).length > 0) {
    throw new Error("Remote cloud sandbox exec does not forward per-step env objects. Pass non-secret env vars inline in the command.");
  }
}

async function deleteComputerWithRetry(hubClient, computerId) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await hubClient.mutateCloudComputer(computerId, { action: "delete" });
      return {
        attempted: true,
        deleted: true,
        computerId,
        detail: `Deleted ephemeral sandbox ${computerId}.`,
      };
    } catch (err) {
      if (err && typeof err === "object" && err.status === 404) {
        return {
          attempted: true,
          deleted: true,
          computerId,
          detail: `Ephemeral sandbox ${computerId} already absent (404).`,
        };
      }
      lastErr = err instanceof Error ? err.message : String(err);
      if (attempt < 2) await sleep(1000);
    }
  }
  return {
    attempted: true,
    deleted: false,
    computerId,
    detail: `Failed to delete ephemeral sandbox ${computerId}: ${lastErr || "unknown error"}`,
  };
}

export async function provisionQaTarget({
  spec,
  repoDir = process.cwd(),
  hubClient = null,
  execFileImpl = execFileAsync,
} = {}) {
  const env = spec?.env || "local";
  const os = spec?.os || "any";

  if (env === "local") {
    return {
      env: "local",
      os: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
      targetLabel: `local:${path.basename(path.resolve(repoDir))}`,
      workDir: path.resolve(repoDir),
      exec: (command, opts = {}) =>
        runLocalShellCommand(command, {
          cwd: opts.cwd || path.resolve(repoDir),
          timeoutMs: opts.timeoutMs,
          env: opts.env ? { ...process.env, ...opts.env } : process.env,
          execFileImpl,
        }),
      supportsProcessCheck: process.platform !== "win32",
      listProcesses: () => listLocalProcesses({ execFileImpl }),
      teardown: async () => ({ attempted: false, deleted: true, detail: null }),
    };
  }

  if (!hubClient) {
    throw new QaEnvironmentBlockedError(
      env,
      os,
      `QA target "${env}" requires Hivra Hub sign-in (run 'hivra login').`,
    );
  }

  if (env === "cloud_computer") {
    const targetId = spec?.targetId;
    if (!targetId) {
      throw new QaEnvironmentBlockedError(env, os, 'environment.targetId is required for "cloud_computer".');
    }
    return {
      env: "cloud_computer",
      os: os === "any" ? "linux" : os,
      targetLabel: `cloud:${targetId}`,
      workDir: "/workspace",
      exec: async (command, opts = {}) => {
        assertRemoteExecOptsSupported(opts);
        const start = Date.now();
        const res = await hubClient.execOnCloudComputer(targetId, {
          command,
          timeoutMs: opts.timeoutMs || 60_000,
        });
        return unwrapCloudExecResult(res, Date.now() - start);
      },
      supportsProcessCheck: false,
      listProcesses: async () => [],
      teardown: async () => ({ attempted: false, deleted: true, detail: null }),
    };
  }

  if (env === "ephemeral_vm") {
    const suffix = crypto.randomBytes(4).toString("hex");
    const name = `hivra-qa-${suffix}`;
    let launched;
    try {
      launched = await hubClient.launchCloudComputer({
        name,
        type: spec?.computerType || "linux-terminal",
        cpu: spec?.cpu || 2,
        ram: spec?.ram || 4,
        targetId: spec?.targetId,
      });
    } catch (err) {
      const partialId = err && typeof err === "object" ? err.computerId : null;
      if (partialId) {
        await deleteComputerWithRetry(hubClient, partialId).catch(() => {});
      }
      throw new QaEnvironmentBlockedError(
        env,
        os,
        err instanceof Error ? err.message : String(err),
      );
    }

    const computerId =
      launched?.computerId ||
      launched?.agent?.id ||
      launched?.id ||
      launched?.computer?.id ||
      name;

    const cleanup = () => deleteComputerWithRetry(hubClient, computerId);

    try {
      const initialStatus =
        launched?.computer?.status ||
        launched?.agent?.status ||
        launched?.status ||
        (launched?.launch?.state === "reconciling" ? "provisioning" : "running");
      if (initialStatus === "error" || initialStatus === "deleted") {
        throw new QaEnvironmentBlockedError(
          env,
          os,
          `Ephemeral sandbox ${computerId} launched in terminal "${initialStatus}" state.`,
        );
      }
      if (initialStatus !== "running" && typeof hubClient.inspectCloudComputer === "function") {
        const readyTimeoutMs = Number(spec?.readyTimeoutMs) > 0 ? Number(spec.readyTimeoutMs) : 90_000;
        const deadline = Date.now() + readyTimeoutMs;
        let currentStatus = initialStatus;
        while (currentStatus !== "running" && Date.now() < deadline) {
          await sleep(1500);
          let inspected;
          try {
            inspected = await hubClient.inspectCloudComputer(computerId);
          } catch (pollErr) {
            const st = pollErr && typeof pollErr === "object" ? pollErr.status : undefined;
            if (st === 404 || st === 401 || st === 403) throw pollErr;
            continue;
          }
          currentStatus = inspected?.computer?.status || inspected?.status || currentStatus;
          if (currentStatus === "error" || currentStatus === "deleted") {
            throw new QaEnvironmentBlockedError(
              env,
              os,
              `Ephemeral sandbox ${computerId} entered "${currentStatus}" state before becoming ready.`,
            );
          }
        }
        if (currentStatus !== "running") {
          throw new QaEnvironmentBlockedError(
            env,
            os,
            `Ephemeral sandbox ${computerId} did not become ready within ${readyTimeoutMs}ms (status=${currentStatus}).`,
          );
        }
      }
    } catch (err) {
      await cleanup().catch(() => {});
      if (err instanceof QaEnvironmentBlockedError) throw err;
      throw new QaEnvironmentBlockedError(env, os, err instanceof Error ? err.message : String(err));
    }

    return {
      env: "ephemeral_vm",
      os: "linux",
      targetLabel: `ephemeral:${computerId}`,
      computerId,
      workDir: "/workspace",
      exec: async (command, opts = {}) => {
        assertRemoteExecOptsSupported(opts);
        const start = Date.now();
        const res = await hubClient.execOnCloudComputer(computerId, {
          command,
          timeoutMs: opts.timeoutMs || 60_000,
        });
        return unwrapCloudExecResult(res, Date.now() - start);
      },
      supportsProcessCheck: false,
      listProcesses: async () => [],
      teardown: cleanup,
    };
  }

  throw new QaEnvironmentBlockedError(env, os, `Unsupported QA target environment "${env}".`);
}
