/** @jest-environment node */

class FakeCapacityError extends Error {
  readonly code = "PROXMOX_TENANT_CAPACITY_REACHED";
  readonly status = 503;
  constructor(
    public readonly currentInstances: number,
    public readonly maxInstances: number,
  ) {
    super(`capacity ${currentInstances}/${maxInstances}`);
  }
}
import {
  probeProxmoxCandidatesWithFailover,
  type ProxmoxCandidateProbeOutcome,
} from "../proxmox-placement-probe";

interface StubCandidate {
  id: string;
  excluded?: boolean;
  unconfigured?: boolean;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("probeProxmoxCandidatesWithFailover", () => {
  it("probes only the first eligible candidate when it succeeds (strict happy-path short-circuit)", async () => {
    const probed: string[] = [];
    const skipped: string[] = [];

    const result = await probeProxmoxCandidatesWithFailover<StubCandidate, string>({
      candidates: [
        { id: "host-1" },
        { id: "host-2" },
        { id: "host-3", unconfigured: true },
        { id: "host-4" },
      ],
      classifySync: (c) =>
        c.unconfigured
          ? { kind: "unconfigured", targetId: c.id, unavailable: { status: 503, message: "unconfigured" } }
          : { kind: "eligible" },
      onSyncSkipped: (c) => skipped.push(c.id),
      probeEligible: async (c) => {
        probed.push(c.id);
        return { kind: "selected", value: c.id };
      },
    });

    expect(result).toEqual({ kind: "selected", value: "host-1" });
    expect(probed).toEqual(["host-1"]);
    expect(skipped).toEqual([]);
  });

  it("parallelizes failover candidates in batches of 3 and picks the highest-priority winner even if a lower-priority candidate resolves first", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<ProxmoxCandidateProbeOutcome<string>>>>([
      ["host-2", deferred()],
      ["host-3", deferred()],
      ["host-4", deferred()],
    ]);
    const started: string[] = [];

    const runPromise = probeProxmoxCandidatesWithFailover<StubCandidate, string>({
      candidates: [
        { id: "host-1" },
        { id: "host-2" },
        { id: "host-3" },
        { id: "host-4" },
        { id: "host-5" },
      ],
      classifySync: () => ({ kind: "eligible" }),
      probeEligible: async (c) => {
        started.push(c.id);
        if (c.id === "host-1") {
          return { kind: "unavailable", unavailable: { status: 503, message: "host-1 down" } };
        }
        const gate = gates.get(c.id);
        if (gate) return gate.promise;
        return { kind: "selected", value: c.id };
      },
    });

    // Wait for host-1 to fail and batch [host-2, host-3, host-4] to launch in parallel.
    await new Promise((r) => setImmediate(r));
    expect(started).toEqual(["host-1", "host-2", "host-3", "host-4"]);

    // Resolve host-4 first (selected), then host-3 (selected), then host-2 (unavailable).
    gates.get("host-4")!.resolve({ kind: "selected", value: "host-4" });
    gates.get("host-3")!.resolve({ kind: "selected", value: "host-3" });
    gates.get("host-2")!.resolve({
      kind: "unavailable",
      unavailable: { status: 503, message: "host-2 preflight failed" },
    });

    const result = await runPromise;
    expect(result).toEqual({ kind: "selected", value: "host-3" });
    // Batch 2 (host-5) was never started because batch 1 found a winner.
    expect(started).toEqual(["host-1", "host-2", "host-3", "host-4"]);
  });

  it("honors fatal 500 errors in priority order even when a later candidate in the same batch succeeds", async () => {
    const result = await probeProxmoxCandidatesWithFailover<StubCandidate, string>({
      candidates: [{ id: "host-1" }, { id: "host-2" }, { id: "host-3" }],
      classifySync: () => ({ kind: "eligible" }),
      probeEligible: async (c) => {
        if (c.id === "host-1") {
          return { kind: "unavailable", unavailable: { status: 503, message: "host-1 unavailable" } };
        }
        if (c.id === "host-2") {
          return { kind: "fatal", status: 500, message: "capacity DB exploded" };
        }
        return { kind: "selected", value: "host-3" };
      },
    });

    expect(result).toEqual({
      kind: "fatal",
      status: 500,
      message: "capacity DB exploded",
    });
  });

  it("preserves lastCapacityError, lastVmidExhaustion, lastUnavailable, and unconfiguredTargetIds when all candidates fail", async () => {
    const capErr = new FakeCapacityError(10, 10);
    const skipped: string[] = [];

    const result = await probeProxmoxCandidatesWithFailover<StubCandidate, string, FakeCapacityError>({
      candidates: [
        { id: "host-excluded", excluded: true },
        { id: "host-1" },
        { id: "host-unconfigured", unconfigured: true },
        { id: "host-2" },
        { id: "host-3" },
      ],
      classifySync: (c) => {
        if (c.excluded) return { kind: "excluded" };
        if (c.unconfigured) {
          return {
            kind: "unconfigured",
            targetId: c.id,
            unavailable: { status: 503, message: "host-unconfigured missing env" },
          };
        }
        return { kind: "eligible" };
      },
      onSyncSkipped: (c) => skipped.push(c.id),
      probeEligible: async (c) => {
        if (c.id === "host-1") {
          return { kind: "capacity", error: capErr, targetId: "host-1" };
        }
        if (c.id === "host-2") {
          return {
            kind: "vmid_exhausted",
            exhaustion: {
              targetId: "host-2",
              vmidStart: 1300,
              vmidEnd: 1349,
              occupiedCount: 50,
              maxInstances: 50,
            },
          };
        }
        return {
          kind: "unavailable",
          unavailable: { status: 503, message: "host-3 readiness failed" },
        };
      },
    });

    expect(skipped).toEqual(["host-excluded", "host-unconfigured"]);
    expect(result).toEqual({
      kind: "exhausted",
      lastCapacityError: { error: capErr, targetId: "host-1" },
      lastVmidExhaustion: {
        targetId: "host-2",
        vmidStart: 1300,
        vmidEnd: 1349,
        occupiedCount: 50,
        maxInstances: 50,
      },
      lastUnavailable: { status: 503, message: "host-3 readiness failed" },
      unconfiguredTargetIds: ["host-unconfigured"],
    });
  });
});
