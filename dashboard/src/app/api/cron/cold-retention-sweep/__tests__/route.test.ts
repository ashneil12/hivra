/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock("@/lib/services/cold-storage-service", () => ({ purgeArchive: jest.fn() }));
jest.mock("@/lib/billing/paid-entitlement-guard", () => ({ hasAnyPaidEntitlement: jest.fn() }));
jest.mock("@/lib/ops-events", () => ({ reportOpsEvent: jest.fn() }));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { supabaseAdmin } from "@/lib/supabase";
import { purgeArchive } from "@/lib/services/cold-storage-service";
import { hasAnyPaidEntitlement } from "@/lib/billing/paid-entitlement-guard";
import { reportOpsEvent } from "@/lib/ops-events";
import { log } from "@/lib/logger";
import { GET } from "../route";

const SECRET = "cold-retention-secret";
const TEST_URL = "http://localhost:3000/api/cron/cold-retention-sweep";

function buildSelectChain(data: unknown[], error: unknown = null) {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "neq", "is", "lt", "order"]) {
    chain[m] = jest.fn(() => chain);
  }
  chain.range = jest.fn(async () => ({ data, error }));
  chain.limit = jest.fn(async () => ({ data, error }));
  return chain;
}

type MutationRecord = {
  id: string;
  payload: Record<string, unknown>;
  eqCalls: Array<[string, unknown]>;
  neqCalls: Array<[string, unknown]>;
  isCalls: Array<[string, unknown]>;
};

type MutationOutcome =
  | { data?: { id: string } | null; error?: { name?: string; code?: string; message: string } | null }
  | { throwError: Error };

function buildIdRoutedUpdateChain(
  outcomesById: Record<string, MutationOutcome>,
  recorded: MutationRecord[],
) {
  let payload: Record<string, unknown> = {};
  const eqCalls: Array<[string, unknown]> = [];
  const neqCalls: Array<[string, unknown]> = [];
  const isCalls: Array<[string, unknown]> = [];
  const chain: Record<string, unknown> = {};
  chain.update = jest.fn((p: Record<string, unknown>) => {
    payload = p;
    return chain;
  });
  chain.eq = jest.fn((col: string, val: unknown) => {
    eqCalls.push([col, val]);
    return chain;
  });
  chain.neq = jest.fn((col: string, val: unknown) => {
    neqCalls.push([col, val]);
    return chain;
  });
  chain.is = jest.fn((col: string, val: unknown) => {
    isCalls.push([col, val]);
    return chain;
  });
  chain.select = jest.fn(() => chain);
  chain.maybeSingle = jest.fn(async () => {
    const idEntry = eqCalls.find(([col]) => col === "id");
    const id = typeof idEntry?.[1] === "string" ? idEntry[1] : "";
    recorded.push({ id, payload, eqCalls, neqCalls, isCalls });
    const outcome = outcomesById[id];
    if (outcome && "throwError" in outcome) {
      throw outcome.throwError;
    }
    if (outcome) {
      return { data: outcome.data ?? null, error: outcome.error ?? null };
    }
    return { data: { id }, error: null };
  });
  return chain;
}

describe("cold-retention-sweep cron route", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    jest.resetAllMocks();
    process.env.CRON_SECRET = SECRET;
    process.env.COLD_STORAGE_RETENTION_ENABLED = "true";
    process.env.COLD_STORAGE_PURGE_HOST = "fixture-purge-host";
    delete process.env.COLD_STORAGE_AUDIT_HOST;
    delete process.env.COLD_STORAGE_RETENTION_BATCH_SIZE;
    delete process.env.COLD_STORAGE_RETENTION_GRACE_DAYS;
  });

  afterAll(() => {
    process.env = origEnv;
  });

  it("purges due archives with bounded per-host concurrency (2), preserves deterministic order, and scrubs thrown error messages", async () => {
    const dueRows = [
      { id: "inst-1", user_id: "user-1", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "inst-2", user_id: "user-2", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "inst-3", user_id: "user-3", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "inst-4", user_id: "user-4", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
    ];

    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain(dueRows));

    jest.mocked(hasAnyPaidEntitlement).mockResolvedValue(false);

    let active = 0;
    let peak = 0;
    jest.mocked(purgeArchive).mockImplementation(async (_db, id) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, id === "inst-1" ? 30 : 10));
      active -= 1;
      if (id === "inst-2") {
        throw new Error("ssh secret-host.internal timeout");
      }
      if (id === "inst-3") {
        return { ok: false, reason: "host_script_failed", message: "raw stderr secret", instanceId: id };
      }
      return { ok: true, trashUri: `trash/${id}`, instanceId: id, purgedAt: "2026-03-02T00:00:00.000Z" };
    });

    const req = new NextRequest(TEST_URL, {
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
      { id: "inst-2", ok: false, reason: "purge_archive_threw" },
      { id: "inst-3", ok: false, reason: "host_script_failed" },
      { id: "inst-4", ok: true },
    ]);
    expect(reportOpsEvent).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      "purge failed",
      expect.not.objectContaining({ message: expect.anything() }),
    );
  });

  it("marks free and paid candidates concurrently in Pass A, deduplicates paid-entitlement checks across tiers, and enforces at least graceDays notice window", async () => {
    const freeRows = [
      { id: "free-1", user_id: "user-shared", archived_at: "2025-10-01T00:00:00.000Z" },
    ];
    const paidRows = [
      { id: "paid-1", user_id: "user-shared", archived_at: "2025-10-01T00:00:00.000Z" },
      { id: "paid-2", user_id: "user-shared", archived_at: "2025-10-02T00:00:00.000Z" },
      { id: "paid-3", user_id: "user-active", archived_at: "2025-10-03T00:00:00.000Z" },
    ];

    const freeSelect = buildSelectChain(freeRows);
    const paidSelect = buildSelectChain(paidRows);
    const mutations: MutationRecord[] = [];
    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(freeSelect)
      .mockReturnValueOnce(paidSelect)
      .mockReturnValueOnce(buildIdRoutedUpdateChain({}, mutations))
      .mockReturnValueOnce(buildIdRoutedUpdateChain({}, mutations))
      .mockReturnValueOnce(buildIdRoutedUpdateChain({}, mutations))
      .mockReturnValueOnce(buildSelectChain([]));

    jest.mocked(hasAnyPaidEntitlement).mockImplementation(async (userId) => userId === "user-active");

    const beforeMs = Date.now();
    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(freeSelect.select).toHaveBeenCalledWith(expect.stringContaining("user_id"));
    expect(freeSelect.order).toHaveBeenCalledWith("archived_at", { ascending: true });
    expect(freeSelect.order).toHaveBeenCalledWith("id", { ascending: true });
    expect(body.marked).toEqual({ free_marked: 1, paid_marked: 2, failed: 0 });
    expect(mutations.map((m) => m.id).sort()).toEqual(["free-1", "paid-1", "paid-2"]);

    const minGraceMs = beforeMs + 7 * 86400_000 - 5_000;
    for (const m of mutations) {
      expect(m.payload).toEqual(
        expect.objectContaining({ status: "stopped", lifecycle_state: "pending_deletion" }),
      );
      expect(Date.parse(String(m.payload.scheduled_deletion_at))).toBeGreaterThanOrEqual(minGraceMs);
      expect(m.eqCalls).toContainEqual(["lifecycle_state", "cold_archived"]);
      expect(m.isCalls).toContainEqual(["lifecycle_substate", null]);
      expect(m.isCalls).toContainEqual(["scheduled_deletion_at", null]);
      expect(m.isCalls).toContainEqual(["deleted_at", null]);
      if (m.id === "free-1") {
        expect(m.eqCalls).toContainEqual(["resource_tier", "credit_base"]);
      } else {
        expect(m.neqCalls).toContainEqual(["resource_tier", "credit_base"]);
        expect(m.eqCalls).toContainEqual(["entitlement_state", "suspended"]);
      }
    }

    expect(hasAnyPaidEntitlement).toHaveBeenCalledTimes(2);
    expect(hasAnyPaidEntitlement).toHaveBeenCalledWith("user-shared", { throwOnError: true });
    expect(hasAnyPaidEntitlement).toHaveBeenCalledWith("user-active", { throwOnError: true });
  });

  it("skips old credit_base archives for active paid users, paginates past batchSize paid rows without starving unpaid archives, and fails closed on entitlement errors", async () => {
    process.env.COLD_STORAGE_RETENTION_BATCH_SIZE = "2";

    const freePage0Rows = [
      { id: "free-active-paid-1", user_id: "user-active-paid-1", archived_at: "2025-11-01T00:00:00.000Z" },
      { id: "free-active-paid-2", user_id: "user-active-paid-2", archived_at: "2025-11-02T00:00:00.000Z" },
    ];
    const freePage1Rows = [
      { id: "free-entitlement-err", user_id: "user-entitlement-boom", archived_at: "2025-11-03T00:00:00.000Z" },
      { id: "free-unpaid", user_id: "user-unpaid", archived_at: "2025-11-04T00:00:00.000Z" },
    ];

    const freePage0 = buildSelectChain(freePage0Rows);
    const paidPage0 = buildSelectChain([]);
    const freePage1 = buildSelectChain(freePage1Rows);
    const freePage2 = buildSelectChain([]);
    const mutations: MutationRecord[] = [];

    const fromMock = supabaseAdmin!.from as jest.Mock;
    let selectCall = 0;
    fromMock.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.select = jest.fn((cols: string) => {
        if (cols === "id, user_id, archived_at") {
          selectCall += 1;
          if (selectCall === 1) return freePage0.select && freePage0;
          if (selectCall === 2) return freePage1;
          return freePage2;
        }
        if (cols.includes("entitlement_state, lifecycle_state")) {
          return buildSelectChain([]);
        }
        return paidPage0;
      });
      chain.update = jest.fn((p: Record<string, unknown>) => {
        const upd = buildIdRoutedUpdateChain({}, mutations);
        (upd.update as jest.Mock)(p);
        return upd;
      });
      return chain;
    });

    jest.mocked(hasAnyPaidEntitlement).mockImplementation(async (userId) => {
      if (userId === "user-active-paid-1" || userId === "user-active-paid-2") return true;
      if (userId === "user-entitlement-boom") throw new Error("entitlement db timeout");
      return false;
    });

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.marked).toEqual({ free_marked: 1, paid_marked: 0, failed: 1 });
    expect(mutations.map((m) => m.id)).toEqual(["free-unpaid"]);
    expect(freePage0.range).toHaveBeenCalledWith(0, 1);
    expect(freePage1.range).toHaveBeenCalledWith(2, 3);
    expect(freePage2.range).toHaveBeenCalledWith(4, 5);
    expect(hasAnyPaidEntitlement).toHaveBeenCalledTimes(4);
    expect(hasAnyPaidEntitlement).toHaveBeenCalledWith("user-active-paid-1", { throwOnError: true });
    expect(hasAnyPaidEntitlement).toHaveBeenCalledWith("user-active-paid-2", { throwOnError: true });
    expect(hasAnyPaidEntitlement).toHaveBeenCalledWith("user-entitlement-boom", { throwOnError: true });
    expect(hasAnyPaidEntitlement).toHaveBeenCalledWith("user-unpaid", { throwOnError: true });
    expect(log.warn).toHaveBeenCalledWith(
      "paid entitlement check failed; skipping deletion mark",
      expect.objectContaining({
        instanceId: "free-entitlement-err",
        failureType: "cold_mark_entitlement_check_failed",
        tier: "free",
        errorName: "Error",
      }),
    );
    expect(reportOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "cron.cold_retention_mark_failed" }),
    );
  });

  it("isolates Pass A entitlement rejections and thrown DB updates, reports ok: false, and re-checks entitlements fresh in Pass B", async () => {
    const paidRows = [
      { id: "paid-err", user_id: "user-boom", archived_at: "2026-01-01T00:00:00.000Z" },
      { id: "paid-throw", user_id: "user-lapsed", archived_at: "2026-01-02T00:00:00.000Z" },
      { id: "paid-ok", user_id: "user-lapsed", archived_at: "2026-01-03T00:00:00.000Z" },
    ];
    const dueRows = [
      { id: "due-1", user_id: "user-lapsed", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
    ];

    const mutations: MutationRecord[] = [];
    const outcomes: Record<string, MutationOutcome> = {
      "paid-throw": { throwError: new Error("fetch reset") },
      "paid-ok": { data: { id: "paid-ok" } },
    };

    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain(paidRows))
      .mockReturnValueOnce(buildIdRoutedUpdateChain(outcomes, mutations))
      .mockReturnValueOnce(buildIdRoutedUpdateChain(outcomes, mutations))
      .mockReturnValueOnce(buildSelectChain(dueRows));

    jest.mocked(hasAnyPaidEntitlement).mockImplementation(async (userId) => {
      if (userId === "user-boom") throw new Error("entitlement db timeout");
      return false;
    });
    jest.mocked(purgeArchive).mockResolvedValue({
      ok: true,
      trashUri: "trash/due-1",
      instanceId: "due-1",
      purgedAt: "2026-03-02T00:00:00.000Z",
    });

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.marked).toEqual({ free_marked: 0, paid_marked: 1, failed: 2 });
    expect(body.purge).toEqual({ candidates: 1, purged: 1, failed: 0 });
    // Pass A calls user-boom + user-lapsed (2), Pass B re-checks user-lapsed fresh (3 total).
    expect(hasAnyPaidEntitlement).toHaveBeenCalledTimes(3);
    expect(reportOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "cron.cold_retention_mark_failed" }),
    );
  });

  it("fails closed on blank or missing user_id in both Pass A and Pass B without marking or purging", async () => {
    const freeRows = [
      { id: "free-blank-user", user_id: "   ", archived_at: "2025-11-01T00:00:00.000Z" },
    ];
    const dueRows = [
      { id: "due-blank-user", user_id: "   ", resource_tier: "credit_base", archived_at: "2025-11-01T00:00:00.000Z", scheduled_deletion_at: "2026-01-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
    ];

    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(buildSelectChain(freeRows))
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain(dueRows));

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.marked).toEqual({ free_marked: 0, paid_marked: 0, failed: 1 });
    expect(body.purge).toEqual({ candidates: 1, purged: 0, failed: 1 });
    expect(body.perInstance).toEqual([
      { id: "due-blank-user", ok: false, reason: "missing_user_id" },
    ]);
    expect(hasAnyPaidEntitlement).not.toHaveBeenCalled();
    expect(purgeArchive).not.toHaveBeenCalled();
  });

  it("fails closed before Pass A mutates any rows when retention is enabled without COLD_STORAGE_PURGE_HOST (even if COLD_STORAGE_AUDIT_HOST is set)", async () => {
    delete process.env.COLD_STORAGE_PURGE_HOST;
    process.env.COLD_STORAGE_AUDIT_HOST = "fixture-audit-host";

    const fromMock = supabaseAdmin!.from as jest.Mock;

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toMatch(/COLD_STORAGE_PURGE_HOST is required/i);
    // Pass A must NOT query or mutate cold_archived rows when purge host is missing.
    expect(fromMock).not.toHaveBeenCalled();
    expect(purgeArchive).not.toHaveBeenCalled();
  });

  it("allows dry-run mode without COLD_STORAGE_PURGE_HOST and reports due candidates without mutating", async () => {
    process.env.COLD_STORAGE_RETENTION_ENABLED = "false";
    delete process.env.COLD_STORAGE_PURGE_HOST;

    const dueRows = [
      { id: "due-dry-1", user_id: "user_1", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
    ];
    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock.mockReturnValueOnce(buildSelectChain(dueRows));

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("dry_run");
    expect(body.purge).toEqual({ candidates: 1, purged: 0, failed: 0 });
    expect(purgeArchive).not.toHaveBeenCalled();
  });

  it("deduplicates and isolates Pass B paid-entitlement lookup failures, DB revert errors (with SQLSTATE errorCode), thrown revert errors, and busy CAS misses", async () => {
    const dueRows = [
      { id: "due-boom-1", user_id: "user-boom", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "due-boom-2", user_id: "user-boom", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "due-paid-1", user_id: "user-paid", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "due-paid-2", user_id: "user-paid", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "due-paid-busy", user_id: "user-paid", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "due-paid-throw", user_id: "user-paid", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
      { id: "due-free-1", user_id: "user-free", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
    ];

    const mutations: MutationRecord[] = [];
    const outcomes: Record<string, MutationOutcome> = {
      "due-paid-1": { data: { id: "due-paid-1" } },
      "due-paid-2": { error: { name: "PostgrestError", code: "23514", message: "trigger check violation" } },
      "due-paid-busy": { data: null, error: null },
      "due-paid-throw": { throwError: new Error("socket hang up") },
    };

    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain(dueRows))
      .mockReturnValueOnce(buildIdRoutedUpdateChain(outcomes, mutations))
      .mockReturnValueOnce(buildIdRoutedUpdateChain(outcomes, mutations))
      .mockReturnValueOnce(buildIdRoutedUpdateChain(outcomes, mutations))
      .mockReturnValueOnce(buildIdRoutedUpdateChain(outcomes, mutations));

    jest.mocked(hasAnyPaidEntitlement).mockImplementation(async (userId) => {
      if (userId === "user-boom") throw new Error("entitlement lookup timeout");
      return userId === "user-paid";
    });
    jest.mocked(purgeArchive).mockResolvedValue({
      ok: true,
      trashUri: "trash/due-free-1",
      instanceId: "due-free-1",
      purgedAt: "2026-03-02T00:00:00.000Z",
    });

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.purge).toEqual({ candidates: 7, purged: 1, failed: 5 });
    expect(body.perInstance).toEqual([
      { id: "due-boom-1", ok: false, reason: "entitlement_check_failed" },
      { id: "due-boom-2", ok: false, reason: "entitlement_check_failed" },
      { id: "due-paid-1", ok: true, reason: "skipped_active_paid_entitlement" },
      { id: "due-paid-2", ok: false, reason: "paid_entitlement_revert_failed" },
      { id: "due-paid-busy", ok: false, reason: "paid_entitlement_revert_busy" },
      { id: "due-paid-throw", ok: false, reason: "paid_entitlement_revert_failed" },
      { id: "due-free-1", ok: true },
    ]);

    const revertOk = mutations.find((m) => m.id === "due-paid-1");
    expect(revertOk).toBeDefined();
    expect(revertOk!.payload).toEqual(
      expect.objectContaining({ status: "stopped", lifecycle_state: "cold_archived", scheduled_deletion_at: null }),
    );
    expect(revertOk!.eqCalls).toContainEqual(["lifecycle_state", "pending_deletion"]);
    expect(revertOk!.isCalls).toContainEqual(["lifecycle_substate", null]);
    expect(revertOk!.isCalls).toContainEqual(["deleted_at", null]);

    expect(log.warn).toHaveBeenCalledWith(
      "failed to revert pending_deletion row for active paid user",
      expect.objectContaining({
        instanceId: "due-paid-2",
        failureType: "cold_purge_paid_revert_failed",
        errorName: "PostgrestError",
        errorCode: "23514",
      }),
    );

    // Per-user dedup with throwOnError: true across 3 unique users.
    expect(hasAnyPaidEntitlement).toHaveBeenCalledTimes(3);
    expect(hasAnyPaidEntitlement).toHaveBeenCalledWith("user-boom", { throwOnError: true });
    // Fail-closed: only the confirmed non-paid row was purged.
    expect(purgeArchive).toHaveBeenCalledTimes(1);
    expect(purgeArchive).toHaveBeenCalledWith(expect.anything(), "due-free-1", { hostSlug: "fixture-purge-host" });
    expect(reportOpsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "cron.cold_retention_purge_failed",
        metadata: expect.not.objectContaining({ purgeHost: expect.anything() }),
      }),
    );
  });

  it("handles Pass A upd.error, benign CAS miss, invalid archived_at, cross-page dedup, batchSize cap, and scan-cap warning", async () => {
    process.env.COLD_STORAGE_RETENTION_BATCH_SIZE = "100";

    const paidPage = Array.from({ length: 100 }, (_, i) => ({
      id: `paid-skip-${i}`,
      user_id: "user-always-paid",
      archived_at: "2025-11-01T00:00:00.000Z",
    }));
    const freePage0 = [
      { id: "free-invalid-ts", user_id: "user-unpaid", archived_at: "not-a-date" },
      { id: "free-upd-err", user_id: "user-unpaid", archived_at: "2025-11-01T00:00:00.000Z" },
      { id: "free-cas-miss", user_id: "user-unpaid", archived_at: "2025-11-02T00:00:00.000Z" },
      { id: "free-upd-err", user_id: "user-unpaid", archived_at: "2025-11-01T00:00:00.000Z" },
    ];

    const mutations: MutationRecord[] = [];
    const outcomes: Record<string, MutationOutcome> = {
      "free-upd-err": { error: { name: "PostgrestError", code: "23514", message: "trigger reject" } },
      "free-cas-miss": { data: null, error: null },
    };

    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.select = jest.fn((cols: string) => {
        if (cols === "id, user_id, archived_at") return buildSelectChain(freePage0);
        if (cols.includes("entitlement_state, lifecycle_state")) return buildSelectChain([]);
        return buildSelectChain(paidPage);
      });
      chain.update = jest.fn((p: Record<string, unknown>) => {
        const upd = buildIdRoutedUpdateChain(outcomes, mutations);
        (upd.update as jest.Mock)(p);
        return upd;
      });
      return chain;
    });

    jest.mocked(hasAnyPaidEntitlement).mockImplementation(async (userId) => userId === "user-always-paid");

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    // invalid archived_at (1) + upd.error (1) = 2 failures; benign CAS miss adds 0 marked and 0 failed; duplicate free-upd-err deduped.
    expect(body.marked).toEqual({ free_marked: 0, paid_marked: 0, failed: 2 });
    expect(mutations.map((m) => m.id).sort()).toEqual(["free-cas-miss", "free-upd-err"]);
    expect(log.warn).toHaveBeenCalledWith(
      "mark for deletion failed",
      expect.objectContaining({
        instanceId: "free-upd-err",
        failureType: "cold_mark_failed",
        errorName: "PostgrestError",
        errorCode: "23514",
      }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      "Pass A candidate scan reached page cap before filling batch",
      expect.objectContaining({
        failureType: "cold_mark_scan_cap_reached",
        tier: "paid",
        scannedPages: 5,
        eligibleCount: 0,
        batchSize: 100,
      }),
    );
  });

  it("reports ok: false and emits an ops event when Pass B hits only a lifecycle_substate busy revert", async () => {
    const dueRows = [
      { id: "due-paid-inflight", user_id: "user-paid", resource_tier: "credit_base", archived_at: "2026-01-01T00:00:00.000Z", scheduled_deletion_at: "2026-03-01T00:00:00.000Z", entitlement_state: null, lifecycle_state: "pending_deletion" },
    ];

    const mutations: MutationRecord[] = [];
    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain([]))
      .mockReturnValueOnce(buildSelectChain(dueRows))
      .mockReturnValueOnce(buildIdRoutedUpdateChain({ "due-paid-inflight": { data: null, error: null } }, mutations));

    jest.mocked(hasAnyPaidEntitlement).mockResolvedValue(true);

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.purge).toEqual({ candidates: 1, purged: 0, failed: 1 });
    expect(body.perInstance).toEqual([
      { id: "due-paid-inflight", ok: false, reason: "paid_entitlement_revert_busy" },
    ]);
    expect(mutations).toHaveLength(1);
    expect(mutations[0].isCalls).toContainEqual(["lifecycle_substate", null]);
    expect(mutations[0].isCalls).toContainEqual(["deleted_at", null]);
    expect(purgeArchive).not.toHaveBeenCalled();
    expect(reportOpsEvent).toHaveBeenCalledTimes(1);
  });

  it("returns redacted 500 error when candidate query fails without leaking raw PostgREST error message", async () => {
    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock
      .mockReturnValueOnce(buildSelectChain([], { name: "PostgrestError", code: "57014", message: "canceling statement due to internal timeout on relation secret_table" }))
      .mockReturnValueOnce(buildSelectChain([]));

    const req = new NextRequest(TEST_URL, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("free-tier candidate query failed");
    expect(body.error).not.toContain("secret_table");
    expect(log.error).toHaveBeenCalledWith(
      "free-tier candidate query failed",
      expect.any(Error),
      expect.objectContaining({
        failureType: "cold_mark_free_query_failed",
        errorName: "PostgrestError",
        errorCode: "57014",
        reportOpsEvent: false,
      }),
    );
  });
});
