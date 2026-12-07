import os from "node:os";

import {
  detectCodingAgents,
  inspectAgentHooks,
  installAgentHooks,
  installHivraForAgents,
  uninstallAgentHooks,
  uninstallHivraForAgents,
} from "./agent-installer.mjs";
import {
  DEFAULT_FEATURES,
  FEATURE_CATALOG,
  FEATURE_IDS,
  featuresFilePath,
  isFeatureEnabled,
  loadCliConfig,
  loadFeatures,
  normalizeFeatureName,
  saveFeatures,
} from "./config.mjs";
import { HubClient } from "./hub-client.mjs";
import { loadMemoryEngineConfig, setLocalMemoryMode } from "./local-gbrain.mjs";
import { autoEnrollSharedMemory, getSharedMemoryLocalStatus } from "./memory-bridge.mjs";
import {
  ensureMeshDaemon,
  isMeshDaemonHealthy,
  resolveMeshSocketPath,
  stopMeshDaemon,
} from "./mesh-client.mjs";
import { readAgentPolicy } from "./session-bridge.mjs";

export {
  DEFAULT_FEATURES,
  FEATURE_CATALOG,
  FEATURE_IDS,
  featuresFilePath,
  isFeatureEnabled,
  loadFeatures,
  normalizeFeatureName,
  saveFeatures,
};

export async function inspectFeaturesStatus({
  cliDir,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  socketPath = resolveMeshSocketPath({ homeDir, env }),
  brainStateDir,
} = {}) {
  const flags = loadFeatures(cliDir);
  const [meshRunning, memStatus, agents, hooks, policy] = await Promise.all([
    isMeshDaemonHealthy({ socketPath, timeoutMs: 250 }),
    Promise.resolve(getSharedMemoryLocalStatus({ brainStateDir, cliDir, homeDir, env })),
    Promise.resolve(detectCodingAgents({ homeDir, platform, env })),
    Promise.resolve(inspectAgentHooks({ homeDir })),
    Promise.resolve(readAgentPolicy({ homeDir, env })),
  ]);

  const detectedAgents = agents.filter((a) => a.detected);
  const wiredMcpAgents = detectedAgents.filter((a) => a.configured);

  const liveStatusById = {
    "shared-memory": !flags["shared-memory"]
      ? "disabled"
      : !memStatus.localEnabled
        ? `mode off${memStatus.enrolled ? " (cloud enrolled)" : ""}`
        : memStatus.enrolled
          ? "local ON (cloud encrypted)"
          : "local ON (cloud opt-in)",
    "agent-mesh": !flags["agent-mesh"]
      ? "disabled"
      : meshRunning
        ? "running"
        : "stopped (starts on demand)",
    "cloud-move": flags["cloud-move"] ? "ready" : "disabled",
    "mcp-server": !flags["mcp-server"]
      ? "disabled (zero-MCP mode)"
      : `${wiredMcpAgents.length}/${detectedAgents.length} agents wired`,
    "agent-hooks": !flags["agent-hooks"]
      ? "disabled"
      : `${hooks.wired.length}/${hooks.detected.length} hook configs wired`,
    "peer-wake": flags["peer-wake"] ? `allowed (tier: ${policy.tier})` : "disabled",
    "host-mode": flags["host-mode"] ? "enabled" : "off",
  };

  return {
    filePath: featuresFilePath(cliDir),
    policyTier: policy.tier,
    features: FEATURE_CATALOG.map((meta) => ({
      ...meta,
      enabled: Boolean(flags[meta.id]),
      liveStatus: liveStatusById[meta.id] || (flags[meta.id] ? "enabled" : "disabled"),
    })),
  };
}

export async function applyFeatureToggle(
  featureInput,
  enabled,
  {
    cliDir,
    homeDir = os.homedir(),
    platform = process.platform,
    env = process.env,
    socketPath = resolveMeshSocketPath({ homeDir, env }),
    brainStateDir,
    tier = "workspace-coop",
    acceptMemoryConsent = false,
    dryRun = false,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const featureId = normalizeFeatureName(featureInput);
  const nextEnabled = Boolean(enabled);
  const previous = isFeatureEnabled(featureId, cliDir);

  let saved = null;
  if (!dryRun) {
    saved = saveFeatures({ [featureId]: nextEnabled }, cliDir);
  }

  let effect = null;
  if (featureId === "agent-hooks") {
    effect = nextEnabled
      ? installAgentHooks({ homeDir, dryRun, env })
      : uninstallAgentHooks({ homeDir, dryRun });
  } else if (featureId === "mcp-server") {
    effect = nextEnabled
      ? installHivraForAgents({
          homeDir,
          platform,
          env,
          stateDir: cliDir,
          tier,
          includeMcp: true,
          installHooks: isFeatureEnabled("agent-hooks", cliDir),
          dryRun,
        })
      : uninstallHivraForAgents({ homeDir, platform, env, dryRun });
  } else if (featureId === "agent-mesh") {
    if (dryRun) {
      effect = { dryRun: true, action: nextEnabled ? "start" : "stop", socketPath };
    } else {
      effect = nextEnabled
        ? await ensureMeshDaemon({ socketPath, env })
        : await stopMeshDaemon({ socketPath });
    }
  } else if (featureId === "shared-memory") {
    if (!nextEnabled) {
      effect = { skippedHooks: true, cliBlocked: true };
    } else if (dryRun) {
      effect = { dryRun: true, enrolled: getSharedMemoryLocalStatus({ brainStateDir, cliDir, homeDir, env }).enrolled };
    } else {
      if (loadMemoryEngineConfig(cliDir).memoryMode === "off") {
        setLocalMemoryMode({ mode: "auto", cliDir, homeDir, env });
      }
      const currentMem = getSharedMemoryLocalStatus({ brainStateDir, cliDir, homeDir, env });
      if (currentMem.enrolled) {
        effect = { enrolled: true, reused: true };
      } else {
        const cfg = loadCliConfig(cliDir);
        if (cfg?.token && cfg?.url) {
          try {
            const client = new HubClient({ cliDir, fetchImpl });
            effect = await autoEnrollSharedMemory({
              hubClient: client,
              brainStateDir,
              clientKind: "local_cli",
              acceptConsent: Boolean(acceptMemoryConsent),
              homeDir,
              env,
              fetchImpl,
            });
          } catch (err) {
            effect = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else {
          effect = { enrolled: false, reason: "not_logged_in" };
        }
      }
    }
  } else {
    effect = { applied: true, feature: featureId, enabled: nextEnabled };
  }

  return {
    ok: true,
    feature: featureId,
    previous,
    enabled: nextEnabled,
    dryRun,
    filePath: saved?.filePath || featuresFilePath(cliDir),
    effect,
  };
}
