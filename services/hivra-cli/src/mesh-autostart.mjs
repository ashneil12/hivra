import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CLI_ENTRY_PATH } from "./cli-installer.mjs";

export function resolveMeshAutostartConfig({
  homeDir = os.homedir(),
  platform = process.platform,
  nodePath = process.execPath,
  cliEntryPath = DEFAULT_CLI_ENTRY_PATH,
} = {}) {
  const entry = path.resolve(cliEntryPath);
  const logDir = path.join(homeDir, ".local", "state", "hivra");
  const logFile = path.join(logDir, "mesh.log");

  if (platform === "darwin") {
    const filePath = path.join(homeDir, "Library", "LaunchAgents", "cloud.hivra.mesh.plist");
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      "  <string>cloud.hivra.mesh</string>",
      "  <key>ProgramArguments</key>",
      "  <array>",
      `    <string>${nodePath}</string>`,
      `    <string>${entry}</string>`,
      "    <string>mesh</string>",
      "    <string>serve</string>",
      "  </array>",
      "  <key>RunAtLoad</key>",
      "  <true/>",
      "  <key>KeepAlive</key>",
      "  <true/>",
      "  <key>EnvironmentVariables</key>",
      "  <dict>",
      "    <key>PATH</key>",
      `    <string>${path.join(homeDir, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:${path.dirname(nodePath)}:/usr/bin:/bin:/usr/sbin:/sbin</string>`,
      "  </dict>",
      "  <key>StandardOutPath</key>",
      `  <string>${logFile}</string>`,
      "  <key>StandardErrorPath</key>",
      `  <string>${logFile}</string>`,
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
    return { kind: "launchd", platform, filePath, logDir, content };
  }

  if (platform === "win32") {
    const filePath = path.join(
      homeDir,
      "AppData",
      "Roaming",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
      "hivra-mesh.cmd",
    );
    const content = `@echo off\r\nstart "" /B "${nodePath}" "${entry}" mesh serve\r\n`;
    return { kind: "windows-startup", platform, filePath, logDir, content };
  }

  const filePath = path.join(homeDir, ".config", "systemd", "user", "hivra-mesh.service");
  const content = [
    "[Unit]",
    "Description=Hivra Local Agent Mesh Daemon",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart="${nodePath}" "${entry}" mesh serve`,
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

export function enableMeshAutostart({
  homeDir = os.homedir(),
  platform = process.platform,
  nodePath = process.execPath,
  cliEntryPath = DEFAULT_CLI_ENTRY_PATH,
  dryRun = false,
  skipSystemCtl = false,
  execImpl = execFileSync,
} = {}) {
  const cfg = resolveMeshAutostartConfig({ homeDir, platform, nodePath, cliEntryPath });
  let serviceLoaded = false;

  if (!dryRun) {
    fs.mkdirSync(path.dirname(cfg.filePath), { recursive: true });
    fs.mkdirSync(cfg.logDir, { recursive: true });
    fs.writeFileSync(cfg.filePath, cfg.content, { encoding: "utf8", mode: 0o644 });

    if (!skipSystemCtl) {
      try {
        if (platform === "darwin") {
          execImpl("launchctl", ["load", "-w", cfg.filePath], { stdio: "ignore", timeout: 4000 });
          serviceLoaded = true;
        } else if (platform === "linux") {
          execImpl("systemctl", ["--user", "daemon-reload"], { stdio: "ignore", timeout: 4000 });
          execImpl("systemctl", ["--user", "enable", "--now", "hivra-mesh.service"], { stdio: "ignore", timeout: 4000 });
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
  const existed = fs.existsSync(cfg.filePath);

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
