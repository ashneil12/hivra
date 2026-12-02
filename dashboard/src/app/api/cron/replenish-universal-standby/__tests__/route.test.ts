import { NextRequest } from "next/server";

const mockReadUniversalStandbySlots = jest.fn();

jest.mock("@/lib/hivra/universal-standby-store", () => {
  const actual = jest.requireActual("@/lib/hivra/universal-standby-store");
  return {
    ...actual,
    readUniversalStandbySlots: (...args: unknown[]) => mockReadUniversalStandbySlots(...args),
  };
});

import { POST } from "../route";

describe("POST /api/cron/replenish-universal-standby", () => {
  const ORIG_CRON = process.env.CRON_SECRET;
  const ORIG_ENABLED = process.env.HIVRA_UNIVERSAL_STANDBY_ENABLED;
  const ORIG_HOSTS = process.env.HIVRA_UNIVERSAL_STANDBY_HOSTS;
  const ORIG_SHA = process.env.HIVRA_UNIVERSAL_BASE_IMAGE_SHA256;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = "cron-test-secret-value";
    delete process.env.HIVRA_UNIVERSAL_STANDBY_ENABLED;
    delete process.env.HIVRA_UNIVERSAL_STANDBY_HOSTS;
    delete process.env.HIVRA_UNIVERSAL_BASE_IMAGE_SHA256;
  });

  afterAll(() => {
    if (ORIG_CRON === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = ORIG_CRON;
    if (ORIG_ENABLED === undefined) delete process.env.HIVRA_UNIVERSAL_STANDBY_ENABLED; else process.env.HIVRA_UNIVERSAL_STANDBY_ENABLED = ORIG_ENABLED;
    if (ORIG_HOSTS === undefined) delete process.env.HIVRA_UNIVERSAL_STANDBY_HOSTS; else process.env.HIVRA_UNIVERSAL_STANDBY_HOSTS = ORIG_HOSTS;
    if (ORIG_SHA === undefined) delete process.env.HIVRA_UNIVERSAL_BASE_IMAGE_SHA256; else process.env.HIVRA_UNIVERSAL_BASE_IMAGE_SHA256 = ORIG_SHA;
  });

  it("rejects unauthorized requests", async () => {
    const req = new NextRequest("https://example.test/api/cron/replenish-universal-standby", {
      method: "POST",
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("returns disabled no-op when HIVRA_UNIVERSAL_STANDBY_ENABLED is not 1", async () => {
    const req = new NextRequest("https://example.test/api/cron/replenish-universal-standby", {
      method: "POST",
      headers: { authorization: "Bearer cron-test-secret-value" },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.enabled).toBe(false);
    expect(mockReadUniversalStandbySlots).not.toHaveBeenCalled();
  });

  it("computes per-host pool deficit when enabled", async () => {
    process.env.HIVRA_UNIVERSAL_STANDBY_ENABLED = "1";
    process.env.HIVRA_UNIVERSAL_STANDBY_HOSTS = "host-a.example.test";
    process.env.HIVRA_UNIVERSAL_BASE_IMAGE_SHA256 = "a".repeat(64);
    mockReadUniversalStandbySlots
      .mockResolvedValueOnce([{ id: "slot-1", status: "ready" }])
      .mockResolvedValueOnce([]);

    const req = new NextRequest("https://example.test/api/cron/replenish-universal-standby", {
      method: "POST",
      headers: { authorization: "Bearer cron-test-secret-value" },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.enabled).toBe(true);
    expect(json.data.hosts).toEqual([
      {
        host: "host-a.example.test",
        readyCount: 1,
        stagingCount: 0,
        targetMin: 2,
        deficit: 1,
        baseImageConfigured: true,
      },
    ]);
  });
});
