/** @jest-environment node */
jest.mock("server-only", () => ({}));

type FilterCall = [string, string, unknown];
type UpdateAttempt = { patch: Record<string, unknown>; filters: FilterCall[]; select: string | null };

let attempts: UpdateAttempt[] = [];
let responses: Array<{ data: unknown; error: { message: string } | null }> = [];

function buildUpdateChain(patch: Record<string, unknown>) {
  const filters: FilterCall[] = [];
  let selected: string | null = null;
  const chain: Record<string, unknown> = {
    eq(col: string, val: unknown) {
      filters.push(["eq", col, val]);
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
      attempts.push({ patch, filters: [...filters], select: selected });
      return Promise.resolve(responses.shift() ?? { data: [], error: null });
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

import { claimAgentIngressLease, INGRESS_LEASE_MS } from "../store";

describe("claimAgentIngressLease", () => {
  const nowMs = Date.parse("2026-12-29T12:00:00.000Z");

  beforeEach(() => {
    attempts = [];
    responses = [];
  });

  it("claims a free lease on branch 1 (.is('lease_id', null)) and short-circuits without running branch 2 or .or()", async () => {
    responses = [{ data: [{ agent_id: "agent-1" }], error: null }];

    const won = await claimAgentIngressLease({ agentId: "agent-1", leaseId: "lease-a", nowMs });

    expect(won).toBe(true);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].patch).toEqual({
      lease_id: "lease-a",
      lease_expires_at: new Date(nowMs + INGRESS_LEASE_MS).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    });
    expect(attempts[0].filters).toEqual([
      ["eq", "agent_id", "agent-1"],
      ["is", "lease_id", null],
    ]);
    expect(attempts[0].select).toBe("agent_id");
  });

  it("falls back to branch 2 (.lt('lease_expires_at', nowIso)) to take over an expired lease", async () => {
    responses = [
      { data: [], error: null },
      { data: [{ agent_id: "agent-1" }], error: null },
    ];

    const won = await claimAgentIngressLease({ agentId: "agent-1", leaseId: "lease-b", nowMs });

    expect(won).toBe(true);
    expect(attempts).toHaveLength(2);
    expect(attempts[0].filters).toContainEqual(["is", "lease_id", null]);
    expect(attempts[1].filters).toEqual([
      ["eq", "agent_id", "agent-1"],
      ["lt", "lease_expires_at", new Date(nowMs).toISOString()],
    ]);
    expect(attempts.every((a) => !a.filters.some(([op]) => op === "or"))).toBe(true);
  });

  it("returns false when both branches match 0 rows (active lease held by another run)", async () => {
    responses = [
      { data: [], error: null },
      { data: [], error: null },
    ];

    const won = await claimAgentIngressLease({ agentId: "agent-1", leaseId: "lease-c", nowMs });

    expect(won).toBe(false);
    expect(attempts).toHaveLength(2);
  });

  it("throws immediately on branch 1 database error without attempting branch 2", async () => {
    responses = [{ data: null, error: { message: "db error" } }];

    await expect(
      claimAgentIngressLease({ agentId: "agent-1", leaseId: "lease-d", nowMs })
    ).rejects.toThrow("ingress_lease_failed");
    expect(attempts).toHaveLength(1);
  });
});
