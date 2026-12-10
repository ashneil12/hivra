import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { resolveCliDir } from "./config.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";
import {
  inferLocalPageScopeAndProject,
  listLocalMemoryPages,
  parseGbrainMarkdownPage,
  resolveLocalMemoryDir,
  sanitizeMemorySlug,
} from "./local-memory.mjs";
import {
  detectExplicitProjectMention,
  loadProjectAliases,
  normalizeProjectSlug,
  resolveCanonicalProjectSlug,
} from "../../hivra-agent-link/src/project-scope.mjs";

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
    const names =
      process.platform === "win32" && !path.extname(binName)
        ? [
            ...String(env?.PATHEXT || ".EXE;.CMD;.BAT;.COM")
              .split(";")
              .map((ext) => ext.trim())
              .filter(Boolean)
              .map((ext) => `${binName}${ext.toLowerCase()}`),
            binName,
          ]
        : [binName];
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== "win32") {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Keep scanning.
      }
    }
  }
  return null;
}

async function runBin(bin, args, { env = process.env, homeDir, cwd, timeoutMs = 15_000, execFileImpl = execFileAsync } = {}) {
  try {
    const scopedEnv = {
      ...env,
      ...(homeDir ? { HOME: homeDir } : {}),
      GBRAIN_DISABLE_UPDATE_CHECK: "1",
      NO_UPDATE_NOTIFIER: "1",
    };
    const res = await execFileImpl(bin, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: scopedEnv,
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

export function mirrorLocalPagesForGbrain(pagesDir, mirrorDir) {
  if (!fs.existsSync(pagesDir)) return { count: 0, mirrorDir };
  fs.rmSync(mirrorDir, { recursive: true, force: true });
  fs.mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
  let count = 0;
  for (const entry of fs.readdirSync(pagesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const raw = fs.readFileSync(path.join(pagesDir, entry.name), "utf8");
    const parsed = parseGbrainMarkdownPage(raw);
    const derived = entry.name.slice(0, -3).replace(/--/g, "/");
    let safeSlug;
    try {
      safeSlug = sanitizeMemorySlug(parsed.meta.slug || derived);
    } catch {
      continue;
    }
    const targetPath = path.join(mirrorDir, `${safeSlug}.md`);
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetPath, raw, { mode: 0o600 });
      count += 1;
    } catch {
      // Fallback flat filename on file/directory slug collision (e.g. "a" vs "a.md/b").
      try {
        const flatPath = path.join(mirrorDir, `${safeSlug.replace(/\//g, "--")}.md`);
        fs.writeFileSync(flatPath, raw, { mode: 0o600 });
        count += 1;
      } catch {}
    }
  }
  return { count, mirrorDir };
}

function parseJsonSafe(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function resolveManagedGbrainDir({ brainDir, cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof brainDir === "string" && brainDir.trim()) return path.resolve(brainDir.trim());
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const saved = loadMemoryEngineConfig(effectiveCliDir);
  if (saved.gbrainDir) return path.resolve(saved.gbrainDir);
  return path.join(resolveCliDir(effectiveCliDir), "gbrain");
}

function isGbrainDirInitialized(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return (
    fs.existsSync(path.join(dir, ".gbrain", "config.json")) ||
    fs.existsSync(path.join(dir, "config.json")) ||
    fs.existsSync(path.join(dir, "brain.pglite"))
  );
}

function resolveGbrainProcessHome(brainDir, homeDir) {
  const userGbrainDir = path.join(homeDir || os.homedir(), ".gbrain");
  return path.resolve(brainDir) === path.resolve(userGbrainDir) ? homeDir : brainDir;
}

export async function detectLocalGbrain({
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const resolveBin = whichImpl || ((name) => defaultWhich(name, { homeDir, env }));
  const binPath = resolveBin("gbrain");
  const engineCfg = loadMemoryEngineConfig(effectiveCliDir);
  const brainDir = resolveManagedGbrainDir({ cliDir: effectiveCliDir, homeDir, env });
  const initialized = isGbrainDirInitialized(brainDir);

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

  const gHome = resolveGbrainProcessHome(brainDir, homeDir);
  const [verRes, engRes] = await Promise.all([
    runBin(binPath, ["--version"], { env, homeDir: gHome, timeoutMs: 3000, execFileImpl }),
    runBin(binPath, ["engine", "status", "--json"], { env: { ...env, GBRAIN_DIR: brainDir }, homeDir: gHome, timeoutMs: 4000, execFileImpl }),
  ]);

  const engineStatus = engRes.ok ? parseJsonSafe(engRes.stdout) || (engRes.stdout.trim() ? { raw: engRes.stdout.trim() } : null) : null;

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
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const resolveBin = whichImpl || ((name) => defaultWhich(name, { homeDir, env }));
  const normalizedMode = mode === "postgres" ? "postgres" : "pglite";
  const targetDir = resolveManagedGbrainDir({ brainDir, cliDir: effectiveCliDir, homeDir, env });
  const gHome = resolveGbrainProcessHome(targetDir, homeDir);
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
      const installRes = await runBin(installer.bin, installer.args, { env, homeDir, timeoutMs: 120_000, execFileImpl });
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
      ? ["init", "--prefer-postgres", ...(allowDocker ? ["--allow-docker"] : []), "--non-interactive", "--db-only"]
      : ["init", "--pglite", "--non-interactive", "--db-only", "--path", path.join(targetDir, "brain.pglite")];

  const alreadyInitialized = isGbrainDirInitialized(targetDir);
  const existingEngineCfg = loadMemoryEngineConfig(effectiveCliDir);
  const effectiveGbrainMode =
    alreadyInitialized && fs.existsSync(path.join(targetDir, "brain.pglite")) && normalizedMode !== "pglite"
      ? "pglite"
      : alreadyInitialized && existingEngineCfg?.gbrainDir === targetDir && existingEngineCfg?.gbrainMode
        ? existingEngineCfg.gbrainMode
        : normalizedMode;
  steps.push({
    step: "init_brain",
    args: initArgs,
    brainDir: targetDir,
    skipped: alreadyInitialized,
    ...(alreadyInitialized && effectiveGbrainMode !== normalizedMode
      ? { warning: `Existing gbrain directory uses mode "${effectiveGbrainMode}"; keeping existing mode instead of "${normalizedMode}".` }
      : {}),
    dryRun,
  });

  if (!dryRun && !alreadyInitialized && binPath) {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const initRes = await runBin(binPath, initArgs, {
      env: { ...env, GBRAIN_DIR: targetDir },
      homeDir: gHome,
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
    const mirrorDir = path.join(localDir, `.gbrain-mirror-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`);
    let importRes;
    try {
      mirrorLocalPagesForGbrain(pagesDir, mirrorDir);
      importRes = await runBin(binPath, ["import", mirrorDir, "--no-embed", "--allow-noncanonical-root"], {
        env: { ...env, GBRAIN_DIR: targetDir },
        homeDir: gHome,
        timeoutMs: 45_000,
        execFileImpl,
      });
    } finally {
      try { fs.rmSync(mirrorDir, { recursive: true, force: true }); } catch {}
    }
    syncedPages = importRes.ok;
    steps.push({ step: "import_local_pages", pagesDir: mirrorDir, ok: importRes.ok });
    if (!importRes.ok) {
      return {
        ok: false,
        error: `gbrain initialized, but importing local pages failed: ${importRes.stderr || importRes.stdout}`.trim(),
        steps,
      };
    }
  }

  if (!dryRun) {
    saveMemoryEngineConfig(
      {
        localEngine: "gbrain",
        gbrainMode: effectiveGbrainMode,
        gbrainDir: targetDir,
        managedByHivra: true,
        installedAt: new Date().toISOString(),
        ...(syncedPages ? { lastSyncAt: new Date().toISOString() } : {}),
      },
      effectiveCliDir,
    );
  }

  const status = dryRun
    ? { installed: Boolean(binPath), binPath, brainDir: targetDir, active: false, preferredMode: normalizedMode }
    : await detectLocalGbrain({ cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl });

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
  const mirrorDir = path.join(localDir, `.gbrain-mirror-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`);
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const gHome = resolveGbrainProcessHome(status.brainDir, homeDir);
  let res;
  try {
    mirrorLocalPagesForGbrain(pagesDir, mirrorDir);
    res = await runBin(status.binPath, ["import", mirrorDir, "--no-embed", "--allow-noncanonical-root"], {
      env: { ...env, GBRAIN_DIR: status.brainDir },
      homeDir: gHome,
      timeoutMs: 45_000,
      execFileImpl,
    });
  } finally {
    try { fs.rmSync(mirrorDir, { recursive: true, force: true }); } catch {}
  }
  if (!res.ok) {
    return { ok: false, error: `gbrain import failed: ${res.stderr || res.stdout}`.trim() };
  }
  saveMemoryEngineConfig({ lastSyncAt: new Date().toISOString() }, effectiveCliDir);
  return { ok: true, synced: true, output: res.stdout.trim() };
}

export async function queryLocalGbrain({
  query,
  limit = 8,
  project = null,
  scope = "auto",
  cwd = process.cwd(),
  localMemoryDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  whichImpl,
  execFileImpl = execFileAsync,
} = {}) {
  const trimmedQuery = String(query || "").trim();
  if (!trimmedQuery) return null;
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const status = await detectLocalGbrain({ cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl });
  if (!status.installed || !status.binPath) return null;
  const gHome = resolveGbrainProcessHome(status.brainDir, homeDir);
  const safeLimit = Math.max(1, Math.min(25, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 8));
  const fetchLimit = Math.min(25, Math.max(safeLimit * 3, 12));
  const safeQuery = trimmedQuery.startsWith("-") ? trimmedQuery.replace(/^-+/, "").trim() : trimmedQuery;
  if (!safeQuery) return null;
  const res = await runBin(status.binPath, ["search", "--limit", String(fetchLimit), "--json", "--", safeQuery], {
    env: { ...env, GBRAIN_DIR: status.brainDir },
    homeDir: gHome,
    timeoutMs: 6000,
    execFileImpl,
  });
  if (!res.ok || !res.stdout.trim()) return null;
  const parsed = parseJsonSafe(res.stdout);
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(parsed.hits)
      ? parsed.hits
      : parsed && typeof parsed === "object" && Array.isArray(parsed.results)
        ? parsed.results
        : null;
  if (Array.isArray(rawList)) {
    if (rawList.length === 0) return null;
    const aliases = loadProjectAliases({ homeDir, env, cliDir: effectiveCliDir });
    const localMetaBySlug = new Map();
    const knownProjects = [...Object.keys(aliases), ...Object.values(aliases)];
    try {
      const localPages = listLocalMemoryPages({ localMemoryDir, homeDir, env, limit: 5000 });
      for (const page of localPages) {
        const inferred = inferLocalPageScopeAndProject(page, aliases);
        if (page?.slug) localMetaBySlug.set(String(page.slug).trim().toLowerCase(), inferred);
        if (inferred.projectSlug) knownProjects.push(inferred.projectSlug);
      }
    } catch {
      // Best-effort local metadata enrichment
    }

    const currentProject = resolveCanonicalProjectSlug({
      cwd,
      explicitProject: typeof project === "string" && project.trim() ? project : null,
      homeDir,
      env,
      cliDir: effectiveCliDir,
    });
    if (currentProject) knownProjects.push(currentProject);

    const effectiveScope = ["auto", "current", "all", "global"].includes(String(scope || "auto").toLowerCase())
      ? String(scope || "auto").toLowerCase()
      : "auto";

    const enriched = [];
    for (const hit of rawList) {
      if (!hit || typeof hit !== "object") continue;
      const slug = String(hit.slug || "unknown");
      const fromLocal = localMetaBySlug.get(slug.trim().toLowerCase());
      const inferred = inferLocalPageScopeAndProject(
        {
          slug,
          title: hit.title,
          tags: Array.isArray(hit.tags) ? hit.tags : [],
          source: hit.source,
          memoryScope: hit.memoryScope ?? hit.memory_scope ?? fromLocal?.memoryScope ?? null,
          projectSlug: hit.projectSlug ?? hit.project_slug ?? fromLocal?.projectSlug ?? null,
          expiresAt: hit.expiresAt ?? hit.expires_at ?? fromLocal?.expiresAt ?? null,
        },
        aliases,
      );
      if (inferred.memoryScope === "ephemeral" || inferred.expired) continue;
      if (inferred.projectSlug) knownProjects.push(inferred.projectSlug);
      enriched.push({
        ...hit,
        slug,
        memoryScope: inferred.memoryScope,
        projectSlug: inferred.projectSlug,
      });
    }

    if (enriched.length === 0) return null;

    let filtered = enriched;
    if (effectiveScope === "global") {
      filtered = enriched.filter((hit) => hit.memoryScope === "global");
    } else if (effectiveScope === "current" && currentProject) {
      filtered = enriched.filter(
        (hit) => hit.memoryScope === "global" || hit.projectSlug === currentProject,
      );
    }

    if (filtered.length === 0) return null;

    if (effectiveScope === "auto") {
      const rawMentioned = detectExplicitProjectMention(safeQuery, knownProjects);
      const mentioned = rawMentioned ? (aliases[rawMentioned] || rawMentioned) : null;
      const boostProject = mentioned || currentProject;
      if (boostProject) {
        const total = filtered.length;
        filtered = filtered
          .map((hit, idx) => {
            const candidateScore =
              typeof hit.score === "number" && Number.isFinite(hit.score) && hit.score > 0
                ? hit.score
                : typeof hit.rank === "number" && Number.isFinite(hit.rank) && hit.rank > 0
                  ? hit.rank
                  : (total - idx) / Math.max(1, total);
            const boostedScore =
              hit.projectSlug === boostProject ? candidateScore * 1.2 + 0.15 : candidateScore;
            return { hit, idx, boostedScore };
          })
          .sort((a, b) => b.boostedScore - a.boostedScore || a.idx - b.idx)
          .map((entry) => entry.hit);
      }
    }

    const rankedHits = filtered.slice(0, safeLimit);
    const formatted = rankedHits.map((hit) => {
      const slug = hit.slug || "unknown";
      const title = hit.title || slug;
      const badge = hit.memoryScope === "global"
        ? "[global]"
        : hit.projectSlug
          ? `[project:${hit.projectSlug}]`
          : "";
      const snippet = String(hit.chunk_text || hit.snippet || "").replace(/\s+/g, " ").trim().slice(0, 220);
      return badge
        ? `- **${title}** (\`${slug}\`) ${badge}: ${snippet}`
        : `- **${title}** (\`${slug}\`): ${snippet}`;
    });
    return { engine: "gbrain", hits: rankedHits, text: formatted.join("\n") };
  }
  return {
    engine: "gbrain",
    text: res.stdout.trim().split(/\r?\n/).slice(0, Math.max(8, safeLimit * 4)).join("\n"),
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
  const gHome = resolveGbrainProcessHome(status.brainDir, homeDir);
  const res = await runBin(status.binPath, ["doctor", "--json", "--fast"], {
    env: { ...env, GBRAIN_DIR: status.brainDir },
    homeDir: gHome,
    timeoutMs: 12_000,
    execFileImpl,
  });
  const parsed = parseJsonSafe(res.stdout);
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
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const normalized = engine === "gbrain" ? "gbrain" : "local";
  if (normalized === "gbrain") {
    const status = await detectLocalGbrain({ cliDir: effectiveCliDir, homeDir, env, whichImpl, execFileImpl });
    if (!status.installed) {
      return {
        ok: false,
        error: "Local gbrain is not installed yet. Run `hivra mem gbrain install` to install and enable it.",
      };
    }
  }
  const cfg = saveMemoryEngineConfig({ localEngine: normalized }, effectiveCliDir);
  return { ok: true, config: cfg };
}

const EXTERNAL_MEMORY_PATTERNS = [
  { id: "gbrain", label: "Standalone gbrain", pattern: /\bgbrain\b/i },
  { id: "memtrace", label: "Memtrace", pattern: /\bmemtrace\b/i },
  { id: "mem0", label: "Mem0", pattern: /\bmem0\b|openmemory/i },
  { id: "zep", label: "Zep", pattern: /\bzep[_-]?memory\b|\bgraphiti\b/i },
  { id: "basic-memory", label: "Basic Memory", pattern: /\bbasic[-_]memory\b/i },
  { id: "mcp-memory", label: "Custom Memory MCP", pattern: /"memory"\s*:\s*\{|\[\s*mcp_servers\.memory\b|mcp-memory|server-memory/i },
];

export function detectExternalMemorySystems({ homeDir = os.homedir(), cliDir, env = process.env } = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const cfg = loadMemoryEngineConfig(effectiveCliDir);
  const userGbrainCfg = path.join(homeDir, ".gbrain", "config.json");
  const managedSharesUserGbrain = cfg.gbrainDir && path.resolve(cfg.gbrainDir) === path.resolve(path.join(homeDir, ".gbrain"));
  const candidates = [
    { source: "claude-hooks", file: path.join(homeDir, ".claude", "settings.json") },
    { source: "claude-mcp", file: path.join(homeDir, ".claude.json") },
    { source: "codex-hooks", file: path.join(homeDir, ".codex", "hooks.json") },
    { source: "codex-config", file: path.join(homeDir, ".codex", "config.toml") },
    { source: "cursor-hooks", file: path.join(homeDir, ".cursor", "hooks.json") },
    { source: "cursor-mcp", file: path.join(homeDir, ".cursor", "mcp.json") },
    { source: "antigravity-mcp", file: path.join(homeDir, ".gemini", "antigravity", "mcp_config.json") },
  ];
  const found = new Map();
  if (!(cfg.managedByHivra && cfg.localEngine === "gbrain" && managedSharesUserGbrain) && fs.existsSync(userGbrainCfg)) {
    found.set("gbrain", { id: "gbrain", label: "Standalone gbrain", sources: ["gbrain-home"] });
  }
  const extractRelevantConfigSurface = (filePath, raw) => {
    if (filePath.endsWith(".toml")) {
      return raw
        .split(/\r?\n/)
        .map((line) => line.replace(/#.*$/, ""))
        .join("\n");
    }
    if (filePath.endsWith(".json")) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const relevant = {};
          if (parsed.mcpServers && typeof parsed.mcpServers === "object") {
            const filteredServers = {};
            for (const [k, v] of Object.entries(parsed.mcpServers)) {
              if (k === "hivra" || k === "hivra-stack") continue;
              if (v && typeof v === "object" && v.disabled === true) continue;
              filteredServers[k] = v;
            }
            relevant.mcpServers = filteredServers;
          }
          if (parsed.hooks && typeof parsed.hooks === "object") {
            relevant.hooks = parsed.hooks;
          }
          if (Object.keys(relevant).length > 0) {
            return JSON.stringify(relevant);
          }
          return "";
        }
      } catch {
        // Fall back to raw text if file is non-JSON / JSONC.
      }
    }
    return raw;
  };
  for (const c of candidates) {
    if (!fs.existsSync(c.file)) continue;
    let raw = "";
    try {
      raw = fs.readFileSync(c.file, "utf8");
    } catch {
      continue;
    }
    const surface = extractRelevantConfigSurface(c.file, raw).replace(/hivra\s+mem\s+gbrain\b/gi, "");
    if (!surface) continue;
    for (const rule of EXTERNAL_MEMORY_PATTERNS) {
      if (rule.id === "gbrain" && cfg.managedByHivra && cfg.localEngine === "gbrain" && managedSharesUserGbrain) continue;
      if (rule.pattern.test(surface)) {
        const entry = found.get(rule.id) || { id: rule.id, label: rule.label, sources: [] };
        if (!entry.sources.includes(c.source)) entry.sources.push(c.source);
        found.set(rule.id, entry);
      }
    }
  }
  return Array.from(found.values());
}

export function resolveEffectiveMemoryMode({ cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const cfg = loadMemoryEngineConfig(effectiveCliDir);
  const externalSystems = detectExternalMemorySystems({ homeDir, cliDir: effectiveCliDir, env });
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

export function setLocalMemoryMode({ mode, cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  const normalized = String(mode || "").trim().toLowerCase();
  if (!["auto", "primary", "coexist", "off"].includes(normalized)) {
    return { ok: false, error: 'Usage: hivra mem mode <auto|primary|coexist|off>' };
  }
  const effectiveCliDir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const config = saveMemoryEngineConfig({ memoryMode: normalized }, effectiveCliDir);
  const resolved = resolveEffectiveMemoryMode({ cliDir: effectiveCliDir, homeDir, env });
  return { ok: true, config, ...resolved };
}
