/** @jest-environment node */
type FilterCall = [string, string, unknown];
type UpdateAttempt = { patch: Record<string, unknown>; filters: FilterCall[]; select: string | null };

let attempts: UpdateAttempt[] = [];
let responses: Array<{ data: unknown; error: { message: string; code?: string } | null }> = [];

function buildUpdateChain(patch: Record<string, unknown>) {
  const filters: FilterCall[] = [];
  let selected: string | null = null;
  const chain: Record<string, unknown> = {
    eq(col: string, val: unknown) {
      filters.push(["eq", col, val]);
      return chain;
    },
    in(col: string, vals: unknown) {
      filters.push(["in", col, vals]);
      return chain;
    },
    is(col: string, val: unknown) {
      filters.push(["is", col, val]);
      return chain;
    },
    lt(col: string, val: unknown) {
      filters.push(["lt", col, val]);
      return chain;
    },
    or(expr: string) {
      filters.push(["or", "", expr]);
      return chain;
    },
    select(cols: string) {
      selected = cols;
      return chain;
    },
    maybeSingle() {
      attempts.push({ patch, filters: [...filters], select: selected });
      return Promise.resolve(responses.shift() ?? { data: null, error: null });
    },
  };
  return chain;
}

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: () => ({
      update: (patch: Record<string, unknown>) => buildUpdateChain(patch),
    }),
  },
}));

import { ACTIVE_STATES } from "@/lib/hermes-move/orchestrator";
import { createSupabaseMoveStore } from "../store";

describe("createSupabaseMoveStore().claimLease", () => {
  const moveId = "move-1";
  const nowIso = "2026-12-29T12:00:00.000Z";
  const leaseUntil = "2026-12-29T12:05:00.000Z";

  beforeEach(() => {
    attempts = [];
    responses = [];
  });

  it("claims an unleased active move on branch 1 (.is('lease_until', null)) and short-circuits without .or()", async () => {
    const claimedRow = { id: moveId, state: "starting", lease_until: leaseUntil };
    responses = [{ data: claimedRow, error: null }];

    const store = createSupabaseMoveStore();
    const result = await store.claimLease(moveId, leaseUntil, nowIso);

    expect(result).toEqual(claimedRow);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].patch).toEqual({ lease_until: leaseUntil });
    expect(attempts[0].filters).toEqual([
      ["eq", "id", moveId],
      ["in", "state", [...ACTIVE_STATES]],
      ["is", "lease_until", null],
    ]);
    expect(attempts[0].select).toBe("*");
  });

  it("falls back to branch 2 (.lt('lease_until', nowIso)) when branch 1 returns null", async () => {
    const claimedRow = { id: moveId, state: "starting", lease_until: leaseUntil };
    responses = [
      { data: null, error: null },
      { data: claimedRow, error: null },
    ];

    const store = createSupabaseMoveStore();
    const result = await store.claimLease(moveId, leaseUntil, nowIso);

    expect(result).toEqual(claimedRow);
    expect(attempts).toHaveLength(2);
    expect(attempts[0].filters).toContainEqual(["is", "lease_until", null]);
    expect(attempts[1].filters).toEqual([
      ["eq", "id", moveId],
      ["in", "state", [...ACTIVE_STATES]],
      ["lt", "lease_until", nowIso],
    ]);
    expect(attempts.every((a) => !a.filters.some(([op]) => op === "or"))).toBe(true);
  });

  it("returns null when an unexpired lease is held by another worker", async () => {
    responses = [
      { data: null, error: null },
      { data: null, error: null },
    ];

    const store = createSupabaseMoveStore();
    const result = await store.claimLease(moveId, leaseUntil, nowIso);

    expect(result).toBeNull();
    expect(attempts).toHaveLength(2);
  });

  it("throws immediately on branch 1 database error without running branch 2", async () => {
    responses = [{ data: null, error: { message: "connection lost", code: "08006" } }];

    const store = createSupabaseMoveStore();
    await expect(store.claimLease(moveId, leaseUntil, nowIso)).rejects.toThrow("claim move lease: connection lost");
    expect(attempts).toHaveLength(1);
  });
});
