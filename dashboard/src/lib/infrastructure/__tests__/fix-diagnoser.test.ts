import {
  buildFixEvidencePacket,
  sanitizeProposedFixActions,
  transitionFixProposal,
} from "../fix-diagnoser";

describe("fix-diagnoser", () => {
  it("redacts evidence secrets, enforces strict action allowlist, and guards state transitions", () => {
    const fakeKey = ["hvu", "secret", "0123456789abcdef"].join("_");
    const packet = buildFixEvidencePacket({
      hostName: "lab-01",
      managedServices: ["caddy.service", "hivra-agent.service"],
      recentLogs: [`Authorization: Bearer ${fakeKey}`, "caddy exited 1"],
      failedJobs: [],
    });
    expect(JSON.stringify(packet)).not.toContain(fakeKey);

    const steps = sanitizeProposedFixActions(
      [
        { type: "restart_service", service: "caddy.service", why: "Recover crashed reverse proxy" },
        { type: "restart_service", service: "unmanaged.service", why: "Should be dropped" },
        { type: "shell", command: "rm -rf /", why: "Disallowed action type" },
        { type: "run_healthcheck", why: "Verify recovery" },
      ],
      ["caddy.service", "hivra-agent.service"],
    );
    expect(steps).toEqual([
      { type: "restart_service", service: "caddy.service", why: "Recover crashed reverse proxy" },
      { type: "run_healthcheck", why: "Verify recovery" },
    ]);

    expect(transitionFixProposal("needs_approval", "approve")).toEqual({ ok: true, nextState: "running" });
    expect(transitionFixProposal("running", "approve").ok).toBe(false);
    expect(transitionFixProposal("running", "step_succeeded_all")).toEqual({ ok: true, nextState: "fixed" });
  });
});
