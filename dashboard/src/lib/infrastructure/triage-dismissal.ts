export type TriageSeverity = "critical" | "warning" | "notice";

export interface TriageIssue {
  id: string;
  severity: TriageSeverity;
  title: string;
  since: string | null;
  inMaintenance?: boolean;
}

export type DismissedIssuesMap = Record<string, string | null>;

export function applyTriagePolicy(
  issues: readonly TriageIssue[],
  dismissed: DismissedIssuesMap = {},
): TriageIssue[] {
  const out: TriageIssue[] = [];
  for (const issue of issues) {
    const normalized: TriageIssue = issue.inMaintenance
      ? { ...issue, severity: "notice" }
      : issue;
    if (Object.prototype.hasOwnProperty.call(dismissed, normalized.id)) {
      if (dismissed[normalized.id] === normalized.since) {
        continue;
      }
    }
    out.push(normalized);
  }
  const rank: Record<TriageSeverity, number> = { critical: 0, warning: 1, notice: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

export function dismissTriageIssues(
  currentIssues: readonly TriageIssue[],
  existingDismissed: DismissedIssuesMap,
  idsToDismiss: readonly string[],
): DismissedIssuesMap {
  const currentById = new Map(currentIssues.map((i) => [i.id, i]));
  const next: DismissedIssuesMap = {};
  for (const [id, since] of Object.entries(existingDismissed)) {
    if (currentById.has(id)) {
      next[id] = since;
    }
  }
  for (const id of idsToDismiss) {
    const found = currentById.get(id);
    if (found) {
      next[id] = found.since;
    }
  }
  return next;
}
