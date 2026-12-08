import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertWithinWorkspace,
  buildIsolatedDockerExecArgs,
  DEFAULT_AGENT_NETWORK_NAME,
  scrubSensitiveHostEnv,
  writeEphemeralEnvFile,
} from "./sandbox-network.mjs";

const MAX_LOG_BYTES = 256 * 1024;
const MAX_JOBS_RETAINED = 50;
const DEFAULT_MAX_CONCURRENT_JOBS = 32;

function appendRing(current, chunk, maxBytes = MAX_LOG_BYTES) {
  const next = current + chunk;
  const buf = Buffer.from(next, "utf8");
  if (buf.length <= maxBytes) return { text: next, truncated: false };
  return { text: buf.subarray(buf.length - maxBytes).toString("utf8"), truncated: true };
}

export class HostJobManager {
  constructor({ maxConcurrentJobs = DEFAULT_MAX_CONCURRENT_JOBS } = {}) {
    this.jobs = new Map();
    this.maxConcurrentJobs = maxConcurrentJobs;
  }

  _pruneOld() {
    if (this.jobs.size <= MAX_JOBS_RETAINED) return;
    const finished = Array.from(this.jobs.values())
      .filter((j) => j.status !== "running")
      .sort((a, b) => a.startedAtMs - b.startedAtMs);
    while (this.jobs.size > MAX_JOBS_RETAINED && finished.length > 0) {
      const oldest = finished.shift();
      this.jobs.delete(oldest.id);
    }
  }

  start({ command, cwd, envVars = {}, hostSettings = {} }) {
    const cleanCmd = String(command || "").trim();
    if (!cleanCmd) throw new Error("Job command cannot be empty.");
    let runningCount = 0;
    for (const j of this.jobs.values()) {
      if (j.status === "running") runningCount += 1;
    }
    if (runningCount >= this.maxConcurrentJobs) {
      throw new Error(`Maximum concurrent jobs (${this.maxConcurrentJobs}) reached; kill or wait for existing jobs to finish.`);
    }

    const id = `job-${randomUUID().slice(0, 12)}`;
    const workspaceRoot = typeof hostSettings.workspaceRoot === "string" ? hostSettings.workspaceRoot.trim() : "";

    let child;
    let spawnCwd;
    let tempEnvFile = null;
    let containerName = null;

    if (hostSettings.agentIsolationMode === "docker-subnet") {
      const effectiveWsRoot = workspaceRoot || path.join(os.homedir(), ".hivra", "workspaces");
      spawnCwd = cwd ? assertWithinWorkspace(effectiveWsRoot, cwd) : effectiveWsRoot;
      containerName = `hivra-${id}`;
      tempEnvFile = writeEphemeralEnvFile(envVars, os.tmpdir());
      try {
        const dockerArgs = buildIsolatedDockerExecArgs({
          workspaceRoot: workspaceRoot || path.join(os.homedir(), ".hivra", "workspaces"),
          cwd,
          command: cleanCmd,
          networkName: DEFAULT_AGENT_NETWORK_NAME,
          egressPolicy: hostSettings.agentEgressPolicy || "internet-no-lan",
          maxCpu: hostSettings.maxAgentCpu || 2,
          maxMemoryGb: hostSettings.maxAgentMemoryGb || 4,
          envFilePath: tempEnvFile,
          containerName,
        });
        child = spawn("docker", dockerArgs, {
          env: process.env,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        if (tempEnvFile) {
          try { rmSync(tempEnvFile, { force: true }); } catch {}
          tempEnvFile = null;
        }
        throw err;
      }
    } else {
      spawnCwd = workspaceRoot ? assertWithinWorkspace(workspaceRoot, cwd || "") : (cwd || undefined);
      const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
      const shellArgs = process.platform === "win32" ? ["/C", cleanCmd] : ["-lc", cleanCmd];
      child = spawn(shellBin, shellArgs, {
        cwd: spawnCwd,
        env: scrubSensitiveHostEnv(process.env, envVars),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    const job = {
      id,
      command: cleanCmd.slice(0, 500),
      cwd: spawnCwd || null,
      pid: child.pid ?? null,
      status: "running",
      exitCode: null,
      stdout: "",
      stderr: "",
      truncated: false,
      startedAtMs: Date.now(),
      startedAt: new Date().toISOString(),
      completedAt: null,
      containerName,
      exited: false,
      sigkillTimer: null,
      child,
    };

    child.stdout?.on("data", (buf) => {
      const updated = appendRing(job.stdout, buf.toString("utf8"));
      job.stdout = updated.text;
      if (updated.truncated) job.truncated = true;
    });
    child.stderr?.on("data", (buf) => {
      const updated = appendRing(job.stderr, buf.toString("utf8"));
      job.stderr = updated.text;
      if (updated.truncated) job.truncated = true;
    });

    const cleanupEnvFile = () => {
      if (tempEnvFile) {
        try { rmSync(tempEnvFile, { force: true }); } catch {}
        tempEnvFile = null;
      }
    };
    job.cleanupEnvFile = cleanupEnvFile;

    const markClosed = () => {
      job.closed = true;
      job.exited = true;
      if (job.sigkillTimer) {
        clearTimeout(job.sigkillTimer);
        job.sigkillTimer = null;
      }
      cleanupEnvFile();
    };

    child.on("exit", () => {
      job.exited = true;
    });

    child.on("error", (err) => {
      markClosed();
      if (job.status === "running") {
        job.status = "failed";
        job.exitCode = 1;
        job.stderr = appendRing(job.stderr, `\n${err.message}`).text;
        job.completedAt = new Date().toISOString();
      }
    });

    child.on("close", (code) => {
      markClosed();
      if (job.status === "running") {
        const exitCode = typeof code === "number" ? code : 1;
        job.exitCode = exitCode;
        job.status = exitCode === 0 ? "completed" : "failed";
        job.completedAt = new Date().toISOString();
      }
    });

    this.jobs.set(id, job);
    this._pruneOld();
    return this.summarize(job);
  }

  summarize(job) {
    return {
      id: job.id,
      command: job.command,
      cwd: job.cwd,
      pid: job.pid,
      status: job.status,
      exitCode: job.exitCode,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      durationMs: (job.completedAt ? Date.parse(job.completedAt) : Date.now()) - job.startedAtMs,
      stdoutBytes: Buffer.byteLength(job.stdout, "utf8"),
      stderrBytes: Buffer.byteLength(job.stderr, "utf8"),
      truncated: job.truncated,
    };
  }

  list() {
    return Array.from(this.jobs.values())
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .map((j) => this.summarize(j));
  }

  logs(jobId, { tailLines = 200 } = {}) {
    const job = this.jobs.get(String(jobId || "").trim());
    if (!job) throw new Error(`Job "${jobId}" not found.`);
    const maxLines = Math.max(10, Math.min(2000, Number(tailLines) || 200));
    const tail = (text) => {
      const lines = text.split("\n");
      return lines.length > maxLines ? lines.slice(-maxLines).join("\n") : text;
    };
    return {
      job: this.summarize(job),
      stdout: tail(job.stdout),
      stderr: tail(job.stderr),
    };
  }

  kill(jobId) {
    const job = this.jobs.get(String(jobId || "").trim());
    if (!job) throw new Error(`Job "${jobId}" not found.`);
    if (job.status === "running" && job.pid) {
      try {
        if (process.platform !== "win32") {
          process.kill(-job.pid, "SIGTERM");
        } else {
          execFile("taskkill", ["/PID", String(job.pid), "/T", "/F"], { timeout: 5_000 }, () => {});
          job.child.kill("SIGTERM");
        }
      } catch {
        try { job.child.kill("SIGTERM"); } catch {}
      }
      job.sigkillTimer = setTimeout(() => {
        if (!job.closed && job.pid) {
          try {
            if (process.platform !== "win32") process.kill(-job.pid, "SIGKILL");
            else execFile("taskkill", ["/PID", String(job.pid), "/T", "/F"], { timeout: 5_000 }, () => {});
          } catch {
            try { job.child.kill("SIGKILL"); } catch {}
          }
        }
      }, 2000);
      job.sigkillTimer.unref?.();
      if (job.containerName) {
        try {
          execFile("docker", ["rm", "-f", job.containerName], { timeout: 5_000 }, () => {});
        } catch {}
      }
      job.child.stdout?.destroy();
      job.child.stderr?.destroy();
      job.child.unref?.();
      job.cleanupEnvFile?.();
      job.status = "killed";
      job.exitCode = 137;
      job.completedAt = new Date().toISOString();
    } else {
      job.cleanupEnvFile?.();
    }
    return this.summarize(job);
  }

  stopAll() {
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        try { this.kill(job.id); } catch {}
      } else {
        try { job.cleanupEnvFile?.(); } catch {}
      }
    }
  }
}
