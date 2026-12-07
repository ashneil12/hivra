import { spawn } from "node:child_process";
import { buildWindowsWarmWorkerScript } from "./windows-warm-script.mjs";

const WARM_WORKER_IDLE_TTL_MS = 120_000;
const WARM_WORKER_MAX_BUF_CHARS = 32 * 1024 * 1024;

export function parseWindowsWarmWorkerLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed.ready === true) return { ready: true };
    const id = typeof parsed.id === "number" && Number.isFinite(parsed.id) ? parsed.id : NaN;
    if (Number.isNaN(id)) return null;
    if (parsed.ok === true) {
      return { id, ok: true, result: parsed.result && typeof parsed.result === "object" ? parsed.result : {} };
    }
    return {
      id,
      ok: false,
      error: typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "Windows CUA worker failed",
    };
  } catch {
    return null;
  }
}

export class PersistentWindowsPowerShellTransport {
  constructor() {
    this.child = null;
    this.readyPromise = null;
    this.queue = Promise.resolve();
    this.idleTimer = null;
    this.nextId = 1;
    this.buf = "";
    this.activePending = null;
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  armIdleTimer() {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => this.stop(), WARM_WORKER_IDLE_TTL_MS);
    this.idleTimer.unref();
  }

  ensureStarted(timeoutMs) {
    if (this.child && !this.child.killed && this.child.exitCode === null && this.readyPromise) {
      return this.readyPromise;
    }
    this.stop();
    const encoded = Buffer.from(buildWindowsWarmWorkerScript(), "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    this.child = child;
    this.buf = "";
    child.stdin.on("error", () => {});

    let resolveReady;
    let rejectReady;
    let settledReady = false;
    this.readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    const startupTimer = setTimeout(() => {
      if (!settledReady) {
        settledReady = true;
        this.stop();
        rejectReady(new Error("Timed out starting Windows CUA warm PowerShell worker."));
      }
    }, Math.max(timeoutMs, 15_000));
    startupTimer.unref();

    const failAll = (err) => {
      clearTimeout(startupTimer);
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
      this.clearIdleTimer();
    };

    child.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      if (this.buf.length > WARM_WORKER_MAX_BUF_CHARS) {
        failAll(new Error("Windows CUA worker stdout exceeded buffer limit."));
        try { child.kill(); } catch {}
        return;
      }
      let nl = -1;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const parsed = parseWindowsWarmWorkerLine(line);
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
    child.on("error", (err) => failAll(err instanceof Error ? err : new Error(String(err))));
    child.on("exit", (code) => {
      const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
      failAll(new Error(`Windows CUA worker exited (code ${code ?? "null"})${detail}`));
    });
    return this.readyPromise;
  }

  async call(payload, timeoutMs = 15_000) {
    const task = this.queue.then(async () => {
      this.clearIdleTimer();
      await this.ensureStarted(timeoutMs);
      const child = this.child;
      if (!child || child.killed || child.exitCode !== null) {
        throw new Error("Windows CUA worker is not running.");
      }
      const id = this.nextId++;
      const line = JSON.stringify({ ...payload, id }) + "\n";
      try {
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.activePending?.id === id) {
              this.activePending = null;
              this.stop();
              reject(new Error(`Windows CUA op "${String(payload.op)}" timed out after ${timeoutMs}ms.`));
            }
          }, timeoutMs);
          timer.unref();
          this.activePending = { id, resolve, reject, timer };
          child.stdin.write(line, "utf8");
        });
      } finally {
        if (this.child && !this.child.killed && this.child.exitCode === null) {
          this.armIdleTimer();
        }
      }
    });
    this.queue = task.catch(() => {});
    return await task;
  }

  stop() {
    this.clearIdleTimer();
    if (this.activePending) {
      const p = this.activePending;
      this.activePending = null;
      clearTimeout(p.timer);
      p.reject(new Error("Windows CUA worker stopped."));
    }
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    this.buf = "";
    if (child && !child.killed && child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }
}

const WIN_MOD_MAP = {
  ctrl: 0x11, control: 0x11, alt: 0x12, option: 0x12, opt: 0x12,
  shift: 0x10, cmd: 0x5b, command: 0x5b, super: 0x5b, meta: 0x5b, win: 0x5b,
};

const WIN_MODERN_UI_APPS = new Set([
  "chrome", "msedge", "brave", "arc", "opera", "vivaldi", "firefox",
  "code", "cursor", "windsurf", "slack", "discord", "teams", "ms-teams",
  "notion", "obsidian", "spotify", "windowsterminal", "wt", "electron", "applicationframehost",
]);

export function isModernWindowsUiApp(appName, bundleId) {
  const a = String(appName || "").trim().toLowerCase().replace(/\.exe$/, "");
  const b = String(bundleId || "").trim().toLowerCase().replace(/\.exe$/, "");
  return WIN_MODERN_UI_APPS.has(a) || WIN_MODERN_UI_APPS.has(b);
}

export function parseWindowsModifierVks(modifiers) {
  if (!modifiers || modifiers.length === 0) return [];
  const out = [];
  for (const m of modifiers) {
    const vk = WIN_MOD_MAP[String(m).trim().toLowerCase()];
    if (vk && !out.includes(vk)) out.push(vk);
  }
  return out;
}

export function windowsVirtualKey(combo) {
  const key = String(combo || "").split("+").pop()?.trim().toLowerCase() ?? "";
  const map = {
    return: 0x0d, enter: 0x0d, tab: 0x09, escape: 0x1b, esc: 0x1b,
    space: 0x20, backspace: 0x08, delete: 0x2e, del: 0x2e, insert: 0x2d,
    left: 0x25, up: 0x26, right: 0x27, down: 0x28,
    home: 0x24, end: 0x23, pageup: 0x21, page_up: 0x21, pagedown: 0x22, page_down: 0x22,
    "-": 0xbd, minus: 0xbd, "=": 0xbb, equal: 0xbb, plus: 0xbb,
    "[": 0xdb, "]": 0xdd, "\\": 0xdc, ";": 0xba, "'": 0xde, ",": 0xbc, ".": 0xbe, "/": 0xbf, "`": 0xc0,
  };
  if (map[key]) return map[key];
  const fnMatch = key.match(/^f([1-9]|1[0-2])$/);
  if (fnMatch) return 0x6f + Number(fnMatch[1]);
  if (key.length === 1 && /[a-z0-9]/.test(key)) return key.toUpperCase().charCodeAt(0);
  throw new Error(`Unrecognized Windows virtual key: "${combo}".`);
}

export function parseWindowsKeyCombo(combo, extraModifiers) {
  const parts = String(combo || "").split("+").map((p) => p.trim().toLowerCase()).filter(Boolean);
  const modVks = parseWindowsModifierVks(extraModifiers);
  let mainKey = String(combo || "").trim().toLowerCase();
  if (parts.length > 1) {
    for (let i = 0; i < parts.length - 1; i++) {
      const mv = WIN_MOD_MAP[parts[i]];
      if (mv && !modVks.includes(mv)) modVks.push(mv);
    }
    mainKey = parts[parts.length - 1] ?? "";
  }
  return { vk: windowsVirtualKey(mainKey), modVks };
}
