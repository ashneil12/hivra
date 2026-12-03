export type DesktopConnectionStatus =
  | "connecting"
  | "connected"
  | "disconnected"
  | "reconnecting"
  | "unavailable"
  | "blocked"
  | "preparing"
  | "prepare-failed"
  | "prepare-paused"
  | "prepare-pending"
  | "upgrade-required"
  | "desktop-upgrade-required"
  | "failed";

export interface RecoveryMachineState {
  armed: boolean;
  immediate: boolean;
  dueAt: number | null;
  attempts: number;
}

export type RecoveryDecision =
  | { kind: "noop" }
  | { kind: "pause_until_live"; offline: boolean; fromReconnecting: boolean }
  | { kind: "schedule_reconnect"; delayMs: number; dueAt: number; next: RecoveryMachineState }
  | { kind: "enter_reconnecting"; next: RecoveryMachineState }
  | { kind: "stop"; retryable: boolean; next: RecoveryMachineState };

export function initialRecoveryState(): RecoveryMachineState {
  return { armed: false, immediate: false, dueAt: null, attempts: 0 };
}

export function armImmediateReturnRecovery(
  current: RecoveryMachineState,
  maxDelays: number
): RecoveryMachineState {
  return {
    armed: true,
    immediate: true,
    dueAt: null,
    attempts: Math.min(current.attempts, Math.max(0, maxDelays - 1)),
  };
}

export function evaluateRecoveryStep(params: {
  recovery: RecoveryMachineState;
  status: DesktopConnectionStatus;
  active: boolean;
  documentHidden: boolean;
  offline: boolean;
  controllerConflict: boolean;
  transientProofFailure: boolean;
  now: number;
  delaysMs: readonly number[];
}): RecoveryDecision {
  const {
    recovery,
    status,
    active,
    documentHidden,
    offline,
    controllerConflict,
    transientProofFailure,
    now,
    delaysMs,
  } = params;

  if (!recovery.armed) return { kind: "noop" };

  const pageLive = active && !documentHidden && !offline;

  if (status === "reconnecting") {
    if (!pageLive) {
      return { kind: "pause_until_live", offline, fromReconnecting: true };
    }
    const baseDelay = recovery.immediate ? 0 : (delaysMs[recovery.attempts] ?? 0);
    const dueAt = recovery.dueAt ?? now + baseDelay;
    const delayMs = Math.max(0, dueAt - now);
    return {
      kind: "schedule_reconnect",
      delayMs,
      dueAt,
      next: { ...recovery, dueAt },
    };
  }

  if (status === "connecting" || status === "preparing" || status === "connected") {
    return { kind: "noop" };
  }

  const retryable =
    status === "disconnected" ||
    (status === "failed" && !controllerConflict) ||
    (status === "unavailable" && transientProofFailure);

  if (!retryable || recovery.attempts >= delaysMs.length) {
    return {
      kind: "stop",
      retryable,
      next: { ...recovery, armed: false, dueAt: null, immediate: false },
    };
  }

  if (!pageLive) {
    return { kind: "pause_until_live", offline, fromReconnecting: false };
  }

  return {
    kind: "enter_reconnecting",
    next: { ...recovery },
  };
}

export function consumeScheduledAttempt(
  recovery: RecoveryMachineState
): RecoveryMachineState {
  return {
    ...recovery,
    immediate: false,
    dueAt: null,
    attempts: recovery.attempts + 1,
  };
}
