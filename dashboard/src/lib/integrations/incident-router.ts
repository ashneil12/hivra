export interface OngoingProblem {
  dedupeKey: string;
  title: string;
  severity: "critical" | "high" | "medium";
  detail: string;
}

export interface TrackedExternalIncident {
  dedupeKey: string;
  externalId: string;
  state: "open" | "resolved";
}

export interface ReconcileIncidentsResult {
  opened: string[];
  closed: string[];
  failed: Array<{ dedupeKey: string; action: "open" | "close"; error: string }>;
}

export async function reconcileIncidents(params: {
  ongoing: readonly OngoingProblem[];
  existing: readonly TrackedExternalIncident[];
  openExternal: (problem: OngoingProblem) => Promise<string>;
  closeExternal: (externalId: string, reason: string) => Promise<void>;
}): Promise<ReconcileIncidentsResult> {
  const ongoingByKey = new Map(params.ongoing.map((p) => [p.dedupeKey, p]));
  const openByKey = new Map(
    params.existing.filter((e) => e.state === "open").map((e) => [e.dedupeKey, e]),
  );

  const opened: string[] = [];
  const closed: string[] = [];
  const failed: Array<{ dedupeKey: string; action: "open" | "close"; error: string }> = [];

  for (const problem of params.ongoing) {
    if (openByKey.has(problem.dedupeKey)) continue;
    try {
      await params.openExternal(problem);
      opened.push(problem.dedupeKey);
    } catch (err) {
      failed.push({
        dedupeKey: problem.dedupeKey,
        action: "open",
        error: err instanceof Error ? err.message : "Failed to open external incident.",
      });
    }
  }

  for (const incident of openByKey.values()) {
    if (ongoingByKey.has(incident.dedupeKey)) continue;
    try {
      await params.closeExternal(incident.externalId, "Recovered automatically during reconciliation sweep.");
      closed.push(incident.dedupeKey);
    } catch (err) {
      failed.push({
        dedupeKey: incident.dedupeKey,
        action: "close",
        error: err instanceof Error ? err.message : "Failed to close external incident.",
      });
    }
  }

  return { opened, closed, failed };
}
