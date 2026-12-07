import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { resolveCliDir } from "./config.mjs";
import { resolveLocalMemoryDir } from "./local-memory.mjs";

const execFileAsync = promisify(execFile);

const ENGINE_CONFIG_FILENAME = "memory-engine.json";

export function memoryEngineConfigPath(cliDir) {
  return path.join(resolveCliDir(cliDir), ENGINE_CONFIG_FILENAME);
}

export function loadMemoryEngineConfig(cliDir) {
  const file = memoryEngineConfigPath(cliDir);
  const defaults = {
    localEngine: "local",
    memoryMode: "auto",
    gbrainMode: "pglite",
    gbrainDir: null,
    managedByHivra: false,
    installedAt: null,
    lastSyncAt: null,
  };
  if (!fs.existsSync(file)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      ...defaults,
      ...(parsed && typeof parsed === "object" ? parsed : {}),
      localEngine: parsed?.localEngine === "gbrain" ? "gbrain" : "local",
      memoryMode: ["auto", "primary", "coexist", "off"].includes(parsed?.memoryMode) ? parsed.memoryMode : "auto",
      gbrainMode: parsed?.gbrainMode === "postgres" ? "postgres" : "pglite",
    };
  } catch {
    return defaults;
  }
}

export function saveMemoryEngineConfig(patch, cliDir) {
  const file = memoryEngineConfigPath(cliDir);
  const current = loadMemoryEngineConfig(cliDir);
  const next = {
    ...current,
    ...(patch && typeof patch === "object" ? patch : {}),
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Ignore on platforms without POSIX chmod.
  }
  fs.renameSync(tmp, file);
  return next;
}

function defaultWhich(binName, { homeDir = os.homedir(), env = process.env } = {}) {
  const extraDirs = [
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const pathDirs = [...String(env?.PATH || "").split(path.delimiter).filter(Boolean), ...extraDirs];
  const seen = new Set();
  for (const dir of pathDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

async function runBin(bin, args, { env = process.env, cwd, timeoutMs = 15_000, execFileImpl = execFileAsync } = {}) {
  try {
    const res = await execFileImpl(bin, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...env,
        GBRAIN_DISABLE_UPDATE_CHECK: "1",
        NO_UPDATE_NOTIFIER: "1",
      },
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: String(res?.stdout || ""),
      stderr: String(res?.stderr || ""),
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || err?.message || ""),
    };
  }
}

export function resolveManagedGbrainDir({ brainDir, cliDir, homeDir = os.homedir() } = {}) {
  if (typeof brainDir === "string" && brainDir.trim()) return path.resolve(brainDir.trim());
  const saved = loadMemoryEngineConfig(cliDir);
  if (saved.gbrainDir) return path.resolve(saved.gbrainDir);
  const existingUserGbrain = path.join(homeDir, ".gbrain");
  if (fs.existsSync(existingUserGbrain)) return existingUserGbrain;
  return path.join(resolveCliDir(cliDir), "gbrain");
}

export async function detectLocalGbrain({
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const resolveBin = whichImpl || ((name) => defaultWhich(name, { homeDir, env }));
  const binPath = resolveBin("gbrain");
  const engineCfg = loadMemoryEngineConfig(cliDir);
  const brainDir = resolveManagedGbrainDir({ cliDir, homeDir });
  const initialized = fs.existsSync(brainDir) && fs.readdirSync(brainDir).length > 0;

  if (!binPath) {
    return {
      installed: false,
      binPath: null,
      version: null,
      initialized,
      brainDir,
      active: false,
      managedByHivra: engineCfg.managedByHivra,
      preferredMode: engineCfg.gbrainMode,
      engineStatus: null,
    };
  }

  const [verRes, engRes] = await Promise.all([
    runBin(binPath, ["--version"], { env, timeoutMs: 3000, execFileImpl }),
    runBin(binPath, ["engine", "status", "--json"], { env, timeoutMs: 4000, execFileImpl }),
  ]);

  let engineStatus = null;
  if (engRes.ok && engRes.stdout.trim()) {
    try {
      engineStatus = JSON.parse(engRes.stdout.trim());
    } catch {
      engineStatus = { raw: engRes.stdout.trim() };
    }
  }

  return {
    installed: true,
    binPath,
    version: verRes.ok ? verRes.stdout.trim().split(/\r?\n/)[0] || null : null,
    initialized,
    brainDir,
    active: engineCfg.localEngine === "gbrain",
    managedByHivra: engineCfg.managedByHivra,
    preferredMode: engineCfg.gbrainMode,
    engineStatus,
  };
}

export async function installLocalGbrain({
  mode = "pglite",
  allowDocker = false,
  brainDir,
  dryRun = false,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const resolveBin = whichImpl || ((name) => defaultWhich(name, { homeDir, env }));
  const normalizedMode = mode === "postgres" ? "postgres" : "pglite";
  const targetDir = resolveManagedGbrainDir({ brainDir, cliDir, homeDir });
  const steps = [];

  let binPath = resolveBin("gbrain");
  if (!binPath) {
    const bunBin = resolveBin("bun");
    const npmBin = resolveBin("npm");
    const installer = bunBin
      ? { bin: bunBin, args: ["install", "-g", "gbrain"], label: "bun install -g gbrain" }
      : npmBin
        ? { bin: npmBin, args: ["install", "-g", "gbrain"], label: "npm install -g gbrain" }
        : null;

    if (!installer) {
      return {
        ok: false,
        error: "Neither bun nor npm was found on PATH to install gbrain. Install Bun or Node/npm, or install gbrain manually and re-run `hivra mem gbrain enable`.",
      };
    }

    steps.push({ step: "install_binary", command: installer.label, dryRun });
    if (!dryRun) {
      const installRes = await runBin(installer.bin, installer.args, { env, timeoutMs: 120_000, execFileImpl });
      if (!installRes.ok) {
        return {
          ok: false,
          error: `Failed to install gbrain via ${installer.label}: ${installRes.stderr || installRes.stdout}`.trim(),
          steps,
        };
      }
      binPath = resolveBin("gbrain");
      if (!binPath) {
        return {
          ok: false,
          error: `gbrain installed via ${installer.label}, but binary was not found on PATH. Ensure ~/.bun/bin or ~/.local/bin is in PATH.`,
          steps,
        };
      }
    }
  } else {
    steps.push({ step: "detect_binary", binPath, alreadyInstalled: true });
  }

  const initArgs =
    normalizedMode === "postgres"
      ? ["init", "--prefer-postgres", ...(allowDocker ? ["--allow-docker"] : [])]
      : ["init", "--pglite"];

  const alreadyInitialized = fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0;
  steps.push({ step: "init_brain", args: initArgs, brainDir: targetDir, skipped: alreadyInitialized, dryRun });

  if (!dryRun && !alreadyInitialized && binPath) {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const initRes = await runBin(binPath, initArgs, {
      env: { ...env, GBRAIN_DIR: targetDir },
      cwd: targetDir,
      timeoutMs: 60_000,
      execFileImpl,
    });
    if (!initRes.ok) {
      return {
        ok: false,
        error: `gbrain init failed: ${initRes.stderr || initRes.stdout}`.trim(),
        steps,
      };
    }
  }

  const localDir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const pagesDir = path.join(localDir, "pages");
  let syncedPages = false;
  if (!dryRun && binPath && fs.existsSync(pagesDir) && fs.readdirSync(pagesDir).some((f) => f.endsWith(".md"))) {
    const importRes = await runBin(binPath, ["import", pagesDir, "--no-embed"], {
      env: { ...env, GBRAIN_DIR: targetDir },
      timeoutMs: 45_000,
      execFileImpl,
    });
    syncedPages = importRes.ok;
    steps.push({ step: "import_local_pages", pagesDir, ok: importRes.ok });
  }

  if (!dryRun) {
    saveMemoryEngineConfig(
      {
        localEngine: "gbrain",
        gbrainMode: normalizedMode,
        gbrainDir: targetDir,
        managedByHivra: true,
        installedAt: new Date().toISOString(),
        ...(syncedPages ? { lastSyncAt: new Date().toISOString() } : {}),
      },
      cliDir,
    );
  }

  const status = dryRun
    ? { installed: Boolean(binPath), binPath, brainDir: targetDir, active: false, preferredMode: normalizedMode }
    : await detectLocalGbrain({ cliDir, homeDir, env, whichImpl, execFileImpl });

  return {
    ok: true,
    dryRun,
    mode: normalizedMode,
    brainDir: targetDir,
    syncedPages,
    steps,
    status,
  };
}

export async function syncLocalMemoryToGbrain({
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const status = await detectLocalGbrain({ cliDir, homeDir, env, whichImpl, execFileImpl });
  if (!status.installed || !status.binPath) {
    return { ok: false, error: "Local gbrain is not installed. Run `hivra mem gbrain install` first." };
  }
  const localDir = resolveLocalMemoryDir(localMemoryDir, { homeDir, env });
  const pagesDir = path.join(localDir, "pages");
  if (!fs.existsSync(pagesDir) || !fs.readdirSync(pagesDir).some((f) => f.endsWith(".md"))) {
    return { ok: true, synced: false, message: "No local Markdown pages to sync yet." };
  }
  const res = await runBin(status.binPath, ["import", pagesDir, "--no-embed"], {
    env: { ...env, GBRAIN_DIR: status.brainDir },
    timeoutMs: 45_000,
    execFileImpl,
  });
  if (!res.ok) {
    return { ok: false, error: `gbrain import failed: ${res.stderr || res.stdout}`.trim() };
  }
  saveMemoryEngineConfig({ lastSyncAt: new Date().toISOString() }, cliDir);
  return { ok: true, synced: true, output: res.stdout.trim() };
}

export async function queryLocalGbrain({
  query,
  limit = 8,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const status = await detectLocalGbrain({ cliDir, homeDir, env, whichImpl, execFileImpl });
  if (!status.installed || !status.binPath) return null;
  const res = await runBin(status.binPath, ["search", String(query || "").trim()], {
    env: { ...env, GBRAIN_DIR: status.brainDir },
    timeoutMs: 6000,
    execFileImpl,
  });
  if (!res.ok || !res.stdout.trim()) return null;
  return {
    engine: "gbrain",
    text: res.stdout.trim().split(/\r?\n/).slice(0, Math.max(8, Number(limit) * 4)).join("\n"),
  };
}

export async function runLocalGbrainDoctor({
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const status = await detectLocalGbrain({ cliDir, homeDir, env, whichImpl, execFileImpl });
  if (!status.installed || !status.binPath) {
    return { ok: false, installed: false, error: "gbrain is not installed. Run `hivra mem gbrain install` to set it up." };
  }
  const res = await runBin(status.binPath, ["doctor", "--json", "--fast"], {
    env: { ...env, GBRAIN_DIR: status.brainDir },
    timeoutMs: 12_000,
    execFileImpl,
  });
  let parsed = null;
  try {
    parsed = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
  } catch {
    parsed = null;
  }
  return {
    ok: res.ok,
    installed: true,
    status,
    doctor: parsed || { raw: (res.stdout || res.stderr).trim() },
  };
}

export async function setLocalMemoryEngine({
  engine,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const normalized = engine === "gbrain" ? "gbrain" : "local";
  if (normalized === "gbrain") {
    const status = await detectLocalGbrain({ cliDir, homeDir, env, whichImpl, execFileImpl });
    if (!status.installed) {
      return {
        ok: false,
        error: "Local gbrain is not installed yet. Run `hivra mem gbrain install` to install and enable it.",
      };
    }
  }
  const cfg = saveMemoryEngineConfig({ localEngine: normalized }, cliDir);
  return { ok: true, config: cfg };
}

const EXTERNAL_MEMORY_PATTERNS = [
  { id: "gbrain", label: "Standalone gbrain", pattern: /\bgbrain\b/i },
  { id: "memtrace", label: "Memtrace", pattern: /\bmemtrace\b/i },
  { id: "mem0", label: "Mem0", pattern: /\bmem0\b|openmemory/i },
  { id: "zep", label: "Zep", pattern: /\bzep[_-]?memory\b|\bgraphiti\b/i },
  { id: "basic-memory", label: "Basic Memory", pattern: /\bbasic[-_]memory\b/i },
  { id: "mcp-memory", label: "Custom Memory MCP", pattern: /"memory"\s*:\s*\{|mcp-memory|server-memory/i },
];

export function detectExternalMemorySystems({ homeDir = os.homedir(), cliDir } = {}) {
  const cfg = loadMemoryEngineConfig(cliDir);
  const candidates = [
    { source: "claude-hooks", file: path.join(homeDir, ".claude", "settings.json") },
    { source: "claude-mcp", file: path.join(homeDir, ".claude.json") },
    { source: "codex-hooks", file: path.join(homeDir, ".codex", "hooks.json") },
    { source: "codex-config", file: path.join(homeDir, ".codex", "config.toml") },
    { source: "cursor-mcp", file: path.join(homeDir, ".cursor", "mcp.json") },
    { source: "antigravity-mcp", file: path.join(homeDir, ".gemini", "antigravity", "mcp_config.json") },
  ];
  const found = new Map();
  for (const c of candidates) {
    if (!fs.existsSync(c.file)) continue;
    let raw = "";
    try {
      raw = fs.readFileSync(c.file, "utf8");
    } catch {
      continue;
    }
    for (const rule of EXTERNAL_MEMORY_PATTERNS) {
      if (rule.id === "gbrain" && cfg.managedByHivra && cfg.localEngine === "gbrain") continue;
      if (rule.pattern.test(raw)) {
        const entry = found.get(rule.id) || { id: rule.id, label: rule.label, sources: [] };
        if (!entry.sources.includes(c.source)) entry.sources.push(c.source);
        found.set(rule.id, entry);
      }
    }
  }
  return Array.from(found.values());
}

export function resolveEffectiveMemoryMode({ cliDir, homeDir = os.homedir() } = {}) {
  const cfg = loadMemoryEngineConfig(cliDir);
  const externalSystems = detectExternalMemorySystems({ homeDir, cliDir });
  const configuredMode = cfg.memoryMode || "auto";
  const effectiveMode =
    configuredMode === "auto"
      ? externalSystems.length > 0
        ? "coexist"
        : "primary"
      : configuredMode;
  return {
    configuredMode,
    effectiveMode,
    externalSystems,
  };
}

export function setLocalMemoryMode({ mode, cliDir, homeDir = os.homedir() } = {}) {
  const normalized = String(mode || "").trim().toLowerCase();
  if (!["auto", "primary", "coexist", "off"].includes(normalized)) {
    return { ok: false, error: 'Usage: hivra mem mode <auto|primary|coexist|off>' };
  }
  const config = saveMemoryEngineConfig({ memoryMode: normalized }, cliDir);
  const resolved = resolveEffectiveMemoryMode({ cliDir, homeDir });
  return { ok: true, config, ...resolved };
}
