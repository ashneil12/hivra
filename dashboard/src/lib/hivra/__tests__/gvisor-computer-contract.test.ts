import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  GvisorComputerReceiptSchema,
  GvisorComputerRequestSchema,
  HIVRA_GVISOR_ADAPTER_VERSION,
  HIVRA_GVISOR_BUNDLE_SHA256,
  HIVRA_GVISOR_BUNDLE_URL,
  HIVRA_GVISOR_IMAGE,
  HIVRA_GVISOR_PREVIOUS_ADAPTERS,
  isGvisorPendingBoundObservation,
  isGvisorPreflightFresh,
} from "../gvisor-computer-contract";
import {
  previousAdapterLacksCpuOvercommit,
  previousAdapterLacksEncryptedWorkspace,
} from "../gvisor-computer-dispatch-helpers";

const ownerHash = "a".repeat(64);
const computerId = "11111111-1111-4111-8111-111111111111";
const sandboxId = "22222222-2222-4222-8222-222222222222";

describe("gVisor Computer contract", () => {
  it("requires full enforced limits for create and a host reserve before start", () => {
    expect(GvisorComputerRequestSchema.safeParse({ operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024, hostMemoryReserveMb: 2048 }).success).toBe(true);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024, hostMemoryReserveMb: 2048, cpuOvercommitRatio: 3 }).success).toBe(true);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024, hostMemoryReserveMb: 2048, cpuOvercommitRatio: 4.25 }).success).toBe(false);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024, hostMemoryReserveMb: 2048, cpuOvercommitRatio: 0.5 }).success).toBe(false);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "status", ownerHash, computerId, sandboxId,
      cpuOvercommitRatio: 3 }).success).toBe(false);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "stop", ownerHash, computerId, sandboxId,
      cpuOvercommitRatio: 3 }).success).toBe(false);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024 }).success).toBe(false);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "start", ownerHash, computerId, sandboxId }).success).toBe(false);
  });

  it("rejects incomplete running evidence but accepts an exact absence receipt", () => {
    expect(GvisorComputerReceiptSchema.safeParse({ version: 1, computerId, sandboxId, state: "running" }).success).toBe(false);
    expect(GvisorComputerReceiptSchema.safeParse({ version: 1, computerId, sandboxId, state: "absent" }).success).toBe(true);
    expect(GvisorComputerReceiptSchema.safeParse({ version: 1, computerId, sandboxId, state: "absent", cpuOvercommitRatio: 3 }).success).toBe(false);
  });

  it("requires the same pinned image and a distinct readiness signal for a Claude terminal", () => {
    const image = `sha256:${"b".repeat(64)}`;
    const workload = { kind: "claude-terminal", image };
    const ready = { version: 1, adapterVersion: "2026.10.20.1", computerId, sandboxId, state: "running",
      isolationDriver: "gvisor-runsc", isolationClass: "application-kernel", outerHostBoundary: "operator-owned-host",
      runtime: "runsc", cpu: 1, memoryMb: 1024, workspace: "workspace", network: "network", publicPorts: [],
      reservationEqualsMaximum: true, image, workload, workloadReady: true };
    expect(GvisorComputerReceiptSchema.safeParse(ready).success).toBe(true);
    expect(GvisorComputerReceiptSchema.safeParse({ ...ready, workloadReady: false }).success).toBe(true);
    expect(GvisorComputerReceiptSchema.safeParse({ ...ready, state: "stopped" }).success).toBe(false);
    expect(GvisorComputerReceiptSchema.safeParse({ ...ready, image: HIVRA_GVISOR_IMAGE }).success).toBe(false);
    expect(GvisorComputerReceiptSchema.safeParse({ ...ready, workload: undefined }).success).toBe(false);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "status", ownerHash, computerId, sandboxId, workload }).success).toBe(true);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "status", ownerHash, computerId, sandboxId,
      workload: { ...workload, image: "claude:latest" } }).success).toBe(false);
    expect(GvisorComputerRequestSchema.safeParse({ operation: "update", ownerHash, computerId, sandboxId,
      hostMemoryReserveMb: 2048, workload }).success).toBe(false);
  });

  it("uses freshness only for new admission evidence", () => {
    const now = Date.parse("2026-09-15T12:30:00.000Z");
    expect(isGvisorPreflightFresh("2026-09-15T12:20:00.000Z", now)).toBe(true);
    expect(isGvisorPreflightFresh("2026-09-15T12:00:00.000Z", now)).toBe(false);
    expect(isGvisorPreflightFresh("2026-09-15T12:31:00.000Z", now)).toBe(false);
  });

  it("allows only status and delete across the exact pending policy rebind", () => {
    const exact = { connectionStatus: "pending", connectionRevision: 8,
      pendingFromRevision: 7, bindingRevision: 7, targetRevision: 7 };
    expect(isGvisorPendingBoundObservation({ ...exact, operation: "status" })).toBe(true);
    expect(isGvisorPendingBoundObservation({ ...exact, operation: "delete" })).toBe(true);
    expect(isGvisorPendingBoundObservation({ ...exact, operation: "exec" })).toBe(false);
    expect(isGvisorPendingBoundObservation({ ...exact, operation: "delete", targetRevision: 6 })).toBe(false);
    expect(isGvisorPendingBoundObservation({ ...exact, operation: "delete", connectionRevision: 9 })).toBe(false);
  });

  it("keeps the provisioner pinned and excludes host authority surfaces", () => {
    const root = path.join(process.cwd(), "provisioner", "gvisor");
    const adapter = readFileSync(path.join(root, "hivra-gvisor-adapter.py"), "utf8");
    const prepare = readFileSync(path.join(root, "prepare-gvisor-host.sh"), "utf8");
    expect(prepare).toContain(HIVRA_GVISOR_BUNDLE_URL);
    expect(prepare).toContain(HIVRA_GVISOR_BUNDLE_SHA256);
    expect(prepare).toContain("systemctl reload docker");
    expect(prepare).not.toContain("systemctl restart docker");
    expect(prepare).toContain("HIVRA_GVISOR_PREPARE_FAILED_V1");
    expect(prepare).toContain("for _attempt in {1..30}");
    expect(prepare).toContain("registered_runsc=\"$(docker info");
    expect(prepare).not.toContain("docker info --format '{{json .Runtimes}}' | grep -q");
    expect(prepare).toContain("command -v python3");
    expect(prepare).toContain("command -v bzip2");
    expect(prepare).toContain("apt-get install -y --no-install-recommends docker.io python3 ca-certificates curl bzip2");
    expect(prepare).toContain('command -v runsc');
    expect(prepare).toContain('configured_runsc="$(docker info');
    expect(prepare).toContain('sha256sum "$tmp_dir/gvisor-bin/$sidecar"');
    expect(prepare).toContain("/usr/local/bin/gvisor-bin/$sidecar");
    for (const sidecar of ["checkpointgofer", "gvisor-sentry-prewarmer", "gvisor_sentry", "runsc-metric-server"]) {
      expect(prepare).toContain(sidecar);
    }
    expect(prepare).toContain('prepare_stage="network-egress-guard"');
    expect(prepare).toContain("/opt/hivra/gvisor-adapter/hivra-gvisor-egress-guard");
    expect(prepare).toContain("hivra-gvisor-egress-guard.service");
    expect(prepare).toContain("PartOf=docker.service");
    expect(prepare).toContain("WantedBy=docker.service multi-user.target");
    expect(adapter).toContain(HIVRA_GVISOR_IMAGE);
    expect(adapter).toContain('"--cap-drop=ALL"');
    expect(adapter).toContain('"--read-only"');
    expect(adapter).not.toContain("/var/run/docker.sock");
    expect(adapter).not.toContain("--privileged");
    expect(adapter).not.toContain("--network=host");
    const nextConfig = readFileSync(path.join(process.cwd(), "next.config.ts"), "utf8");
    expect(nextConfig).toContain('"/api/infrastructure/connections/*/gvisor/prepare"');
    expect(nextConfig).toContain('"/api/infrastructure/connections/*/gvisor/preflight"');
  });

  it("keeps recovery, deletion, and preparation on the canonical fenced lifecycle", () => {
    const service = readFileSync(path.join(process.cwd(), "src/lib/hivra/gvisor-computer-service.ts"), "utf8");
    const target = readFileSync(path.join(process.cwd(), "src/lib/infrastructure/gvisor-target.ts"), "utf8");
    expect(service).toContain('receipt.state === "stopped"');
    expect(service).toContain('input.action === "delete" && agent.operation_kind === "provision"');
    expect(service).toContain("beginInfrastructureConnectionPreparation");
    expect(service).toContain("infrastructure_connection_id: null, deployment_target_id: null");
    expect(service).toContain("HIVRA_GVISOR_IDENTITY_MISMATCH");
    expect(service).toContain("sha256sum /usr/local/bin/runsc");
    expect(service).toContain("sha256sum -c /opt/hivra/gvisor-adapter/gvisor-bin.sha256");
    expect(target).toContain("beginInfrastructureConnectionPreflight");
    expect(target).toContain("p_run_id: runId");
  });

  it("passes the executable adapter process and lifecycle boundaries", () => {
    const testPath = path.join(process.cwd(), "provisioner", "gvisor", "test_hivra_gvisor_adapter.py");
    const python = process.env.HIVRA_ADAPTER_TEST_PYTHON
      ?? (process.platform === "darwin" ? "/opt/homebrew/bin/python3" : "python3");
    const result = spawnSync(python, ["-m", "unittest", testPath, "-v"], {
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
  });

  it("enforces and verifies private-range and metadata egress blocks for hgv-+ bridges (IPv4 + IPv6)", () => {
    const guardPath = path.join(process.cwd(), "provisioner", "gvisor", "hivra-gvisor-egress-guard.sh");
    const tmp = mkdtempSync(path.join(tmpdir(), "hivra-egress-guard-"));
    try {
      const dirV4 = path.join(tmp, "v4");
      const dirV6 = path.join(tmp, "v6");
      const lockFile = path.join(tmp, "guard.lock");

      // Fast pure-sh stateful fake iptables/ip6tables engine (each chain is a flat file).
      const fakeSh = `#!/bin/sh
set -eu
dir="$FAKE_DIR"
mkdir -p "$dir"
if [ "\${1:-}" = "-w" ]; then shift; fi
op="$1"; chain="$2"; shift 2
file="$dir/$chain"
case "$op" in
  -L) [ -f "$file" ] ;;
  -N) [ ! -f "$file" ] && : > "$file" ;;
  -F) [ -f "$file" ] && : > "$file" ;;
  -A) [ -f "$file" ] && printf '%s\\n' "$*" >> "$file" ;;
  -I)
    [ -f "$file" ] || exit 1
    case "\${1:-}" in
      [0-9]*) idx="$1"; shift ;;
      *) idx=1 ;;
    esac
    tmpf="$file.tmp.$$"
    if [ "$idx" -le 1 ]; then
      { printf '%s\\n' "$*"; cat "$file"; } > "$tmpf"
    else
      awk -v n="$idx" -v line="$*" 'NR==n{print line} {print} END{if(NR<n) print line}' "$file" > "$tmpf"
    fi
    mv "$tmpf" "$file"
    ;;
  -D)
    [ -f "$file" ] || exit 1
    case "\${1:-}" in
      [0-9]*)
        idx="$1"
        tmpf="$file.tmp.$$"
        awk -v n="$idx" 'NR!=n{print}' "$file" > "$tmpf"
        mv "$tmpf" "$file"
        ;;
      *) exit 2 ;;
    esac
    ;;
  -C) [ -f "$file" ] && grep -Fxq -- "$*" "$file" ;;
  -S)
    [ -f "$file" ] || exit 1
    printf -- '-N %s\\n' "$chain"
    while IFS= read -r line; do
      [ -n "$line" ] && printf -- '-A %s %s\\n' "$chain" "$line"
    done < "$file"
    ;;
  *) exit 2 ;;
esac
`;
      const stubEngine = path.join(tmp, "fake_tables.sh");
      writeFileSync(stubEngine, fakeSh);
      chmodSync(stubEngine, 0o755);
      const fakeIptables = path.join(tmp, "fake-iptables");
      const fakeIp6tables = path.join(tmp, "fake-ip6tables");
      writeFileSync(fakeIptables, `#!/bin/sh\nFAKE_DIR='${dirV4}' exec '${stubEngine}' "$@"\n`);
      writeFileSync(fakeIp6tables, `#!/bin/sh\nFAKE_DIR='${dirV6}' exec '${stubEngine}' "$@"\n`);
      chmodSync(fakeIptables, 0o755);
      chmodSync(fakeIp6tables, 0o755);

      // Seed Docker's built-in chains.
      spawnSync("sh", ["-c", `mkdir -p '${dirV4}' '${dirV6}' && : > '${dirV4}/DOCKER-USER' && : > '${dirV4}/INPUT' && : > '${dirV4}/FORWARD' && : > '${dirV6}/DOCKER-USER' && : > '${dirV6}/INPUT' && : > '${dirV6}/FORWARD'`]);

      const readChain = (dir: string, chain: string) =>
        readFileSync(path.join(dir, chain), "utf8").split("\n").filter(Boolean);

      const env = {
        ...process.env,
        IPTABLES_BIN: fakeIptables,
        IP6TABLES_BIN: fakeIp6tables,
        EGRESS_GUARD_LOCK: lockFile,
        EGRESS_GUARD_ENABLE_IPV6: "1",
      };

      const runGuard = (flag: "--apply" | "--check") =>
        spawnSync("bash", [guardPath, flag], { encoding: "utf8", env, timeout: 45_000 });

      // Fails closed before --apply.
      expect(runGuard("--check").status).not.toBe(0);

      // --apply installs IPv4 and IPv6 rules and passes self-check.
      const applied = runGuard("--apply");
      expect({ status: applied.status, stderr: applied.stderr }).toEqual({ status: 0, stderr: "" });
      expect(runGuard("--check").status).toBe(0);

      const v4DockerUser = readChain(dirV4, "DOCKER-USER");
      const v4Input = readChain(dirV4, "INPUT");
      const v4Egress = readChain(dirV4, "HIVRA-GVISOR-EGRESS");
      const v6Egress = readChain(dirV6, "HIVRA-GVISOR-EGRESS6");
      const cgnatCidr = `${[100, 64, 0, 0].join(".")}/10`;
      const magicDnsCidr = `${[100, 100, 100, 100].join(".")}/32`;
      expect(v4DockerUser[0]).toBe("-i hgv-+ -j HIVRA-GVISOR-EGRESS");
      expect(v4Input[0]).toBe("-i hgv-+ -j HIVRA-GVISOR-INPUT");
      expect(v4Egress).toContain("-d 169.254.169.254/32 -j DROP");
      expect(v4Egress).toContain(`-d ${magicDnsCidr} -j DROP`);
      expect(v4Egress).toContain("-d 169.254.0.0/16 -j DROP");
      expect(v4Egress).toContain("-d 10.0.0.0/8 -j DROP");
      expect(v4Egress).toContain("-d 172.16.0.0/12 -j DROP");
      expect(v4Egress).toContain("-d 192.168.0.0/16 -j DROP");
      expect(v4Egress).toContain(`-d ${cgnatCidr} -j DROP`);
      expect(v4Egress[v4Egress.length - 1]).toBe("-j RETURN");
      expect(v6Egress).toContain("-d fd00:ec2::254/128 -j DROP");
      expect(v6Egress).toContain("-d 64:ff9b::a9fe:a9fe/128 -j DROP");
      expect(v6Egress).toContain("-d 64:ff9b::6464:6464/128 -j DROP");
      expect(v6Egress).toContain("-d ::/96 -j DROP");
      expect(v6Egress).toContain("-d 64:ff9b::a9fe:0/112 -j DROP");
      expect(v6Egress).toContain("-d 2001::/32 -j DROP");
      expect(v6Egress).toContain("-d fc00::/7 -j DROP");
      expect(v6Egress[v6Egress.length - 1]).toBe("-j RETURN");
      const v6DnsIdx = v6Egress.findIndex((rule) => rule.includes("--dport 53 -j RETURN"));
      expect(v6DnsIdx).toBeGreaterThan(v6Egress.indexOf("-d 64:ff9b::a9fe:a9fe/128 -j DROP"));
      expect(v6DnsIdx).toBeGreaterThan(v6Egress.indexOf("-d 64:ff9b::6464:6464/128 -j DROP"));

      // Re-applying is idempotent (no duplicate jumps or rules).
      expect(runGuard("--apply").status).toBe(0);
      expect(readChain(dirV4, "DOCKER-USER")).toEqual(v4DockerUser);
      expect(readChain(dirV4, "HIVRA-GVISOR-EGRESS")).toEqual(v4Egress);
      expect(readChain(dirV6, "HIVRA-GVISOR-EGRESS6")).toEqual(v6Egress);

      // Jump position guard: a rule prepended above our DOCKER-USER jump fails --check and --apply restores position 1 without duplicates.
      writeFileSync(path.join(dirV4, "DOCKER-USER"), `-j RETURN\n${v4DockerUser.join("\n")}\n`);
      expect(runGuard("--check").status).not.toBe(0);
      expect(runGuard("--apply").status).toBe(0);
      expect(readChain(dirV4, "DOCKER-USER")).toEqual(["-i hgv-+ -j HIVRA-GVISOR-EGRESS", "-j RETURN"]);
      expect(runGuard("--check").status).toBe(0);

      // Drift detection: dropping a single critical CIDR fails --check.
      const drifted = v4Egress.filter((rule) => rule !== `-d ${cgnatCidr} -j DROP`);
      writeFileSync(path.join(dirV4, "HIVRA-GVISOR-EGRESS"), `${drifted.join("\n")}\n`);
      expect(runGuard("--check").status).not.toBe(0);

      // --apply repairs the drift cleanly.
      expect(runGuard("--apply").status).toBe(0);
      expect(runGuard("--check").status).toBe(0);

      // Ordering guard: moving IMDS drop below DNS (while keeping `-j RETURN` last) fails --check.
      const v4WithoutImds = v4Egress.filter((r) => r !== "-d 169.254.169.254/32 -j DROP");
      const reordered = [
        ...v4WithoutImds.slice(0, -1),
        "-d 169.254.169.254/32 -j DROP",
        v4WithoutImds[v4WithoutImds.length - 1],
      ];
      writeFileSync(path.join(dirV4, "HIVRA-GVISOR-EGRESS"), `${reordered.join("\n")}\n`);
      expect(runGuard("--check").status).not.toBe(0);
      expect(runGuard("--apply").status).toBe(0);
      expect(runGuard("--check").status).toBe(0);

      // IPv6 NAT64 IMDS pre-DNS ordering guard (keeping `-j RETURN` last).
      const v6WithoutNat64Imds = v6Egress.filter((r) => r !== "-d 64:ff9b::a9fe:a9fe/128 -j DROP");
      const reorderedV6 = [
        ...v6WithoutNat64Imds.slice(0, -1),
        "-d 64:ff9b::a9fe:a9fe/128 -j DROP",
        v6WithoutNat64Imds[v6WithoutNat64Imds.length - 1],
      ];
      writeFileSync(path.join(dirV6, "HIVRA-GVISOR-EGRESS6"), `${reorderedV6.join("\n")}\n`);
      expect(runGuard("--check").status).not.toBe(0);
      expect(runGuard("--apply").status).toBe(0);
      expect(runGuard("--check").status).toBe(0);

      // Shared lock guard: --check waits for an in-progress --apply exclusive lock instead of observing a transient rebuild barrier.
      if (spawnSync("sh", ["-c", "command -v flock >/dev/null 2>&1"]).status === 0) {
        const savedEgress = readFileSync(path.join(dirV4, "HIVRA-GVISOR-EGRESS"), "utf8");
        const holder = spawnSync(
          "bash",
          [
            "--noprofile",
            "--norc",
            "-c",
            `set -euo pipefail
exec 9>>"$1"
flock 9
printf '%s\\n' '-j DROP' > "$2"
(exec 9>&-; bash "$3" --check) &
check_pid=$!
sleep 0.25
printf '%s' "$4" > "$2"
flock -u 9
wait "$check_pid"`,
            "--",
            lockFile,
            path.join(dirV4, "HIVRA-GVISOR-EGRESS"),
            guardPath,
            savedEgress,
          ],
          { encoding: "utf8", env, timeout: 15_000 },
        );
        expect({ status: holder.status, stderr: holder.stderr }).toEqual({ status: 0, stderr: "" });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("isolates the guest Python exec supervisor (-I -B) and preserves the prior admitted adapter digest for zero-downtime rollover", () => {
    const gvisorDir = path.join(process.cwd(), "provisioner", "gvisor");
    const adapterBytes = readFileSync(path.join(gvisorDir, "hivra-gvisor-adapter.py"));
    const adapterText = adapterBytes.toString("utf8");
    const tierHandoffText = readFileSync(path.join(gvisorDir, "hivra-gvisor-tier-handoff.py"), "utf8");
    const currentSha = createHash("sha256").update(adapterBytes).digest("hex");

    expect(adapterText).toContain('"/usr/local/bin/python3", "-I", "-B", "-c", GUEST_EXEC_WRAPPER');
    expect(tierHandoffText).toContain('"/usr/local/bin/python3", "-I", "-B", "-c", "import os; assert os.access(\'.\', os.R_OK | os.W_OK)"');
    expect(HIVRA_GVISOR_PREVIOUS_ADAPTERS).toContainEqual({
      version: HIVRA_GVISOR_ADAPTER_VERSION,
      sha256: "bc61b325cf1cba181a4e85a54a74fbc4bf0ed1b22287ae41f5089bfd5dcecfbd",
      egressGuardSha256: "c3edf3cbd45f8beaa92fcbd1410dd1eeb1187cfda34588e1af2c76ada877ef38",
      supportsDiskAdmission: true,
    });
    expect(HIVRA_GVISOR_PREVIOUS_ADAPTERS).toContainEqual({
      version: HIVRA_GVISOR_ADAPTER_VERSION,
      sha256: "c4933e40559a9c788bbacbcd9684acd6ae28a7cf22467b8ac697cafbd77d0717",
      egressGuardSha256: "c3edf3cbd45f8beaa92fcbd1410dd1eeb1187cfda34588e1af2c76ada877ef38",
      supportsDiskAdmission: true,
    });
    expect(HIVRA_GVISOR_PREVIOUS_ADAPTERS).toContainEqual({
      version: HIVRA_GVISOR_ADAPTER_VERSION,
      sha256: "3cc5db13d64be755b125a9e23fb5a37f1603edccef158e625ed857f54404af71",
      egressGuardSha256: "c3edf3cbd45f8beaa92fcbd1410dd1eeb1187cfda34588e1af2c76ada877ef38",
      supportsDiskAdmission: true,
      supportsCpuOvercommit: true,
    });
    expect(previousAdapterLacksCpuOvercommit(
      HIVRA_GVISOR_ADAPTER_VERSION,
      "c4933e40559a9c788bbacbcd9684acd6ae28a7cf22467b8ac697cafbd77d0717",
    )).toBe(true);
    expect(previousAdapterLacksCpuOvercommit(
      HIVRA_GVISOR_ADAPTER_VERSION,
      "3cc5db13d64be755b125a9e23fb5a37f1603edccef158e625ed857f54404af71",
    )).toBe(false);
    expect(previousAdapterLacksEncryptedWorkspace(
      HIVRA_GVISOR_ADAPTER_VERSION,
      "3cc5db13d64be755b125a9e23fb5a37f1603edccef158e625ed857f54404af71",
    )).toBe(true);
    expect(HIVRA_GVISOR_PREVIOUS_ADAPTERS.some((entry) => entry.sha256 === currentSha)).toBe(false);
  });

  it("validates encrypted loopback LUKS2 and ephemeral-shred request/receipt schemas and host prerequisites", () => {
    const dekBase64 = Buffer.alloc(64, 7).toString("base64");
    const luksUuid = "33333333-3333-4333-8333-333333333333";

    expect(GvisorComputerRequestSchema.safeParse({
      operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024, hostMemoryReserveMb: 2048,
      encryption: { mode: "luks2-loopback", workspaceSizeMb: 1024, dekBase64 },
    }).success).toBe(true);

    expect(GvisorComputerRequestSchema.safeParse({
      operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024, hostMemoryReserveMb: 2048,
      encryption: { mode: "ephemeral-shred", workspaceSizeMb: 512 },
    }).success).toBe(true);

    // Ephemeral-shred must reject externally supplied DEKs.
    expect(GvisorComputerRequestSchema.safeParse({
      operation: "create", ownerHash, computerId, sandboxId,
      cpu: 1, memoryMb: 1024, hostMemoryReserveMb: 2048,
      encryption: { mode: "ephemeral-shred", workspaceSizeMb: 512, dekBase64 },
    }).success).toBe(false);

    // Exec cannot carry encryption options and absent receipt cannot carry encryption metadata.
    expect(GvisorComputerRequestSchema.safeParse({
      operation: "exec", ownerHash, computerId, sandboxId,
      argv: ["/bin/true"],
      encryption: { mode: "luks2-loopback" },
    }).success).toBe(false);
    expect(GvisorComputerReceiptSchema.safeParse({
      version: 1, computerId, sandboxId, state: "absent",
      encryption: { mode: "luks2-loopback", luksUuid, encryptedAtRest: true, directExecDisabled: true, shredded: false },
    }).success).toBe(false);

    expect(GvisorComputerReceiptSchema.safeParse({
      version: 1, adapterVersion: HIVRA_GVISOR_ADAPTER_VERSION, computerId, sandboxId, state: "running",
      isolationDriver: "gvisor-runsc", isolationClass: "application-kernel", outerHostBoundary: "operator-owned-host",
      runtime: "runsc", cpu: 1, memoryMb: 1024, image: HIVRA_GVISOR_IMAGE, workspace: `luks2:${luksUuid}`,
      network: `hivra-gvisor-net-${sandboxId}`, publicPorts: [], reservationEqualsMaximum: true,
      encryption: { mode: "luks2-loopback", luksUuid, encryptedAtRest: true, directExecDisabled: true, shredded: false },
    }).success).toBe(true);

    const prepare = readFileSync(path.join(process.cwd(), "provisioner", "gvisor", "prepare-gvisor-host.sh"), "utf8");
    expect(prepare).toContain("cryptsetup");
    expect(prepare).toContain("/etc/modules-load.d/hivra-sandbox.conf");
    expect(prepare).toContain("modprobe dm_crypt");
  });
});
