import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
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
  } catch {
    return [];
  }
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
      listProcesses: () => listLocalProcesses({ execFileImpl }),
      teardown: async () => {},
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
        const start = Date.now();
        const res = await hubClient.execOnCloudComputer(targetId, {
          command,
          timeoutMs: opts.timeoutMs || 60_000,
        });
        return {
          exitCode: Number(res?.exitCode ?? (res?.ok === false ? 1 : 0)),
          stdout: String(res?.stdout || ""),
          stderr: String(res?.stderr || ""),
          durationMs: Date.now() - start,
        };
      },
      listProcesses: async () => [],
      teardown: async () => {},
    };
  }

  if (env === "ephemeral_vm") {
    const suffix = crypto.randomBytes(4).toString("hex");
    const name = `hivra-qa-${suffix}`;
    const launched = await hubClient.launchCloudComputer({
      name,
      type: spec?.computerType || "linux-terminal",
      cpu: spec?.cpu || 2,
      ram: spec?.ram || 4,
      targetId: spec?.targetId,
    });
    const computerId = launched?.id || launched?.computer?.id || name;
    return {
      env: "ephemeral_vm",
      os: "linux",
      targetLabel: `ephemeral:${computerId}`,
      workDir: "/workspace",
      exec: async (command, opts = {}) => {
        const start = Date.now();
        const res = await hubClient.execOnCloudComputer(computerId, {
          command,
          timeoutMs: opts.timeoutMs || 60_000,
        });
        return {
          exitCode: Number(res?.exitCode ?? (res?.ok === false ? 1 : 0)),
          stdout: String(res?.stdout || ""),
          stderr: String(res?.stderr || ""),
          durationMs: Date.now() - start,
        };
      },
      listProcesses: async () => [],
      teardown: async () => {
        await hubClient.mutateCloudComputer(computerId, { action: "delete" }).catch(() => {});
      },
    };
  }

  throw new QaEnvironmentBlockedError(env, os, `Unsupported QA target environment "${env}".`);
}
