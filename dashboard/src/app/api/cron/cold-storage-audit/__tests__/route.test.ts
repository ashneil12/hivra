import { NextRequest } from "next/server";

const mockFrom = jest.fn();
const mockVerifyArchiveIntegrity = jest.fn();
const mockReportOpsEvent = jest.fn().mockResolvedValue(undefined);

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: (...args: unknown[]) => mockFrom(...args) },
}));
jest.mock("@/lib/services/cold-storage-service", () => ({
  verifyArchiveIntegrity: (...args: unknown[]) => mockVerifyArchiveIntegrity(...args),
}));
jest.mock("@/lib/ops-events", () => ({
  reportOpsEvent: (...args: unknown[]) => mockReportOpsEvent(...args),
}));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import { GET } from "../route";

const ORIGINAL_ENV = process.env;

function request(secret = "expected-secret") {
  return new NextRequest("http://localhost/api/cron/cold-storage-audit", {
    headers: { authorization: `Bearer ${secret}` },
  });
}

function stageAuditRows(rows: Array<{ id: string }>) {
  let call = 0;
  mockFrom.mockImplementation(() => {
    call += 1;
    if (call === 1) {
      const countChain = {
        select: () => countChain,
        in: () => countChain,
        not: () => countChain,
        is: () => Promise.resolve({ count: rows.length, error: null }),
      };
      return countChain;
    }
    const sampleChain = {
      select: () => sampleChain,
      in: () => sampleChain,
      not: () => sampleChain,
      is: () => sampleChain,
      order: () => sampleChain,
      range: () => Promise.resolve({ data: rows, error: null }),
    };
    return sampleChain;
  });
}

describe("GET /api/cron/cold-storage-audit", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...ORIGINAL_ENV,
      CRON_SECRET: "expected-secret",
      COLD_STORAGE_AUDIT_HOST: "fixturenode19",
      COLD_STORAGE_AUDIT_SAMPLE_PCT: "1",
    };
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it("rejects unauthorized calls", async () => {
    const res = await GET(request("wrong"));
    expect(res.status).toBe(401);
    expect(mockVerifyArchiveIntegrity).not.toHaveBeenCalled();
  });

  it("fails closed when COLD_STORAGE_AUDIT_HOST is not configured", async () => {
    delete process.env.COLD_STORAGE_AUDIT_HOST;
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(mockVerifyArchiveIntegrity).not.toHaveBeenCalled();
  });

  it("audits sampled archives with bounded concurrency, isolates per-instance errors, and preserves order", async () => {
    const rows = [
      { id: "inst-1" },
      { id: "inst-2" },
      { id: "inst-3" },
      { id: "inst-4" },
      { id: "inst-5" },
    ];
    stageAuditRows(rows);

    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    const gate: Array<() => void> = [];

    mockVerifyArchiveIntegrity.mockImplementation(async (_db: unknown, instanceId: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started += 1;
      if (started <= 4) {
        await new Promise<void>((resolve) => {
          gate.push(resolve);
          if (gate.length === 4) {
            // Release in reverse order to confirm deterministic perInstance ordering.
            for (const fn of [...gate].reverse()) fn();
          }
        });
      }
      inFlight -= 1;

      if (instanceId === "inst-2") {
        throw new Error("ssh connection reset");
      }
      if (instanceId === "inst-4") {
        return { ok: false, reason: "checksum_mismatch", message: "sha256 differed" };
      }
      return { ok: true };
    });

    const res = await GET(request());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(body.data.ok).toBe(false);
    expect(body.data.succeeded).toBe(3);
    expect(body.data.failed).toBe(2);
    expect(body.data.perInstance).toEqual([
      { id: "inst-1", ok: true },
      { id: "inst-2", ok: false, reason: "exception", message: "ssh connection reset" },
      { id: "inst-3", ok: true },
      { id: "inst-4", ok: false, reason: "checksum_mismatch", message: "sha256 differed" },
      { id: "inst-5", ok: true },
    ]);
    expect(mockReportOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "cron.cold_storage_audit_failed",
        severity: "error",
        metadata: expect.objectContaining({
          succeeded: 3,
          failed: 2,
          failed_instances: [
            { id: "inst-2", reason: "exception" },
            { id: "inst-4", reason: "checksum_mismatch" },
          ],
        }),
      }),
    );
  });
});
