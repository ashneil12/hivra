import { spawnSync } from "node:child_process";
import {
  BATCHED_LAUNCH_PROBE_TIMEOUT_MS,
  buildBatchedLaunchHostProbeScript,
  HIVRA_PREPARED_IMAGE_FAILED_MARKER,
  HIVRA_PREPARED_IMAGE_VERIFIED_MARKER,
  HIVRA_RESOURCE_MAXIMUM_EXCEEDED_MARKER,
  HIVRA_RESOURCE_MAXIMUM_FITS_MARKER,
  HIVRA_WAKE_CAPACITY_FREE_MB_MARKER,
  parseBatchedLaunchHostProbeOutput,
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

    it("rounds fractional maximumCpu upward and embeds expected markers", () => {
      const script = buildBatchedLaunchHostProbeScript({
        preparedImage: { mode: "required", image: EXPLICIT_IMAGE },
        resourceMaximum: { maximumCpu: 1.5, maximumRamMb: 3072 },
        wakeCapacity: { neededRamMb: 2048 },
      });
      expect(script).toContain('[ "$HOST_CPU" -ge 2 ] && [ "$HOST_RAM_MB" -ge 3072 ]');
      expect(script).toContain(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER);
      expect(script).toContain(HIVRA_RESOURCE_MAXIMUM_FITS_MARKER);
      expect(script).toContain(HIVRA_WAKE_CAPACITY_FREE_MB_MARKER);
    });
  });

  describe("runBatchedLaunchHostProbes", () => {
    it("executes all requested probes in a single SSH round-trip with the 15s timeout", async () => {
      const runHostScript = jest.fn().mockResolvedValue({
        ok: true,
        stdout: [
          HIVRA_PREPARED_IMAGE_VERIFIED_MARKER,
          `${HIVRA_RESOURCE_MAXIMUM_FITS_MARKER} 16 65536`,
          `${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} 12000`,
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
        { timeoutMs: BATCHED_LAUNCH_PROBE_TIMEOUT_MS },
      );
      expect(result).toEqual({
        resourceMaximumFits: true,
        preparedImage: EXPLICIT_IMAGE,
        wakeCapacity: { ok: true, freeMb: 12000 },
      });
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
