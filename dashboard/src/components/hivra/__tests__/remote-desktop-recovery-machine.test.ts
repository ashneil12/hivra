import {
  armImmediateReturnRecovery,
  consumeScheduledAttempt,
  evaluateRecoveryStep,
  initialRecoveryState,
} from "../remote-desktop-recovery-machine";

const DELAYS = [1000, 3000, 7000] as const;

describe("remote-desktop-recovery-machine", () => {
  test("never reconnects when disarmed or page hidden/offline", () => {
    const disarmed = evaluateRecoveryStep({
      recovery: initialRecoveryState(),
      status: "disconnected",
      active: true,
      documentHidden: false,
      offline: false,
      controllerConflict: false,
      transientProofFailure: false,
      now: 10_000,
      delaysMs: DELAYS,
    });
    expect(disarmed.kind).toBe("noop");

    const hiddenReconnecting = evaluateRecoveryStep({
      recovery: { armed: true, immediate: false, dueAt: null, attempts: 0 },
      status: "reconnecting",
      active: true,
      documentHidden: true,
      offline: false,
      controllerConflict: false,
      transientProofFailure: false,
      now: 10_000,
      delaysMs: DELAYS,
    });
    expect(hiddenReconnecting).toEqual({
      kind: "pause_until_live",
      offline: false,
      fromReconnecting: true,
    });
  });

  test("preserves dueAt across nudges and advances attempt count cleanly", () => {
    const step1 = evaluateRecoveryStep({
      recovery: { armed: true, immediate: false, dueAt: null, attempts: 1 },
      status: "reconnecting",
      active: true,
      documentHidden: false,
      offline: false,
      controllerConflict: false,
      transientProofFailure: false,
      now: 5000,
      delaysMs: DELAYS,
    });
    expect(step1.kind).toBe("schedule_reconnect");
    if (step1.kind !== "schedule_reconnect") return;
    expect(step1.delayMs).toBe(3000);
    expect(step1.dueAt).toBe(8000);

    const step2 = evaluateRecoveryStep({
      recovery: step1.next,
      status: "reconnecting",
      active: true,
      documentHidden: false,
      offline: false,
      controllerConflict: false,
      transientProofFailure: false,
      now: 6200,
      delaysMs: DELAYS,
    });
    expect(step2.kind).toBe("schedule_reconnect");
    if (step2.kind !== "schedule_reconnect") return;
    expect(step2.delayMs).toBe(1800);

    const consumed = consumeScheduledAttempt(step2.next);
    expect(consumed.attempts).toBe(2);
    expect(consumed.dueAt).toBeNull();
  });

  test("retries transient unavailable proofs, stops on controller conflict or exhausted budget", () => {
    const transient = evaluateRecoveryStep({
      recovery: { armed: true, immediate: false, dueAt: null, attempts: 0 },
      status: "unavailable",
      active: true,
      documentHidden: false,
      offline: false,
      controllerConflict: false,
      transientProofFailure: true,
      now: 1000,
      delaysMs: DELAYS,
    });
    expect(transient.kind).toBe("enter_reconnecting");

    const conflict = evaluateRecoveryStep({
      recovery: { armed: true, immediate: false, dueAt: null, attempts: 0 },
      status: "failed",
      active: true,
      documentHidden: false,
      offline: false,
      controllerConflict: true,
      transientProofFailure: false,
      now: 1000,
      delaysMs: DELAYS,
    });
    expect(conflict.kind).toBe("stop");
    if (conflict.kind === "stop") expect(conflict.retryable).toBe(false);

    const exhausted = evaluateRecoveryStep({
      recovery: { armed: true, immediate: false, dueAt: null, attempts: 3 },
      status: "disconnected",
      active: true,
      documentHidden: false,
      offline: false,
      controllerConflict: false,
      transientProofFailure: false,
      now: 1000,
      delaysMs: DELAYS,
    });
    expect(exhausted.kind).toBe("stop");
    if (exhausted.kind === "stop") expect(exhausted.retryable).toBe(true);

    const returned = armImmediateReturnRecovery(
      { armed: false, immediate: false, dueAt: null, attempts: 3 },
      DELAYS.length
    );
    expect(returned).toEqual({ armed: true, immediate: true, dueAt: null, attempts: 2 });
  });
});
