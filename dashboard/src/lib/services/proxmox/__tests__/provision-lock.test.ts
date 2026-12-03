/** @jest-environment node */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  buildProxmoxProvisionLockPrelude,
  buildProxmoxProvisionScript,
} from "../script-builders";

describe("Proxmox provision mkdir lock linearizability and deadlock freedom", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "hermes-proxmox-lock-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("emits valid bash with atomic mv reclamation, owner-guarded EXIT trap, and default lock path", () => {
    const script = buildProxmoxProvisionScript({
      instanceId: "00000000-0000-4000-8000-00000000c0de",
      vmName: "hermes-fixture-00000000",
      templateId: 9000,
      vmidStart: 1100,
      vmidEnd: 1150,
      ipLastOctetStart: 50,
      privateSubnetPrefix: "10.250.20",
      privateCidr: 24,
      privateGateway: "10.250.20.1",
      nameserver: "1.1.1.1",
      cores: 1,
      memoryMb: 1024,
      deployScript: "#!/usr/bin/env bash\necho deploy\n",
      vmSshUser: "hermes",
      vmSshKeyPath: "/etc/hivra/keys/vm",
      gatewayHost: "fixture.example.test",
      caddySitesDir: "/etc/caddy/hermes.d",
      apiServerKey: "a".repeat(64),
    });

    expect(spawnSync("bash", ["-n"], { input: script, encoding: "utf8" })).toMatchObject({ status: 0, stderr: "" });
    expect(script).toContain("HERMES_PROXMOX_LOCK_DIR=/run/lock/hermes-proxmox-provision.lock.d");
    expect(script).toContain('mkdir "$HERMES_PROXMOX_LOCK_DIR"');
    expect(script).toContain('mv "$HERMES_PROXMOX_LOCK_DIR" "$HERMES_PROXMOX_LOCK_DIR.reap.$$"');
    expect(script).toContain("trap 'hermes_lock_release' EXIT");
    expect(script).not.toContain(`trap 'rm -rf "$HERMES_PROXMOX_LOCK_DIR"' EXIT`);
  });

  it("reaps an empty lock dir past the missing-pid grace period instead of deadlocking forever", () => {
    const lockDir = path.join(root, "provision.lock.d");
    mkdirSync(lockDir);
    const past = new Date(Date.now() - 10_000);
    utimesSync(lockDir, past, past);

    const prelude = buildProxmoxProvisionLockPrelude({
      lockDir,
      deadlineSeconds: 5,
      missingPidGraceSeconds: 2,
      staleTtlSeconds: 60,
      pollIntervalSeconds: 0.05,
    });
    const result = spawnSync("bash", ["-euo", "pipefail", "-c", `${prelude}
[ -f "$HERMES_PROXMOX_LOCK_DIR/pid" ]
[ -f "$HERMES_PROXMOX_LOCK_DIR/owner" ]
echo ACQUIRED
`], { encoding: "utf8" });

    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    expect(result.stdout.trim()).toBe("ACQUIRED");
    expect(existsSync(lockDir)).toBe(false);
  });

  it("prevents concurrent stale-lock breakers from deleting the winner's live lock", async () => {
    const lockDir = path.join(root, "provision.lock.d");
    const traceFile = path.join(root, "trace.log");
    mkdirSync(lockDir);
    const dead = spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" });
    writeFileSync(path.join(lockDir, "pid"), `${dead.stdout.trim()}\n`);
    writeFileSync(path.join(lockDir, "owner"), "dead-owner\n");

    const prelude = buildProxmoxProvisionLockPrelude({
      lockDir,
      deadlineSeconds: 10,
      missingPidGraceSeconds: 5,
      staleTtlSeconds: 60,
      pollIntervalSeconds: 0.05,
    });

    const workers = [1, 2, 3, 4].map((id) => new Promise<{ id: number; code: number | null; stderr: string }>((resolve) => {
      const script = `set -euo pipefail
${prelude}
printf 'ENTER %s\n' ${id} >> '${traceFile}'
sleep 0.12
current_pid="$(cat "$HERMES_PROXMOX_LOCK_DIR/pid" 2>/dev/null || true)"
current_owner="$(cat "$HERMES_PROXMOX_LOCK_DIR/owner" 2>/dev/null || true)"
if [ "$current_pid" != "$$" ] || [ "$current_owner" != "$HERMES_PROXMOX_LOCK_OWNER" ]; then
  echo "LOCK_STOLEN:${id}:pid=$current_pid:owner=$current_owner" >&2
  exit 77
fi
printf 'LEAVE %s\n' ${id} >> '${traceFile}'
`;
      const child = spawn("bash", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ id, code, stderr }));
    }));

    const results = await Promise.all(workers);
    expect(results.map((r) => ({ id: r.id, code: r.code, stderr: r.stderr }))).toEqual([
      { id: 1, code: 0, stderr: "" },
      { id: 2, code: 0, stderr: "" },
      { id: 3, code: 0, stderr: "" },
      { id: 4, code: 0, stderr: "" },
    ]);

    const events = readFileSync(traceFile, "utf8").trim().split("\n");
    expect(events).toHaveLength(8);
    for (let i = 0; i < events.length; i += 2) {
      const enterId = events[i].replace("ENTER ", "");
      expect(events[i + 1]).toBe(`LEAVE ${enterId}`);
    }
    expect(existsSync(lockDir)).toBe(false);
  });

  it("does not let an exiting previous holder delete a newer owner's lock after TTL steal", async () => {
    const lockDir = path.join(root, "provision.lock.d");
    const holderAReady = path.join(root, "holder-a.ready");
    const holderARelease = path.join(root, "holder-a.go");
    const holderBReady = path.join(root, "holder-b.ready");
    const holderBRelease = path.join(root, "holder-b.go");

    const prelude = buildProxmoxProvisionLockPrelude({
      lockDir,
      deadlineSeconds: 10,
      missingPidGraceSeconds: 5,
      staleTtlSeconds: 2,
      pollIntervalSeconds: 0.05,
    });

    const holderA = spawn("bash", ["-c", `set -euo pipefail
${prelude}
touch '${holderAReady}'
while [ ! -f '${holderARelease}' ]; do sleep 0.05; done
`], { stdio: ["ignore", "pipe", "pipe"] });

    for (let i = 0; i < 60 && !existsSync(holderAReady); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(holderAReady)).toBe(true);

    const expired = new Date(Date.now() - 10_000);
    utimesSync(lockDir, expired, expired);

    let holderBStderr = "";
    const holderB = spawn("bash", ["-c", `set -euo pipefail
${prelude}
touch '${holderBReady}'
while [ ! -f '${holderBRelease}' ]; do sleep 0.05; done
[ "$(cat "$HERMES_PROXMOX_LOCK_DIR/pid")" = "$$" ]
[ "$(cat "$HERMES_PROXMOX_LOCK_DIR/owner")" = "$HERMES_PROXMOX_LOCK_OWNER" ]
`], { stdio: ["ignore", "pipe", "pipe"] });
    holderB.stderr.on("data", (chunk) => { holderBStderr += String(chunk); });

    for (let i = 0; i < 60 && !existsSync(holderBReady); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(holderBReady)).toBe(true);

    const holderBOwner = readFileSync(path.join(lockDir, "owner"), "utf8").trim();

    writeFileSync(holderARelease, "go");
    const holderACode = await new Promise<number | null>((resolve) => holderA.on("close", resolve));
    expect(holderACode).toBe(0);

    expect(existsSync(lockDir)).toBe(true);
    expect(readFileSync(path.join(lockDir, "owner"), "utf8").trim()).toBe(holderBOwner);

    writeFileSync(holderBRelease, "go");
    const holderBCode = await new Promise<number | null>((resolve) => holderB.on("close", resolve));
    expect({ code: holderBCode, stderr: holderBStderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(lockDir)).toBe(false);
  });
});
