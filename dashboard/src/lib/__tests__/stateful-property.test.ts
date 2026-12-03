import {
  ALLOWED_LIFECYCLE_EDGES,
  transitionInstanceLifecycle,
  type InstanceLifecycleEvent,
  type InstanceLifecycleState,
} from "../services/instance-lifecycle-machine";
import {
  armImmediateReturnRecovery,
  consumeScheduledAttempt,
  evaluateRecoveryStep,
  initialRecoveryState,
  type DesktopConnectionStatus,
} from "@/components/hivra/remote-desktop-recovery-machine";
import {
  initialLaunchStageState,
  transitionLaunchStage,
  type LaunchStageEvent,
} from "@/components/launch/launch-stage-machine";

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
  test("instance-lifecycle-machine preserves lease fencing, monotonicity, and absorbing delete across 500 random traces", () => {
    const leases = ["lease-a", "lease-b", "lease-c"] as const;
    const leaseStatuses = new Set(["provisioning", "waking", "destroying"]);

    for (let seed = 1; seed <= 500; seed += 1) {
      const rng = createRng(seed * 2654435761);
      let state: InstanceLifecycleState = {
        status: "creating",
        generation: 0,
        activeLeaseId: null,
        lastError: null,
      };

      for (let step = 0; step < 30; step += 1) {
        const leaseId = pick(rng, leases);
        const event: InstanceLifecycleEvent = pick(rng, [
          { type: "PROVISION_STARTED", leaseId },
          { type: "PROVISION_SUCCEEDED", leaseId },
          { type: "PROVISION_FAILED", leaseId, error: "boom" },
          { type: "SLEEP_REQUESTED" },
          { type: "SLEEP_COMPLETED" },
          { type: "WAKE_REQUESTED", leaseId },
          { type: "WAKE_COMPLETED", leaseId },
          { type: "WAKE_FAILED", leaseId, error: "timeout" },
          { type: "STOP_COMPLETED" },
          { type: "ENTER_STANDBY" },
          { type: "ARCHIVE_COMPLETED" },
          { type: "RESTORE_STARTED", leaseId },
          { type: "DESTROY_REQUESTED", leaseId },
          { type: "DESTROY_COMPLETED", leaseId },
        ]);

        const res = transitionInstanceLifecycle(state, event);

        if (state.status === "deleted") {
          expect(res.ok).toBe(false);
          expect(res.next).toBe(state);
          continue;
        }

        if (res.ok) {
          expect(res.next.generation).toBe(state.generation + 1);
          if (res.next.status !== state.status) {
            expect(ALLOWED_LIFECYCLE_EDGES[state.status]).toContain(res.next.status);
          }
          if (leaseStatuses.has(res.next.status)) {
            expect(res.next.activeLeaseId).not.toBeNull();
          } else {
            expect(res.next.activeLeaseId).toBeNull();
          }
          state = res.next;
        } else {
          expect(res.next).toBe(state);
          expect(res.next.generation).toBe(state.generation);
        }
      }
    }
  });

  test("remote-desktop-recovery-machine never reconnects while hidden/offline/conflicted across 300 random traces", () => {
    const delays = [1000, 3000, 7000] as const;
    const statuses: readonly DesktopConnectionStatus[] = [
      "idle",
      "connecting",
      "preparing",
      "connected",
      "reconnecting",
      "disconnected",
      "failed",
    ];

    for (let seed = 1; seed <= 300; seed += 1) {
      const rng = createRng(seed * 1597334677);
      let recovery = initialRecoveryState();
      let now = 10_000;

      for (let step = 0; step < 25; step += 1) {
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
        const nonRetryableFailure = rng() < 0.2;
        const status = pick(rng, statuses);

        const decision = evaluateRecoveryStep({
          recovery,
          status,
          active,
          documentHidden,
          offline,
          controllerConflict,
          nonRetryableFailure,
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
          expect(recovery.attempts).toBeLessThan(delays.length);
          recovery = decision.next;
        } else if (decision.kind === "exhausted") {
          expect(decision.next.armed).toBe(false);
          recovery = decision.next;
        }
      }
    }
  });

  test("launch-stage-machine never submits without a profile or double-submits across 300 random traces", () => {
    const profiles = ["claude-code", "hermes", "codex"] as const;

    for (let seed = 1; seed <= 300; seed += 1) {
      const rng = createRng(seed * 3266489917);
      let state = initialLaunchStageState();

      for (let step = 0; step < 25; step += 1) {
        const event: LaunchStageEvent = pick(rng, [
          { type: "SELECT_PROFILE", profileId: pick(rng, profiles) },
          { type: "PROCEED_TO_REVIEW" },
          { type: "GO_BACK" },
          { type: "SUBMIT_LAUNCH" },
          { type: "LAUNCH_ACCEPTED" },
          { type: "LAUNCH_READY" },
          { type: "LAUNCH_FAILED", error: "capacity" },
          { type: "RETRY_LAUNCH" },
          { type: "RESET" },
        ]);

        const prev = state;
        state = transitionLaunchStage(state, event);

        if (state.stage !== "choose") {
          expect(state.profileId).not.toBeNull();
        }
        if (
          event.type === "SUBMIT_LAUNCH" &&
          (prev.launchState === "submitting" || prev.launchState === "launching")
        ) {
          expect(state).toBe(prev);
        }
        if (event.type === "RESET") {
          expect(state).toEqual(initialLaunchStageState());
        }
      }
    }
  });
});
