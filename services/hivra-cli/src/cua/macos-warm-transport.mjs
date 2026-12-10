import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildMacOSWarmSwiftSource } from "./macos-warm-swift.mjs";
import {
  parseJsonLineWorkerMessage,
  PersistentJsonLineTransport,
  WarmTransportUnavailableError,
} from "./warm-transport.mjs";

const execFileAsync = promisify(execFile);

export function parseMacOSWarmWorkerLine(line) {
  return parseJsonLineWorkerMessage(line, ["pid"]);
}

function resolveSecureCacheDir() {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const preferred = join(homedir(), ".cache", "hivra", "cua");
  const fallback = join(tmpdir(), `hivra-cua-cache-${uid}`);
  for (const dir of [preferred, fallback]) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (typeof st.uid === "number" && st.uid !== uid) continue;
      if ((st.mode & 0o077) !== 0) continue;
      return dir;
    } catch {}
  }
  throw new WarmTransportUnavailableError("Unable to create secure macOS CUA cache directory.");
}

export class PersistentMacOSSwiftTransport extends PersistentJsonLineTransport {
  constructor(env = process.env) {
    super({
      label: "macOS CUA worker",
      idleTtlMs: 120_000,
      startupTimeoutMs: 8_000,
      maxBufChars: 32 * 1024 * 1024,
      parseLine: parseMacOSWarmWorkerLine,
      resolveLaunch: async () => {
        const binPath = await this.ensureBinary();
        return {
          command: binPath,
          args: [],
          options: { env: { ...process.env, ...this.env } },
        };
      },
    });
    this.env = env;
    this.compilePromise = null;
    this.compiledBinary = null;
    this.unavailableReason = null;
  }

  async ensureBinary() {
    if (this.compiledBinary && existsSync(this.compiledBinary)) return this.compiledBinary;
    if (this.unavailableReason) throw new WarmTransportUnavailableError(this.unavailableReason);
    if (this.compilePromise) return this.compilePromise;

    this.compilePromise = (async () => {
      try {
        await execFileAsync("which", ["swiftc"], { timeout: 3_000, env: { ...process.env, ...this.env } });
      } catch {
        this.unavailableReason = "swiftc not installed";
        throw new WarmTransportUnavailableError(this.unavailableReason);
      }

      const source = buildMacOSWarmSwiftSource();
      const hash = createHash("sha256").update(source, "utf8").digest("hex").slice(0, 12);
      const dir = resolveSecureCacheDir();
      const binPath = join(dir, `hivra-mac-cua-${hash}`);
      const existingOk = existsSync(binPath) && !lstatSync(binPath).isSymbolicLink();
      if (!existingOk) {
        const srcPath = join(dir, `hivra-mac-cua-${hash}.${process.pid}.swift`);
        const tmpBin = `${binPath}.${process.pid}.tmp`;
        try {
          writeFileSync(srcPath, source, { mode: 0o600 });
          await execFileAsync("swiftc", ["-O", srcPath, "-o", tmpBin], {
            timeout: 120_000,
            env: { ...process.env, ...this.env },
          });
          renameSync(tmpBin, binPath);
        } catch (err) {
          const msg = `swiftc compile failed: ${err instanceof Error ? err.message : String(err)}`;
          const isTransient = Boolean(
            err?.killed ||
            err?.signal === "SIGTERM" ||
            err?.signal === "SIGKILL" ||
            /timed out/i.test(String(err?.message || "")),
          );
          if (!isTransient) {
            this.unavailableReason = msg;
          }
          throw new WarmTransportUnavailableError(msg);
        } finally {
          try { rmSync(srcPath, { force: true }); } catch {}
          try { rmSync(tmpBin, { force: true }); } catch {}
        }
      }
      this.compiledBinary = binPath;
      return binPath;
    })();

    try {
      return await this.compilePromise;
    } catch (err) {
      this.compilePromise = null;
      throw err;
    }
  }
}
