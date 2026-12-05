import { parseStaleServiceReport, planStaleServiceRestart } from "../stale-services";

describe("stale-services", () => {
  it("validates systemd unit names, isolates disruptive services, and flags kernel reboots", () => {
    const parsed = parseStaleServiceReport({
      services: [
        { unit: "caddy.service", processes: 1, files: ["/usr/lib/libssl.so.3"] },
        { unit: "docker.service", processes: 4, files: ["/usr/lib/libc.so.6"] },
        { unit: "bad;rm -rf /.service", processes: 1, files: [] },
      ],
      reboot: [{ kind: "kernel", detail: "6.8.0-49 installed" }],
      kernel: "6.8.0-45",
      newestKernel: "6.8.0-49",
    });

    expect(parsed).not.toBeNull();
    if (!parsed) return;
    expect(parsed.services.map((s) => s.unit)).toEqual(["caddy.service", "docker.service"]);

    const plan = planStaleServiceRestart(parsed);
    expect(plan.restartUnits).toEqual(["caddy.service"]);
    expect(plan.deferredDisruptiveUnits).toEqual(["docker.service"]);
    expect(plan.rebootRecommended).toBe(true);
  });
});
