import { trimTrailingSlashes } from "@/lib/string-utils";
/**
 * Versioned contract shared by Simple-mode preparation, read-only preflight,
 * and target-bound lifecycle execution.
 *
 * Keep this module free of filesystem and credential access so importing the
 * contract cannot accidentally pull server secrets into a client bundle.
 */

export const PORTABLE_HIVRA_PROVISIONER_VERSION = "2027.01.02.1";
export const PORTABLE_HIVRA_PROVISIONER_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const PORTABLE_HIVRA_PROVISIONER_MAX_BUNDLE_BYTES = PORTABLE_HIVRA_PROVISIONER_MAX_FILE_BYTES + 64 * 1024;
/** Exact reviewed releases with the same Proxmox lifecycle/runtime ABI. An
 * installed computer retains its observed version; accepting this predecessor
 * does not install, upgrade, or advertise the new provider-VM option there.
 * Earlier releases lacked required lifecycle/security fixes and stay rejected.
 */
export const PORTABLE_HIVRA_COMPATIBLE_PROXMOX_VERSIONS = [
  "2026.08.26.10",
  "2026.08.27.1",
  "2026.08.27.2",
  "2026.08.27.3",
  "2026.08.27.4",
  "2026.08.28.1",
  "2026.08.28.2",
  "2026.08.28.3",
  "2026.08.28.4",
  "2026.08.29.1",
  "2026.08.29.2",
  "2026.08.29.3",
  "2026.08.29.4",
  "2026.08.29.5",
  "2026.08.30.1",
  "2026.08.30.2",
  "2026.08.31.1",
  "2026.08.31.4",
  "2026.09.01.1",
  "2026.09.01.2",
  "2026.09.01.6",
  "2026.09.01.7",
  "2026.09.01.8",
  "2026.09.01.9",
  "2026.09.04.2",
  "2026.09.04.3",
  "2026.09.04.4",
  "2026.09.05.1",
  "2026.09.05.3",
  "2026.09.05.4",
  "2026.09.05.5",
  "2026.09.05.6",
  "2026.09.05.7",
  "2026.09.05.8",
  "2026.09.05.9",
  "2026.09.05.10",
  "2026.09.06.1",
  "2026.09.06.2",
  "2026.09.06.3",
  "2026.09.06.4",
  "2026.09.07.1",
  "2026.09.08.1",
  "2026.09.08.2",
  "2026.09.08.3",
  "2026.09.15.2",
  "2026.09.21.1",
  "2026.09.22.1",
  "2026.09.22.2",
  "2026.09.24.1",
  "2026.09.24.2",
  "2026.09.24.3",
  "2026.09.24.4",
  "2026.10.07.1",
  "2026.10.20.1",
  "2026.10.20.2",
  "2026.11.03.1",
  "2026.11.10.1",
  "2026.11.10.2",
  "2026.11.10.3",
  "2026.11.10.4",
  "2026.11.10.5",
  "2026.11.11.1",
  "2026.11.11.2",
  "2026.11.11.3",
  "2026.11.11.4",
  "2026.11.11.5",
  "2026.11.11.6",
  "2026.11.11.7",
  "2026.11.12.1",
  "2026.11.12.2",
  "2026.11.12.3",
  "2026.11.12.4",
  "2026.11.12.5",
  "2026.11.13.1",
  "2026.11.13.2",
  "2026.11.13.3",
  "2026.11.13.4",
  "2026.11.13.5",
  "2026.11.13.6",
  "2026.11.14.1",
  "2026.11.15.1",
  "2026.11.15.2",
  "2026.11.15.3",
  "2026.11.15.5",
  "2026.11.15.6",
  "2026.11.15.7",
  "2026.11.15.8",
  "2026.11.17.1",
  "2026.11.17.2",
  "2026.11.17.3",
  "2026.11.17.4",
  "2026.11.17.5",
  "2026.11.17.6",
  "2026.11.17.7",
  "2026.11.17.8",
  "2026.11.17.9",
  "2026.11.18.1",
  "2026.11.18.2",
  "2026.11.18.3",
  "2026.11.18.4",
  "2026.11.18.5",
  "2026.11.19.1",
  "2026.11.20.1",
  "2026.11.20.2",
  "2026.11.20.3",
  "2026.11.20.4",
  "2026.11.20.5",
  "2026.11.21.1",
  "2026.11.22.1",
  "2026.11.22.2",
  "2026.11.22.3",
  "2026.11.23.1",
  "2026.11.25.1",
  "2026.11.25.2",
  "2026.11.26.1",
  "2026.11.27.1",
  "2026.11.27.2",
  "2026.11.27.3",
  "2026.11.27.4",
  "2026.11.27.5",
  "2026.11.27.6",
  "2026.11.27.7",
  "2026.11.28.1",
  "2026.11.28.2",
  "2026.11.28.3",
  "2026.11.29.1",
  "2026.11.29.2",
  "2026.11.29.3",
  "2026.11.30.1",
  "2026.12.01.1",
  "2026.12.01.2",
  "2026.12.02.1",
  "2026.12.02.2",
  "2026.12.02.3",
  "2026.12.02.4",
  "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2",
  PORTABLE_HIVRA_PROVISIONER_VERSION,
] as const;
export function isCompatibleProxmoxProvisionerVersion(version: unknown): version is string {
  return typeof version === "string"
    && (PORTABLE_HIVRA_COMPATIBLE_PROXMOX_VERSIONS as readonly string[]).includes(version);
}
/**
 * Per-runtime minimum compatible release. A release in the compatible list can
 * still lack what one runtime's installer needs, and a host that old would
 * accept the launch and then fail inside the guest (the Agent Zero launches on
 * an older host were exactly this). Runtimes not listed here are available on
 * every compatible release.
 *
 * Evidence: hivra-agent-app-update.sh and the app version pins first shipped in
 * 2026.10.20.2 (provisioner-releases/2026.10.20.2.json is the first manifest
 * listing them; 2026.10.20.1 does not). The aeon, openclaw and agent-zero
 * installers' version record starts there, and their
 * managed-model (HIVRA_MODEL_*) wiring needs the model-settings releases, which
 * 2026.10.20.2 also satisfies.
 */
export const PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS: Readonly<Record<string, string>> = {
  aeon: "2026.10.20.2",
  openclaw: "2026.10.20.2",
  // Agent Zero: from v2.15 the app reads its settings only from /a0/usr/.env;
  // earlier installers wrote them elsewhere, so every launch of a current image
  // failed readiness. 2026.11.17.3 seeds the file it reads, so place Agent Zero
  // only there (a host on an older bundle is skipped until it syncs).
  "agent-zero": "2026.11.17.3",
  // Hermes: the guest installer runs Hermes's own official installer and serves
  // its web UI from 2026.11.11.4 on (an older host rejects the kind in the guest),
  // but only 2026.11.11.6 adds the libatomic1 the installer's Node.js needs on the
  // Ubuntu image, so on .4 and .5 the install fails. 2026.11.11.7 shows Hermes's own
  // Desktop workspace at /hermes instead of the admin dashboard, and 2026.11.12.1 lets
  // Hivra set Hermes's own model from Manage, so place Hermes on 2026.11.12.1.
  hermes: "2026.11.12.1",
  // Not a catalog runtime: Claude Code on Hivra credits, whose installer writes
  // the CLI's managed-model settings from this release on.
  "claude-code:hivra-credits": "2026.11.10.2",
  // The desktop-free Linux computer: the kind and its strict v3 launch document
  // first ship in 2026.11.10.4; an older host rejects the kind inside the guest.
  "linux-server": "2026.11.10.4",
  // DeepSeek Harness is launched only on the release that gives it its model at
  // launch (2026.11.10.5 seeds the runtime's settings and credentials in the
  // guest; dashboard/scripts/deepseek-proxmox-canary.ts pins the current release).
  // An older release would refuse the launch-time model or start without one, so
  // a host on one is skipped by placement. Lower this only with a live run on the
  // older release.
  "deepseek-harness": "2026.11.10.5",
  // OpenBot (CopilotKit): the guest installer, box gateway and updater first
  // know the kind in 2026.11.12.4; an older host rejects it inside the guest.
  openbot: "2026.11.12.4",
  // Nuphos: the guest installer, box gateway and updater first know the kind in
  // 2026.11.12.5; an older host rejects it inside the guest.
  nuphos: "2026.11.12.5",
  // Universal catalog apps: the generic catalog-app runner, launch doc v5,
  // /app/ gateway proxy, and generic updater first ship in 2026.11.20.2;
  // cli-web manifests may carry a setup contract only from 2026.11.20.4,
  // which older bundles would reject as an unknown runtime field.
  "catalog-app": "2026.11.20.5",
  // Containerized apps requesting scoped userns seccomp or /dev/shm sizing
  // require hivra-catalog-app.py from 2026.12.03.2.
  "catalog-app:container-sandbox": "2026.12.03.2",
};
/** Minimum-version key for Claude Code launched on Hivra credits. */
export const CLAUDE_CODE_HIVRA_CREDITS_RUNTIME_ID = "claude-code:hivra-credits";
/** Minimum-version key for catalog apps requesting scoped userns seccomp or /dev/shm sizing. */
export const CATALOG_APP_CONTAINER_SANDBOX_RUNTIME_ID = "catalog-app:container-sandbox";
/** True when the exact compatible release is at or above the runtime's minimum
 * (always true for a runtime without one). Ordering is the compatible list's
 * own release order, never string comparison. */
export function provisionerVersionMeetsRuntimeMinimum(version: unknown, catalogRuntimeId: string): boolean {
  if (!isCompatibleProxmoxProvisionerVersion(version)) return false;
  const minimum = PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS[catalogRuntimeId];
  if (!minimum) return true;
  const list = PORTABLE_HIVRA_COMPATIBLE_PROXMOX_VERSIONS as readonly string[];
  const minimumIndex = list.indexOf(minimum);
  return minimumIndex >= 0 && list.indexOf(version) >= minimumIndex;
}
/** Compatible releases that can run the runtime; used by the managed host
 * readiness script so an older host is skipped by placement. */
export function compatibleProxmoxVersionsForRuntime(catalogRuntimeId: string | null | undefined): readonly string[] {
  return (PORTABLE_HIVRA_COMPATIBLE_PROXMOX_VERSIONS as readonly string[])
    .filter(v => !catalogRuntimeId || provisionerVersionMeetsRuntimeMinimum(v, catalogRuntimeId));
}
export const PORTABLE_HIVRA_RUNTIME_COMPATIBILITY_CONTRACT_VERSION = 1 as const;

/**
 * Guest disk hivra-provision-on-host.sh creates (HIVRA_DISK_GB, default 40).
 * Launch passes it explicitly and admits host storage against it, so the
 * size Hivra admits is the size the provisioner allocates. This is not the
 * Hermes-lane DEFAULT_PROXMOX_VM_DISK_GB.
 */
export const HIVRA_AGENT_VM_DISK_GB = 40;
/** Free thin-pool space required beyond the guest disk at launch. */
export const HIVRA_AGENT_VM_STORAGE_HEADROOM_GB = 5;

/**
 * Catalog runtimes the vendored provisioner accepts and installs today.
 *
 * This list is an evidence contract, not a product preference. Keep it aligned
 * with the accepted AGENT_KIND values and runtime-specific readiness checks in
 * hivra-provision-on-host.sh and provision-claude-code-box.sh.
 */
const PORTABLE_HIVRA_LEGACY_CATALOG_RUNTIME_IDS = [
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
] as const;

export const PORTABLE_HIVRA_SUPPORTED_CATALOG_RUNTIME_IDS = [
  ...PORTABLE_HIVRA_LEGACY_CATALOG_RUNTIME_IDS,
  "linux-desktop",
  "linux-server",
] as const;

/** Exact compatible releases that shipped the Linux Desktop runtime. */
const PORTABLE_HIVRA_LINUX_DESKTOP_VERSIONS = [
  "2026.09.04.2",
  "2026.09.04.3",
  "2026.09.04.4",
  "2026.09.05.1",
  "2026.09.05.3",
  "2026.09.05.4",
  "2026.09.05.5",
  "2026.09.05.6",
  "2026.09.05.7",
  "2026.09.05.8",
  "2026.09.05.9",
  "2026.09.05.10",
  "2026.09.06.1",
  "2026.09.06.2",
  "2026.09.06.3",
  "2026.09.06.4",
  "2026.09.07.1",
  "2026.09.08.1",
  "2026.09.08.2",
  "2026.09.08.3",
  "2026.09.15.2",
  "2026.09.21.1",
  "2026.09.22.1",
  "2026.09.22.2",
  "2026.09.24.1",
  "2026.09.24.2",
  "2026.09.24.3",
  "2026.09.24.4",
  "2026.10.07.1",
  "2026.10.20.1",
  "2026.10.20.2",
  "2026.11.03.1",
  "2026.11.10.1",
  "2026.11.10.2",
  "2026.11.10.3",
  "2026.11.10.4",
  "2026.11.10.5",
  "2026.11.11.1",
  "2026.11.11.2",
  "2026.11.11.3",
  "2026.11.11.4",
  "2026.11.11.5",
  "2026.11.11.6",
  "2026.11.11.7",
  "2026.11.12.1",
  "2026.11.12.2",
  "2026.11.12.3",
  "2026.11.12.4",
  "2026.11.12.5",
  "2026.11.13.1",
  "2026.11.13.2",
  "2026.11.13.3",
  "2026.11.13.4",
  "2026.11.13.5",
  "2026.11.13.6",
  "2026.11.14.1",
  "2026.11.15.1",
  "2026.11.15.2",
  "2026.11.15.3",
  "2026.11.15.5",
  "2026.11.15.6",
  "2026.11.15.7",
  "2026.11.15.8",
  "2026.11.17.1",
  "2026.11.17.2",
  "2026.11.17.3",
  "2026.11.17.4",
  "2026.11.17.5",
  "2026.11.17.6",
  "2026.11.17.7",
  "2026.11.17.8",
  "2026.11.17.9",
  "2026.11.18.1",
  "2026.11.18.2",
  "2026.11.18.3",
  "2026.11.18.4",
  "2026.11.18.5",
  "2026.11.19.1",
  "2026.11.20.1",
  "2026.11.20.2",
  "2026.11.20.3",
  "2026.11.20.4",
  "2026.11.20.5",
  "2026.11.21.1",
  "2026.11.22.1",
  "2026.11.22.2",
  "2026.11.22.3",
  "2026.11.23.1",
  "2026.11.25.1",
  "2026.11.25.2",
  "2026.11.26.1",
  "2026.11.27.1",
  "2026.11.27.2",
  "2026.11.27.3",
  "2026.11.27.4",
  "2026.11.27.5",
  "2026.11.27.6",
  "2026.11.27.7",
  "2026.11.28.1",
  "2026.11.28.2",
  "2026.11.28.3",
  "2026.11.29.1",
  "2026.11.29.2",
  "2026.11.29.3",
  "2026.11.30.1",
  "2026.12.01.1",
  "2026.12.01.2",
  "2026.12.02.1",
  "2026.12.02.2",
  "2026.12.02.3",
  "2026.12.02.4",
  "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2",
  PORTABLE_HIVRA_PROVISIONER_VERSION,
] as const;

function provisionerSupportsLinuxDesktop(version: unknown): boolean {
  return (PORTABLE_HIVRA_LINUX_DESKTOP_VERSIONS as readonly unknown[]).includes(version);
}

/** Exact reviewed releases that ship the Windows setup host capability.
 * 2026.09.15.2 is the first admitted lifecycle release carrying it. Earlier
 * compatible lifecycle ABIs must never inherit this host mutation capability,
 * so each later release is listed explicitly rather than implied. */
const PORTABLE_HIVRA_WINDOWS_INSTALLER_VERSIONS = [
  "2026.09.15.2",
  "2026.09.21.1",
  "2026.09.22.1",
  "2026.09.22.2",
  "2026.09.24.1",
  "2026.09.24.2",
  "2026.09.24.3",
  "2026.09.24.4",
  "2026.10.07.1",
  "2026.10.20.1",
  "2026.10.20.2",
  "2026.11.03.1",
  "2026.11.10.1",
  "2026.11.10.2",
  "2026.11.10.3",
  "2026.11.10.4",
  "2026.11.10.5",
  "2026.11.11.1",
  "2026.11.11.2",
  "2026.11.11.3",
  "2026.11.11.4",
  "2026.11.11.5",
  "2026.11.11.6",
  "2026.11.11.7",
  "2026.11.12.1",
  "2026.11.12.2",
  "2026.11.12.3",
  "2026.11.12.4",
  "2026.11.12.5",
  "2026.11.13.1",
  "2026.11.13.2",
  "2026.11.13.3",
  "2026.11.13.4",
  "2026.11.13.5",
  "2026.11.13.6",
  "2026.11.14.1",
  "2026.11.15.1",
  "2026.11.15.2",
  "2026.11.15.3",
  "2026.11.15.5",
  "2026.11.15.6",
  "2026.11.15.7",
  "2026.11.15.8",
  "2026.11.17.1",
  "2026.11.17.2",
  "2026.11.17.3",
  "2026.11.17.4",
  "2026.11.17.5",
  "2026.11.17.6",
  "2026.11.17.7",
  "2026.11.17.8",
  "2026.11.17.9",
  "2026.11.18.1",
  "2026.11.18.2",
  "2026.11.18.3",
  "2026.11.18.4",
  "2026.11.18.5",
  "2026.11.19.1",
  "2026.11.20.1",
  "2026.11.20.2",
  "2026.11.20.3",
  "2026.11.20.4",
  "2026.11.20.5",
  "2026.11.21.1",
  "2026.11.22.1",
  "2026.11.22.2",
  "2026.11.22.3",
  "2026.11.23.1",
  "2026.11.25.1",
  "2026.11.25.2",
  "2026.11.26.1",
  "2026.11.27.1",
  "2026.11.27.2",
  "2026.11.27.3",
  "2026.11.27.4",
  "2026.11.27.5",
  "2026.11.27.6",
  "2026.11.27.7",
  "2026.11.28.1",
  "2026.11.28.2",
  "2026.11.28.3",
  "2026.11.29.1",
  "2026.11.29.2",
  "2026.11.29.3",
  "2026.11.30.1",
  "2026.12.01.1",
  "2026.12.01.2",
  "2026.12.02.1",
  "2026.12.02.2",
  "2026.12.02.3",
  "2026.12.02.4",
  "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2",
  PORTABLE_HIVRA_PROVISIONER_VERSION,
] as const;
export function provisionerSupportsWindowsInstaller(version: unknown): boolean {
  return (PORTABLE_HIVRA_WINDOWS_INSTALLER_VERSIONS as readonly unknown[]).includes(version);
}

/** Exact reviewed releases that ship hivra-host-capacity-admission. Launch and
 * resize run it from the host's bundle before any VM mutation, so an older
 * compatible lifecycle ABI (2026.09.08.3 and earlier) can still start, stop and
 * restart its computers but cannot take a new launch: the call exits 127 and
 * no VM is ever created. 2026.09.15.2 is the first release carrying it. */
const PORTABLE_HIVRA_HOST_CAPACITY_ADMISSION_VERSIONS = [
  "2026.09.15.2",
  "2026.09.21.1",
  "2026.09.22.1",
  "2026.09.22.2",
  "2026.09.24.1",
  "2026.09.24.2",
  "2026.09.24.3",
  "2026.09.24.4",
  "2026.10.07.1",
  "2026.10.20.1",
  "2026.10.20.2",
  "2026.11.03.1",
  "2026.11.10.1",
  "2026.11.10.2",
  "2026.11.10.3",
  "2026.11.10.4",
  "2026.11.10.5",
  "2026.11.11.1",
  "2026.11.11.2",
  "2026.11.11.3",
  "2026.11.11.4",
  "2026.11.11.5",
  "2026.11.11.6",
  "2026.11.11.7",
  "2026.11.12.1",
  "2026.11.12.2",
  "2026.11.12.3",
  "2026.11.12.4",
  "2026.11.12.5",
  "2026.11.13.1",
  "2026.11.13.2",
  "2026.11.13.3",
  "2026.11.13.4",
  "2026.11.13.5",
  "2026.11.13.6",
  "2026.11.14.1",
  "2026.11.15.1",
  "2026.11.15.2",
  "2026.11.15.3",
  "2026.11.15.5",
  "2026.11.15.6",
  "2026.11.15.7",
  "2026.11.15.8",
  "2026.11.17.1",
  "2026.11.17.2",
  "2026.11.17.3",
  "2026.11.17.4",
  "2026.11.17.5",
  "2026.11.17.6",
  "2026.11.17.7",
  "2026.11.17.8",
  "2026.11.17.9",
  "2026.11.18.1",
  "2026.11.18.2",
  "2026.11.18.3",
  "2026.11.18.4",
  "2026.11.18.5",
  "2026.11.19.1",
  "2026.11.20.1",
  "2026.11.20.2",
  "2026.11.20.3",
  "2026.11.20.4",
  "2026.11.20.5",
  "2026.11.21.1",
  "2026.11.22.1",
  "2026.11.22.2",
  "2026.11.22.3",
  "2026.11.23.1",
  "2026.11.25.1",
  "2026.11.25.2",
  "2026.11.26.1",
  "2026.11.27.1",
  "2026.11.27.2",
  "2026.11.27.3",
  "2026.11.27.4",
  "2026.11.27.5",
  "2026.11.27.6",
  "2026.11.27.7",
  "2026.11.28.1",
  "2026.11.28.2",
  "2026.11.28.3",
  "2026.11.29.1",
  "2026.11.29.2",
  "2026.11.29.3",
  "2026.11.30.1",
  "2026.12.01.1",
  "2026.12.01.2",
  "2026.12.02.1",
  "2026.12.02.2",
  "2026.12.02.3",
  "2026.12.02.4",
  "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2",
  PORTABLE_HIVRA_PROVISIONER_VERSION,
] as const;
export function provisionerSupportsHostCapacityAdmission(version: unknown): boolean {
  return (PORTABLE_HIVRA_HOST_CAPACITY_ADMISSION_VERSIONS as readonly unknown[]).includes(version);
}

/** Releases whose bundle carries the host wake proxy (hivra-wake-proxy.py, its
 * helper and forwarder units, the per-computer host connector unit and the
 * ingress tmpfiles). Shipping them changes nothing on a host: only the separate,
 * flag-gated wake-proxy install step copies them into place. */
export const PORTABLE_HIVRA_WAKE_PROXY_VERSIONS = [
  "2026.11.13.1",
  "2026.11.13.2",
  "2026.11.13.3",
  "2026.11.13.4",
  "2026.11.13.5",
  "2026.11.13.6",
  "2026.11.14.1",
  "2026.11.15.1",
  "2026.11.15.2",
  "2026.11.15.3",
  "2026.11.15.5",
  "2026.11.15.6",
  "2026.11.15.7",
  "2026.11.15.8",
  "2026.11.17.1",
  "2026.11.17.2",
  "2026.11.17.3",
  "2026.11.17.4",
  "2026.11.17.5",
  "2026.11.17.6",
  "2026.11.17.7",
  "2026.11.17.8",
  "2026.11.17.9",
  "2026.11.18.1",
  "2026.11.18.2",
  "2026.11.18.3",
  "2026.11.18.4",
  "2026.11.18.5",
  "2026.11.19.1",
  "2026.11.20.1",
  "2026.11.20.2",
  "2026.11.20.3",
  "2026.11.20.4",
  "2026.11.20.5",
  "2026.11.21.1",
  "2026.11.22.1",
  "2026.11.22.2",
  "2026.11.22.3",
  "2026.11.23.1",
  "2026.11.25.1",
  "2026.11.25.2",
  "2026.11.26.1",
  "2026.11.27.1",
  "2026.11.27.2",
  "2026.11.27.3",
  "2026.11.27.4",
  "2026.11.27.5",
  "2026.11.27.6",
  "2026.11.27.7",
  "2026.11.28.1",
  "2026.11.28.2",
  "2026.11.28.3",
  "2026.11.29.1",
  "2026.11.29.2",
  "2026.11.29.3",
  "2026.11.30.1",
  "2026.12.01.1",
  "2026.12.01.2",
  "2026.12.02.1",
  "2026.12.02.2",
  "2026.12.02.3",
  "2026.12.02.4",
  "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2",
  PORTABLE_HIVRA_PROVISIONER_VERSION,
] as const;
export function provisionerSupportsWakeProxy(version: unknown): boolean {
  return (PORTABLE_HIVRA_WAKE_PROXY_VERSIONS as readonly unknown[]).includes(version);
}

/** Releases whose wake proxy can call Hivra with a host credential (wake-report
 * after a nap resume, wake-request for a computer it cannot resume). The
 * install step only sends a credential to a host on one of these. */
export const PORTABLE_HIVRA_HOST_CREDENTIAL_VERSIONS = [
  "2026.11.13.3",
  "2026.11.13.4",
  "2026.11.13.5",
  "2026.11.13.6",
  "2026.11.14.1",
  "2026.11.15.1",
  "2026.11.15.2",
  "2026.11.15.3",
  "2026.11.15.5",
  "2026.11.15.6",
  "2026.11.15.7",
  "2026.11.15.8",
  "2026.11.17.1",
  "2026.11.17.2",
  "2026.11.17.3",
  "2026.11.17.4",
  "2026.11.17.5",
  "2026.11.17.6",
  "2026.11.17.7",
  "2026.11.17.8",
  "2026.11.17.9",
  "2026.11.18.1",
  "2026.11.18.2",
  "2026.11.18.3",
  "2026.11.18.4",
  "2026.11.18.5",
  "2026.11.19.1",
  "2026.11.20.1",
  "2026.11.20.2",
  "2026.11.20.3",
  "2026.11.20.4",
  "2026.11.20.5",
  "2026.11.21.1",
  "2026.11.22.1",
  "2026.11.22.2",
  "2026.11.22.3",
  "2026.11.23.1",
  "2026.11.25.1",
  "2026.11.25.2",
  "2026.11.26.1",
  "2026.11.27.1",
  "2026.11.27.2",
  "2026.11.27.3",
  "2026.11.27.4",
  "2026.11.27.5",
  "2026.11.27.6",
  "2026.11.27.7",
  "2026.11.28.1",
  "2026.11.28.2",
  "2026.11.28.3",
  "2026.11.29.1",
  "2026.11.29.2",
  "2026.11.29.3",
  "2026.11.30.1",
  "2026.12.01.1",
  "2026.12.01.2",
  "2026.12.02.1",
  "2026.12.02.2",
  "2026.12.02.3",
  "2026.12.02.4",
  "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2",
  PORTABLE_HIVRA_PROVISIONER_VERSION,
] as const;
export function provisionerSupportsHostCredential(version: unknown): boolean {
  return (PORTABLE_HIVRA_HOST_CREDENTIAL_VERSIONS as readonly unknown[]).includes(version);
}

/** Releases whose bundle carries the host wake doorbell (hivra-wake-doorbell.py
 * and its unit) and whose wake helper lets it ask for a wake. Shipping them
 * changes nothing on a host: only the separate, flag-gated doorbell install
 * step (HIVRA_WAKE_DOORBELLS) copies them into place. */
export const PORTABLE_HIVRA_WAKE_DOORBELL_VERSIONS = [
  "2026.11.13.4",
  "2026.11.13.5",
  "2026.11.13.6",
  "2026.11.14.1",
  "2026.11.15.1",
  "2026.11.15.2",
  "2026.11.15.3",
  "2026.11.15.5",
  "2026.11.15.6",
  "2026.11.15.7",
  "2026.11.15.8",
  "2026.11.17.1",
  "2026.11.17.2",
  "2026.11.17.3",
  "2026.11.17.4",
  "2026.11.17.5",
  "2026.11.17.6",
  "2026.11.17.7",
  "2026.11.17.8",
  "2026.11.17.9",
  "2026.11.18.1",
  "2026.11.18.2",
  "2026.11.18.3",
  "2026.11.18.4",
  "2026.11.18.5",
  "2026.11.19.1",
  "2026.11.20.1",
  "2026.11.20.2",
  "2026.11.20.3",
  "2026.11.20.4",
  "2026.11.20.5",
  "2026.11.21.1",
  "2026.11.22.1",
  "2026.11.22.2",
  "2026.11.22.3",
  "2026.11.23.1",
  "2026.11.25.1",
  "2026.11.25.2",
  "2026.11.26.1",
  "2026.11.27.1",
  "2026.11.27.2",
  "2026.11.27.3",
  "2026.11.27.4",
  "2026.11.27.5",
  "2026.11.27.6",
  "2026.11.27.7",
  "2026.11.28.1",
  "2026.11.28.2",
  "2026.11.28.3",
  "2026.11.29.1",
  "2026.11.29.2",
  "2026.11.29.3",
  "2026.11.30.1",
  "2026.12.01.1",
  "2026.12.01.2",
  "2026.12.02.1",
  "2026.12.02.2",
  "2026.12.02.3",
  "2026.12.02.4",
  "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2",
  PORTABLE_HIVRA_PROVISIONER_VERSION,
] as const;
export function provisionerSupportsWakeDoorbell(version: unknown): boolean {
  return (PORTABLE_HIVRA_WAKE_DOORBELL_VERSIONS as readonly unknown[]).includes(version);
}

/** The cloudflared release the wake-proxy install step puts on a host as
 * /usr/local/bin/hivra-cloudflared (the per-computer host connector). Same
 * version the guests run. The digest is the one cloudflare publishes in the
 * release notes for this exact asset; the install step refuses any download
 * that does not hash to it. Not part of the provisioner bundle. */
export const HIVRA_HOST_CLOUDFLARED_RELEASE = {
  version: "2026.8.2",
  asset: "cloudflared-linux-amd64",
  url: "https://github.com/cloudflare/cloudflared/releases/download/2026.8.2/cloudflared-linux-amd64",
  sha256: "fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2",
} as const;

/** Legacy provider runtimes; desktop admission is separately version-bound. */
export const PORTABLE_HIVRA_SUPPORTED_PROVIDER_VM_CATALOG_RUNTIME_IDS = [
  ...PORTABLE_HIVRA_LEGACY_CATALOG_RUNTIME_IDS,
] as const;
export const PORTABLE_HIVRA_PROVIDER_VM_PROVISIONER_VERSION = PORTABLE_HIVRA_PROVISIONER_VERSION;

/** Provider VMs run the reviewed guest bundle directly. Proxmox predecessor
 * compatibility is not evidence that those bundles support this substrate. */
export function isCompatibleProviderVmProvisionerVersion(version: unknown): version is string {
  return (PORTABLE_HIVRA_COMPATIBLE_PROVIDER_VM_VERSIONS as readonly unknown[]).includes(version);
}
export function providerProvisionerSupportsCatalogRuntime(version: unknown, runtime: string): boolean {
  return isCompatibleProviderVmProvisionerVersion(version) && (runtime === "linux-desktop"
    ? version === PORTABLE_HIVRA_PROVIDER_VM_PROVISIONER_VERSION
    : (PORTABLE_HIVRA_SUPPORTED_PROVIDER_VM_CATALOG_RUNTIME_IDS as readonly string[]).includes(runtime));
}
export const PORTABLE_HIVRA_COMPATIBLE_PROVIDER_VM_VERSIONS = ["2026.08.28.1", "2026.08.28.2", "2026.08.28.3", "2026.08.28.4", "2026.08.29.1", "2026.08.29.2", "2026.08.29.3", "2026.08.29.4", "2026.08.29.5", "2026.08.30.1", "2026.08.31.1", "2026.08.31.4", "2026.09.01.1", "2026.09.01.2", "2026.09.01.6", "2026.09.01.7", "2026.09.01.8", "2026.09.01.9", "2026.09.04.2", "2026.09.04.3", "2026.09.04.4", "2026.09.05.1", "2026.09.05.3", "2026.09.05.4", "2026.09.05.5", "2026.09.05.6", "2026.09.05.7", "2026.09.05.8", "2026.09.05.9", "2026.09.05.10", "2026.09.06.1", "2026.09.06.2", "2026.09.06.3", "2026.09.06.4", "2026.09.07.1", "2026.09.08.1", "2026.09.08.2", "2026.09.08.3", "2026.09.15.1", "2026.09.15.2", "2026.09.21.1", "2026.09.22.1", "2026.09.22.2", "2026.09.24.1", "2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVIDER_VM_PROVISIONER_VERSION] as const;

/** Native launch compatibility is not model-key delivery capability. Only the
 * reviewed atomic model-settings release can opt into launch-time custody.
 * Actual guest capability and receipt checks still run before key delivery. */
export const PORTABLE_HIVRA_MODEL_SETTINGS_VERSIONS = ["2026.08.28.2", "2026.08.28.3", "2026.08.28.4", "2026.08.29.1", "2026.08.29.2", "2026.08.29.3", "2026.08.29.4", "2026.08.29.5", "2026.08.30.1", "2026.08.30.2", "2026.08.31.1", "2026.08.31.4", "2026.09.01.1", "2026.09.01.2", "2026.09.01.6", "2026.09.01.7", "2026.09.01.8", "2026.09.01.9", "2026.09.04.2", "2026.09.04.3", "2026.09.04.4", "2026.09.05.1", "2026.09.05.3", "2026.09.05.4", "2026.09.05.5", "2026.09.05.6", "2026.09.05.7", "2026.09.05.8", "2026.09.05.9", "2026.09.05.10", "2026.09.06.1", "2026.09.06.2", "2026.09.06.3", "2026.09.06.4", "2026.09.07.1", "2026.09.08.1", "2026.09.08.2", "2026.09.08.3", "2026.09.15.1", "2026.09.15.2", "2026.09.21.1", "2026.09.22.1", "2026.09.22.2", "2026.09.24.1", "2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION] as const;
export function supportsModelSettingsProvisionerVersion(version: unknown): version is string {
  return (PORTABLE_HIVRA_MODEL_SETTINGS_VERSIONS as readonly unknown[]).includes(version);
}

/** Releases whose host script and guest installer carry the agent-run
 * reporter (launch document v4). A predecessor ignores the credential, so the
 * control plane does not issue one to a host known to run an older bundle. */
export const PORTABLE_HIVRA_ACTIVITY_TELEMETRY_VERSIONS = ["2026.09.22.1", "2026.09.22.2", "2026.09.24.1", "2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.15.8", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", PORTABLE_HIVRA_PROVISIONER_VERSION] as const;
export function provisionerSupportsActivityTelemetry(version: unknown): version is string {
  return (PORTABLE_HIVRA_ACTIVITY_TELEMETRY_VERSIONS as readonly unknown[]).includes(version);
}

type PortableHivraSupportedCatalogRuntimeId =
  (typeof PORTABLE_HIVRA_SUPPORTED_CATALOG_RUNTIME_IDS)[number];

export function portableProvisionerSupportsCatalogRuntime(
  version: unknown,
  catalogRuntimeId: string,
): boolean {
  if (!isCompatibleProxmoxProvisionerVersion(version)) return false;
  const supported = provisionerSupportsLinuxDesktop(version)
      ? [...PORTABLE_HIVRA_LEGACY_CATALOG_RUNTIME_IDS, "linux-desktop", "linux-server"]
      : PORTABLE_HIVRA_LEGACY_CATALOG_RUNTIME_IDS;
  return (supported as readonly string[]).includes(catalogRuntimeId)
    && provisionerVersionMeetsRuntimeMinimum(version, catalogRuntimeId);
}

export type PortableHivraRuntimeCompatibilityRecord = {
  contractVersion: typeof PORTABLE_HIVRA_RUNTIME_COMPATIBILITY_CONTRACT_VERSION;
  provisionerVersion: string;
  supportedCatalogRuntimeIds: PortableHivraSupportedCatalogRuntimeId[];
  supportedHostCapabilities?: Array<"windows-installer">;
};

export const PORTABLE_HIVRA_RUNTIME_COMPATIBILITY: PortableHivraRuntimeCompatibilityRecord = {
  contractVersion: PORTABLE_HIVRA_RUNTIME_COMPATIBILITY_CONTRACT_VERSION,
  provisionerVersion: PORTABLE_HIVRA_PROVISIONER_VERSION,
  supportedCatalogRuntimeIds: [...PORTABLE_HIVRA_SUPPORTED_CATALOG_RUNTIME_IDS],
  supportedHostCapabilities: ["windows-installer"],
};

/**
 * Compatibility is only derivable when preflight proves the exact vendored
 * compatible provisioner version. Unknown/custom bundles must advertise no compatibility
 * until their own versioned runtime contract exists.
 */
export function portableRuntimeCompatibilityForProvisioner(
  provisioner: { ready: boolean; version: string | null } | null,
): PortableHivraRuntimeCompatibilityRecord | null {
  if (
    !provisioner?.ready ||
    !isCompatibleProxmoxProvisionerVersion(provisioner.version)
  ) {
    return null;
  }
  return {
    ...PORTABLE_HIVRA_RUNTIME_COMPATIBILITY,
    provisionerVersion: provisioner.version,
    // A compatible predecessor remains usable for the runtimes it actually
    // shipped, but must not inherit a new catalog claim merely because the
    // control plane was upgraded.
    supportedCatalogRuntimeIds: (provisionerSupportsLinuxDesktop(provisioner.version)
        ? [...PORTABLE_HIVRA_LEGACY_CATALOG_RUNTIME_IDS, "linux-desktop" as const, "linux-server" as const]
        : [...PORTABLE_HIVRA_LEGACY_CATALOG_RUNTIME_IDS]
      ).filter(id => provisionerVersionMeetsRuntimeMinimum(provisioner.version, id)),
    supportedHostCapabilities: provisionerSupportsWindowsInstaller(provisioner.version)
      ? ["windows-installer"] : [],
  };
}
export const PORTABLE_HIVRA_PROVISIONER_DIRECTORY = "/opt/hivra/provisioner";
export const PORTABLE_HIVRA_PROVISIONER_BUNDLE_DIRECTORY = "provisioner";
export const PORTABLE_HIVRA_PROVISIONER_PREPARE_SCRIPT = "prepare-proxmox-host.sh";
export const PORTABLE_HIVRA_PROVISIONER_RESULT_MARKER = "HIVRA_PREPARE_RESULT";
export const PORTABLE_HIVRA_SIMPLE_BRIDGE = "hivra0";
export const PORTABLE_HIVRA_SIMPLE_VMID_RANGE = { start: 200, end: 399 } as const;
const PORTABLE_HIVRA_SIMPLE_UBUNTU_IMAGE = "/var/lib/vz/template/iso/hivra-ubuntu-jammy.img";
const PORTABLE_HIVRA_SIMPLE_UBUNTU_IMAGE_SHA256 = "ff271290a23279ce764561dbe2e9c3ec29da899535b571a987c37b47970c2ad9";

/**
 * Explicit allowlist of files streamed to a user-owned Proxmox host. New
 * runtime files must be intentionally added here; directory traversal and
 * accidental credential files can never enter the upload through a glob.
 */
export const PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES = [
  ".gitignore",
  "PROVENANCE.md",
  "README.md",
  "VERSION",
  "bux-bake-lock.json",
  "bux-hivra-chat.service",
  "bux-local-browser.service",
  "bux-box-ttyd.service",
  "bux-ttyd-base-path.conf",
  "chrome-pin.json",
  "claude-desktop-pin.json",
  "deepseek-harness/native-broker.cjs",
  "deepseek-harness/gateway-policy.cjs",
  "deepseek-harness/runtime-process.cjs",
  "deepseek-harness/package.json",
  "deepseek-harness/package-lock.json",
  "deepseek-harness/install-native.py",
  "deepseek-harness/service-owner.py",
  "deepseek-harness/install-guest.py",
  "deepseek-harness/update-guest.py",
  "deepseek-harness/bux-hivra-chat.service",
  "hivra-agent-app-update.sh",
  "hivra-agent-cli-update.sh",
  "hivra-agent-shell",
  "hivra-agent-trace.py",
  "hivra-codex-config-pin.py",
  "hivra-agent-trace.service",
  "hivra-bux-bake.py",
  "hivra-canary-memory-qa-clone.sh",
  "hivra-catalog-app.py",
  "hivra-guest-ssh-known-hosts",
  "hivra-host-capacity-admission",
  "hivra-install-agent.py",
  "hivra-provider-worker.py",
  "hivra-copy-desktop-image.py",
  "hivra-surface-watchdog.py",
  "hivra-surface-watchdog.service",
  "hivra-browser-apply",
  "hivra-claude-app.py",
  "hivra-claude-app.service",
  "hivra-network-preflight",
  "hivra-runtime-receipt.py",
  "hivra-chat/app.js",
  "hivra-chat/index.html",
  "hivra-chat/llm-application.js",
  "hivra-chat/guarded-files.cjs",
  "hivra-chat/agent-zero-editor.cjs",
  "hivra-chat/import-state.cjs",
  "hivra-chat/chat-runs.cjs",
  "hivra-chat/server.js",
  "hivra-chat/workspace-access-policy.cjs",
  "hivra-chat/workspace-sessions.cjs",
  "hivra-chat/workspace-control.cjs",
  "hivra-chat/workspace-router.cjs",
  "hivra-chat/workspace-handoff.cjs",
  "hivra-hermes-standby.sh",
  "hivra-provision-on-host.sh",
  "hivra-start-on-host.sh",
  "hivra-update-guest-runtime.sh",
  "hivra-guest-runtime-update.sh",
  "hivra-tg-apply",
  "hivra-wake-proxy.py",
  "hivra-wake-proxy.service",
  "hivra-wake-helper.service",
  "hivra-cf-template.service",
  "hivra-ingress.tmpfiles.conf",
  "hivra-wake-doorbell.py",
  "hivra-wake-doorbell.service",
  "local-browser-keeper.py",
  "prepare-proxmox-host.sh",
  "provision-claude-code-box.sh",
  "remote-desktop/broker.cjs",
  "remote-desktop/install-guest.py",
  "remote-desktop/provider-service-owner.py",
  "remote-desktop/provider-service-plan.py",
  "remote-desktop/server.cjs",
  "system-prompt-codex.md",
  "system-prompt.md",
] as const;

/** Assets that prove the installed Simple-mode runtime is usable, not merely
 * that a VERSION file happens to exist. */
export const PORTABLE_HIVRA_SIMPLE_REQUIRED_ASSETS = [
  {
    id: "provision-agent",
    kind: "executable" as const,
    path: `${PORTABLE_HIVRA_PROVISIONER_DIRECTORY}/hivra-provision-on-host.sh`,
  },
  {
    id: "start-agent",
    kind: "executable" as const,
    path: `${PORTABLE_HIVRA_PROVISIONER_DIRECTORY}/hivra-start-on-host.sh`,
  },
  {
    id: "target-contract",
    kind: "file" as const,
    path: `${PORTABLE_HIVRA_PROVISIONER_DIRECTORY}/TARGET.json`,
  },
  {
    id: "target-environment",
    kind: "file" as const,
    path: "/etc/hivra/target.env",
  },
  {
    id: "vm-orchestrator-key",
    kind: "private-file" as const,
    path: "/etc/hivra/keys/vm-orchestrator",
  },
  {
    id: "vm-orchestrator-public-key",
    kind: "file" as const,
    path: "/etc/hivra/keys/vm-orchestrator.pub",
  },
  {
    id: "ubuntu-image",
    kind: "disk-image" as const,
    path: PORTABLE_HIVRA_SIMPLE_UBUNTU_IMAGE,
    sha256: PORTABLE_HIVRA_SIMPLE_UBUNTU_IMAGE_SHA256,
  },
  {
    id: "network-isolation",
    kind: "hivra-network" as const,
    path: "/etc/hivra/network-apply",
  },
  {
    id: "network-owner",
    kind: "file" as const,
    path: "/etc/hivra/network-owner",
  },
  {
    id: "network-service",
    kind: "file" as const,
    path: "/etc/systemd/system/hivra-network.service",
  },
] as const;

/**
 * The vendored contract permits Advanced mode to relocate the provisioner
 * directory, but every other critical host asset keeps its canonical path.
 */
export function portableHivraRequiredAssetsForProvisionerDirectory(
  provisionerDirectory: string,
) {
  const normalizedDirectory = trimTrailingSlashes(provisionerDirectory);
  return PORTABLE_HIVRA_SIMPLE_REQUIRED_ASSETS.map((asset) => {
    const relativeProvisionerPath = asset.path.startsWith(
      `${PORTABLE_HIVRA_PROVISIONER_DIRECTORY}/`,
    )
      ? asset.path.slice(PORTABLE_HIVRA_PROVISIONER_DIRECTORY.length)
      : null;
    return {
      ...asset,
      path: relativeProvisionerPath === null
        ? asset.path
        : `${normalizedDirectory}${relativeProvisionerPath}`,
    };
  });
}
