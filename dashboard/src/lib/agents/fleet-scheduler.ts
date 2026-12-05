export const GB_PER_AGENT_SLOT = 2;
export const MAX_AGENT_SLOTS_PER_HOST = 6;
export const QUIET_CPU_THRESHOLD_PCT = 40;
export const DEFAULT_BATTERY_FLOOR_PCT = 25;

export interface FleetHostCandidate {
  id: string;
  name: string;
  online: boolean;
  allowAgents: boolean;
  freeMemoryGb: number;
  runningAgents: number;
  cpuPercent: number;
  onAcPower: boolean | null;
  batteryPercent: number | null;
  gpuVramGb?: number | null;
  loadedModels?: string[];
}

export interface AgentTaskPlacementRequest {
  requireQuietCpu?: boolean;
  requiredRamGb?: number;
  requiredVramGb?: number;
  preferredModel?: string | null;
  batteryFloorPercent?: number;
}

export interface HostPlacementDecision {
  selectedHostId: string | null;
  ranked: Array<{ hostId: string; score: number }>;
  rejected: Array<{ hostId: string; reason: string }>;
}

export function selectHostForAgentTask(
  hosts: readonly FleetHostCandidate[],
  request: AgentTaskPlacementRequest = {},
): HostPlacementDecision {
  const rawRam = request.requiredRamGb;
  const neededRam = typeof rawRam === "number" && Number.isFinite(rawRam) && rawRam > 0
    ? Math.max(GB_PER_AGENT_SLOT, rawRam)
    : GB_PER_AGENT_SLOT;
  const rawVram = request.requiredVramGb;
  const neededVram = typeof rawVram === "number" && Number.isFinite(rawVram) && rawVram > 0 ? rawVram : 0;
  const rawFloor = request.batteryFloorPercent;
  const batteryFloor = typeof rawFloor === "number" && Number.isFinite(rawFloor) && rawFloor >= 0 && rawFloor <= 100
    ? rawFloor
    : DEFAULT_BATTERY_FLOOR_PCT;
  const preferredModel = request.preferredModel?.trim().toLowerCase() || null;

  const ranked: Array<{ hostId: string; score: number }> = [];
  const rejected: Array<{ hostId: string; reason: string }> = [];

  for (const host of hosts) {
    if (!host.online) {
      rejected.push({ hostId: host.id, reason: "Host is offline." });
      continue;
    }
    if (!host.allowAgents) {
      rejected.push({ hostId: host.id, reason: "Agent execution is paused on this host." });
      continue;
    }
    if (
      !Number.isFinite(host.freeMemoryGb) || host.freeMemoryGb < 0 ||
      !Number.isFinite(host.cpuPercent) || host.cpuPercent < 0 || host.cpuPercent > 100 ||
      !Number.isFinite(host.runningAgents) || host.runningAgents < 0
    ) {
      rejected.push({ hostId: host.id, reason: "Host reported invalid telemetry metrics." });
      continue;
    }
    if (host.runningAgents >= MAX_AGENT_SLOTS_PER_HOST) {
      rejected.push({ hostId: host.id, reason: "Host reached max concurrent agent slots." });
      continue;
    }
    if (host.freeMemoryGb < neededRam) {
      rejected.push({ hostId: host.id, reason: `Insufficient free RAM (${host.freeMemoryGb} GB < ${neededRam} GB).` });
      continue;
    }
    if (request.requireQuietCpu && host.cpuPercent >= QUIET_CPU_THRESHOLD_PCT) {
      rejected.push({ hostId: host.id, reason: `CPU too busy for quiet-window task (${host.cpuPercent}% >= ${QUIET_CPU_THRESHOLD_PCT}%).` });
      continue;
    }
    if (host.onAcPower === false) {
      if (typeof host.batteryPercent !== "number" || !Number.isFinite(host.batteryPercent) || host.batteryPercent < batteryFloor) {
        rejected.push({ hostId: host.id, reason: `On battery below ${batteryFloor}% (${host.batteryPercent ?? "unknown"}%).` });
        continue;
      }
    }
    const vram = typeof host.gpuVramGb === "number" && Number.isFinite(host.gpuVramGb) && host.gpuVramGb > 0 ? host.gpuVramGb : 0;
    if (neededVram > 0 && vram < neededVram) {
      rejected.push({ hostId: host.id, reason: `Insufficient GPU VRAM (need ${neededVram} GB).` });
      continue;
    }

    let score = 100 - host.cpuPercent + Math.min(host.freeMemoryGb, 512) * 2 - host.runningAgents * 15;
    if (host.onAcPower === true) score += 20;
    if (preferredModel && (host.loadedModels ?? []).some((m) => m.trim().toLowerCase() === preferredModel)) {
      score += 50;
    }
    ranked.push({ hostId: host.id, score: Math.round(score) });
  }

  ranked.sort((a, b) => b.score - a.score);
  return {
    selectedHostId: ranked[0]?.hostId ?? null,
    ranked,
    rejected,
  };
}
