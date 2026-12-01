import {
  ISOLATION_PROFILES,
  canLaunchInPool,
  clampOversubscriptionRatio,
  computePoolTelemetry,
  type PoolAgentAllocation,
} from "../pool-oversubscription";

describe("pool-oversubscription", () => {
  it("defaults Basic mode to 2.0x automatic oversubscription and clamps Advanced mode to 1.0x–3.0x", () => {
    expect(clampOversubscriptionRatio("free", 3.0, "basic")).toBe(1.0);
    expect(clampOversubscriptionRatio("operator", 1.0, "basic")).toBe(2.0);
    expect(clampOversubscriptionRatio("fleet", 3.0, "basic")).toBe(2.0);
    expect(clampOversubscriptionRatio("operator", 1.0, "advanced")).toBe(1.0);
    expect(clampOversubscriptionRatio("operator", 2.5, "advanced")).toBe(2.5);
    expect(clampOversubscriptionRatio("command", 5.0, "advanced")).toBe(3.0);
    expect(clampOversubscriptionRatio("command", 0.2, "advanced")).toBe(1.0);
  });

  it("releases active CPU/RAM for sleeping agents while enforcing strict SSD storage caps", () => {
    const agents: PoolAgentAllocation[] = [
      { id: "a1", name: "Codex", status: "running", isolation: "gvisor", cpu: 1, ramMb: 2048, diskGb: 10, activeRuntimeMinutes: 90 },
      { id: "a2", name: "Research", status: "running", isolation: "gvisor", cpu: 1, ramMb: 2048, diskGb: 10, activeRuntimeMinutes: 30 },
      { id: "a3", name: "IdleBot", status: "sleeping", isolation: "gvisor", cpu: 1, ramMb: 2048, diskGb: 15, activeRuntimeMinutes: 0 },
    ];

    const telemetry = computePoolTelemetry({
      planKey: "operator", // 2 vCPU, 4 GB, 40 GB SSD, max 8 agents, default 2x
      mode: "basic",
      agents,
    });

    expect(telemetry.activeAgentCount).toBe(2);
    expect(telemetry.sleepingAgentCount).toBe(1);
    expect(telemetry.activeCpuUsed).toBe(2);
    expect(telemetry.logicalCpuAllocated).toBe(3);
    expect(telemetry.effectiveCpuCap).toBe(4); // 2 * 2.0x
    expect(telemetry.storageUsedGb).toBe(35);
    expect(telemetry.storagePoolGb).toBe(40);
    expect(telemetry.agents[0].runtimeSharePercent).toBe(75);
    expect(telemetry.agents[1].runtimeSharePercent).toBe(25);

    // 5 GB gVisor agent fits inside remaining 5 GB SSD and 2.0x CPU/RAM cap
    expect(canLaunchInPool(telemetry, { cpu: 0.5, ramMb: 512, diskGb: 5 })).toEqual({ allowed: true });

    // 10 GB agent rejected by strict storage cap (storage is never oversubscribed)
    expect(canLaunchInPool(telemetry, { cpu: 0.5, ramMb: 512, diskGb: 10 })).toEqual({
      allowed: false,
      reason: "storage_cap",
    });
  });

  it("distinguishes gVisor and KVM capabilities cleanly", () => {
    expect(ISOLATION_PROFILES.gvisor.supportsDockerInDocker).toBe(false);
    expect(ISOLATION_PROFILES.gvisor.supportsDesktopGui).toBe(false);
    expect(ISOLATION_PROFILES.kvm.supportsDockerInDocker).toBe(true);
    expect(ISOLATION_PROFILES.kvm.supportsDesktopGui).toBe(true);
  });
});
