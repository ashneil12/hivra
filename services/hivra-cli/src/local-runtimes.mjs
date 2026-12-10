import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEV_CLI_CANDIDATES = [
  "claude",
  "codex",
  "opencode",
  "aider",
  "ollama",
  "docker",
  "git",
  "node",
  "python3",
];

function commandExists(name, execImpl = execFileSync) {
  const probe = process.platform === "win32" ? "where" : "which";
  try {
    execImpl(probe, [name], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function commandExistsInPath(name, env = process.env, platform = process.platform) {
  const rawPath = typeof env?.PATH === "string" ? env.PATH : "";
  if (!rawPath) return false;
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  const exts =
    platform === "win32"
      ? String(env?.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext ? `${name}${ext}` : name);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (platform !== "win32") {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return true;
      } catch {
        // Not executable in this PATH directory.
      }
    }
  }
  return false;
}

export function detectInstalledTools({
  execImpl = execFileSync,
  env = process.env,
  platform = process.platform,
} = {}) {
  const useInProcessPath = execImpl === execFileSync;
  const installed = [];
  for (const name of DEV_CLI_CANDIDATES) {
    const found = useInProcessPath
      ? commandExistsInPath(name, env, platform)
      : commandExists(name, execImpl);
    if (found) installed.push(name);
  }
  return installed;
}

export function detectGpuInfo({ platform = process.platform, arch = process.arch, execImpl = execFileSync } = {}) {
  if (platform === "darwin" && arch === "arm64" && execImpl === execFileSync) {
    const totalGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
    return { vendor: "apple", name: "Apple Silicon Unified GPU", vramGb: totalGb };
  }

  try {
    const out = execImpl(
      "nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 800, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const firstLine = out.split(/\r?\n/).find(Boolean);
    if (firstLine) {
      const [rawName, rawMemMb] = firstLine.split(",").map((s) => s.trim());
      const vramGb = rawMemMb && Number.isFinite(Number(rawMemMb))
        ? Math.round((Number(rawMemMb) / 1024) * 10) / 10
        : null;
      return { vendor: "nvidia", name: rawName || "NVIDIA GPU", vramGb };
    }
  } catch {
    // No nvidia-smi available.
  }

  if (platform === "darwin" && arch === "arm64") {
    const totalGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
    return { vendor: "apple", name: "Apple Silicon Unified GPU", vramGb: totalGb };
  }

  return null;
}

export async function probeLocalLlmRuntimes({ fetchImpl = globalThis.fetch, timeoutMs = 450 } = {}) {
  const runtimes = [];
  if (typeof fetchImpl !== "function") return runtimes;

  const probes = [
    {
      name: "ollama",
      url: "http://127.0.0.1:11434/api/tags",
      port: 11434,
      parseModels: (body) =>
        Array.isArray(body?.models)
          ? body.models.map((m) => String(m?.name || "").trim().slice(0, 120)).filter(Boolean).slice(0, 25)
          : [],
    },
    {
      name: "lm-studio",
      url: "http://127.0.0.1:1234/v1/models",
      port: 1234,
      parseModels: (body) =>
        Array.isArray(body?.data)
          ? body.data.map((m) => String(m?.id || "").trim().slice(0, 120)).filter(Boolean).slice(0, 25)
          : [],
    },
    {
      name: "vllm",
      url: "http://127.0.0.1:8000/v1/models",
      port: 8000,
      parseModels: (body) =>
        Array.isArray(body?.data)
          ? body.data.map((m) => String(m?.id || "").trim().slice(0, 120)).filter(Boolean).slice(0, 25)
          : [],
    },
  ];

  await Promise.all(
    probes.map(async (probe) => {
      try {
        const res = await fetchImpl(probe.url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return;
        const body = await res.json().catch(() => ({}));
        runtimes.push({
          name: probe.name,
          port: probe.port,
          models: probe.parseModels(body),
        });
      } catch {
        // Runtime not listening locally.
      }
    }),
  );

  return runtimes;
}


const WELL_KNOWN_PORT_LABELS = new Map([
  [11434, "Ollama"],
  [1234, "LM Studio"],
  [8000, "vLLM / Python API"],
  [8080, "HTTP App"],
  [3000, "Next.js / Node Dev"],
  [3001, "Dev Server"],
  [5173, "Vite Dev"],
  [5432, "PostgreSQL"],
  [6379, "Redis"],
  [8888, "Jupyter"],
  [41235, "Hivra Host Daemon"],
]);

function inferPortLabel(port, processName = "") {
  if (WELL_KNOWN_PORT_LABELS.has(port)) return WELL_KNOWN_PORT_LABELS.get(port);
  const proc = String(processName || "").toLowerCase();
  if (proc.includes("ollama")) return "Ollama";
  if (proc.includes("postgres")) return "PostgreSQL";
  if (proc.includes("redis")) return "Redis";
  if (proc.includes("node")) return "Node.js";
  if (proc.includes("python")) return "Python";
  return null;
}

export function parseListeningServices(rawOutput, platform = process.platform) {
  const services = [];
  const seen = new Set();
  const lines = String(rawOutput || "").split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let port = null;
    let bindAddress = "*";
    let pid = null;
    let proc = "";

    if (platform === "darwin") {
      // lsof -nP -iTCP -sTCP:LISTEN: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
      if (/^COMMAND\s+/i.test(trimmed)) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 9) continue;
      proc = parts[0];
      const parsedPid = Number.parseInt(parts[1], 10);
      pid = Number.isFinite(parsedPid) ? parsedPid : null;
      const nameCol = parts.slice(8).join(" ").replace(/\s*\(LISTEN\)\s*$/i, "").trim();
      const idx = nameCol.lastIndexOf(":");
      if (idx === -1) continue;
      bindAddress = nameCol.slice(0, idx) || "*";
      port = Number.parseInt(nameCol.slice(idx + 1), 10);
    } else if (platform === "linux") {
      // ss -tlnp: LISTEN 0 4096 127.0.0.1:11434 0.0.0.0:* users:(("ollama",pid=1234,fd=3))
      if (!/^LISTEN\s+/i.test(trimmed)) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4) continue;
      const localAddr = parts[3];
      const idx = localAddr.lastIndexOf(":");
      if (idx === -1) continue;
      bindAddress = localAddr.slice(0, idx) || "*";
      port = Number.parseInt(localAddr.slice(idx + 1), 10);
      const userCol = parts.slice(5).join(" ");
      const procMatch = userCol.match(/\(\("([^"]+)"/);
      const pidMatch = userCol.match(/pid=(\d+)/);
      proc = procMatch ? procMatch[1] : "";
      pid = pidMatch ? Number.parseInt(pidMatch[1], 10) : null;
    } else if (platform === "win32") {
      // netstat -ano: TCP 127.0.0.1:11434 0.0.0.0:0 LISTENING 4321
      if (!/^TCP\s+/i.test(trimmed) || !/\bLISTENING\b/i.test(trimmed)) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 5) continue;
      const localAddr = parts[1];
      const idx = localAddr.lastIndexOf(":");
      if (idx === -1) continue;
      bindAddress = localAddr.slice(0, idx) || "*";
      port = Number.parseInt(localAddr.slice(idx + 1), 10);
      const parsedPid = Number.parseInt(parts[4], 10);
      pid = Number.isFinite(parsedPid) ? parsedPid : null;
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const key = `${bindAddress}:${port}:${pid ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);

    services.push({
      port,
      bindAddress,
      pid,
      process: proc || null,
      label: inferPortLabel(port, proc),
    });
  }

  return services.sort((a, b) => a.port - b.port).slice(0, 60);
}

export function listListeningServices({ platform = process.platform, execImpl = execFileSync } = {}) {
  try {
    let raw = "";
    if (platform === "darwin") {
      raw = execImpl("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], {
        encoding: "utf8",
        timeout: 2_500,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } else if (platform === "linux") {
      raw = execImpl("ss", ["-tlnp"], {
        encoding: "utf8",
        timeout: 2_500,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } else if (platform === "win32") {
      raw = execImpl("netstat", ["-ano"], {
        encoding: "utf8",
        timeout: 2_500,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } else {
      return [];
    }
    return parseListeningServices(raw, platform);
  } catch {
    return [];
  }
}
