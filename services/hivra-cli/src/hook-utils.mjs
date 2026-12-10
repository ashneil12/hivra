import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const READ_ONLY_TOOL_NAMES = new Set([
  "read",
  "view",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "grep",
  "glob",
  "ls",
  "list_dir",
  "find_by_name",
  "grep_search",
  "read_file",
]);

export function resolveEffectiveCliDir({ cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof cliDir === "string" && cliDir.trim()) return path.resolve(cliDir.trim());
  if (typeof env?.HIVRA_CLI_DIR === "string" && env.HIVRA_CLI_DIR.trim()) return path.resolve(env.HIVRA_CLI_DIR.trim());
  return path.join(homeDir || os.homedir(), ".hivra");
}

export function resolveHookMeshSocketPath({ homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof env?.HIVRA_MESH_SOCKET === "string" && env.HIVRA_MESH_SOCKET.trim()) {
    return env.HIVRA_MESH_SOCKET.trim();
  }
  if (typeof env?.HIVRA_RUNTIME_DIR === "string" && env.HIVRA_RUNTIME_DIR.trim()) {
    return path.join(env.HIVRA_RUNTIME_DIR.trim(), "mesh.sock");
  }
  if (typeof env?.XDG_RUNTIME_DIR === "string" && env.XDG_RUNTIME_DIR.trim()) {
    return path.join(env.XDG_RUNTIME_DIR.trim(), "hivra", "mesh.sock");
  }
  return path.join(homeDir, ".local", "state", "hivra", "run", "mesh.sock");
}

export function parseHookCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--stdin-json") {
      flags["stdin-json"] = true;
    } else if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
        flags[body] = argv[i + 1];
        i += 1;
      } else {
        flags[body] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

export function readHookStdinFast({ maxBytes = 512 * 1024, idleTimeoutMs = 150, totalTimeoutMs = 400 } = {}) {
  if (process.stdin.isTTY) return Promise.resolve({});
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let idleTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      process.stdin.pause();
      const raw = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    };
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, idleTimeoutMs);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (totalBytes + buf.length > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        finish();
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
      resetIdle();
    };
    const totalTimer = setTimeout(finish, totalTimeoutMs);
    resetIdle();
    process.stdin.on("data", onData);
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
    process.stdin.resume();
  });
}

export function readFeaturesSnapshot(cliDir, homeDir = os.homedir(), env = process.env) {
  const dir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const file = path.join(dir, "features.json");
  if (!fs.existsSync(file)) return { agentHooks: true, agentMesh: true, sharedMemory: true, codeQuality: true };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const map = parsed?.features && typeof parsed.features === "object" ? parsed.features : parsed;
    return {
      agentHooks: map?.["agent-hooks"] !== false,
      agentMesh: map?.["agent-mesh"] !== false,
      sharedMemory: map?.["shared-memory"] !== false,
      codeQuality: map?.["code-quality"] !== false,
    };
  } catch {
    return { agentHooks: true, agentMesh: true, sharedMemory: true, codeQuality: true };
  }
}

export function isMemoryModeOff(cliDir, homeDir = os.homedir(), env = process.env) {
  const dir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const file = path.join(dir, "memory-engine.json");
  if (!fs.existsSync(file)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed?.memoryMode === "off";
  } catch {
    return false;
  }
}

export function isQualityModeOff(cliDir, homeDir = os.homedir(), env = process.env) {
  const dir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const file = path.join(dir, "quality-engine.json");
  if (!fs.existsSync(file)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed?.qualityMode === "off";
  } catch {
    return false;
  }
}
