import "server-only";

import { createHash } from "node:crypto";
import previousCanaryRelease from "../../../provisioner-releases/2026.11.25.2.json";
import digestPinRelease from "../../../provisioner-releases/2026.11.26.1.json";
import hermesDiagnosticsRelease from "../../../provisioner-releases/2026.11.27.1.json";
import hermesBakeRelease from "../../../provisioner-releases/2026.11.27.2.json";
import admissionReaderRelease from "../../../provisioner-releases/2026.11.27.3.json";
import guestBootRelease from "../../../provisioner-releases/2026.11.27.4.json";
import hermesStandbyRelease from "../../../provisioner-releases/2026.11.27.5.json";
import preparedRuntimeRelease from "../../../provisioner-releases/2026.11.27.6.json";
import standbyDescriptionRelease from "../../../provisioner-releases/2026.11.27.7.json";
import hermesGuestPhaseRelease from "../../../provisioner-releases/2026.11.28.1.json";
import canaryMemoryOvercommitRelease from "../../../provisioner-releases/2026.11.28.2.json";
import canaryMemoryQaCloneRelease from "../../../provisioner-releases/2026.11.28.3.json";
import singleRequestIngressRelease from "../../../provisioner-releases/2026.11.29.1.json";
import hermesReconnectRelease from "../../../provisioner-releases/2026.11.29.2.json";
import stockQgaRelease from "../../../provisioner-releases/2026.11.29.3.json";
import perfRuntimeRelease from "../../../provisioner-releases/2026.11.30.1.json";
import launchSpeedRelease from "../../../provisioner-releases/2026.12.01.1.json";
import harnessCveFixRelease from "../../../provisioner-releases/2026.12.01.2.json";
import provisionerTurboRelease from "../../../provisioner-releases/2026.12.02.1.json";
import callbackHeaderRelease from "../../../provisioner-releases/2026.12.02.2.json";
import catalogPortRangeRelease from "../../../provisioner-releases/2026.12.02.3.json";
import authHardeningRelease from "../../../provisioner-releases/2026.12.02.4.json";
import auditHardeningRelease from "../../../provisioner-releases/2026.12.03.1.json";
import containerSandboxRelease from "../../../provisioner-releases/2026.12.03.2.json";
import crossSpawnFixRelease from "../../../provisioner-releases/2026.12.07.1.json";
import hermesProxyKeepaliveRelease from "../../../provisioner-releases/2026.12.12.1.json";
import desktopCookieRelease from "../../../provisioner-releases/2026.12.13.1.json";
import agentZeroDesktopRelease from "../../../provisioner-releases/2026.12.16.1.json";
import agentZeroResilienceRelease from "../../../provisioner-releases/2026.12.16.2.json";
import crossRuntimeGatewayRelease from "../../../provisioner-releases/2026.12.17.1.json";
import wave1HardeningRelease from "../../../provisioner-releases/2026.12.17.2.json";
import encryptedLockdownRelease from "../../../provisioner-releases/2026.12.29.1.json";
import zswapAdmissionRelease from "../../../provisioner-releases/2026.12.29.2.json";
import hermesRestartRecoveryRelease from "../../../provisioner-releases/2027.01.02.1.json";
import {
  PORTABLE_HIVRA_MODEL_SETTINGS_VERSIONS,
  PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS,
  compatibleProxmoxVersionsForRuntime,
  PORTABLE_HIVRA_PROVISIONER_VERSION,
} from "@/lib/infrastructure/portable-provisioner-contract";
import {
  runProxmoxHostScript,
  type HostScriptResult,
} from "@/lib/services/proxmox-instance-service";
import {
  managedHivraProvisionerChannelConfiguration,
  type ManagedHivraProvisionerChannel,
} from "./managed-provisioner-channel";
import { shellQuote } from "./proxmox-target";
import { HOST_READINESS_TIMEOUT_MS } from "./lifecycle-timeouts";
import { canaryLaunchSealAllowed } from "./catalog-manifests/launch-seals";

export { MANAGED_HIVRA_RUNTIME_PATHS } from "./managed-provisioner-channel";

export type ManagedHivraHostReadinessResult =
  | { ok: true; provisionerVersion?: string }
  | {
      ok: false;
      status: number;
      message: string;
      error: Record<string, unknown>;
    };

export type ManagedHivraHostReadinessPurpose = "provision" | "lifecycle" | "resize" | "runtime-update";
type ManagedHivraHostEnvironment = Record<string, string | undefined>;

const canaryLaunchSeals = new Map([previousCanaryRelease, digestPinRelease, hermesDiagnosticsRelease, hermesBakeRelease, admissionReaderRelease, guestBootRelease, hermesStandbyRelease, preparedRuntimeRelease, standbyDescriptionRelease, hermesGuestPhaseRelease, canaryMemoryOvercommitRelease, canaryMemoryQaCloneRelease, singleRequestIngressRelease, hermesReconnectRelease, stockQgaRelease, perfRuntimeRelease, launchSpeedRelease, harnessCveFixRelease, provisionerTurboRelease, callbackHeaderRelease, catalogPortRangeRelease, authHardeningRelease, auditHardeningRelease, containerSandboxRelease, crossSpawnFixRelease, hermesProxyKeepaliveRelease, desktopCookieRelease, agentZeroDesktopRelease, agentZeroResilienceRelease, crossRuntimeGatewayRelease, wave1HardeningRelease, encryptedLockdownRelease, zswapAdmissionRelease, hermesRestartRecoveryRelease].map(release => [
  release.version,
  createHash("sha256").update([...release.files]
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(file => `${file.sha256}  ${file.path}\n`).join("")).digest("hex"),
]));

function managedCanaryProvisionerAllowsLaunch(version: string, requirePinnedCatalogDigest: boolean): boolean {
  return canaryLaunchSeals.has(version)
    && (canaryLaunchSealAllowed(version, requirePinnedCatalogDigest)
      || (requirePinnedCatalogDigest && [hermesDiagnosticsRelease.version, hermesBakeRelease.version, admissionReaderRelease.version, guestBootRelease.version, hermesStandbyRelease.version, preparedRuntimeRelease.version, standbyDescriptionRelease.version, hermesGuestPhaseRelease.version, canaryMemoryOvercommitRelease.version, canaryMemoryQaCloneRelease.version, singleRequestIngressRelease.version, hermesReconnectRelease.version, stockQgaRelease.version, perfRuntimeRelease.version, launchSpeedRelease.version, harnessCveFixRelease.version, provisionerTurboRelease.version, callbackHeaderRelease.version, catalogPortRangeRelease.version, authHardeningRelease.version, auditHardeningRelease.version, containerSandboxRelease.version, crossSpawnFixRelease.version, hermesProxyKeepaliveRelease.version, desktopCookieRelease.version, agentZeroDesktopRelease.version, agentZeroResilienceRelease.version, crossRuntimeGatewayRelease.version, wave1HardeningRelease.version, encryptedLockdownRelease.version, zswapAdmissionRelease.version, hermesRestartRecoveryRelease.version].includes(version)));
}

export function managedCanaryLaunchSealScript(versions: readonly string[]): string {
  const cases = versions.map(version => {
    const digest = canaryLaunchSeals.get(version);
    if (!digest) throw new Error("Unreviewed Canary launch provisioner seal");
    return `  ${shellQuote(version)}) EXPECTED_MANIFEST_SHA=${shellQuote(digest)} ;;`;
  }).join("\n");
  return `OBSERVED_VERSION="$(tr -d '[:space:]' < "$PROVISIONER_DIR/VERSION")"
case "$OBSERVED_VERSION" in
${cases}
  *) echo "Hivra provisioner version mismatch" >&2; exit 1 ;;
esac
OBSERVED_MANIFEST_SHA="$(LC_ALL=C sort -k2 "$PROVISIONER_DIR/BUNDLE.sha256" | sha256sum | cut -d ' ' -f1)"
[ "$OBSERVED_MANIFEST_SHA" = "$EXPECTED_MANIFEST_SHA" ] || { echo "Hivra provisioner seal mismatch" >&2; exit 1; }
(cd "$PROVISIONER_DIR" && sha256sum -c --status BUNDLE.sha256) || { echo "Hivra provisioner bundle integrity check failed" >&2; exit 1; }`;
}

export function managedHivraHostReadinessScript(
  channel: ManagedHivraProvisionerChannel,
  purpose: ManagedHivraHostReadinessPurpose = "provision",
  requireModelSettings = false,
  runtimeId: string | null = null,
  requirePinnedCatalogDigest = false,
): string {
  const runtimeVersions = compatibleProxmoxVersionsForRuntime(runtimeId);
  const runtimePaths = managedHivraProvisionerChannelConfiguration(channel).runtime;
  const canaryProvision = channel === "canary" && purpose === "provision";
  const compatibleVersions = requireModelSettings
    ? PORTABLE_HIVRA_MODEL_SETTINGS_VERSIONS.filter(v => runtimeVersions.includes(v))
    : runtimeVersions;
  const versions = purpose === "runtime-update"
    ? [PORTABLE_HIVRA_PROVISIONER_VERSION]
    : canaryProvision
      ? compatibleVersions.filter(v => managedCanaryProvisionerAllowsLaunch(v, requirePinnedCatalogDigest))
      : compatibleVersions;
  const modelCapabilities = requireModelSettings ? `need_file "$PROVISIONER_DIR/hivra-chat/llm-application.js"
need_file "$PROVISIONER_DIR/hivra-chat/server.js"` : "";
  // Only runtimes that install through the agent-app updater need it; a host
  // legitimately running other agents is not held to it. Since 2026.11.17.1 the
  // bundle has no agent-app-versions.json (launches install upstream's newest),
  // so readiness must not require that file.
  const agentAppFiles = runtimeId && runtimeId in PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS
    && (purpose === "provision" || purpose === "runtime-update")
    ? `need_file "$PROVISIONER_DIR/hivra-agent-app-update.sh"`
    : "";
  const provisionPrerequisites = purpose === "provision"
    ? `need_file "$PROVISION_SCRIPT"
need_file "$PROVISIONER_DIR/provision-claude-code-box.sh"
need_file "$PROVISIONER_DIR/hivra-chat/server.js"
need_readable ${shellQuote(runtimePaths.ubuntuImage)}
need_readable ${shellQuote(`${runtimePaths.vmSshKeyPath}.pub`)}`
    : "";
  const provisionCapabilities = purpose === "provision"
    ? `# The launch path requires atomic binding tags and a root-owned
# .allocated receipt before it will persist provider identity.
grep -Fq 'BINDING_TAG="\${HIVRA_BINDING_TAG:-}"' "$PROVISION_SCRIPT" \\
  || { echo "Hivra provisioner lacks binding-tag enforcement" >&2; exit 1; }
grep -Fq 'ALLOCATION_RECEIPT_FILE="/run/hivra-provision/\${VMID}.allocated"' "$PROVISION_SCRIPT" \\
  || { echo "Hivra provisioner lacks allocation receipts" >&2; exit 1; }
if [ "$OBSERVED_VERSION" = ${shellQuote(hermesStandbyRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(preparedRuntimeRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(standbyDescriptionRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(hermesGuestPhaseRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(canaryMemoryOvercommitRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(canaryMemoryQaCloneRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(singleRequestIngressRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(hermesReconnectRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(stockQgaRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(perfRuntimeRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(launchSpeedRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(harnessCveFixRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(provisionerTurboRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(callbackHeaderRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(catalogPortRangeRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(authHardeningRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(auditHardeningRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(containerSandboxRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(crossSpawnFixRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(hermesProxyKeepaliveRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(desktopCookieRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(agentZeroDesktopRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(agentZeroResilienceRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(crossRuntimeGatewayRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(wave1HardeningRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(encryptedLockdownRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(zswapAdmissionRelease.version)} ] || [ "$OBSERVED_VERSION" = ${shellQuote(hermesRestartRecoveryRelease.version)} ]; then
  grep -Fq 'TAGS="\${BINDING_TAG};\${OPERATION_TAG}"' "$PROVISION_SCRIPT" \\
    && grep -Fq -- '--tags "$TAGS"' "$PROVISION_SCRIPT" \\
    || { echo "Hivra provisioner lacks atomic ownership tagging" >&2; exit 1; }
  grep -Fq 'mv -fT -- "$receipt_tmp" "$ALLOCATION_RECEIPT_FILE"' "$PROVISION_SCRIPT" \\
    || { echo "Hivra provisioner lacks atomic allocation receipt publication" >&2; exit 1; }
  [ -x "$PROVISIONER_DIR/hivra-hermes-standby.sh" ] && bash -n "$PROVISIONER_DIR/hivra-hermes-standby.sh" \\
    || { echo "Hivra provisioner lacks the executable Hermes standby helper" >&2; exit 1; }
else
  grep -Fq -- '--tags "\${BINDING_TAG};\${OPERATION_TAG}"' "$PROVISION_SCRIPT" \\
    || { echo "Hivra provisioner lacks atomic ownership tagging" >&2; exit 1; }
  grep -Fq 'mv "$ALLOCATION_RECEIPT_TMP" "$ALLOCATION_RECEIPT_FILE"' "$PROVISION_SCRIPT" \\
    || { echo "Hivra provisioner lacks atomic allocation receipt publication" >&2; exit 1; }
fi
ip link show ${shellQuote(runtimePaths.bridge)} >/dev/null 2>&1 \\
  || { echo "${runtimePaths.bridge} bridge is missing" >&2; exit 1; }
pvesm status | awk '$1=="${runtimePaths.storage}"{found=1} END{exit found?0:1}' \\
  || { echo "${runtimePaths.storage} storage is missing" >&2; exit 1; }
bash -n "$PROVISION_SCRIPT"
bash -n "$PROVISIONER_DIR/provision-claude-code-box.sh"`
    : "";
  const runtimeUpdateCapabilities = purpose === "runtime-update"
    ? `need_file "$PROVISIONER_DIR/hivra-update-guest-runtime.sh"`
    : "";
  // Launch and resize run the host's capacity admission helper before any VM
  // mutation. Older compatible bundles (2026.09.08.3 and earlier) lack it, so
  // a launch placed there exits 127 before allocation. Refuse the host here so
  // placement moves on to one that can take the launch. Start and restart keep
  // working on those hosts: their own start helper never calls it.
  const needsCapacityAdmission = purpose === "provision" || purpose === "resize";
  const capacityAdmissionCapabilities = needsCapacityAdmission
    ? `need_file "$CAPACITY_ADMISSION"`
    : "";
  return `#!/usr/bin/env bash
set -euo pipefail
PROVISIONER_DIR=${shellQuote(runtimePaths.provisionerDirectory)}
PROVISION_SCRIPT="$PROVISIONER_DIR/hivra-provision-on-host.sh"
START_SCRIPT="$PROVISIONER_DIR/hivra-start-on-host.sh"
CAPACITY_ADMISSION="$PROVISIONER_DIR/hivra-host-capacity-admission"
missing=""
need_file() {
  if [ ! -f "$1" ]; then missing="$missing $1"; fi
}
need_readable() {
  if [ ! -r "$1" ]; then missing="$missing $1"; fi
}
need_file "$START_SCRIPT"
need_file "$PROVISIONER_DIR/VERSION"
need_file "$PROVISIONER_DIR/BUNDLE.sha256"
need_readable ${shellQuote(runtimePaths.vmSshKeyPath)}
${provisionPrerequisites}
${modelCapabilities}
${agentAppFiles}
${runtimeUpdateCapabilities}
${capacityAdmissionCapabilities}
if [ -n "$missing" ]; then
  echo "missing required Hivra provisioner prerequisites:$missing" >&2
  exit 1
fi
command -v qm >/dev/null || { echo "qm is not installed on this host" >&2; exit 1; }
command -v sha256sum >/dev/null || { echo "sha256sum is not installed on this host" >&2; exit 1; }
${canaryProvision ? managedCanaryLaunchSealScript(versions) : `OBSERVED_VERSION="$(tr -d '[:space:]' < "$PROVISIONER_DIR/VERSION")"
case "$OBSERVED_VERSION" in
  ${versions.map(shellQuote).join("|")}) ;;
  *) echo "Hivra provisioner version mismatch" >&2; exit 1 ;;
esac
(cd "$PROVISIONER_DIR" && sha256sum -c --status BUNDLE.sha256) \
  || { echo "Hivra provisioner bundle integrity check failed" >&2; exit 1; }`}
# VERSION admission is backed by exact capability checks so a stale or
# hand-copied script cannot opt into the current ownership contract merely by
# changing one text file.
${provisionCapabilities}
grep -Fq 'RESULT_LOG_PATH="\${HIVRA_RESULT_LOG_PATH:-\${LOG_DIR}/provision-\${VMID}.log}"' "$START_SCRIPT" \
  || { echo "Hivra start helper lacks an exact lifecycle result path" >&2; exit 1; }
grep -Fq "printf 'HIVRA_OPERATION_ID %s\\n' \\\"\\\$OPERATION_ID\\\"" "$START_SCRIPT" \
  || { echo "Hivra start helper lacks a durable operation receipt" >&2; exit 1; }
bash -n "$START_SCRIPT"
${purpose === "runtime-update" ? 'bash -n "$PROVISIONER_DIR/hivra-update-guest-runtime.sh"' : ""}
${needsCapacityAdmission ? 'bash -n "$CAPACITY_ADMISSION"' : ""}
${canaryProvision ? `printf 'HIVRA_HOST_READY %s\\n' "$OBSERVED_VERSION"` : "printf 'HIVRA_HOST_READY\\n'"}
`;
}

export async function checkManagedHivraHostReadiness(
  candidate: {
    targetId: string | null;
    env: ManagedHivraHostEnvironment;
    channel: ManagedHivraProvisionerChannel;
    purpose?: ManagedHivraHostReadinessPurpose;
    requireModelSettings?: boolean;
    requirePinnedCatalogDigest?: boolean;
    /** Catalog runtime being launched; gates the host's release per runtime. */
    runtimeId?: string | null;
    runtimeLabel?: string;
  },
  runner: (
    script: string,
    env: ManagedHivraHostEnvironment,
    options?: { timeoutMs?: number },
  ) => Promise<HostScriptResult> = runProxmoxHostScript,
): Promise<ManagedHivraHostReadinessResult> {
  const result = await runner(managedHivraHostReadinessScript(
    candidate.channel,
    candidate.purpose,
    candidate.requireModelSettings,
    candidate.runtimeId ?? null,
    candidate.requirePinnedCatalogDigest,
  ), candidate.env, {
    timeoutMs: HOST_READINESS_TIMEOUT_MS,
  });
  if (result.ok && result.stdout.includes("HIVRA_HOST_READY")) {
    if (candidate.channel !== "canary" || (candidate.purpose ?? "provision") !== "provision") return { ok: true };
    const observedVersion = /^HIVRA_HOST_READY (\S+)$/m.exec(result.stdout)?.[1];
    if (observedVersion && managedCanaryProvisionerAllowsLaunch(observedVersion, Boolean(candidate.requirePinnedCatalogDigest))) {
      return { ok: true, provisionerVersion: observedVersion };
    }
  }

  // A host that is otherwise ready but predates this runtime's minimum release
  // must say so, not read as "no capacity".
  const needsUpdate = Boolean(candidate.runtimeId
    && candidate.runtimeId in PORTABLE_HIVRA_RUNTIME_MINIMUM_VERSIONS)
    && /version mismatch|agent-app-versions\.json|hivra-agent-app-update\.sh/.test(`${result.stderr} ${result.error ?? ""}`);
  return {
    ok: false,
    status: 503,
    message: needsUpdate
      ? `This server needs an update before it can run ${candidate.runtimeLabel ?? "this agent"}. Please try again shortly.`
      : candidate.purpose === "runtime-update"
      ? "This computer cannot be updated until its infrastructure target has the current Hivra runtime bundle. Prepare the target, then try again."
      : candidate.requireModelSettings
        ? "Could not confirm model-settings support on this host. Use native sign-in or choose a prepared model-capable host."
        : "Deployment target is temporarily unavailable while the Hivra provisioner is being prepared. Please try again shortly.",
    error: {
      code: needsUpdate ? "HIVRA_HOST_NEEDS_UPDATE" : "HIVRA_HOST_READINESS_FAILED",
      targetId: candidate.targetId,
      reason: result.error ?? "readiness marker missing",
      stdout: result.stdout.slice(0, 300),
      stderr: result.stderr.slice(0, 300),
    },
  };
}
