import { evaluateHostPosture } from "../host-posture";

describe("evaluateHostPosture", () => {
  const now = Date.parse("2026-12-04T20:00:00.000Z");

  it("scores a hardened host as grade A (100)", () => {
    const report = evaluateHostPosture(
      {
        lastSeenAt: "2026-12-04T19:55:00.000Z",
        sshPasswordAuthEnabled: false,
        sshRootPasswordLoginEnabled: false,
        firewallEnabled: true,
        failedSshSignIns24h: 2,
        publicPorts: [{ port: 443, proto: "tcp" }],
        pendingSecurityUpdates: 0,
        autoSecurityUpdatesEnabled: true,
        rebootRequired: false,
      },
      now,
    );
    expect(report.state).toBe("scored");
    expect(report.score).toBe(100);
    expect(report.grade).toBe("A");
  });

  it("penalizes exposed databases, SSH password auth, and missing firewall", () => {
    const report = evaluateHostPosture(
      {
        lastSeenAt: "2026-12-04T19:55:00.000Z",
        sshPasswordAuthEnabled: true,
        sshRootPasswordLoginEnabled: true,
        firewallEnabled: false,
        publicPorts: [{ port: 5432, proto: "tcp" }, { port: 23, proto: "tcp" }],
        pendingSecurityUpdates: 5,
      },
      now,
    );
    expect(report.state).toBe("scored");
    expect(report.grade).toBe("F");
    expect(report.score).toBeLessThan(60);
  });

  it("reports waiting when no facts exist and stale when lastSeenAt is > 24h old", () => {
    expect(evaluateHostPosture({ lastSeenAt: null }, now).state).toBe("waiting");
    expect(
      evaluateHostPosture(
        { lastSeenAt: "2026-12-01T00:00:00.000Z", firewallEnabled: true },
        now,
      ).state,
    ).toBe("stale");

    const sparse = evaluateHostPosture(
      { lastSeenAt: "2026-12-04T19:55:00.000Z", firewallEnabled: true, failedSshSignIns24h: Number.NaN },
      now,
    );
    expect(sparse.state).toBe("waiting");
    expect(sparse.checks.find((c) => c.key === "failed_ssh_signins")?.status).toBe("unknown");
  });
});
