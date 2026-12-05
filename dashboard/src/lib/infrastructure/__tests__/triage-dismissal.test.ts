import { applyTriagePolicy, dismissTriageIssues } from "../triage-dismissal";

describe("recurrence-aware triage dismissal", () => {
  it("hides dismissed occurrences, resurfaces new occurrences, and downgrades maintenance issues", () => {
    const issueA = { id: "host-1-disk", severity: "critical" as const, title: "Disk 96%", since: "2026-12-04T10:00:00Z" };
    const issueB = { id: "host-2-offline", severity: "warning" as const, title: "Offline", since: "2026-12-04T11:00:00Z", inMaintenance: true };

    const dismissed = dismissTriageIssues([issueA, issueB], {}, ["host-1-disk"]);
    expect(dismissed).toEqual({ "host-1-disk": "2026-12-04T10:00:00Z" });

    // Same occurrence stays hidden; maintenance issue downgraded to notice
    const visible1 = applyTriagePolicy([issueA, issueB], dismissed);
    expect(visible1).toHaveLength(1);
    expect(visible1[0].id).toBe("host-2-offline");
    expect(visible1[0].severity).toBe("notice");

    // New occurrence with updated since timestamp automatically resurfaces
    const recurredA = { ...issueA, since: "2026-12-04T18:00:00Z" };
    const visible2 = applyTriagePolicy([recurredA, issueB], dismissed);
    expect(visible2.map((i) => i.id)).toEqual(["host-1-disk", "host-2-offline"]);
  });
});
