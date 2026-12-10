import {
  DEFAULT_AGENT_NETWORK_NAME,
  pickNonCollidingSubnet,
} from "./sandbox-network.mjs";

const ALLOWED_EGRESS_POLICIES = new Set(["internet-no-lan", "offline"]);
const ALLOWED_ISOLATION_MODES = new Set(["docker-subnet", "host"]);
const ALLOWED_MACHINE_ROLES = new Set([
  "general",
  "main-hub",
  "cloud-overflow",
  "sync-peer",
  "jump-point",
  "nas-storage",
]);
const SAFE_AGENT_WORKSPACE_JAIL_RE =
  /^(?:~|\/root|\/Users\/[^/\0]+|\/home\/[^/\0]+|[A-Za-z]:[\\/]Users[\\/][^\\/\0:*?"<>|]+)[\\/]\.hivra[\\/]workspaces(?:[\\/][A-Za-z0-9._-]+)?$/;

export function chooseRemoteNonCollidingSubnet({ existingSubnets = [], lanAddresses = [] } = {}) {
  return pickNonCollidingSubnet(lanAddresses, existingSubnets);
}

export function formatGpuLabel(gpu) {
  if (!gpu) return "CPU";
  if (typeof gpu === "string") return gpu.trim() || "CPU";
  if (typeof gpu === "object") {
    const name = typeof gpu.name === "string" ? gpu.name.trim() : "";
    const vram = typeof gpu.vramGb === "number" && Number.isFinite(gpu.vramGb) ? `${gpu.vramGb} GB` : "";
    if (name && vram) return `${name} (${vram})`;
    return name || "CPU";
  }
  return "CPU";
}

function normalizeGpuObject(gpu) {
  if (!gpu) return null;
  if (typeof gpu === "object") {
    const name = typeof gpu.name === "string" ? gpu.name.trim() : "";
    if (!name) return null;
    return {
      vendor: typeof gpu.vendor === "string" ? gpu.vendor : "unknown",
      name,
      vramGb: typeof gpu.vramGb === "number" && Number.isFinite(gpu.vramGb) ? gpu.vramGb : null,
      label: formatGpuLabel(gpu),
    };
  }
  if (typeof gpu === "string" && gpu.trim()) {
    return { vendor: "unknown", name: gpu.trim(), vramGb: null, label: gpu.trim() };
  }
  return null;
}

function isValidSafeJail(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes("\0")) return false;
  const segs = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segs.some((seg) => seg === "." || seg === "..")) return false;
  return SAFE_AGENT_WORKSPACE_JAIL_RE.test(trimmed);
}

function dedupeTags(existing = [], extra = []) {
  const seen = new Set();
  const out = [];
  for (const tag of [...existing, ...extra]) {
    const cleaned = String(tag || "").trim();
    if (!cleaned || cleaned.length > 32 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 12) break;
  }
  return out;
}

function sameModelList(a = [], b = []) {
  const normA = [...new Set(a.map(String))].sort();
  const normB = [...new Set(b.map(String))].sort();
  return normA.length === normB.length && normA.every((v, i) => v === normB[i]);
}

function formatFleetAccountLabel(hostName, suffix) {
  const cleanSuffix = String(suffix || "").trim();
  const cleanHost = String(hostName || "Host").trim();
  const maxHostLen = Math.max(1, 80 - (cleanSuffix.length + 1));
  return `${cleanHost.slice(0, maxHostLen)} ${cleanSuffix}`.slice(0, 80);
}

function extractModelsForProvider(runtimes = [], name) {
  const found = runtimes.find((r) => r?.name === name);
  if (!found || !Array.isArray(found.models)) return [];
  return found.models.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 32);
}

export async function bootstrapHostNode({
  client,
  host,
  egressPolicy = "internet-no-lan",
  isolationMode = "docker-subnet",
  workspaceRoot,
  machineRole = "cloud-overflow",
  roleTags = ["private-ai", "spare-laptop"],
  maxAgentCpu,
  maxAgentMemoryGb,
  registerLocalModels = true,
  verify = true,
  dryRun = false,
} = {}) {
  if (!client) throw new Error("Hub client is required.");
  const hostRef = String(host || "").trim();
  if (!hostRef) throw new Error("Provide a host name, nodeId, or ID.");
  if (!ALLOWED_EGRESS_POLICIES.has(egressPolicy)) {
    throw new Error(`Invalid egressPolicy "${egressPolicy}". Use "internet-no-lan" or "offline".`);
  }
  if (!ALLOWED_ISOLATION_MODES.has(isolationMode)) {
    throw new Error(`Invalid isolationMode "${isolationMode}". Use "docker-subnet" or "host".`);
  }
  if (!ALLOWED_MACHINE_ROLES.has(machineRole)) {
    throw new Error(`Invalid machineRole "${machineRole}".`);
  }
  if (workspaceRoot !== undefined && !isValidSafeJail(workspaceRoot)) {
    throw new Error("workspaceRoot must be an isolated .hivra/workspaces path (no '..' or '.' segments).");
  }
  if (maxAgentCpu !== undefined && (!Number.isFinite(Number(maxAgentCpu)) || Number(maxAgentCpu) < 0.5 || Number(maxAgentCpu) > 64)) {
    throw new Error("maxAgentCpu must be between 0.5 and 64.");
  }
  if (maxAgentMemoryGb !== undefined && (!Number.isFinite(Number(maxAgentMemoryGb)) || Number(maxAgentMemoryGb) < 0.5 || Number(maxAgentMemoryGb) > 256)) {
    throw new Error("maxAgentMemoryGb must be between 0.5 and 256.");
  }

  const targetHost = await client.resolveHostId(hostRef);
  if (targetHost.status !== "online") {
    throw new Error(
      `Host "${targetHost.name}" is ${targetHost.status || "offline"}. Start it first with: hivra host up`,
    );
  }

  const platform = targetHost.platform || "linux";
  const warnings = [];
  const existingCaps = targetHost.capabilities || {};
  const currentSettings = targetHost.settings || {};

  let servicesRes = null;
  let serviceProbeNote = null;
  if (typeof client.listHostServices === "function") {
    try {
      servicesRes = await client.listHostServices(targetHost.id, { waitMs: 25_000 });
      if (servicesRes?.timedOutWaiting) {
        throw new Error(`Timed out waiting for "${targetHost.name}" to respond to service probe.`);
      }
      if (servicesRes?.command?.status === "failed") {
        serviceProbeNote = servicesRes.command.stderr || "service_list unsupported";
      }
    } catch (err) {
      if (err instanceof Error && /timed out/i.test(err.message)) {
        throw err;
      }
      serviceProbeNote = err instanceof Error ? err.message : String(err);
    }
  }

  const hostRuntime = servicesRes?.command?.resultJson?.hostRuntime || null;
  if (serviceProbeNote && !hostRuntime) {
    warnings.push(`Live service probe returned note (${serviceProbeNote}); using latest host heartbeat capabilities.`);
  }

  const listeningServices = Array.isArray(servicesRes?.command?.resultJson?.services)
    ? servicesRes.command.resultJson.services
    : [];

  const dockerAvailable = hostRuntime
    ? Boolean(hostRuntime.dockerAvailable)
    : Boolean(existingCaps.dockerAvailable);
  const existingSubnets = Array.isArray(hostRuntime?.existingDockerSubnets)
    ? hostRuntime.existingDockerSubnets
    : [];

  let chosenSubnet = chooseRemoteNonCollidingSubnet({
    existingSubnets,
    lanAddresses: targetHost.lanAddresses || [],
  });
  if (currentSettings.agentIsolationMode === "docker-subnet" && currentSettings.agentSubnetCidr) {
    chosenSubnet = currentSettings.agentSubnetCidr;
  }

  const effectiveWorkspaceJail =
    typeof workspaceRoot === "string" && workspaceRoot.trim()
      ? workspaceRoot.trim()
      : (typeof hostRuntime?.defaultWorkspaceRoot === "string" && isValidSafeJail(hostRuntime.defaultWorkspaceRoot)
          ? hostRuntime.defaultWorkspaceRoot
          : "~/.hivra/workspaces");

  let effectiveIsolation = isolationMode;
  if (isolationMode === "docker-subnet" && !dockerAvailable) {
    effectiveIsolation = "host";
    warnings.push(
      `Docker daemon was not reachable on "${targetHost.name}"; kept host mode with Workspace Jail instead of docker-subnet.`,
    );
  }

  const runtimeList = Array.isArray(hostRuntime?.localLlmRuntimes) && hostRuntime.localLlmRuntimes.length > 0
    ? hostRuntime.localLlmRuntimes
    : (Array.isArray(existingCaps.localLlmRuntimes) ? existingCaps.localLlmRuntimes : []);

  const ollamaModels = extractModelsForProvider(runtimeList, "ollama");
  const vllmModels = extractModelsForProvider(runtimeList, "vllm");
  const lmStudioModels = extractModelsForProvider(runtimeList, "lm-studio");

  if (lmStudioModels.length > 0) {
    warnings.push(
      `LM Studio (${lmStudioModels.length} model(s)) detected on :1234; Fleet Model Gateway currently proxies ollama-host (:11434) and vllm-host (:8000).`,
    );
  }

  const gpuNormalized = normalizeGpuObject(hostRuntime?.gpu ?? existingCaps.gpu);
  const tailnetIp = hostRuntime?.tailnet?.ipv4 ?? existingCaps.tailnet?.ipv4 ?? null;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      host: { id: targetHost.id, name: targetHost.name, platform, arch: targetHost.arch },
      plan: {
        isolationMode: effectiveIsolation,
        networkName: DEFAULT_AGENT_NETWORK_NAME,
        subnetCidr: chosenSubnet,
        egressPolicy,
        workspaceRoot: effectiveWorkspaceJail,
        machineRole,
        gpu: gpuNormalized,
        tailnetIp,
        ollamaModels,
        vllmModels,
        lmStudioModels,
        listeningServices,
      },
      warnings,
    };
  }

  const autoTags = [];
  if (gpuNormalized) autoTags.push("gpu");
  if (ollamaModels.length > 0 || vllmModels.length > 0) autoTags.push("ollama");
  if (dockerAvailable) autoTags.push("docker");

  const policyPatch = {
    agentIsolationMode: effectiveIsolation,
    ...(currentSettings.agentIsolationMode === "docker-subnet" ? {} : { agentSubnetCidr: chosenSubnet }),
    agentEgressPolicy: egressPolicy,
    machineRole,
    roleTags: dedupeTags(currentSettings.roleTags, [...roleTags, ...autoTags]),
  };
  if (!currentSettings.workspaceRoot) {
    policyPatch.workspaceRoot = effectiveWorkspaceJail;
  } else if (currentSettings.workspaceRoot !== effectiveWorkspaceJail) {
    warnings.push(
      `Kept existing host workspaceRoot "${currentSettings.workspaceRoot}" (monotonic hardening policy).`,
    );
  }
  if (maxAgentCpu !== undefined) {
    const reqCpu = Number(maxAgentCpu);
    if (reqCpu <= (currentSettings.maxAgentCpu ?? 2)) {
      policyPatch.maxAgentCpu = reqCpu;
    } else {
      warnings.push(
        `Skipped raising maxAgentCpu to ${reqCpu} (current limit is ${currentSettings.maxAgentCpu ?? 2}).`,
      );
    }
  }
  if (maxAgentMemoryGb !== undefined) {
    const reqMem = Number(maxAgentMemoryGb);
    if (reqMem <= (currentSettings.maxAgentMemoryGb ?? 4)) {
      policyPatch.maxAgentMemoryGb = reqMem;
    } else {
      warnings.push(
        `Skipped raising maxAgentMemoryGb to ${reqMem} (current limit is ${currentSettings.maxAgentMemoryGb ?? 4}).`,
      );
    }
  }

  const updatedHost = await client.updateHostSettings(targetHost.id, policyPatch);

  const registeredFleetModels = [];
  if (registerLocalModels && typeof client.listFleetModels === "function" && typeof client.createFleetModelAccount === "function") {
    const existingAccounts = await client.listFleetModels();
    const candidates = [
      ...(ollamaModels.length > 0
        ? [{ provider: "ollama-host", label: formatFleetAccountLabel(targetHost.name, "Ollama"), models: ollamaModels }]
        : []),
      ...(vllmModels.length > 0
        ? [{ provider: "vllm-host", label: formatFleetAccountLabel(targetHost.name, "vLLM"), models: vllmModels }]
        : []),
    ];

    for (const candidate of candidates) {
      const alreadyRegistered = existingAccounts.find(
        (acc) => acc.hostId === targetHost.id && acc.provider === candidate.provider,
      );
      if (alreadyRegistered) {
        if (sameModelList(alreadyRegistered.models, candidate.models)) {
          registeredFleetModels.push({
            status: "already-registered",
            provider: candidate.provider,
            accountId: alreadyRegistered.id,
            models: alreadyRegistered.models,
          });
          continue;
        }
        if (typeof client.deleteFleetModelAccount === "function") {
          await client.deleteFleetModelAccount(alreadyRegistered.id);
        }
      }
      const created = await client.createFleetModelAccount({
        label: candidate.label,
        provider: candidate.provider,
        hostId: targetHost.id,
        models: candidate.models,
      });
      registeredFleetModels.push({
        status: alreadyRegistered ? "updated" : "registered",
        provider: candidate.provider,
        accountId: created?.id ?? null,
        models: candidate.models,
      });
    }
  }

  let verification = { skipped: !verify };
  if (verify) {
    const verifyCommand =
      effectiveIsolation === "docker-subnet" || platform !== "windows"
        ? "echo HIVRA_BOOTSTRAP_OK && pwd"
        : "echo HIVRA_BOOTSTRAP_OK & cd";
    const verifyRes = await client.execOnHost(targetHost.id, {
      command: verifyCommand,
      timeoutSeconds: 150,
      waitMs: 150_000,
    });
    if (verifyRes?.timedOutWaiting) {
      verification = {
        passed: false,
        status: "timed_out",
        insideContainerWorkspace: false,
        stdout: "",
        stderr: "Timed out waiting for spare host verification command.",
      };
    } else {
      const verifyOut = String(verifyRes?.command?.stdout || "");
      const hasMarker = verifyOut.includes("HIVRA_BOOTSTRAP_OK");
      const insideWorkspace = effectiveIsolation === "docker-subnet" ? verifyOut.includes("/workspace") : false;
      const passed =
        verifyRes?.command?.status === "completed" &&
        hasMarker &&
        (effectiveIsolation !== "docker-subnet" || insideWorkspace);
      verification = {
        passed,
        status: verifyRes?.command?.status || "unknown",
        insideContainerWorkspace: insideWorkspace,
        stdout: verifyOut.trim(),
        stderr: String(verifyRes?.command?.stderr || "").trim(),
      };
    }
    if (!verification.passed) {
      warnings.push(
        `Post-hardening smoke command did not succeed: ${verification.stderr || verification.status}`,
      );
    }
  }

  return {
    ok: true,
    host: updatedHost?.host || updatedHost || { id: targetHost.id, name: targetHost.name, platform, arch: targetHost.arch },
    isolation: {
      mode: effectiveIsolation,
      subnetCidr: chosenSubnet,
      egressPolicy,
      workspaceRoot: policyPatch.workspaceRoot || currentSettings.workspaceRoot || effectiveWorkspaceJail,
    },
    hardware: {
      cpuCores: existingCaps.cpuCores ?? null,
      memoryGb: existingCaps.memoryGb ?? null,
      gpu: gpuNormalized,
      dockerAvailable,
      tailnetIp,
    },
    localAi: {
      ollamaModels,
      vllmModels,
      lmStudioModels,
      registeredFleetModels,
    },
    listeningServicesCount: listeningServices.length,
    verification,
    warnings,
  };
}
