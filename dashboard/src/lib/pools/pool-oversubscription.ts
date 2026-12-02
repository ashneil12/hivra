import { PLANS, type PlanKey } from "@/lib/subscription/plans";

export type PoolControlMode = "basic" | "advanced";
export type IsolationClass = "kvm" | "gvisor";

export interface IsolationProfile {
  key: IsolationClass;
  label: string;
  minCpu: number;
  minRamMb: number;
  defaultDiskGb: number;
  supportsDockerInDocker: boolean;
  supportsDesktopGui: boolean;
  densityHint: string;
}

export const ISOLATION_PROFILES: Record<IsolationClass, IsolationProfile> = {
  gvisor: {
    key: "gvisor",
    label: "gVisor Sandbox",
    minCpu: 0.25,
    minRamMb: 512,
    defaultDiskGb: 8,
    supportsDockerInDocker: false,
    supportsDesktopGui: false,
    densityHint: "Fast wake · packs 2–4× more CLI agents (Codex, Claude Code, OpenClaw) in your pool",
  },
  kvm: {
    key: "kvm",
    label: "Full KVM VM",
    minCpu: 1,
    minRamMb: 2048,
    defaultDiskGb: 30,
    supportsDockerInDocker: true,
    supportsDesktopGui: true,
    densityHint: "Full Linux kernel, Docker, and GUI desktop isolation (Ubuntu, Omarchy, Windows)",
  },
};

export interface PoolAgentAllocation {
  id: string;
  name: string;
  status: "running" | "sleeping" | "stopped" | "provisioning";
  isolation: IsolationClass;
  cpu: number;
  ramMb: number;
  diskGb: number;
  activeRuntimeMinutes: number;
}

export interface PoolAgentTelemetry extends PoolAgentAllocation {
  countsTowardActiveCompute: boolean;
  runtimeSharePercent: number;
  storageSharePercent: number;
}

export interface PoolTelemetry {
  planKey: PlanKey;
  mode: PoolControlMode;
  appliedOversubscriptionRatio: number;
  maxOversubscriptionRatio: number;
  maxAgents: number;
  agentCount: number;
  activeAgentCount: number;
  sleepingAgentCount: number;
  baseCpu: number;
  baseRamMb: number;
  effectiveCpuCap: number;
  effectiveRamMbCap: number;
  activeCpuUsed: number;
  activeRamMbUsed: number;
  logicalCpuAllocated: number;
  logicalRamMbAllocated: number;
  currentOversubscriptionRatio: number;
  storagePoolGb: number;
  storageUsedGb: number;
  totalActiveRuntimeMinutes: number;
  agents: PoolAgentTelemetry[];
}

/**
 * Resolves the user's pool oversubscription multiplier:
 * - Basic mode: automatically uses the plan's `defaultOversubscription` (2.0x on paid plans)
 *   so users pack agents comfortably without manual tuning.
 * - Advanced mode: user-controlled from 1.0x (dedicated) up to `maxOversubscription` (3.0x),
 *   strictly bounded to the user's own hardware pool.
 */
export function clampOversubscriptionRatio(
  planKey: PlanKey,
  requestedRatio: number | null | undefined,
  mode: PoolControlMode,
): number {
  const plan = PLANS[planKey];
  if (mode === "basic") return plan.defaultOversubscription;
  if (typeof requestedRatio !== "number" || !Number.isFinite(requestedRatio)) {
    return plan.defaultOversubscription;
  }
  const clamped = Math.min(plan.maxOversubscription, Math.max(1.0, requestedRatio));
  return Math.round(clamped * 10) / 10;
}

export function computePoolTelemetry(params: {
  planKey: PlanKey;
  mode: PoolControlMode;
  requestedOversubscription?: number | null;
  agents: PoolAgentAllocation[];
}): PoolTelemetry {
  const plan = PLANS[params.planKey];
  const applied = clampOversubscriptionRatio(params.planKey, params.requestedOversubscription, params.mode);

  let activeAgentCount = 0;
  let sleepingAgentCount = 0;
  let activeCpuUsed = 0;
  let activeRamMbUsed = 0;
  let logicalCpuAllocated = 0;
  let logicalRamMbAllocated = 0;
  let storageUsedGb = 0;
  let totalActiveRuntimeMinutes = 0;

  for (const agent of params.agents) {
    const active = agent.status === "running" || agent.status === "provisioning";
    if (active) {
      activeAgentCount += 1;
      activeCpuUsed += agent.cpu;
      activeRamMbUsed += agent.ramMb;
    } else {
      sleepingAgentCount += 1;
    }
    logicalCpuAllocated += agent.cpu;
    logicalRamMbAllocated += agent.ramMb;
    storageUsedGb += agent.diskGb;
    totalActiveRuntimeMinutes += Math.max(0, agent.activeRuntimeMinutes);
  }

  const cpuRatio = plan.totalCpu > 0 ? activeCpuUsed / plan.totalCpu : 0;
  const ramRatio = plan.totalRam > 0 ? activeRamMbUsed / plan.totalRam : 0;
  const currentOversubscriptionRatio = Math.round(Math.max(1.0, cpuRatio, ramRatio) * 100) / 100;

  const agents: PoolAgentTelemetry[] = params.agents.map((agent) => ({
    ...agent,
    countsTowardActiveCompute: agent.status === "running" || agent.status === "provisioning",
    runtimeSharePercent:
      totalActiveRuntimeMinutes > 0
        ? Math.round((Math.max(0, agent.activeRuntimeMinutes) / totalActiveRuntimeMinutes) * 100)
        : 0,
    storageSharePercent:
      plan.totalStorageGb > 0 ? Math.min(100, Math.round((agent.diskGb / plan.totalStorageGb) * 100)) : 0,
  }));

  return {
    planKey: params.planKey,
    mode: params.mode,
    appliedOversubscriptionRatio: applied,
    maxOversubscriptionRatio: plan.maxOversubscription,
    maxAgents: plan.maxAgents,
    agentCount: params.agents.length,
    activeAgentCount,
    sleepingAgentCount,
    baseCpu: plan.totalCpu,
    baseRamMb: plan.totalRam,
    effectiveCpuCap: Math.round(plan.totalCpu * applied * 100) / 100,
    effectiveRamMbCap: Math.round(plan.totalRam * applied),
    activeCpuUsed: Math.round(activeCpuUsed * 100) / 100,
    activeRamMbUsed,
    logicalCpuAllocated: Math.round(logicalCpuAllocated * 100) / 100,
    logicalRamMbAllocated,
    currentOversubscriptionRatio,
    storagePoolGb: plan.totalStorageGb,
    storageUsedGb: Math.round(storageUsedGb * 10) / 10,
    totalActiveRuntimeMinutes,
    agents,
  };
}

export type PoolLaunchCheck =
  | { allowed: true }
  | { allowed: false; reason: "agent_cap" | "storage_cap" | "cpu_pool_cap" | "ram_pool_cap" };

/**
 * Checks whether a candidate agent fits inside the user's pool.
 * Storage GB is strictly enforced (never oversubscribed); CPU and RAM are
 * bounded by the user's applied oversubscription cap.
 */
export function canLaunchInPool(
  telemetry: PoolTelemetry,
  candidate: { cpu: number; ramMb: number; diskGb: number },
): PoolLaunchCheck {
  if (telemetry.agentCount >= telemetry.maxAgents) {
    return { allowed: false, reason: "agent_cap" };
  }
  if (telemetry.storagePoolGb > 0 && telemetry.storageUsedGb + candidate.diskGb > telemetry.storagePoolGb) {
    return { allowed: false, reason: "storage_cap" };
  }
  if (telemetry.activeCpuUsed + candidate.cpu > telemetry.effectiveCpuCap) {
    return { allowed: false, reason: "cpu_pool_cap" };
  }
  if (telemetry.activeRamMbUsed + candidate.ramMb > telemetry.effectiveRamMbCap) {
    return { allowed: false, reason: "ram_pool_cap" };
  }
  return { allowed: true };
}
