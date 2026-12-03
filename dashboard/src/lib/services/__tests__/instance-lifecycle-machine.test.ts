import {
  canTransitionInstanceStatus,
  transitionInstanceLifecycle,
  type InstanceLifecycleState,
} from "../instance-lifecycle-machine";

describe("instance-lifecycle-machine", () => {
  test("enforces lease fencing across provisioning, wake, and destroy", () => {
    let state: InstanceLifecycleState = {
      status: "creating",
      generation: 0,
      activeLeaseId: null,
      lastError: null,
    };

    const p1 = transitionInstanceLifecycle(state, { type: "PROVISION_STARTED", leaseId: "lease-1" });
    expect(p1.ok).toBe(true);
    state = p1.next;
    expect(state).toEqual({ status: "provisioning", generation: 1, activeLeaseId: "lease-1", lastError: null });

    // Stale lease cannot complete provisioning
    const stale = transitionInstanceLifecycle(state, { type: "PROVISION_SUCCEEDED", leaseId: "lease-other" });
    expect(stale.ok).toBe(false);
    expect(stale.next).toBe(state);

    const p2 = transitionInstanceLifecycle(state, { type: "PROVISION_SUCCEEDED", leaseId: "lease-1" });
    expect(p2.ok).toBe(true);
    state = p2.next;
    expect(state.status).toBe("running");
    expect(state.activeLeaseId).toBeNull();

    // Sleep -> wake -> running
    state = transitionInstanceLifecycle(state, { type: "SLEEP_REQUESTED" }).next;
    expect(state.status).toBe("sleeping");

    const w1 = transitionInstanceLifecycle(state, { type: "WAKE_REQUESTED", leaseId: "wake-1" });
    expect(w1.ok).toBe(true);
    state = w1.next;

    // Concurrent wake from second lease rejected
    const wDup = transitionInstanceLifecycle(state, { type: "WAKE_REQUESTED", leaseId: "wake-2" });
    expect(wDup.ok).toBe(false);

    state = transitionInstanceLifecycle(state, { type: "WAKE_COMPLETED", leaseId: "wake-1" }).next;
    expect(state.status).toBe("running");

    // Destroy -> deleted is terminal
    state = transitionInstanceLifecycle(state, { type: "DESTROY_REQUESTED", leaseId: "del-1" }).next;
    expect(state.status).toBe("destroying");
    state = transitionInstanceLifecycle(state, { type: "DESTROY_COMPLETED", leaseId: "del-1" }).next;
    expect(state.status).toBe("deleted");

    const afterDelete = transitionInstanceLifecycle(state, { type: "WAKE_REQUESTED", leaseId: "wake-3" });
    expect(afterDelete.ok).toBe(false);
    expect(canTransitionInstanceStatus("deleted", "running")).toBe(false);
  });
});
