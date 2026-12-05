/** @jest-environment node */

const mockDb: { current: unknown } = { current: null };
jest.mock("@/lib/supabase", () => ({ get supabaseAdmin() { return mockDb.current; } }));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import fc from "fast-check";
import type { BeforeUpdateHook } from "@/test-utils/billing-memory-db";
import {
  evaluateCustomerIncidents,
  runCustomerIncidentScan,
  sortWatchdogEventsByEventAt,
  type CronHeartbeatSnapshot,
  type CronScheduleInfo,
  type HermesInstanceSnapshot,
  type HivraAgentSnapshot,
  type IncidentEvaluationInput,
  type OpenIncidentRow,
  type WatchdogEventSnapshot,
} from "@/lib/recovery/customer-incidents";
import type { OpsEventInput } from "@/lib/ops-events";

const BASE_NOW = Date.parse("2026-11-25T12:00:00.000Z");
const MIN = 60_000;
const isoAgo = (msAgo: number, now = BASE_NOW) => new Date(now - msAgo).toISOString();

type Row = Record<string, unknown>;

interface RecordedWrite {
  table: string;
  op: "insert" | "update";
  atMs: number;
  patch: Row;
}

function getField(row: Row, path: string): unknown {
  if (path.includes("->>")) {
    const [col, key] = path.split("->>");
    const obj = row[col];
    return obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : null;
  }
  return row[path];
}

function matchesSimpleCondition(row: Row, op: string, col: string, val: unknown): boolean {
  const actual = getField(row, col);
  switch (op) {
    case "eq":
      return actual === val;
    case "neq":
      return actual !== val;
    case "is":
      return val === null ? actual == null : actual === val;
    case "not": {
      const [innerOp, innerVal] = val as [string, unknown];
      return !matchesSimpleCondition(row, innerOp, col, innerVal);
    }
    case "gt":
      return actual != null && String(actual) > String(val);
    case "gte":
      return actual != null && String(actual) >= String(val);
    case "lt":
      return actual != null && String(actual) < String(val);
    case "lte":
      return actual != null && String(actual) <= String(val);
    case "in":
      return Array.isArray(val) && val.includes(actual);
    case "like": {
      if (typeof actual !== "string" || typeof val !== "string") return false;
      const prefix = val.endsWith("%") ? val.slice(0, -1) : val;
      return val.endsWith("%") ? actual.startsWith(prefix) : actual === val;
    }
    default:
      return true;
  }
}

function createIncidentScanMemoryDb(options: {
  tables: Record<string, Row[]>;
  clock?: () => number;
  onQueryTick?: () => void;
}) {
  const tables: Record<string, Row[]> = {
    hivra_agents: [],
    hermes_instances: [],
    ops_cron_heartbeats: [],
    hermes_subscriptions: [],
    ops_events: [],
    ...Object.fromEntries(
      Object.entries(options.tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))]),
    ),
  };
  const hooks: Array<BeforeUpdateHook & { remaining: number }> = [];
  const writes: RecordedWrite[] = [];
  let seq = 0;

  function runHooks(table: string, patch: Row) {
    for (let i = 0; i < hooks.length; i += 1) {
      const hook = hooks[i];
      if (hook.table !== table || (hook.match && !hook.match(patch))) continue;
      hook.remaining -= 1;
      if (hook.remaining <= 0) {
        hooks.splice(i, 1);
        i -= 1;
      }
      hook.run(tables);
    }
  }

  const db = {
    from(table: string) {
      const ops: unknown[][] = [];
      let terminal: "none" | "single" | "maybe" = "none";
      const chain: Record<string, unknown> = {};
      for (const method of [
        "select",
        "update",
        "insert",
        "eq",
        "neq",
        "is",
        "not",
        "gte",
        "gt",
        "lt",
        "lte",
        "in",
        "like",
        "or",
        "order",
        "limit",
        "range",
      ]) {
        chain[method] = (...args: unknown[]) => {
          ops.push([method, ...args]);
          return chain;
        };
      }
      chain.single = () => {
        terminal = "single";
        return chain;
      };
      chain.maybeSingle = () => {
        terminal = "maybe";
        return chain;
      };

      const execute = (): { data: unknown; error: { message: string } | null } => {
        options.onQueryTick?.();
        const tableRows = tables[table] ?? (tables[table] = []);
        const insertCall = ops.find((c) => c[0] === "insert");
        if (insertCall) {
          const payload = insertCall[1] as Row | Row[];
          const list = Array.isArray(payload) ? payload : [payload];
          const inserted: Row[] = [];
          for (const item of list) {
            if (
              table === "ops_events" &&
              item.fingerprint != null &&
              tableRows.some((r) => r.fingerprint === item.fingerprint)
            ) {
              return {
                data: null,
                error: { message: 'duplicate key value violates unique constraint "ops_events_fingerprint_key"' },
              };
            }
            seq += 1;
            const row: Row = { id: `${table}_${seq}`, ...item };
            writes.push({ table, op: "insert", atMs: options.clock?.() ?? BASE_NOW, patch: { ...row } });
            tableRows.push(row);
            inserted.push({ ...row });
          }
          if (terminal !== "none") return { data: inserted[0] ?? null, error: null };
          return { data: ops.some((c) => c[0] === "select") ? inserted : null, error: null };
        }

        const updateCall = ops.find((c) => c[0] === "update");
        if (updateCall) {
          const patch = updateCall[1] as Row;
          runHooks(table, patch);
          const matched = tableRows.filter((row) =>
            ops.every((call) => {
              const op = String(call[0]);
              if (["eq", "neq", "is", "gt", "gte", "lt", "lte", "in", "like"].includes(op)) {
                return matchesSimpleCondition(row, op, String(call[1]), call[2]);
              }
              if (op === "not") {
                return matchesSimpleCondition(row, "not", String(call[1]), [String(call[2]), call[3]]);
              }
              return true;
            }),
          );
          writes.push({ table, op: "update", atMs: options.clock?.() ?? BASE_NOW, patch: { ...patch } });
          for (const row of matched) Object.assign(row, patch);
          const out = matched.map((r) => ({ ...r }));
          if (terminal !== "none") return { data: out[0] ?? null, error: null };
          return { data: ops.some((c) => c[0] === "select") ? out : null, error: null };
        }

        let selected = tableRows.filter((row) =>
          ops.every((call) => {
            const op = String(call[0]);
            if (["eq", "neq", "is", "gt", "gte", "lt", "lte", "in", "like"].includes(op)) {
              return matchesSimpleCondition(row, op, String(call[1]), call[2]);
            }
            if (op === "not") {
              return matchesSimpleCondition(row, "not", String(call[1]), [String(call[2]), call[3]]);
            }
            // .or(...) is only used as a broad prefilter; return all rows and let JS evaluator filter accurately.
            return true;
          }),
        );

        const orders = ops.filter((c) => c[0] === "order");
        if (orders.length > 0) {
          selected = [...selected].sort((a, b) => {
            for (const o of orders) {
              const col = String(o[1]);
              const asc = (o[2] as { ascending?: boolean } | undefined)?.ascending ?? true;
              const va = getField(a, col);
              const vb = getField(b, col);
              if (va === vb) continue;
              if (va == null) return 1;
              if (vb == null) return -1;
              const cmp = String(va) < String(vb) ? -1 : 1;
              return asc ? cmp : -cmp;
            }
            return 0;
          });
        }
        const limitCall = ops.find((c) => c[0] === "limit");
        if (limitCall && typeof limitCall[1] === "number") {
          selected = selected.slice(0, limitCall[1]);
        }
        const cloned = selected.map((r) => ({ ...r }));
        if (terminal !== "none") return { data: cloned[0] ?? null, error: null };
        return { data: cloned, error: null };
      };

      chain.then = (resolve?: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve().then(execute).then(resolve, reject);
      return chain;
    },
  };

  return {
    db,
    tables,
    writes,
    beforeUpdate(hook: BeforeUpdateHook) {
      hooks.push({ ...hook, remaining: hook.times ?? 1 });
    },
  };
}

function makeAgentDbRow(id: string, userId: string, overrides: Row = {}): Row {
  return {
    id,
    user_id: userId,
    type: "agent-zero",
    name: `Box ${id}`,
    status: "running",
    sleep_state: "awake",
    desired_state: "running",
    created_at: isoAgo(10 * 24 * 60 * MIN),
    provisioned_at: isoAgo(10 * 24 * 60 * MIN - 5 * MIN),
    sleep_tier_changed_at: null,
    operation_kind: null,
    operation_started_at: null,
    operation_id: null,
    error: null,
    cf_hostname: `${id}.hivra.example`,
    chat_url: `https://${id}.hivra.example/`,
    proxmox_host: "pve-1",
    vmid: 101,
    ip: "192.0.2.5",
    ...overrides,
  };
}

function makeOpenIncidentDbRow(params: {
  id: string;
  agentId: string;
  fingerprint: string;
  lastSeenAt: string;
  occurrenceCount: number;
}): Row {
  return {
    id: params.id,
    fingerprint: params.fingerprint,
    source: "incident.box_down",
    title: "Customer incident: agent box down",
    archived_at: null,
    occurrence_count: params.occurrenceCount,
    last_seen_at: params.lastSeenAt,
    first_seen_at: isoAgo(60 * MIN),
    metadata: {
      incident_key: `box_down:${params.agentId}`,
      subject_kind: "hivra_agent",
      rule: "box_down",
    },
  };
}

function makeWatchdogDbRow(agentId: string, eventType: string, minsAgo: number, seq: number): Row {
  const at = isoAgo(minsAgo * MIN);
  return {
    id: `wd-${agentId}-${seq}`,
    source: "box.surface_watchdog.event",
    instance_id: agentId,
    archived_at: null,
    first_seen_at: at,
    last_seen_at: at,
    occurrence_count: 1,
    metadata: {
      event_id: `ev-${agentId}-${seq}`,
      event_type: eventType,
      event_at: at,
      unit: "hivra-agent-zero.service",
      ok: eventType === "recovered" || eventType === "gateway_recovered",
    },
  };
}

function shuffleWithKeys<T>(items: readonly T[], keys: readonly number[]): T[] {
  return items
    .map((item, idx) => ({ item, key: keys[idx % Math.max(1, keys.length)] ?? idx, idx }))
    .sort((a, b) => a.key - b.key || a.idx - b.idx)
    .map((x) => x.item);
}

describe("customer-incidents-scan property-based tests", () => {
  it("evaluateCustomerIncidents is strictly invariant to input permutations across agents, instances, heartbeats, and watchdog events", () => {
    const arbEventType = fc.constantFrom(
      "gateway_down",
      "unit_restart",
      "recovery_exhausted",
      "recovered",
      "gateway_recovered",
      "unit_failing",
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.tuple(fc.integer({ min: 0, max: 120 }), arbEventType), { minLength: 1, maxLength: 6 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 16 }),
        (agentCount, cronCount, rawEvents, permKeys) => {
          const agents: HivraAgentSnapshot[] = [];
          const instances: HermesInstanceSnapshot[] = [];
          const watchdogMap = new Map<string, WatchdogEventSnapshot[]>();
          const openIncidents: OpenIncidentRow[] = [];

          for (let i = 0; i < agentCount; i += 1) {
            const id = `agent-${i}`;
            const userId = i === 0 ? "admin-user" : `user-${i}`;
            agents.push({
              id,
              userId,
              type: "agent-zero",
              name: `Box ${i}`,
              status: i % 3 === 0 ? "provisioning" : "running",
              sleepState: "awake",
              desiredState: "running",
              createdAt: isoAgo(120 * MIN),
              provisionedAt: i % 3 === 0 ? null : isoAgo(115 * MIN),
              sleepTierChangedAt: null,
              operationKind: null,
              operationStartedAt: null,
              operationId: null,
              error: i % 3 === 0 ? "boot failed" : null,
              cfHostname: `${id}.hivra.example`,
              chatUrl: `https://${id}.hivra.example/`,
              proxmoxHost: "pve-1",
              vmid: 100 + i,
              ip: "192.0.2.5",
            });
            instances.push({
              id: `inst-${i}`,
              userId,
              name: `Inst ${i}`,
              status: i % 2 === 0 ? "error" : "running",
              lifecycleState: i % 2 === 0 ? "error" : "active",
              gatewayUrl: `https://inst-${i}.hivra.example`,
              createdAt: isoAgo(90 * MIN),
            });
            const evs: WatchdogEventSnapshot[] = rawEvents.map(([minsAgo, eventType], j) => ({
              eventId: `e-${i}-${j}`,
              eventType,
              eventAt: isoAgo(minsAgo * MIN + j),
              firstSeenAt: isoAgo(minsAgo * MIN + j),
              unit: "hivra-agent-zero.service",
              kind: "agent-zero",
              reason: null,
              downForS: null,
              nRestarts: null,
              attempt: 1,
              restarts: null,
              ok: eventType === "recovered" || eventType === "gateway_recovered",
            }));
            watchdogMap.set(id, evs);
            openIncidents.push({
              id: `open-${i}`,
              fingerprint: `fp-${i}`,
              source: "incident.box_down",
              title: "Box down",
              incidentKey: `box_down:${id}`,
              subjectKind: "hivra_agent",
              occurrenceCount: 1,
              lastSeenAt: isoAgo(30 * MIN),
            });
          }

          const heartbeats: CronHeartbeatSnapshot[] = [];
          const schedules = new Map<string, CronScheduleInfo>();
          for (let c = 0; c < cronCount; c += 1) {
            const name = `cron-${c}`;
            schedules.set(name, { path: `/api/cron/${name}`, periodMinutes: 5 });
            heartbeats.push({
              cronName: name,
              lastRunAt: isoAgo((c * 25 + 2) * MIN),
              lastSuccessAt: isoAgo((c * 25 + 2) * MIN),
              runCount: 10,
              okCount: 10,
              consecutiveFailures: c % 2 === 0 ? 0 : 4,
              lastDetail: null,
              createdAt: isoAgo(24 * 60 * MIN),
            });
          }

          const surfaceTypes = new Set([
            "gateway_down",
            "gateway_recovered",
            "unit_restart",
            "recovered",
            "recovery_exhausted",
          ]);
          const deriveLatest = (map: ReadonlyMap<string, WatchdogEventSnapshot[]>) => {
            const out = new Map<string, WatchdogEventSnapshot>();
            for (const [id, evs] of map) {
              const latest = sortWatchdogEventsByEventAt(evs).find(
                (e) => e.eventType != null && surfaceTypes.has(e.eventType),
              );
              if (latest) out.set(id, latest);
            }
            return out;
          };

          const baseInput: IncidentEvaluationInput = {
            now: BASE_NOW,
            agents,
            hermesInstances: instances,
            watchdogEventsByAgent: watchdogMap,
            latestSurfaceReceiptByAgent: deriveLatest(watchdogMap),
            watchdogUnknownAgentIds: new Set(),
            heartbeats,
            cronSchedules: schedules,
            openIncidentKeys: new Set(openIncidents.flatMap((r) => (r.incidentKey ? [r.incidentKey] : []))),
            adminUserIds: new Set(["admin-user"]),
          };

          const permutedWatchdog = new Map<string, WatchdogEventSnapshot[]>();
          for (const [k, v] of shuffleWithKeys([...watchdogMap.entries()], permKeys)) {
            permutedWatchdog.set(k, shuffleWithKeys(v, permKeys));
          }
          const permutedInput: IncidentEvaluationInput = {
            now: BASE_NOW,
            agents: shuffleWithKeys(agents, permKeys),
            hermesInstances: shuffleWithKeys(instances, permKeys),
            watchdogEventsByAgent: permutedWatchdog,
            latestSurfaceReceiptByAgent: deriveLatest(permutedWatchdog),
            watchdogUnknownAgentIds: new Set(),
            heartbeats: shuffleWithKeys(heartbeats, permKeys),
            cronSchedules: schedules,
            openIncidentKeys: new Set(shuffleWithKeys(openIncidents, permKeys).flatMap((r) => (r.incidentKey ? [r.incidentKey] : []))),
            adminUserIds: new Set(["  ADMIN-USER  "]),
          };

          const a = evaluateCustomerIncidents(baseInput);
          const b = evaluateCustomerIncidents(permutedInput);

          expect(a.findings.map((f) => f.key).sort()).toEqual(b.findings.map((f) => f.key).sort());
          expect([...a.unknownKeys].sort()).toEqual([...b.unknownKeys].sort());
          // Admin user must never appear in findings
          expect(a.findings.some((f) => f.userId === "admin-user")).toBe(false);
          expect(b.findings.some((f) => f.userId === "admin-user")).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("never starts report or resolve writes past their phase deadlines under shrinking phase budgets", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 6 }),
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 0, max: 40 }),
        async (agentCount, reportBudgetMs, resolveBudgetMs) => {
          const agents: Row[] = [];
          const opsEvents: Row[] = [];

          for (let i = 0; i < agentCount; i += 1) {
            const id = `agent-${i}`;
            agents.push(makeAgentDbRow(id, `user-${i}`));
            if (i % 2 === 0) {
              // Failing agent -> needs report()
              opsEvents.push(makeWatchdogDbRow(id, "gateway_down", 45, i));
            } else {
              // Recovered agent with open incident -> needs archiveIncident()
              opsEvents.push(makeWatchdogDbRow(id, "recovered", 10, i));
              opsEvents.push(
                makeOpenIncidentDbRow({
                  id: `open-${i}`,
                  agentId: id,
                  fingerprint: `fp-box-${id}`,
                  lastSeenAt: isoAgo(30 * MIN),
                  occurrenceCount: 1,
                }),
              );
            }
          }

          let clockMs = 1_000_000;
          const startClockMs = clockMs;
          const probeBudgetMs = 20;
          const probeWriteBudgetMs = 20;
          const reportDeadlineAt = startClockMs + probeBudgetMs + probeWriteBudgetMs + reportBudgetMs;
          const resolveDeadlineAt = reportDeadlineAt + resolveBudgetMs;

          const reportStartTimes: number[] = [];
          const archiveStartTimes: number[] = [];

          const memory = createIncidentScanMemoryDb({
            tables: { hivra_agents: agents, ops_events: opsEvents },
            clock: () => clockMs,
            onQueryTick: () => {
              clockMs += 5;
            },
          });

          const summary = await runCustomerIncidentScan({
            db: memory.db as never,
            now: () => BASE_NOW,
            clock: () => clockMs,
            collectionBudgetMs: 10_000,
            watchdogBudgetMs: 10_000,
            probeBudgetMs,
            probeWriteBudgetMs,
            reportBudgetMs,
            resolveBudgetMs,
            adminUserIds: new Set(),
            cronSchedules: new Map(),
            pagingEnabled: true,
            probe: async () => {
              clockMs += 10;
              return { status: 502, latencyMs: 10, error: null };
            },
            report: async () => {
              reportStartTimes.push(clockMs);
              clockMs += 15;
              return { ok: true } as never;
            },
            archiveIncident: async () => {
              archiveStartTimes.push(clockMs);
              clockMs += 15;
              return true;
            },
            notifyResolved: async () => {},
          });

          // Zero report calls may start at or after reportDeadlineAt
          for (const startedAt of reportStartTimes) {
            expect(startedAt).toBeLessThan(reportDeadlineAt);
          }
          // Zero archive calls may start at or after resolveDeadlineAt
          for (const startedAt of archiveStartTimes) {
            expect(startedAt).toBeLessThan(resolveDeadlineAt);
          }
          // Total resolved + opened must never exceed agentCount
          expect(summary.opened + summary.resolved).toBeLessThanOrEqual(agentCount);
        },
      ),
      { numRuns: 35 },
    );
  });

  it("keeps last_seen_at monotonic and rejects stale archives/touches under BeforeUpdateHook CAS races", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"still_open" | "resolving">("still_open", "resolving"),
        fc.integer({ min: -30, max: 30 }), // minutes offset of stored last_seen_at relative to BASE_NOW
        fc.integer({ min: 1, max: 20 }),
        fc.boolean(), // inject concurrent writer via BeforeUpdateHook
        async (mode, offsetMins, initialCount, injectRace) => {
          const agentId = "agent-race";
          const initialLastSeenMs = BASE_NOW + offsetMins * MIN;
          const initialLastSeenIso = new Date(initialLastSeenMs).toISOString();
          const concurrentLastSeenIso = new Date(Math.max(BASE_NOW, initialLastSeenMs) + 5_000).toISOString();

          const opsEvents: Row[] = [
            makeOpenIncidentDbRow({
              id: "open-race",
              agentId,
              fingerprint: "fp-race",
              lastSeenAt: initialLastSeenIso,
              occurrenceCount: initialCount,
            }),
            makeWatchdogDbRow(agentId, mode === "still_open" ? "gateway_down" : "recovered", 30, 1),
          ];

          const memory = createIncidentScanMemoryDb({
            tables: {
              hivra_agents: [makeAgentDbRow(agentId, "user-race")],
              ops_events: opsEvents,
            },
          });

          if (injectRace) {
            memory.beforeUpdate({
              table: "ops_events",
              run: (tables) => {
                const row = tables.ops_events.find((r) => r.id === "open-race");
                if (row) {
                  row.occurrence_count = initialCount + 1;
                  row.last_seen_at = concurrentLastSeenIso;
                }
              },
            });
          }

          const notifyResolved = jest.fn(async () => {});
          const summary = await runCustomerIncidentScan({
            db: memory.db as never,
            now: () => BASE_NOW,
            adminUserIds: new Set(),
            cronSchedules: new Map(),
            pagingEnabled: true,
            probe: async () => ({ status: mode === "still_open" ? 502 : 200, latencyMs: 5, error: null }),
            report: jest.fn(async () => ({ ok: true } as never)),
            notifyResolved,
          });

          const rowAfter = memory.tables.ops_events.find((r) => r.id === "open-race")!;
          const afterLastSeenMs = Date.parse(String(rowAfter.last_seen_at));

          // Monotonicity invariant: last_seen_at NEVER moves backward
          expect(afterLastSeenMs).toBeGreaterThanOrEqual(initialLastSeenMs);

          if (mode === "still_open") {
            expect(rowAfter.archived_at).toBeNull();
            if (injectRace) {
              // Concurrent writer's state must not be clobbered by stale touch
              expect(rowAfter.occurrence_count).toBe(initialCount + 1);
              expect(rowAfter.last_seen_at).toBe(concurrentLastSeenIso);
            } else {
              // Without race, touch advances last_seen_at strictly past observed when scan now <= observed
              if (BASE_NOW <= initialLastSeenMs) {
                expect(afterLastSeenMs).toBe(initialLastSeenMs + 1);
              } else {
                expect(afterLastSeenMs).toBe(BASE_NOW);
              }
            }
          } else {
            if (injectRace) {
              // Stale archive MUST lose the CAS race: row remains open, zero resolved notices sent!
              expect(rowAfter.archived_at).toBeNull();
              expect(summary.resolved).toBe(0);
              expect(notifyResolved).not.toHaveBeenCalled();
            } else {
              expect(rowAfter.archived_at).not.toBeNull();
              expect(summary.resolved).toBe(1);
              expect(notifyResolved).toHaveBeenCalledTimes(1);
            }
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("maintains at most one open ops_events row per fingerprint across multi-tick flap sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom<"down" | "up">("down", "up"), { minLength: 3, maxLength: 6 }),
        async (states) => {
          const agentId = "agent-flap";
          const memory = createIncidentScanMemoryDb({
            tables: {
              hivra_agents: [makeAgentDbRow(agentId, "user-flap")],
              ops_events: [],
            },
          });

          let tickNow = BASE_NOW;
          let wdSeq = 0;

          // Real reportOpsEvent-like writer: upserts/unarchives by unique fingerprint
          const report = async (input: OpsEventInput) => {
            const fp = input.fingerprintDetail ?? `${input.source}:${input.instanceId ?? ""}`;
            const existing = memory.tables.ops_events.find((r) => r.fingerprint === fp);
            if (existing) {
              existing.archived_at = null;
              existing.occurrence_count = Number(existing.occurrence_count ?? 0) + 1;
              existing.last_seen_at = new Date(tickNow).toISOString();
              existing.metadata = input.metadata ?? {};
            } else {
              memory.tables.ops_events.push({
                id: `inc-${memory.tables.ops_events.length + 1}`,
                fingerprint: fp,
                source: input.source,
                title: input.title,
                archived_at: null,
                occurrence_count: 1,
                first_seen_at: new Date(tickNow).toISOString(),
                last_seen_at: new Date(tickNow).toISOString(),
                metadata: input.metadata ?? {},
              });
            }
            return { ok: true } as never;
          };

          for (const state of states) {
            tickNow += 20 * MIN;
            wdSeq += 1;
            const at = new Date(tickNow - 15 * MIN).toISOString();
            memory.tables.ops_events.push({
              id: `wd-${wdSeq}`,
              source: "box.surface_watchdog.event",
              instance_id: agentId,
              archived_at: null,
              first_seen_at: at,
              last_seen_at: at,
              occurrence_count: 1,
              metadata: {
                event_id: `ev-${wdSeq}`,
                event_type: state === "down" ? "gateway_down" : "recovered",
                event_at: at,
                unit: "hivra-agent-zero.service",
                ok: state === "up",
              },
            });

            await runCustomerIncidentScan({
              db: memory.db as never,
              now: () => tickNow,
              adminUserIds: new Set(),
              cronSchedules: new Map(),
              pagingEnabled: false,
              probe: async () => ({ status: state === "down" ? 502 : 200, latencyMs: 5, error: null }),
              report,
              notifyResolved: async () => {},
            });

            // Invariant: at EVERY tick, at most ONE open incident row per fingerprint
            const openIncidents = memory.tables.ops_events.filter(
              (r) => String(r.source ?? "").startsWith("incident.") && r.archived_at == null,
            );
            const seenFingerprints = new Set<string>();
            for (const row of openIncidents) {
              const fp = String(row.fingerprint);
              expect(seenFingerprints.has(fp)).toBe(false);
              seenFingerprints.add(fp);
            }
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
