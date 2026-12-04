import {
  armImmediateReturnRecovery,
  consumeScheduledAttempt,
  evaluateRecoveryStep,
  initialRecoveryState,
  type DesktopConnectionStatus,
} from "@/components/hivra/remote-desktop-recovery-machine";
import {
  buildBaselinePayload,
  evaluateRatchet,
} from "../../../scripts/check-slop-ratchet.cjs";

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

describe("stateful property-based invariant checks", () => {
  test("remote-desktop-recovery-machine never reconnects while hidden/offline/conflicted across 500 random traces", () => {
    const delays = [1000, 3000, 7000] as const;
    const statuses: readonly DesktopConnectionStatus[] = [
      "connecting",
      "connected",
      "preparing",
      "reconnecting",
      "disconnected",
      "unavailable",
      "failed",
    ];

    for (let seed = 1; seed <= 500; seed += 1) {
      const rng = createRng(seed * 1597334677);
      let recovery = initialRecoveryState();
      let now = 10_000;

      for (let step = 0; step < 30; step += 1) {
        now += Math.floor(rng() * 2000);
        if (rng() < 0.25) {
          recovery = armImmediateReturnRecovery(recovery, delays.length);
        } else if (rng() < 0.15) {
          recovery = { ...recovery, armed: true };
        }

        const active = rng() > 0.25;
        const documentHidden = rng() < 0.25;
        const offline = rng() < 0.2;
        const controllerConflict = rng() < 0.2;
        const transientProofFailure = rng() < 0.3;
        const status = pick(rng, statuses);

        const decision = evaluateRecoveryStep({
          recovery,
          status,
          active,
          documentHidden,
          offline,
          controllerConflict,
          transientProofFailure,
          now,
          delaysMs: delays,
        });

        const pageLive = active && !documentHidden && !offline;
        if (decision.kind === "schedule_reconnect") {
          expect(pageLive).toBe(true);
          expect(recovery.armed).toBe(true);
          expect(decision.delayMs).toBeGreaterThanOrEqual(0);
          recovery = rng() < 0.5 ? consumeScheduledAttempt(decision.next) : decision.next;
        } else if (decision.kind === "enter_reconnecting") {
          expect(pageLive).toBe(true);
          expect(controllerConflict && status === "failed").toBe(false);
          expect(!transientProofFailure && status === "unavailable").toBe(false);
          expect(recovery.attempts).toBeLessThan(delays.length);
          recovery = decision.next;
        } else if (decision.kind === "stop") {
          expect(decision.next.armed).toBe(false);
          recovery = decision.next;
        }
      }
    }
  });

  test("slop-ratchet evaluator is monotonic and catches any positive regression across 300 random maps", () => {
    const files = ["src/components/A.tsx", "src/components/B.tsx", "src/app/page.tsx"];
    const categories = [
      "useEffect",
      "rawTimers",
      "eslintDisable",
      "tsSuppress",
      "explicitAny",
      "godFileLines",
    ] as const;

    for (let seed = 1; seed <= 300; seed += 1) {
      const rng = createRng(seed * 2654435761);
      const baseMetrics: Record<string, Record<string, number>> = {};
      const nextMetrics: Record<string, Record<string, number>> = {};
      let expectedIncrease = false;

      for (const cat of categories) {
        baseMetrics[cat] = {};
        nextMetrics[cat] = {};
        for (const f of files) {
          const b = Math.floor(rng() * 5);
          const n = Math.floor(rng() * 5);
          if (b > 0) baseMetrics[cat][f] = b;
          if (n > 0) nextMetrics[cat][f] = n;
          if (n > b) expectedIncrease = true;
        }
      }

      const baseline = buildBaselinePayload(baseMetrics);
      const res = evaluateRatchet(baseline, nextMetrics);
      expect(res.ok).toBe(!expectedIncrease);
      expect(evaluateRatchet(baseline, baseMetrics).ok).toBe(true);
    }
  });
});
