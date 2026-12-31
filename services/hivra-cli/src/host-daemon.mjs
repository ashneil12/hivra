import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createCapabilityBroker } from "./capability-broker.mjs";
import { loadOrCreateHostIdentity, resolveCliDir, stripTrailingSlashes, updateHostIdentity } from "./config.mjs";
import { HostJobManager } from "./job-manager.mjs";
import { listListeningServices } from "./local-runtimes.mjs";
import { listMountedNasShares, planNasMount } from "./nas-storage.mjs";
import { applyProjectSync, controlProjectSync, getProjectSyncStatus } from "./project-sync.mjs";
import {
  collectLocalCapabilities,
  collectLocalCapabilitiesAsync,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DISCOVERY_PORT,
  formatHostBeacon,
  generatePairingCode,
  HIVRA_MULTICAST_ADDR,
  listLanIpv4Addresses,
  maskPairingCode,
  normalizePlatform,
  parseLanPacket,
} from "./lan-discovery.mjs";
import { applyPowerPolicy, restorePowerPolicy } from "./power-policy.mjs";
import {
  applyAgentSubnet,
  assertWithinWorkspace,
  buildIsolatedDockerExecArgs,
  DEFAULT_AGENT_NETWORK_NAME,
  DEFAULT_AGENT_SUBNET_CIDR,
  expandLeadingTilde,
  inspectAgentSubnet,
  inspectDockerNetworkSubnets,
  pickNonCollidingSubnet,
  scrubSensitiveHostEnv,
  writeEphemeralEnvFile,
} from "./sandbox-network.mjs";

const MAX_PAIR_FAILURES = 5;

export function buildLinuxScreenCaptureCommands(tmpPath, env = process.env) {
  const isWayland = Boolean(env?.WAYLAND_DISPLAY) || String(env?.XDG_SESSION_TYPE || "").toLowerCase() === "wayland";
  const wayland = [["grim", ["-t", "jpeg", "-q", "70", "-"], true]];
  const x11 = [
    ["maim", ["-f", "jpg", "-m", "7"], true],
    ["import", ["-window", "root", "-quality", "70", "jpeg:-"], true],
    ["scrot", ["-q", "70", tmpPath], false],
  ];
  return isWayland ? [...wayland, ...x11] : [...x11, ...wayland];
}

export function buildWindowsScreenCaptureScript() {
  return [
    "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;",
    "try { Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v); [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();' -Name HivraDpi -Namespace HivraWin -PassThru | Out-Null; if (-not [HivraWin.HivraDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][HivraWin.HivraDpi]::SetProcessDPIAware() } } catch {};",
    "$b=[System.Windows.Forms.SystemInformation]::VirtualScreen;",
    "$raw=New-Object System.Drawing.Bitmap $b.Width,$b.Height;",
    "$g=[System.Drawing.Graphics]::FromImage($raw);",
    "$g.CopyFromScreen($b.Left,$b.Top,0,0,$raw.Size);",
    "$g.Dispose();",
    "$out=$raw;",
    "if($b.Width -gt 1280){ $nw=1280; $nh=[Math]::Max(1,[int][Math]::Round($b.Height * (1280.0 / $b.Width))); $scaled=New-Object System.Drawing.Bitmap $nw,$nh; $sg=[System.Drawing.Graphics]::FromImage($scaled); $sg.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::Bilinear; $sg.DrawImage($raw,0,0,$nw,$nh); $sg.Dispose(); $raw.Dispose(); $out=$scaled; }",
    "$enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object {$_.MimeType -eq 'image/jpeg'};",
    "$ep=New-Object System.Drawing.Imaging.EncoderParameters 1;",
    "$ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, 70L);",
    "$out.Save($env:HIVRA_SCREEN_OUT,$enc,$ep);",
    "$out.Dispose();",
  ].join(" ");
}

export function buildWindowsWarmScreenWorkerScript() {
  return [
    "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;",
    "try { Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v); [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();' -Name HivraDpi -Namespace HivraWin -PassThru | Out-Null; if (-not [HivraWin.HivraDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][HivraWin.HivraDpi]::SetProcessDPIAware() } } catch {};",
    "$enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object {$_.MimeType -eq 'image/jpeg'};",
    "$ep=New-Object System.Drawing.Imaging.EncoderParameters 1;",
    "$ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, 70L);",
    "$ms=New-Object System.IO.MemoryStream;",
    "while(($line=[Console]::In.ReadLine()) -ne $null){",
    "if($line -eq 'QUIT'){break}",
    "$raw=$null;$g=$null;$out=$null;$sg=$null;",
    "try{",
    "$b=[System.Windows.Forms.SystemInformation]::VirtualScreen;",
    "$raw=New-Object System.Drawing.Bitmap $b.Width,$b.Height;",
    "$g=[System.Drawing.Graphics]::FromImage($raw);$g.CopyFromScreen($b.Left,$b.Top,0,0,$raw.Size);",
    "$out=$raw;if($b.Width -gt 1280){$nw=1280;$nh=[Math]::Max(1,[int][Math]::Round($b.Height*(1280.0/$b.Width)));$out=New-Object System.Drawing.Bitmap $nw,$nh;$sg=[System.Drawing.Graphics]::FromImage($out);$sg.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::Bilinear;$sg.DrawImage($raw,0,0,$nw,$nh)}",
    "$ms.SetLength(0);$out.Save($ms,$enc,$ep);$arr=$ms.ToArray();",
    '[Console]::Out.WriteLine("$($arr.Length):$([Convert]::ToBase64String($arr))");[Console]::Out.Flush()',
    '}catch{$msg=($_.Exception.Message -replace "[\r\n]+"," ");[Console]::Out.WriteLine("ERR:$msg");[Console]::Out.Flush()}finally{if($sg){$sg.Dispose()};if($g){$g.Dispose()};if($out -and ($out -ne $raw)){$out.Dispose()};if($raw){$raw.Dispose()}}',
    "}",
    "$ms.Dispose();",
  ].join(" ");
}

export function parseWindowsWarmScreenLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return { ok: false, error: "Empty response from Windows screen worker.", fatal: true };
  if (trimmed.startsWith("ERR:")) {
    return { ok: false, error: trimmed.slice(4).trim() || "Windows screen capture failed.", fatal: false };
  }
  const sep = trimmed.indexOf(":");
  if (sep <= 0) return { ok: false, error: "Malformed response from Windows screen worker.", fatal: true };
  const lenStr = trimmed.slice(0, sep);
  const b64 = trimmed.slice(sep + 1).trim();
  if (!/^\d+$/.test(lenStr) || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return { ok: false, error: "Malformed image payload from Windows screen worker.", fatal: true };
  }
  const bytes = Number.parseInt(lenStr, 10);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { ok: false, error: "Empty image from Windows screen worker.", fatal: true };
  }
  return { ok: true, bytes, imageDataUrl: `data:image/jpeg;base64,${b64}` };
}
const PAIR_LOCKOUT_MS = 5 * 60 * 1000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readJsonBody(req, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        succeed(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        fail(new Error("Invalid JSON"));
      }
    });
    req.on("aborted", () => fail(new Error("Request aborted")));
    req.on("close", () => {
      if (!req.complete) fail(new Error("Connection closed before request completed"));
    });
    req.on("error", fail);
  });
}

const ALLOWED_LAN_PAIR_CLAIM_ENDPOINTS = Object.freeze({
  "https://hivra.cloud": {
    origin: "https://hivra.cloud",
    claimUrl: "https://hivra.cloud/api/infrastructure/lan-hosts/claim",
  },
  "https://www.hivra.cloud": {
    origin: "https://www.hivra.cloud",
    claimUrl: "https://www.hivra.cloud/api/infrastructure/lan-hosts/claim",
  },
  "https://canary.hermesos.cloud": {
    origin: "https://canary.hermesos.cloud",
    claimUrl: "https://canary.hermesos.cloud/api/infrastructure/lan-hosts/claim",
  },
  "https://canary.hivra.cloud": {
    origin: "https://canary.hivra.cloud",
    claimUrl: "https://canary.hivra.cloud/api/infrastructure/lan-hosts/claim",
  },
  "http://127.0.0.1:3000": {
    origin: "http://127.0.0.1:3000",
    claimUrl: "http://127.0.0.1:3000/api/infrastructure/lan-hosts/claim",
  },
  "http://localhost:3000": {
    origin: "http://localhost:3000",
    claimUrl: "http://localhost:3000/api/infrastructure/lan-hosts/claim",
  },
});

export const resolveHostWorkspaceRoot = expandLeadingTilde;

function isLoopbackRemote(remoteAddress) {
  const addr = String(remoteAddress || "").trim();
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function resolvePrivateLanOrigin(parsed) {
  const portNum = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  const proto = parsed.protocol === "https:" ? "https:" : parsed.protocol === "http:" ? "http:" : null;
  if (!proto) return null;
  const defaultPort = proto === "https:" ? 443 : 80;
  const portSuffix = portNum === defaultPort ? "" : `:${portNum}`;

  if (parsed.hostname === "localhost") {
    return `${proto}//localhost${portSuffix}`;
  }
  const parts = parsed.hostname.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number.parseInt(p, 10) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return null;
  const [a, b, c, d] = octets;
  const isPrivate =
    (a === 127 && b === 0 && c === 0 && d === 1) ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31);
  if (!isPrivate) return null;
  return `${proto}//${a}.${b}.${c}.${d}${portSuffix}`;
}

export function assertSafeHubUrl(rawUrl, { allowCustomHttps = false } = {}) {
  const cleaned = stripTrailingSlashes(rawUrl);
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error("Invalid hub URL.");
  }
  if (Object.hasOwn(ALLOWED_LAN_PAIR_CLAIM_ENDPOINTS, parsed.origin)) {
    return ALLOWED_LAN_PAIR_CLAIM_ENDPOINTS[parsed.origin].origin;
  }

  const privateOrigin = resolvePrivateLanOrigin(parsed);
  if (privateOrigin) return privateOrigin;

  if (allowCustomHttps && parsed.protocol === "https:") {
    return parsed.origin;
  }
  throw new Error("Hub URL must be https://hivra.cloud or a private LAN address (use --hub on startup for custom HTTPS domains).");
}

export async function startHostDaemon({
  cliDir,
  name,
  discoveryPort = DEFAULT_DISCOVERY_PORT,
  daemonPort = DEFAULT_DAEMON_PORT,
  bindHost = "0.0.0.0",
  lidClosed = true,
  keepAwake = true,
  applyPower = false,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  pollIntervalMs = 2000,
  allowRemoteCommands = true,
  allowScreenStream = true,
  lanDiscoverable = true,
  agentIsolationMode = "host",
  agentSubnetCidr = DEFAULT_AGENT_SUBNET_CIDR,
  agentEgressPolicy = "internet-no-lan",
  workspaceRoot = "",
  hubUrl: initialHubUrl = "",
  claimToken: initialClaimToken = "",
  fetchImpl = globalThis.fetch,
  probeCapabilitiesOnStart = !process.env.NODE_TEST_CONTEXT,
  autoEnsureDockerNetwork = !process.env.NODE_TEST_CONTEXT,
  inspectSubnetImpl = inspectAgentSubnet,
  applySubnetImpl = applyAgentSubnet,
} = {}) {
  let identity = loadOrCreateHostIdentity({ cliDir, name });
  let pairingCode = generatePairingCode();
  let failedAttempts = 0;
  let lockedUntilMs = 0;
  let heartbeatTimer = null;
  let pollTimer = null;
  let pollingBusy = false;
  const resolvedLocalWsRoot = resolveHostWorkspaceRoot(workspaceRoot);
  const localCeilings = {
    allowRemoteCommands: Boolean(allowRemoteCommands),
    allowScreenStream: Boolean(allowScreenStream),
    lanDiscoverable: Boolean(lanDiscoverable),
    agentIsolationMode: agentIsolationMode === "docker-subnet" ? "docker-subnet" : "host",
    agentEgressPolicy: agentEgressPolicy === "offline" ? "offline" : agentEgressPolicy,
    workspaceRoot: resolvedLocalWsRoot,
  };
  let hostSettings = {
    lidClosedAwake: lidClosed,
    allowRemoteCommands: localCeilings.allowRemoteCommands,
    allowScreenStream: localCeilings.allowScreenStream,
    allowAgents: true,
    lanDiscoverable: localCeilings.lanDiscoverable,
    agentIsolationMode: localCeilings.agentIsolationMode,
    agentSubnetCidr,
    agentEgressPolicy: localCeilings.agentEgressPolicy,
    workspaceRoot: localCeilings.workspaceRoot,
    maxAgentCpu: 2,
    maxAgentMemoryGb: 4,
  };

  function applyRemoteHostSettings(remote) {
    const merged = {
      ...hostSettings,
      ...remote,
      ...(typeof remote?.workspaceRoot === "string"
        ? { workspaceRoot: resolveHostWorkspaceRoot(remote.workspaceRoot) }
        : {}),
    };
    if (!localCeilings.allowRemoteCommands) merged.allowRemoteCommands = false;
    if (!localCeilings.allowScreenStream) merged.allowScreenStream = false;
    if (!localCeilings.lanDiscoverable) merged.lanDiscoverable = false;
    if (localCeilings.agentIsolationMode === "docker-subnet") {
      merged.agentIsolationMode = "docker-subnet";
    }
    const egressRank = { "lan-allowed": 0, "internet-no-lan": 1, offline: 2 };
    const ceilingRank = egressRank[localCeilings.agentEgressPolicy] ?? 1;
    const candidateRank = egressRank[merged.agentEgressPolicy] ?? -1;
    if (candidateRank < ceilingRank) {
      merged.agentEgressPolicy = localCeilings.agentEgressPolicy;
    }
    if (localCeilings.workspaceRoot) {
      const candidateRoot = typeof merged.workspaceRoot === "string" ? merged.workspaceRoot.trim() : "";
      if (!candidateRoot) {
        merged.workspaceRoot = localCeilings.workspaceRoot;
      } else {
        try {
          merged.workspaceRoot = assertWithinWorkspace(localCeilings.workspaceRoot, candidateRoot);
        } catch {
          merged.workspaceRoot = localCeilings.workspaceRoot;
        }
      }
    }
    hostSettings = merged;
  }

  function ensureDockerIsolationReady(wsRoot) {
    const hivraHomeDir = path.join(os.homedir(), ".hivra");
    if (!existsSync(hivraHomeDir)) {
      mkdirSync(hivraHomeDir, { recursive: true, mode: 0o700 });
    }
    const defaultRoot = path.join(hivraHomeDir, "workspaces");
    const effectiveRoot = wsRoot || defaultRoot;
    mkdirSync(effectiveRoot, { recursive: true });
    const normalizedRoot = effectiveRoot.replaceAll("\\", "/");
    if (
      process.platform !== "win32" &&
      (normalizedRoot.endsWith("/.hivra/workspaces") || normalizedRoot.includes("/.hivra/workspaces/"))
    ) {
      try {
        chmodSync(effectiveRoot, 0o1777);
      } catch {
      }
    }
    if (autoEnsureDockerNetwork && hostSettings.agentIsolationMode === "docker-subnet") {
      const targetSubnet = hostSettings.agentSubnetCidr || pickNonCollidingSubnet();
      const targetEgress = hostSettings.agentEgressPolicy || "internet-no-lan";
      const applied = applySubnetImpl({
        networkName: DEFAULT_AGENT_NETWORK_NAME,
        subnetCidr: targetSubnet,
        egressPolicy: targetEgress,
      });
      if (applied && applied.ok === false) {
        const failedStep = Array.isArray(applied.results)
          ? applied.results.find((r) => r?.status === "failed")
          : null;
        throw new Error(
          failedStep?.error || `Failed to initialize ${DEFAULT_AGENT_NETWORK_NAME} Docker isolation.`,
        );
      }
    }
    return effectiveRoot;
  }

  const powerResult = applyPower
    ? applyPowerPolicy({ lidClosed, keepAwake, dryRun: false, cliDir })
    : { applied: false, dryRun: true, plan: null, child: null };

  let capabilities = collectLocalCapabilities({
    lidClosedAwake: Boolean(lidClosed && (powerResult.applied || !applyPower)),
  });
  let stopped = false;
  const refreshCapabilitiesAsync = async ({ reuseBase = false } = {}) => {
    if (stopped) return;
    try {
      const next = await collectLocalCapabilitiesAsync({
        lidClosedAwake: Boolean(lidClosed && (powerResult.applied || !applyPower)),
        baseCapabilities: reuseBase ? capabilities : null,
      });
      if (!stopped) capabilities = next;
    } catch {
      // Keep previous capability snapshot on transient probe error.
    }
  };
  const jobManager = new HostJobManager();
  const sshFingerprintSha256 = createHash("sha256")
    .update(identity.publicKeyPem)
    .digest("base64");

  function effectiveWorkspaceRoot() {
    const configured = typeof hostSettings.workspaceRoot === "string" ? hostSettings.workspaceRoot.trim() : "";
    if (configured) return configured;
    if (hostSettings.agentIsolationMode === "docker-subnet") {
      return path.join(os.homedir(), ".hivra", "workspaces");
    }
    return "";
  }

  function normalizeExitCode(code) {
    if (typeof code !== "number" || !Number.isInteger(code)) return 1;
    if (code < -255 || code > 65535) return 1;
    return code;
  }

  let heartbeatBusy = false;
  const sendHeartbeat = async () => {
    if (!identity.pairedHubUrl || !identity.heartbeatToken || typeof fetchImpl !== "function" || heartbeatBusy) {
      return { sent: false };
    }
    heartbeatBusy = true;
    try {
      const response = await fetchImpl(`${identity.pairedHubUrl}/api/infrastructure/lan-hosts/heartbeat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${identity.heartbeatToken}`,
        },
        body: JSON.stringify({
          nodeId: identity.nodeId,
          lanAddresses: listLanIpv4Addresses(),
          daemonPort: actualDaemonPort,
          capabilities,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      return { sent: response.ok, status: response.status };
    } catch {
      return { sent: false };
    } finally {
      heartbeatBusy = false;
    }
  };

  const activeShellAborts = new Set();

  function runRemoteShell(rawCommand, { cwd, timeoutSeconds = 60, envVars = {} } = {}) {
    return new Promise((resolve) => {
      let command = String(rawCommand || "");
      let mergedEnv = { ...(envVars || {}) };
      if (command.trim().startsWith("{")) {
        try {
          const envl = JSON.parse(command);
          if (envl && envl.__hivraShellEnvelope === 1 && typeof envl.command === "string") {
            command = envl.command;
            if (envl.env && typeof envl.env === "object") {
              mergedEnv = { ...mergedEnv, ...envl.env };
            }
          }
        } catch {
          // Plain shell command starting with '{'.
        }
      }

      let child;
      let tempEnvFile = null;
      let containerName = null;
      let isDetachedGroup = false;
      try {
        const wsRoot = resolveHostWorkspaceRoot(hostSettings.workspaceRoot);
        if (hostSettings.agentIsolationMode === "docker-subnet") {
          const dockerWsRoot = ensureDockerIsolationReady(wsRoot);
          containerName = `hivra-cmd-${randomUUID().slice(0, 12)}`;
          tempEnvFile = writeEphemeralEnvFile(mergedEnv, os.tmpdir());
          const dockerArgs = buildIsolatedDockerExecArgs({
            workspaceRoot: dockerWsRoot,
            cwd,
            command,
            networkName: DEFAULT_AGENT_NETWORK_NAME,
            egressPolicy: hostSettings.agentEgressPolicy || "internet-no-lan",
            maxCpu: hostSettings.maxAgentCpu || 2,
            maxMemoryGb: hostSettings.maxAgentMemoryGb || 4,
            envFilePath: tempEnvFile,
            containerName,
          });
          child = spawn("docker", dockerArgs, {
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } else {
          const spawnCwd = wsRoot ? assertWithinWorkspace(wsRoot, cwd || "") : (cwd || undefined);
          const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
          const shellArgs = process.platform === "win32" ? ["/C", command] : ["-lc", command];
          isDetachedGroup = process.platform !== "win32";
          child = spawn(shellBin, shellArgs, {
            cwd: spawnCwd,
            env: scrubSensitiveHostEnv(process.env, mergedEnv),
            detached: isDetachedGroup,
            stdio: ["ignore", "pipe", "pipe"],
          });
        }
      } catch (guardErr) {
        if (tempEnvFile) {
          try { rmSync(tempEnvFile, { force: true }); } catch {}
          tempEnvFile = null;
        }
        resolve({
          status: "failed",
          exitCode: 1,
          stdout: "",
          stderr: guardErr instanceof Error ? guardErr.message : String(guardErr),
        });
        return;
      }
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let sigkillTimer = null;
      const cap = 65536;
      const cleanupEnv = () => {
        if (tempEnvFile) {
          try { rmSync(tempEnvFile, { force: true }); } catch {}
          tempEnvFile = null;
        }
      };
      const terminateChild = (reason = "timed_out") => {
        if (containerName) {
          try { execFile("docker", ["rm", "-f", containerName], { timeout: 5_000 }, () => {}); } catch {}
        }
        try {
          if (isDetachedGroup && child.pid) process.kill(-child.pid, "SIGTERM");
          else child.kill("SIGTERM");
        } catch {
          try { child.kill("SIGTERM"); } catch {}
        }
        if (reason === "stopped") {
          try {
            if (isDetachedGroup && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {}
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ status: "cancelled", exitCode: 143, stdout, stderr: stderr || "Daemon stopped." });
          return;
        }
        sigkillTimer = setTimeout(() => {
          try {
            if (isDetachedGroup && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            try { child.kill("SIGKILL"); } catch {}
          }
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ status: "timed_out", exitCode: 124, stdout, stderr: stderr || "Command timed out." });
        }, 2000);
        sigkillTimer.unref?.();
      };
      const abortRun = () => terminateChild("stopped");
      const finish = (result) => {
        if (settled) return;
        settled = true;
        activeShellAborts.delete(abortRun);
        clearTimeout(timer);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        cleanupEnv();
        resolve(result);
      };
      activeShellAborts.add(abortRun);
      const timer = setTimeout(() => {
        timedOut = true;
        terminateChild("timed_out");
      }, Math.max(5, Math.min(300, timeoutSeconds)) * 1000);
      timer.unref?.();

      child.stdout?.on("data", (chunk) => {
        if (stdout.length < cap) stdout += chunk.toString("utf8").slice(0, cap - stdout.length);
      });
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < cap) stderr += chunk.toString("utf8").slice(0, cap - stderr.length);
      });
      child.on("error", (err) => {
        finish({ status: "failed", exitCode: 1, stdout, stderr: err.message });
      });
      child.on("close", (code) => {
        const exitCode = normalizeExitCode(code);
        finish({
          status: timedOut ? "timed_out" : exitCode === 0 ? "completed" : "failed",
          exitCode,
          stdout,
          stderr,
        });
      });
    });
  }

  const MAX_HOST_FILE_BYTES = 256 * 1024;
  const MAX_PROXY_BODY_BYTES = 512 * 1024;

  function executeLoopbackHttpProxy(rawPayload, { timeoutSeconds = 15 } = {}) {
    return new Promise((resolve) => {
      if (hostSettings.agentEgressPolicy === "offline") {
        resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Loopback proxy is disabled when host egress policy is offline." });
        return;
      }
      let payload;
      try {
        payload = typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload;
      } catch {
        resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Invalid http_proxy JSON payload." });
        return;
      }
      const port = Number.parseInt(String(payload?.port ?? ""), 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Proxy port must be 1..65535." });
        return;
      }
      if (typeof actualDaemonPort === "number" && port === actualDaemonPort) {
        resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Proxy cannot target the Hivra host daemon port." });
        return;
      }
      const method = String(payload?.method || "GET").toUpperCase();
      if (!["GET", "HEAD", "POST"].includes(method)) {
        resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Proxy only supports GET, HEAD, or POST." });
        return;
      }
      const rawPath = String(payload?.path || "/");
      let pathValid = rawPath.startsWith("/") && rawPath.length <= 2048;
      if (pathValid) {
        for (let i = 0; i < rawPath.length; i += 1) {
          const code = rawPath.charCodeAt(i);
          if (code <= 0x20 || code >= 0x7f) {
            pathValid = false;
            break;
          }
        }
      }
      if (!pathValid) {
        resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Proxy path must start with '/' and contain only printable ASCII characters." });
        return;
      }
      const reqHeaders = {};
      if (payload?.headers && typeof payload.headers === "object") {
        for (const [k, v] of Object.entries(payload.headers)) {
          const lk = k.toLowerCase();
          if (["content-type", "accept"].includes(lk) && typeof v === "string" && !/[\r\n]/.test(v)) {
            reqHeaders[lk] = v.slice(0, 256);
          }
        }
      }
      const bodyBuf = typeof payload?.bodyBase64 === "string" && payload.bodyBase64
        ? Buffer.from(payload.bodyBase64, "base64")
        : null;
      if (bodyBuf && bodyBuf.length > MAX_PROXY_BODY_BYTES) {
        resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Proxy request body exceeds 512 KB cap." });
        return;
      }
      if (bodyBuf) {
        reqHeaders["content-length"] = String(bodyBuf.length);
      } else if (method === "POST") {
        reqHeaders["content-length"] = "0";
      }

      const timeoutMs = Math.max(5_000, Math.min(60_000, Math.round((Number(timeoutSeconds) || 15) * 1000)));
      let settled = false;
      let req;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(wallTimer);
        resolve(result);
      };
      const wallTimer = setTimeout(() => {
        const err = new Error(`Loopback service timed out after ${Math.round(timeoutMs / 1000)}s.`);
        try { req?.destroy(err); } catch {}
        done({ status: "timed_out", exitCode: 124, stdout: "", stderr: err.message });
      }, timeoutMs);

      try {
        req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method,
            path: rawPath,
            headers: reqHeaders,
            timeout: timeoutMs,
          },
          (res) => {
            const chunks = [];
            let total = 0;
            let truncated = false;
            const finishResponse = () => {
              const full = Buffer.concat(chunks);
              done({
                status: "completed",
                exitCode: 0,
                stdout: "",
                stderr: "",
                resultJson: {
                  statusCode: res.statusCode ?? 200,
                  contentType: String(res.headers["content-type"] || "application/octet-stream"),
                  bodyBase64: full.toString("base64"),
                  bytes: full.length,
                  truncated,
                },
              });
            };
            res.on("data", (chunk) => {
              if (settled) return;
              const remaining = MAX_PROXY_BODY_BYTES - total;
              if (remaining <= 0) {
                truncated = true;
                finishResponse();
                res.destroy();
                req.destroy();
                return;
              }
              const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
              chunks.push(slice);
              total += slice.length;
              if (chunk.length > remaining || total >= MAX_PROXY_BODY_BYTES) {
                truncated = chunk.length > remaining;
                if (truncated) {
                  finishResponse();
                  res.destroy();
                  req.destroy();
                }
              }
            });
            res.on("end", finishResponse);
            res.on("error", (err) => {
              done({
                status: "failed",
                exitCode: 1,
                stdout: "",
                stderr: err instanceof Error ? err.message : String(err),
              });
            });
          },
        );
      } catch (err) {
        done({
          status: "failed",
          exitCode: 1,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      req.on("timeout", () => {
        req.destroy(new Error(`Loopback service timed out after ${Math.round(timeoutMs / 1000)}s.`));
      });
      req.on("error", (err) => {
        done({
          status: "failed",
          exitCode: 1,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
        });
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  function executeHostFileRead(rawPayload) {
    try {
      const payload = typeof rawPayload === "string" && rawPayload.trim().startsWith("{")
        ? JSON.parse(rawPayload)
        : { path: String(rawPayload || "").trim() };
      const requestedPath = String(payload?.path || "").trim();
      if (!requestedPath) throw new Error("File path is required.");
      const wsRoot = resolveHostWorkspaceRoot(effectiveWorkspaceRoot());
      const broker = createCapabilityBroker({
        allowedRoots: wsRoot ? [wsRoot] : [],
        requireAllowedRoots: hostSettings.agentIsolationMode === "docker-subnet",
      });
      const expandedRequested = requestedPath === "~"
        ? os.homedir()
        : (requestedPath.startsWith("~/") || requestedPath.startsWith("~\\"))
          ? path.join(os.homedir(), requestedPath.slice(2))
          : requestedPath;
      const candidatePath = wsRoot && !path.isAbsolute(expandedRequested)
        ? path.join(wsRoot, expandedRequested)
        : expandedRequested;
      const brokerDecision = broker.checkPath(candidatePath);
      if (!brokerDecision.allowed) {
        throw new Error(brokerDecision.reason || "File access denied by host capability policy.");
      }
      const resolvedPath = assertWithinWorkspace(wsRoot || "", requestedPath);
      const resolvedDecision = broker.checkPath(resolvedPath);
      if (!resolvedDecision.allowed) {
        throw new Error(resolvedDecision.reason || "File access denied by host capability policy.");
      }
      const st = statSync(resolvedPath);
      if (!st.isFile()) throw new Error("Target path is not a regular file.");
      if (st.size > MAX_HOST_FILE_BYTES) {
        throw new Error(`File size (${st.size} bytes) exceeds 256 KB transfer limit.`);
      }
      const buf = readFileSync(resolvedPath);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      return {
        status: "completed",
        exitCode: 0,
        stdout: "",
        stderr: "",
        resultJson: {
          path: resolvedPath,
          bytes: buf.length,
          sha256,
          contentBase64: buf.toString("base64"),
        },
      };
    } catch (err) {
      return {
        status: "failed",
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function executeHostFileWrite(rawPayload) {
    try {
      const payload = JSON.parse(String(rawPayload || "{}"));
      const requestedPath = String(payload?.path || "").trim();
      const contentBase64 = typeof payload?.contentBase64 === "string" ? payload.contentBase64 : "";
      if (!requestedPath) throw new Error("File path is required.");
      const buf = Buffer.from(contentBase64, "base64");
      if (buf.length > MAX_HOST_FILE_BYTES) {
        throw new Error(`File size (${buf.length} bytes) exceeds 256 KB transfer limit.`);
      }
      const wsRoot = resolveHostWorkspaceRoot(effectiveWorkspaceRoot());
      const broker = createCapabilityBroker({
        allowedRoots: wsRoot ? [wsRoot] : [],
        requireAllowedRoots: hostSettings.agentIsolationMode === "docker-subnet",
      });
      const expandedRequested = requestedPath === "~"
        ? os.homedir()
        : (requestedPath.startsWith("~/") || requestedPath.startsWith("~\\"))
          ? path.join(os.homedir(), requestedPath.slice(2))
          : requestedPath;
      const candidatePath = wsRoot && !path.isAbsolute(expandedRequested)
        ? path.join(wsRoot, expandedRequested)
        : expandedRequested;
      const brokerDecision = broker.checkPath(candidatePath);
      if (!brokerDecision.allowed) {
        throw new Error(brokerDecision.reason || "File access denied by host capability policy.");
      }
      const resolvedPath = assertWithinWorkspace(wsRoot || "", requestedPath);
      const resolvedDecision = broker.checkPath(resolvedPath);
      if (!resolvedDecision.allowed) {
        throw new Error(resolvedDecision.reason || "File access denied by host capability policy.");
      }
      if (wsRoot) {
        const canonicalRoot = assertWithinWorkspace(wsRoot, "");
        if (resolvedPath === canonicalRoot) {
          throw new Error("Cannot write directly to the workspace root directory.");
        }
      }
      if (existsSync(resolvedPath) && statSync(resolvedPath).isDirectory()) {
        throw new Error("Target path is an existing directory.");
      }
      mkdirSync(path.dirname(resolvedPath), { recursive: true });
      const tmpTarget = path.join(path.dirname(resolvedPath), `.hivra-tmp-${randomUUID()}`);
      try {
        writeFileSync(tmpTarget, buf);
        renameSync(tmpTarget, resolvedPath);
      } catch (writeErr) {
        try { rmSync(tmpTarget, { force: true }); } catch {}
        throw writeErr;
      }
      const sha256 = createHash("sha256").update(buf).digest("hex");
      return {
        status: "completed",
        exitCode: 0,
        stdout: `Wrote ${buf.length} bytes to ${resolvedPath}`,
        stderr: "",
        resultJson: {
          path: resolvedPath,
          bytes: buf.length,
          sha256,
        },
      };
    } catch (err) {
      return {
        status: "failed",
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let warmWinScreenWorker = null;
  let warmWinIdleTimer = null;
  let warmWinQueue = Promise.resolve();
  let cachedLinuxCaptureBin = null;

  function stopWarmWindowsScreenWorker() {
    if (warmWinIdleTimer) {
      clearTimeout(warmWinIdleTimer);
      warmWinIdleTimer = null;
    }
    if (!warmWinScreenWorker) return;
    const worker = warmWinScreenWorker;
    warmWinScreenWorker = null;
    const pending = worker.pending;
    worker.pending = null;
    if (pending) pending.onFail(new Error("Windows screen worker stopped."));
    try {
      if (worker.child.stdin && !worker.child.stdin.destroyed) {
        worker.child.stdin.end("QUIT\n");
      }
    } catch {}
    try { worker.child.kill(); } catch {}
  }

  function resetWarmWindowsIdleTimer() {
    if (warmWinIdleTimer) clearTimeout(warmWinIdleTimer);
    warmWinIdleTimer = setTimeout(stopWarmWindowsScreenWorker, 120_000);
    warmWinIdleTimer.unref?.();
  }

  function captureWindowsWarmOnce() {
    return new Promise((resolve, reject) => {
      if (warmWinIdleTimer) {
        clearTimeout(warmWinIdleTimer);
        warmWinIdleTimer = null;
      }
      if (!warmWinScreenWorker || warmWinScreenWorker.child.killed || warmWinScreenWorker.child.exitCode !== null) {
        stopWarmWindowsScreenWorker();
        const child = spawn(
          "powershell",
          ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", buildWindowsWarmScreenWorkerScript()],
          { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
        );
        child.stdin?.on("error", () => {});
        const state = { child, buf: "", pending: null };
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          state.buf += chunk;
          let nl;
          while ((nl = state.buf.indexOf("\n")) !== -1) {
            const line = state.buf.slice(0, nl);
            state.buf = state.buf.slice(nl + 1);
            const pending = state.pending;
            state.pending = null;
            if (pending) pending.onLine(line);
          }
        });
        const onDrop = () => {
          const pending = state.pending;
          state.pending = null;
          if (warmWinScreenWorker === state) warmWinScreenWorker = null;
          if (pending) pending.onFail(new Error("Windows screen worker exited."));
        };
        child.once("exit", onDrop);
        child.once("error", onDrop);
        warmWinScreenWorker = state;
      }
      const worker = warmWinScreenWorker;
      const timer = setTimeout(() => {
        if (worker.pending) {
          worker.pending = null;
          stopWarmWindowsScreenWorker();
          reject(new Error("Windows screen worker timed out."));
        }
      }, 10_000);
      worker.pending = {
        onLine: (line) => {
          clearTimeout(timer);
          const parsed = parseWindowsWarmScreenLine(line);
          if (!parsed.ok) {
            if (parsed.fatal) stopWarmWindowsScreenWorker();
            else resetWarmWindowsIdleTimer();
            return reject(new Error(parsed.error));
          }
          resetWarmWindowsIdleTimer();
          resolve(parsed);
        },
        onFail: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      try {
        worker.child.stdin.write("SNAP\n");
      } catch (err) {
        clearTimeout(timer);
        worker.pending = null;
        stopWarmWindowsScreenWorker();
        reject(err);
      }
    });
  }

  function captureWindowsWarm() {
    const next = warmWinQueue.catch(() => {}).then(captureWindowsWarmOnce);
    warmWinQueue = next;
    return next;
  }

  function captureScreenJpeg() {
    return new Promise((resolve) => {
      let tmpDir = null;
      const cleanupTmp = () => {
        if (tmpDir) {
          const dirToRemove = tmpDir;
          tmpDir = null;
          try { rmSync(dirToRemove, { recursive: true, force: true }); } catch {}
        }
      };
      const ensureTmpPath = () => {
        if (!tmpDir) {
          tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-screen-"));
          try { chmodSync(tmpDir, 0o700); } catch {}
        }
        return path.join(tmpDir, "capture.jpg");
      };
      const completeBuffer = (data) => {
        cleanupTmp();
        if (!data || data.length === 0) {
          resolve({ status: "failed", exitCode: 1, stdout: "", stderr: "Screen capture produced an empty image." });
          return;
        }
        resolve({
          status: "completed",
          exitCode: 0,
          stdout: "",
          stderr: "",
          resultJson: {
            imageDataUrl: `data:image/jpeg;base64,${data.toString("base64")}`,
            bytes: data.length,
          },
        });
      };
      const tmpPath = process.platform === "darwin" ? ensureTmpPath() : null;
      const finish = (err) => {
        if (err) {
          cleanupTmp();
          resolve({ status: "failed", exitCode: 1, stdout: "", stderr: err.message || "Screen capture failed." });
          return;
        }
        try {
          const data = readFileSync(ensureTmpPath());
          cleanupTmp();
          completeBuffer(data);
        } catch (readErr) {
          cleanupTmp();
          resolve({ status: "failed", exitCode: 1, stdout: "", stderr: readErr.message });
        }
      };

      if (process.platform === "darwin") {
        execFile("/usr/sbin/screencapture", ["-x", "-t", "jpg", tmpPath], { timeout: 15_000 }, (err) => {
          if (err) return finish(err);
          execFile("/usr/bin/sips", ["-Z", "1280", "-s", "formatOptions", "60", tmpPath], { timeout: 10_000 }, () => finish(null));
        });
      } else if (process.platform === "win32") {
        captureWindowsWarm()
          .then((res) => {
            resolve({
              status: "completed",
              exitCode: 0,
              stdout: "",
              stderr: "",
              resultJson: { imageDataUrl: res.imageDataUrl, bytes: res.bytes },
            });
          })
          .catch(() => {
            const ps = buildWindowsScreenCaptureScript();
            const winTmpPath = ensureTmpPath();
            execFile(
              "powershell",
              ["-NoProfile", "-NonInteractive", "-Command", ps],
              { timeout: 15_000, windowsHide: true, env: { ...process.env, HIVRA_SCREEN_OUT: winTmpPath } },
              (err) => finish(err),
            );
          });
      } else {
        const LINUX_TMP_PLACEHOLDER = "__HIVRA_SCREEN_TMP__";
        const baseCandidates = buildLinuxScreenCaptureCommands(LINUX_TMP_PLACEHOLDER, process.env);
        const candidates = cachedLinuxCaptureBin
          ? [
              ...baseCandidates.filter(([bin]) => bin === cachedLinuxCaptureBin),
              ...baseCandidates.filter(([bin]) => bin !== cachedLinuxCaptureBin),
            ]
          : baseCandidates;
        const tryNext = (index, lastErr) => {
          if (index >= candidates.length) {
            cachedLinuxCaptureBin = null;
            return finish(lastErr || new Error("No supported Linux screenshot tool found (install grim, maim, import, or scrot)."));
          }
          const [bin, args, piped] = candidates[index];
          if (piped) {
            execFile(bin, args, { timeout: 15_000, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
              if (!err && Buffer.isBuffer(stdout) && stdout.length > 0) {
                cachedLinuxCaptureBin = bin;
                return completeBuffer(stdout);
              }
              tryNext(index + 1, err || new Error(`${bin} produced no screenshot output.`));
            });
            return;
          }
          const linuxTmpPath = ensureTmpPath();
          const resolvedArgs = args.map((a) => (a === LINUX_TMP_PLACEHOLDER ? linuxTmpPath : a));
          try { rmSync(linuxTmpPath, { force: true }); } catch {}
          execFile(bin, resolvedArgs, { timeout: 15_000 }, (err) => {
            if (!err) {
              try {
                if (statSync(linuxTmpPath).size > 0) {
                  cachedLinuxCaptureBin = bin;
                  return finish(null);
                }
              } catch {}
            }
            tryNext(index + 1, err || new Error(`${bin} produced no screenshot output.`));
          });
        };
        tryNext(0, null);
      }
    });
  }

  const pollOnce = async () => {
    if (pollingBusy || !identity.pairedHubUrl || !identity.heartbeatToken || typeof fetchImpl !== "function") {
      return { polled: false };
    }
    pollingBusy = true;
    try {
      const response = await fetchImpl(`${identity.pairedHubUrl}/api/infrastructure/lan-hosts/poll`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${identity.heartbeatToken}`,
        },
        body: JSON.stringify({
          nodeId: identity.nodeId,
          lanAddresses: listLanIpv4Addresses(),
          daemonPort: actualDaemonPort,
          capabilities,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return { polled: false, status: response.status };
      const parsed = await response.json().catch(() => ({}));
      const data = parsed?.data ?? parsed;
      if (data?.settings && typeof data.settings === "object") {
        applyRemoteHostSettings(data.settings);
      }
      const cmd = data?.command;
      if (cmd && typeof cmd.id === "string") {
        let result;
        if (cmd.kind === "shell") {
          result = hostSettings.allowRemoteCommands
            ? await runRemoteShell(String(cmd.command || ""), {
                cwd: typeof cmd.cwd === "string" ? cmd.cwd : undefined,
                timeoutSeconds: typeof cmd.timeoutSeconds === "number" ? cmd.timeoutSeconds : 60,
              })
            : { status: "failed", exitCode: 1, stdout: "", stderr: "Remote commands disabled in host Customize settings." };
        } else if (cmd.kind === "screenshot") {
          result = hostSettings.allowScreenStream
            ? await captureScreenJpeg()
            : { status: "failed", exitCode: 1, stdout: "", stderr: "Screen capture disabled in host Customize settings." };
        } else if (cmd.kind === "file_read") {
          result = hostSettings.allowRemoteCommands
            ? executeHostFileRead(cmd.command)
            : { status: "failed", exitCode: 1, stdout: "", stderr: "Remote commands/files disabled in host settings." };
        } else if (cmd.kind === "file_write") {
          result = hostSettings.allowRemoteCommands
            ? executeHostFileWrite(cmd.command)
            : { status: "failed", exitCode: 1, stdout: "", stderr: "Remote commands/files disabled in host settings." };
        } else if (cmd.kind === "job_start") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote jobs disabled in host settings." };
          } else {
            try {
              const payload = typeof cmd.command === "string" && cmd.command.trim().startsWith("{")
                ? JSON.parse(cmd.command)
                : { command: String(cmd.command || "") };
              const resolvedWsRoot = resolveHostWorkspaceRoot(hostSettings.workspaceRoot);
              const effectiveHostSettings =
                hostSettings.agentIsolationMode === "docker-subnet"
                  ? { ...hostSettings, workspaceRoot: ensureDockerIsolationReady(resolvedWsRoot) }
                  : { ...hostSettings, workspaceRoot: resolvedWsRoot };
              const job = jobManager.start({
                command: String(payload?.command || ""),
                cwd: typeof payload?.cwd === "string" ? payload.cwd : (typeof cmd.cwd === "string" ? cmd.cwd : undefined),
                envVars: payload?.env && typeof payload.env === "object" ? payload.env : {},
                hostSettings: effectiveHostSettings,
              });
              result = { status: "completed", exitCode: 0, stdout: `Started ${job.id} (pid=${job.pid ?? "?"})`, stderr: "", resultJson: { job } };
            } catch (err) {
              result = { status: "failed", exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
            }
          }
        } else if (cmd.kind === "job_status") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote jobs disabled in host settings." };
          } else {
            result = { status: "completed", exitCode: 0, stdout: "", stderr: "", resultJson: { jobs: jobManager.list() } };
          }
        } else if (cmd.kind === "job_logs") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote jobs disabled in host settings." };
          } else {
            try {
              const payload = typeof cmd.command === "string" && cmd.command.trim().startsWith("{")
                ? JSON.parse(cmd.command)
                : { jobId: String(cmd.command || "").trim() };
              const logsRes = jobManager.logs(payload.jobId, { tailLines: payload.tailLines });
              result = { status: "completed", exitCode: 0, stdout: logsRes.stdout.slice(0, 65536), stderr: logsRes.stderr.slice(0, 65536), resultJson: logsRes };
            } catch (err) {
              result = { status: "failed", exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
            }
          }
        } else if (cmd.kind === "job_kill") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote jobs disabled in host settings." };
          } else {
            try {
              const payload = typeof cmd.command === "string" && cmd.command.trim().startsWith("{")
                ? JSON.parse(cmd.command)
                : { jobId: String(cmd.command || "").trim() };
              const killed = jobManager.kill(payload.jobId);
              result = { status: "completed", exitCode: 0, stdout: `Stopped ${killed.id}`, stderr: "", resultJson: { job: killed } };
            } catch (err) {
              result = { status: "failed", exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
            }
          }
        } else if (cmd.kind === "service_list") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote service discovery disabled in host settings." };
          } else {
            await refreshCapabilitiesAsync({ reuseBase: true });
            const services = listListeningServices();
            const agentSubnet = inspectSubnetImpl({ networkName: DEFAULT_AGENT_NETWORK_NAME });
            const dockerAvailable = Boolean(agentSubnet?.dockerAvailable ?? capabilities.dockerAvailable);
            const existingDockerSubnets = dockerAvailable ? inspectDockerNetworkSubnets() : [];
            result = {
              status: "completed",
              exitCode: 0,
              stdout: services.map((s) => `:${s.port} ${s.label || s.process || "service"}`).join("\n"),
              stderr: "",
              resultJson: {
                services,
                hostRuntime: {
                  homeDir: os.homedir(),
                  platform: normalizePlatform(process.platform),
                  defaultWorkspaceRoot: path.join(os.homedir(), ".hivra", "workspaces"),
                  dockerAvailable,
                  agentSubnet,
                  existingDockerSubnets,
                  gpu: capabilities.gpu || null,
                  localLlmRuntimes: Array.isArray(capabilities.localLlmRuntimes) ? capabilities.localLlmRuntimes : [],
                  tailnet: capabilities.tailnet || null,
                },
              },
            };
          }
        } else if (cmd.kind === "http_proxy") {
          result = hostSettings.allowRemoteCommands
            ? await executeLoopbackHttpProxy(cmd.command, {
                timeoutSeconds: typeof cmd.timeoutSeconds === "number" ? cmd.timeoutSeconds : 15,
              })
            : { status: "failed", exitCode: 1, stdout: "", stderr: "Remote preview proxy disabled in host settings." };
        } else if (cmd.kind === "sync_apply") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote project sync disabled in host settings." };
          } else {
            try {
              const payload = JSON.parse(String(cmd.command || "{}"));
              const syncWsRoot = resolveHostWorkspaceRoot(effectiveWorkspaceRoot());
              if (hostSettings.agentIsolationMode === "docker-subnet" && !syncWsRoot) {
                throw new Error("No allowed workspace root configured for docker-subnet sync.");
              }
              const syncRes = applyProjectSync({
                ...payload,
                workspaceRoot: syncWsRoot,
              });
              result = {
                status: syncRes.ok ? "completed" : "failed",
                exitCode: syncRes.ok ? 0 : 1,
                stdout: syncRes.stdout || "",
                stderr: syncRes.error || "",
                resultJson: syncRes,
              };
            } catch (err) {
              result = { status: "failed", exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
            }
          }
        } else if (cmd.kind === "sync_status") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote project sync disabled in host settings." };
          } else {
            try {
              const payload = cmd.command && String(cmd.command).trim().startsWith("{") ? JSON.parse(cmd.command) : {};
              const st = getProjectSyncStatus({ slug: payload.slug || null });
              result = { status: st.ok ? "completed" : "failed", exitCode: st.ok ? 0 : 1, stdout: "", stderr: st.error || "", resultJson: st };
            } catch (err) {
              result = { status: "failed", exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
            }
          }
        } else if (cmd.kind === "sync_pause" || cmd.kind === "sync_resume" || cmd.kind === "sync_terminate") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote project sync disabled in host settings." };
          } else {
            try {
              const payload = JSON.parse(String(cmd.command || "{}"));
              const action = cmd.kind.replace("sync_", "");
              const ctrl = controlProjectSync(action, payload);
              result = { status: ctrl.ok ? "completed" : "failed", exitCode: ctrl.ok ? 0 : 1, stdout: ctrl.stdout || "", stderr: ctrl.ok ? "" : (ctrl.installHint || "Mutagen unavailable"), resultJson: ctrl };
            } catch (err) {
              result = { status: "failed", exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
            }
          }
        } else if (cmd.kind === "nas_status") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote NAS discovery disabled in host settings." };
          } else {
            const shares = listMountedNasShares();
            result = {
              status: "completed",
              exitCode: 0,
              stdout: shares.map((s) => `${s.filesystem} -> ${s.mountPoint} (${s.availGb}/${s.sizeGb} GB)`).join("\n"),
              stderr: "",
              resultJson: { shares },
            };
          }
        } else if (cmd.kind === "nas_mount") {
          if (!hostSettings.allowRemoteCommands) {
            result = { status: "failed", exitCode: 1, stdout: "", stderr: "Remote NAS mount planning disabled in host settings." };
          } else {
            try {
              const payload = JSON.parse(String(cmd.command || "{}"));
              const plan = planNasMount({ shareUri: payload.shareUri, mountPoint: payload.mountPoint });
              result = { status: "completed", exitCode: 0, stdout: plan.command.join(" "), stderr: "", resultJson: { plan } };
            } catch (err) {
              result = { status: "failed", exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
            }
          }
        } else if (cmd.kind === "desktop_stream_info") {
          result = {
            status: "completed",
            exitCode: 0,
            stdout: "",
            stderr: "",
            resultJson: {
              screenCaptureAvailable: Boolean(hostSettings.allowScreenStream),
              lanAddresses: listLanIpv4Addresses(),
            },
          };
        } else {
          result = {
            status: "failed",
            exitCode: 1,
            stdout: "",
            stderr: `Command kind "${String(cmd.kind || "unknown")}" is not supported by the headless CLI host daemon.`,
          };
        }

        await fetchImpl(`${identity.pairedHubUrl}/api/infrastructure/lan-hosts/commands/${encodeURIComponent(cmd.id)}/result`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${identity.heartbeatToken}`,
          },
          body: JSON.stringify(result),
          signal: AbortSignal.timeout(20_000),
        });
        return { polled: true, executedCommandId: cmd.id };
      }
      return { polled: true, executedCommandId: null };
    } catch {
      return { polled: false };
    } finally {
      pollingBusy = false;
    }
  };

  let heartbeatCount = 0;
  const scheduleHeartbeats = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (!identity.pairedHubUrl || !identity.heartbeatToken) return;
    heartbeatTimer = setInterval(() => {
      heartbeatCount += 1;
      if (heartbeatCount % 3 === 0) {
        void refreshCapabilitiesAsync().then(() => sendHeartbeat());
      } else {
        void sendHeartbeat();
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref();
    pollTimer = setInterval(() => {
      void pollOnce();
    }, Math.max(250, pollIntervalMs));
    pollTimer.unref();
  };

  const httpServer = http.createServer(async (req, res) => {
    const json = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(body));
    };
    try {

    if (req.method === "GET" && req.url === "/v1/health") {
      const localCaller = isLoopbackRemote(req.socket?.remoteAddress);
      return json(200, {
        ok: true,
        nodeId: identity.nodeId,
        name: identity.name,
        hostname: os.hostname(),
        platform: normalizePlatform(process.platform),
        arch: process.arch,
        paired: Boolean(identity.pairedHubUrl && identity.heartbeatToken),
        isolated: hostSettings.agentIsolationMode === "docker-subnet",
        pairingHint: maskPairingCode(pairingCode),
        capabilities,
        ...(localCaller
          ? {
              pairedHubUrl: identity.pairedHubUrl || null,
              settings: {
                lidClosedAwake: hostSettings.lidClosedAwake,
                allowRemoteCommands: hostSettings.allowRemoteCommands,
                allowScreenStream: hostSettings.allowScreenStream,
                allowAgents: hostSettings.allowAgents,
                lanDiscoverable: hostSettings.lanDiscoverable,
                agentIsolationMode: hostSettings.agentIsolationMode,
                agentSubnetCidr: hostSettings.agentSubnetCidr,
                agentEgressPolicy: hostSettings.agentEgressPolicy,
                workspaceRoot: hostSettings.workspaceRoot || "",
              },
            }
          : {}),
      });
    }

    if (req.method === "POST" && req.url === "/v1/pair") {
      const now = Date.now();
      if (lockedUntilMs > now) {
        return json(429, { error: "Too many invalid pairing attempts. Try again later." });
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : "Invalid request" });
      }

      const suppliedCode = typeof body?.pairingCode === "string" ? body.pairingCode.trim().toUpperCase() : "";
      if (!suppliedCode || !safeEqualStrings(suppliedCode, pairingCode)) {
        failedAttempts += 1;
        if (failedAttempts >= MAX_PAIR_FAILURES) {
          lockedUntilMs = now + PAIR_LOCKOUT_MS;
          failedAttempts = 0;
        }
        return json(401, { error: "Invalid pairing code." });
      }

      failedAttempts = 0;
      const rawHubUrl = typeof body?.hubUrl === "string" ? stripTrailingSlashes(body.hubUrl) : "";
      const claimToken = typeof body?.claimToken === "string" ? body.claimToken.trim() : "";
      const heartbeatToken = typeof body?.heartbeatToken === "string" ? body.heartbeatToken.trim() : "";

      let claimedHost = null;
      if (rawHubUrl && claimToken) {
        const staticEndpoint = Object.hasOwn(ALLOWED_LAN_PAIR_CLAIM_ENDPOINTS, rawHubUrl)
          ? ALLOWED_LAN_PAIR_CLAIM_ENDPOINTS[rawHubUrl]
          : null;
        if (!staticEndpoint) {
          return json(400, {
            error: "Custom hub URLs must be paired directly on the host with --hub <url> --claim-token <hvc_...>.",
          });
        }
        try {
          const claimed = await postStaticClaim(staticEndpoint, claimToken);
          claimedHost = claimed.host;
        } catch (error) {
          return json(502, {
            error: error instanceof Error ? error.message : "Failed to claim host token from hub.",
          });
        }
      } else if (rawHubUrl && heartbeatToken) {
        let safeHub;
        try {
          safeHub = assertSafeHubUrl(rawHubUrl);
        } catch (error) {
          return json(400, { error: error instanceof Error ? error.message : "Invalid hub URL." });
        }
        identity = updateHostIdentity({ pairedHubUrl: safeHub, heartbeatToken }, cliDir);
        scheduleHeartbeats();
        void sendHeartbeat();
      }
      // Rotate pairing code after validation succeeds so each successful pair consumes the code.
      pairingCode = generatePairingCode();

      return json(200, {
        paired: true,
        ...(claimedHost ? { host: claimedHost } : {}),
        nodeId: identity.nodeId,
        name: identity.name,
        hostname: os.hostname(),
        platform: normalizePlatform(process.platform),
        arch: process.arch,
        daemonPort: actualDaemonPort,
        sshPort: 22,
        sshHostFingerprintSha256: `SHA256:${sshFingerprintSha256}`,
        lanAddresses: listLanIpv4Addresses(),
        capabilities,
      });
    }

    return json(404, { error: "Not found" });
    } catch (error) {
      return json(500, { error: error instanceof Error ? error.message : "Host daemon error." });
    }
  });

  const cleanupStartupResources = async () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (pollTimer) clearInterval(pollTimer);
    try { udpSocket?.close(); } catch {}
    if (httpServer.listening) {
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        httpServer.closeAllConnections?.();
      });
    }
    if (powerResult.child && !powerResult.child.killed) {
      try { powerResult.child.kill("SIGTERM"); } catch {}
      if (process.platform !== "win32") {
        try { rmSync(path.join(resolveCliDir(cliDir), "host-node", "power-policy.json"), { force: true }); } catch {}
      }
    }
  };

  let udpSocket;
  try {
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(daemonPort, bindHost, () => {
        httpServer.off("error", reject);
        resolve();
      });
    });
    httpServer.on("error", () => {});
  } catch (err) {
    await cleanupStartupResources();
    throw err;
  }

  const actualDaemonPort = httpServer.address().port;

  udpSocket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  udpSocket.on("message", (msg, rinfo) => {
    const packet = parseLanPacket(msg);
    if (!hostSettings.lanDiscoverable) return;
    if (!packet || packet.type !== "discover") return;
    const beacon = Buffer.from(
      formatHostBeacon({
        nonce: packet.nonce,
        nodeId: identity.nodeId,
        name: identity.name,
        daemonPort: actualDaemonPort,
        pairingCode,
        capabilities,
      }),
      "utf8",
    );
    try {
      udpSocket.send(beacon, 0, beacon.length, rinfo.port, rinfo.address);
    } catch {
      // Best effort reply.
    }
  });

  try {
    await new Promise((resolve, reject) => {
      udpSocket.once("error", reject);
      udpSocket.bind(discoveryPort, () => {
        udpSocket.off("error", reject);
        try {
          udpSocket.addMembership(HIVRA_MULTICAST_ADDR);
        } catch {
          // Multicast membership optional on loopback-only interfaces.
        }
        resolve();
      });
    });
    udpSocket.on("error", () => {});
  } catch (err) {
    await cleanupStartupResources();
    throw err;
  }

  const actualDiscoveryPort = udpSocket.address().port;

  function buildRegistrationPayload() {
    return {
      nodeId: identity.nodeId,
      name: identity.name,
      hostname: os.hostname(),
      platform: normalizePlatform(process.platform),
      arch: process.arch,
      lanAddresses: listLanIpv4Addresses(),
      daemonPort: actualDaemonPort,
      sshPort: 22,
      sshHostFingerprintSha256: `SHA256:${sshFingerprintSha256}`,
      capabilities,
      settings: { ...hostSettings },
    };
  }

  async function finalizeClaimResponse(res, origin) {
    const parsed = await res.json().catch(() => ({}));
    const data = parsed?.data ?? parsed;
    if (!res.ok || typeof data?.heartbeatToken !== "string") {
      throw new Error(parsed?.error || `Hub claim failed (${res.status}).`);
    }
    identity = updateHostIdentity(
      { pairedHubUrl: origin, heartbeatToken: data.heartbeatToken },
      cliDir,
    );
    scheduleHeartbeats();
    void sendHeartbeat();
    return { host: data.host ?? null, hubUrl: origin };
  }

  // Called only from HTTP /v1/pair with a static constant endpoint entry so
  // remote request input can never control outbound hostnames or URL paths.
  async function postStaticClaim(endpoint, claimToken) {
    const res = await fetchImpl(endpoint.claimUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${claimToken}`,
      },
      body: JSON.stringify(buildRegistrationPayload()),
      signal: AbortSignal.timeout(15_000),
    });
    return finalizeClaimResponse(res, endpoint.origin);
  }

  // Called only from local CLI startup args (--hub / --claim-token), never from HTTP.
  async function claimFromStartupArgs(hubUrl, claimToken) {
    const safeHub = assertSafeHubUrl(hubUrl, { allowCustomHttps: true });
    const res = await fetchImpl(`${safeHub}/api/infrastructure/lan-hosts/claim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${claimToken}`,
      },
      body: JSON.stringify(buildRegistrationPayload()),
      signal: AbortSignal.timeout(15_000),
    });
    return finalizeClaimResponse(res, safeHub);
  }

  if (probeCapabilitiesOnStart) {
    let probeTimeoutId = null;
    try {
      await Promise.race([
        refreshCapabilitiesAsync({ reuseBase: true }),
        new Promise((resolve) => {
          probeTimeoutId = setTimeout(resolve, 1500);
          probeTimeoutId.unref?.();
        }),
      ]);
    } finally {
      if (probeTimeoutId !== null) clearTimeout(probeTimeoutId);
    }
  }

  let initialClaimResult = null;
  if (initialHubUrl && initialClaimToken) {
    try {
      initialClaimResult = await claimFromStartupArgs(initialHubUrl, initialClaimToken);
    } catch (err) {
      await cleanupStartupResources();
      throw err;
    }
  }

  const resolvedCliDir = resolveCliDir(cliDir);
  const pidFilePath = path.join(resolvedCliDir, "host-daemon.pid");
  if (pidFilePath) {
    try {
      mkdirSync(path.dirname(pidFilePath), { recursive: true });
      writeFileSync(
        pidFilePath,
        JSON.stringify({
          pid: process.pid,
          nodeId: identity.nodeId,
          name: identity.name,
          daemonPort: actualDaemonPort,
          discoveryPort: actualDiscoveryPort,
          pairedHubUrl: identity.pairedHubUrl || null,
          startedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    } catch {
    }
  }

  scheduleHeartbeats();
  if (!probeCapabilitiesOnStart) {
    const initialProbeTimer = setTimeout(() => {
      void refreshCapabilitiesAsync({ reuseBase: true });
    }, 25);
    initialProbeTimer.unref?.();
  }

  return {
    nodeId: identity.nodeId,
    name: identity.name,
    daemonPort: actualDaemonPort,
    discoveryPort: actualDiscoveryPort,
    getPairingCode: () => pairingCode,
    capabilities,
    powerResult,
    initialClaimResult,
    sendHeartbeat,
    pollOnce,
    async stop({ restorePower = false } = {}) {
      stopped = true;
      stopWarmWindowsScreenWorker();
      for (const abortRun of Array.from(activeShellAborts)) {
        try { abortRun(); } catch {}
      }
      jobManager.stopAll();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (pollTimer) clearInterval(pollTimer);
      try {
        udpSocket.close();
      } catch {
        // Ignore already closed.
      }
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        httpServer.closeAllConnections?.();
      });
      if (pidFilePath) {
        try {
          rmSync(pidFilePath, { force: true });
        } catch {
        }
      }
      if (powerResult.child && !powerResult.child.killed) {
        try {
          powerResult.child.kill("SIGTERM");
        } catch {
          // Ignore.
        }
      }
      if (restorePower) {
        restorePowerPolicy({ cliDir });
      } else if (process.platform !== "win32" && powerResult.child) {
        try {
          rmSync(path.join(resolveCliDir(cliDir), "host-node", "power-policy.json"), { force: true });
        } catch {
          // Ignore.
        }
      }
    },
  };
}

export function parseTelemetryMarkersFromStdout(stdout) {
  const summary = { summary: null, steps: [], prUrl: null, costUsd: null, errors: [] };
  let found = false;
  for (const raw of String(stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("::hivra-")) continue;
    if (line.startsWith("::hivra-summary::")) {
      summary.summary = line.slice("::hivra-summary::".length).trim().slice(0, 2000) || null;
      found = true;
    } else if (line.startsWith("::hivra-step::")) {
      const step = line.slice("::hivra-step::".length).trim().slice(0, 300);
      if (step && summary.steps.length < 100) summary.steps.push(step);
      found = true;
    } else if (line.startsWith("::hivra-pr::")) {
      const url = line.slice("::hivra-pr::".length).trim();
      if (/^https:\/\//.test(url)) summary.prUrl = url.slice(0, 500);
      found = true;
    } else if (line.startsWith("::hivra-cost::")) {
      const val = Number.parseFloat(line.slice("::hivra-cost::".length).trim());
      if (Number.isFinite(val) && val >= 0) summary.costUsd = val;
      found = true;
    } else if (line.startsWith("::hivra-error::")) {
      const err = line.slice("::hivra-error::".length).trim().slice(0, 500);
      if (err && summary.errors.length < 50) summary.errors.push(err);
      found = true;
    }
  }
  return found ? summary : null;
}
