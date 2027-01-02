import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BATCHED_LAUNCH_PROBE_TIMEOUT_MS,
  buildBatchedLaunchHostProbeScript,
  HIVRA_PREPARED_IMAGE_FAILED_MARKER,
  HIVRA_PREPARED_IMAGE_VERIFIED_MARKER,
  HIVRA_RESOURCE_MAXIMUM_EXCEEDED_MARKER,
  HIVRA_RESOURCE_MAXIMUM_FITS_MARKER,
  HIVRA_WAKE_CAPACITY_FREE_MB_MARKER,
  parseBatchedLaunchHostProbeOutput,
  PREPARED_IMAGE_DIGEST_CACHE_DIR,
  preparedKvmImageGate,
  preparedKvmImagePath,
  runBatchedLaunchHostProbes,
  supportsPreparedKvmImage,
  type PreparedKvmImage,
} from "@/lib/hivra/launch-host-probes";
import { PORTABLE_HIVRA_PROVISIONER_VERSION } from "@/lib/infrastructure/portable-provisioner-contract";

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
    it("formats the canonical iso path, enforces 24 GiB only for agent-zero, and rejects invalid kind or digest", () => {
      expect(preparedKvmImagePath(EXPLICIT_IMAGE)).toBe(
        `/var/lib/vz/template/iso/hivra-ubuntu-qga-${"a".repeat(64)}.qcow2`,
      );
      expect(preparedKvmImageGate(EXPLICIT_IMAGE)).toContain("== 8 * 1024**3");
      expect(preparedKvmImageGate(AGENT_ZERO_IMAGE)).toContain("== 24 * 1024**3");
      expect(() => preparedKvmImageGate({ kind: "universal-base", digest: "not-a-digest" })).toThrow();
      expect(() =>
        preparedKvmImagePath({ kind: "../etc" as PreparedKvmImage["kind"], digest: "a".repeat(64) }),
      ).toThrow();
      expect(() =>
        preparedKvmImageGate({ kind: "../etc" as PreparedKvmImage["kind"], digest: "a".repeat(64) }),
      ).toThrow();
      expect(
        supportsPreparedKvmImage("unknown-kind" as PreparedKvmImage["kind"], PORTABLE_HIVRA_PROVISIONER_VERSION, "unknown-kind"),
      ).toBe(false);
      expect(supportsPreparedKvmImage("agent-zero", PORTABLE_HIVRA_PROVISIONER_VERSION, "agent-zero")).toBe(true);
      expect(supportsPreparedKvmImage("bux-dependencies", PORTABLE_HIVRA_PROVISIONER_VERSION, "codex")).toBe(true);
      expect(supportsPreparedKvmImage("deepseek-harness", PORTABLE_HIVRA_PROVISIONER_VERSION, "deepseek-harness")).toBe(true);
      expect(supportsPreparedKvmImage("ubuntu-qga", PORTABLE_HIVRA_PROVISIONER_VERSION, "linux-server")).toBe(true);
    });

    it("caches verified root-owned image digests by inode+ctime and invalidates on file or stamp tamper", () => {
      const fixture = mkdtempSync(path.join(tmpdir(), "hivra-digest-cache-"));
      try {
        const isoDir = path.join(fixture, "iso");
        const stampDir = path.join(fixture, "stamps");
        const shaCountFile = path.join(fixture, "sha-count");
        mkdirSync(isoDir, { mode: 0o755 });
        const content = "fixture universal-base image payload";
        const digest = createHash("sha256").update(content).digest("hex");
        const imageFile = path.join(isoDir, `hivra-universal-base-${digest}.qcow2`);
        const stampFile = path.join(stampDir, `universal-base-${digest}.stamp`);
        writeFileSync(imageFile, content);
        chmodSync(imageFile, 0o444);

        const gate = preparedKvmImageGate({ kind: "universal-base", digest })
          .replaceAll("/var/lib/vz/template/iso", isoDir)
          .replaceAll(PREPARED_IMAGE_DIGEST_CACHE_DIR, stampDir);

        const runGate = (info: object = { format: "qcow2", "virtual-size": 8 * 1024 ** 3 }) =>
          spawnSync("bash", ["-s"], {
            input: `set -euo pipefail
id() { if [ "\${1:-}" = "-u" ]; then echo 0; else command id "$@"; fi; }
install() {
  local args=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -o|-g) shift 2 ;;
      *) args+=("$1"); shift ;;
    esac
  done
  command install "\${args[@]}"
}
stat() {
  if [ "\${1:-}" = "-c" ]; then
    local fmt="$2"
    shift 2
    case "$fmt" in
      "%u:%g:%a:%h:%d:%i:%s:%.Y:%.Z")
        local rest
        rest="$(LC_ALL=C command stat -c '%a:%h:%d:%i:%s:%.Y:%.Z' "$@")"
        printf '0:0:%s\\n' "$rest"
        return 0
        ;;
      "%u:%g:%a:%h")
        local rest
        rest="$(LC_ALL=C command stat -c '%a:%h' "$@")"
        printf '0:0:%s\\n' "$rest"
        return 0
        ;;
      "%u:%g:%a")
        local rest
        rest="$(LC_ALL=C command stat -c '%a' "$@")"
        printf '0:0:%s\\n' "$rest"
        return 0
        ;;
      *)
        command stat -c "$fmt" "$@"
        return $?
        ;;
    esac
  fi
  command stat "$@"
}
sha256sum() {
  echo 1 >> ${JSON.stringify(shaCountFile)}
  command sha256sum "$@"
}
qemu-img() { printf '%s' "$IMAGE_INFO"; }
${gate}`,
            env: { ...process.env, IMAGE_INFO: JSON.stringify(info) },
            encoding: "utf8",
          });

        const shaRuns = () =>
          readFileSync(shaCountFile, "utf8").trim().split("\n").filter(Boolean).length;

        // 1st run: cold cache -> hashes once and writes 0600 stamp.
        expect(runGate()).toMatchObject({ status: 0 });
        expect(shaRuns()).toBe(1);

        // 2nd run: warm cache hit -> skips sha256sum, still enforces qemu-img info.
        expect(runGate()).toMatchObject({ status: 0 });
        expect(shaRuns()).toBe(1);
        expect(runGate({ format: "qcow2", "virtual-size": 8 * 1024 ** 3, "backing-filename": "evil.img" })).toMatchObject({ status: 1 });
        expect(shaRuns()).toBe(1);

        // Tampered stamp permissions (0644) -> cache invalidated -> re-hashes.
        chmodSync(stampFile, 0o644);
        expect(runGate()).toMatchObject({ status: 0 });
        expect(shaRuns()).toBe(2);

        // Symlinked stamp -> cache invalidated -> re-hashes.
        const decoy = path.join(fixture, "decoy.stamp");
        writeFileSync(decoy, "fake");
        rmSync(stampFile);
        symlinkSync(decoy, stampFile);
        expect(runGate()).toMatchObject({ status: 0 });
        expect(shaRuns()).toBe(3);

        // Mutated image file (new content, kept 0444) -> inode/mtime/ctime changed -> re-hashes and FAILS CLOSED.
        chmodSync(imageFile, 0o644);
        writeFileSync(imageFile, "tampered universal-base image payload!!");
        chmodSync(imageFile, 0o444);
        const tampered = runGate();
        expect(tampered.status).toBe(1);
        expect(tampered.stderr).toContain("digest mismatch");
        expect(shaRuns()).toBe(4);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });

    it("keeps hivra-bake-universal-base.sh syntactically valid and SHA-256 pinned in sync with provision-claude-code-box.sh", () => {
      const bakePath = path.join(process.cwd(), "scripts/hivra-bake-universal-base.sh");
      const provPath = path.join(process.cwd(), "provisioner/provision-claude-code-box.sh");
      const check = spawnSync("bash", ["-n", bakePath], { encoding: "utf8" });
      expect({ status: check.status, stderr: check.stderr }).toEqual({ status: 0, stderr: "" });

      const bake = readFileSync(bakePath, "utf8");
      const prov = readFileSync(provPath, "utf8");
      expect(bake).toContain("virt-resize --expand");
      expect(bake).toContain('--run "$CUSTOMIZE_SCRIPT"');
      expect(bake).not.toContain("--run-command 'set -euo pipefail");
      expect(bake).toContain("/etc/ssh/ssh_host_*");
      expect(bake).toContain("hivra-base-image=");
      for (const name of [
        "NODE_VERSION",
        "NODE_LINUX_X64_SHA256",
        "CLOUDFLARED_VERSION",
        "CLOUDFLARED_LINUX_AMD64_SHA256",
        "TTYD_VERSION",
        "TTYD_LINUX_X64_SHA256",
      ]) {
        const bakeMatch = bake.match(new RegExp(`^${name}="([^"]+)"`, "m"));
        const provMatch = prov.match(new RegExp(`^${name}="\\$\\{${name}:-([^}]+)\\}"`, "m"));
        expect(bakeMatch?.[1]).toBeTruthy();
        expect(bakeMatch?.[1]).toBe(provMatch?.[1]);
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
      // Fast host probes must run before preparedImage so a slow optional hash
      // cannot starve resourceMaximum or wakeCapacity inside the shared SSH deadline.
      expect(script.indexOf(HIVRA_RESOURCE_MAXIMUM_FITS_MARKER)).toBeLessThan(
        script.indexOf(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER),
      );
      expect(script.indexOf(HIVRA_WAKE_CAPACITY_FREE_MB_MARKER)).toBeLessThan(
        script.indexOf(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER),
      );

      const optionalScript = buildBatchedLaunchHostProbeScript({
        preparedImage: { mode: "optional", image: FALLBACK_IMAGE },
        resourceMaximum: { maximumCpu: 2, maximumRamMb: 4096 },
      });
      expect(optionalScript).toContain("timeout -k 2s 10s sha256sum --check --status");
      expect(() =>
        buildBatchedLaunchHostProbeScript({
          resourceMaximum: { maximumCpu: 0, maximumRamMb: 4096 },
        }),
      ).toThrow();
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
