jest.mock("server-only", () => ({}));
jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import {
  canUseTwoDiskStandby,
  executeStandbyHotAttachWake,
  executeTwoDiskColdOffload,
  isTwoDiskStandbyEnabled,
} from "../standby-two-disk-orchestrator";
import {
  STANDBY_ROLLBACK_RECEIPT_PREFIX,
  STANDBY_WAKE_RECEIPT_PREFIX,
  TWO_DISK_OFFLOAD_RECEIPT_PREFIX,
} from "../standby-two-disk-kvm";

const SHA = "a".repeat(64);
const BASE_LAYER = {
  templateId: "ubuntu-universal-v1",
  digest: SHA,
  osVersion: "ubuntu-24.04",
} as const;

describe("standby-two-disk-orchestrator", () => {
  it("stays strictly off by default and enables only on explicit flag values", () => {
    expect(isTwoDiskStandbyEnabled({})).toBe(false);
    expect(isTwoDiskStandbyEnabled({ HIVRA_TWO_DISK_STANDBY_ENABLED: "0" })).toBe(false);
    expect(isTwoDiskStandbyEnabled({ HIVRA_TWO_DISK_STANDBY_ENABLED: "1" })).toBe(true);
    expect(isTwoDiskStandbyEnabled({ HIVRA_TWO_DISK_STANDBY_ENABLED: "true" })).toBe(true);
  });

  it("admits universal Proxmox KVM runtimes and rejects deleted or non-KVM agents", () => {
    expect(canUseTwoDiskStandby({ type: "hermes", computer_substrate: "proxmox-kvm", status: "running" })).toBe(true);
    expect(canUseTwoDiskStandby({ type: "claude-code", status: "running" })).toBe(true);
    expect(canUseTwoDiskStandby({ type: "hermes", status: "deleted" })).toBe(false);
    expect(canUseTwoDiskStandby({ type: "hermes", computer_substrate: "gvisor", status: "running" })).toBe(false);
  });

  it("executes two-disk offload and fails closed when receipt is missing", async () => {
    const input = {
      vmid: 140,
      agentId: "agent-001",
      generationId: "gen-001",
      runtimeId: "hermes",
      bindingTag: "hivra-agent-001",
      fencingEpoch: 3,
      versionPin: "2026.12.03",
      baseLayer: BASE_LAYER,
      tier0UploadTarget: "/var/tmp/cold/tier0.tar.zst",
      tier1UploadTarget: "/var/tmp/cold/tier1.tar.zst",
      manifestUploadTarget: "/var/tmp/cold/manifest.json",
    };

    const okRun = jest.fn().mockResolvedValue({
      ok: true,
      stdout: TWO_DISK_OFFLOAD_RECEIPT_PREFIX + JSON.stringify({
        ok: true, vmid: 140, agentId: "agent-001", runtimeId: "hermes", fencingEpoch: 3,
        scsi0Uploaded: false, localRamMib: 0, localNvmeGib: 0, tier0Bytes: 1024, tier1Bytes: 2048,
        tier0Sha256: SHA, tier1Sha256: SHA, manifestSha256: SHA, reason: "offloaded", ms: 420, steps: {},
      }),
      stderr: "",
    });
    const okRes = await executeTwoDiskColdOffload(input, {}, { runHostScript: okRun as never });
    expect(okRes.ok).toBe(true);

    const missingRun = jest.fn().mockResolvedValue({ ok: true, stdout: "no receipt", stderr: "" });
    const failRes = await executeTwoDiskColdOffload(input, {}, { runHostScript: missingRun as never });
    expect(failRes).toMatchObject({ ok: false, reason: "receipt_missing" });
  });

  it("hot-attaches Tier-0 on wake and automatically runs fenced rollback on attach failure", async () => {
    const input = {
      standbyVmid: 210,
      agentId: "agent-001",
      runtimeId: "hermes",
      bindingTag: "hivra-agent-001",
      fencingEpoch: 4,
      versionPin: "2026.12.03",
      baseLayer: BASE_LAYER,
      tier0DownloadSource: "/var/tmp/cold/tier0.tar.zst",
      tier0Sha256: SHA,
    };

    const okWake = jest.fn().mockResolvedValue({
      ok: true,
      stdout: STANDBY_WAKE_RECEIPT_PREFIX + JSON.stringify({
        ok: true, standbyVmid: 210, agentId: "agent-001", runtimeId: "hermes", fencingEpoch: 4,
        scsi1Volume: "local-lvm:vm-210-disk-1", tier0Verified: true, runtimeStarted: true,
        tier1HydrationDispatched: false, ingressSwapped: true, reason: "awake", ms: 5100, steps: {},
      }),
      stderr: "",
    });
    const okRes = await executeStandbyHotAttachWake(input, {}, { runHostScript: okWake as never });
    expect(okRes.ok).toBe(true);
    expect(okWake).toHaveBeenCalledTimes(1);

    const failThenRollback = jest.fn()
      .mockResolvedValueOnce({ ok: false, stdout: "", stderr: "mount failed", error: "mount failed" })
      .mockResolvedValueOnce({
        ok: true,
        stdout: STANDBY_ROLLBACK_RECEIPT_PREFIX + JSON.stringify({
          ok: true, standbyVmid: 210, agentId: "agent-001", scsi1Detached: true, scsi1Freed: true,
          coldArchiveUntouched: true, poolDisposition: "returned-to-pool", reason: "rolled_back", ms: 210, steps: {},
        }),
        stderr: "",
      });
    const failRes = await executeStandbyHotAttachWake(input, {}, { runHostScript: failThenRollback as never });
    expect(failRes).toMatchObject({ ok: false, rolledBack: true });
    expect(failThenRollback).toHaveBeenCalledTimes(2);
  });

  it("skips destructive rollback on pre-claim wake rejections (stale epoch / already attached)", async () => {
    const input = {
      standbyVmid: 210,
      agentId: "agent-001",
      runtimeId: "hermes",
      bindingTag: "hivra-agent-001",
      fencingEpoch: 4,
      versionPin: "2026.12.03",
      baseLayer: BASE_LAYER,
      tier0DownloadSource: "/var/tmp/cold/tier0.tar.zst",
      tier0Sha256: SHA,
    };

    for (const preClaimReason of ["stale_fencing_epoch", "standby_scsi1_already_attached"]) {
      const runHost = jest.fn().mockResolvedValueOnce({
        ok: true,
        stdout: STANDBY_WAKE_RECEIPT_PREFIX + JSON.stringify({
          ok: false, standbyVmid: 210, agentId: "agent-001", runtimeId: "hermes", fencingEpoch: 4,
          scsi1Volume: "", tier0Verified: false, runtimeStarted: false,
          tier1HydrationDispatched: false, ingressSwapped: false, reason: preClaimReason, ms: 12, steps: {},
        }),
        stderr: "",
      });
      const res = await executeStandbyHotAttachWake(input, {}, { runHostScript: runHost as never });
      expect(res).toMatchObject({ ok: false, reason: "wake_rejected", rolledBack: false });
      expect(runHost).toHaveBeenCalledTimes(1);
    }
  });

  it("quarantines standby VM (RETURN_TO_POOL=0) when wake fails after guest QGA start", async () => {
    const input = {
      standbyVmid: 211,
      agentId: "agent-002",
      runtimeId: "hermes",
      bindingTag: "hivra-agent-002",
      fencingEpoch: 5,
      versionPin: "2026.12.03",
      baseLayer: BASE_LAYER,
      tier0DownloadSource: "/var/tmp/cold/tier0.tar.zst",
      tier0Sha256: SHA,
    };

    const runHost = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        stdout: STANDBY_WAKE_RECEIPT_PREFIX + JSON.stringify({
          ok: false, standbyVmid: 211, agentId: "agent-002", runtimeId: "hermes", fencingEpoch: 5,
          scsi1Volume: "local-lvm:vm-211-disk-1", tier0Verified: true, runtimeStarted: false,
          tier1HydrationDispatched: false, ingressSwapped: false, reason: "qga_runtime_start_failed", ms: 4100, steps: {},
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        ok: true,
        stdout: STANDBY_ROLLBACK_RECEIPT_PREFIX + JSON.stringify({
          ok: true, standbyVmid: 211, agentId: "agent-002", scsi1Detached: true, scsi1Freed: true,
          coldArchiveUntouched: true, poolDisposition: "quarantined", reason: "rolled_back", ms: 180, steps: {},
        }),
        stderr: "",
      });

    const res = await executeStandbyHotAttachWake(input, {}, { runHostScript: runHost as never });
    expect(res).toMatchObject({ ok: false, rolledBack: true });
    expect(runHost).toHaveBeenCalledTimes(2);
    const rollbackScript = String(runHost.mock.calls[1][0]);
    expect(rollbackScript).toContain("RETURN_TO_POOL=0");
  });
});
