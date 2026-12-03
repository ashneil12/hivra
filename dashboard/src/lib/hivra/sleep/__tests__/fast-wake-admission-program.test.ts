/** @jest-environment node */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FAST_WAKE_ADMISSION_FALLBACK_EXIT,
  FAST_WAKE_ADMISSION_PROGRAM,
} from "../fast-wake-admission-program";

const PYTHON_OK = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const describePy = PYTHON_OK ? describe : describe.skip;

interface Fixture {
  dir: string;
  pveDir: string;
  confDir: string;
  lxcDir: string;
  runDir: string;
  procDir: string;
  intentDir: string;
  meminfoPath: string;
  node: string;
}

function createFixture(memTotalKb = 33_554_432): Fixture {
  const dir = mkdtempSync(path.join(tmpdir(), "hivra-fast-adm-"));
  const node = "pvefixture";
  const pveDir = path.join(dir, "pve");
  const confDir = path.join(pveDir, "qemu-server");
  const lxcDir = path.join(pveDir, "nodes", node, "lxc");
  const runDir = path.join(dir, "run");
  const procDir = path.join(dir, "proc");
  const intentDir = path.join(dir, "intents");
  const meminfoPath = path.join(dir, "meminfo");
  mkdirSync(confDir, { recursive: true });
  mkdirSync(lxcDir, { recursive: true });
  symlinkSync(lxcDir, path.join(pveDir, "lxc"), "dir");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(procDir, { recursive: true });
  mkdirSync(intentDir, { recursive: true });
  writeFileSync(meminfoPath, `MemTotal:       ${memTotalKb} kB\n`);
  return { dir, pveDir, confDir, lxcDir, runDir, procDir, intentDir, meminfoPath, node };
}

function writeVmlist(f: Fixture, ids: Record<string, { type: "qemu" | "lxc"; node: string }>) {
  writeFileSync(path.join(f.pveDir, ".vmlist"), JSON.stringify({ version: 10, ids }));
}

function addVm(
  f: Fixture,
  vmid: number,
  conf: string,
  opts: { pid?: number; cmdlineArgs?: string[]; qmpOnly?: boolean } = {},
) {
  writeFileSync(path.join(f.confDir, `${vmid}.conf`), conf);
  if (opts.pid !== undefined) {
    writeFileSync(path.join(f.runDir, `${vmid}.pid`), `${opts.pid}\n`);
    const pdir = path.join(f.procDir, String(opts.pid));
    mkdirSync(pdir, { recursive: true });
    const args = opts.cmdlineArgs ?? ["/usr/bin/kvm", "-id", String(vmid), "-name", `vm-${vmid}`];
    writeFileSync(path.join(pdir, "cmdline"), Buffer.from(args.join("\0") + "\0"));
  } else if (opts.qmpOnly) {
    writeFileSync(path.join(f.runDir, `${vmid}.qmp`), "");
  }
}

function runFast(f: Fixture, args: string[], nproc = 8, lxcInfoBin?: string) {
  return spawnSync(
    "python3",
    [
      "-I", "-B", "-c", FAST_WAKE_ADMISSION_PROGRAM,
      "--pve-dir", f.pveDir,
      "--run-dir", f.runDir,
      "--proc-dir", f.procDir,
      "--meminfo", f.meminfoPath,
      "--intent-dir", f.intentDir,
      "--node", f.node,
      "--nproc", String(nproc),
      ...(lxcInfoBin ? ["--lxc-info", lxcInfoBin] : []),
      ...args,
    ],
    { encoding: "utf8" },
  );
}

describePy("FAST_WAKE_ADMISSION_PROGRAM", () => {
  let f: Fixture;

  beforeEach(() => {
    f = createFixture();
  });

  afterEach(() => {
    rmSync(f.dir, { recursive: true, force: true });
  });

  it("admits a hibernated wake counting running/paused peers, ignoring stopped/template/self", () => {
    addVm(f, 101, "memory: 4096\nballoon: 2048\ncores: 2\nsockets: 1\n", { pid: 5001 });
    addVm(f, 102, "memory: 4096\ncores: 2\n"); // stopped
    addVm(f, 103, "template: 1\nmemory: 8192\ncores: 4\n", { pid: 5003 });
    addVm(f, 104, "memory: 2048\ncores: 1\nlock: suspended\nvmstate: local-lvm:vm-104-state\n");
    writeVmlist(f, {
      "101": { type: "qemu", node: f.node },
      "102": { type: "qemu", node: f.node },
      "103": { type: "qemu", node: f.node },
      "104": { type: "qemu", node: f.node },
      "901": { type: "lxc", node: "other-node" },
    });

    const res = runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("HIVRA_CAPACITY_ADMITTED ");
    expect(res.stdout).toContain("active_floor_mb=2048 active_max_mb=4096 active_max_cpu_milli=2000");
    expect(res.stdout).toContain("floor_headroom_mb=26624");
  });

  it("hard-denies (exit 1) when floor, memory ceiling, or CPU ceiling is exceeded", () => {
    addVm(f, 101, "memory: 28672\ncores: 6\n", { pid: 5001 });
    addVm(f, 104, "memory: 4096\ncores: 2\n");
    writeVmlist(f, {
      "101": { type: "qemu", node: f.node },
      "104": { type: "qemu", node: f.node },
    });

    const floorDeny = runFast(f, ["104", "4096", "4096", "2", "2048", "1", "1500", "1500", "0"]);
    expect(floorDeny.status).toBe(1);
    expect(floorDeny.stderr).toContain("active memory floors plus host reserve exceed physical memory");

    const cpuDeny = runFast(f, ["104", "1024", "1024", "7", "2048", "1", "1500", "1500", "0"]);
    expect(cpuDeny.status).toBe(1);
    expect(cpuDeny.stderr).toContain("active CPU ceilings exceed the configured density");
  });

  it("hard-denies (exit 1) when wake-*.selected or malformed/duplicate operation-*.selected exists", () => {
    addVm(f, 104, "memory: 2048\ncores: 1\n");
    writeVmlist(f, { "104": { type: "qemu", node: f.node } });

    writeFileSync(path.join(f.intentDir, "wake-104.selected"), "v1");
    const wakeHeld = runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]);
    expect(wakeHeld.status).toBe(1);
    expect(wakeHeld.stderr).toContain("unconfirmed");
    rmSync(path.join(f.intentDir, "wake-104.selected"));

    writeFileSync(path.join(f.intentDir, "operation-bad.selected"), "bad_line_without_equals\n");
    const badIntent = runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]);
    expect(badIntent.status).toBe(1);
    expect(badIntent.stderr).toContain("invalid pending allocation intent schema");
  });

  it("counts valid pending operation-*.selected intents and deduplicates active exact-key matches", () => {
    const opId = "11111111-1111-4111-8111-111111111111";
    const opHex = opId.replaceAll("-", "");
    const bindTag = "hivra-bind-" + "a".repeat(32);
    addVm(
      f,
      101,
      `memory: 2048\ncores: 1\ntags: hivra-op-${opHex};${bindTag}\nipconfig0: ip=192.0.2.10/24\n`,
      { pid: 5001 },
    );
    addVm(f, 104, "memory: 2048\ncores: 1\n");
    writeVmlist(f, {
      "101": { type: "qemu", node: f.node },
      "104": { type: "qemu", node: f.node },
    });
    writeFileSync(
      path.join(f.intentDir, "operation-1.selected"),
      [
        "schema_version=1",
        `operation_id=${opId}`,
        "vmid=101",
        "ip=192.0.2.10",
        `binding_tag=${bindTag}`,
        "binding_enforced=1",
        "floor_memory_mb=2048",
        "maximum_memory_mb=2048",
        "maximum_cpu_milli=1000",
        "disk_gb=40",
      ].join("\n") + "\n",
    );
    writeFileSync(
      path.join(f.intentDir, "operation-2.selected"),
      [
        "schema_version=1",
        "operation_id=22222222-2222-4222-8222-222222222222",
        "vmid=105",
        "ip=192.0.2.11",
        "binding_tag=hivra-bind-" + "b".repeat(32),
        "binding_enforced=1",
        "floor_memory_mb=2048",
        "maximum_memory_mb=4096",
        "maximum_cpu_milli=2000",
        "disk_gb=40",
      ].join("\n") + "\n",
    );

    const res = runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]);
    expect(res.status).toBe(0);
    // 101 active (2048/2048/1000) deduplicated against operation-1 + operation-2 pending (4096/4096/2000)
    expect(res.stdout).toContain("active_floor_mb=6144 active_max_mb=6144 active_max_cpu_milli=3000");
    expect(res.stdout).toContain("pending_floor_mb=2048 pending_max_mb=4096 pending_cpu_milli=2000");
  });

  it("falls back (exit 75) on [PENDING] configs, local LXC, .vmlist mismatch, stale pid, or dangling qmp", () => {
    addVm(f, 104, "memory: 2048\ncores: 1\n[PENDING]\nmemory: 4096\n");
    writeVmlist(f, { "104": { type: "qemu", node: f.node } });
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);

    // Clean config + local LXC present
    addVm(f, 104, "memory: 2048\ncores: 1\n");
    writeFileSync(path.join(f.lxcDir, "901.conf"), "memory: 512\n");
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);
    rmSync(path.join(f.lxcDir, "901.conf"));

    // Local LXC in .vmlist
    writeVmlist(f, { "104": { type: "qemu", node: f.node }, "901": { type: "lxc", node: f.node } });
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);

    // .vmlist mismatch (missing 105)
    writeVmlist(f, { "104": { type: "qemu", node: f.node }, "105": { type: "qemu", node: f.node } });
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);

    // Dangling .qmp without .pid
    writeVmlist(f, { "104": { type: "qemu", node: f.node }, "102": { type: "qemu", node: f.node } });
    addVm(f, 102, "memory: 2048\ncores: 1\n", { qmpOnly: true });
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);
    rmSync(path.join(f.runDir, "102.qmp"));

    // Stale .pid whose /proc cmdline does not match -id 102
    addVm(f, 102, "memory: 2048\ncores: 1\n", { pid: 5002, cmdlineArgs: ["/usr/bin/kvm", "-id", "999"] });
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"]).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);
  });

  it("counts running local LXC containers, skips stopped ones, tolerates non-capacity pending keys, and falls back on capacity pending or ambiguous state", () => {
    const fakeLxcInfo = path.join(f.dir, "fake-lxc-info");
    writeFileSync(fakeLxcInfo, [
      "#!/usr/bin/env python3",
      "import json, os, sys",
      "states = json.loads(open(os.path.join(os.path.dirname(__file__), 'lxc-states.json')).read())",
      "ctid = sys.argv[sys.argv.index('-n') + 1]",
      "st = states.get(ctid)",
      "if st is None: sys.exit(1)",
      "print(f'State:          {st}')",
    ].join("\n") + "\n");
    chmodSync(fakeLxcInfo, 0o755);
    const setStates = (states: Record<string, string>) => {
      writeFileSync(path.join(f.dir, "lxc-states.json"), JSON.stringify(states));
    };

    addVm(f, 101, "memory: 2048\ncores: 2\n[PENDING]\nboot: order=scsi0;ide2\n", { pid: 5001 });
    addVm(f, 104, "memory: 2048\ncores: 1\n");
    writeFileSync(path.join(f.lxcDir, "2100.conf"), "memory: 4096\ncores: 2\n[pve:pending]\nnameserver: 192.0.2.53\n");
    writeFileSync(path.join(f.lxcDir, "2200.conf"), "memory: 2048\ncores: 4\ncpulimit: 1.5\n");
    writeFileSync(path.join(f.lxcDir, "2300.conf"), "memory: 8192\ncores: 4\n");
    writeVmlist(f, {
      "101": { type: "qemu", node: f.node },
      "104": { type: "qemu", node: f.node },
      "2100": { type: "lxc", node: f.node },
      "2200": { type: "lxc", node: f.node },
      "2300": { type: "lxc", node: f.node },
    });
    setStates({ "2100": "RUNNING", "2200": "RUNNING", "2300": "STOPPED" });

    const ok = runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"], 8, fakeLxcInfo);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("active_floor_mb=8192 active_max_mb=8192 active_max_cpu_milli=5500");

    writeFileSync(path.join(f.lxcDir, "2100.conf"), "memory: 4096\ncores: 2\n[pve:pending]\nmemory: 8192\n");
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"], 8, fakeLxcInfo).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);

    writeFileSync(path.join(f.lxcDir, "2100.conf"), "memory: 4096\ncores: 2\n[pve:pending]\ndelete: cpulimit\n");
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"], 8, fakeLxcInfo).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);

    writeFileSync(path.join(f.lxcDir, "2100.conf"), "memory: 4096\ncores: 2\n");
    setStates({ "2100": "FROZEN", "2200": "RUNNING", "2300": "STOPPED" });
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"], 8, fakeLxcInfo).status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);
    expect(runFast(f, ["104", "2048", "2048", "1", "2048", "1", "1500", "1200", "0"], 8, "/nonexistent/lxc-info").status)
      .toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);
  });

  it("falls back with exit 75 when a VM config exceeds 256 KB (preventing missed [PENDING])", () => {
    const f = createFixture();
    try {
      const padding = "# " + "x".repeat(270_000) + "\n";
      addVm(f, 101, "memory: 1024\ncores: 2\n" + padding + "[PENDING]\nmemory: 8192\n", { pid: 5001 });
      writeVmlist(f, { "101": { type: "qemu", node: f.node } });
      const res = runFast(f, ["101", "1024", "1024", "2", "2048", "1", "1500", "1200", "0"]);
      expect(res.status).toBe(FAST_WAKE_ADMISSION_FALLBACK_EXIT);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("denies trailing newline in numeric arguments and CRLF in intent files", () => {
    const f = createFixture();
    try {
      addVm(f, 101, "memory: 2048\ncores: 2\n");
      writeVmlist(f, { "101": { type: "qemu", node: f.node } });
      const badArg = runFast(f, ["101", "2048\n", "2048", "2", "2048", "1", "1500", "1200", "0"]);
      expect(badArg.status).toBe(1);

      writeFileSync(
        path.join(f.intentDir, "operation-crlf.selected"),
        [
          "schema_version=1",
          "operation_id=11111111-1111-4111-8111-111111111111",
          "vmid=202",
          "ip=192.0.2.20",
          "binding_tag=hivra-bind-" + "a".repeat(32),
          "binding_enforced=1",
          "floor_memory_mb=1024",
          "maximum_memory_mb=1024",
          "maximum_cpu_milli=1000",
          "disk_gb=20",
        ].join("\r\n") + "\r\n",
      );
      const crlf = runFast(f, ["101", "2048", "2048", "2", "2048", "1", "1500", "1200", "0"]);
      expect(crlf.status).toBe(1);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
