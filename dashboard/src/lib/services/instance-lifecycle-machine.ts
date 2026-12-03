export type InstanceLifecycleStatus =
  | "creating"
  | "provisioning"
  | "running"
  | "sleeping"
  | "waking"
  | "stopped"
  | "standby"
  | "archived"
  | "failed"
  | "destroying"
  | "deleted";

export interface InstanceLifecycleState {
  status: InstanceLifecycleStatus;
  generation: number;
  activeLeaseId: string | null;
  lastError: string | null;
}

export type InstanceLifecycleEvent =
  | { type: "PROVISION_STARTED"; leaseId: string }
  | { type: "PROVISION_SUCCEEDED"; leaseId: string }
  | { type: "PROVISION_FAILED"; leaseId: string; error: string }
  | { type: "SLEEP_REQUESTED" }
  | { type: "SLEEP_COMPLETED" }
  | { type: "WAKE_REQUESTED"; leaseId: string }
  | { type: "WAKE_COMPLETED"; leaseId: string }
  | { type: "WAKE_FAILED"; leaseId: string; error: string }
  | { type: "STOP_COMPLETED" }
  | { type: "ENTER_STANDBY" }
  | { type: "ARCHIVE_COMPLETED" }
  | { type: "RESTORE_STARTED"; leaseId: string }
  | { type: "DESTROY_REQUESTED"; leaseId: string }
  | { type: "DESTROY_COMPLETED"; leaseId: string };

export interface LifecycleTransitionResult {
  ok: boolean;
  next: InstanceLifecycleState;
  reason?: string;
}

export const ALLOWED_LIFECYCLE_EDGES: Readonly<
  Record<InstanceLifecycleStatus, readonly InstanceLifecycleStatus[]>
> = {
  creating: ["provisioning", "failed", "destroying"],
  provisioning: ["running", "failed", "destroying"],
  running: ["sleeping", "stopped", "standby", "failed", "destroying"],
  sleeping: ["waking", "archived", "stopped", "destroying"],
  waking: ["running", "sleeping", "failed", "destroying"],
  stopped: ["waking", "archived", "destroying"],
  standby: ["waking", "running", "archived", "destroying"],
  archived: ["provisioning", "destroying"],
  failed: ["provisioning", "waking", "destroying"],
  destroying: ["deleted"],
  deleted: [],
};

export function canTransitionInstanceStatus(
  from: InstanceLifecycleStatus,
  to: InstanceLifecycleStatus
): boolean {
  return ALLOWED_LIFECYCLE_EDGES[from].includes(to);
}

function reject(state: InstanceLifecycleState, reason: string): LifecycleTransitionResult {
  return { ok: false, next: state, reason };
}

function accept(
  state: InstanceLifecycleState,
  patch: Partial<InstanceLifecycleState>
): LifecycleTransitionResult {
  return {
    ok: true,
    next: {
      ...state,
      ...patch,
      generation: state.generation + 1,
    },
  };
}

export function transitionInstanceLifecycle(
  state: InstanceLifecycleState,
  event: InstanceLifecycleEvent
): LifecycleTransitionResult {
  if (state.status === "deleted") {
    return reject(state, "Cannot transition a deleted instance.");
  }

  switch (event.type) {
    case "PROVISION_STARTED": {
      if (!canTransitionInstanceStatus(state.status, "provisioning")) {
        return reject(state, `Cannot start provisioning from ${state.status}.`);
      }
      if (state.activeLeaseId && state.activeLeaseId !== event.leaseId) {
        return reject(state, "Another lease owns this instance.");
      }
      return accept(state, {
        status: "provisioning",
        activeLeaseId: event.leaseId,
        lastError: null,
      });
    }

    case "PROVISION_SUCCEEDED": {
      if (state.status !== "provisioning") {
        return reject(state, `Cannot complete provisioning from ${state.status}.`);
      }
      if (state.activeLeaseId !== event.leaseId) {
        return reject(state, "Stale provisioning lease cannot mark instance running.");
      }
      return accept(state, {
        status: "running",
        activeLeaseId: null,
        lastError: null,
      });
    }

    case "PROVISION_FAILED": {
      if (state.status !== "provisioning" && state.status !== "creating") {
        return reject(state, `Cannot fail provisioning from ${state.status}.`);
      }
      if (state.activeLeaseId && state.activeLeaseId !== event.leaseId) {
        return reject(state, "Stale lease cannot fail provisioning.");
      }
      return accept(state, {
        status: "failed",
        activeLeaseId: null,
        lastError: event.error,
      });
    }

    case "SLEEP_REQUESTED": {
      if (state.status !== "running") {
        return reject(state, `Cannot sleep from ${state.status}.`);
      }
      if (state.activeLeaseId !== null) {
        return reject(state, "Cannot sleep while an active lease is held.");
      }
      return accept(state, { status: "sleeping", lastError: null });
    }

    case "SLEEP_COMPLETED": {
      if (state.status !== "sleeping" && state.status !== "running") {
        return reject(state, `Cannot complete sleep from ${state.status}.`);
      }
      return accept(state, { status: "sleeping", activeLeaseId: null });
    }

    case "WAKE_REQUESTED": {
      if (!canTransitionInstanceStatus(state.status, "waking")) {
        return reject(state, `Cannot wake from ${state.status}.`);
      }
      if (state.activeLeaseId && state.activeLeaseId !== event.leaseId) {
        return reject(state, "Another wake or operation lease is already active.");
      }
      return accept(state, {
        status: "waking",
        activeLeaseId: event.leaseId,
        lastError: null,
      });
    }

    case "WAKE_COMPLETED": {
      if (state.status !== "waking") {
        return reject(state, `Cannot complete wake from ${state.status}.`);
      }
      if (state.activeLeaseId !== event.leaseId) {
        return reject(state, "Stale wake lease cannot mark instance running.");
      }
      return accept(state, {
        status: "running",
        activeLeaseId: null,
        lastError: null,
      });
    }

    case "WAKE_FAILED": {
      if (state.status !== "waking") {
        return reject(state, `Cannot fail wake from ${state.status}.`);
      }
      if (state.activeLeaseId !== event.leaseId) {
        return reject(state, "Stale wake lease cannot fail wake.");
      }
      return accept(state, {
        status: "failed",
        activeLeaseId: null,
        lastError: event.error,
      });
    }

    case "STOP_COMPLETED": {
      if (!canTransitionInstanceStatus(state.status, "stopped")) {
        return reject(state, `Cannot stop from ${state.status}.`);
      }
      return accept(state, { status: "stopped", activeLeaseId: null });
    }

    case "ENTER_STANDBY": {
      if (!canTransitionInstanceStatus(state.status, "standby")) {
        return reject(state, `Cannot enter standby from ${state.status}.`);
      }
      return accept(state, { status: "standby", activeLeaseId: null });
    }

    case "ARCHIVE_COMPLETED": {
      if (!canTransitionInstanceStatus(state.status, "archived")) {
        return reject(state, `Cannot archive from ${state.status}.`);
      }
      return accept(state, { status: "archived", activeLeaseId: null });
    }

    case "RESTORE_STARTED": {
      if (state.status !== "archived") {
        return reject(state, `Cannot restore from ${state.status}.`);
      }
      return accept(state, {
        status: "provisioning",
        activeLeaseId: event.leaseId,
        lastError: null,
      });
    }

    case "DESTROY_REQUESTED": {
      if (state.status === "destroying") {
        return reject(state, "Instance is already destroying.");
      }
      return accept(state, {
        status: "destroying",
        activeLeaseId: event.leaseId,
      });
    }

    case "DESTROY_COMPLETED": {
      if (state.status !== "destroying") {
        return reject(state, `Cannot complete destroy from ${state.status}.`);
      }
      if (state.activeLeaseId !== event.leaseId) {
        return reject(state, "Stale destroy lease cannot mark instance deleted.");
      }
      return accept(state, {
        status: "deleted",
        activeLeaseId: null,
        lastError: null,
      });
    }
  }
}
