/**
 * Formal concurrency & recovery model of Hivra's Agent Attachment Worker Lease,
 * Activation Deadline Cleanup, Access-Change Settling, and Delete Guard.
 *
 * Grounded in:
 *  - dashboard/src/lib/agent-computers/attachment-worker.ts
 *  - dashboard/supabase/migrations/20261203030300_fix_attach_worker_leases_and_guards.sql
 *
 * Replays 4 historical Batch 4 (b93ee4e9c) bugs:
 *  1. Unserialized worker queue claim allows two concurrent cron workers on the same item.
 *  2. Activation stuck at service_started with process_running=false holds computer lease forever.
 *  3. Access change marks "restored" when observing previousGrants before dispatchedAt settles.
 *  4. Lease trigger rejects desired_state='deleted' when interrupt_reason='computer_changed'.
 */

export function buildAttachWorkerLeaseModel(faults = {}) {
  const unserializedClaim = Boolean(faults.bug_b93ee4e9c_unserialized_worker_claim);
  const omitServiceStartedCleanup = Boolean(faults.bug_b93ee4e9c_stuck_service_started_lease);
  const prematureRestored = Boolean(faults.bug_b93ee4e9c_premature_access_restored);
  const blockDeleteOnComputerChanged = Boolean(faults.bug_b93ee4e9c_delete_blocked_by_computer_changed);

  return {
    name: Object.keys(faults).length
      ? `attach-worker-lease[${Object.keys(faults).filter((k) => faults[k]).join(",")}]`
      : "attach-worker-lease[fixed]",

    initStates() {
      return [
        // Scenario A: Attach activation flow with 2 concurrent cron workers
        {
          scenario: "attach",
          worker1: "idle",
          worker2: "idle",
          leaseHeld: false,
          phase: "dispatched",
          journalPhase: "service_started",
          processRunning: false,
          deadlineSettled: false,
          accessOp: "none",
          interruptReason: "none",
          desiredState: "running",
          deleteBlocked: false,
        },
        // Scenario B: Access-change flow while dispatched grant update is in flight
        {
          scenario: "access_change",
          worker1: "idle",
          worker2: "idle",
          leaseHeld: false,
          phase: "attached",
          journalPhase: "native_protocol_available",
          processRunning: true,
          deadlineSettled: false,
          accessOp: "dispatched",
          interruptReason: "none",
          desiredState: "running",
          deleteBlocked: false,
        },
        // Scenario C: Interrupted attachment when computer authority changed and owner deletes
        {
          scenario: "interrupt_delete",
          worker1: "idle",
          worker2: "idle",
          leaseHeld: true,
          phase: "dispatched",
          journalPhase: "preparing",
          processRunning: false,
          deadlineSettled: false,
          accessOp: "none",
          interruptReason: "computer_changed",
          desiredState: "running",
          deleteBlocked: false,
        },
      ];
    },

    invariants: [
      {
        name: "SingleActiveWorkerPerItem",
        check: (s) => !(s.worker1 === "working" && s.worker2 === "working"),
      },
      {
        name: "DeleteNeverBlockedByComputerChanged",
        check: (s) => s.deleteBlocked === false,
      },
    ],

    stepInvariants: [
      {
        name: "NoPrematureRestoredBeforeDispatchSettles",
        check: (prev, _action, next) => {
          if (prev.accessOp === "dispatched" && !prev.deadlineSettled && next.accessOp === "restored") {
            return false;
          }
          return true;
        },
      },
    ],

    terminalInvariants: [
      {
        name: "NoStuckLeaseAfterSettledServiceCrash",
        check: (s) => {
          if (
            s.scenario === "attach" &&
            s.journalPhase === "service_started" &&
            !s.processRunning &&
            s.deadlineSettled
          ) {
            return s.phase === "failed" && !s.leaseHeld;
          }
          return true;
        },
      },
    ],

    transitions(s) {
      if (s.deleteBlocked) return [];

      const steps = [];

      // Scenario A: Attach activation + 2 concurrent cron workers
      if (s.scenario === "attach") {
        if (s.phase === "failed" || s.phase === "attached") return [];

        if (s.worker1 === "idle" && (unserializedClaim || !s.leaseHeld)) {
          steps.push({
            action: "Worker1ClaimLease",
            next: { ...s, worker1: "working", leaseHeld: true },
          });
        }
        if (s.worker2 === "idle" && (unserializedClaim || !s.leaseHeld)) {
          steps.push({
            action: "Worker2ClaimLease",
            next: { ...s, worker2: "working", leaseHeld: true },
          });
        }
        if (!s.deadlineSettled) {
          steps.push({
            action: "ActivationDeadlinePasses",
            next: { ...s, deadlineSettled: true },
          });
        }
        if (s.worker1 === "working") {
          const shouldFail =
            s.deadlineSettled &&
            (!omitServiceStartedCleanup || s.journalPhase === "preparing");
          if (shouldFail) {
            steps.push({
              action: "Worker1CleanUpAndFail",
              next: { ...s, worker1: "idle", leaseHeld: false, phase: "failed" },
            });
          } else if (s.deadlineSettled && omitServiceStartedCleanup) {
            // Buggy worker holds lease forever and releases nothing on settled service_started crash
            steps.push({
              action: "Worker1ReleaseWithoutCleanup",
              next: { ...s, worker1: "idle" },
            });
          } else {
            steps.push({
              action: "Worker1DeferWhileUnsettled",
              next: { ...s, worker1: "idle", leaseHeld: false },
            });
          }
        }
        if (s.worker2 === "working") {
          steps.push({
            action: "Worker2Release",
            next: { ...s, worker2: "idle", leaseHeld: s.worker1 === "working" },
          });
        }
      }

      // Scenario B: Access-change settling check
      if (s.scenario === "access_change") {
        if (s.accessOp === "ready" || s.accessOp === "restored" || s.accessOp === "failed") {
          return [];
        }
        if (!s.deadlineSettled) {
          steps.push({
            action: "AccessDeadlinePasses",
            next: { ...s, deadlineSettled: true },
          });
          if (prematureRestored) {
            steps.push({
              action: "BuggyObservePreviousGrantsPrematurely",
              next: { ...s, accessOp: "restored" },
            });
          } else {
            steps.push({
              action: "HoldAccessInProgress",
              next: { ...s, deadlineSettled: true },
            });
          }
        } else {
          steps.push({
            action: "ObservePreviousGrantsAfterSettled",
            next: { ...s, accessOp: "restored" },
          });
          steps.push({
            action: "ObserveUpdatedGrantsReady",
            next: { ...s, accessOp: "ready" },
          });
        }
      }

      // Scenario C: User deletes computer while interrupted by computer_changed
      if (s.scenario === "interrupt_delete") {
        if (s.desiredState === "deleted") return [];
        if (blockDeleteOnComputerChanged && s.interruptReason === "computer_changed") {
          steps.push({
            action: "OwnerRequestsDeleteBlockedByTrigger",
            next: { ...s, deleteBlocked: true },
          });
        } else {
          steps.push({
            action: "OwnerRequestsDeletePermitted",
            next: { ...s, desiredState: "deleted" },
          });
        }
      }

      return steps;
    },
  };
}

export const ATTACH_LEASE_HISTORICAL_MUTANTS = [
  {
    id: "bug_b93ee4e9c_unserialized_worker_claim",
    commit: "b93ee4e9c",
    expectedInvariant: "SingleActiveWorkerPerItem",
  },
  {
    id: "bug_b93ee4e9c_stuck_service_started_lease",
    commit: "b93ee4e9c",
    expectedInvariant: "NoStuckLeaseAfterSettledServiceCrash",
  },
  {
    id: "bug_b93ee4e9c_premature_access_restored",
    commit: "b93ee4e9c",
    expectedInvariant: "NoPrematureRestoredBeforeDispatchSettles",
  },
  {
    id: "bug_b93ee4e9c_delete_blocked_by_computer_changed",
    commit: "b93ee4e9c",
    expectedInvariant: "DeleteNeverBlockedByComputerChanged",
  },
];
