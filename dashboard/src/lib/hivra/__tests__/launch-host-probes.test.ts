import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BATCHED_LAUNCH_PREPARED_IMAGE_PROBE_TIMEOUT_MS,
  BATCHED_LAUNCH_PROBE_TIMEOUT_MS,
  buildBatchedLaunchHostProbeScript,
  HIVRA_PREPARED_IMAGE_FAILED_MARKER,
  HIVRA_PREPARED_IMAGE_VERIFIED_MARKER,
  HIVRA_RESOURCE_MAXIMUM_EXCEEDED_MARKER,
  HIVRA_RESOURCE_MAXIMUM_FITS_MARKER,
  HIVRA_WAKE_CAPACITY_FREE_MB_MARKER,
  parseBatchedLaunchHostProbeOutput,
  PREPARED_IMAGE_VERIFIED_STAMP_DIR,
  preparedKvmImageGate,
  preparedKvmImagePath,
  runBatchedLaunchHostProbes,
  type PreparedKvmImage,
} from "@/lib/hivra/launch-host-probes";

const EXPLICIT_IMAGE: PreparedKvmImage = {
  kind: "ubuntu-qga",
  digest: "a".repeat(64),
};

const FALLBACK_IMAGE: PreparedKvmImage = {
  kind: "universal-base",
  digest: "b".repeat(64),
};

const AGENT_ZERO_IMAGE: PreparedKvmImage = {
  kind: "agent-zero",
  digest: "c".repeat(64),
};

describe("launch-host-probes", () => {
  describe("preparedKvmImagePath and preparedKvmImageGate", () => {
    it("formats the canonical iso path and enforces 24 GiB only for agent-zero", () => {
      expect(preparedKvmImagePath(EXPLICIT_IMAGE)).toBe(
        `/var/lib/vz/template/iso/hivra-ubuntu-qga-${"a".repeat(64)}.qcow2`,
      );
      expect(preparedKvmImageGate(EXPLICIT_IMAGE)).toContain("== 8 * 1024**3");
      expect(preparedKvmImageGate(AGENT_ZERO_IMAGE)).toContain("== 24 * 1024**3");
      expect(() => preparedKvmImagePath({ kind: "universal-base", digest: "../../etc/passwd" }))
        .toThrow("Invalid prepared KVM image digest");
      expect(() => preparedKvmImageGate({ kind: "universal-base", digest: "not-a-digest" }))
        .toThrow("Invalid prepared KVM image digest");
      expect(() =>
        preparedKvmImagePath({ kind: "../../etc" as PreparedKvmImage["kind"], digest: "a".repeat(64) }),
      ).toThrow("Invalid prepared KVM image kind");
      expect(() =>
        preparedKvmImageGate({ kind: "evil/kind" as PreparedKvmImage["kind"], digest: "a".repeat(64) }),
      ).toThrow("Invalid prepared KVM image kind");
    });

    it("caches verified prepared image stamps in root-only tmpfs and fails closed on metadata, content, qemu-img, or stamp tampering", () => {
      const root = mkdtempSync(path.join(tmpdir(), "hivra-prepared-stamp-"));
      try {
        const isoDir = path.join(root, "iso");
        const runParent = path.join(root, "run-hivra-provision");
        const stampDir = path.join(runParent, "verified-images");
        const content = "universal-base-fixture-bytes";
        const digest = createHash("sha256").update(content).digest("hex");
        const image: PreparedKvmImage = { kind: "universal-base", digest };
        const imagePath = path.join(isoDir, `hivra-universal-base-${digest}.qcow2`);
        const stampPath = path.join(stampDir, `universal-base-${digest}.stamp`);
        const hashCountFile = path.join(root, "hash-count");
        const qemuCountFile = path.join(root, "qemu-count");
        spawnSync("mkdir", ["-p", isoDir]);
        writeFileSync(imagePath, content);
        writeFileSync(hashCountFile, "");
        writeFileSync(qemuCountFile, "");

        const gate = preparedKvmImageGate(image)
          .replaceAll("/var/lib/vz/template/iso", isoDir)
          .replaceAll(PREPARED_IMAGE_VERIFIED_STAMP_DIR, stampDir)
          .replaceAll("/run/hivra-provision", runParent)
          .replaceAll("install -d -o root -g root -m", "install -d -m");

        const runGate = (overrides?: {
          parentMode?: string;
          stampDirMode?: string;
          stampDirFs?: string;
          stampMode?: string;
          imageMode?: string;
          metaOverride?: string;
          qemuExit?: number;
        }) => {
          const parentMode = overrides?.parentMode ?? "0:0:755";
          const stampDirMode = overrides?.stampDirMode ?? "0:0:700";
          const stampDirFs = overrides?.stampDirFs ?? "tmpfs";
          const stampMode = overrides?.stampMode ?? "0:0:600:1";
          const imageMode = overrides?.imageMode ?? "0:0:444:1";
          const metaOverride = overrides?.metaOverride ?? "";
          const qemuExit = overrides?.qemuExit ?? 0;
          return spawnSync("bash", ["-s"], {
            input: `set -euo pipefail
REAL_STAT="$(command -v stat)"
REAL_SHA256SUM="$(command -v sha256sum)"
stat() {
  if [ "$1" = "-fc" ] && [ "$2" = "%T" ]; then
    echo ${JSON.stringify(stampDirFs)}
    return 0
  fi
  local fmt="$2"
  local target="$4"
  if [ "$target" = ${JSON.stringify(imagePath)} ]; then
    if [ "$fmt" = "%u:%g:%a:%h" ]; then echo ${JSON.stringify(imageMode)}; return 0; fi
    if [ "$fmt" = "%d:%i:%s:%y:%z" ]; then
      if [ -n ${JSON.stringify(metaOverride)} ]; then echo ${JSON.stringify(metaOverride)}; return 0; fi
      LC_ALL=C TZ=UTC "$REAL_STAT" -c '%d:%i:%s:%y:%z' -- "$target"
      return 0
    fi
  elif [ "$target" = ${JSON.stringify(runParent)} ] && [ "$fmt" = "%u:%g:%a" ]; then
    echo ${JSON.stringify(parentMode)}; return 0
  elif [ "$target" = ${JSON.stringify(stampDir)} ] && [ "$fmt" = "%u:%g:%a" ]; then
    echo ${JSON.stringify(stampDirMode)}; return 0
  elif [ "$target" = ${JSON.stringify(stampPath)} ] && [ "$fmt" = "%u:%g:%a:%h" ]; then
    echo ${JSON.stringify(stampMode)}; return 0
  fi
  "$REAL_STAT" "$@"
}
sha256sum() {
  echo 1 >> ${JSON.stringify(hashCountFile)}
  "$REAL_SHA256SUM" "$@"
}
qemu-img() {
  echo 1 >> ${JSON.stringify(qemuCountFile)}
  if [ ${qemuExit} -ne 0 ]; then
    printf '{"format":"raw","virtual-size":1}\n'
    return 0
  fi
  printf '{"format":"qcow2","virtual-size":%s}\n' $((8 * 1024 * 1024 * 1024))
}
${gate}`,
            encoding: "utf8",
          });
        };

        // 0. Failed qemu-img check leaves no stamp file written.
        expect(runGate({ qemuExit: 1 }).status).toBe(1);
        expect(spawnSync("test", ["-e", stampPath]).status).toBe(1);
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(1);

        // 1. Cold run: runs sha256sum + qemu-img once and writes stamp on tmpfs.
        expect(runGate()).toMatchObject({ status: 0, stderr: "" });
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(2);
        expect(readFileSync(qemuCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(2);
        expect(readFileSync(stampPath, "utf8").trim()).toContain(digest);

        // 2. Warm repeat run (same file metadata): hits stamp, 0 extra sha256sum / qemu-img calls!
        expect(runGate()).toMatchObject({ status: 0, stderr: "" });
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(2);
        expect(readFileSync(qemuCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(2);

        // 3. Untrusted stamp fs/parent/dir/file permissions: ignores stamp, re-runs full verification.
        expect(runGate({ stampDirFs: "ext4" })).toMatchObject({ status: 0, stderr: "" });
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(3);
        expect(runGate({ stampDirMode: "0:0:755" })).toMatchObject({ status: 0, stderr: "" });
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(4);
        expect(runGate({ stampMode: "0:0:644:1" })).toMatchObject({ status: 0, stderr: "" });
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(5);
        expect(runGate({ parentMode: "0:0:777" })).toMatchObject({ status: 0, stderr: "" });
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(6);

        // 4. Symlinked stamp file: ignored, re-runs full verification.
        const fakeStamp = path.join(root, "fake-stamp");
        writeFileSync(fakeStamp, readFileSync(stampPath, "utf8"));
        rmSync(stampPath);
        symlinkSync(fakeStamp, stampPath);
        expect(runGate()).toMatchObject({ status: 0, stderr: "" });
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(7);

        // 5. Image content/metadata tamper: stamp misses, sha256sum fails closed!
        writeFileSync(imagePath, "tampered-image-bytes");
        const tampered = runGate({ metaOverride: "1:2:999:2027-01-02:2027-01-02" });
        expect(tampered.status).toBe(1);
        expect(tampered.stderr).toContain("digest mismatch");
        expect(readFileSync(hashCountFile, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(8);
        // 6. Mid-verification TOCTOU swap fails closed (exit 1) instead of returning PASS.
        writeFileSync(imagePath, content);
        const toctouGate = gate.replace(
          'qemu-img info --output=json "$PREPARED_IMAGE"',
          'echo "changed" >> "$PREPARED_IMAGE" && qemu-img info --output=json "$PREPARED_IMAGE"',
        );
        const toctouRun = spawnSync("bash", ["-s"], {
          input: `set -euo pipefail
REAL_STAT="$(command -v stat)"
REAL_SHA256SUM="$(command -v sha256sum)"
stat() {
  if [ "$1" = "-fc" ] && [ "$2" = "%T" ]; then echo tmpfs; return 0; fi
  local fmt="$2"
  local target="$4"
  if [ "$target" = ${JSON.stringify(imagePath)} ]; then
    if [ "$fmt" = "%u:%g:%a:%h" ]; then echo 0:0:444:1; return 0; fi
    if [ "$fmt" = "%d:%i:%s:%y:%z" ]; then LC_ALL=C TZ=UTC "$REAL_STAT" -c '%d:%i:%s:%y:%z' -- "$target"; return 0; fi
  fi
  "$REAL_STAT" "$@"
}
sha256sum() { "$REAL_SHA256SUM" "$@"; }
qemu-img() { printf '{"format":"qcow2","virtual-size":%s}\n' $((8 * 1024 * 1024 * 1024)); }
rm -f -- ${JSON.stringify(stampPath)}
${toctouGate}`,
          encoding: "utf8",
        });
        expect(toctouRun.status).toBe(1);
        expect(toctouRun.stderr).toContain("changed during verification");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe("buildBatchedLaunchHostProbeScript", () => {
    it("emits syntactically valid bash for all probe combinations", () => {
      const specs = [
        {
          preparedImage: { mode: "required" as const, image: EXPLICIT_IMAGE },
          resourceMaximum: { maximumCpu: 4, maximumRamMb: 8192 },
          wakeCapacity: { neededRamMb: 4096 },
        },
        {
          preparedImage: { mode: "optional" as const, image: FALLBACK_IMAGE },
          resourceMaximum: { maximumCpu: 1.5, maximumRamMb: 3072 },
          wakeCapacity: { neededRamMb: 2048 },
        },
        {
          preparedImage: {
            mode: "explicit_with_fallback" as const,
            explicit: EXPLICIT_IMAGE,
            fallback: FALLBACK_IMAGE,
          },
          wakeCapacity: { neededRamMb: 1024 },
        },
        {
          resourceMaximum: { maximumCpu: 2, maximumRamMb: 4096 },
          wakeCapacity: { neededRamMb: 2048 },
        },
      ];

      for (const spec of specs) {
        const script = buildBatchedLaunchHostProbeScript(spec);
        const check = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
        expect(check.status).toBe(0);
        expect(check.stderr).toBe("");
      }
    });

    it("rounds fractional maximumCpu upward, orders fast probes before preparedImage, and embeds expected markers", () => {
      const script = buildBatchedLaunchHostProbeScript({
        preparedImage: { mode: "optional", image: FALLBACK_IMAGE },
        resourceMaximum: { maximumCpu: 1.5, maximumRamMb: 3072 },
        wakeCapacity: { neededRamMb: 2048 },
      });
      expect(script).toContain('[ "$HOST_CPU" -ge 2 ] && [ "$HOST_RAM_MB" -ge 3072 ]');
      expect(script).toContain(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER);
      expect(script).toContain(HIVRA_RESOURCE_MAXIMUM_FITS_MARKER);
      expect(script).toContain(HIVRA_WAKE_CAPACITY_FREE_MB_MARKER);
      expect(script.indexOf(HIVRA_RESOURCE_MAXIMUM_FITS_MARKER)).toBeLessThan(
        script.indexOf(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER),
      );
      expect(script.indexOf(HIVRA_WAKE_CAPACITY_FREE_MB_MARKER)).toBeLessThan(
        script.indexOf(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER),
      );
      expect(script).toContain("timeout --kill-after=5s 25s sha256sum --check --status");
      expect(script).toContain("timeout --kill-after=5s 25s qemu-img info --output=json");
    });
  });

  describe("runBatchedLaunchHostProbes", () => {
    it("executes all requested probes in a single SSH round-trip with the 45s prepared-image timeout and 15s fast timeout", async () => {
      const runHostScript = jest.fn().mockResolvedValue({
        ok: true,
        stdout: [
          `${HIVRA_RESOURCE_MAXIMUM_FITS_MARKER} 16 65536`,
          `${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 12000`,
          HIVRA_PREPARED_IMAGE_VERIFIED_MARKER,
        ].join("\n") + "\n",
        stderr: "",
      });
      const env = { PROXMOX_NODE: "fixturenode7" };

      const result = await runBatchedLaunchHostProbes(
        {
          preparedImage: { mode: "required", image: EXPLICIT_IMAGE },
          resourceMaximum: { maximumCpu: 4, maximumRamMb: 8192 },
          wakeCapacity: { neededRamMb: 4096 },
        },
        env,
        { runHostScript },
      );

      expect(runHostScript).toHaveBeenCalledTimes(1);
      expect(runHostScript).toHaveBeenCalledWith(
        expect.stringContaining(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER),
        env,
        { timeoutMs: BATCHED_LAUNCH_PREPARED_IMAGE_PROBE_TIMEOUT_MS },
      );
      expect(result).toEqual({
        resourceMaximumFits: true,
        preparedImage: EXPLICIT_IMAGE,
        wakeCapacity: { ok: true, freeMb: 12000 },
      });

      await runBatchedLaunchHostProbes(
        {
          resourceMaximum: { maximumCpu: 4, maximumRamMb: 8192 },
          wakeCapacity: { neededRamMb: 4096 },
        },
        env,
        { runHostScript },
      );
      expect(runHostScript).toHaveBeenLastCalledWith(
        expect.stringContaining(HIVRA_RESOURCE_MAXIMUM_FITS_MARKER),
        env,
        { timeoutMs: BATCHED_LAUNCH_PROBE_TIMEOUT_MS },
      );
    });

    it("skips SSH completely when no probes are requested", async () => {
      const runHostScript = jest.fn();
      const result = await runBatchedLaunchHostProbes({}, { PROXMOX_NODE: "fixturenode7" }, { runHostScript });
      expect(runHostScript).not.toHaveBeenCalled();
      expect(result).toEqual({
        resourceMaximumFits: true,
        preparedImage: null,
        wakeCapacity: null,
      });
    });

    it("selects explicit or fallback image in a single SSH round-trip", async () => {
      const runHostScript = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          stdout: `${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} explicit\n${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 8000\n`,
          stderr: "",
        })
        .mockResolvedValueOnce({
          ok: true,
          stdout: `${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} fallback\n${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 8000\n`,
          stderr: "",
        })
        .mockResolvedValueOnce({
          ok: true,
          stdout: `${HIVRA_PREPARED_IMAGE_FAILED_MARKER}\n${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 8000\n`,
          stderr: "",
        });

      const spec = {
        preparedImage: {
          mode: "explicit_with_fallback" as const,
          explicit: EXPLICIT_IMAGE,
          fallback: FALLBACK_IMAGE,
        },
        wakeCapacity: { neededRamMb: 2048 },
      };

      const explicitRes = await runBatchedLaunchHostProbes(spec, {}, { runHostScript });
      expect(explicitRes.preparedImage).toEqual(EXPLICIT_IMAGE);

      const fallbackRes = await runBatchedLaunchHostProbes(spec, {}, { runHostScript });
      expect(fallbackRes.preparedImage).toEqual(FALLBACK_IMAGE);

      const failedRes = await runBatchedLaunchHostProbes(spec, {}, { runHostScript });
      expect(failedRes.preparedImage).toBeNull();
      expect(failedRes.wakeCapacity).toEqual({ ok: true, freeMb: 8000 });
      expect(runHostScript).toHaveBeenCalledTimes(3);
    });

    it("isolates optional prepared image failure so resourceMaximum and wakeCapacity still succeed", async () => {
      const runHostScript = jest.fn().mockResolvedValue({
        ok: true,
        stdout: [
          HIVRA_PREPARED_IMAGE_FAILED_MARKER,
          `${HIVRA_RESOURCE_MAXIMUM_FITS_MARKER} 8 32768`,
          `${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 6000`,
        ].join("\n") + "\n",
        stderr: "prepared KVM image digest mismatch",
      });

      const result = await runBatchedLaunchHostProbes(
        {
          preparedImage: { mode: "optional", image: FALLBACK_IMAGE },
          resourceMaximum: { maximumCpu: 4, maximumRamMb: 8192 },
          wakeCapacity: { neededRamMb: 4096 },
        },
        {},
        { runHostScript },
      );

      expect(result).toEqual({
        resourceMaximumFits: true,
        preparedImage: null,
        wakeCapacity: { ok: true, freeMb: 6000 },
      });
    });

    it("fails closed on resourceMaximum and preparedImage when SSH fails or throws", async () => {
      const spec = {
        preparedImage: { mode: "required" as const, image: EXPLICIT_IMAGE },
        resourceMaximum: { maximumCpu: 4, maximumRamMb: 8192 },
        wakeCapacity: { neededRamMb: 4096 },
      };

      const sshFailed = await runBatchedLaunchHostProbes(
        spec,
        {},
        {
          runHostScript: jest.fn().mockResolvedValue({
            ok: false,
            stdout: `${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER}\n${HIVRA_RESOURCE_MAXIMUM_FITS_MARKER} 16 65536\n`,
            stderr: "ssh connection reset",
          }),
        },
      );
      expect(sshFailed).toEqual({
        resourceMaximumFits: false,
        preparedImage: null,
        wakeCapacity: { ok: true, freeMb: null },
      });

      const sshThrew = await runBatchedLaunchHostProbes(
        spec,
        {},
        {
          runHostScript: jest.fn().mockRejectedValue(new Error("timeout")),
        },
      );
      expect(sshThrew).toEqual({
        resourceMaximumFits: false,
        preparedImage: null,
        wakeCapacity: { ok: true, freeMb: null },
      });
    });
  });

  describe("parseBatchedLaunchHostProbeOutput fail-closed & boundary semantics", () => {
    it("fails closed when markers are missing, exceeded, or malformed", () => {
      const spec = {
        preparedImage: { mode: "required" as const, image: EXPLICIT_IMAGE },
        resourceMaximum: { maximumCpu: 4, maximumRamMb: 8192 },
      };

      expect(parseBatchedLaunchHostProbeOutput(spec, { ok: true, stdout: "" })).toEqual({
        resourceMaximumFits: false,
        preparedImage: null,
        wakeCapacity: null,
      });

      expect(
        parseBatchedLaunchHostProbeOutput(spec, {
          ok: true,
          stdout: `${HIVRA_PREPARED_IMAGE_FAILED_MARKER}\n${HIVRA_RESOURCE_MAXIMUM_EXCEEDED_MARKER}\n`,
        }),
      ).toEqual({
        resourceMaximumFits: false,
        preparedImage: null,
        wakeCapacity: null,
      });

      expect(
        parseBatchedLaunchHostProbeOutput(spec, {
          ok: true,
          stdout: `${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} extra\n${HIVRA_RESOURCE_MAXIMUM_FITS_MARKER} abc def\n`,
        }),
      ).toEqual({
        resourceMaximumFits: false,
        preparedImage: null,
        wakeCapacity: null,
      });
    });

    it("enforces the exact 512 MB safety margin on wake capacity and fails open on na/missing", () => {
      const spec = { wakeCapacity: { neededRamMb: 4096 } };

      expect(
        parseBatchedLaunchHostProbeOutput(spec, {
          ok: true,
          stdout: `${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 4608\n`,
        }).wakeCapacity,
      ).toEqual({ ok: true, freeMb: 4608 });

      expect(
        parseBatchedLaunchHostProbeOutput(spec, {
          ok: true,
          stdout: `${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 4607\n`,
        }).wakeCapacity,
      ).toEqual({ ok: false, freeMb: 4607 });

      expect(
        parseBatchedLaunchHostProbeOutput(spec, {
          ok: true,
          stdout: `${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} na\n`,
        }).wakeCapacity,
      ).toEqual({ ok: true, freeMb: null });

      expect(
        parseBatchedLaunchHostProbeOutput(spec, {
          ok: true,
          stdout: "",
        }).wakeCapacity,
      ).toEqual({ ok: true, freeMb: null });
    });
  });
});
