/** @jest-environment node */

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: jest.fn() },
}));

jest.mock("@/lib/services/proxmox-instance-service", () => ({
  resolveProxmoxHostEnv: jest.fn((opts: { hostSlug: string }) => ({ host: opts.hostSlug })),
  runProxmoxHostScript: jest.fn(),
}));

jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/lib/ops-events", () => ({ reportOpsEvent: jest.fn() }));

import { supabaseAdmin } from "@/lib/supabase";
import { runProxmoxHostScript } from "@/lib/services/proxmox-instance-service";
import { runFleetStatusReconcile } from "../fleet-status-reconcile";

describe("runFleetStatusReconcile parallel host discovery", () => {
  const origLive = process.env.FLEET_STATUS_RECONCILE_LIVE;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.FLEET_STATUS_RECONCILE_LIVE = "false";
  });

  afterAll(() => {
    if (origLive === undefined) delete process.env.FLEET_STATUS_RECONCILE_LIVE;
    else process.env.FLEET_STATUS_RECONCILE_LIVE = origLive;
  });

  it("discovers hosts concurrently while preserving deterministic host order and isolating SSH errors", async () => {
    const hosts = [
      { id: "pve-a", status: "active" },
      { id: "pve-b", status: "active" },
      { id: "pve-c", status: "active" },
    ];
    const rowsByHost: Record<string, unknown[]> = {
      "pve-a": [{ id: "inst-a", user_id: "u1", proxmox_vmid: 201, proxmox_node: "pve-a", status: "stopped", lifecycle_state: "paused", paused_reason: "inactivity" }],
      "pve-b": [{ id: "inst-b", user_id: "u2", proxmox_vmid: 202, proxmox_node: "pve-b", status: "stopped", lifecycle_state: "paused", paused_reason: "inactivity" }],
      "pve-c": [],
    };

    const fromMock = supabaseAdmin!.from as jest.Mock;
    fromMock.mockImplementation((table: string) => {
      if (table === "proxmox_hosts") {
        return {
          select: jest.fn(() => ({
            in: jest.fn(async () => ({ data: hosts, error: null })),
          })),
        };
      }
      let queriedHost = "";
      let isArchiving = false;
      const chain: Record<string, unknown> = {};
      chain.select = jest.fn(() => chain);
      chain.eq = jest.fn((col: string, val: string) => {
        if (col === "proxmox_node") queriedHost = val;
        if (col === "lifecycle_state" && val === "archiving") isArchiving = true;
        return chain;
      });
      chain.not = jest.fn(() => chain);
      chain.lt = jest.fn(() => chain);
      chain.is = jest.fn((col: string) => {
        if (col === "deleted_at") {
          return Promise.resolve({
            data: isArchiving ? [] : (rowsByHost[queriedHost] ?? []),
            error: null,
          });
        }
        return chain;
      });
      return chain;
    });

    let activeSsh = 0;
    let peakSsh = 0;
    jest.mocked(runProxmoxHostScript).mockImplementation(async (_script, env) => {
      const host = (env as unknown as { host: string }).host;
      activeSsh += 1;
      peakSsh = Math.max(peakSsh, activeSsh);
      await new Promise((r) => setTimeout(r, host === "pve-a" ? 40 : 10));
      activeSsh -= 1;
      if (host === "pve-b") {
        return { ok: false, stdout: "", stderr: "ssh timeout", exitCode: 255, error: "ssh timeout" } as never;
      }
      return { ok: true, stdout: "201\n", stderr: "", exitCode: 0 } as never;
    });

    const summary = await runFleetStatusReconcile();

    expect(peakSsh).toBe(2);
    expect(summary.hosts.map((h) => h.hostId)).toEqual(["pve-a", "pve-b", "pve-c"]);
    expect(summary.hosts[0]).toMatchObject({ hostId: "pve-a", driftDetected: 1, skipped: false });
    expect(summary.hosts[1]).toMatchObject({ hostId: "pve-b", skipped: true });
    expect(summary.hosts[2]).toMatchObject({ hostId: "pve-c", pausedRows: 0, skipped: false });
    expect(summary.hostsScanned).toBe(2);
    expect(summary.hostsSkipped).toBe(1);
    expect(summary.driftDetected).toBe(1);
  });
});
