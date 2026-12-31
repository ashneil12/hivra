import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CLI_ENTRY_PATH } from "./cli-installer.mjs";

const STANDALONE_MESH_BIN_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "bin",
  "hivra-mesh.mjs",
);

function resolveDefaultMeshCliEntryPath() {
  if (fs.existsSync(DEFAULT_CLI_ENTRY_PATH)) return DEFAULT_CLI_ENTRY_PATH;
  if (fs.existsSync(STANDALONE_MESH_BIN_PATH)) return STANDALONE_MESH_BIN_PATH;
  return DEFAULT_CLI_ENTRY_PATH;
}

const HOMEBREW_PREFIXES = ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"];

function assertSafeServicePath(value, label) {
  const str = String(value || "");
  if (!str || /[\x00-\x1F\x7F]/.test(str)) {
    throw new Error(`Invalid ${label}: must not be empty or contain control characters.`);
  }
  return str;
}

export function normalizeHomebrewNodePath(nodePath, existsSync = fs.existsSync) {
  const str = String(nodePath || "");
  for (const prefix of HOMEBREW_PREFIXES) {
    const cellarPrefix = `${prefix}/Cellar/`;
    if (!str.startsWith(cellarPrefix)) continue;
    const parts = str.slice(cellarPrefix.length).split("/");
    if (parts.length !== 4) return str;
    const [formula, version, binDir, binName] = parts;
    if (
      !formula ||
      !version ||
      formula === "." ||
      formula === ".." ||
      version === "." ||
      version === ".." ||
      binDir !== "bin" ||
      binName !== "node"
    ) {
      return str;
    }
    const stableOptPath = `${prefix}/opt/${formula}/bin/node`;
    try {
      if (typeof existsSync === "function" && existsSync(stableOptPath)) {
        return stableOptPath;
      }
    } catch {
      // Fall back to original nodePath if probing the opt symlink fails.
    }
    return str;
  }
  return str;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeSystemdArg(value) {
  const str = assertSafeServicePath(value, "systemd path");
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

function escapeSystemdPath(value) {
  const str = assertSafeServicePath(value, "systemd path");
  if (str.endsWith("\\")) {
    throw new Error("Invalid systemd path: must not end with a trailing backslash.");
  }
  return str.replace(/%/g, "%%");
}

function escapeSystemdEnvAssignment(key, value) {
  const safeVal = assertSafeServicePath(value, `systemd env ${key}`);
  // Per systemd.exec(5), Environment= does not expand $ or unescape $$, so keep $ literal.
  const escaped = `${key}=${safeVal}`
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%");
  return `"${escaped}"`;
}

function assertSafeBatchPath(value, label) {
  const str = assertSafeServicePath(value, label);
  if (/[%"^&|<>!]/.test(str)) {
    throw new Error(`Refused unsafe character in Windows startup ${label}.`);
  }
  return str;
}

export function resolveMeshAutostartConfig({
  homeDir = os.homedir(),
  platform = process.platform,
  nodePath = process.execPath,
  cliEntryPath = resolveDefaultMeshCliEntryPath(),
  existsSync = fs.existsSync,
} = {}) {
  const rawHome = assertSafeServicePath(homeDir, "homeDir");
  const safeHome =
    platform === "win32" || /^[A-Za-z]:[\\/]/.test(rawHome)
      ? rawHome
      : assertSafeServicePath(path.resolve(rawHome), "homeDir");
  const safeNode = normalizeHomebrewNodePath(assertSafeServicePath(nodePath, "nodePath"), existsSync);
  const entry = assertSafeServicePath(path.resolve(cliEntryPath), "cliEntryPath");
  const logDir = path.join(safeHome, ".local", "state", "hivra");
  const logFile = path.join(logDir, "mesh.log");

  if (platform === "darwin") {
    const filePath = path.join(safeHome, "Library", "LaunchAgents", "cloud.hivra.mesh.plist");
    const envPath = `${path.join(safeHome, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:${path.dirname(safeNode)}:/usr/bin:/bin:/usr/sbin:/sbin`;
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      "  <string>cloud.hivra.mesh</string>",
      "  <key>ProgramArguments</key>",
      "  <array>",
      `    <string>${escapeXml(safeNode)}</string>`,
      `    <string>${escapeXml(entry)}</string>`,
      "    <string>mesh</string>",
      "    <string>serve</string>",
      "  </array>",
      "  <key>RunAtLoad</key>",
      "  <true/>",
      "  <key>KeepAlive</key>",
      "  <true/>",
      "  <key>ProcessType</key>",
      "  <string>Interactive</string>",
      "  <key>WorkingDirectory</key>",
      `  <string>${escapeXml(safeHome)}</string>`,
      "  <key>EnvironmentVariables</key>",
      "  <dict>",
      "    <key>HOME</key>",
      `    <string>${escapeXml(safeHome)}</string>`,
      "    <key>PATH</key>",
      `    <string>${escapeXml(envPath)}</string>`,
      "  </dict>",
      "  <key>StandardOutPath</key>",
      `  <string>${escapeXml(logFile)}</string>`,
      "  <key>StandardErrorPath</key>",
      `  <string>${escapeXml(logFile)}</string>`,
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
    return { kind: "launchd", platform, filePath, logDir, content };
  }

  if (platform === "win32") {
    const winNode = assertSafeBatchPath(safeNode, "nodePath");
    const winEntry = assertSafeBatchPath(entry, "cliEntryPath");
    const filePath = path.join(
      safeHome,
      "AppData",
      "Roaming",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
      "hivra-mesh.cmd",
    );
    const content = `@echo off\r\nstart "" /B "${winNode}" "${winEntry}" mesh serve\r\n`;
    return { kind: "windows-startup", platform, filePath, logDir, content };
  }

  const filePath = path.join(safeHome, ".config", "systemd", "user", "hivra-mesh.service");
  const content = [
    "[Unit]",
    "Description=Hivra Local Agent Mesh Daemon",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${escapeSystemdPath(safeHome)}`,
    `Environment=${escapeSystemdEnvAssignment("HOME", safeHome)}`,
    `ExecStart=${escapeSystemdArg(safeNode)} ${escapeSystemdArg(entry)} mesh serve`,
    "Restart=on-failure",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return { kind: "systemd-user", platform, filePath, logDir, content };
}

export function getMeshAutostartStatus({ homeDir = os.homedir(), platform = process.platform } = {}) {
  const cfg = resolveMeshAutostartConfig({ homeDir, platform });
  return {
    enabled: fs.existsSync(cfg.filePath),
    kind: cfg.kind,
    platform: cfg.platform,
    filePath: cfg.filePath,
  };
}

function assertNotSymlinkOrWrongType(targetPath, expectedType, label) {
  let st = null;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to use symlinked ${label}: ${targetPath}`);
  }
  if (expectedType === "dir" && !st.isDirectory()) {
    throw new Error(`Refusing to use non-directory ${label}: ${targetPath}`);
  }
  if (expectedType === "file" && !st.isFile()) {
    throw new Error(`Refusing to use non-regular file ${label}: ${targetPath}`);
  }
  return st;
}

export function restartManagedMeshService({
  homeDir = os.homedir(),
  platform = process.platform,
  execImpl = execFileSync,
} = {}) {
  const status = getMeshAutostartStatus({ homeDir, platform });
  if (!status.enabled) {
    return { restarted: false, managed: false, kind: status.kind };
  }
  try {
    if (platform === "linux") {
      execImpl("systemctl", ["--user", "daemon-reload"], { stdio: "ignore", timeout: 4000 });
      execImpl("systemctl", ["--user", "restart", "hivra-mesh.service"], { stdio: "ignore", timeout: 6000 });
      return { restarted: true, managed: true, kind: "systemd-user" };
    }
    if (platform === "darwin") {
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (uid !== null) {
        execImpl("launchctl", ["kickstart", "-k", `gui/${uid}/cloud.hivra.mesh`], { stdio: "ignore", timeout: 6000 });
        return { restarted: true, managed: true, kind: "launchd" };
      }
    }
  } catch {
    // Fall back to unmanaged restart if service manager is unavailable in this session.
  }
  return { restarted: false, managed: false, kind: status.kind };
}

export function enableMeshAutostart({
  homeDir = os.homedir(),
  platform = process.platform,
  nodePath = process.execPath,
  cliEntryPath = resolveDefaultMeshCliEntryPath(),
  dryRun = false,
  skipSystemCtl = false,
  execImpl = execFileSync,
  existsSync = fs.existsSync,
} = {}) {
  const cfg = resolveMeshAutostartConfig({ homeDir, platform, nodePath, cliEntryPath, existsSync });
  let serviceLoaded = false;

  if (!dryRun) {
    const unitParent = path.dirname(cfg.filePath);
    assertNotSymlinkOrWrongType(unitParent, "dir", "mesh autostart directory");
    const existingStat = assertNotSymlinkOrWrongType(cfg.filePath, "file", "mesh autostart unit");
    assertNotSymlinkOrWrongType(cfg.logDir, "dir", "mesh log directory");
    assertNotSymlinkOrWrongType(path.join(cfg.logDir, "mesh.log"), "file", "mesh log file");
    const existed = Boolean(existingStat);

    if (existed && !skipSystemCtl && platform === "darwin") {
      try {
        execImpl("launchctl", ["unload", cfg.filePath], { stdio: "ignore", timeout: 4000 });
      } catch {
        // Best-effort unload BEFORE overwriting existing launchd plist.
      }
    }

    fs.mkdirSync(unitParent, { recursive: true, mode: 0o755 });
    fs.mkdirSync(cfg.logDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(cfg.logDir, 0o700);
    } catch {
      // Ignore on platforms without POSIX chmod.
    }
    const tmp = `${cfg.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tmp, cfg.content, { encoding: "utf8", mode: 0o644, flag: "wx" });
      try {
        fs.chmodSync(tmp, 0o644);
      } catch {
        // Ignore on platforms without POSIX chmod.
      }
      fs.renameSync(tmp, cfg.filePath);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup error.
      }
      throw err;
    }

    if (!skipSystemCtl) {
      try {
        if (platform === "darwin") {
          execImpl("launchctl", ["load", "-w", cfg.filePath], { stdio: "ignore", timeout: 4000 });
          serviceLoaded = true;
        } else if (platform === "linux") {
          execImpl("systemctl", ["--user", "daemon-reload"], { stdio: "ignore", timeout: 4000 });
          if (existed) {
            execImpl("systemctl", ["--user", "enable", "hivra-mesh.service"], { stdio: "ignore", timeout: 4000 });
            execImpl("systemctl", ["--user", "restart", "hivra-mesh.service"], { stdio: "ignore", timeout: 6000 });
          } else {
            execImpl("systemctl", ["--user", "enable", "--now", "hivra-mesh.service"], { stdio: "ignore", timeout: 4000 });
          }
          serviceLoaded = true;
        }
      } catch {
        // Best-effort OS service registration; file is installed for next login.
      }
    }
  }

  return {
    ok: true,
    enabled: true,
    dryRun,
    kind: cfg.kind,
    platform: cfg.platform,
    filePath: cfg.filePath,
    serviceLoaded,
  };
}

export function disableMeshAutostart({
  homeDir = os.homedir(),
  platform = process.platform,
  dryRun = false,
  skipSystemCtl = false,
  execImpl = execFileSync,
} = {}) {
  const cfg = resolveMeshAutostartConfig({ homeDir, platform });
  assertNotSymlinkOrWrongType(path.dirname(cfg.filePath), "dir", "mesh autostart directory");
  const existingStat = assertNotSymlinkOrWrongType(cfg.filePath, "file", "mesh autostart unit");
  const existed = Boolean(existingStat);

  if (!dryRun && existed) {
    if (!skipSystemCtl) {
      try {
        if (platform === "darwin") {
          execImpl("launchctl", ["unload", "-w", cfg.filePath], { stdio: "ignore", timeout: 4000 });
        } else if (platform === "linux") {
          execImpl("systemctl", ["--user", "disable", "--now", "hivra-mesh.service"], { stdio: "ignore", timeout: 4000 });
        }
      } catch {
        // Best-effort unload.
      }
    }
    fs.rmSync(cfg.filePath, { force: true });
  }

  return {
    ok: true,
    enabled: false,
    removed: existed,
    dryRun,
    kind: cfg.kind,
    platform: cfg.platform,
    filePath: cfg.filePath,
  };
}
