import type { ProxmoxHostCapacityPolicy } from "@/lib/infrastructure/contracts";
import { resolveProxmoxHostCapacityPolicy } from "@/lib/infrastructure/host-capacity-policy";
import {
  HIVRA_GVISOR_PREVIOUS_ADAPTERS,
  HIVRA_GVISOR_SELF_MANAGED_DEFAULT_CPU_OVERCOMMIT_RATIO,
  isHivraGvisorPrepareStage,
  isValidGvisorCpuOvercommitRatio,
  type HivraGvisorPrepareStage,
} from "./gvisor-computer-contract";
import { managedGvisorCpuOvercommitRatio } from "./managed-gvisor-launch-config";

export const GVISOR_ADAPTER_PATH = "/opt/hivra/gvisor-adapter/hivra-gvisor-adapter";
const PREPARE_FAILURE = "HIVRA_GVISOR_PREPARE_FAILED_V1 ";

export function preparationFailureStage(stdout: string, stderr: string): HivraGvisorPrepareStage | null {
  const stage = `${stdout}\n${stderr}`
    .split("\n")
    .find((line) => line.startsWith(PREPARE_FAILURE))
    ?.slice(PREPARE_FAILURE.length)
    .trim();
  return isHivraGvisorPrepareStage(stage) ? stage : null;
}

export function preparationFailureMessage(stage: HivraGvisorPrepareStage | null): string {
  const messages: Record<HivraGvisorPrepareStage, string> = {
    "host-eligibility": "The host no longer meets the supported gVisor preparation requirements.",
    prerequisites: "The required Docker and installation tools could not be prepared on this host.",
    "bundle-download": "The pinned gVisor bundle could not be downloaded.",
    "bundle-checksum": "The downloaded gVisor bundle did not match its pinned checksum.",
    "bundle-validation": "The pinned gVisor bundle did not contain the expected safe runtime files.",
    "installed-adapter-check":
      "The host has a Linux Sandbox adapter Hivra does not recognize. Existing runtime files were not replaced.",
    "installed-identity-check":
      "The host has a conflicting gVisor runtime identity. Existing runtime files were not replaced.",
    "asset-installation": "The pinned gVisor runtime files could not be installed.",
    "runtime-registration":
      "Docker did not confirm the exact runsc runtime path within 30 seconds of its configuration reload.",
    "sidecar-validation": "The installed gVisor runtime sidecars did not pass their pinned identity checks.",
    "network-egress-guard":
      "The sandbox private-network egress firewall rules could not be applied or verified on this host.",
    "image-pull": "The pinned Linux application image could not be downloaded.",
    "sandbox-smoke-test": "The prepared gVisor runtime did not pass its isolated sandbox test.",
  };
  return stage ? messages[stage] : "The gVisor host preparation could not be confirmed.";
}

/** One of Hivra's own earlier adapter releases, by its exact identity. */
export function previousAdapter(version: unknown, sha256: unknown): boolean {
  return HIVRA_GVISOR_PREVIOUS_ADAPTERS.some((entry) => entry.version === version && entry.sha256 === sha256);
}

/** Earlier adapter releases that predate managed requireDiskAdmission support. */
export function previousAdapterLacksDiskAdmission(version: unknown, sha256: unknown): boolean {
  return HIVRA_GVISOR_PREVIOUS_ADAPTERS.some(
    (entry) =>
      entry.version === version &&
      entry.sha256 === sha256 &&
      !("supportsDiskAdmission" in entry && entry.supportsDiskAdmission === true),
  );
}

/** Earlier adapter releases that predate bounded cpuOvercommitRatio support. */
export function previousAdapterLacksCpuOvercommit(version: unknown, sha256: unknown): boolean {
  return HIVRA_GVISOR_PREVIOUS_ADAPTERS.some(
    (entry) =>
      entry.version === version &&
      entry.sha256 === sha256 &&
      !("supportsCpuOvercommit" in entry && entry.supportsCpuOvercommit === true),
  );
}

/** Earlier adapter releases that predate loopback LUKS2 encrypted workspace support. */
export function previousAdapterLacksEncryptedWorkspace(version: unknown, sha256: unknown): boolean {
  return previousAdapter(version, sha256);
}

export function resolveDispatchCpuOvercommitRatio(
  authority: {
    target: { capabilities: Record<string, unknown> };
    connection: { configuration?: { capacityPolicy?: ProxmoxHostCapacityPolicy | null } | null };
  },
  exactManaged: boolean,
  onInvalidManagedPolicy: () => never,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const adapter = authority.target.capabilities.adapter as { version?: unknown; sha256?: unknown } | undefined;
  // Prior admitted adapters before bounded CPU overcommit have a strict stdin
  // key allowlist and do not accept cpuOvercommitRatio; omit it so hosts on
  // earlier releases keep working at 1:1 with zero downtime until prepared.
  if (previousAdapterLacksCpuOvercommit(adapter?.version, adapter?.sha256)) {
    return undefined;
  }
  if (exactManaged) {
    const ratio = managedGvisorCpuOvercommitRatio(env);
    if (ratio === null) {
      onInvalidManagedPolicy();
    }
    return ratio;
  }
  const policyRatio = resolveProxmoxHostCapacityPolicy(
    authority.connection.configuration?.capacityPolicy,
  )?.cpuCeilingDensity;
  if (isValidGvisorCpuOvercommitRatio(policyRatio)) {
    return policyRatio;
  }
  const targetRatio = (
    authority.target.capabilities.resourcePolicy as { cpuOvercommitRatio?: unknown } | undefined
  )?.cpuOvercommitRatio;
  return isValidGvisorCpuOvercommitRatio(targetRatio)
    ? targetRatio
    : HIVRA_GVISOR_SELF_MANAGED_DEFAULT_CPU_OVERCOMMIT_RATIO;
}
