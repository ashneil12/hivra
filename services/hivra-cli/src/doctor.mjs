import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, readFileSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SecretRedactor } from "./redactor.mjs";
import { createZipBuffer } from "./zip.mjs";

import { detectCodingAgents, inspectAgentHooks } from "./agent-installer.mjs";
import { detectCliInstallation } from "./cli-installer.mjs";
import { loadCliConfig, loadFeatures } from "./config.mjs";
import { resolveEffectiveCliDir } from "./hook-utils.mjs";
import { getSharedMemoryLocalStatus } from "./memory-bridge.mjs";
import { getQualityStatus } from "./code-quality.mjs";
import { isMeshDaemonHealthy, resolveMeshSocketPath } from "./mesh-client.mjs";
import { HubClient } from "./hub-client.mjs";
import { detectGpuInfo, detectInstalledTools, probeLocalLlmRuntimes } from "./local-runtimes.mjs";
import { detectMutagen, installMutagenHint } from "./project-sync.mjs";
import { DEFAULT_AGENT_NETWORK_NAME, inspectAgentSubnet } from "./sandbox-network.mjs";
import {
  checkSessionDaemonHealth,
  findCompanionBinary,
  readAgentPolicy,
} from "./session-bridge.mjs";
import { detectTailnetStatus, detectTailnetStatusAsync } from "./tailnet.mjs";

function execFileAsync(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    try {
      execFile(bin, args, { encoding: "utf8", timeout }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ""));
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function inspectAgentSubnetAsync(networkName) {
  try {
    const raw = await execFileAsync("docker", ["network", "inspect", networkName, "--format", "{{json .}}"], 5_000);
    const parsed = JSON.parse(raw);
    const subnet = parsed?.IPAM?.Config?.[0]?.Subnet || null;
    return {
      dockerAvailable: true,
      exists: true,
      networkExists: true,
      networkName,
      id: parsed?.Id ? String(parsed.Id).slice(0, 12) : null,
      internal: Boolean(parsed?.Internal),
      subnet,
    };
  } catch {
    let dockerAvailable = false;
    try {
      await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], 3_000);
      dockerAvailable = true;
    } catch {
      dockerAvailable = false;
    }
    return {
      dockerAvailable,
      exists: false,
      networkExists: false,
      networkName,
      id: null,
      internal: false,
      subnet: null,
    };
  }
}

async function detectMutagenAsync() {
  try {
    const version = (await execFileAsync("mutagen", ["version"], 1_500)).trim();
    return { installed: true, version: version || "unknown" };
  } catch {
    return { installed: false, version: null, installHint: installMutagenHint() };
  }
}

export async function runDoctor({
  cliDir,
  fetchImpl = globalThis.fetch,
  execImpl = execFileSync,
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const config = loadCliConfig(dir);
  const client = config?.url && config?.token ? new HubClient({ cliDir: dir, fetchImpl }) : null;

  // Kick off all independent async network/socket probes concurrently.
  const hubAuthPromise = client
    ? client.listCliSessions().then(
        (data) => ({ ok: true, data }),
        (err) => ({ ok: false, err }),
      )
    : Promise.resolve(null);

  const fleetPromise = client
    ? client.listAllComputersAndHosts().then(
        (data) => ({ ok: true, data }),
        (err) => ({ ok: false, err }),
      )
    : Promise.resolve(null);

  const runtimesPromise = probeLocalLlmRuntimes({ fetchImpl });
  const sessionHealthPromise = checkSessionDaemonHealth({ homeDir, env });
  const meshSocket = resolveMeshSocketPath({ homeDir, env });
  const meshHealthyPromise = isMeshDaemonHealthy({ socketPath: meshSocket, timeoutMs: 250 });
  const useAsyncSubprocesses = execImpl === execFileSync;

  const subnetPromise = useAsyncSubprocesses
    ? inspectAgentSubnetAsync(DEFAULT_AGENT_NETWORK_NAME)
    : Promise.resolve(inspectAgentSubnet({ networkName: DEFAULT_AGENT_NETWORK_NAME, execImpl }));
  const tailnetPromise = useAsyncSubprocesses
    ? detectTailnetStatusAsync()
    : Promise.resolve(detectTailnetStatus({ execImpl }));
  const mutagenPromise = useAsyncSubprocesses
    ? detectMutagenAsync()
    : Promise.resolve(detectMutagen({ execImpl }));

  // Fast in-process checks run while all network and subprocess probes are in flight.
  const agents = detectCodingAgents({ homeDir, platform, env });
  const gpu = detectGpuInfo({ platform, execImpl });
  const tools = detectInstalledTools({ execImpl, env, platform });
  const policy = readAgentPolicy({ homeDir, env });
  const sessiondBin = findCompanionBinary("hivra-sessiond", { homeDir, env });
  const features = loadFeatures(dir);
  const cliInstall = detectCliInstallation({ homeDir, env, platform, execImpl });
  const sharedMem = getSharedMemoryLocalStatus({ cliDir: dir, homeDir, env });
  const qualityStatus = getQualityStatus({ cliDir: dir, homeDir, env });
  const agentHooks = inspectAgentHooks({ homeDir });

  const [hubAuthRes, fleetRes, runtimes, sessionHealth, subnetStatus, tailnet, mutagen, meshHealthy] = await Promise.all([
    hubAuthPromise,
    fleetPromise,
    runtimesPromise,
    sessionHealthPromise,
    subnetPromise,
    tailnetPromise,
    mutagenPromise,
    meshHealthyPromise,
  ]);

  const checks = [];

  // 1. CLI login config & Hub auth + active scopes
  if (!client) {
    checks.push({
      id: "hub-auth",
      name: "Hivra Hub authentication",
      status: "fail",
      detail: "Not signed in. No stored Hub URL or personal key found.",
      fix: "Run: hivra login --url https://hivra.cloud",
    });
  } else if (hubAuthRes?.ok) {
    const sessionInfo = hubAuthRes.data;
    const scopes = Array.isArray(sessionInfo?.scopes) ? sessionInfo.scopes : [];
    const keyCount = Array.isArray(sessionInfo?.sessions) ? sessionInfo.sessions.length : 0;
    checks.push({
      id: "hub-auth",
      name: "Hivra Hub authentication",
      status: "pass",
      detail: `Authenticated against ${config.url} (${sessionInfo?.authMethod || "cli_token"}, ${scopes.length || "all"} scopes, ${keyCount} active key(s)).`,
      fix: null,
      meta: {
        hubUrl: config.url,
        authMethod: sessionInfo?.authMethod ?? null,
        tokenId: sessionInfo?.tokenId ?? null,
        scopes,
        activeKeyCount: keyCount,
      },
    });
  } else {
    const err = hubAuthRes?.err;
    checks.push({
      id: "hub-auth",
      name: "Hivra Hub authentication",
      status: "fail",
      detail: `Stored key for ${config.url} failed verification: ${err instanceof Error ? err.message : String(err)}`,
      fix: `Run: hivra login --url ${config.url}`,
    });
  }

  // 2. Fleet reachability (cloud computers + paired home hosts)
  if (client) {
    if (fleetRes?.ok) {
      const fleet = fleetRes.data;
      const computers = Array.isArray(fleet?.computers) ? fleet.computers : [];
      const hosts = Array.isArray(fleet?.lanHosts) ? fleet.lanHosts : [];
      const onlineHosts = hosts.filter((h) => h.status === "online");
      checks.push({
        id: "fleet",
        name: "Cloud sandboxes & paired hosts",
        status: computers.length > 0 || onlineHosts.length > 0 ? "pass" : "warn",
        detail: `${computers.length} cloud computer(s), ${onlineHosts.length}/${hosts.length} home host(s) online.`,
        fix:
          computers.length === 0 && onlineHosts.length === 0
            ? "Run: hivra computers launch --name dev-sandbox  OR  hivra host enable --lid-closed"
            : null,
        meta: {
          cloudComputers: computers.length,
          pairedHosts: hosts.length,
          onlineHosts: onlineHosts.length,
        },
      });
    } else {
      const err = fleetRes?.err;
      checks.push({
        id: "fleet",
        name: "Cloud sandboxes & paired hosts",
        status: "warn",
        detail: `Could not query fleet: ${err instanceof Error ? err.message : String(err)}`,
        fix: "Verify your key includes computers:read and hosts:read scopes.",
      });
    }
  }

  // 3. Coding-agent MCP wiring
  const detectedAgents = agents.filter((a) => a.detected);
  const configuredAgents = detectedAgents.filter((a) => a.configured);
  const unwired = detectedAgents.filter((a) => !a.configured);
  checks.push({
    id: "coding-agents",
    name: "Coding-agent MCP wiring",
    status: detectedAgents.length === 0 ? "warn" : unwired.length === 0 ? "pass" : "warn",
    detail:
      detectedAgents.length === 0
        ? "No supported coding agents detected locally."
        : `${configuredAgents.length}/${detectedAgents.length} detected agent(s) wired (${configuredAgents.map((a) => a.name).join(", ") || "none"}).`,
    fix: unwired.length > 0 ? "Run: hivra agents install" : null,
    meta: {
      detected: detectedAgents.map((a) => a.name),
      configured: configuredAgents.map((a) => a.name),
      unwired: unwired.map((a) => a.name),
    },
  });

  // 4. Docker & dedicated agent subnet status
  checks.push({
    id: "agent-subnet",
    name: "Docker & dedicated agent subnet",
    status: !subnetStatus.dockerAvailable ? "warn" : subnetStatus.networkExists ? "pass" : "warn",
    detail: !subnetStatus.dockerAvailable
      ? "Docker daemon not reachable (required for docker-subnet host isolation)."
      : subnetStatus.networkExists
        ? `Isolated network ${subnetStatus.networkName} active (${subnetStatus.subnet || "custom subnet"}${subnetStatus.internal ? ", offline" : ""}).`
        : `Docker is running, but ${subnetStatus.networkName} is not created yet.`,
    fix: !subnetStatus.dockerAvailable
      ? "Start Docker Desktop or dockerd if you want dedicated agent subnets."
      : !subnetStatus.networkExists
        ? "Run: hivra host subnet apply --egress internet-no-lan"
        : null,
    meta: subnetStatus,
  });

  // 5. Local AI runtimes, GPU & dev CLIs
  const gpuText = gpu ? `${gpu.name}${gpu.vramGb ? ` (${gpu.vramGb} GB)` : ""}` : "no GPU detected";
  const rtText =
    runtimes.length > 0
      ? runtimes.map((r) => `${r.name}:${r.port} (${r.models.length} models)`).join(", ")
      : "no local LLM servers listening";
  checks.push({
    id: "local-ai",
    name: "Local AI runtimes, GPU & dev CLIs",
    status: "pass",
    detail: `GPU: ${gpuText}; Local AI: ${rtText}; CLIs: ${tools.join(", ") || "none"}.`,
    fix: null,
    meta: { gpu, runtimes, tools },
  });

  // 6. Tailnet mesh & Mutagen shared-project sync readiness
  checks.push({
    id: "mesh-sync",
    name: "Tailnet mesh & Mutagen project sync",
    status: tailnet.active || mutagen.installed ? "pass" : "warn",
    detail: `Tailnet: ${tailnet.active ? `active (${tailnet.dnsName || tailnet.ipv4 || "connected"})` : "not detected (Hivra HTTPS preview tunnel still works)"}; Mutagen: ${mutagen.installed ? `installed (${mutagen.version})` : "not installed"}.`,
    fix: !mutagen.installed ? `Optional for live two-way project sync: ${mutagen.installHint}` : null,
    meta: { tailnet, mutagen },
  });

  // 7. Persistent local terminals & agent permission tier
  checks.push({
    id: "session-daemon",
    name: "Persistent terminals & attention inbox",
    status: sessiondBin ? "pass" : "warn",
    detail: sessiondBin
      ? `Installed (${sessionHealth.running ? "running" : "starts automatically on demand"}); agent permission tier: ${policy.tier}.`
      : `Local terminal daemon not installed yet (cloud sandboxes and paired hosts still work); agent permission tier: ${policy.tier}.`,
    fix: !sessiondBin
      ? "Optional: install hivra-sessiond + hivra-session into ~/.local/bin for local persistent terminals."
      : null,
    meta: {
      installed: Boolean(sessiondBin),
      running: sessionHealth.running,
      tier: policy.tier,
      policyPath: policy.path,
    },
  });

  // 8. Standalone CLI on PATH & feature toggles
  const enabledFeatureCount = Object.values(features).filter(Boolean).length;
  const isWorktreeEntry = (() => {
    const rawEntry = String(cliInstall.entryPath || "").trim();
    if (!rawEntry) return false;
    let dir = path.dirname(path.resolve(rawEntry));
    for (let depth = 0; depth < 8; depth += 1) {
      const dotGit = path.join(dir, ".git");
      try {
        const st = fs.lstatSync(dotGit);
        if (st.isFile()) {
          const content = fs.readFileSync(dotGit, "utf8");
          if (/^gitdir:\s*.*[/\\]worktrees[/\\]/m.test(content)) return true;
        }
        if (st.isDirectory()) return false;
      } catch {
        // continue walking up
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return false;
  })();
  checks.push({
    id: "cli-install",
    name: "Hivra CLI installation & features",
    status: !cliInstall.cliInstalled || isWorktreeEntry ? "warn" : "pass",
    detail: !cliInstall.cliInstalled
      ? `hivra binary not found on PATH yet; ${enabledFeatureCount}/${Object.keys(features).length} features enabled.`
      : isWorktreeEntry
        ? `Installed at ${cliInstall.cliPath}, but entryPath points inside a temporary git worktree (${cliInstall.entryPath}); ${enabledFeatureCount}/${Object.keys(features).length} features enabled.`
        : `Installed at ${cliInstall.cliPath} (on PATH: ${cliInstall.onPath ? "yes" : "no"}); ${enabledFeatureCount}/${Object.keys(features).length} features enabled.`,
    fix: !cliInstall.cliInstalled
      ? "Run: hivra cli install  (or install from Hivra Desktop in 1 click)"
      : isWorktreeEntry
        ? "Re-run: hivra cli install from your main checkout so the shim does not depend on a temporary git worktree."
        : null,
    meta: { cliInstall, isWorktreeEntry, features },
  });

  // 9. Local-First Shared Memory + Encrypted Cloud Sync + Optional Managed gbrain
  checks.push({
    id: "shared-memory",
    name: "Shared Memory (Local-First + Cloud Sync)",
    status: "pass",
    detail: !features["shared-memory"]
      ? "Disabled by user feature toggle."
      : `Local ${sharedMem.localEnabled ? "ON" : "OFF (mode=off)"} (${sharedMem.local?.pageCount ?? 0} page(s), ${sharedMem.local?.checkpointCount ?? 0} verified checkpoint(s), engine=${sharedMem.localEngine}) · Encrypted Cloud Sync: ${sharedMem.enrolled ? `ON (${sharedMem.gatewayUrl || "Hivra Hub"})` : "OFF (1-click free sync available)"}`,
    fix: features["shared-memory"] && !sharedMem.enrolled
      ? "Optional 1-click free encrypted cloud sync: hivra setup --accept-memory-consent (or Hivra Desktop)"
      : null,
    meta: { enabled: features["shared-memory"], ...sharedMem },
  });

  // 10. Unified Agent Mesh & passive hooks
  const unwiredHooks = agentHooks.detected.filter(
    (a) => !agentHooks.wired.some((w) => w.agent === a),
  );
  const hasUnwiredHooks = Boolean(features["agent-hooks"]) && unwiredHooks.length > 0;
  checks.push({
    id: "agent-mesh-and-hooks",
    name: "Unified Agent Mesh & passive hooks",
    status: !features["agent-mesh"] && !features["agent-hooks"]
      ? "pass"
      : (meshHealthy || agentHooks.wired.length > 0) && !hasUnwiredHooks
        ? "pass"
        : "warn",
    detail: `Mesh: ${!features["agent-mesh"] ? "disabled" : meshHealthy ? "running" : "stopped (auto-starts on demand)"}; Hooks: ${!features["agent-hooks"] ? "disabled" : `${agentHooks.wired.length}/${agentHooks.detected.length} wired${hasUnwiredHooks ? ` (missing: ${unwiredHooks.join(", ")})` : ""}`}.`,
    fix: hasUnwiredHooks
      ? "Run: hivra setup"
      : null,
    meta: {
      meshEnabled: features["agent-mesh"],
      meshRunning: meshHealthy,
      socketPath: meshSocket,
      hooksEnabled: features["agent-hooks"],
      hooks: { ...agentHooks, unwired: unwiredHooks },
    },
  });

  const activeGateCount = qualityStatus.gates.filter((g) => g.active).length;
  checks.push({
    id: "code-quality",
    name: "Autonomous Code Quality & Coexistence",
    status: "pass",
    detail: !features["code-quality"]
      ? "Disabled by user feature toggle."
      : `Mode: ${qualityStatus.effectiveMode} (configured=${qualityStatus.qualityMode}${qualityStatus.coexistingWith.length > 0 ? `, respecting ${qualityStatus.coexistingWith.join(", ")}` : ""}) · ${activeGateCount}/${qualityStatus.gates.length} gate(s) active`,
    fix:
      features["code-quality"] && qualityStatus.effectiveMode === "off"
        ? "Re-enable anytime: hivra quality mode auto"
        : null,
    meta: { enabled: features["code-quality"], ...qualityStatus },
  });

  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  const passed = checks.filter((c) => c.status === "pass").length;

  return {
    ok: failed === 0,
    summary: { passed, warned, failed, total: checks.length },
    checks,
  };
}

function readTailUtf8(filePath, maxBytes = 1_048_576) {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const toRead = Math.min(size, maxBytes);
    if (toRead <= 0) return "";
    const buf = Buffer.allocUnsafe(toRead);
    const offset = size - toRead;
    const bytesRead = readSync(fd, buf, 0, toRead, offset);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function writeDoctorSupportBundle(report, { outputPath, cliDir, homeDir = os.homedir(), env = process.env } = {}) {
  const dir = resolveEffectiveCliDir({ cliDir, homeDir, env });
  const cliConfig = loadCliConfig(dir);
  const extraSecrets = cliConfig?.token ? [cliConfig.token] : [];
  try {
    const idPath = path.join(dir, "host-node", "identity.json");
    if (existsSync(idPath)) {
      const identity = JSON.parse(readFileSync(idPath, "utf8"));
      if (typeof identity?.heartbeatToken === "string" && identity.heartbeatToken.length >= 6) {
        extraSecrets.push(identity.heartbeatToken);
      }
    }
  } catch {
    // Best effort: ignore unreadable identity file during bundle export.
  }
  const baseRedactor = SecretRedactor.fromEnv(env);
  const redactor = new SecretRedactor([...baseRedactor.knownSecrets, ...extraSecrets]);
  const logFile = path.join(dir, "host-daemon.log");
  let logTail = "No local host-daemon.log found.\n";
  if (existsSync(logFile)) {
    const raw = readTailUtf8(logFile, 1_048_576);
    const lines = raw.split(/\r?\n/).slice(-500);
    logTail = redactor.redactText(lines.join("\n"));
  }
  const systemInfo = redactor.redactValue({
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpus: os.cpus().length,
  });
  const redactedReport = redactor.redactValue(report);
  const zip = createZipBuffer([
    { name: "doctor.json", content: `${JSON.stringify(redactedReport, null, 2)}\n` },
    { name: "system.json", content: `${JSON.stringify(systemInfo, null, 2)}\n` },
    { name: "daemon-logs-tail.txt", content: logTail },
  ]);

  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const target = outputPath && typeof outputPath === "string"
    ? path.resolve(outputPath)
    : path.resolve(process.cwd(), `hivra-doctor-bundle-${stamp}.zip`);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, zip, { mode: 0o600 });
  return { path: target, bytes: zip.length };
}
