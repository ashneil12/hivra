import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export class WarmTransportUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "WarmTransportUnavailableError";
  }
}

export function parseJsonLineWorkerMessage(line, extraReadyFields = []) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed.ready === true) {
      const readyObj = { ready: true };
      for (const k of extraReadyFields) {
        if (k in parsed) readyObj[k] = typeof parsed[k] === "boolean" ? parsed[k] : parsed[k];
      }
      return readyObj;
    }
    const id = typeof parsed.id === "number" && Number.isFinite(parsed.id) ? parsed.id : NaN;
    if (Number.isNaN(id)) return null;
    if (parsed.ok === true) {
      return { id, ok: true, result: parsed.result && typeof parsed.result === "object" ? parsed.result : {} };
    }
    return {
      id,
      ok: false,
      error: typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "CUA warm worker failed",
    };
  } catch {
    return null;
  }
}

/**
 * Shared keep-alive stdin/stdout JSON-lines worker transport with serialized RPC queue,
 * idle shutdown, and generation-fenced child teardown so stale exits never clobber new workers.
 */
export class PersistentJsonLineTransport {
  constructor({
    label = "CUA worker",
    idleTtlMs = 120_000,
    startupTimeoutMs = 15_000,
    maxBufChars = 32 * 1024 * 1024,
    parseLine = (line) => parseJsonLineWorkerMessage(line),
    resolveLaunch,
  }) {
    this.label = label;
    this.idleTtlMs = idleTtlMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.maxBufChars = maxBufChars;
    this.parseLine = parseLine;
    this.resolveLaunch = resolveLaunch;
    this.child = null;
    this.readyPromise = null;
    this.queue = Promise.resolve();
    this.idleTimer = null;
    this.nextId = 1;
    this.buf = "";
    this.activePending = null;
    this.stopGeneration = 0;
  }

  clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  armIdle() {
    this.clearIdle();
    this.idleTimer = setTimeout(() => this.stop(), this.idleTtlMs);
    this.idleTimer.unref();
  }

  async ensureStarted(timeoutMs) {
    if (this.child && !this.child.killed && this.child.exitCode === null && this.readyPromise) {
      return this.readyPromise;
    }
    this.stop();
    const gen = this.stopGeneration;
    const launch = await this.resolveLaunch();
    if (this.stopGeneration !== gen) {
      throw new WarmTransportUnavailableError(`${this.label} stopped during startup.`);
    }

    const child = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...(launch.options || {}),
    });
    this.child = child;
    this.buf = "";
    child.stdin.on("error", () => {});

    let resolveReady;
    let rejectReady;
    let settledReady = false;
    const decoder = new StringDecoder("utf8");
    this.readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    this._rejectCurrentReady = (err) => {
      if (!settledReady) { settledReady = true; rejectReady(err); }
    };

    const startupTimer = setTimeout(() => {
      if (this.child !== child) return;
      if (!settledReady) {
        settledReady = true;
        this.stop();
        rejectReady(new WarmTransportUnavailableError(`Timed out starting ${this.label}.`));
      }
    }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(timeoutMs, this.startupTimeoutMs) : this.startupTimeoutMs);
    startupTimer.unref();

    const failForChild = (err) => {
      clearTimeout(startupTimer);
      if (this.child !== child) {
        if (!settledReady) {
          settledReady = true;
          rejectReady(err);
        }
        return;
      }
      if (!settledReady) {
        settledReady = true;
        rejectReady(err);
      }
      if (this.activePending) {
        const p = this.activePending;
        this.activePending = null;
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.child = null;
      this.readyPromise = null;
      this.buf = "";
      this.clearIdle();
    };

    child.stdout.on("data", (chunk) => {
      if (this.child !== child) return;
      this.buf += decoder.write(chunk);
      if (this.buf.length > this.maxBufChars) {
        failForChild(new Error(`${this.label} stdout exceeded buffer limit.`));
        try { child.kill(); } catch {}
        return;
      }
      let nl = -1;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const parsed = this.parseLine(line);
        if (!parsed) continue;
        if ("ready" in parsed) {
          if (!settledReady) {
            settledReady = true;
            clearTimeout(startupTimer);
            resolveReady();
          }
          continue;
        }
        if (this.activePending && this.activePending.id === parsed.id) {
          const p = this.activePending;
          this.activePending = null;
          clearTimeout(p.timer);
          if (parsed.ok) p.resolve(parsed.result);
          else p.reject(new Error(parsed.error));
        }
      }
    });

    let stderrTail = "";
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1000);
    });
    child.on("error", (err) => {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      failForChild(settledReady ? wrapped : new WarmTransportUnavailableError(wrapped.message));
    });
    child.on("exit", (code) => {
      const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
      const err = new Error(`${this.label} exited (code ${code ?? "null"})${detail}`);
      failForChild(settledReady ? err : new WarmTransportUnavailableError(err.message));
    });
    return this.readyPromise;
  }

  async call(payload, timeoutMs = 15_000) {
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;
    const task = this.queue.then(async () => {
      this.clearIdle();
      await this.ensureStarted(effectiveTimeoutMs);
      const child = this.child;
      if (!child || child.killed || child.exitCode !== null) {
        throw new WarmTransportUnavailableError(`${this.label} is not running.`);
      }
      const id = this.nextId++;
      const line = JSON.stringify({ ...payload, id }) + "\n";
      try {
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.activePending?.id === id) {
              this.activePending = null;
              this.stop();
              reject(new Error(`${this.label} op "${String(payload.op)}" timed out after ${effectiveTimeoutMs}ms.`));
            }
          }, effectiveTimeoutMs);
          timer.unref();
          this.activePending = { id, resolve, reject, timer };
          child.stdin.write(line, "utf8");
        });
      } finally {
        if (this.child === child && !child.killed && child.exitCode === null) {
          this.armIdle();
        }
      }
    });
    this.queue = task.catch(() => {});
    return await task;
  }

  stop() {
    this.stopGeneration += 1;
    this.clearIdle();
    if (this.activePending) {
      const p = this.activePending;
      this.activePending = null;
      clearTimeout(p.timer);
      p.reject(new Error(`${this.label} stopped.`));
    }
    if (this._rejectCurrentReady) {
      const rej = this._rejectCurrentReady;
      this._rejectCurrentReady = null;
      rej(new Error(`${this.label} stopped.`));
    }
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    this.buf = "";
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 1000);
      killTimer.unref?.();
    }
  }
}
