import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findCompanionBinary } from "./session-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CLI_ENTRY_PATH = path.resolve(__dirname, "..", "bin", "hivra.mjs");

function isExecutable(filePath, platform = process.platform) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function defaultShimDir({ homeDir = os.homedir(), platform = process.platform } = {}) {
  return platform === "win32"
    ? path.join(homeDir, ".hivra", "bin")
    : path.join(homeDir, ".local", "bin");
}

export function resolveInstalledEntryPath(cliPath, fallbackEntryPath = DEFAULT_CLI_ENTRY_PATH) {
  if (!cliPath) return fallbackEntryPath;
  try {
    const real = fs.realpathSync(cliPath);
    if (/\.(?:mjs|cjs|js)$/i.test(real)) return real;
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size === 0 || stat.size > 65536) return fallbackEntryPath;
    const raw = fs.readFileSync(real, "utf8");
    if (raw.includes("\0")) return fallbackEntryPath;
    if (/^#![^\r\n]*\bnode\b/.test(raw)) return real;

    let parsed = null;
    const singleQuoted = raw.match(/\b(?:exec[ \t]+)?node[ \t]+'((?:[^']|'\\'')+)'/);
    if (singleQuoted) {
      parsed = singleQuoted[1].replace(/'\\''/g, "'");
    } else {
      const doubleQuoted = raw.match(/\b(?:exec[ \t]+)?node[ \t]+"([^"\r\n]+)"/);
      if (doubleQuoted) {
        parsed = doubleQuoted[1];
      } else {
        const unquoted = raw.match(/\b(?:exec[ \t]+)?node[ \t]+([^\s"'`$;&|<>]+)/);
        if (unquoted) parsed = unquoted[1];
      }
    }

    if (parsed && parsed.trim()) {
      return path.resolve(path.dirname(real), parsed.trim());
    }
  } catch {
    // Fall back when shim cannot be read or parsed
  }
  return fallbackEntryPath;
}

export function detectCliInstallation({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  execImpl = execFileSync,
} = {}) {
  const pathEnv = typeof env?.PATH === "string" ? env.PATH : "";
  const pathDirs = pathEnv ? pathEnv.split(path.delimiter).filter(Boolean) : [];
  const binNames = platform === "win32" ? ["hivra.cmd", "hivra.exe", "hivra"] : ["hivra"];

  const candidateDirs = [
    ...pathDirs,
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".hivra", "bin"),
    ...(platform === "win32"
      ? [path.join(env?.APPDATA || path.join(homeDir, "AppData", "Roaming"), "npm")]
      : ["/opt/homebrew/bin", "/usr/local/bin"]),
  ];

  let cliPath = null;
  let onPath = false;
  const pathDirSet = new Set(pathDirs.map((d) => path.resolve(d)));

  const seen = new Set();
  for (const dir of candidateDirs) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    for (const name of binNames) {
      const candidate = path.join(resolvedDir, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (isExecutable(candidate, platform)) {
        cliPath = candidate;
        onPath = pathDirSet.has(resolvedDir);
        break;
      }
    }
    if (cliPath) break;
  }

  let npmInstalled = false;
  let npmVersion = null;
  try {
    npmVersion = String(execImpl(platform === "win32" ? "npm.cmd" : "npm", ["--version"], {
      encoding: "utf8",
      timeout: 2000,
    })).trim();
    npmInstalled = Boolean(npmVersion);
  } catch {
    npmInstalled = false;
  }

  const sessiondPath = findCompanionBinary("hivra-sessiond", { homeDir, env });
  const preferredShimDir = defaultShimDir({ homeDir, platform });
  const shimDirOnPath = pathDirSet.has(path.resolve(preferredShimDir));

  return {
    cliInstalled: Boolean(cliPath),
    cliPath,
    onPath,
    nodeVersion: process.version,
    npmInstalled,
    npmVersion,
    sessiondInstalled: Boolean(sessiondPath),
    sessiondPath,
    preferredShimDir,
    shimDirOnPath,
    entryPath: resolveInstalledEntryPath(cliPath, DEFAULT_CLI_ENTRY_PATH),
  };
}

export function installCliShim({
  targetDir,
  cliEntryPath = DEFAULT_CLI_ENTRY_PATH,
  homeDir = os.homedir(),
  platform = process.platform,
  dryRun = false,
} = {}) {
  const dir = targetDir ? path.resolve(targetDir) : defaultShimDir({ homeDir, platform });
  const entry = path.resolve(cliEntryPath);
  const isWin = platform === "win32";
  const shimPath = path.join(dir, isWin ? "hivra.cmd" : "hivra");

  if (isWin && /[\r\n"&|<>^%]/.test(entry)) {
    throw new Error(`Unsafe characters in Windows CLI entry path: ${entry}`);
  }
  const posixEscapedEntry = `'${entry.replace(/'/g, "'\\''")}'`;
  const content = isWin
    ? `@echo off\r\nnode "${entry}" %*\r\n`
    : `#!/bin/sh\n# Managed by Hivra CLI installer\nexec node ${posixEscapedEntry} "$@"\n`;

  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(shimPath, content, { encoding: "utf8", mode: isWin ? 0o644 : 0o755 });
    if (!isWin) {
      fs.chmodSync(shimPath, 0o755);
    }
  }

  return {
    ok: true,
    dryRun,
    shimPath,
    targetDir: dir,
    entryPath: entry,
    platform,
  };
}

export function uninstallCliShim({
  targetDir,
  homeDir = os.homedir(),
  platform = process.platform,
  dryRun = false,
} = {}) {
  const dir = targetDir ? path.resolve(targetDir) : defaultShimDir({ homeDir, platform });
  const isWin = platform === "win32";
  const shimPath = path.join(dir, isWin ? "hivra.cmd" : "hivra");

  if (!fs.existsSync(shimPath)) {
    return { ok: true, dryRun, removed: false, shimPath };
  }

  const raw = fs.readFileSync(shimPath, "utf8");
  const isManaged = raw.includes("Managed by Hivra CLI installer") || raw.includes("hivra.mjs");
  if (!isManaged) {
    return {
      ok: false,
      dryRun,
      removed: false,
      shimPath,
      error: "Refusing to remove existing hivra binary not created by Hivra CLI shim installer.",
    };
  }

  if (!dryRun) {
    fs.unlinkSync(shimPath);
  }
  return { ok: true, dryRun, removed: true, shimPath };
}
