/** @jest-environment node */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  HIVRA_AGENT_VM_DISK_GB,
  PORTABLE_HIVRA_PROVISIONER_BUNDLE_DIRECTORY,
  PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES,
  PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS,
  PORTABLE_HIVRA_PROVISIONER_VERSION,
  PORTABLE_HIVRA_PROVIDER_VM_PROVISIONER_VERSION,
  PORTABLE_HIVRA_RUNTIME_COMPATIBILITY,
  PORTABLE_HIVRA_SIMPLE_REQUIRED_ASSETS,
  PORTABLE_HIVRA_SUPPORTED_CATALOG_RUNTIME_IDS,
  PORTABLE_HIVRA_SUPPORTED_PROVIDER_VM_CATALOG_RUNTIME_IDS,
  portableHivraRequiredAssetsForProvisionerDirectory,
  portableProvisionerSupportsCatalogRuntime,
  portableRuntimeCompatibilityForProvisioner,
  compatibleProxmoxVersionsForRuntime,
  isCompatibleProviderVmProvisionerVersion,
  supportsModelSettingsProvisionerVersion,
  isCompatibleProxmoxProvisionerVersion,
  provisionerSupportsActivityTelemetry,
  provisionerSupportsWindowsInstaller,
  providerProvisionerSupportsCatalogRuntime,
} from "../portable-provisioner-contract";

const bundleRoot = path.join(process.cwd(), PORTABLE_HIVRA_PROVISIONER_BUNDLE_DIRECTORY);
const source = (relativePath: string) =>
  readFileSync(path.join(bundleRoot, relativePath), "utf8");
// The runtime updater: its host half, then the guest half it sends on stdin
// (one file until 2026.10.20.1).
const updaterSource = () =>
  `${source("hivra-update-guest-runtime.sh")}\n${source("hivra-guest-runtime-update.sh")}`;
const LEGACY_RUNTIME_IDS = [
  "claude-code", "codex", "aeon", "openclaw", "agent-zero", "openbot", "nuphos", "catalog-app", "hermes", "deepseek-harness",
];

// Releases before 2026.10.20.2 lack agent-app-versions.json, which the aeon,
// openclaw and agent-zero installers need, and DeepSeek Harness is admitted
// only from the release its live acceptance ran on.
const PREDECESSOR_RUNTIME_IDS = ["claude-code", "codex"];

function shellFunction(sourceText: string, name: string, nextMarker: string): string {
  const start = sourceText.indexOf(`${name}() {`);
  const end = sourceText.indexOf(nextMarker, start);
  if (start < 0 || end < 0) throw new Error(`Could not extract ${name}`);
  return sourceText.slice(start, end);
}

function runNetworkPreflight(input: {
  owned?: boolean;
  bridgeExists?: boolean;
  routes?: string;
  addresses?: string;
}) {
  const fixture = mkdtempSync(path.join(tmpdir(), "hivra-network-preflight-"));
  const fakeBin = path.join(fixture, "bin");
  const marker = path.join(fixture, "network-owner");
  const service = path.join(fixture, "hivra-network.service");
  mkdirSync(fakeBin);
  writeFileSync(path.join(fakeBin, "ip"), `#!/usr/bin/env bash
case "$*" in
  "link show hivra0") [ "\${FAKE_BRIDGE_EXISTS:-0}" = "1" ] ;;
  "-d link show hivra0") printf '%s\n' '7: hivra0: <BROADCAST> mtu 1500 bridge' ;;
  "-o -4 address show dev hivra0") printf '%s\n' "\${FAKE_ADDRESSES:-}" ;;
  "-4 route show table all") printf '%s\n' "\${FAKE_ROUTES:-}" ;;
  *) exit 1 ;;
esac
`);
  chmodSync(path.join(fakeBin, "ip"), 0o755);
  if (input.owned) {
    writeFileSync(marker, [
      "schema=1",
      "owner=hivra",
      "bridge=hivra0",
      "subnet=10.251.20.0/24",
      "gateway=10.251.20.1",
      `service=${service}`,
      "",
    ].join("\n"), { mode: 0o644 });
    writeFileSync(service, "# Hivra-owned fixture\n", { mode: 0o644 });
  }
  const result = spawnSync(
    path.join(bundleRoot, "hivra-network-preflight"),
    ["hivra0", "10.251.20", "10.251.20.1", marker, service],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_BRIDGE_EXISTS: input.bridgeExists ? "1" : "0",
        FAKE_ROUTES: input.routes ?? "",
        FAKE_ADDRESSES: input.addresses ?? "",
      },
    },
  );
  rmSync(fixture, { recursive: true, force: true });
  return result;
}

describe("portable provisioner source contract", () => {
  it("retains .05.9 compatibility but reserves fresh provider desktops for the corrected release", () => {
    const prior = "2026.09.05.9";
    expect(isCompatibleProxmoxProvisionerVersion(prior)).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion(prior)).toBe(true);
    expect(supportsModelSettingsProvisionerVersion(prior)).toBe(true);
    expect(portableProvisionerSupportsCatalogRuntime(prior, "linux-desktop")).toBe(true);
    expect(providerProvisionerSupportsCatalogRuntime(prior, "codex")).toBe(true);
    expect(providerProvisionerSupportsCatalogRuntime(prior, "linux-desktop")).toBe(false);
    expect(providerProvisionerSupportsCatalogRuntime(PORTABLE_HIVRA_PROVIDER_VM_PROVISIONER_VERSION, "linux-desktop")).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version: prior })?.provisionerVersion).toBe(prior);
  });
  it("keeps the immediately prior releases compatible after a version bump", () => {
    // Regression: the lists end with the current-version constant, so bumping it
    // to 2026.09.21.1 silently dropped installed 2026.09.15.2 computers.
    for (const prior of ["2026.09.15.1", "2026.09.15.2", "2026.09.21.1", "2026.09.22.1", "2026.09.22.2", "2026.09.24.1", "2026.09.24.2", "2026.09.24.3", "2026.09.24.4"]) {
      expect(isCompatibleProviderVmProvisionerVersion(prior)).toBe(true);
      expect(providerProvisionerSupportsCatalogRuntime(prior, "codex")).toBe(true);
      expect(providerProvisionerSupportsCatalogRuntime(prior, "claude-code")).toBe(true);
      expect(supportsModelSettingsProvisionerVersion(prior)).toBe(true);
    }
    expect(providerProvisionerSupportsCatalogRuntime("2026.09.15.1", "hermes")).toBe(false);
    expect(providerProvisionerSupportsCatalogRuntime("2026.11.12.1", "hermes")).toBe(true);
    // 2026.09.22.2 changes only the provider-VM desktop planner, so hosts on
    // 2026.09.22.1 keep the identical Proxmox lifecycle ABI and capabilities.
    expect(isCompatibleProxmoxProvisionerVersion("2026.09.22.1")).toBe(true);
    expect(portableProvisionerSupportsCatalogRuntime("2026.09.22.1", "linux-desktop")).toBe(true);
    expect(provisionerSupportsWindowsInstaller("2026.09.22.1")).toBe(true);
  });

  it("continues to admit the Agent Zero browser release for provider VM agents", () => {
    expect(isCompatibleProviderVmProvisionerVersion("2026.11.19.1")).toBe(true);
    expect(providerProvisionerSupportsCatalogRuntime("2026.11.19.1", "codex")).toBe(true);
  });
  it.each(["2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION])("keeps ordinary model, activity, and launch contracts on %s", version => {
    expect(isCompatibleProxmoxProvisionerVersion(version)).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion(version)).toBe(true);
    expect(supportsModelSettingsProvisionerVersion(version)).toBe(true);
    expect(provisionerSupportsActivityTelemetry(version)).toBe(true);
    expect(providerProvisionerSupportsCatalogRuntime(version, "codex")).toBe(true);
    expect(portableProvisionerSupportsCatalogRuntime(version, "hermes")).toBe(true);
  });
  it("does not confuse native launch compatibility with model-settings delivery", () => {
    expect(supportsModelSettingsProvisionerVersion("2026.08.28.2")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.08.28.3")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.08.28.4")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.08.29.1")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.08.29.2")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.08.29.3")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.08.29.4")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.09.04.2")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.09.04.3")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.09.04.4")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.09.05.1")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion("2026.09.05.3")).toBe(true);
    expect(supportsModelSettingsProvisionerVersion(PORTABLE_HIVRA_PROVISIONER_VERSION)).toBe(true);
    for (const version of [null, undefined, "2026.08.26.10", "2026.08.28.1", "2026.08.28.5", "latest"]) {
      expect(supportsModelSettingsProvisionerVersion(version)).toBe(false);
    }
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.28.1")).toBe(true);
  });
  it("retains the exact reviewed predecessor ABI without claiming it is the new release",()=>{
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.28.1")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.28.2")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.28.3")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.28.4")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.29.1")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.29.2")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.29.3")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.29.4")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.09.04.2")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.09.04.3")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.09.04.4")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.09.05.1")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.09.05.3")).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion(PORTABLE_HIVRA_PROVIDER_VM_PROVISIONER_VERSION)).toBe(true);
    expect(isCompatibleProviderVmProvisionerVersion("2026.08.28.5")).toBe(false);
    expect(isCompatibleProviderVmProvisionerVersion(null)).toBe(false);
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.28.1"})?.provisionerVersion).toBe("2026.08.28.1");
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.26.10"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.08.26.10",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: PREDECESSOR_RUNTIME_IDS,
    });
    expect(portableRuntimeCompatibilityForProvisioner({ready:false,version:"2026.08.26.10"})).toBeNull();
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.27.1"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.08.27.1",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: PREDECESSOR_RUNTIME_IDS,
    });
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.27.2"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.08.27.2",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: PREDECESSOR_RUNTIME_IDS,
    });
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.26.4"})).toBeNull();
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.27.3"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.08.27.3",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: PREDECESSOR_RUNTIME_IDS,
    });
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.27.4"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.08.27.4",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: PREDECESSOR_RUNTIME_IDS,
    });
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.09.04.2"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.09.04.2",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: [...PREDECESSOR_RUNTIME_IDS, "linux-desktop"],
    });
    expect(portableProvisionerSupportsCatalogRuntime("2026.09.04.2", "linux-desktop")).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.09.04.3"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.09.04.3",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: [...PREDECESSOR_RUNTIME_IDS, "linux-desktop"],
    });
    expect(portableProvisionerSupportsCatalogRuntime("2026.09.04.3", "linux-desktop")).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.09.04.4"})).toEqual({
      ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY, provisionerVersion:"2026.09.04.4",
      supportedHostCapabilities: [],
      supportedCatalogRuntimeIds: [...PREDECESSOR_RUNTIME_IDS, "linux-desktop"],
    });
    expect(portableProvisionerSupportsCatalogRuntime("2026.09.04.4", "linux-desktop")).toBe(true);
    expect(portableProvisionerSupportsCatalogRuntime("2026.09.05.1", "linux-desktop")).toBe(true);
    expect(portableProvisionerSupportsCatalogRuntime("2026.09.05.3", "linux-desktop")).toBe(true);
    expect(portableProvisionerSupportsCatalogRuntime(PORTABLE_HIVRA_PROVISIONER_VERSION, "linux-desktop")).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ready:true,version:"2026.08.27.5"})).toBeNull();
  });
  it("ships the guest model-setting dependency in the verified bundle and installer", () => {
    expect(PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES).toContain("hivra-chat/llm-application.js");
    expect(source("provision-claude-code-box.sh")).toContain("hivra-chat/llm-application.js");
    expect(source("provision-claude-code-box.sh")).toContain("for f in server.js llm-application.js guarded-files.cjs agent-zero-editor.cjs import-state.cjs chat-runs.cjs index.html app.js; do");
    expect(source("hivra-chat/server.js")).toContain('require("./llm-application.js")');
  });
  it("derives runtime compatibility from every runtime the vendored bundle accepts", () => {
    expect(PORTABLE_HIVRA_RUNTIME_COMPATIBILITY).toEqual({
      contractVersion: 1,
      provisionerVersion: PORTABLE_HIVRA_PROVISIONER_VERSION,
      supportedCatalogRuntimeIds: [
        "claude-code",
        "codex",
        "aeon",
        "openclaw",
        "agent-zero",
        "openbot",
        "nuphos",
        "catalog-app",
        "hermes",
        "deepseek-harness",
        "linux-desktop",
        "linux-server",
      ],
      supportedHostCapabilities: ["windows-installer"],
    });
    expect(PORTABLE_HIVRA_SUPPORTED_CATALOG_RUNTIME_IDS).toEqual(
      PORTABLE_HIVRA_RUNTIME_COMPATIBILITY.supportedCatalogRuntimeIds,
    );
    expect(PORTABLE_HIVRA_SUPPORTED_PROVIDER_VM_CATALOG_RUNTIME_IDS).toEqual(LEGACY_RUNTIME_IDS);
    expect(portableRuntimeCompatibilityForProvisioner({
      ready: true,
      version: PORTABLE_HIVRA_PROVISIONER_VERSION,
    })?.supportedCatalogRuntimeIds).toEqual(expect.arrayContaining(["linux-desktop", "linux-server"]));
    expect(portableRuntimeCompatibilityForProvisioner({
      ready: true,
      version: "2026.09.08.3",
    })?.supportedHostCapabilities).not.toContain("windows-installer");
    expect(portableRuntimeCompatibilityForProvisioner({
      ready: true,
      version: "2026.09.01.9",
    })?.supportedCatalogRuntimeIds).not.toContain("linux-desktop");

    const hostProvisioner = source("hivra-provision-on-host.sh");
    const runtimeInstaller = source("provision-claude-code-box.sh");
    expect(hostProvisioner).toContain(
      'case "$AGENT_KIND" in claude|codex|aeon|openclaw|agent-zero|hermes|openbot|nuphos|catalog-app|deepseek-harness|linux-desktop|linux-server)',
    );
    for (const agentKind of ["codex", "aeon", "openclaw", "agent-zero", "hermes"]) {
      expect(runtimeInstaller).toContain(`[ "$AGENT_KIND" = "${agentKind}" ]`);
    }
    expect(runtimeInstaller).toContain(
      'LOGIN_HINT="sudo -iu ${AGENT_USER} claude auth login"',
    );
  });

  it("admits the same guest disk size the host provisioner creates", () => {
    const hostProvisioner = source("hivra-provision-on-host.sh");
    const defaultDisk = hostProvisioner.match(/^DISK_GB="\$\{HIVRA_DISK_GB:-([0-9]+)\}"$/m)?.[1];
    expect(Number(defaultDisk)).toBe(HIVRA_AGENT_VM_DISK_GB);
    expect(hostProvisioner).toContain('qm disk resize "$VMID" scsi0 "${DISK_GB}G"');
  });

  it("rebases only provisioner-directory critical assets for Advanced mode", () => {
    const rebased = portableHivraRequiredAssetsForProvisionerDirectory(
      "/srv/hivra/custom-provisioner/",
    );

    expect(rebased.find((asset) => asset.id === "provision-agent")?.path)
      .toBe("/srv/hivra/custom-provisioner/hivra-provision-on-host.sh");
    expect(rebased.find((asset) => asset.id === "start-agent")?.path)
      .toBe("/srv/hivra/custom-provisioner/hivra-start-on-host.sh");
    expect(rebased.find((asset) => asset.id === "target-contract")?.path)
      .toBe("/srv/hivra/custom-provisioner/TARGET.json");
    for (const asset of PORTABLE_HIVRA_SIMPLE_REQUIRED_ASSETS.filter(
      (entry) => !["provision-agent", "start-agent", "target-contract"].includes(entry.id),
    )) {
      expect(rebased.find((entry) => entry.id === asset.id)?.path).toBe(asset.path);
    }
  });

  it("keeps VERSION and every explicit allowlist entry present, regular, and in-root", () => {
    expect(source("VERSION").trim()).toBe(PORTABLE_HIVRA_PROVISIONER_VERSION);

    for (const relativePath of PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES) {
      expect(path.isAbsolute(relativePath)).toBe(false);
      expect(relativePath.split("/")).not.toContain("..");
      const stat = lstatSync(path.join(bundleRoot, relativePath));
      expect(stat.isFile()).toBe(true);
      expect(stat.isSymbolicLink()).toBe(false);
    }
  });

  it("ships every shell/runtime entrypoint with valid syntax and executable metadata", () => {
    const executableEntries = [
      "hivra-agent-shell",
      "hivra-guest-ssh-known-hosts",
      "hivra-browser-apply",
      "hivra-network-preflight",
      "hivra-runtime-receipt.py",
      "hivra-provision-on-host.sh",
      "hivra-start-on-host.sh",
      "hivra-update-guest-runtime.sh",
      "hivra-tg-apply",
      "local-browser-keeper.py",
      "prepare-proxmox-host.sh",
      "provision-claude-code-box.sh",
    ];
    const shellEntries = executableEntries.filter(
      (relativePath) => readFileSync(path.join(bundleRoot, relativePath), "utf8").startsWith("#!/usr/bin/env bash"),
    );

    for (const relativePath of executableEntries) {
      const mode = lstatSync(path.join(bundleRoot, relativePath)).mode;
      expect(mode & 0o111).not.toBe(0);
    }

    for (const relativePath of shellEntries) {
      const syntax = spawnSync("bash", ["-n", path.join(bundleRoot, relativePath)], {
        encoding: "utf8",
      });
      expect({ relativePath, status: syntax.status, stderr: syntax.stderr }).toEqual({
        relativePath,
        status: 0,
        stderr: "",
      });
    }
  });

  it("binds every host-to-guest provisioner transfer to the exact VMID-attested SSH key", () => {
    const hostProvisioner = source("hivra-provision-on-host.sh");
    const identityGate = hostProvisioner.indexOf("prepare_guest_ssh_identity");
    const sshClient = hostProvisioner.indexOf("GSSH=(ssh", identityGate);
    const secretDocument = hostProvisioner.indexOf("guest_launch_document |", sshClient);

    expect(hostProvisioner).toContain('qm guest exec "$VMID" -- /bin/cat /etc/ssh/ssh_host_ed25519_key.pub');
    expect(hostProvisioner).toContain("qemu-guest-agent.service");
    expect(hostProvisioner).toContain('--cicustom "vendor=${CLOUD_INIT_SNIPPET_STORAGE}:snippets/$(basename "$CLOUD_INIT_SNIPPET")"');
    expect(hostProvisioner).toContain('qm set "$VMID" --delete cicustom');
    expect(hostProvisioner.indexOf("qemu-guest-agent.service")).toBeLessThan(identityGate);
    expect(hostProvisioner).toContain('vm_owned_by_operation || fail "VM ownership changed before guest SSH identity binding"');
    expect(hostProvisioner).toContain('-o StrictHostKeyChecking=yes');
    expect(hostProvisioner).toContain('-o HostKeyAlgorithms=ssh-ed25519');
    expect(hostProvisioner).toContain('-o HostKeyAlias="$GUEST_SSH_HOST_ALIAS"');
    expect(hostProvisioner).toContain('GSCP=(scp');
    // Still the VMID-attested key array; the copy is now bounded and keepalive-checked.
    expect(hostProvisioner).toContain('"${GSCP[@]}" -o ServerAliveInterval=15 -o ServerAliveCountMax=8');
    expect(hostProvisioner).toContain('-r "$PROV_DIR" "ubuntu@${IP}:${GUEST_PROVISIONER}"');
    expect(hostProvisioner).not.toContain("StrictHostKeyChecking=no");
    expect(hostProvisioner).not.toContain("UserKnownHostsFile=/dev/null");
    expect(identityGate).toBeGreaterThan(0);
    expect(sshClient).toBeGreaterThan(identityGate);
    expect(secretDocument).toBeGreaterThan(sshClient);

    const identityHelper = source("hivra-guest-ssh-known-hosts");
    const startScript = source("hivra-start-on-host.sh");
    const updateScript = updaterSource();
    expect(identityHelper).toContain('qm guest exec "$VMID" -- /bin/cat /etc/ssh/ssh_host_ed25519_key.pub');
    expect(identityHelper).toContain('qm config "$VMID"');
    for (const lifecycleScript of [startScript, updateScript]) {
      expect(lifecycleScript).toContain("hivra-guest-ssh-known-hosts");
      expect(lifecycleScript).toContain("StrictHostKeyChecking=yes");
      expect(lifecycleScript).toContain('HostKeyAlias="hivra-vmid-$VMID"');
      expect(lifecycleScript).not.toContain("StrictHostKeyChecking=no");
      expect(lifecycleScript).not.toContain("UserKnownHostsFile=/dev/null");
    }
  });

  it("generates private receipt, SBOM and notice evidence only after readiness succeeds", () => {
    const installer = source("provision-claude-code-box.sh");
    const receipt = source("hivra-runtime-receipt.py");
    expect(PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES).toContain("hivra-runtime-receipt.py");
    expect(installer).toContain('python3 "$SRC_DIR/hivra-runtime-receipt.py"');
    expect(installer.indexOf('python3 "$SRC_DIR/hivra-runtime-receipt.py"'))
      .toBeGreaterThan(installer.indexOf('ok "Agent Zero passed runtime-specific readiness"'));
    expect(installer).toContain("sha256sum -c --status runtime-receipt.sha256");
    expect(installer).toContain("sha256sum -c --status runtime-sbom.sha256");
    expect(installer).toContain("sha256sum -c --status runtime-notice-manifest.sha256");
    expect(receipt).toContain('"bomFormat": "CycloneDX"');
    expect(receipt).toContain('"format": "hivra-installed-runtime-notice-manifest-v1"');
    expect(receipt).toContain('"sourceReceiptSha256": receipt_digest');
    expect(receipt).toContain('"releaseApproved": False');
    expect(receipt).toContain('"systemPackages": packages');
    expect(receipt).toContain('"containerImages"');
    expect(receipt).not.toMatch(/\.credentials\.json|api-token|tunnelToken|modelKey|process\.environ|docker inspect .*Config/i);
  });

  it("publishes lifecycle results to the caller-bound log with the exact operation receipt", () => {
    const startHelper = source("hivra-start-on-host.sh");

    expect(startHelper).toContain(
      'RESULT_LOG_PATH="${HIVRA_RESULT_LOG_PATH:-${LOG_DIR}/provision-${VMID}.log}"',
    );
    expect(startHelper).toContain("invalid lifecycle result log path");
    expect(startHelper).toContain("printf 'HIVRA_OPERATION_ID %s\\n' \"$OPERATION_ID\"");
    expect(startHelper).toContain('mv -f -- "$tmp" "$LOG"');
    expect(startHelper).not.toMatch(/ready":(?:true|false).*?>\s*"\$LOG"/);
  });

  it("ships a bounded guest runtime updater that preserves identity and rolls back failed gateway assets", () => {
    const updater = updaterSource();
    expect(PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES).toContain("hivra-update-guest-runtime.sh");
    expect(updater).toContain("ASSETS=(server.js llm-application.js guarded-files.cjs agent-zero-editor.cjs import-state.cjs chat-runs.cjs index.html app.js)");
    expect(updater).toContain('ARCHIVE_SHA256="$(sha256sum "$ARCHIVE"');
    expect(updater).toContain('install -o root -g root -m 0600 "$ARCHIVE" "$ROOT_ARCHIVE"');
    expect(updater).toContain('sha256sum "$ROOT_ARCHIVE"');
    expect(updater.indexOf('sha256sum "$ROOT_ARCHIVE"')).toBeLessThan(updater.indexOf('tar -xzf "$ROOT_ARCHIVE"'));
    expect(updater).toContain('TOKEN_HASH_BEFORE="$(sha256sum "$TOKEN"');
    expect(updater).toContain('TOKEN_INODE_BEFORE="$(stat -c');
    expect(updater).toContain('KIND_BEFORE="$(head -c 64 "$KIND" | tr -d \'[:space:]\')"');
    expect(updater).toContain('TRUSTED_KIND=');
    expect(updater).toContain("rollback()");
    expect(updater).toContain('meta.surfaceAuth === "post-cookie-v1"');
    expect(updater).toContain("HIVRA_GUEST_RUNTIME_UPDATED");
    expect(updater).not.toMatch(/\.codex|\.claude|\/home\/bux\/\.env|SOUL\.md|USER\.md/);
  });

  it("delivers persistent terminal sessions to running computers without ending open shells", () => {
    const updater = updaterSource();
    expect(updater).toMatch(/TERMINAL_ASSETS=\(hivra-agent-shell bux-ttyd-base-path\.conf bux-box-ttyd\.service\s/);
    expect(updater).toContain('AGENT_TTYD_CONF=/etc/systemd/system/bux-ttyd.service.d/base-path.conf');
    expect(updater).toContain('BOX_TTYD_UNIT=/etc/systemd/system/bux-box-ttyd.service');
    // Linux computers keep their terminals in the shared workspace.
    expect(updater).toContain(`sed -i 's#^WorkingDirectory=.*#WorkingDirectory=/home/bux/Hivra#' "$WORK/bux-ttyd-base-path.conf" "$WORK/bux-box-ttyd.service"`);
    // Units are backed up and restored on rollback.
    expect(updater).toContain('"$BACKUP/bux-box-ttyd.service"');
    expect(updater).toContain('"$BACKUP/bux-ttyd-base-path.conf"');
    // A terminal is restarted only when idle, decided before the gateway restart drops proxied sockets.
    expect(updater.indexOf("terminal_idle 7681 /run/hivra-terminal/ttyd.sock && RESTART_AGENT_TTYD=1")).toBeLessThan(updater.indexOf("systemctl restart bux-hivra-chat.service; then rollback"));
    expect(updater).toContain("terminal_idle 7682 /run/hivra-box-terminal/ttyd.sock && RESTART_BOX_TTYD=1");
    expect(updater).toContain("systemctl try-restart bux-box-ttyd.service; then rollback");
    expect(updater).toContain("HIVRA_TERMINAL_RESTART_DEFERRED");
    // The update fails unless systemd loaded the session-keeping terminal settings.
    expect(updater).toContain(`systemctl show -p ExecStart --value "$unit" | grep -Fq '/usr/local/bin/hivra-agent-shell --'`);
  });

  it("keeps in-flight chat runs alive across gateway restarts on new and updated guests", () => {
    const updater = updaterSource();
    const installer = source("provision-claude-code-box.sh");
    const dropIn = "/etc/systemd/system/bux-hivra-chat.service.d/10-hivra-detached-runs.conf";
    for (const script of [installer, updater]) expect(script).toContain("'[Service]' 'KillMode=process'");
    expect(installer).toContain(dropIn);
    expect(updater).toContain('DROPIN="$DROPIN_DIR/10-hivra-detached-runs.conf"');
    expect(updater).toContain('node --check "$WORK/chat-runs.cjs"');
    expect(updater).toContain('bash -n "$WORK/hivra-agent-shell"');
    // The drop-in is backed up, restored on rollback, reloaded before the
    // restart, and the update fails unless systemd actually applied it.
    expect(updater).toContain('"$BACKUP/detached-runs.conf"');
    expect(updater.indexOf("systemctl daemon-reload; then rollback")).toBeLessThan(updater.indexOf("systemctl restart bux-hivra-chat.service; then rollback"));
    expect(updater).toContain('"$(systemctl show -p KillMode --value bux-hivra-chat.service)" != process');
  });

  it("refreshes the root-owned Telegram helper on running guests with backup and rollback", () => {
    const updater = updaterSource();
    const installer = source("provision-claude-code-box.sh");
    // New guests and updated guests end up with the same root-owned helper.
    expect(installer).toContain('install -o root -g root -m 0755 "$SRC_DIR/hivra-tg-apply" /usr/local/bin/hivra-tg-apply');
    expect(updater).toMatch(/TERMINAL_ASSETS=\([^)]*\bhivra-tg-apply\b[^)]*\)/);
    expect(updater).toContain('tar -czf "$ARCHIVE" -C "$PROVISIONER_DIR/hivra-chat" "${ASSETS[@]}" -C "$PROVISIONER_DIR" "${TERMINAL_ASSETS[@]}"');
    expect(updater).toContain("TG_APPLY=/usr/local/bin/hivra-tg-apply");
    expect(updater).toContain('install -o root -g root -m 0600 "$TG_APPLY" "$BACKUP/hivra-tg-apply"');
    expect(updater).toContain(': > "$BACKUP/hivra-tg-apply.absent"');
    expect(updater).toContain('bash -n "$WORK/hivra-tg-apply"');
    const rollback = shellFunction(updater, "rollback", "\n}\n");
    expect(rollback).toContain('install -o root -g root -m 0755 "$BACKUP/hivra-tg-apply" "$TG_APPLY"');
    expect(rollback).toContain('elif [ -f "$BACKUP/hivra-tg-apply.absent" ]; then rm -f -- "$TG_APPLY"; fi');
    expect(rollback).toContain('"$TG_APPLY.next"');
    // Checked before it is installed; installed before the gateway restart
    // whose failure rolls everything back.
    const install = updater.indexOf('install -o root -g root -m 0755 "$WORK/hivra-tg-apply" "$TG_APPLY.next"');
    expect(install).toBeGreaterThan(updater.indexOf('bash -n "$WORK/hivra-tg-apply"'));
    expect(install).toBeLessThan(updater.indexOf("systemctl restart bux-hivra-chat.service; then rollback"));
    expect(updater).toContain('mv -f -- "$TG_APPLY.next" "$TG_APPLY"');
    // It never rewrites the bot token or the sudoers grant.
    expect(updater).not.toMatch(/tg\.env|>\s*\/etc\/sudoers/);
  });

  it("installs the optional Claude app helper on Ubuntu Desktop computers only, through both lanes, with rollback and no restart of a running app", () => {
    const updater = updaterSource();
    const installer = source("provision-claude-code-box.sh");
    for (const file of ["hivra-claude-app.py", "hivra-claude-app.service", "claude-desktop-pin.json"]) {
      expect(PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES).toContain(file);
      expect(updater).toMatch(new RegExp(`TERMINAL_ASSETS=\\([^)]*\\b${file.replace(".", "\\.")}\\b[^)]*\\)`));
    }
    // New computers: Ubuntu Desktop on the managed Proxmox lane only, nothing started.
    expect(installer).toContain('if [ "$AGENT_KIND" = "linux-desktop" ] && [ "$PROVIDER_DESKTOP_PREPARE_ONLY" != 1 ]; then\n  install -o root -g root -m 0755 "$SRC_DIR/hivra-claude-app.py" /usr/local/bin/hivra-claude-app');
    expect(installer).toContain('install -o root -g root -m 0644 "$SRC_DIR/claude-desktop-pin.json" /usr/local/share/hivra/claude-desktop-pin.json');
    expect(installer).not.toMatch(/systemctl (enable|start|restart)[^\n]*hivra-claude-app/);
    // Running computers: only for the linux-desktop kind, checked before install,
    // backed up, restored on rollback, and the sudoers rule validated first.
    expect(updater).toContain('if [ "$TRUSTED_KIND" = linux-desktop ]; then\n  install -d -o root -g root -m 0755 "$CLAUDE_APP_PIN_DIR"');
    expect(updater).toContain("ast.parse(open(sys.argv[1], encoding=\"utf-8\").read())' \"$WORK/hivra-claude-app.py\"");
    expect(updater).toContain('visudo -cf "$CLAUDE_APP_SUDOERS.next"');
    const rollback = shellFunction(updater, "rollback", "\n}\n");
    expect(rollback).toContain('"$CLAUDE_APP_SUDOERS:hivra-claude-app.sudoers:0440"');
    expect(rollback).toContain('elif [ -f "$BACKUP/$name.absent" ]; then rm -f -- "$target"; fi');
    const install = updater.indexOf('install -o root -g root -m 0755 "$WORK/hivra-claude-app.py" "$CLAUDE_APP.next"');
    expect(install).toBeGreaterThan(updater.indexOf('ast.parse(open(sys.argv[1]'));
    expect(install).toBeLessThan(updater.indexOf("systemctl restart bux-hivra-chat.service; then rollback"));
    // An update never restarts or stops the supervisor, so an open Claude session
    // is never interrupted by Update & restart.
    expect(updater).not.toMatch(/systemctl [^\n]*(restart|stop|start|enable|disable)[^\n]*hivra-claude-app/);
    // The grant is exact and identical in both lanes.
    const grant = "NOPASSWD: /usr/local/bin/hivra-claude-app status, /usr/local/bin/hivra-claude-app install, /usr/local/bin/hivra-claude-app mode app, /usr/local/bin/hivra-claude-app mode desktop, /usr/local/bin/hivra-claude-app remove";
    expect(updater).toContain(grant);
    expect(installer).toContain(grant);
  });

  it("gives Agent Zero a stop grace that fits inside every host shutdown budget", () => {
    const installer = source("provision-claude-code-box.sh");
    const unit = installer.slice(
      installer.indexOf("cat > /etc/systemd/system/hivra-agent-zero.service <<UNIT"),
      installer.indexOf("chmod 0644 /etc/systemd/system/hivra-agent-zero.service"),
    );
    const grace = Number((unit.match(/^ExecStop=\/usr\/bin\/docker stop -t (\d+) hivra-agent-zero$/m) || [])[1]);
    const unitTimeout = Number((unit.match(/^TimeoutStopSec=(\d+)$/m) || [])[1]);
    // Every way the dashboard shuts a Hivra computer down gracefully before
    // it hard-stops the VM (`qm stop`): lifecycle stop/restart/update/resize,
    // idle parking, snapshot restore and the prepared canary computers.
    const dashboard = (relativePath: string) => readFileSync(path.join(process.cwd(), relativePath), "utf8");
    const lifecycle = dashboard("src/app/api/hivra/agents/[id]/action/route.ts");
    const lifecycleBudgets = [...lifecycle.matchAll(/verifiedStop(?:VmBody|VmScript)\(vmid, (\d+)[,)]/g)].map((m) => Number(m[1]));
    const otherBudgets = [
      "src/lib/hivra/park-idle-agents.ts",
      "src/lib/hivra/agent-snapshots.ts",
      "src/lib/hivra/prepared-canary-computers.ts",
    ].flatMap((file) => [...dashboard(file).matchAll(/qm shutdown \S+ --timeout (\d+)/g)].map((m) => Number(m[1])));
    // stop, restart and resize at least; the other three files one or more each.
    expect(lifecycleBudgets.length).toBeGreaterThanOrEqual(3);
    expect(otherBudgets.length).toBeGreaterThanOrEqual(3);
    const shortestHostBudget = Math.min(...lifecycleBudgets, ...otherBudgets);

    // More than docker's 10 s default, which kills Agent Zero mid-save.
    expect(grace).toBeGreaterThan(10);
    // systemd never kills `docker stop` before the container's grace ends...
    expect(unitTimeout).toBeGreaterThanOrEqual(grace + 5);
    // ...and the whole guest still powers off (10 s for everything else)
    // before the host gives up on its graceful shutdown and hard-stops the VM.
    expect(unitTimeout + 10).toBeLessThanOrEqual(shortestHostBudget);
  });

  it("does not default installer dependencies to a moving main/latest reference", () => {
    const installerSource = [
      source("prepare-proxmox-host.sh"),
      source("provision-claude-code-box.sh"),
    ]
      .join("\n")
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");

    expect(installerSource).not.toMatch(/\$\{[A-Z0-9_]+:-(?:main|latest)\}/i);
    expect(installerSource).not.toMatch(/(?:^|\s)--branch\s+(?:main|latest)(?:\s|$)/i);
    expect(installerSource).not.toMatch(/(?:@|\/releases\/)(?:main|latest)(?:[\s/"']|$)/i);
    expect(installerSource).toContain("BUX_REF=\"${BUX_REF:-f17c1b31d6688dd92e745ade650e00d46b4dc4da}\"");
    // Hivra pins no agent version: the installer asks upstream for its newest
    // release once, at launch, and installs that exact version, commit or
    // image digest, so nothing moves under the computer after launch.
    expect(existsSync(path.join(bundleRoot, "agent-app-versions.json"))).toBe(false);
    expect(existsSync(path.join(bundleRoot, "agent-cli-versions.json"))).toBe(false);
    expect(installerSource).toContain('CLAUDE_CODE_VERSION="$(latest_or_die @anthropic-ai/claude-code)"');
    expect(installerSource).toContain('CODEX_CLI_VERSION="$(latest_or_die @openai/codex)"');
    expect(installerSource).toContain('OPENCLAW_VERSION="$(latest_or_die openclaw)"');
    expect(installerSource).toContain("git ls-remote");
    expect(installerSource).toContain('A0_IMAGE="${A0_REPO}@${AGENT_ZERO_IMAGE_DIGEST}"');
    expect(installerSource).toContain('[[ "$AGENT_ZERO_IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "could not read the Agent Zero image digest"');
  });

  it("keeps the plain Linux computer independent from the Bux agent checkout", () => {
    const installer = source("provision-claude-code-box.sh");

    expect(installer).toContain('if [ "$AGENT_KIND" = "linux-desktop" ]; then');
    expect(installer).toContain("standalone Linux Desktop access base");
    expect(installer).toContain("node-v${NODE_VERSION}-linux-x64.tar.xz");
    expect(installer).toContain("ttyd/releases/download/${TTYD_VERSION}/ttyd.x86_64");
    expect(installer).toContain("NODE_LINUX_X64_SHA256");
    expect(installer).toContain("TTYD_LINUX_X64_SHA256");
  });

  it("installs and starts the QEMU guest agent that the VM contract enables", () => {
    const hostProvisioner = source("hivra-provision-on-host.sh");
    const runtimeInstaller = source("provision-claude-code-box.sh");

    expect(hostProvisioner).toContain("--agent enabled=1");
    expect(runtimeInstaller).toMatch(/apt_get install -y[^\n]*qemu-guest-agent/);
    expect(runtimeInstaller).toContain("systemctl enable --now qemu-guest-agent");
  });

  it("keeps preparation mutually exclusive, checksum-gated, and east-west isolated", () => {
    const prepare = source("prepare-proxmox-host.sh");

    expect(prepare).toContain("/run/lock/hivra-host-prepare.lock");
    expect(prepare).toContain("flock -n 9");
    expect(prepare).toContain("UBUNTU_IMAGE_SHA256");
    expect(prepare).toContain("sha256sum -c -");
    expect(prepare).toContain("table bridge hivra_isolation");
    expect(prepare).toContain('meta ibrname "${BRIDGE}" meta obrname "${BRIDGE}" drop');
    expect(prepare).toContain("HIVRA6_INPUT");
    expect(prepare).toContain("HIVRA6_EGRESS");
    expect(prepare).toContain("sha256sum -c --status BUNDLE.sha256");
    expect(prepare).toContain("systemctl is-active --quiet hivra-network.service");
    expect(prepare).not.toMatch(/\bqm\s+(?:create|clone|start|stop|destroy|set|resize)\b/);
  });

  it("refuses foreign network objects and overlapping routes before host mutation", () => {
    const foreignBridge = runNetworkPreflight({ bridgeExists: true });
    expect(foreignBridge.status).not.toBe(0);
    expect(foreignBridge.stderr).toContain("refusing to adopt an existing unowned bridge");

    const overlap = runNetworkPreflight({
      routes: "10.251.0.0/16 dev vmbr0 proto kernel scope link",
    });
    expect(overlap.status).not.toBe(0);
    expect(overlap.stderr).toContain("selected subnet overlaps existing route");
  });

  it("allows an exact, marked Hivra network contract to upgrade idempotently", () => {
    const result = runNetworkPreflight({
      owned: true,
      bridgeExists: true,
      addresses: "7: hivra0    inet 10.251.20.1/24 scope global hivra0",
      routes: [
        "10.251.20.0/24 dev hivra0 proto kernel scope link src 10.251.20.1",
        "local 10.251.20.1 dev hivra0 table local proto kernel scope host",
        "default via 192.0.2.1 dev vmbr0",
      ].join("\n"),
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    expect(result.stdout).toContain("HIVRA_NETWORK_PREFLIGHT_OK");
  });

  it("keeps allocation failures truthful and releases the shared IP lock only after reservation", () => {
    const provision = source("hivra-provision-on-host.sh");

    expect(provision).toContain("umask 077");
    expect(provision).toContain("unsupported agent kind");
    expect(provision).not.toContain('*) AGENT_KIND="claude"');
    expect(provision).toContain('ALLOCATION_LOCK_FD="${HIVRA_ALLOCATION_LOCK_FD:-}"');
    expect(provision).toContain('qm set "$VMID" --ipconfig0');
    expect(provision.indexOf('qm set "$VMID" --ipconfig0')).toBeLessThan(
      provision.indexOf("release_allocation_lock", provision.indexOf('qm set "$VMID" --ipconfig0')),
    );
    expect(provision.indexOf('qm create "$VMID"')).toBeLessThan(
      provision.indexOf("CREATED=1", provision.indexOf('qm create "$VMID"')),
    );
    expect(provision).toContain("cleanup could not be verified");
    expect(provision).toContain("cleanup verified");
    expect(provision).toContain('pvesm list "$STORAGE"');
    expect(provision).toContain('ALLOCATION_RECEIPT_FILE="/run/hivra-provision/${VMID}.allocated"');
    expect(provision).toContain('binding_tag=%s\\nvmid=%s');
    expect(provision).toContain('TAGS="${BINDING_TAG};${OPERATION_TAG}"');
    expect(provision).toContain('--tags "$TAGS"');
    expect(provision.indexOf("release_allocation_lock", provision.indexOf("cleanup()"))).toBeGreaterThan(
      provision.indexOf("cleanup verification failed", provision.indexOf("cleanup()")),
    );
    expect(provision).not.toMatch(/"api_token"/);
  });

  it("keeps bearer secrets out of URLs, logs, and ssh/sudo argv", () => {
    const server = source("hivra-chat/server.js");
    const provision = source("hivra-provision-on-host.sh");
    const page = readFileSync(
      path.join(process.cwd(), "src/app/dashboard/agent/[id]/page.tsx"),
      "utf8",
    );
    // The page's embedded surfaces share one bootstrap handshake.
    const surfaceBootstrap = readFileSync(
      path.join(process.cwd(), "src/components/hivra/useSurfaceBootstrap.ts"),
      "utf8",
    );

    expect(server).toContain('req.method === "POST" && u === "/auth/bootstrap"');
    expect(server).toContain('const AUTH_COOKIE = "__Host-hivra_auth"');
    expect(server).toContain("cookieAuthMayMutate(req)");
    expect(server).toContain('parsed.protocol === "https:" && parsed.host.toLowerCase() === host');
    expect(server).toContain('Boolean(req.headers["upgrade"])');
    expect(server).not.toContain('searchParams.get("token")');
    expect(server).not.toContain("?token=");
    expect(server).toContain('surfaceAuth: "post-cookie-v1"');
    expect(page).toContain('method="POST"');
    expect(page).toContain("useSurfaceBootstrap({ url, token, active, recheck: signInEpoch, metadataCache, surface, expected })");
    expect(surfaceBootstrap).toContain('/auth/bootstrap');
    expect(surfaceBootstrap).toContain('record.surfaceAuth === "post-cookie-v1"');
    expect(surfaceBootstrap).toContain('credentials: "omit"');
    for (const client of [page, surfaceBootstrap]) {
      expect(client).not.toContain('legacyQueryToken');
      expect(client).not.toContain('encodeURIComponent(token)');
      expect(client).not.toContain('searchParams.set("token"');
      expect(client).not.toContain("postMessage");
    }
    expect(provision).not.toMatch(/sudo env[^\n]*HIVRA_MODEL_KEY/);
    expect(provision).not.toMatch(/HIVRA_TUNNEL_TOKEN_B64=[^\n]*bash -s/);
    expect(provision).toContain("guest_launch_document |");
    // The agent-run reporter credential is optional in the handoff, never
    // inherited by host children, and reaches the guest only inside the
    // strictly validated stdin document.
    expect(provision).not.toMatch(/HIVRA_ACTIVITY_TELEMETRY[^\n]*bash -s/);
    expect(provision).toContain('HIVRA_ACTIVITY_TELEMETRY="$(read_optional_secret_b64 HIVRA_ACTIVITY_TELEMETRY_B64)"');
    expect(provision).toContain("export -n HIVRA_ACTIVITY_TELEMETRY");
    expect(provision).toContain('"$HIVRA_COMPUTER_ID" "$HIVRA_CONTROL_ORIGIN" "${HIVRA_ACTIVITY_TELEMETRY:-}"');
    expect(provision).toContain('set(value) != {"endpoint", "resourceId", "token", "expiresAt"}');
    expect(provision).toContain('r"(?::[0-9]{1,5})?/api/activity/ingest"');
    expect(provision).toContain('r"hvra_otlp_v1\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+"');
    expect(provision).toContain('if values[0] not in ("claude", "codex"):');
    expect(provision).toContain("GUEST_PROVISIONER=/tmp/hivra-provisioner");
    expect(provision).toContain('if [ "$AGENT_KIND" = "deepseek-harness" ] || [ -n "$PREPARED_RUNTIME" ]; then');
    expect(provision).toContain("GUEST_PROVISIONER=/opt/hivra/provider-bundle");
    expect(provision).toContain("sudo -n /usr/bin/python3 -I -B ${GUEST_PROVISIONER}/hivra-install-agent.py");
    expect(provision).toContain("native provisioner source is not root-owned");
    expect(provision).not.toContain("GUEST_MODEL_SECRET");
    expect(provision).not.toContain("GUEST_TUNNEL_SECRET");
    expect(provision).toContain("/var/lib/hivra/provision-results/${VMID}.secret");
  });

  it("serializes and ownership-guards lifecycle mutations with live admission and resize rollback", () => {
    const start = source("hivra-start-on-host.sh");
    const action = readFileSync(
      path.join(process.cwd(), "src/app/api/hivra/agents/[id]/action/route.ts"),
      "utf8",
    );

    expect(start).toContain("/run/lock/hivra-allocation.lock");
    expect(start).toContain("HIVRA_BINDING_TAG_ENFORCED");
    expect(start).toContain("refusing to start VMID $VMID without its exact Hivra binding tag");
    // Live memory/CPU admission is delegated to the shared host-capacity helper
    // (behaviourally covered in host-capacity-admission.test.ts) and must run
    // under the lifecycle lock before the VM is started.
    const admission = start.indexOf('bash "${PROVISIONER_DIR}/hivra-host-capacity-admission" "$VMID"');
    expect(admission).toBeGreaterThan(start.indexOf("flock -w 60 8"));
    expect(admission).toBeLessThan(start.indexOf('qm start "$VMID"'));
    expect(start.indexOf("release_lifecycle_lock")).toBeLessThan(start.indexOf("# wait for the box to boot"));
    expect(action).toContain("lifecycleMutationPrelude");
    expect(action).toContain("const serializedAdmission = buildHostCapacityAdmissionCommand(");
    // Resize admission runs under the lifecycle prelude, before the VM is stopped and resized.
    const resizeAdmission = action.indexOf("${serializedAdmission}");
    expect(resizeAdmission).toBeGreaterThan(action.indexOf("${lifecyclePrelude}"));
    expect(resizeAdmission).toBeLessThan(action.indexOf("${verifiedStopVmBody(vmid, 40)}", resizeAdmission));
    expect(action).toContain("restore_previous_size");
    expect(action).toContain("new size failed to start and prior config could not be restored");
    expect(action).toContain("HIVRA_BINDING_TAG_ENFORCED=${executionContext.infrastructureBindingTagEnforced");
  });

  it("refuses to start the box gateway without a valid 256-bit token", () => {
    const fakeHome = mkdtempSync(path.join(tmpdir(), "hivra-auth-test-"));
    try {
      const result = spawnSync(process.execPath, [path.join(bundleRoot, "hivra-chat/server.js")], {
        encoding: "utf8",
        env: { ...process.env, HOME: fakeHome, HIVRA_CHAT_PORT: "0" },
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("refusing to start an unauthenticated access gateway");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("fails hard on web-runtime install/start/readiness and pins mutable sources", () => {
    const installer = source("provision-claude-code-box.sh");

    expect(installer).toContain("cd '${AEON_DASH}' && npm ci");
    expect(installer).toContain('|| die "aeon production build failed"');
    expect(installer).toContain('|| die "openclaw npm install failed"');
    expect(installer).toContain('|| die "Agent Zero image pull failed');
    expect(installer).toContain('A0_IMAGE="${A0_REPO}@${AGENT_ZERO_IMAGE_DIGEST}"');
    expect(installer).toContain("wait_for_http");
    expect(installer).toContain("wait_for_exact_http_200");
    expect(installer).toContain("wait_for_browser_ready");
    expect(installer).toContain(
      'wait_for_exact_http_200 "http://127.0.0.1:${HIVRA_CHAT_PORT}/healthz"',
    );
    expect(installer).toContain('die "browser automation and live view did not become ready"');
    expect(installer).toContain("hivra-xvfb.service hivra-x11vnc.service hivra-novnc.service bux-local-browser.service");
    expect(installer).toContain("http://127.0.0.1:6080/vnc.html");
    expect(installer).toContain('"http://127.0.0.1:${cdp_port}/json/version"');
    expect(source("bux-hivra-chat.service")).toContain("Environment=BUX_LOCAL_CDP_PORT=9222");
    expect(installer).toContain(
      's#^Environment=BUX_LOCAL_CDP_PORT=.*#Environment=BUX_LOCAL_CDP_PORT=${CDP_PORT}#',
    );
    expect(installer).not.toContain('warn "browser.env not written yet');
    expect(installer).not.toContain(
      'curl -fsS --max-time 5 "http://127.0.0.1:${HIVRA_CHAT_PORT}/healthz"',
    );
    expect(installer).toContain("passed runtime-specific readiness");
    expect(installer).not.toContain("https://get.docker.com");
    expect(installer).not.toContain("npm ci || npm install");
  });

  it("waits through delayed chat readiness and fails when exact HTTP 200 never arrives", () => {
    const installer = source("provision-claude-code-box.sh");
    const helper = shellFunction(
      installer,
      "wait_for_exact_http_200",
      "wait_for_browser_ready() {",
    );
    const fixture = mkdtempSync(path.join(tmpdir(), "hivra-chat-readiness-"));
    const counter = path.join(fixture, "attempts");
    try {
      const delayed = spawnSync("bash", [], {
        encoding: "utf8",
        input: `curl() {
  n=0; [ ! -f '${counter}' ] || n="$(cat '${counter}')"
  n=$((n + 1)); printf '%s' "$n" > '${counter}'
  if [ "$n" -lt 3 ]; then printf '503'; else printf '200'; fi
}
sleep() { :; }
${helper}
wait_for_exact_http_200 'http://127.0.0.1:8080/healthz'
printf 'attempts=%s\n' "$(cat '${counter}')"
`,
      });
      expect(delayed).toMatchObject({ status: 0, stdout: "attempts=3\n", stderr: "" });

      const timeout = spawnSync("bash", [], {
        encoding: "utf8",
        input: `curl() { printf '503'; }
sleep() { :; }
${helper}
wait_for_exact_http_200 'http://127.0.0.1:8080/healthz'
`,
      });
      expect(timeout.status).toBe(1);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("waits for every browser service, custom-port CDP, and live-view readiness", () => {
    const installer = source("provision-claude-code-box.sh");
    const helper = shellFunction(
      installer,
      "wait_for_browser_ready",
      '\nverify_native_terminals\n',
    );
    const fixture = mkdtempSync(path.join(tmpdir(), "hivra-browser-readiness-"));
    const envFile = path.join(fixture, "browser.env");
    const counter = path.join(fixture, "attempts");
    const serviceCalls = path.join(fixture, "service-calls");
    const curlCalls = path.join(fixture, "curl-calls");
    try {
      const delayed = spawnSync("bash", [], {
        encoding: "utf8",
        input: `systemctl() { printf '%s\n' "$*" >> '${serviceCalls}'; return 0; }
curl() {
  local url="\${!#}"
  printf '%s\n' "$url" >> '${curlCalls}'
  case "$url" in
    'http://127.0.0.1:9333/json/version'|'http://127.0.0.1:6080/vnc.html') printf '200' ;;
    *) printf '404' ;;
  esac
}
sleep() {
  n=0; [ ! -f '${counter}' ] || n="$(cat '${counter}')"
  n=$((n + 1)); printf '%s' "$n" > '${counter}'
  if [ "$n" -ge 2 ]; then
    printf '%s\n' 'BU_CDP_WS=ws://127.0.0.1:9333/devtools/browser/test-id' > '${envFile}'
  fi
}
${helper}
wait_for_browser_ready '${envFile}' 9333
printf 'attempts=%s\n' "$(cat '${counter}')"
`,
      });
      expect(delayed).toMatchObject({ status: 0, stdout: "attempts=2\n", stderr: "" });
      expect(readFileSync(serviceCalls, "utf8")).toContain("is-active --quiet hivra-xvfb.service");
      expect(readFileSync(serviceCalls, "utf8")).toContain("is-active --quiet hivra-x11vnc.service");
      expect(readFileSync(serviceCalls, "utf8")).toContain("is-active --quiet hivra-novnc.service");
      expect(readFileSync(serviceCalls, "utf8")).toContain("is-active --quiet bux-local-browser.service");
      expect(readFileSync(curlCalls, "utf8")).toContain("http://127.0.0.1:9333/json/version");
      expect(readFileSync(curlCalls, "utf8")).toContain("http://127.0.0.1:6080/vnc.html");

      writeFileSync(envFile, "BU_CDP_WS=ws://127.0.0.1:9333/devtools/browser/test-id\n");
      const brokenLiveView = spawnSync("bash", [], {
        encoding: "utf8",
        input: `systemctl() { return 0; }
curl() {
  local url="\${!#}"
  if [ "$url" = 'http://127.0.0.1:6080/vnc.html' ]; then printf '503'; else printf '200'; fi
}
sleep() { :; }
${helper}
wait_for_browser_ready '${envFile}' 9333
`,
      });
      expect(brokenLiveView.status).toBe(1);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("documents every fetched runtime and integrity pin", () => {
    const provenance = source("PROVENANCE.md");
    for (const pin of [
      "ff271290a23279ce764561dbe2e9c3ec29da899535b571a987c37b47970c2ad9",
      "f17c1b31d6688dd92e745ade650e00d46b4dc4da",
      "8b8d719715ec9bb68fb858a1e334d23209047d82",
      "2026.8.2",
      "fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2",
      "157.0.8103.50-1",
      "92148bd14dc05823a64061c2fafcf20d4d82b3fc56f5831206f16d2ac9ee3f79",
      "2.98.0",
      "f65a3fa2fa0eb2e97c445ee3f5e087a40aae03b64847f45a8f13805e504535d6",
    ]) {
      expect(provenance).toContain(pin);
    }
  });
});

describe("per-runtime provisioner minimums", () => {
  it("agent-zero needs the release that seeds /a0/usr/.env for current images", () => {
    expect(portableProvisionerSupportsCatalogRuntime("2026.11.17.2", "agent-zero")).toBe(false);
    expect(portableProvisionerSupportsCatalogRuntime("2026.10.20.2", "agent-zero")).toBe(false);
    expect(portableProvisionerSupportsCatalogRuntime("2026.11.17.3", "agent-zero")).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version: "2026.11.17.2" })?.supportedCatalogRuntimeIds)
      .not.toContain("agent-zero");
  });

  it.each(["aeon", "openclaw"])("%s needs a release that ships its app updater", (runtime) => {
    expect(portableProvisionerSupportsCatalogRuntime("2026.10.20.1", runtime)).toBe(false);
    expect(portableProvisionerSupportsCatalogRuntime("2026.09.24.4", runtime)).toBe(false);
    expect(portableProvisionerSupportsCatalogRuntime("2026.10.20.2", runtime)).toBe(true);
    expect(portableProvisionerSupportsCatalogRuntime(PORTABLE_HIVRA_PROVISIONER_VERSION, runtime)).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version: "2026.10.20.1" })?.supportedCatalogRuntimeIds)
      .not.toContain(runtime);
  });

  it("does not hold other runtimes to those minimums", () => {
    for (const runtime of ["claude-code", "codex"]) {
      expect(portableProvisionerSupportsCatalogRuntime("2026.10.20.1", runtime)).toBe(true);
    }
  });
});

describe("deepseek-harness provisioner minimum", () => {
  it("is admitted only from the release its live acceptance ran on", () => {
    expect(portableProvisionerSupportsCatalogRuntime(PORTABLE_HIVRA_PROVISIONER_VERSION, "deepseek-harness")).toBe(true);
    expect(PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS["deepseek-harness"]).toBe("2026.11.10.5");
    for (const version of ["2026.11.10.4", "2026.11.10.3", "2026.11.03.1", "2026.10.20.2", "2026.10.20.1", "2026.09.04.2", "2026.08.26.10"]) {
      expect({ version, deepseek: portableProvisionerSupportsCatalogRuntime(version, "deepseek-harness") }).toEqual({ version, deepseek: false });
      expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version })?.supportedCatalogRuntimeIds).not.toContain("deepseek-harness");
    }
    expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version: PORTABLE_HIVRA_PROVISIONER_VERSION })?.supportedCatalogRuntimeIds)
      .toContain("deepseek-harness");
  });

  it("skips an older managed host in placement and leaves other runtimes' lists alone", () => {
    expect(compatibleProxmoxVersionsForRuntime("deepseek-harness")).toEqual(["2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.27.7", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION]);
    expect(compatibleProxmoxVersionsForRuntime("claude-code")).toEqual(compatibleProxmoxVersionsForRuntime(null));
    expect(compatibleProxmoxVersionsForRuntime("codex")).toEqual(compatibleProxmoxVersionsForRuntime(null));
  });

  it("keeps a connected server's DeepSeek check off the My cloud lane, which stays private", () => {
    // Provider VMs keep their own list; this change does not widen it.
    expect(PORTABLE_HIVRA_SUPPORTED_PROVIDER_VM_CATALOG_RUNTIME_IDS).toEqual(LEGACY_RUNTIME_IDS);
  });

  it("ships the guest bundle files the acceptance run installs", () => {
    for (const file of ["install-native.py", "install-guest.py", "update-guest.py", "runtime-process.cjs", "native-broker.cjs", "gateway-policy.cjs"]) {
      expect(PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES).toContain(`deepseek-harness/${file}`);
    }
    expect(source("hivra-provision-on-host.sh")).toContain("DeepSeek Harness requires pre-journaled named HTTPS access");
  });
});

describe("linux-server provisioner minimum", () => {
  it("needs the release that ships the kind, and leaves Linux Desktop placement unchanged", () => {
    expect(portableProvisionerSupportsCatalogRuntime("2026.11.10.4", "linux-server")).toBe(true);
    for (const version of ["2026.11.10.3", "2026.11.10.2", "2026.11.10.1", "2026.11.03.1", "2026.10.20.2", "2026.09.04.2"]) {
      expect({ version, linuxServer: portableProvisionerSupportsCatalogRuntime(version, "linux-server") }).toEqual({ version, linuxServer: false });
      expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version })?.supportedCatalogRuntimeIds).not.toContain("linux-server");
    }
    // A host on .3 still takes Linux Desktop; a host on .4 takes both profiles.
    expect(portableProvisionerSupportsCatalogRuntime("2026.11.10.3", "linux-desktop")).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version: "2026.11.10.3" })?.supportedCatalogRuntimeIds).toContain("linux-desktop");
    expect(portableProvisionerSupportsCatalogRuntime("2026.11.10.4", "linux-desktop")).toBe(true);
    expect(portableRuntimeCompatibilityForProvisioner({ ready: true, version: "2026.11.10.4" })?.supportedCatalogRuntimeIds)
      .toEqual(expect.arrayContaining(["linux-desktop", "linux-server"]));
    expect(compatibleProxmoxVersionsForRuntime("linux-server")).toEqual(["2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.27.7", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION]);
    expect(compatibleProxmoxVersionsForRuntime("linux-desktop")).toEqual(expect.arrayContaining(["2026.11.10.3", "2026.11.10.4"]));
    // Linux Desktop has no per-runtime minimum, so host readiness is the same list as before.
    expect(compatibleProxmoxVersionsForRuntime("linux-desktop")).toEqual(compatibleProxmoxVersionsForRuntime(null));
  });

  it("is refused by every provider-VM check", () => {
    expect(providerProvisionerSupportsCatalogRuntime(PORTABLE_HIVRA_PROVIDER_VM_PROVISIONER_VERSION, "linux-server")).toBe(false);
    expect(PORTABLE_HIVRA_SUPPORTED_PROVIDER_VM_CATALOG_RUNTIME_IDS as readonly string[]).not.toContain("linux-server");
  });

  it("wraps the accepted AGENT_KIND values with the same shell, Python and gateway allowlists", () => {
    expect(source("hivra-install-agent.py")).toContain('LINUX_COMPUTER_KINDS = {"linux-desktop", "linux-server"}');
    expect(source("hivra-runtime-receipt.py")).toContain('"linux-desktop", "linux-server"), required=True');
    expect(source("hivra-agent-shell")).toContain("aeon|openclaw|agent-zero|hermes|openbot|nuphos|catalog-app|linux-desktop|linux-server)");
    expect(source("hivra-chat/server.js")).toContain('["deepseek-harness", "linux-desktop", "linux-server"].includes(process.env.HIVRA_AGENT_KIND)');
  });
});
