import { NextRequest } from "next/server";

import { GET } from "../route";
import { recordCronHeartbeat } from "@/lib/cron-heartbeat";
import { runSleepIdleSweep } from "@/lib/hivra/sleep-idle-sweep";
import { runManagedGvisorIdlePilot } from "@/lib/hivra/gvisor-computer-service";
import { runIdleRamReclaimSweep } from "@/lib/hivra/idle-ram-reclaim-sweep";

jest.mock("@/lib/hivra/sleep-idle-sweep", () => ({ runSleepIdleSweep: jest.fn() }));
jest.mock("@/lib/hivra/gvisor-computer-service", () => ({ runManagedGvisorIdlePilot: jest.fn() }));
jest.mock("@/lib/hivra/idle-ram-reclaim-sweep", () => ({ runIdleRamReclaimSweep: jest.fn() }));
jest.mock("@/lib/cron-heartbeat", () => ({ recordCronHeartbeat: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

const disabledReclaimSummary = {
  enabled: false,
  attempted: 0,
  reclaimed: 0,
  skipped: 0,
  failed: 0,
  beforePssKibTotal: 0,
};

const summary = (over: Record<string, unknown> = {}) => ({
  mode: "canary",
  skipped: false,
  nap: { candidates: 1, attempted: 1, slept: 1 },
  timedOut: false,
  errors: 0,
  ...over,
});

function req(authorization?: string) {
  return new NextRequest("https://example/api/cron/sleep-idle-agents", {
    headers: authorization ? { authorization } : {},
  });
}

describe("GET /api/cron/sleep-idle-agents", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, CRON_SECRET: "cron-secret" };
    (runSleepIdleSweep as jest.Mock).mockResolvedValue(summary());
    (runManagedGvisorIdlePilot as jest.Mock).mockResolvedValue("disabled");
    (runIdleRamReclaimSweep as jest.Mock).mockResolvedValue(disabledReclaimSummary);
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it("refuses to run when the cron secret is not configured", async () => {
    delete process.env.CRON_SECRET;
    const response = await GET(req("Bearer anything"));
    expect(response.status).toBe(500);
    expect(runSleepIdleSweep).not.toHaveBeenCalled();
    expect(runManagedGvisorIdlePilot).not.toHaveBeenCalled();
  });

  it.each([undefined, "Bearer wrong", "cron-secret", "Basic cron-secret"])("rejects authorization %p", async (header) => {
    const response = await GET(req(header));
    expect(response.status).toBe(401);
    expect(runSleepIdleSweep).not.toHaveBeenCalled();
    expect(runManagedGvisorIdlePilot).not.toHaveBeenCalled();
    expect(recordCronHeartbeat).not.toHaveBeenCalled();
  });

  it("runs the sweep, returns its summary and stamps the heartbeat", async () => {
    const response = await GET(req("Bearer cron-secret"));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ mode: "canary", nap: { slept: 1 } });
    expect(recordCronHeartbeat).toHaveBeenCalledWith("sleep-idle-agents");
  });

  it("touches nothing, heartbeat included, when the sweep is skipped", async () => {
    (runSleepIdleSweep as jest.Mock).mockResolvedValue(summary({ mode: "off", skipped: true, reason: "sleep_mode_off" }));
    const response = await GET(req("Bearer cron-secret"));
    expect(response.status).toBe(200);
    expect(recordCronHeartbeat).not.toHaveBeenCalled();
  });

  it("does not stamp the heartbeat when the run had errors", async () => {
    (runSleepIdleSweep as jest.Mock).mockResolvedValue(summary({ errors: 1 }));
    await GET(req("Bearer cron-secret"));
    expect(recordCronHeartbeat).not.toHaveBeenCalled();
  });

  it("returns 500 when the sweep throws", async () => {
    (runSleepIdleSweep as jest.Mock).mockRejectedValue(new Error("boom"));
    const response = await GET(req("Bearer cron-secret"));
    expect(response.status).toBe(500);
  });

  it("reports an opt-in gVisor result without changing the Proxmox sweep", async () => {
    (runManagedGvisorIdlePilot as jest.Mock).mockResolvedValueOnce("stopped");
    const response = await GET(req("Bearer cron-secret"));
    expect((await response.json()).data).toMatchObject({
      gvisorPilot: "stopped",
      nap: { slept: 1 },
      reclaimSummary: disabledReclaimSummary,
    });
    expect(recordCronHeartbeat).toHaveBeenCalledWith("sleep-idle-agents");
  });

  it("attaches reclaimSummary after the sleep sweep finishes", async () => {
    const order: string[] = [];
    (runSleepIdleSweep as jest.Mock).mockImplementationOnce(async () => {
      order.push("sleep");
      return summary();
    });
    const enabledSummary = {
      enabled: true,
      attempted: 2,
      reclaimed: 2,
      skipped: 1,
      failed: 0,
      beforePssKibTotal: 900_000,
    };
    (runIdleRamReclaimSweep as jest.Mock).mockImplementationOnce(async () => {
      order.push("reclaim");
      return enabledSummary;
    });

    const response = await GET(req("Bearer cron-secret"));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      mode: "canary",
      reclaimSummary: enabledSummary,
    });
    expect(order).toEqual(["sleep", "reclaim"]);
    expect(recordCronHeartbeat).toHaveBeenCalledWith("sleep-idle-agents");
  });

  it("isolates idle RAM reclaim errors so the sleep cron still succeeds and records heartbeat", async () => {
    process.env.HIVRA_IDLE_RAM_RECLAIM_ENABLED = "1";
    (runIdleRamReclaimSweep as jest.Mock).mockRejectedValueOnce(new Error("reclaim exploded"));

    const response = await GET(req("Bearer cron-secret"));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      mode: "canary",
      reclaimSummary: {
        enabled: true,
        attempted: 0,
        reclaimed: 0,
        skipped: 0,
        failed: 1,
        beforePssKibTotal: 0,
      },
    });
    expect(recordCronHeartbeat).toHaveBeenCalledWith("sleep-idle-agents");
  });
});
