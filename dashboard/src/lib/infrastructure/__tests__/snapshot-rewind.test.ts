import { planPreActionCheckpoint, planRewindFromCheckpoint } from "../snapshot-rewind";

describe("snapshot-rewind", () => {
  it("plans pre-action checkpoints and rewind commands for proxmox, zfs, and git", () => {
    const pve = planPreActionCheckpoint("proxmox", "104", { checkpointName: "hivra-pre-1" });
    expect(pve.apiAction).toEqual({ kind: "proxmox_snapshot", vmid: "104", snapshotName: "hivra-pre-1" });

    const zfs = planPreActionCheckpoint("zfs", "tank/vm-104", { checkpointName: "hivra-pre-2" });
    expect(zfs.createCommand).toBe("zfs snapshot 'tank/vm-104@hivra-pre-2'");
    expect(zfs.rewindCommand).toBe("zfs rollback -r 'tank/vm-104@hivra-pre-2'");

    const git = planRewindFromCheckpoint({
      driver: "git",
      targetId: "/srv/app",
      checkpointName: "hivra-pre-3",
      createdAt: "2026-12-04T22:00:00.000Z",
    });
    expect(git.rewindCommand).toBe("git -C '/srv/app' reset --hard 'hivra-pre-3'");

    expect(() => planPreActionCheckpoint("zfs", "tank/../bad")).toThrow(/Invalid/);
  });
});
