import { NextRequest } from "next/server";

jest.mock("@/lib/bearer-auth", () => ({ verifyBearerHeader: jest.fn(() => true) }));
jest.mock("@/lib/ops-events", () => ({ reportOpsEvent: jest.fn() }));
jest.mock("@/lib/recovery/hetzner-orphan-detection", () => ({ runHetznerOrphanSweep: jest.fn() }));

import { reportOpsEvent } from "@/lib/ops-events";
import { runHetznerOrphanSweep } from "@/lib/recovery/hetzner-orphan-detection";
import { GET } from "../route";

describe("GET /api/cron/detect-hetzner-orphans", () => {
  const prevSecret = process.env.CRON_SECRET;
  const prevEnabled = process.env.HETZNER_ORPHAN_SWEEP_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = "test";
    process.env.HETZNER_ORPHAN_SWEEP_ENABLED = "true";
  });

  afterAll(() => {
    process.env.CRON_SECRET = prevSecret;
    process.env.HETZNER_ORPHAN_SWEEP_ENABLED = prevEnabled;
  });

  it("emits multi-batch orphan alerts concurrently with batch labels", async () => {
    const orphans = Array.from({ length: 30 }, (_, i) => ({
      serverId: i + 1,
      ageHours: 5,
      reason: "no_row",
      instanceId: null,
    }));
    (runHetznerOrphanSweep as jest.Mock).mockResolvedValue({
      serversScanned: 30,
      liveServers: 0,
      youngServers: 0,
      orphans,
    });
    (reportOpsEvent as jest.Mock).mockResolvedValue(undefined);

    const req = new NextRequest("http://localhost/api/cron/detect-hetzner-orphans");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(reportOpsEvent).toHaveBeenCalledTimes(2);
    expect((reportOpsEvent as jest.Mock).mock.calls[0][0].title).toContain("(batch 1 of 2)");
    expect((reportOpsEvent as jest.Mock).mock.calls[1][0].title).toContain("(batch 2 of 2)");
  });
});
