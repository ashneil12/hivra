import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { resolveCliDir } from "./config.mjs";

export function planPowerPolicy({
  platform = process.platform,
  lidClosed = true,
  keepAwake = true,
} = {}) {
  if (!keepAwake && !lidClosed) {
    return { platform, mode: "none", commands: [], restoreCommands: [], notes: [] };
  }

  if (platform === "win32") {
    const commands = [
      // Prevent sleep while plugged in and turn display off after 1 min for lowest power.
      ["powercfg", "/change", "standby-timeout-ac", "0"],
      ["powercfg", "/change", "monitor-timeout-ac", "1"],
    ];
    const restoreCommands = [
      ["powercfg", "/change", "standby-timeout-ac", "30"],
      ["powercfg", "/change", "monitor-timeout-ac", "10"],
    ];
    if (lidClosed) {
      commands.push(
        ["powercfg", "/setacvalueindex", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION", "0"],
        ["powercfg", "/setactive", "SCHEME_CURRENT"],
      );
      restoreCommands.push(
        ["powercfg", "/setacvalueindex", "SCHEME_CURRENT", "SUB_BUTTONS", "LIDACTION", "1"],
        ["powercfg", "/setactive", "SCHEME_CURRENT"],
      );
    }
    return {
      platform,
      mode: lidClosed ? "windows-lid-closed-ac" : "windows-keep-awake-ac",
      commands,
      restoreCommands,
      notes: [
        "Keeps the PC awake on AC power with the screen off after 1 minute; battery behavior is left untouched.",
      ],
    };
  }

  if (platform === "darwin") {
    return {
      platform,
      mode: "macos-caffeinate-ac",
      commands: [["caffeinate", "-s", "-i"]],
      restoreCommands: [],
      notes: [
        "Runs managed `caffeinate -s -i` so the Mac stays awake on AC power while allowing display sleep.",
        ...(lidClosed
          ? ["For clamshell operation without an external display, run `sudo pmset -c disablesleep 1` (revert with `sudo pmset -c disablesleep 0`)."]
          : []),
      ],
    };
  }

  // Linux
  return {
    platform,
    mode: lidClosed ? "linux-systemd-inhibit-lid" : "linux-systemd-inhibit-idle",
    commands: [
      [
        "systemd-inhibit",
        `--what=${lidClosed ? "idle:handle-lid-switch" : "idle"}`,
        "--who=HivraHost",
        "--why=Hivra Host Mode active",
        "sleep",
        "infinity",
      ],
    ],
    restoreCommands: [],
    notes: [
      "Holds a scoped systemd inhibitor while Host Mode is active and releases it automatically on stop.",
    ],
  };
}

export function applyPowerPolicy({
  platform = process.platform,
  lidClosed = true,
  keepAwake = true,
  dryRun = false,
  cliDir,
} = {}) {
  const plan = planPowerPolicy({ platform, lidClosed, keepAwake });
  if (dryRun || plan.commands.length === 0) {
    return { applied: false, dryRun, plan, child: null };
  }

  const stateDir = path.join(resolveCliDir(cliDir), "host-node");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const statePath = path.join(stateDir, "power-policy.json");

  if (platform === "win32") {
    try {
      for (const [cmd, ...args] of plan.commands) {
        execFileSync(cmd, args, { stdio: "ignore", timeout: 15_000 });
      }
      writeFileSync(
        statePath,
        `${JSON.stringify({ platform, mode: plan.mode, appliedAt: new Date().toISOString() }, null, 2)}\n`,
        { mode: 0o600 },
      );
      chmodSync(statePath, 0o600);
      return { applied: true, dryRun: false, plan, child: null };
    } catch (error) {
      return {
        applied: false,
        dryRun: false,
        plan,
        child: null,
        warning: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const [cmd, ...args] = plan.commands[0];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: false });
    child.on("error", () => {});
    if (!child.pid) {
      return {
        applied: false,
        dryRun: false,
        plan,
        child: null,
        warning: `Could not spawn power inhibitor "${cmd}".`,
      };
    }
    child.unref();
    writeFileSync(
      statePath,
      `${JSON.stringify({ platform, mode: plan.mode, pid: child.pid, appliedAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 },
    );
    chmodSync(statePath, 0o600);
    return { applied: true, dryRun: false, plan, child };
  } catch (error) {
    return {
      applied: false,
      dryRun: false,
      plan,
      child: null,
      warning: error instanceof Error ? error.message : String(error),
    };
  }
}

export function restorePowerPolicy({ platform = process.platform, cliDir, dryRun = false } = {}) {
  const statePath = path.join(resolveCliDir(cliDir), "host-node", "power-policy.json");
  const plan = planPowerPolicy({ platform, lidClosed: true, keepAwake: true });
  if (dryRun) {
    return { restored: false, dryRun: true, commands: plan.restoreCommands };
  }

  if (existsSync(statePath)) {
    try {
      const saved = JSON.parse(readFileSync(statePath, "utf8"));
      if (saved && typeof saved === "object" && Number.isInteger(saved.pid) && saved.pid > 0) {
        try {
          process.kill(saved.pid, "SIGTERM");
        } catch {
          // Process already exited.
        }
      }
    } catch {
      // Ignore corrupt state file and still restore commands on Windows.
    }
    rmSync(statePath, { force: true });
  }

  if (platform === "win32") {
    try {
      for (const [cmd, ...args] of plan.restoreCommands) {
        execFileSync(cmd, args, { stdio: "ignore", timeout: 15_000 });
      }
    } catch (error) {
      return {
        restored: false,
        dryRun: false,
        commands: plan.restoreCommands,
        warning: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return { restored: true, dryRun: false, commands: plan.restoreCommands };
}


export function detectPowerState({
  platform = process.platform,
  execImpl = execFileSync,
  linuxPowerSupplyDir = "/sys/class/power_supply",
} = {}) {
  try {
    if (platform === "darwin") {
      const out = String(execImpl("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 3000 }) || "");
      const onAcPower = /'AC Power'/i.test(out) ? true : /'Battery Power'/i.test(out) ? false : null;
      const pctMatch = /(\d{1,3})%/.exec(out);
      const batteryPercent = pctMatch ? Math.min(100, Math.max(0, Number.parseInt(pctMatch[1], 10))) : null;
      return { onAcPower, batteryPercent };
    }
    if (platform === "linux") {
      if (!existsSync(linuxPowerSupplyDir)) return { onAcPower: null, batteryPercent: null };
      let onAcPower = null;
      let batteryPercent = null;
      for (const entry of readdirSync(linuxPowerSupplyDir)) {
        const entryDir = path.join(linuxPowerSupplyDir, entry);
        const typePath = path.join(entryDir, "type");
        const supplyType = existsSync(typePath) ? readFileSync(typePath, "utf8").trim().toLowerCase() : "";
        const isMains = supplyType === "mains" || /^(?:ac|acad|adp|ucsi)/i.test(entry);
        const isBattery = supplyType === "battery" || /^(?:bat|cmb)/i.test(entry);

        if (isMains) {
          const onlinePath = path.join(entryDir, "online");
          if (existsSync(onlinePath)) {
            const onlineVal = readFileSync(onlinePath, "utf8").trim();
            if (onlineVal === "1") onAcPower = true;
            else if (onlineVal === "0" && onAcPower === null) onAcPower = false;
          }
        }
        if (isBattery && batteryPercent === null) {
          const capPath = path.join(entryDir, "capacity");
          if (existsSync(capPath)) {
            const parsed = Number.parseInt(readFileSync(capPath, "utf8").trim(), 10);
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) {
              batteryPercent = parsed;
            }
          }
        }
      }
      return { onAcPower, batteryPercent };
    }
  } catch {
    return { onAcPower: null, batteryPercent: null };
  }
  return { onAcPower: null, batteryPercent: null };
}
