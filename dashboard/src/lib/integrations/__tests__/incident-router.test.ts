import { reconcileIncidents } from "../incident-router";

describe("incident-router", () => {
  it("opens newly active problems and auto-closes recovered incidents", async () => {
    const opened: string[] = [];
    const closed: string[] = [];

    const res = await reconcileIncidents({
      ongoing: [
        { dedupeKey: "host:h1:offline", title: "h1 offline", severity: "high", detail: "Missed heartbeats" },
        { dedupeKey: "host:h2:disk", title: "h2 disk 96%", severity: "critical", detail: "Low space" },
      ],
      existing: [
        { dedupeKey: "host:h1:offline", externalId: "pd-1", state: "open" },
        { dedupeKey: "host:h3:offline", externalId: "pd-3", state: "open" },
      ],
      openExternal: async (p) => {
        opened.push(p.dedupeKey);
        return "pd-new";
      },
      closeExternal: async (extId) => {
        closed.push(extId);
      },
    });

    expect(res.opened).toEqual(["host:h2:disk"]);
    expect(res.closed).toEqual(["host:h3:offline"]);
    expect(res.failed).toEqual([]);
    expect(opened).toEqual(["host:h2:disk"]);
    expect(closed).toEqual(["pd-3"]);
  });
});
