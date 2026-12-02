import { execFileSync } from "node:child_process";
import os from "node:os";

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

export function detectInstalledTools({ execImpl = execFileSync } = {}) {
  const installed = [];
  for (const name of DEV_CLI_CANDIDATES) {
    if (commandExists(name, execImpl)) installed.push(name);
  }
  return installed;
}

export function detectGpuInfo({ platform = process.platform, arch = process.arch, execImpl = execFileSync } = {}) {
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
          ? body.models.map((m) => String(m?.name || "")).filter(Boolean).slice(0, 25)
          : [],
    },
    {
      name: "lm-studio",
      url: "http://127.0.0.1:1234/v1/models",
      port: 1234,
      parseModels: (body) =>
        Array.isArray(body?.data)
          ? body.data.map((m) => String(m?.id || "")).filter(Boolean).slice(0, 25)
          : [],
    },
    {
      name: "vllm",
      url: "http://127.0.0.1:8000/v1/models",
      port: 8000,
      parseModels: (body) =>
        Array.isArray(body?.data)
          ? body.data.map((m) => String(m?.id || "")).filter(Boolean).slice(0, 25)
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
