/** @jest-environment node */
jest.mock("server-only", () => ({}));

import {
  overlapPostRowLaunchPreparation,
  overlapPreRowLaunchSetup,
} from "../launch-prep-overlap";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("overlapPreRowLaunchSetup", () => {
  it("overlaps proxy key mint, pool resolution, and slot plan lookup to cut serial wall time", async () => {
    jest.useFakeTimers();
    try {
      let active = 0;
      let peakActive = 0;
      const delayMs = 1_000;

      const track = async <T,>(value: T): Promise<T> => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await sleep(delayMs);
        active -= 1;
        return value;
      };

      const startedAt = Date.now();
      const pending = overlapPreRowLaunchSetup({
        mintManagedProxyKey: () => track({ id: "key-1", plaintextKey: "hven_live_test" }),
        revokeManagedProxyKey: jest.fn(async () => undefined),
        resolvePoolId: () => track("pool-1"),
        resolveSlotPlan: () => track({ agentLimit: 3, planName: "Pro" }),
      });
      await jest.advanceTimersByTimeAsync(delayMs);
      const result = await pending;
      const elapsedMs = Date.now() - startedAt;

      expect(result).toEqual({
        proxyKey: { id: "key-1", plaintextKey: "hven_live_test" },
        poolId: "pool-1",
        slotPlan: { agentLimit: 3, planName: "Pro" },
      });
      expect(peakActive).toBe(3);
      // Serial wall time would be 3,000ms; overlapped completes in 1,000ms.
      expect(elapsedMs).toBe(delayMs);
    } finally {
      jest.useRealTimers();
    }
  });

  it("revokes a minted managed proxy key when a sibling pre-row branch fails", async () => {
    const revokeManagedProxyKey = jest.fn(async () => undefined);

    await expect(
      overlapPreRowLaunchSetup({
        mintManagedProxyKey: async () => {
          await sleep(10);
          return { id: "key-leaked-check", plaintextKey: "hven_live_test" };
        },
        revokeManagedProxyKey,
        resolvePoolId: async () => {
          await sleep(25);
          throw new Error("pool lookup unavailable");
        },
        resolveSlotPlan: async () => ({ agentLimit: 3, planName: "Pro" }),
      }),
    ).rejects.toThrow("pool lookup unavailable");

    expect(revokeManagedProxyKey).toHaveBeenCalledTimes(1);
    expect(revokeManagedProxyKey).toHaveBeenCalledWith({
      id: "key-leaked-check",
      plaintextKey: "hven_live_test",
    });
  });
});

describe("overlapPostRowLaunchPreparation", () => {
  it("runs route setup, VMID ledger, overcommit lookup, op bind, and side effects concurrently", async () => {
    jest.useFakeTimers();
    try {
      let active = 0;
      let peakActive = 0;
      const delayMs = 1_000;

      const track = async <T,>(value: T): Promise<T> => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await sleep(delayMs);
        active -= 1;
        return value;
      };

      const startedAt = Date.now();
      const pending = overlapPostRowLaunchPreparation({
        provisionTunnel: () => track({ tunnelId: "tun-1", hostname: "box-1.example.test", token: "tok", url: "https://box-1.example.test" }),
        buildVmidLedger: () => track({ reservedVmids: [201], vmidLedger: { plane: "canary", lane: "hivra", references: [201] } }),
        readMemoryOvercommit: () => track({ ratio: 1.5 }),
        bindLaunchOperation: () => track(undefined),
        postRowSideEffects: [
          () => track("event-logged"),
          () => track("trial-sleep-applied"),
          () => track("posthog-flushed"),
        ],
      });
      await jest.advanceTimersByTimeAsync(delayMs);
      const result = await pending;
      const elapsedMs = Date.now() - startedAt;

      expect(result).toEqual({
        ok: true,
        tunnel: { tunnelId: "tun-1", hostname: "box-1.example.test", token: "tok", url: "https://box-1.example.test" },
        vmidLedger: { reservedVmids: [201], vmidLedger: { plane: "canary", lane: "hivra", references: [201] } },
        memoryOvercommit: { ratio: 1.5 },
      });
      expect(peakActive).toBe(7);
      // Serial wall time for 7x1,000ms would be 7,000ms; overlapped completes in 1,000ms.
      expect(elapsedMs).toBe(delayMs);
    } finally {
      jest.useRealTimers();
    }
  });

  it("waits for all started sibling branches to settle before returning a tunnel cancellation/failure", async () => {
    const events: string[] = [];

    const result = await overlapPostRowLaunchPreparation({
      provisionTunnel: async () => {
        await sleep(10);
        events.push("tunnel-cancelled");
        throw new Error("Tunnel creation was canceled");
      },
      buildVmidLedger: async () => {
        await sleep(50);
        events.push("vmid-ledger-settled");
        return { reservedVmids: [], vmidLedger: null };
      },
      readMemoryOvercommit: async () => {
        await sleep(40);
        events.push("overcommit-settled");
        return null;
      },
      postRowSideEffects: [
        async () => {
          await sleep(60);
          events.push("side-effect-settled");
        },
      ],
    });

    expect(result).toMatchObject({
      ok: false,
      failedBranch: "tunnel",
      createdTunnel: null,
      siblingTunnelCleanupOk: true,
    });
    // Every started sibling must have settled before control returns to cleanup/delete.
    expect(events).toEqual([
      "tunnel-cancelled",
      "overcommit-settled",
      "vmid-ledger-settled",
      "side-effect-settled",
    ]);
  });

  it("cleans up a newly created tunnel when a sibling required branch fails mid-flight", async () => {
    const cleanupTunnelOnSiblingFailure = jest.fn(async () => undefined);
    const createdTunnel = {
      tunnelId: "tun-cleanup-1",
      hostname: "box-cleanup.example.test",
      token: "tok",
      url: "https://box-cleanup.example.test",
    };

    const result = await overlapPostRowLaunchPreparation({
      provisionTunnel: async () => {
        await sleep(15);
        return createdTunnel;
      },
      buildVmidLedger: async () => {
        await sleep(30);
        throw new Error("VMID ledger query timed out");
      },
      readMemoryOvercommit: async () => null,
      cleanupTunnelOnSiblingFailure,
    });

    expect(result).toMatchObject({
      ok: false,
      failedBranch: "vmid_ledger",
      createdTunnel,
      siblingTunnelCleanupOk: true,
    });
    expect(cleanupTunnelOnSiblingFailure).toHaveBeenCalledTimes(1);
    expect(cleanupTunnelOnSiblingFailure).toHaveBeenCalledWith(createdTunnel);
  });

  it("reports siblingTunnelCleanupOk=false if tunnel compensation fails after a sibling failure", async () => {
    const createdTunnel = {
      tunnelId: "tun-cleanup-fail",
      hostname: "box-cleanup-fail.example.test",
      token: "tok",
      url: "https://box-cleanup-fail.example.test",
    };

    const result = await overlapPostRowLaunchPreparation({
      provisionTunnel: async () => createdTunnel,
      buildVmidLedger: async () => ({ reservedVmids: [], vmidLedger: null }),
      readMemoryOvercommit: async () => null,
      bindLaunchOperation: async () => {
        throw new Error("lost launch operation ack");
      },
      cleanupTunnelOnSiblingFailure: async () => {
        throw new Error("cloudflare delete failed");
      },
    });

    expect(result).toMatchObject({
      ok: false,
      failedBranch: "launch_operation_bind",
      createdTunnel,
      siblingTunnelCleanupOk: false,
    });
  });

  it("isolates best-effort post-row side-effect rejections without failing the launch", async () => {
    const result = await overlapPostRowLaunchPreparation({
      provisionTunnel: async () => ({ tunnelId: "tun-ok", hostname: "box-ok.example.test" }),
      buildVmidLedger: async () => ({ reservedVmids: [], vmidLedger: null }),
      readMemoryOvercommit: async () => null,
      postRowSideEffects: [
        async () => {
          throw new Error("telemetry outage");
        },
      ],
    });

    expect(result).toEqual({
      ok: true,
      tunnel: { tunnelId: "tun-ok", hostname: "box-ok.example.test" },
      vmidLedger: { reservedVmids: [], vmidLedger: null },
      memoryOvercommit: null,
    });
  });

  it("preserves duplicate-launch idempotency under concurrent and retried calls sharing a launch request key", async () => {
    type OpState =
      | { state: "in_flight" }
      | { state: "accepted"; agentId: string; tunnelId: string };
    const operations = new Map<string, OpState>();
    let tunnelCalls = 0;
    let ledgerCalls = 0;
    let kickoffCalls = 0;

    const executeIdempotentLaunch = async (launchRequestId: string) => {
      const existing = operations.get(launchRequestId);
      if (existing) {
        return existing.state === "accepted"
          ? { status: 201, state: "accepted" as const, agentId: existing.agentId, tunnelId: existing.tunnelId }
          : { status: 202, state: "reconciling" as const };
      }
      operations.set(launchRequestId, { state: "in_flight" });

      const prep = await overlapPostRowLaunchPreparation({
        provisionTunnel: async () => {
          tunnelCalls += 1;
          await sleep(50);
          return { tunnelId: `tun-${launchRequestId}`, hostname: `${launchRequestId}.example.test` };
        },
        buildVmidLedger: async () => {
          ledgerCalls += 1;
          await sleep(40);
          return { reservedVmids: [], vmidLedger: null };
        },
        readMemoryOvercommit: async () => null,
      });

      if (!prep.ok || !prep.tunnel) throw new Error("unexpected prep failure");
      kickoffCalls += 1;
      const accepted = { state: "accepted" as const, agentId: `agent-${launchRequestId}`, tunnelId: prep.tunnel.tunnelId };
      operations.set(launchRequestId, accepted);
      return { status: 201, ...accepted };
    };

    // Fire two concurrent launches with the exact same launchRequestId while
    // post-row overlap is in flight.
    const [first, duplicateInFlight] = await Promise.all([
      executeIdempotentLaunch("req-ash69-1"),
      sleep(10).then(() => executeIdempotentLaunch("req-ash69-1")),
    ]);

    expect(duplicateInFlight).toEqual({ status: 202, state: "reconciling" });
    expect(first).toEqual({
      status: 201,
      state: "accepted",
      agentId: "agent-req-ash69-1",
      tunnelId: "tun-req-ash69-1",
    });

    // A retried call after completion replays the accepted resource without re-provisioning.
    const retryAfterAccept = await executeIdempotentLaunch("req-ash69-1");
    expect(retryAfterAccept).toEqual(first);
    expect(tunnelCalls).toBe(1);
    expect(ledgerCalls).toBe(1);
    expect(kickoffCalls).toBe(1);
  });
});
