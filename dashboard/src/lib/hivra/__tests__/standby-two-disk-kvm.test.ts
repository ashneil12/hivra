/** @jest-environment node */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildStandbyDetachRollbackScript,
  buildStandbyHotAttachWakeScript,
  buildTwoDiskColdOffloadScript,
  buildTwoDiskStatePlan,
  CORE_UNIVERSAL_RUNTIME_IDS,
  DEFAULT_LVM_STORAGE,
  DEFAULT_STANDBY_POOL_MAX_VMS_PER_HOST,
  DEFAULT_STANDBY_POOL_MIN_VMS_PER_HOST,
  DEFAULT_STATE_MOUNT_PATH,
  estimateTwoDiskColdWakeMs,
  HIVRA_ALLOCATION_LOCK_PATH,
  isSupportedUniversalRuntimeId,
  listSupportedUniversalRuntimeIds,
  parseStandbyRollbackReceipt,
  parseStandbyWakeReceipt,
  parseTwoDiskOffloadReceipt,
  PORTABLE_USER_STATE_DISK_SLOT,
  resolveUniversalRuntimeDescriptor,
  STANDBY_ROLLBACK_RECEIPT_PREFIX,
  STANDBY_WAKE_RECEIPT_PREFIX,
  TWO_DISK_OFFLOAD_RECEIPT_PREFIX,
  UNIVERSAL_BASE_CAPABILITIES,
  UNIVERSAL_BASE_DISK_STAYS_ON_HOST,
  UNIVERSAL_BASE_OS_DISK_SLOT,
  UNIVERSAL_STANDBY_POOL_CLASS,
  UNIVERSAL_STANDBY_POOL_TAG,
} from "../standby-two-disk-kvm";
import {
  COLD_STATE_MANIFEST_VERSION,
  DEFAULT_INTERACTIVE_WAKE_BUDGET_MS,
  DEFAULT_TIER0_SOFT_CAP_BYTES,
  type ColdStateManifest,
} from "../cold-state-pack";
import { UNIVERSAL_CATALOG_MANIFESTS } from "../catalog-manifests";

const VALID_SHA256_A = "a".repeat(64);
const VALID_SHA256_B = "b".repeat(64);
const VALID_SHA256_C = "c".repeat(64);

function assertBashSyntaxValid(script: string): void {
  execFileSync("bash", ["-n"], {
    input: script,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

describe("Universal 3-Layer Standby KVM Descriptor & Catalog Resolution", () => {
  test("exports universal standby pool and two-disk constants", () => {
    expect(UNIVERSAL_BASE_OS_DISK_SLOT).toBe("scsi0");
    expect(PORTABLE_USER_STATE_DISK_SLOT).toBe("scsi1");
    expect(UNIVERSAL_BASE_DISK_STAYS_ON_HOST).toBe(true);
    expect(DEFAULT_STANDBY_POOL_MIN_VMS_PER_HOST).toBe(2);
    expect(DEFAULT_STANDBY_POOL_MAX_VMS_PER_HOST).toBe(3);
    expect(DEFAULT_LVM_STORAGE).toBe("local-lvm");
    expect(DEFAULT_STATE_MOUNT_PATH).toBe("/mnt/hivra-state");
    expect(UNIVERSAL_BASE_CAPABILITIES).toEqual([
      "ubuntu",
      "docker",
      "node",
      "python",
      "qemu-guest-agent",
    ]);
  });

  test.each(CORE_UNIVERSAL_RUNTIME_IDS)(
    "resolves core runtime %s onto the single universal standby pool + #986 state profile",
    (runtimeId) => {
      const desc = resolveUniversalRuntimeDescriptor(runtimeId);
      expect(desc.runtimeId).toBe(runtimeId);
      expect(desc.kind).toBe("core");
      expect(desc.standbyPoolClass).toBe(UNIVERSAL_STANDBY_POOL_CLASS);
      expect(desc.baseDisk.slot).toBe("scsi0");
      expect(desc.baseDisk.staysOnHost).toBe(true);
      expect(desc.baseDisk.linkedClone).toBe(true);
      expect(desc.stateDisk.slot).toBe("scsi1");
      expect(desc.stateDisk.mountPath).toBe("/mnt/hivra-state");
      expect(desc.stateDisk.tier0SoftCapBytes).toBe(DEFAULT_TIER0_SOFT_CAP_BYTES);
      expect(desc.stateProfile.runtimeId).toBe(runtimeId);
      expect(desc.stateProfile.baseLayer.staysOnHost).toBe(true);
      expect(desc.localImageCacheRefs.length).toBeGreaterThan(0);
      expect(desc.runtimeJson.runtimeId).toBe(runtimeId);
      expect(desc.runtimeJson.standbyPoolClass).toBe(UNIVERSAL_STANDBY_POOL_CLASS);
      expect(desc.runtimeJson.versionPin).toBe(desc.versionPin);
      expect(desc.catalogLaunchSpec).toBeUndefined();
    },
  );

  test("resolves EVERY UNIVERSAL_CATALOG_MANIFESTS entry onto the single universal standby pool with zero per-agent VM templates", () => {
    expect(UNIVERSAL_CATALOG_MANIFESTS.length).toBeGreaterThan(50);

    const poolClasses = new Set<string>();
    const kindsSeen = new Set<string>();

    for (const manifest of UNIVERSAL_CATALOG_MANIFESTS) {
      expect(isSupportedUniversalRuntimeId(manifest.id)).toBe(true);
      const desc = resolveUniversalRuntimeDescriptor(manifest.id);
      poolClasses.add(desc.standbyPoolClass);
      kindsSeen.add(desc.kind);

      expect(desc.runtimeId).toBe(manifest.id);
      expect(desc.displayName).toBe(manifest.name);
      expect(desc.baseDisk.slot).toBe("scsi0");
      expect(desc.baseDisk.staysOnHost).toBe(true);
      expect(desc.stateDisk.slot).toBe("scsi1");
      expect(desc.versionPin.length).toBeGreaterThan(0);
      expect(desc.localImageCacheRefs.length).toBeGreaterThan(0);
      expect(desc.stateProfile.runtimeId).toBe(manifest.id);
      expect(desc.stateProfile.baseLayer.versionPin).toBe(desc.versionPin);
      expect(desc.stateProfile.baseLayer.staysOnHost).toBe(true);
      expect(desc.catalogLaunchSpec?.appId).toBe(manifest.id);
      expect(desc.runtimeJson.catalogLaunchSpec?.appId).toBe(manifest.id);
    }

    // All catalog apps share ONE universal standby pool class.
    expect([...poolClasses]).toEqual([UNIVERSAL_STANDBY_POOL_CLASS]);
    // Covers docker-web, docker-stack, and cli-web catalog runtime kinds.
    expect(kindsSeen.has("catalog-docker-web")).toBe(true);
    expect(kindsSeen.has("catalog-cli-web")).toBe(true);
    expect(listSupportedUniversalRuntimeIds().length).toBe(
      CORE_UNIVERSAL_RUNTIME_IDS.length + UNIVERSAL_CATALOG_MANIFESTS.length,
    );
  });

  test("rejects unknown or empty runtimeId and unsafe storage/mount overrides", () => {
    expect(isSupportedUniversalRuntimeId("nonexistent-agent-xyz")).toBe(false);
    expect(() => resolveUniversalRuntimeDescriptor("")).toThrow(/non-empty/);
    expect(() => resolveUniversalRuntimeDescriptor("nonexistent-agent-xyz")).toThrow(/Unsupported/);
    expect(() => resolveUniversalRuntimeDescriptor("hermes", { baseStorage: "../bad" })).toThrow(/Invalid base storage/);
    expect(() => resolveUniversalRuntimeDescriptor("hermes", { stateMountPath: "/mnt/../etc" })).toThrow(/Invalid stateMountPath/);
  });

  test("buildTwoDiskStatePlan partitions scsi1 state using #986 cold-state-pack rules", () => {
    const { descriptor, partition } = buildTwoDiskStatePlan("hermes", [
      { path: ".hermes/config.yaml", sizeBytes: 4_000, compressedBytes: 1_000 },
      { path: ".hermes/state.db", sizeBytes: 200_000, compressedBytes: 50_000 },
      { path: "webui-workspace/notes.md", sizeBytes: 100_000, compressedBytes: 25_000 },
      { path: "workspace/app/node_modules/pkg/index.js", sizeBytes: 10_000_000 },
      { path: "../etc/shadow", sizeBytes: 100 },
    ]);

    expect(descriptor.runtimeId).toBe("hermes");
    expect(partition.tier0.map((e) => e.path)).toEqual([".hermes/config.yaml", ".hermes/state.db"]);
    expect(partition.tier1.map((e) => e.path)).toEqual(["webui-workspace/notes.md"]);
    expect(partition.excluded.map((e) => e.path)).toEqual(["workspace/app/node_modules/pkg/index.js"]);
    expect(partition.rejected).toHaveLength(1);
    expect(partition.rejected[0].reason).toBe("path-traversal");
  });
});

describe("Proxmox Host Script Builders — bash -n validation & invariants", () => {
  test("buildTwoDiskColdOffloadScript passes bash -n and enforces lock, state, fencing, scsi1-only, SHA-256, and 0 RAM/NVMe free", () => {
    const script = buildTwoDiskColdOffloadScript({
      vmid: 242,
      agentId: "agent-example-1",
      runtimeId: "hermes",
      bindingTag: "hivra-instance-example-1",
      fencingEpoch: 7,
      generationId: "gen-0007",
      tier0UploadTarget: "https://cold-store.example.test/agents/agent-example-1/gen-0007/tier0.tar.zst",
      tier1UploadTarget: "https://cold-store.example.test/agents/agent-example-1/gen-0007/tier1.tar.zst",
      manifestUploadTarget: "https://cold-store.example.test/agents/agent-example-1/gen-0007/manifest.json",
      storage: "local-lvm",
      lvmVgName: "pve",
    });

    assertBashSyntaxValid(script);
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain(HIVRA_ALLOCATION_LOCK_PATH);
    expect(script).toContain("flock -w 30 9");
    expect(script).toContain("operation=two-disk-cold-offload");
    expect(script).toContain("binding_tag_mismatch");
    expect(script).toContain("vm_not_stopped_or_hibernated");
    expect(script).toContain("stale_fencing_epoch");
    expect(script).toContain("scsi0Uploaded\":false");
    expect(script).toContain("qm destroy \"$VMID\" --purge 1 --destroy-unreferenced-disks 1");
    expect(script).toContain("LOCAL_RAM_MIB=0");
    expect(script).toContain("LOCAL_NVME_GIB=0");
    expect(script).toContain(TWO_DISK_OFFLOAD_RECEIPT_PREFIX.trim());
  });

  test("buildStandbyHotAttachWakeScript passes bash -n for core and catalog apps with Tier-1 hydration & ingress swap", () => {
    const sampleRuntimes = ["hermes", "claude-code", "memos", "opencode"];
    for (const runtimeId of sampleRuntimes) {
      const script = buildStandbyHotAttachWakeScript({
        standbyVmid: 310,
        agentId: `agent-${runtimeId}-test`,
        runtimeId,
        bindingTag: `hivra-instance-${runtimeId}-test`,
        fencingEpoch: 9,
        tier0DownloadSource: `https://cold-store.example.test/agents/${runtimeId}/tier0.tar.zst`,
        tier0Sha256: VALID_SHA256_A,
        tier1DownloadSource: `https://cold-store.example.test/agents/${runtimeId}/tier1.tar.zst`,
        tier1Sha256: VALID_SHA256_B,
        scsi1SizeGib: 20,
        ingressHostname: `${runtimeId}.example-host.test`,
      });

      assertBashSyntaxValid(script);
      expect(script).toContain("set -euo pipefail");
      expect(script).toContain(HIVRA_ALLOCATION_LOCK_PATH);
      expect(script).toContain("operation=standby-hot-attach-wake");
      expect(script).toContain(UNIVERSAL_STANDBY_POOL_TAG);
      expect(script).toContain("stale_fencing_epoch");
      expect(script).toContain("tier0_sha256_mismatch");
      expect(script).toContain("tier0_unsafe_archive_member");
      expect(script).toContain("--scsi1 \"${SCSI1_VOLUME},discard=on,ssd=1\"");
      expect(script).toContain("qm guest exec \"$STANDBY_VMID\"");
      expect(script).toContain(".hivra/runtime.json");
      expect(script).toContain("TIER1_DISPATCHED=true");
      expect(script).toContain(STANDBY_WAKE_RECEIPT_PREFIX.trim());
    }
  });

  test("buildStandbyDetachRollbackScript passes bash -n for both returnToPool and quarantine modes and never touches cold archive", () => {
    const scriptReturn = buildStandbyDetachRollbackScript({
      standbyVmid: 310,
      agentId: "agent-example-1",
      bindingTag: "hivra-instance-example-1",
      returnToPool: true,
    });
    assertBashSyntaxValid(scriptReturn);
    expect(scriptReturn).toContain(HIVRA_ALLOCATION_LOCK_PATH);
    expect(scriptReturn).toContain("operation=standby-detach-rollback");
    expect(scriptReturn).toContain("qm set \"$STANDBY_VMID\" --delete scsi1");
    expect(scriptReturn).toContain("lvremove -f");
    expect(scriptReturn).toContain("\"coldArchiveUntouched\":true");
    expect(scriptReturn).toContain("RETURN_TO_POOL=1");
    expect(scriptReturn).not.toContain("curl");
    expect(scriptReturn).toContain(STANDBY_ROLLBACK_RECEIPT_PREFIX.trim());

    const scriptQuarantine = buildStandbyDetachRollbackScript({
      standbyVmid: 311,
      agentId: "agent-example-2",
      bindingTag: "hivra-instance-example-2",
      returnToPool: false,
    });
    assertBashSyntaxValid(scriptQuarantine);
    expect(scriptQuarantine).toContain("RETURN_TO_POOL=0");
    expect(scriptQuarantine).toContain("hivra-standby-quarantine");
  });

  test("rejects malformed inputs, shell injection, bad SHA-256, and invalid fencing epochs", () => {
    expect(() =>
      buildTwoDiskColdOffloadScript({
        vmid: 10, // below MIN_VMID=100
        agentId: "agent-1",
        runtimeId: "hermes",
        bindingTag: "hivra-tag-1",
        fencingEpoch: 1,
        generationId: "gen-1",
        tier0UploadTarget: "https://cold-store.example.test/t0",
        tier1UploadTarget: "https://cold-store.example.test/t1",
        manifestUploadTarget: "https://cold-store.example.test/m",
      }),
    ).toThrow(/Invalid vmid/);

    expect(() =>
      buildTwoDiskColdOffloadScript({
        vmid: 242,
        agentId: "agent-1",
        runtimeId: "hermes",
        bindingTag: "bad; rm -rf /",
        fencingEpoch: 1,
        generationId: "gen-1",
        tier0UploadTarget: "https://cold-store.example.test/t0",
        tier1UploadTarget: "https://cold-store.example.test/t1",
        manifestUploadTarget: "https://cold-store.example.test/m",
      }),
    ).toThrow(/Invalid bindingTag/);

    expect(() =>
      buildStandbyHotAttachWakeScript({
        standbyVmid: 300,
        agentId: "agent-1",
        runtimeId: "hermes",
        bindingTag: "hivra-tag-1",
        fencingEpoch: 0,
        tier0DownloadSource: "https://cold-store.example.test/t0",
        tier0Sha256: VALID_SHA256_A,
      }),
    ).toThrow(/Invalid fencingEpoch/);

    expect(() =>
      buildStandbyHotAttachWakeScript({
        standbyVmid: 300,
        agentId: "agent-1",
        runtimeId: "hermes",
        bindingTag: "hivra-tag-1",
        fencingEpoch: 2,
        tier0DownloadSource: "https://cold-store.example.test/t0",
        tier0Sha256: "not-a-valid-sha256",
      }),
    ).toThrow(/Invalid tier0Sha256/);

    expect(() =>
      buildStandbyHotAttachWakeScript({
        standbyVmid: 300,
        agentId: "agent-1",
        runtimeId: "hermes",
        bindingTag: "hivra-tag-1",
        fencingEpoch: 2,
        tier0DownloadSource: "/tmp/../etc/passwd",
        tier0Sha256: VALID_SHA256_A,
      }),
    ).toThrow(/Invalid tier0DownloadSource/);

    expect(() =>
      buildStandbyHotAttachWakeScript({
        standbyVmid: 300,
        agentId: "agent-1",
        runtimeId: "hermes",
        bindingTag: "hivra-tag-1",
        fencingEpoch: 2,
        tier0DownloadSource: "https://cold-store.example.test/t0",
        tier0Sha256: VALID_SHA256_A,
        tier1DownloadSource: "https://cold-store.example.test/t1",
      }),
    ).toThrow(/Invalid tier1Sha256/);

    expect(() =>
      buildStandbyHotAttachWakeScript({
        standbyVmid: 300,
        agentId: "agent-1",
        runtimeId: "hermes",
        bindingTag: "hivra-tag-1",
        fencingEpoch: 2,
        tier0DownloadSource: "https://cold-store.example.test/t0",
        tier0Sha256: VALID_SHA256_A,
        ingressHostname: "bad host; id",
      }),
    ).toThrow(/Invalid ingressHostname/);
  });

  test("embedded Python tar safety verifier accepts clean archives and rejects traversal/absolute/symlink members", () => {
    const script = buildStandbyHotAttachWakeScript({
      standbyVmid: 305,
      agentId: "agent-safety",
      runtimeId: "hermes",
      bindingTag: "hivra-safety-1",
      fencingEpoch: 3,
      tier0DownloadSource: "/var/tmp/tier0.tar.zst",
      tier0Sha256: VALID_SHA256_A,
    });
    const match = script.match(/python3 - "\$TIER0_TAR" <<'PYEOF' \|\| fail_receipt "tier0_unsafe_archive_member"\n([\s\S]*?)\nPYEOF/);
    expect(match).not.toBeNull();
    const verifierCode = match![1];

    const dir = mkdtempSync(path.join(tmpdir(), "hivra-tar-safety-"));
    try {
      const verifierPath = path.join(dir, "verify.py");
      writeFileSync(verifierPath, verifierCode, "utf8");

      // Build safe tar, traversal tar, absolute tar, and symlink tar via python3 tarfile.
      const builderPy = `
import io, sys, tarfile
d = sys.argv[1]

def write_tar(name, members):
    with tarfile.open(f"{d}/{name}", "w") as tf:
        for arcname, kind, target in members:
            ti = tarfile.TarInfo(arcname)
            if kind == "file":
                data = b"ok"
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))
            elif kind == "sym":
                ti.type = tarfile.SYMTYPE
                ti.linkname = target
                tf.addfile(ti)

write_tar("safe.tar", [(".hermes/config.yaml", "file", ""), (".hivra/envelope.json", "file", "")])
write_tar("traversal.tar", [("../escape.txt", "file", "")])
write_tar("absolute.tar", [("/etc/passwd", "file", "")])
write_tar("symlink.tar", [("link", "sym", "/etc/shadow")])
`;
      execFileSync("python3", ["-c", builderPy, dir], { encoding: "utf8" });

      const safeOut = execFileSync("python3", [verifierPath, path.join(dir, "safe.tar")], {
        encoding: "utf8",
      }).trim();
      expect(safeOut).toBe("2");

      for (const badTar of ["traversal.tar", "absolute.tar", "symlink.tar"]) {
        expect(() =>
          execFileSync("python3", [verifierPath, path.join(dir, badTar)], {
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          }),
        ).toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Receipt Parsers", () => {
  test("parses structured JSON receipts from host script output", () => {
    const offload = parseTwoDiskOffloadReceipt(
      `some log\n${TWO_DISK_OFFLOAD_RECEIPT_PREFIX}{"ok":true,"vmid":242,"agentId":"agent-1","runtimeId":"hermes","fencingEpoch":7,"scsi0Uploaded":false,"localRamMib":0,"localNvmeGib":0,"tier0Bytes":12000,"tier1Bytes":50000,"tier0Sha256":"${VALID_SHA256_A}","tier1Sha256":"${VALID_SHA256_B}","manifestSha256":"${VALID_SHA256_C}","reason":"offloaded","ms":1420,"steps":{"pack_scsi1":800}}`,
    );
    expect(offload?.ok).toBe(true);
    expect(offload?.localRamMib).toBe(0);
    expect(offload?.localNvmeGib).toBe(0);
    expect(offload?.scsi0Uploaded).toBe(false);

    const wake = parseStandbyWakeReceipt(
      `${STANDBY_WAKE_RECEIPT_PREFIX}{"ok":true,"standbyVmid":310,"agentId":"agent-1","runtimeId":"hermes","fencingEpoch":8,"scsi1Volume":"local-lvm:vm-310-disk-1","tier0Verified":true,"runtimeStarted":true,"tier1HydrationDispatched":true,"ingressSwapped":true,"reason":"woke_from_cold_standby","ms":5820,"steps":{"claim_standby":180}}`,
    );
    expect(wake?.ok).toBe(true);
    expect(wake?.tier0Verified).toBe(true);
    expect(wake?.runtimeStarted).toBe(true);

    const rollback = parseStandbyRollbackReceipt(
      `${STANDBY_ROLLBACK_RECEIPT_PREFIX}{"ok":true,"standbyVmid":310,"agentId":"agent-1","scsi1Detached":true,"scsi1Freed":true,"coldArchiveUntouched":true,"poolDisposition":"returned-to-pool","reason":"rolled_back_cleanly","ms":420,"steps":{}}`,
    );
    expect(rollback?.ok).toBe(true);
    expect(rollback?.coldArchiveUntouched).toBe(true);
    expect(rollback?.poolDisposition).toBe("returned-to-pool");

    expect(parseTwoDiskOffloadReceipt("no receipt here")).toBeNull();
    expect(parseStandbyWakeReceipt(`${STANDBY_WAKE_RECEIPT_PREFIX}{bad json`)).toBeNull();
  });
});

describe("estimateTwoDiskColdWakeMs — HIVR-39 calibration (~5–8 s vs ~110 s full disk)", () => {
  test("predicts ~5–8 s end-to-end KVM wake for 25–50 MiB Tier-0 packs vs ~110 s full disk", () => {
    const est35 = estimateTwoDiskColdWakeMs({
      runtimeId: "hermes",
      tier0CompressedBytes: 35 * 1024 * 1024,
      tier1CompressedBytes: 120 * 1024 * 1024,
    });
    expect(est35.totalWakeMs).toBeGreaterThanOrEqual(5_000);
    expect(est35.totalWakeMs).toBeLessThanOrEqual(8_000);
    expect(est35.fullDiskRestoreMs).toBeGreaterThanOrEqual(105_000);
    expect(est35.fullDiskRestoreMs).toBeLessThanOrEqual(115_000);
    expect(est35.speedupVsFullDisk).toBeGreaterThan(15);
    expect(est35.exceedsInteractiveBudget).toBe(false);
    expect(est35.wakeStatus).toBe("waking-fast");
    expect(est35.tier1BackgroundHydrateMs).toBeGreaterThan(0);

    const est50 = estimateTwoDiskColdWakeMs({
      runtimeId: "hermes",
      tier0CompressedBytes: 50 * 1024 * 1024,
    });
    expect(est50.totalWakeMs).toBeGreaterThanOrEqual(5_500);
    expect(est50.totalWakeMs).toBeLessThanOrEqual(8_000);
    expect(est50.exceedsInteractiveBudget).toBe(false);
  });

  test("calibrates runtimeStartMs by runtime kind and accepts #986 ColdStateManifest directly", () => {
    const cliEst = estimateTwoDiskColdWakeMs({
      runtimeId: "opencode",
      tier0CompressedBytes: 30 * 1024 * 1024,
    });
    const dockerEst = estimateTwoDiskColdWakeMs({
      runtimeId: "memos",
      tier0CompressedBytes: 30 * 1024 * 1024,
    });
    expect(cliEst.runtimeKind).toBe("catalog-cli-web");
    expect(dockerEst.runtimeKind).toBe("catalog-docker-web");
    expect(cliEst.runtimeStartMs).toBeLessThan(dockerEst.runtimeStartMs);

    const manifest: ColdStateManifest = {
      schemaVersion: COLD_STATE_MANIFEST_VERSION,
      agentId: "agent-example-manifest",
      runtimeId: "hermes",
      generationId: "gen-1",
      createdAt: "2026-11-30T12:00:00.000Z",
      fencingEpoch: 2,
      baseLayer: resolveUniversalRuntimeDescriptor("hermes").stateProfile.baseLayer,
      tier0: {
        archiveSha256: VALID_SHA256_A,
        totalUncompressedBytes: 160 * 1024 * 1024,
        totalCompressedBytes: 40 * 1024 * 1024,
        entries: [],
      },
      tier1: {
        archiveSha256: VALID_SHA256_B,
        totalUncompressedBytes: 400 * 1024 * 1024,
        totalCompressedBytes: 100 * 1024 * 1024,
        entries: [],
      },
    };
    const fromManifest = estimateTwoDiskColdWakeMs({ runtimeId: "hermes", plan: manifest });
    expect(fromManifest.tier0CompressedBytes).toBe(40 * 1024 * 1024);
    expect(fromManifest.tier1CompressedBytes).toBe(100 * 1024 * 1024);
    expect(fromManifest.totalWakeMs).toBeGreaterThanOrEqual(5_000);
    expect(fromManifest.totalWakeMs).toBeLessThanOrEqual(8_000);
  });

  test("flags waking-slow when Tier-0 exceeds interactive wake budget", () => {
    const oversized = estimateTwoDiskColdWakeMs({
      runtimeId: "hermes",
      tier0CompressedBytes: 150 * 1024 * 1024,
      interactiveBudgetMs: DEFAULT_INTERACTIVE_WAKE_BUDGET_MS,
    });
    expect(oversized.totalWakeMs).toBeGreaterThan(DEFAULT_INTERACTIVE_WAKE_BUDGET_MS);
    expect(oversized.exceedsInteractiveBudget).toBe(true);
    expect(oversized.wakeStatus).toBe("waking-slow");
  });
});
