import fc from "fast-check";
import {
  cronPeriodMinutes,
  evaluateCustomerIncidents,
  sortWatchdogEventsByEventAt,
  type HivraAgentSnapshot,
  type IncidentEvaluationInput,
  type WatchdogEventSnapshot,
} from "@/lib/recovery/customer-incidents";

const BASE_NOW = Date.parse("2026-11-25T12:00:00.000Z");

const arbEventType = fc.constantFrom(
  "gateway_down",
  "unit_restart",
  "recovery_exhausted",
  "recovered",
  "gateway_recovered",
  "unit_failing",
  "watchdog_error",
);

const arbWatchdogEvent = (agentId: string): fc.Arbitrary<WatchdogEventSnapshot> =>
  fc
    .tuple(
      fc.integer({ min: 0, max: 48 * 60 }),
      arbEventType,
      fc.integer({ min: 1, max: 10 }),
    )
    .map(([minsAgo, eventType, count]) => {
      const iso = new Date(BASE_NOW - minsAgo * 60_000).toISOString();
      return {
        id: `evt-${agentId}-${minsAgo}-${eventType}`,
        agentId,
        eventType,
        eventAt: iso,
        firstSeenAt: iso,
        lastSeenAt: iso,
        occurrenceCount: count,
        message: eventType,
        detail: null,
        metadata: {},
      } as unknown as WatchdogEventSnapshot;
    });

function shuffleWithSeed<T>(items: readonly T[], order: readonly number[]): T[] {
  return [...items]
    .map((item, idx) => ({ item, key: order[idx % order.length] ?? idx }))
    .sort((a, b) => a.key - b.key)
    .map((x) => x.item);
}

describe("customer-incidents property-based tests", () => {
  it("cronPeriodMinutes never throws and returns null or a positive finite integer", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 40 }),
          fc.constantFrom("* * * * *", "*/5 * * * *", "0 */2 * * *", "0 3 * * *", "0 3 * * 1", "0 3 1 * *", "*/0 * * * *"),
        ),
        (expr) => {
          const result = cronPeriodMinutes(expr);
          if (result !== null) {
            expect(Number.isInteger(result)).toBe(true);
            expect(result).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("sortWatchdogEventsByEventAt is idempotent and yields non-increasing timestamps", () => {
    fc.assert(
      fc.property(fc.array(arbWatchdogEvent("a1"), { maxLength: 20 }), (events) => {
        const sorted = sortWatchdogEventsByEventAt(events);
        const resorted = sortWatchdogEventsByEventAt(sorted);
        expect(resorted).toEqual(sorted);
        for (let i = 1; i < sorted.length; i++) {
          const prev = Date.parse(sorted[i - 1].eventAt ?? sorted[i - 1].firstSeenAt ?? "") || 0;
          const curr = Date.parse(sorted[i].eventAt ?? sorted[i].firstSeenAt ?? "") || 0;
          expect(prev).toBeGreaterThanOrEqual(curr);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("evaluateCustomerIncidents is permutation-invariant and strictly excludes admin users regardless of case/whitespace", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 5, maxLength: 10 }),
        fc.boolean(),
        fc.integer({ min: 15, max: 300 }),
        (permOrder, isAdmin, outageMinsAgo) => {
          const userId = isAdmin ? "User_Admin_1" : "user_customer_1";
          const agent: HivraAgentSnapshot = {
            id: "agent-1",
            userId,
            name: "Box 1",
            type: "hermes",
            status: "running",
            sleepState: "awake",
            desiredState: "running",
            createdAt: new Date(BASE_NOW - 10 * 60 * 60_000).toISOString(),
            provisionedAt: new Date(BASE_NOW - 9 * 60 * 60_000).toISOString(),
            sleepTierChangedAt: null,
            operationKind: null,
            operationStartedAt: null,
            operationId: null,
            error: null,
            cfHostname: "box1.example.test",
            chatUrl: "https://box1.example.test",
            proxmoxHost: "fixture-node-1",
            vmid: 110,
            ip: "198.51.100.10",
          } as unknown as HivraAgentSnapshot;

          const failReceipt: WatchdogEventSnapshot = {
            id: "r1",
            agentId: "agent-1",
            eventType: "gateway_down",
            eventAt: new Date(BASE_NOW - outageMinsAgo * 60_000).toISOString(),
            firstSeenAt: new Date(BASE_NOW - outageMinsAgo * 60_000).toISOString(),
            lastSeenAt: new Date(BASE_NOW - outageMinsAgo * 60_000).toISOString(),
            occurrenceCount: 2,
            message: "down",
            detail: null,
            metadata: {},
          } as unknown as WatchdogEventSnapshot;

          const baseInput: IncidentEvaluationInput = {
            now: BASE_NOW,
            adminUserIds: new Set(["  user_admin_1  "]),
            agents: [agent],
            watchdogEventsByAgent: new Map([["agent-1", [failReceipt]]]),
            latestSurfaceReceiptByAgent: new Map([["agent-1", failReceipt]]),
            watchdogUnknownAgentIds: new Set(),
            hermesInstances: [],
            heartbeats: [],
            cronSchedules: new Map(),
          };

          const out1 = evaluateCustomerIncidents(baseInput);
          const out2 = evaluateCustomerIncidents({
            ...baseInput,
            agents: shuffleWithSeed(baseInput.agents, permOrder),
          });

          expect(out1.findings.map((f) => f.key).sort()).toEqual(
            out2.findings.map((f) => f.key).sort(),
          );
          if (isAdmin) {
            expect(out1.findings).toHaveLength(0);
          } else {
            expect(out1.findings.some((f) => f.rule === "box_down")).toBe(true);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
