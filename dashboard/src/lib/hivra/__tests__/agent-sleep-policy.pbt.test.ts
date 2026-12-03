import fc from "fast-check";
import {
  DEFAULT_MAX_SIGNAL_AGE_SECONDS,
  SIGNAL_CLOCK_SKEW_SECONDS,
  THRASH_MAX_IDLE_SECONDS,
  applyThrashBackoff,
  decideSleep,
  parseSleepMode,
  sleepMemoryDropAfterDays,
  type SleepPolicyInput,
  type SleepSignals,
} from "@/lib/hivra/agent-sleep-policy";
import { liveUpdateLaunchReach } from "@/lib/services/instance-orchestrator";

const BASE_NOW = Date.parse("2026-11-25T12:00:00.000Z");

describe("agent-sleep-policy & liveUpdateLaunchReach property-based tests", () => {
  it("fail-toward-awake: missing, stale, or future-dated sampledAt never yields would_nap or would_hibernate", () => {
    const arbBadSampledAt = fc.oneof(
      fc.constant(undefined),
      fc.constant(Number.NaN),
      fc.constant(-1),
      // Stale (> max age)
      fc.integer({ min: DEFAULT_MAX_SIGNAL_AGE_SECONDS + 1, max: 86_400 }).map((s) => BASE_NOW - s * 1000),
      // Future beyond clock skew
      fc.integer({ min: SIGNAL_CLOCK_SKEW_SECONDS + 1, max: 86_400 }).map((s) => BASE_NOW + s * 1000),
    );

    fc.assert(
      fc.property(
        arbBadSampledAt,
        fc.constantFrom("off", "t1", "t3", "full") as fc.Arbitrary<"off" | "t1" | "t3" | "full">,
        fc.boolean(),
        (sampledAt, sleepPolicy, holderFunded) => {
          const signals: SleepSignals = {
            agentType: "hermes",
            sampledAt,
            lastActivityAt: BASE_NOW - 3600_000,
            activeRun: false,
            operationInFlight: false,
            openConnections: 0,
            terminalAttached: false,
            desktopAttached: false,
            cpuPercent: 0,
            nextScheduledJobAt: null,
            socketChannels: [],
            telegramLongPoll: false,
          };
          const input: SleepPolicyInput = { sleepPolicy, holderFunded };
          const res = decideSleep(signals, input, BASE_NOW);
          expect(["awake", "ineligible"]).toContain(res.verdict);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("desktop kinds (linux-desktop) never return would_nap under any valid signals or policy", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 7200 }),
        fc.constantFrom("off", "t1", "t3", "full") as fc.Arbitrary<"off" | "t1" | "t3" | "full">,
        fc.boolean(),
        (idleSec, sleepPolicy, holderFunded) => {
          const signals: SleepSignals = {
            agentType: "linux-desktop",
            sampledAt: BASE_NOW - 5_000,
            lastActivityAt: BASE_NOW - idleSec * 1000,
            activeRun: false,
            operationInFlight: false,
            openConnections: 0,
            terminalAttached: false,
            desktopAttached: false,
            cpuPercent: 0.1,
            nextScheduledJobAt: null,
            socketChannels: [],
            telegramLongPoll: false,
          };
          const res = decideSleep(signals, { sleepPolicy, holderFunded }, BASE_NOW);
          expect(res.verdict).not.toBe("would_nap");
        },
      ),
      { numRuns: 200 },
    );
  });

  it("applyThrashBackoff is finite, >= base, capped at max(base, THRASH_MAX_IDLE_SECONDS), and monotonic in wakes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.array(fc.integer({ min: 0, max: 30 * 60 }), { maxLength: 12 }),
        (base, wakeAgesSec) => {
          const wakes = wakeAgesSec.map((s) => BASE_NOW - s * 1000);
          const result = applyThrashBackoff(base, wakes, BASE_NOW);
          expect(Number.isFinite(result)).toBe(true);
          expect(result).toBeGreaterThanOrEqual(base);
          expect(result).toBeLessThanOrEqual(Math.max(base, THRASH_MAX_IDLE_SECONDS));

          const withExtra = applyThrashBackoff(base, [...wakes, BASE_NOW - 1000], BASE_NOW);
          expect(withExtra).toBeGreaterThanOrEqual(result);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("parseSleepMode and sleepMemoryDropAfterDays never throw and return bounded values", () => {
    fc.assert(
      fc.property(fc.option(fc.string({ maxLength: 20 }), { nil: undefined }), (raw) => {
        expect(["off", "observe", "canary", "on"]).toContain(parseSleepMode(raw));
        const days = sleepMemoryDropAfterDays(raw);
        if (days !== null) {
          expect(Number.isInteger(days)).toBe(true);
          expect(days).toBeGreaterThanOrEqual(1);
          expect(days).toBeLessThanOrEqual(365);
        }
      }),
      { numRuns: 250 },
    );
  });

  it("liveUpdateLaunchReach is total and always treats connect-stage timeouts without stderr as unreachable", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 80 }),
        fc.string({ maxLength: 80 }),
        fc.option(fc.constantFrom("connect", "ready", "command") as fc.Arbitrary<"connect" | "ready" | "command">, {
          nil: undefined,
        }),
        (stderr, error, stage) => {
          const out = liveUpdateLaunchReach({ stderr, error, stage });
          expect(["reached", "maybe_reached", "unreachable"]).toContain(out);
        },
      ),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 600 }).map((s) => `operation timed out after ${s}s`),
        (timeoutError) => {
          expect(liveUpdateLaunchReach({ stderr: "", error: timeoutError, stage: "connect" })).toBe("unreachable");
        },
      ),
      { numRuns: 50 },
    );
  });
});
