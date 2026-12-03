/**
 * Formal state-machine model of Hivra's Wake / Sleep / Ingress-Drain /
 * Scoped-Host-Slot-Release / SSH-Retry lifecycle.
 *
 * Grounded in:
 *  - dashboard/src/lib/hivra/agent-wake.ts (SSH retry stage fence & scoped slot release)
 *  - dashboard/src/lib/hivra/agent-sleep-scripts.ts (host ingress drain release after verified fixup)
 *  - dashboard/src/app/dashboard/agent/[id]/page.tsx (typing pre-wake retained through sleep completion)
 *
 * Replays 4 historical production/Canary bugs:
 *  1. ced7691be (PR #947): retrying wake SSH after handshake/dispatch replays a dispatched wake.
 *  2. 875b145c8 (PR #960): verified wake forgets to release the host ingress drain.
 *  3. 2f3503e6d (PR #973): inline wake slot release on cold boot allows over-admission.
 *  4. 4804fceb5 (PR #959): sleep completion drops an in-flight typing pre-wake intent.
 */

export function buildWakeSleepModel(faults = {}) {
  const retryAfterDispatch = Boolean(faults.bug_ced7691be_retry_after_dispatch);
  const skipDrainRelease = Boolean(faults.bug_875b145c8_missing_drain_release);
  const releaseSlotOnColdBoot = Boolean(faults.bug_2f3503e6d_inline_slot_release_on_cold_boot);
  const dropTypingOnSleepComplete = Boolean(faults.bug_4804fceb5_drop_typing_wake_on_sleep_complete);

  return {
    name: Object.keys(faults).length
      ? `wake-sleep-lifecycle[${Object.keys(faults).filter((k) => faults[k]).join(",")}]`
      : "wake-sleep-lifecycle[fixed]",

    initStates() {
      return [
        {
          vmState: "sleeping_in_progress",
          sleepKind: "saved_state",
          ingressDrained: true,
          typingWakeRequested: false,
          sshStage: "idle",
          sshAttempt: 0,
          dispatchedCount: 0,
          slotHeld: false,
          slotReleasedInline: false,
          coldBootActive: false,
          wakeDone: false,
        },
        {
          vmState: "asleep_saved_state",
          sleepKind: "saved_state",
          ingressDrained: true,
          typingWakeRequested: false,
          sshStage: "idle",
          sshAttempt: 0,
          dispatchedCount: 0,
          slotHeld: false,
          slotReleasedInline: false,
          coldBootActive: false,
          wakeDone: false,
        },
        {
          vmState: "asleep_cold",
          sleepKind: "cold_boot",
          ingressDrained: true,
          typingWakeRequested: false,
          sshStage: "idle",
          sshAttempt: 0,
          dispatchedCount: 0,
          slotHeld: false,
          slotReleasedInline: false,
          coldBootActive: false,
          wakeDone: false,
        },
      ];
    },

    invariants: [
      {
        name: "NoReplayedDispatchedWake",
        check: (s) => s.dispatchedCount <= 1,
      },
      {
        name: "NoColdBootSlotOverAdmission",
        check: (s) => !(s.coldBootActive && s.slotReleasedInline),
      },
    ],

    stepInvariants: [
      {
        name: "NoDroppedTypingWakeThroughSleep",
        check: (prev, action, next) => {
          if (action === "SleepCompletes" && prev.typingWakeRequested) {
            return next.typingWakeRequested === true;
          }
          return true;
        },
      },
    ],

    terminalInvariants: [
      {
        name: "NoPermanentIngressDrain",
        check: (s) => {
          if (s.vmState === "running" && s.wakeDone) {
            return s.ingressDrained === false;
          }
          return true;
        },
      },
      {
        name: "NoOrphanedTypingWakeWhileAsleep",
        check: (s) => {
          if (s.typingWakeRequested && (s.vmState === "asleep_saved_state" || s.vmState === "asleep_cold")) {
            return s.sshStage !== "idle";
          }
          return true;
        },
      },
    ],

    transitions(s) {
      if (s.wakeDone || s.sshStage === "failed_terminal") return [];

      const steps = [];

      // User starts typing while sleep is finishing
      if (s.vmState === "sleeping_in_progress" && !s.typingWakeRequested) {
        steps.push({
          action: "OwnerTypingPreWake",
          next: { ...s, typingWakeRequested: true },
        });
      }

      // Sleep completes and lands in asleep_saved_state
      if (s.vmState === "sleeping_in_progress") {
        steps.push({
          action: "SleepCompletes",
          next: {
            ...s,
            vmState: "asleep_saved_state",
            typingWakeRequested: dropTypingOnSleepComplete ? false : s.typingWakeRequested,
          },
        });
      }

      // Wake begins from an asleep state
      if ((s.vmState === "asleep_saved_state" || s.vmState === "asleep_cold") && s.sshStage === "idle") {
        // SSH connect refused before handshake
        steps.push({
          action: "WakeSshConnectRefused",
          next: {
            ...s,
            sshStage: "connect_failed",
            sshAttempt: s.sshAttempt + 1,
          },
        });
        // SSH handshake succeeds and wake script is dispatched on host
        steps.push({
          action: "WakeSshDispatched",
          next: {
            ...s,
            sshStage: "dispatched",
            sshAttempt: s.sshAttempt + 1,
            dispatchedCount: s.dispatchedCount + 1,
            slotHeld: true,
            coldBootActive: s.vmState === "asleep_cold",
          },
        });
      }

      // Retry after connect_failed is always allowed up to 2 attempts
      if (s.sshStage === "connect_failed" && s.sshAttempt < 2) {
        steps.push({
          action: "RetryAfterConnectFailure",
          next: {
            ...s,
            sshStage: "dispatched",
            sshAttempt: s.sshAttempt + 1,
            dispatchedCount: s.dispatchedCount + 1,
            slotHeld: true,
            coldBootActive: s.vmState === "asleep_cold",
          },
        });
        steps.push({
          action: "ExhaustConnectRetries",
          next: { ...s, sshStage: "failed_terminal" },
        });
      }

      // After dispatch, connection can drop (ECONNRESET at stage ready/command) OR fixup can succeed/fail
      if (s.sshStage === "dispatched") {
        if (retryAfterDispatch && s.sshAttempt < 2) {
          steps.push({
            action: "BuggyRetryAfterDispatchDrop",
            next: {
              ...s,
              sshAttempt: s.sshAttempt + 1,
              dispatchedCount: s.dispatchedCount + 1,
            },
          });
        } else {
          steps.push({
            action: "AbortAfterPostDispatchDrop",
            next: { ...s, sshStage: "failed_terminal", slotHeld: false, coldBootActive: false },
          });
        }

        // Inline slot release decision during restore
        const canReleaseInline = s.sleepKind === "saved_state" || releaseSlotOnColdBoot;
        if (canReleaseInline && s.slotHeld && !s.slotReleasedInline) {
          steps.push({
            action: "ReleaseScopedSlotInline",
            next: { ...s, slotHeld: false, slotReleasedInline: true },
          });
        }

        // Guest fixup fails -> must NOT release ingress drain
        steps.push({
          action: "GuestFixupFailed",
          next: {
            ...s,
            sshStage: "failed_terminal",
            slotHeld: false,
            coldBootActive: false,
          },
        });

        // Guest fixup succeeds -> VM running, drain released (unless buggy)
        steps.push({
          action: "WakeVerifiedAfterFixup",
          next: {
            ...s,
            vmState: "running",
            sshStage: "verified",
            ingressDrained: skipDrainRelease ? s.ingressDrained : false,
            slotHeld: false,
            coldBootActive: false,
            wakeDone: true,
          },
        });
      }

      return steps;
    },
  };
}

export const WAKE_SLEEP_HISTORICAL_MUTANTS = [
  {
    id: "bug_ced7691be_retry_after_dispatch",
    commit: "ced7691be",
    expectedInvariant: "NoReplayedDispatchedWake",
  },
  {
    id: "bug_875b145c8_missing_drain_release",
    commit: "875b145c8",
    expectedInvariant: "NoPermanentIngressDrain",
  },
  {
    id: "bug_2f3503e6d_inline_slot_release_on_cold_boot",
    commit: "2f3503e6d",
    expectedInvariant: "NoColdBootSlotOverAdmission",
  },
  {
    id: "bug_4804fceb5_drop_typing_wake_on_sleep_complete",
    commit: "4804fceb5",
    expectedInvariant: "NoDroppedTypingWakeThroughSleep",
  },
];
