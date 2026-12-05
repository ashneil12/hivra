import { selectHostForAgentTask } from "../fleet-scheduler";

describe("selectHostForAgentTask", () => {
  it("rejects low-battery unplugged laptops and prefers plugged-in hosts with matching local model", () => {
    const decision = selectHostForAgentTask(
      [
        {
          id: "laptop-low-batt",
          name: "macbook",
          online: true,
          allowAgents: true,
          freeMemoryGb: 16,
          runningAgents: 0,
          cpuPercent: 10,
          onAcPower: false,
          batteryPercent: 18,
          gpuVramGb: 16,
          loadedModels: ["qwen2.5-coder:32b"],
        },
        {
          id: "studio-ac",
          name: "mac-studio",
          online: true,
          allowAgents: true,
          freeMemoryGb: 32,
          runningAgents: 1,
          cpuPercent: 20,
          onAcPower: true,
          batteryPercent: null,
          gpuVramGb: 64,
          loadedModels: ["qwen2.5-coder:32b"],
        },
        {
          id: "busy-box",
          name: "busy-server",
          online: true,
          allowAgents: true,
          freeMemoryGb: 32,
          runningAgents: 0,
          cpuPercent: 75,
          onAcPower: true,
          batteryPercent: null,
          gpuVramGb: 0,
          loadedModels: [],
        },
      ],
      { requireQuietCpu: true, requiredVramGb: 16, preferredModel: "qwen2.5-coder:32b" },
    );

    expect(decision.selectedHostId).toBe("studio-ac");
    expect(decision.rejected.map((r) => r.hostId)).toEqual(["laptop-low-batt", "busy-box"]);

    const nanDecision = selectHostForAgentTask(
      [
        {
          id: "corrupt-host",
          name: "bad",
          online: true,
          allowAgents: true,
          freeMemoryGb: Number.NaN,
          runningAgents: 0,
          cpuPercent: 10,
          onAcPower: true,
          batteryPercent: null,
        },
      ],
      { requiredRamGb: Number.NaN },
    );
    expect(nanDecision.selectedHostId).toBeNull();
    expect(nanDecision.rejected[0]?.hostId).toBe("corrupt-host");
  });
});
