import { NextRequest } from "next/server";

jest.mock("@/lib/supabase", () => ({ supabaseAdmin: {} }));
jest.mock("@/lib/ops-events", () => ({
  ...jest.requireActual("@/lib/ops-events"),
  buildOpsEventFingerprint: jest.fn(() => "fp-test"),
  reportOpsEvent: jest.fn(),
}));
jest.mock("@/lib/ops/managed-venice-health", () => ({
  resolveManagedVeniceHealthConfig: jest.fn(() => ({
    minUpstreamBalanceUsd: 25,
    dedupeHours: 2,
  })),
  runCaptureDroughtDetector: jest.fn(),
  probeManagedVeniceUpstream: jest.fn(),
  buildDroughtOpsEvent: jest.fn(),
  buildProbeOpsEvent: jest.fn(),
  wasOpsEventRecentlyReported: jest.fn(),
}));

import { reportOpsEvent } from "@/lib/ops-events";
import {
  buildDroughtOpsEvent,
  buildProbeOpsEvent,
  probeManagedVeniceUpstream,
  runCaptureDroughtDetector,
  wasOpsEventRecentlyReported,
} from "@/lib/ops/managed-venice-health";
import { GET } from "../route";

describe("GET /api/cron/managed-venice-health", () => {
  const prevSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CRON_SECRET = "cron-test-secret";
  });

  afterAll(() => {
    process.env.CRON_SECRET = prevSecret;
  });

  it("runs drought detector and upstream probe concurrently and emits non-deduped events", async () => {
    let droughtStarted = false;
    let probeStartedWhileDroughtPending = false;
    let resolveDrought!: (v: unknown) => void;

    (runCaptureDroughtDetector as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          droughtStarted = true;
          resolveDrought = resolve;
        }),
    );
    (probeManagedVeniceUpstream as jest.Mock).mockImplementation(async () => {
      probeStartedWhileDroughtPending = droughtStarted;
      resolveDrought({
        level: "warn",
        attempts: 10,
        captured: 2,
        captureRatio: 0.2,
        windowStartIso: "2026-12-04T00:00:00Z",
        reason: "low_capture",
      });
      return {
        status: "low_balance",
        httpStatus: 200,
        balanceUsd: 5,
        balanceDiem: 1,
        accessPermitted: true,
        keySource: "env",
        poolSize: 1,
        reason: "below_threshold",
      };
    });
    (buildDroughtOpsEvent as jest.Mock).mockReturnValue({
      source: "cron/managed-venice-health",
      severity: "warn",
      title: "drought",
      message: "drought msg",
      route: "/api/cron/managed-venice-health",
    });
    (buildProbeOpsEvent as jest.Mock).mockReturnValue({
      source: "cron/managed-venice-health",
      severity: "fatal",
      title: "low balance",
      message: "balance msg",
      route: "/api/cron/managed-venice-health",
    });
    (wasOpsEventRecentlyReported as jest.Mock)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    (reportOpsEvent as jest.Mock).mockResolvedValue(undefined);

    const req = new NextRequest("http://localhost/api/cron/managed-venice-health", {
      headers: { authorization: "Bearer cron-test-secret" },
    });
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(probeStartedWhileDroughtPending).toBe(true);
    expect(reportOpsEvent).toHaveBeenCalledTimes(1);
    expect(body.data.events).toEqual([
      { title: "drought", severity: "warn", deduped: true },
      { title: "low balance", severity: "fatal", deduped: false },
    ]);
  });

  it("returns 500 when the drought DB query fails", async () => {
    (runCaptureDroughtDetector as jest.Mock).mockRejectedValue(new Error("db down"));
    (probeManagedVeniceUpstream as jest.Mock).mockResolvedValue({ status: "ok" });

    const req = new NextRequest("http://localhost/api/cron/managed-venice-health", {
      headers: { authorization: "Bearer cron-test-secret" },
    });
    const res = await GET(req);
    expect(res.status).toBe(500);
  });
});
