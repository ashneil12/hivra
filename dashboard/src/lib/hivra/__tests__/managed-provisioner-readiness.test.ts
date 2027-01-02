import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { PORTABLE_HIVRA_PROVISIONER_VERSION } from "@/lib/infrastructure/portable-provisioner-contract";
import { checkManagedHivraHostReadiness, managedHivraHostReadinessScript } from "../managed-provisioner-readiness";

describe("managed Hivra provisioner readiness", () => {
  it.each([["2026.08.26.10", 1], ["2026.08.28.1", 1], ["2026.08.28.2", 0], ["2026.08.28.3", 0], ["2026.08.28.4", 0], ["2026.08.28.5", 1]])(
    "requires the actual model-settings release when requested: %s", (version, status) => {
      const script = managedHivraHostReadinessScript("default", "provision", true);
      const start = script.indexOf('case "$OBSERVED_VERSION" in'), end = script.indexOf("\nesac", start);
      expect(script).toContain('need_file "$PROVISIONER_DIR/hivra-chat/llm-application.js"');
      expect(script).toContain("sha256sum -c --status BUNDLE.sha256");
      expect(spawnSync("bash", ["--noprofile", "--norc", "-s"], { input: script.slice(start, end + 6), encoding: "utf8", timeout: 3_000,
        env: { PATH: "/usr/bin:/bin", NODE_ENV: "test", OBSERVED_VERSION: String(version) } }).status).toBe(status);
      expect(spawnSync("bash", ["-n"], { input: script, encoding: "utf8" }).status).toBe(0);
    },
  );
  it.each([
    ["2026.08.26.10", 0], ["2026.08.27.1", 0], ["2026.08.27.2", 0], ["2026.08.27.3", 0], ["2026.08.27.4", 0], [PORTABLE_HIVRA_PROVISIONER_VERSION, 0],
    ["2026.08.26.4", 1], ["2099.01.01.1", 1], ["latest", 1],
  ])("checks the explicit managed release set: %s", (version, expectedStatus) => {
    const script=managedHivraHostReadinessScript("default"),start=script.indexOf('case "$OBSERVED_VERSION" in'),end=script.indexOf("\nesac",start);
    expect(start).toBeGreaterThan(0);expect(end).toBeGreaterThan(start);
    const result=spawnSync("bash",["--noprofile","--norc","-s"],{input:script.slice(start,end+6),encoding:"utf8",timeout:3_000,
      env:{PATH:"/usr/bin:/bin",NODE_ENV:"test",OBSERVED_VERSION:String(version)}});
    expect(result.status).toBe(expectedStatus);
  });
  function executeOperationReceiptProbe(script: string) {
    const lines = script.split("\n");
    const probeIndex = lines.findIndex((line) =>
      line.startsWith("grep -Fq") && line.includes("HIVRA_OPERATION_ID %s"),
    );
    expect(probeIndex).toBeGreaterThanOrEqual(0);

    const probe = lines.slice(probeIndex, probeIndex + 2).join("\n");
    return spawnSync("bash", [], {
      input: `set -euo pipefail
START_SCRIPT="$(mktemp)"
trap 'rm -f "$START_SCRIPT"' EXIT
cat > "$START_SCRIPT" <<'START_SCRIPT_EOF'
printf 'HIVRA_OPERATION_ID %s\\n' "$OPERATION_ID"
START_SCRIPT_EOF
${probe}
`,
      encoding: "utf8",
    });
  }

  it("keeps launch admission on the full managed provisioning contract", () => {
    const script = managedHivraHostReadinessScript("default", "provision");

    expect(script).toContain(PORTABLE_HIVRA_PROVISIONER_VERSION);
    expect(script).toContain("sha256sum -c --status BUNDLE.sha256");
    expect(script).toContain("/root/jammy-server-cloudimg-amd64.img");
    expect(script).toContain("/etc/hivra/keys/vm-orchestrator.pub");
    expect(script).toContain("ip link show 'vmbr1'");
    expect(script).toContain('pvesm status | awk \'$1=="local-lvm"');
    expect(script).toContain('BINDING_TAG="${HIVRA_BINDING_TAG:-}"');
    expect(spawnSync("bash", ["-n"], { input: script, encoding: "utf8" })).toMatchObject({
      status: 0,
      stderr: "",
    });
  });

  it("checks the sealed standby launch source and its executable helper", () => {
    const fs = jest.requireActual<typeof import("node:fs")>("node:fs");
    const os = jest.requireActual<typeof import("node:os")>("node:os");
    const path = jest.requireActual<typeof import("node:path")>("node:path");
    const script = managedHivraHostReadinessScript("canary", "provision");
    const probe = script.slice(script.indexOf("grep -Fq 'BINDING_TAG="), script.indexOf("ip link show"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-standby-readiness-"));
    const helper = path.join(dir, "hivra-hermes-standby.sh");
    const source = path.join(process.cwd(), "provisioner");
    const run = (version: string) => spawnSync("bash", ["-s"], {
      input: probe,
      encoding: "utf8",
      env: { PATH: process.env.PATH, NODE_ENV: "test", OBSERVED_VERSION: version, PROVISIONER_DIR: dir,
        PROVISION_SCRIPT: path.join(source, "hivra-provision-on-host.sh") },
    });
    try {
      fs.copyFileSync(path.join(source, "hivra-hermes-standby.sh"), helper);
      fs.chmodSync(helper, 0o700);
      expect(run("2026.11.27.5").status).toBe(0);
      expect(run("2026.11.27.6").status).toBe(0);
      expect(run("2026.11.27.7").status).toBe(0);
      expect(run("2026.11.28.1").status).toBe(0);
      expect(run("2026.11.28.2").status).toBe(0);
      expect(run("2026.11.28.3").status).toBe(0);
      expect(run("2026.11.29.1").status).toBe(0);
      expect(run("2026.11.29.2").status).toBe(0);
      expect(run("2026.11.29.3").status).toBe(0);
      expect(run("2026.11.30.1").status).toBe(0);
      expect(run("2026.12.01.1").status).toBe(0);
      expect(run(PORTABLE_HIVRA_PROVISIONER_VERSION).status).toBe(0);
      expect(run("2026.11.27.4")).toMatchObject({ status: 1, stderr: expect.stringContaining("atomic ownership tagging") });
      fs.chmodSync(helper, 0o600);
      expect(run("2026.11.27.5")).toMatchObject({ status: 1, stderr: expect.stringContaining("executable Hermes standby helper") });
      expect(run("2026.11.27.6")).toMatchObject({ status: 1, stderr: expect.stringContaining("executable Hermes standby helper") });
      expect(run("2026.11.28.1")).toMatchObject({ status: 1, stderr: expect.stringContaining("executable Hermes standby helper") });
      expect(run("2026.11.28.2")).toMatchObject({ status: 1, stderr: expect.stringContaining("executable Hermes standby helper") });
      expect(run("2026.11.28.3")).toMatchObject({ status: 1, stderr: expect.stringContaining("executable Hermes standby helper") });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("admits lifecycle on the exact current start contract without provisioning-only host requirements", () => {
    const script = managedHivraHostReadinessScript("default", "lifecycle");

    expect(script).toContain(PORTABLE_HIVRA_PROVISIONER_VERSION);
    expect(script).toContain("sha256sum -c --status BUNDLE.sha256");
    expect(script).toContain("/etc/hivra/keys/vm-orchestrator");
    expect(script).toContain('RESULT_LOG_PATH="${HIVRA_RESULT_LOG_PATH:-${LOG_DIR}/provision-${VMID}.log}"');
    expect(script).toContain("printf 'HIVRA_OPERATION_ID %s\\n' \\\"\\$OPERATION_ID\\\"");
    expect(script).toContain('command -v qm');
    expect(script).not.toContain("/root/jammy-server-cloudimg-amd64.img");
    expect(script).not.toContain("/etc/hivra/keys/vm-orchestrator.pub");
    expect(script).not.toContain("ip link show");
    expect(script).not.toContain("pvesm status");
    expect(script).not.toContain("binding-tag enforcement");
    expect(spawnSync("bash", ["-n"], { input: script, encoding: "utf8" })).toMatchObject({
      status: 0,
      stderr: "",
    });
    expect(executeOperationReceiptProbe(script)).toMatchObject({
      status: 0,
      stderr: "",
    });
  });

  it("admits the new reviewed launch seal without dropping the preceding Canary seals", () => {
    const provision = managedHivraHostReadinessScript("canary", "provision");
    const pinned = managedHivraHostReadinessScript("canary", "provision", false, "catalog-app", true);
    const update = managedHivraHostReadinessScript("canary", "runtime-update");
    const lifecycle = managedHivraHostReadinessScript("canary", "lifecycle");

    expect(provision).toContain("PROVISIONER_DIR='/root/hivra-provisioner-canary'");
    expect(provision).toContain("  '2026.11.26.1') EXPECTED_MANIFEST_SHA=");
    expect(provision).toContain("  '2026.11.25.2') EXPECTED_MANIFEST_SHA=");
    expect(provision).toContain(`'${PORTABLE_HIVRA_PROVISIONER_VERSION}') EXPECTED_MANIFEST_SHA=`);
    expect(pinned).not.toContain("'2026.11.25.2'");
    expect(pinned).toContain("  '2026.11.26.1') EXPECTED_MANIFEST_SHA=");
    expect(pinned).toContain("  '2026.11.27.1') EXPECTED_MANIFEST_SHA=");
    expect(pinned).toContain("  '2026.11.27.2') EXPECTED_MANIFEST_SHA=");
    expect(pinned).toContain("  '2026.11.27.4') EXPECTED_MANIFEST_SHA=");
    expect(provision).toContain("  '2026.11.27.4') EXPECTED_MANIFEST_SHA=");
    expect(provision).toContain("  '2026.11.28.1') EXPECTED_MANIFEST_SHA=");
    expect(pinned).toContain("  '2026.11.28.1') EXPECTED_MANIFEST_SHA=");
    expect(pinned).toContain(`'${PORTABLE_HIVRA_PROVISIONER_VERSION}') EXPECTED_MANIFEST_SHA=`);
    expect(update).toContain(`'${PORTABLE_HIVRA_PROVISIONER_VERSION}'`);
    expect(update).not.toContain("'2026.11.25.2'");
    expect(update).not.toContain("'2026.11.26.1'");
    expect(provision).not.toContain("'2026.08.26.10'");
    expect(lifecycle).toContain("PROVISIONER_DIR='/root/hivra-provisioner-canary'");
    expect(lifecycle).toContain("'2026.08.26.10'");
    expect(spawnSync("bash", ["-n"], { input: provision, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("bash", ["-n"], { input: lifecycle, encoding: "utf8" }).status).toBe(0);
  });

  it("retains the selected sealed version and refuses missing or pre-pin receipts for pinned placement", async () => {
    const candidate = { targetId: "pve-test", env: {}, channel: "canary" as const };
    const runner = (stdout: string) => jest.fn().mockResolvedValue({ ok: true, stdout, stderr: "" });
    await expect(checkManagedHivraHostReadiness(candidate, runner("HIVRA_HOST_READY 2026.11.25.2\n")))
      .resolves.toEqual({ ok: true, provisionerVersion: "2026.11.25.2" });
    await expect(checkManagedHivraHostReadiness(candidate, runner("HIVRA_HOST_READY\n")))
      .resolves.toMatchObject({ ok: false });
    await expect(checkManagedHivraHostReadiness({ ...candidate, requirePinnedCatalogDigest: true }, runner("HIVRA_HOST_READY 2026.11.25.2\n")))
      .resolves.toMatchObject({ ok: false });
    for (const version of ["2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.27.7", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION]) {
      await expect(checkManagedHivraHostReadiness({ ...candidate, requirePinnedCatalogDigest: true },
        runner(`HIVRA_HOST_READY ${version}\n`)))
        .resolves.toEqual({ ok: true, provisionerVersion: version });
    }
  });

  it("rechecks the selected seal and rejects swapped versions, changed manifests and mismatched bytes", () => {
    const fs = jest.requireActual<typeof import("node:fs")>("node:fs");
    const os = jest.requireActual<typeof import("node:os")>("node:os");
    const path = jest.requireActual<typeof import("node:path")>("node:path");
    const version = "2026.11.26.1";
    const files = { VERSION: `${version}\n`, "hivra-catalog-app.py": "fixture catalog runner\n" };
    const release = { version, files: Object.entries(files).map(([path, content]) =>
      ({ path, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") })) };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-seal-"));
    try {
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
      const manifest = path.join(dir, "BUNDLE.sha256");
      const manifestLines = release.files.map(file => `${file.sha256}  ${file.path}\n`);
      fs.writeFileSync(manifest, [...manifestLines].reverse().join(""));
      jest.isolateModules(() => {
        jest.doMock("../../../../provisioner-releases/2026.11.26.1.json", () => release);
        const { managedCanaryLaunchSealScript } = jest.requireActual<typeof import("../managed-provisioner-readiness")>("../managed-provisioner-readiness");
        const run = (version: string) => spawnSync("bash", ["-s"], {
          input: `set -euo pipefail\n${managedCanaryLaunchSealScript([version])}\nprintf 'eligible\\n'`,
          encoding: "utf8",
          env: { PATH: `${process.env.PATH}:/sbin`, PROVISIONER_DIR: dir, NODE_ENV: "test" },
        });
        expect(run(release.version)).toMatchObject({ status: 0, stdout: "eligible\n" });
        expect(run("2026.11.25.2")).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("version mismatch") });
        fs.writeFileSync(manifest, manifestLines.slice(1).join(""));
        expect(run(release.version)).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("seal mismatch") });
        fs.writeFileSync(manifest, manifestLines.join(""));
        fs.appendFileSync(path.join(dir, "hivra-catalog-app.py"), "\n");
        expect(run(release.version)).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("integrity check failed") });
      });
    } finally {
      jest.dontMock("../../../../provisioner-releases/2026.11.26.1.json");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("managed readiness against a host bundle without the capacity admission helper", () => {
  // Prod incident, 25 Oct 2026: one managed host still ran bundle 2026.09.08.3. Readiness
  // admitted it (a compatible version with an intact manifest), placement sent
  // every launch there, and the launch kickoff died with exit 127 on the
  // missing hivra-host-capacity-admission before any VM was created.
  const fs = jest.requireActual<typeof import("node:fs")>("node:fs");
  const os = jest.requireActual<typeof import("node:os")>("node:os");
  const path = jest.requireActual<typeof import("node:path")>("node:path");
  const { PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES } = jest.requireActual<
    typeof import("@/lib/infrastructure/portable-provisioner-contract")
  >("@/lib/infrastructure/portable-provisioner-contract");
  const sourceDir = path.join(__dirname, "../../../../provisioner");
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-readiness-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function host(options: { version: string; withAdmission: boolean }) {
    const bundle = path.join(root, "hivra-provisioner");
    for (const file of PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES) {
      if (!options.withAdmission && file === "hivra-host-capacity-admission") continue;
      fs.mkdirSync(path.dirname(path.join(bundle, file)), { recursive: true });
      fs.copyFileSync(path.join(sourceDir, file), path.join(bundle, file));
    }
    fs.writeFileSync(path.join(bundle, "VERSION"), `${options.version}\n`);
    const manifest = spawnSync("bash", ["-c", "find . -type f ! -name BUNDLE.sha256 | sort | xargs sha256sum"], {
      cwd: bundle, encoding: "utf8",
    });
    expect(manifest.status).toBe(0);
    fs.writeFileSync(path.join(bundle, "BUNDLE.sha256"), manifest.stdout);
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    stub("qm", "exit 0");
    stub("pvesm", "echo 'Name Type Status'; echo 'local-lvm lvmthin active'");
    stub("ip", "exit 0");
    fs.mkdirSync(path.join(root, "keys"));
    fs.writeFileSync(path.join(root, "keys/vm-orchestrator"), "key");
    fs.writeFileSync(path.join(root, "keys/vm-orchestrator.pub"), "key");
    fs.writeFileSync(path.join(root, "jammy.img"), "image");
    return { bundle, bin };
  }

  function run(purpose: "provision" | "lifecycle" | "resize", fixture: { bundle: string; bin: string }) {
    const script = managedHivraHostReadinessScript("default", purpose)
      .replaceAll("'/root/hivra-provisioner'", `'${fixture.bundle}'`)
      .replaceAll("'/root/jammy-server-cloudimg-amd64.img'", `'${path.join(root, "jammy.img")}'`)
      .replaceAll("'/etc/hivra/keys/vm-orchestrator", `'${path.join(root, "keys/vm-orchestrator")}`);
    // Use the same Bash as the contract tests on macOS, where /bin/bash
    // predates the Linux host's conditional syntax and sha256sum is in /sbin.
    const tools = process.platform === "darwin" ? process.env.PATH : "/usr/bin:/bin";
    return spawnSync("bash", ["--noprofile", "--norc", "-s"], {
      input: script, encoding: "utf8", timeout: 10_000,
      env: { PATH: `${fixture.bin}:${tools}`, NODE_ENV: "test" },
    });
  }

  it("refuses new launches and resizes on a 2026.09.08.3 bundle so placement moves on", () => {
    const fixture = host({ version: "2026.09.08.3", withAdmission: false });
    for (const purpose of ["provision", "resize"] as const) {
      const result = run(purpose, fixture);
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("HIVRA_HOST_READY");
      expect(result.stderr).toContain("hivra-host-capacity-admission");
    }
  });

  it("keeps Start and Restart available on that host: the start helper never calls the admission helper", () => {
    const result = run("lifecycle", host({ version: "2026.09.08.3", withAdmission: false }));
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("HIVRA_HOST_READY");
  });

  it("admits launches on a current bundle", () => {
    const result = run("provision", host({ version: PORTABLE_HIVRA_PROVISIONER_VERSION, withAdmission: true }));
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("HIVRA_HOST_READY");
  });
});

describe("managed readiness per runtime", () => {
  const versionsIn = (script: string) => {
    const start = script.indexOf('case "$OBSERVED_VERSION" in');
    return [...script.slice(start, script.indexOf("\nesac", start)).matchAll(/'(\d{4}\.\d\d\.\d\d\.\d+)'/g)].map(m => m[1]);
  };

  it("places Agent Zero only on 2026.11.17.3, whose installer writes the settings file current images read", () => {
    const versions = versionsIn(managedHivraHostReadinessScript("default", "provision", false, "agent-zero"));
    expect(versions).not.toContain("2026.11.17.2");
    expect(versions).not.toContain("2026.10.20.2");
    expect(versions).toContain("2026.11.17.3");
    expect(versions).toContain(PORTABLE_HIVRA_PROVISIONER_VERSION);
  });

  it.each(["aeon", "openclaw"])("excludes releases before agent-app-versions.json for %s", (runtime) => {
    const versions = versionsIn(managedHivraHostReadinessScript("default", "provision", false, runtime));
    expect(versions).not.toContain("2026.10.20.1");
    expect(versions).not.toContain("2026.09.24.4");
    expect(versions).toContain("2026.10.20.2");
    expect(versions).toContain(PORTABLE_HIVRA_PROVISIONER_VERSION);
  });

  it("lets only hosts on the release that ships linux-server take it, and keeps Linux Desktop on older hosts", () => {
    for (const purpose of ["provision", "runtime-update"] as const) {
      expect(versionsIn(managedHivraHostReadinessScript("default", purpose, false, "linux-server"))).toEqual(
        purpose === "provision" ? ["2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.27.7", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION] : [PORTABLE_HIVRA_PROVISIONER_VERSION]);
      // DeepSeek Harness needs the release that seeds its launch-time model.
      expect(versionsIn(managedHivraHostReadinessScript("default", purpose, false, "deepseek-harness"))).toEqual(
        purpose === "provision" ? ["2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.27.7", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION] : [PORTABLE_HIVRA_PROVISIONER_VERSION]);
    }
    // Hermes is placed only from the release that lets Hivra set its own model (2026.11.12.1) on.
    expect(versionsIn(managedHivraHostReadinessScript("default", "provision", false, "hermes"))).toEqual(["2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.27.7", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION]);
    const desktop = versionsIn(managedHivraHostReadinessScript("default", "provision", false, "linux-desktop"));
    expect(desktop).toContain("2026.11.10.3");
    expect(desktop).toContain(PORTABLE_HIVRA_PROVISIONER_VERSION);
    expect(desktop).toEqual(versionsIn(managedHivraHostReadinessScript("default", "provision", false, null)));
  });

  it("keeps older compatible hosts for other agents", () => {
    for (const runtime of ["claude-code", "codex", null]) {
      expect(versionsIn(managedHivraHostReadinessScript("default", "provision", false, runtime))).toContain("2026.10.20.1");
    }
  });

  it("requires the app updater only for the runtimes that use it", () => {
    // The 2026.11.17.1 bundle dropped the pin file; requiring it blocked every
    // Aeon, OpenClaw, Agent Zero and Hermes launch on a current host.
    for (const runtime of ["aeon", "openclaw", "agent-zero", "hermes"]) {
      expect(managedHivraHostReadinessScript("canary", "provision", false, runtime)).not.toContain("agent-app-versions.json");
    }
    expect(managedHivraHostReadinessScript("default", "provision", false, "agent-zero")).toContain('need_file "$PROVISIONER_DIR/hivra-agent-app-update.sh"');
    expect(managedHivraHostReadinessScript("default", "provision", false, "claude-code")).not.toContain("agent-app-versions.json");
    expect(managedHivraHostReadinessScript("default", "provision")).not.toContain("agent-app-versions.json");
  });

  it("explains that the server needs an update instead of reporting no capacity", async () => {
    const { checkManagedHivraHostReadiness } = await import("../managed-provisioner-readiness");
    const result = await checkManagedHivraHostReadiness(
      { targetId: "t1", env: {}, channel: "default", runtimeId: "agent-zero", runtimeLabel: "Agent Zero" },
      async () => ({ ok: false, stdout: "", stderr: "Hivra provisioner version mismatch", error: "exit 1" }) as never,
    );
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("needs an update before it can run Agent Zero"),
      error: { code: "HIVRA_HOST_NEEDS_UPDATE" } });
  });
});
