/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock("@/lib/services/cold-storage-service", () => ({ purgeArchive: jest.fn() }));
jest.mock("@/lib/billing/paid-entitlement-guard", () => ({ hasAnyPaidEntitlement: jest.fn() }));
jest.mock("@/lib/ops-events", () => ({ reportOpsEvent: jest.fn() }));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { supabaseAdmin } from "@/lib/supabase";
import { purgeArchive } from "@/lib/services/cold-storage-service";
import { reportOpsEvent } from "@/lib/ops-events";
import { GET } from "../route";

const SECRET = "cold-retention-secret";

function buildSelectChain(data: unknown[]) {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "neq", "is", "lt"]) {
    chain[m] = jest.fn(() => chain);
  }
  chain.limit = jest.fn(async () => ({ data, error: null }));
  return chain;
}

describe("cold-retention-sweep cron route", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    jest.resetAllMocks();
    process.env.CRON_SECRET = SECRET;
    process.env.COLD_STORAGE_RETENTION_ENABLED = "true";
    process.env.COLD_STORAGE_PURGE_HOST = "fixture-purge-host";
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it("purges due archives with bounded per-host concurrency (2), preserves deterministic order, and isolates errors", async () => {
    const dueRows = [
      { id: "inst-1", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "inst-2", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "inst-3", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "inst-4", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
    ];

    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain(dueRows));

    let active = 0;
    let peak = 0;
    jest.mocked(purgeArchive).mockImplementation(async (_db, id) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, id === "inst-1" ? 30 : 10));
      active -= 1;
      if (id === "inst-2") {
        throw new Error("ssh timeout");
      }
      if (id === "inst-3") {
        return { ok: false, reason: "host_script_failed", message: "permission denied", instanceId: id };
      }
      return { ok: true, trashUri: `trash/${id}`, instanceId: id, purgedAt: "2026-03-02T00:00:00.000Z" };
    });

    const req = new NextRequest("https://canary.hermesos.cloud/api/cron/cold-retention-sweep", {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(peak).toBe(2);
    expect(body.ok).toBe(false);
    expect(body.purge).toEqual({ candidates: 4, purged: 2, failed: 2 });
    expect(body.perInstance).toEqual([
      { id: "inst-1", ok: true },
      { id: "inst-2", ok: false, reason: "ssh timeout" },
      { id: "inst-3", ok: false, reason: "host_script_failed" },
      { id: "inst-4", ok: true },
    ]);
    expect(reportOpsEvent).toHaveBeenCalledTimes(1);
  });
});
