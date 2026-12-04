import { execFileSync } from "node:child_process";
import path from "node:path";

import {
  buildNetnsPoolAcquireCommand,
  buildNetnsPoolPruneCommand,
  buildNetnsPoolReleaseCommand,
  buildNetnsPoolStatusCommand,
  buildNetnsPoolWarmCommand,
  computeNetnsSlotNetwork,
  NETNS_POOL_MAX_SLOTS,
  parseNetnsAcquireReceipt,
  parseNetnsPoolStatusReceipt,
  parseNetnsReleaseReceipt,
  validateNetnsOwnerId,
  validateNetnsSlotId,
} from "../netns-slot-pool";

describe("netns-slot-pool", () => {
  it("computes deterministic /30 slot networks matching Python provisioner", () => {
    expect(computeNetnsSlotNetwork(0)).toEqual({
      slotId: 0,
      cidr: "10.251.0.0/30",
      hostIp: "10.251.0.1",
      guestIp: "10.251.0.2",
      netns: "hivra-slot-0",
      vethHost: "hvsh0",
      vethGuest: "hvsg0",
      nftTable: "hivra_slot_0",
    });

    expect(computeNetnsSlotNetwork(64)).toEqual({
      slotId: 64,
      cidr: "10.251.1.0/30",
      hostIp: "10.251.1.1",
      guestIp: "10.251.1.2",
      netns: "hivra-slot-64",
      vethHost: "hvsh64",
      vethGuest: "hvsg64",
      nftTable: "hivra_slot_64",
    });
  });

  it("rejects out-of-range slot IDs and unsafe owner IDs", () => {
    expect(() => validateNetnsSlotId(-1)).toThrow();
    expect(() => validateNetnsSlotId(NETNS_POOL_MAX_SLOTS)).toThrow();
    expect(() => validateNetnsSlotId(1.5)).toThrow();

    expect(validateNetnsOwnerId("agent_123.abc-1")).toBe("agent_123.abc-1");
    expect(() => validateNetnsOwnerId("")).toThrow();
    expect(() => validateNetnsOwnerId("../escape")).toThrow();
    expect(() => validateNetnsOwnerId("foo;whoami")).toThrow();
  });

  it("builds shell-quoted host commands", () => {
    expect(buildNetnsPoolWarmCommand(4)).toBe(
      "python3 '/usr/local/bin/hivra-netns-pool.py' --state-dir '/run/hivra-netns-pool' warm --min 4",
    );
    expect(buildNetnsPoolAcquireCommand("agent-1")).toBe(
      "python3 '/usr/local/bin/hivra-netns-pool.py' --state-dir '/run/hivra-netns-pool' acquire 'agent-1'",
    );
    expect(buildNetnsPoolReleaseCommand(7, { destroy: true })).toBe(
      "python3 '/usr/local/bin/hivra-netns-pool.py' --state-dir '/run/hivra-netns-pool' release 7 --destroy",
    );
    expect(buildNetnsPoolStatusCommand()).toBe(
      "python3 '/usr/local/bin/hivra-netns-pool.py' --state-dir '/run/hivra-netns-pool' status",
    );
    expect(buildNetnsPoolPruneCommand(2)).toBe(
      "python3 '/usr/local/bin/hivra-netns-pool.py' --state-dir '/run/hivra-netns-pool' prune --keep 2",
    );
  });

  it("parses JSON receipts from stdout", () => {
    const acquireOut = JSON.stringify({
      ok: true,
      action: "acquire",
      ownerId: "agent-9",
      recycled: true,
      alreadyAssigned: false,
      slot: { slot_id: 2 },
      freeCount: 3,
      activeCount: 1,
    });
    const parsedAcquire = parseNetnsAcquireReceipt(`noise line\n${acquireOut}\n`);
    expect(parsedAcquire?.slot.guestIp).toBe("10.251.0.10");
    expect(parsedAcquire?.recycled).toBe(true);

    const releaseOut = JSON.stringify({
      ok: true,
      action: "release",
      slotId: 2,
      destroyed: false,
      previousOwnerId: "agent-9",
      freeCount: 4,
      activeCount: 0,
    });
    expect(parseNetnsReleaseReceipt(releaseOut)).toEqual({
      ok: true,
      action: "release",
      slotId: 2,
      destroyed: false,
      previousOwnerId: "agent-9",
      freeCount: 4,
      activeCount: 0,
    });

    const statusOut = JSON.stringify({
      ok: true,
      action: "status",
      free: [0, 1, 2],
      active: {},
      freeCount: 3,
      activeCount: 0,
    });
    expect(parseNetnsPoolStatusReceipt(statusOut)?.free).toEqual([0, 1, 2]);
  });

  it("passes Python unit test suite provisioner/test_hivra_netns_pool.py", () => {
    const dashboardRoot = path.resolve(__dirname, "../../../..");
    const pyTestPath = path.join(dashboardRoot, "provisioner/test_hivra_netns_pool.py");
    const output = execFileSync("python3", ["-m", "unittest", pyTestPath], {
      cwd: dashboardRoot,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(output).toBeDefined();
  });
});
