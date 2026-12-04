export const DEFAULT_FAILOVER_PROBE_BATCH_SIZE = 3;

export interface ProxmoxCandidateUnavailableError {
  status: number;
  message: string;
  error?: Record<string, unknown>;
}

export interface ProxmoxCandidateVmidExhaustion {
  targetId: string | null;
  vmidStart: number;
  vmidEnd: number;
  occupiedCount: number;
  maxInstances: number;
}

export type ProxmoxCandidateSyncDisposition =
  | { kind: "eligible" }
  | { kind: "excluded" }
  | {
      kind: "unconfigured";
      targetId: string | null;
      unavailable: ProxmoxCandidateUnavailableError;
    };

export type ProxmoxCandidateProbeOutcome<TSelected, TCapacityError = Error> =
  | { kind: "selected"; value: TSelected }
  | { kind: "fatal"; status: number; message: string }
  | {
      kind: "capacity";
      error: TCapacityError;
      targetId: string | null;
    }
  | {
      kind: "vmid_exhausted";
      exhaustion: ProxmoxCandidateVmidExhaustion;
    }
  | {
      kind: "unavailable";
      unavailable: ProxmoxCandidateUnavailableError;
    };

export type ProxmoxCandidateSelectionResult<TSelected, TCapacityError = Error> =
  | { kind: "selected"; value: TSelected }
  | { kind: "fatal"; status: number; message: string }
  | {
      kind: "exhausted";
      lastCapacityError: {
        error: TCapacityError;
        targetId: string | null;
      } | null;
      lastVmidExhaustion: ProxmoxCandidateVmidExhaustion | null;
      lastUnavailable: ProxmoxCandidateUnavailableError | null;
      unconfiguredTargetIds: string[];
    };

type ResolvedBatchSlot<TCandidate, TSelected, TCapacityError> =
  | { kind: "sync"; candidate: TCandidate; disposition: Exclude<ProxmoxCandidateSyncDisposition, { kind: "eligible" }> }
  | { kind: "probed"; candidate: TCandidate; outcome: ProxmoxCandidateProbeOutcome<TSelected, TCapacityError> };

/**
 * Probe ranked Proxmox placement candidates while preserving strict priority
 * order and error precedence.
 *
 * The first eligible candidate is always probed singly so happy-path launches
 * incur zero extra probes on standby hosts. If the primary candidate fails,
 * remaining eligible candidates are probed in bounded parallel batches (default
 * 3) and folded strictly in original ranked order.
 */
export async function probeProxmoxCandidatesWithFailover<
  TCandidate,
  TSelected,
  TCapacityError = Error,
>(params: {
  candidates: readonly TCandidate[];
  classifySync: (candidate: TCandidate) => ProxmoxCandidateSyncDisposition;
  probeEligible: (
    candidate: TCandidate,
  ) => Promise<ProxmoxCandidateProbeOutcome<TSelected, TCapacityError>>;
  onSyncSkipped?: (
    candidate: TCandidate,
    disposition: Exclude<ProxmoxCandidateSyncDisposition, { kind: "eligible" }>,
  ) => void;
  failoverBatchSize?: number;
}): Promise<ProxmoxCandidateSelectionResult<TSelected, TCapacityError>> {
  const batchSize = Math.max(1, params.failoverBatchSize ?? DEFAULT_FAILOVER_PROBE_BATCH_SIZE);
  let lastCapacityError: {
    error: TCapacityError;
    targetId: string | null;
  } | null = null;
  let lastVmidExhaustion: ProxmoxCandidateVmidExhaustion | null = null;
  let lastUnavailable: ProxmoxCandidateUnavailableError | null = null;
  const unconfiguredTargetIds: string[] = [];

  const foldSyncSkip = (
    candidate: TCandidate,
    disposition: Exclude<ProxmoxCandidateSyncDisposition, { kind: "eligible" }>,
  ): void => {
    params.onSyncSkipped?.(candidate, disposition);
    if (disposition.kind === "unconfigured") {
      lastUnavailable = disposition.unavailable;
      if (disposition.targetId && !unconfiguredTargetIds.includes(disposition.targetId)) {
        unconfiguredTargetIds.push(disposition.targetId);
      }
    }
  };

  const foldProbeOutcome = (
    outcome: ProxmoxCandidateProbeOutcome<TSelected, TCapacityError>,
  ): { kind: "selected"; value: TSelected } | { kind: "fatal"; status: number; message: string } | null => {
    switch (outcome.kind) {
      case "selected":
        return { kind: "selected", value: outcome.value };
      case "fatal":
        return { kind: "fatal", status: outcome.status, message: outcome.message };
      case "capacity":
        lastCapacityError = { error: outcome.error, targetId: outcome.targetId };
        return null;
      case "vmid_exhausted":
        lastVmidExhaustion = outcome.exhaustion;
        return null;
      case "unavailable":
        lastUnavailable = outcome.unavailable;
        return null;
    }
  };

  let cursor = 0;
  let primaryProbed = false;

  while (cursor < params.candidates.length) {
    const targetEligibleCount = primaryProbed ? batchSize : 1;
    const pendingSlots: Array<
      | { kind: "sync"; candidate: TCandidate; disposition: Exclude<ProxmoxCandidateSyncDisposition, { kind: "eligible" }> }
      | { kind: "eligible"; candidate: TCandidate; probeIndex: number }
    > = [];
    const eligibleToProbe: TCandidate[] = [];

    while (cursor < params.candidates.length && eligibleToProbe.length < targetEligibleCount) {
      const candidate = params.candidates[cursor++];
      const disposition = params.classifySync(candidate);
      if (disposition.kind === "eligible") {
        pendingSlots.push({ kind: "eligible", candidate, probeIndex: eligibleToProbe.length });
        eligibleToProbe.push(candidate);
      } else {
        pendingSlots.push({ kind: "sync", candidate, disposition });
      }
    }

    if (eligibleToProbe.length > 0) {
      primaryProbed = true;
    }

    const probeOutcomes =
      eligibleToProbe.length === 1
        ? [await params.probeEligible(eligibleToProbe[0])]
        : eligibleToProbe.length > 1
          ? await Promise.all(eligibleToProbe.map((candidate) => params.probeEligible(candidate)))
          : [];

    const resolvedSlots: ResolvedBatchSlot<TCandidate, TSelected, TCapacityError>[] = pendingSlots.map((slot) =>
      slot.kind === "sync"
        ? slot
        : { kind: "probed", candidate: slot.candidate, outcome: probeOutcomes[slot.probeIndex] },
    );

    for (const slot of resolvedSlots) {
      if (slot.kind === "sync") {
        foldSyncSkip(slot.candidate, slot.disposition);
        continue;
      }
      const terminal = foldProbeOutcome(slot.outcome);
      if (terminal) {
        return terminal;
      }
    }
  }

  return {
    kind: "exhausted",
    lastCapacityError,
    lastVmidExhaustion,
    lastUnavailable,
    unconfiguredTargetIds,
  };
}
