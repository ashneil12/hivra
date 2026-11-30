/** @jest-environment node */

import {
  DEFAULT_IDLE_RAM_RECLAIM_COOLDOWN_MS,
  IDLE_RAM_RECLAIM_RESULT_PREFIX,
} from "../idle-ram-reclaim";
import {
  DEFAULT_MAX_RECLAIMS_PER_SWEEP,
  DEFAULT_RECLAIM_SCRIPT_TIMEOUT_MS,
  getIdleRamReclaimCooldownCount,
  resetIdleRamReclaimCooldowns,
  resolveMaxReclaimsPerSweep,
  runIdleRamReclaimSweep,
  type IdleRamReclaimResolveTarget,
} from "../idle-ram-reclaim-sweep";
import type { AgentRow } from "../agent-wake";

jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

const NOW = Date.UTC(2026, 10, 30, 18, 0, 0);
const minsAgoIso = (minutes: number) => new Date(NOW - minutes * 60 * 1000).toISOString();

interface FakeTableData {
  agents?: { data: AgentRow[] | null; error?: unknown };
  activity?: { data: Array<{ agent_id: string; last_used_at: string | null; active_runs: number | null }> | null; error?: unknown };
  events?: { data: Array<{ agent_id: string; created_at: string }> | null; error?: unknown };
}

function makeFakeDb(tables: FakeTableData) {
  const queriedTables: string[] = [];
  const makeChain = (result: { data: unknown; error?: unknown }) => {
    const resolved = Promise.resolve({ data: result.data, error: result.error ?? null });
    const chain: Record<string, unknown> = {
      select: jest.fn(() => chain),
      eq: jest.fn(() => chain),
      is: jest.fn(() => chain),
      not: jest.fn(() => chain),
      in: jest.fn(() => chain),
      gte: jest.fn(() => chain),
      order: jest.fn(() => chain),
      limit: jest.fn(() => resolved),
      then: resolved.then.bind(resolved),
      catch: resolved.catch.bind(resolved),
    };
    return chain;
  };

  const db = {
    from: jest.fn((table: string) => {
      queriedTables.push(table);
      if (table === "hivra_agents") return makeChain(tables.agents ?? { data: [] });
      if (table === "hivra_agent_activity") return makeChain(tables.activity ?? { data: [] });
      if (table === "hivra_agent_events") return makeChain(tables.events ?? { data: [] });
      throw new Error(`Unexpected table query: ${table}`);
    }),
  };

  return { db: db as unknown as NonNullable<Parameters<typeof runIdleRamReclaimSweep>[0]>["db"], queriedTables };
}

function makeAgentRow(index: number, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: `agent-test-${index}`,
    user_id: `user-test-${index}`,
    status: "running",
    desired_state: "running",
    sleep_state: "awake",
    operation_id: null,
    operation_kind: null,
    deployment_mode: "hivra-managed",
    computer_substrate: "proxmox-kvm",
    deployment_target_id: null,
    proxmox_host: "pve-test-1",
    vmid: 1100 + index,
    bootstrapped_at: minsAgoIso(120),
    sleep_tier_changed_at: minsAgoIso(60),
    ...overrides,
  };
}

function makeReceiptLine(receipt: {
  ok: boolean;
  vmid: number;
  beforePssKib: number | null;
  orderBefore: number | null;
  orderAfter: number | null;
  cacheDropped: boolean;
  skippedReason: string | null;
}): string {
  return `${IDLE_RAM_RECLAIM_RESULT_PREFIX}${JSON.stringify(receipt)}\n`;
}

function makeResolveTarget(): jest.MockedFunction<IdleRamReclaimResolveTarget> {
  return jest.fn(async (row: AgentRow) => ({
    ok: true as const,
    target: {
      host: String(row.proxmox_host ?? "pve-test-1"),
      vmid: Number(row.vmid),
      bindingTag: `hivra-bind-${String(row.id)}`,
      env: { PROXMOX_HOST: "example-host" },
    },
  })) as unknown as jest.MockedFunction<IdleRamReclaimResolveTarget>;
}

describe("resolveMaxReclaimsPerSweep", () => {
  it("defaults to 3 and enforces 1..10 bounds for env and override", () => {
    expect(resolveMaxReclaimsPerSweep({})).toBe(DEFAULT_MAX_RECLAIMS_PER_SWEEP);
    expect(resolveMaxReclaimsPerSweep({ HIVRA_IDLE_RAM_RECLAIM_MAX_PER_SWEEP: "1" })).toBe(1);
    expect(resolveMaxReclaimsPerSweep({ HIVRA_IDLE_RAM_RECLAIM_MAX_PER_SWEEP: "10" })).toBe(10);
    expect(resolveMaxReclaimsPerSweep({ HIVRA_IDLE_RAM_RECLAIM_MAX_PER_SWEEP: "0" })).toBe(3);
    expect(resolveMaxReclaimsPerSweep({ HIVRA_IDLE_RAM_RECLAIM_MAX_PER_SWEEP: "11" })).toBe(3);
    expect(resolveMaxReclaimsPerSweep({ HIVRA_IDLE_RAM_RECLAIM_MAX_PER_SWEEP: "abc" })).toBe(3);
    expect(resolveMaxReclaimsPerSweep({}, 5)).toBe(5);
    expect(resolveMaxReclaimsPerSweep({}, 99)).toBe(3);
  });
});

describe("runIdleRamReclaimSweep", () => {
  const enabledEnv = { HIVRA_IDLE_RAM_RECLAIM_ENABLED: "1" };

  beforeEach(() => {
    jest.clearAllMocks();
    resetIdleRamReclaimCooldowns();
  });

  it("returns disabled summary without touching DB or hosts when feature flag is off", async () => {
    const { db, queriedTables } = makeFakeDb({ agents: { data: [makeAgentRow(1)] } });
    const runHostScript = jest.fn();

    const summary = await runIdleRamReclaimSweep({
      db,
      env: {},
      now: () => NOW,
      runHostScript,
    });

    expect(summary).toEqual({
      enabled: false,
      attempted: 0,
      reclaimed: 0,
      skipped: 0,
      failed: 0,
      beforePssKibTotal: 0,
    });
    expect(queriedTables).toEqual([]);
    expect(runHostScript).not.toHaveBeenCalled();
  });

  it("reclaims eligible idle KVMs, passes bounded timeout, and sums beforePssKibTotal", async () => {
    const rows = [makeAgentRow(1), makeAgentRow(2)];
    const { db } = makeFakeDb({
      agents: { data: rows },
      activity: {
        data: [
          { agent_id: "agent-test-1", last_used_at: minsAgoIso(30), active_runs: 0 },
          { agent_id: "agent-test-2", last_used_at: minsAgoIso(45), active_runs: 0 },
        ],
      },
      events: { data: [] },
    });
    const resolveTarget = makeResolveTarget();
    const runHostScript = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        stdout: makeReceiptLine({
          ok: true,
          vmid: 1101,
          beforePssKib: 500_000,
          orderBefore: 9,
          orderAfter: 2,
          cacheDropped: true,
          skippedReason: null,
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        ok: true,
        stdout: makeReceiptLine({
          ok: true,
          vmid: 1102,
          beforePssKib: 750_000,
          orderBefore: 9,
          orderAfter: 2,
          cacheDropped: true,
          skippedReason: null,
        }),
        stderr: "",
      });

    const summary = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => NOW,
      resolveTarget,
      runHostScript,
    });

    expect(summary).toEqual({
      enabled: true,
      attempted: 2,
      reclaimed: 2,
      skipped: 0,
      failed: 0,
      beforePssKibTotal: 1_250_000,
    });
    expect(runHostScript).toHaveBeenCalledTimes(2);
    const [firstScript, firstEnv, firstOpts] = runHostScript.mock.calls[0];
    expect(firstScript).toContain("VMID=1101");
    expect(firstScript).toContain("EXPECTED_BINDING_TAG='hivra-bind-agent-test-1'");
    expect(firstEnv).toEqual({ PROXMOX_HOST: "example-host" });
    expect(firstOpts).toEqual({ timeoutMs: DEFAULT_RECLAIM_SCRIPT_TIMEOUT_MS });
  });

  it("filters out ineligible, active, recently used, and transitioning VMs", async () => {
    const rows = [
      makeAgentRow(1, { sleep_state: "napping" }), // not awake
      makeAgentRow(2, { operation_kind: "sleep", operation_id: "op-1" }), // transitioning
      makeAgentRow(3), // excluded via excludeAgentIds (Nap/Hibernate in current tick)
      makeAgentRow(4), // active_runs > 0
      makeAgentRow(5), // recent last_used_at (5 min ago < 15 min)
      makeAgentRow(6), // recent event (2 min ago < 15 min)
      makeAgentRow(7, { sleep_tier_changed_at: minsAgoIso(10) }), // woke 10 min ago
      makeAgentRow(8), // eligible!
    ];
    const { db } = makeFakeDb({
      agents: { data: rows },
      activity: {
        data: [
          { agent_id: "agent-test-4", last_used_at: minsAgoIso(40), active_runs: 1 },
          { agent_id: "agent-test-5", last_used_at: minsAgoIso(5), active_runs: 0 },
          { agent_id: "agent-test-8", last_used_at: minsAgoIso(25), active_runs: 0 },
        ],
      },
      events: {
        data: [{ agent_id: "agent-test-6", created_at: minsAgoIso(2) }],
      },
    });
    const resolveTarget = makeResolveTarget();
    const runHostScript = jest.fn().mockResolvedValue({
      ok: true,
      stdout: makeReceiptLine({
        ok: true,
        vmid: 1108,
        beforePssKib: 400_000,
        orderBefore: 9,
        orderAfter: 2,
        cacheDropped: true,
        skippedReason: null,
      }),
      stderr: "",
    });

    const summary = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => NOW,
      excludeAgentIds: new Set(["agent-test-3"]),
      resolveTarget,
      runHostScript,
    });

    expect(summary).toEqual({
      enabled: true,
      attempted: 1,
      reclaimed: 1,
      skipped: 7,
      failed: 0,
      beforePssKibTotal: 400_000,
    });
    expect(runHostScript).toHaveBeenCalledTimes(1);
    expect(runHostScript.mock.calls[0][0]).toContain("VMID=1108");
  });

  it("caps attempts per sweep at default 3 and honors env override", async () => {
    const rows = [1, 2, 3, 4, 5].map((i) => makeAgentRow(i));
    const { db } = makeFakeDb({
      agents: { data: rows },
      activity: {
        data: rows.map((r) => ({ agent_id: String(r.id), last_used_at: minsAgoIso(30), active_runs: 0 })),
      },
      events: { data: [] },
    });
    const resolveTarget = makeResolveTarget();
    const runHostScript = jest.fn(async (script: string) => {
      const match = script.match(/VMID=([0-9]+)/);
      const vmid = match ? Number(match[1]) : 0;
      return {
        ok: true,
        stdout: makeReceiptLine({
          ok: true,
          vmid,
          beforePssKib: 100_000,
          orderBefore: 9,
          orderAfter: 2,
          cacheDropped: true,
          skippedReason: null,
        }),
        stderr: "",
      };
    });

    const summaryDefault = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => NOW,
      resolveTarget,
      runHostScript,
    });
    expect(summaryDefault.attempted).toBe(3);
    expect(summaryDefault.reclaimed).toBe(3);
    expect(summaryDefault.beforePssKibTotal).toBe(300_000);
    expect(runHostScript).toHaveBeenCalledTimes(3);

    resetIdleRamReclaimCooldowns();
    runHostScript.mockClear();

    const summaryEnv = await runIdleRamReclaimSweep({
      db,
      env: { ...enabledEnv, HIVRA_IDLE_RAM_RECLAIM_MAX_PER_SWEEP: "2" },
      now: () => NOW,
      resolveTarget,
      runHostScript,
    });
    expect(summaryEnv.attempted).toBe(2);
    expect(summaryEnv.reclaimed).toBe(2);
    expect(runHostScript).toHaveBeenCalledTimes(2);
  });

  it("enforces per-VM in-process cooldown and allows reclaim again after TTL expires", async () => {
    const rows = [makeAgentRow(1)];
    const { db } = makeFakeDb({
      agents: { data: rows },
      activity: { data: [{ agent_id: "agent-test-1", last_used_at: minsAgoIso(30), active_runs: 0 }] },
      events: { data: [] },
    });
    const resolveTarget = makeResolveTarget();
    const runHostScript = jest.fn().mockResolvedValue({
      ok: true,
      stdout: makeReceiptLine({
        ok: true,
        vmid: 1101,
        beforePssKib: 300_000,
        orderBefore: 9,
        orderAfter: 2,
        cacheDropped: true,
        skippedReason: null,
      }),
      stderr: "",
    });

    let clock = NOW;
    const first = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => clock,
      resolveTarget,
      runHostScript,
    });
    expect(first.reclaimed).toBe(1);
    expect(getIdleRamReclaimCooldownCount()).toBe(1);

    // 10 minutes later: still within 60-min cooldown -> skipped without host call.
    clock = NOW + 10 * 60 * 1000;
    const second = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => clock,
      resolveTarget,
      runHostScript,
    });
    expect(second).toEqual({
      enabled: true,
      attempted: 0,
      reclaimed: 0,
      skipped: 1,
      failed: 0,
      beforePssKibTotal: 0,
    });
    expect(runHostScript).toHaveBeenCalledTimes(1);

    // After cooldown expires -> eligible and reclaimed again.
    clock = NOW + DEFAULT_IDLE_RAM_RECLAIM_COOLDOWN_MS + 1_000;
    const third = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => clock,
      resolveTarget,
      runHostScript,
    });
    expect(third.reclaimed).toBe(1);
    expect(runHostScript).toHaveBeenCalledTimes(2);
  });

  it("handles host safety-guard skips and isolates per-VM failures without failing the sweep", async () => {
    const rows = [makeAgentRow(1), makeAgentRow(2), makeAgentRow(3)];
    const { db } = makeFakeDb({
      agents: { data: rows },
      activity: {
        data: rows.map((r) => ({ agent_id: String(r.id), last_used_at: minsAgoIso(30), active_runs: 0 })),
      },
      events: { data: [] },
    });
    const resolveTarget = makeResolveTarget();
    const runHostScript = jest
      .fn()
      // VM 1: host script throws transport error
      .mockRejectedValueOnce(new Error("SSH connect refused"))
      // VM 2: host script cleanly skips due to IO pressure
      .mockResolvedValueOnce({
        ok: true,
        stdout: makeReceiptLine({
          ok: false,
          vmid: 1102,
          beforePssKib: null,
          orderBefore: null,
          orderAfter: null,
          cacheDropped: false,
          skippedReason: "host_io_pressure",
        }),
        stderr: "",
      })
      // VM 3: succeeds
      .mockResolvedValueOnce({
        ok: true,
        stdout: makeReceiptLine({
          ok: true,
          vmid: 1103,
          beforePssKib: 600_000,
          orderBefore: 9,
          orderAfter: 2,
          cacheDropped: true,
          skippedReason: null,
        }),
        stderr: "",
      });

    const summary = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => NOW,
      resolveTarget,
      runHostScript,
    });

    expect(summary).toEqual({
      enabled: true,
      attempted: 3,
      reclaimed: 1,
      skipped: 1,
      failed: 1,
      beforePssKibTotal: 600_000,
    });
  });

  it("counts malformed receipts and failed target resolutions as failed, and fails closed on activity query errors", async () => {
    const rows = [makeAgentRow(1), makeAgentRow(2)];
    const { db } = makeFakeDb({
      agents: { data: rows },
      activity: { data: null, error: { message: "activity unavailable" } },
      events: { data: [] },
    });
    const runHostScript = jest.fn();

    const failClosedSummary = await runIdleRamReclaimSweep({
      db,
      env: enabledEnv,
      now: () => NOW,
      resolveTarget: makeResolveTarget(),
      runHostScript,
    });
    expect(failClosedSummary).toEqual({
      enabled: true,
      attempted: 0,
      reclaimed: 0,
      skipped: 2,
      failed: 0,
      beforePssKibTotal: 0,
    });
    expect(runHostScript).not.toHaveBeenCalled();

    const { db: db2 } = makeFakeDb({
      agents: { data: [makeAgentRow(1), makeAgentRow(2)] },
      activity: {
        data: [
          { agent_id: "agent-test-1", last_used_at: minsAgoIso(30), active_runs: 0 },
          { agent_id: "agent-test-2", last_used_at: minsAgoIso(30), active_runs: 0 },
        ],
      },
      events: { data: [] },
    });
    const resolveTarget = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: "host_missing" })
      .mockResolvedValueOnce({
        ok: true,
        target: { host: "pve-test-1", vmid: 1102, bindingTag: "hivra-bind-agent-test-2", env: {} },
      }) as unknown as IdleRamReclaimResolveTarget;
    const badReceiptRunner = jest.fn().mockResolvedValueOnce({
      ok: true,
      stdout: "no receipt line here\n",
      stderr: "",
    });

    const summary = await runIdleRamReclaimSweep({
      db: db2,
      env: enabledEnv,
      now: () => NOW,
      resolveTarget,
      runHostScript: badReceiptRunner,
    });

    expect(summary).toEqual({
      enabled: true,
      attempted: 2,
      reclaimed: 0,
      skipped: 0,
      failed: 2,
      beforePssKibTotal: 0,
    });
  });
});
