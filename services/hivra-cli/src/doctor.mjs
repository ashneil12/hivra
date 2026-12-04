import { execFileSync } from "node:child_process";
import os from "node:os";

import { detectCodingAgents } from "./agent-installer.mjs";
import { loadCliConfig, resolveCliDir } from "./config.mjs";
import { HubClient } from "./hub-client.mjs";
import { detectGpuInfo, detectInstalledTools, probeLocalLlmRuntimes } from "./local-runtimes.mjs";
import { detectMutagen } from "./project-sync.mjs";
import { DEFAULT_AGENT_NETWORK_NAME, inspectAgentSubnet } from "./sandbox-network.mjs";
import {
  checkSessionDaemonHealth,
  findCompanionBinary,
  readAgentPolicy,
} from "./session-bridge.mjs";
import { detectTailnetStatus } from "./tailnet.mjs";

export async function runDoctor({
  cliDir,
  fetchImpl = globalThis.fetch,
  execImpl = execFileSync,
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const dir = resolveCliDir(cliDir);
  const config = loadCliConfig(dir);
  const checks = [];

  // 1. CLI login config & Hub auth + active scopes
  let client = null;
  if (!config?.url || !config?.token) {
    checks.push({
      id: "hub-auth",
      name: "Hivra Hub authentication",
      status: "fail",
      detail: "Not signed in. No stored Hub URL or personal key found.",
      fix: "Run: hivra login --url https://hivra.cloud",
    });
  } else {
    client = new HubClient({ cliDir: dir, fetchImpl });
    try {
      const sessionInfo = await client.listCliSessions();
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
    } catch (err) {
      checks.push({
        id: "hub-auth",
        name: "Hivra Hub authentication",
        status: "fail",
        detail: `Stored key for ${config.url} failed verification: ${err instanceof Error ? err.message : String(err)}`,
        fix: `Run: hivra login --url ${config.url}`,
      });
    }
  }

  // 2. Fleet reachability (cloud computers + paired home hosts)
  if (client) {
    try {
      const fleet = await client.listAllComputersAndHosts();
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
    } catch (err) {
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
  const agents = detectCodingAgents({ homeDir, platform, env });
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
  const subnetStatus = inspectAgentSubnet({ networkName: DEFAULT_AGENT_NETWORK_NAME, execImpl });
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
  const [runtimes, gpu, tools] = await Promise.all([
    probeLocalLlmRuntimes({ fetchImpl }),
    Promise.resolve(detectGpuInfo({ platform, execImpl })),
    Promise.resolve(detectInstalledTools({ execImpl })),
  ]);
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
  const tailnet = detectTailnetStatus({ execImpl });
  const mutagen = detectMutagen({ execImpl });
  checks.push({
    id: "mesh-sync",
    name: "Tailnet mesh & Mutagen project sync",
    status: tailnet.active || mutagen.installed ? "pass" : "warn",
    detail: `Tailnet: ${tailnet.active ? `active (${tailnet.dnsName || tailnet.ipv4 || "connected"})` : "not detected (Hivra HTTPS preview tunnel still works)"}; Mutagen: ${mutagen.installed ? `installed (${mutagen.version})` : "not installed"}.`,
    fix: !mutagen.installed ? `Optional for live two-way project sync: ${mutagen.installHint}` : null,
    meta: { tailnet, mutagen },
  });

  // 7. Persistent local terminals & agent permission tier
  const policy = readAgentPolicy({ homeDir, env });
  const sessiondBin = findCompanionBinary("hivra-sessiond", { homeDir, env });
  const sessionHealth = await checkSessionDaemonHealth({ homeDir, env });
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

  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  const passed = checks.filter((c) => c.status === "pass").length;

  return {
    ok: failed === 0,
    summary: { passed, warned, failed, total: checks.length },
    checks,
  };
}
