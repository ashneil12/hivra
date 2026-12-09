import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";

const MAX_READ_BUF_CHARS = 8 * 1024 * 1024;

/**
 * Keep-alive multiplexed Unix domain socket JSON-lines RPC client.
 * Connects to a local native macOS/desktop CUA daemon when running (e.g. via HIVRA_CUA_SOCK
 * or ~/Library/Application Support/Hivra/cua.sock) for sub-millisecond background CUA.
 */
export class UnixSocketCuaClient {
  constructor({ socketPath, tokenPath, token, timeoutMs = 15_000, idleCloseMs = 30_000 }) {
    this.socketPath = socketPath;
    this.tokenPath = tokenPath;
    this.explicitToken = token;
    this.defaultTimeoutMs = timeoutMs;
    this.idleCloseMs = idleCloseMs;
    this.cachedToken = null;
    this.socket = null;
    this.connectPromise = null;
    this.connectReject = null;
    this.pending = new Map();
    this.decoder = new StringDecoder("utf8");
    this.readBuf = "";
    this.idleTimer = null;
  }

  readToken(fresh = false) {
    if (this.explicitToken) return this.explicitToken;
    if (!fresh && this.cachedToken) return this.cachedToken;
    if (!this.tokenPath || !existsSync(this.tokenPath)) {
      throw new Error(`CUA token file not found at ${this.tokenPath || "(unset)"}.`);
    }
    const tok = readFileSync(this.tokenPath, "utf8").trim();
    if (!tok) throw new Error(`CUA token file at ${this.tokenPath} is empty.`);
    this.cachedToken = tok;
    return tok;
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  armIdleTimer() {
    this.clearIdleTimer();
    if (this.pending.size > 0 || !this.socket) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.close();
    }, this.idleCloseMs);
    this.idleTimer.unref();
  }

  failAll(err) {
    this.clearIdleTimer();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    const pendingConnectReject = this.connectReject;
    this.connectReject = null;
    this.connectPromise = null;
    this.decoder = new StringDecoder("utf8");
    this.readBuf = "";
    if (pendingConnectReject) {
      try { pendingConnectReject(err); } catch {}
    }
  }

  ensureConnected() {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      return Promise.resolve(this.socket);
    }
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise((resolve, reject) => {
      if (!this.socketPath || !existsSync(this.socketPath)) {
        this.connectPromise = null;
        reject(new Error(`CUA daemon socket not found at ${this.socketPath || "(unset)"}.`));
        return;
      }
      const sock = createConnection(this.socketPath);
      let settled = false;
      const connectTimeoutMs = Math.min(5_000, Math.max(500, this.defaultTimeoutMs));
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connectPromise = null;
        this.connectReject = null;
        try { sock.destroy(); } catch {}
        reject(new Error(`Timed out connecting to CUA daemon socket at ${this.socketPath} after ${connectTimeoutMs}ms.`));
      }, connectTimeoutMs);
      connectTimer.unref();
      this.connectReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        this.connectPromise = null;
        this.connectReject = null;
        try { sock.destroy(); } catch {}
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onError = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        sock.off("close", onPreConnectClose);
        this.connectPromise = null;
        this.connectReject = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onPreConnectClose = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        sock.off("error", onError);
        this.connectPromise = null;
        this.connectReject = null;
        reject(new Error("CUA daemon socket closed before connect."));
      };
      sock.once("error", onError);
      sock.once("close", onPreConnectClose);
      sock.once("connect", () => {
        if (settled) {
          try { sock.destroy(); } catch {}
          return;
        }
        settled = true;
        clearTimeout(connectTimer);
        this.connectReject = null;
        sock.off("error", onError);
        sock.off("close", onPreConnectClose);
        this.socket = sock;
        this.connectPromise = null;
        this.decoder = new StringDecoder("utf8");
        this.readBuf = "";
        sock.on("data", (chunk) => {
          if (this.socket !== sock) return;
          this.readBuf += this.decoder.write(chunk);
          if (this.readBuf.length > MAX_READ_BUF_CHARS) {
            this.failAll(new Error("CUA socket response exceeded buffer limit."));
            return;
          }
          let nl = -1;
          while ((nl = this.readBuf.indexOf("\n")) !== -1) {
            const line = this.readBuf.slice(0, nl).trim();
            this.readBuf = this.readBuf.slice(nl + 1);
            if (!line) continue;
            let parsed;
            try { parsed = JSON.parse(line); } catch { continue; }
            const entry = this.pending.get(parsed.id);
            if (!entry) continue;
            this.pending.delete(parsed.id);
            clearTimeout(entry.timer);
            if (parsed.ok) entry.resolve(parsed.result);
            else {
              const errMsg = String(parsed.error || `CUA RPC ${entry.method} failed`);
              if (/auth|token|unauthorized/i.test(errMsg)) this.cachedToken = null;
              entry.reject(new Error(errMsg));
            }
            if (this.pending.size === 0) this.armIdleTimer();
          }
        });
        sock.on("error", (err) => {
          if (this.socket !== sock) return;
          this.failAll(err instanceof Error ? err : new Error(String(err)));
        });
        sock.on("close", () => {
          if (this.socket !== sock) return;
          this.failAll(new Error("CUA daemon socket closed."));
        });
        resolve(sock);
      });
    });
    return this.connectPromise;
  }

  async call(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    this.clearIdleTimer();
    const token = this.readToken(false);
    const sock = await this.ensureConnected();
    const id = randomUUID();
    const frame = JSON.stringify({ id, token, method, params }) + "\n";
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          if (this.pending.size === 0) this.armIdleTimer();
          reject(new Error(`CUA RPC "${method}" timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      sock.write(frame, "utf8");
    });
  }

  health() { return this.call("health"); }
  windows(includeOffscreen = true) { return this.call("windows", { includeOffscreen }); }
  see(selector, opts = {}) { return this.call("see", { ...selector, ...opts }); }
  click(selector, opts = {}) { return this.call("click", { ...selector, ...opts }); }
  type(selector, opts = {}) { return this.call("type", { ...selector, ...opts }); }
  key(selector, opts = {}) { return this.call("key", { ...selector, ...opts }); }
  scroll(selector, opts = {}) { return this.call("scroll", { ...selector, ...opts }); }
  drag(selector, opts = {}) { return this.call("drag", { ...selector, ...opts }); }
  cursor(opts = {}) { return this.call("cursor", opts); }
  stop() { return this.call("stop"); }

  close() {
    this.failAll(new Error("CUA daemon socket client closed."));
  }
}
