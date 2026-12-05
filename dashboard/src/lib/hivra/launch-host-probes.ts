import {
  runProxmoxHostScript,
  type HostScriptResult,
} from "@/lib/services/proxmox-instance-service";
import { shellQuote } from "@/lib/hivra/proxmox-target";

export type PreparedKvmImageKind =
  | "deepseek-harness"
  | "ubuntu-qga"
  | "agent-zero"
  | "bux-dependencies"
  | "universal-base";

export type PreparedKvmImage = {
  kind: PreparedKvmImageKind;
  digest: string;
};

export type PreparedImageProbeSpec =
  | { mode: "required"; image: PreparedKvmImage }
  | { mode: "optional"; image: PreparedKvmImage }
  | { mode: "explicit_with_fallback"; explicit: PreparedKvmImage; fallback: PreparedKvmImage };

export interface ResourceMaximumProbeSpec {
  maximumCpu: number;
  maximumRamMb: number;
}

export interface WakeCapacityProbeSpec {
  neededRamMb: number;
}

export interface BatchedLaunchHostProbeSpec {
  resourceMaximum?: ResourceMaximumProbeSpec;
  preparedImage?: PreparedImageProbeSpec;
  wakeCapacity?: WakeCapacityProbeSpec;
}

export interface BatchedLaunchHostProbeResult {
  resourceMaximumFits: boolean;
  preparedImage: PreparedKvmImage | null;
  wakeCapacity: { ok: boolean; freeMb: number | null } | null;
}

export const HIVRA_RESOURCE_MAXIMUM_FITS_MARKER = "HIVRA_RESOURCE_MAXIMUM_FITS";
export const HIVRA_RESOURCE_MAXIMUM_EXCEEDED_MARKER = "HIVRA_RESOURCE_MAXIMUM_EXCEEDED";
export const HIVRA_PREPARED_IMAGE_VERIFIED_MARKER = "HIVRA_PREPARED_IMAGE_VERIFIED";
export const HIVRA_PREPARED_IMAGE_FAILED_MARKER = "HIVRA_PREPARED_IMAGE_FAILED";
export const HIVRA_WAKE_CAPACITY_FREE_MB_MARKER = "HIVRA_WAKE_CAPACITY_FREE_MB";

export const BATCHED_LAUNCH_PROBE_TIMEOUT_MS = 15_000;
const WAKE_RAM_SAFETY_MARGIN_MB = 512;

export function preparedKvmImagePath(image: PreparedKvmImage): string {
  return `/var/lib/vz/template/iso/hivra-${image.kind}-${image.digest}.qcow2`;
}

export function preparedKvmImageGate(image: PreparedKvmImage): string {
  const diskGiB = image.kind === "agent-zero" ? 24 : 8;
  return `PREPARED_IMAGE=${shellQuote(preparedKvmImagePath(image))}
[ -f "$PREPARED_IMAGE" ] && [ ! -L "$PREPARED_IMAGE" ] \\
  && [ "$(stat -c '%u:%g:%a:%h' -- "$PREPARED_IMAGE")" = '0:0:444:1' ] \\
  || { echo 'prepared KVM image is missing or not a read-only root-owned file' >&2; exit 1; }
printf '%s  %s\\n' ${shellQuote(image.digest)} "$PREPARED_IMAGE" | sha256sum --check --status \\
  || { echo 'prepared KVM image digest mismatch' >&2; exit 1; }
qemu-img info --output=json "$PREPARED_IMAGE" | python3 -I -B -c '
import json, sys
d = json.load(sys.stdin)
sys.exit(0 if d.get("format") == "qcow2" and d.get("virtual-size") == ${diskGiB} * 1024**3
         and not any(k in d for k in ("backing-filename", "full-backing-filename"))
         and not d.get("format-specific", {}).get("data", {}).get("data-file") else 1)
' || { echo 'prepared KVM image is not standalone ${diskGiB} GiB qcow2' >&2; exit 1; }`;
}

function buildPreparedImageProbeSection(spec: PreparedImageProbeSpec): string {
  if (spec.mode === "explicit_with_fallback") {
    return `if (
  set -euo pipefail
  ${preparedKvmImageGate(spec.explicit)}
); then
  printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} explicit\\n'
elif (
  set -euo pipefail
  ${preparedKvmImageGate(spec.fallback)}
); then
  printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} fallback\\n'
else
  printf '${HIVRA_PREPARED_IMAGE_FAILED_MARKER}\\n'
fi`;
  }
  return `if (
  set -euo pipefail
  ${preparedKvmImageGate(spec.image)}
); then
  printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER}\\n'
else
  printf '${HIVRA_PREPARED_IMAGE_FAILED_MARKER}\\n'
fi`;
}

function buildResourceMaximumProbeSection(spec: ResourceMaximumProbeSpec): string {
  const requiredCpu = Math.ceil(spec.maximumCpu);
  const requiredRamMb = Math.ceil(spec.maximumRamMb);
  return `if (
  set -euo pipefail
  HOST_CPU="$(nproc)"
  HOST_RAM_MB="$(awk '$1=="MemTotal:" {print int($2/1024)}' /proc/meminfo)"
  [[ "$HOST_CPU" =~ ^[0-9]+$ && "$HOST_RAM_MB" =~ ^[0-9]+$ ]] \\
    || { echo "could not measure selected host totals" >&2; exit 1; }
  [ "$HOST_CPU" -ge ${requiredCpu} ] && [ "$HOST_RAM_MB" -ge ${requiredRamMb} ] \\
    || { echo "resource maximum exceeds selected host totals" >&2; exit 1; }
  printf '${HIVRA_RESOURCE_MAXIMUM_FITS_MARKER} %s %s\\n' "$HOST_CPU" "$HOST_RAM_MB"
); then
  :
else
  printf '${HIVRA_RESOURCE_MAXIMUM_EXCEEDED_MARKER}\\n'
fi`;
}

function buildWakeCapacityProbeSection(): string {
  return `WAKE_FREE_MB="$(free -m 2>/dev/null | awk '/^Mem:/ {print $7}' || true)"
if [[ "$WAKE_FREE_MB" =~ ^[0-9]+$ ]]; then
  printf '${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} %s\\n' "$WAKE_FREE_MB"
else
  printf '${HIVRA_WAKE_CAPACITY_FREE_MB_MARKER} na\\n'
fi`;
}

export function buildBatchedLaunchHostProbeScript(spec: BatchedLaunchHostProbeSpec): string {
  const sections: string[] = ["set -uo pipefail"];
  if (spec.preparedImage) {
    sections.push(buildPreparedImageProbeSection(spec.preparedImage));
  }
  if (spec.resourceMaximum) {
    sections.push(buildResourceMaximumProbeSection(spec.resourceMaximum));
  }
  if (spec.wakeCapacity) {
    sections.push(buildWakeCapacityProbeSection());
  }
  return sections.join("\n");
}

function parsePreparedImageMarker(
  spec: PreparedImageProbeSpec | undefined,
  lines: ReadonlyArray<string>,
  scriptOk: boolean,
): PreparedKvmImage | null {
  if (!spec || !scriptOk) return null;
  if (spec.mode === "explicit_with_fallback") {
    if (lines.includes(`${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} explicit`)) {
      return spec.explicit;
    }
    if (lines.includes(`${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} fallback`)) {
      return spec.fallback;
    }
    return null;
  }
  return lines.includes(HIVRA_PREPARED_IMAGE_VERIFIED_MARKER) ? spec.image : null;
}

function parseResourceMaximumMarker(
  spec: ResourceMaximumProbeSpec | undefined,
  lines: ReadonlyArray<string>,
  scriptOk: boolean,
): boolean {
  if (!spec) return true;
  if (!scriptOk) return false;
  return lines.some(line => /^HIVRA_RESOURCE_MAXIMUM_FITS \d+ \d+$/.test(line));
}

function parseWakeCapacityMarker(
  spec: WakeCapacityProbeSpec | undefined,
  lines: ReadonlyArray<string>,
  scriptOk: boolean,
): { ok: boolean; freeMb: number | null } | null {
  if (!spec) return null;
  if (!scriptOk) return { ok: true, freeMb: null };
  for (const line of lines) {
    const match = /^HIVRA_WAKE_CAPACITY_FREE_MB (\d+)$/.exec(line);
    if (!match) continue;
    const freeMb = Number.parseInt(match[1], 10);
    if (!Number.isFinite(freeMb)) return { ok: true, freeMb: null };
    return { ok: freeMb >= spec.neededRamMb + WAKE_RAM_SAFETY_MARGIN_MB, freeMb };
  }
  return { ok: true, freeMb: null };
}

export function parseBatchedLaunchHostProbeOutput(
  spec: BatchedLaunchHostProbeSpec,
  result: Pick<HostScriptResult, "ok" | "stdout">,
): BatchedLaunchHostProbeResult {
  const lines = (result.stdout || "").split(/\r?\n/).map(line => line.trim());
  return {
    resourceMaximumFits: parseResourceMaximumMarker(spec.resourceMaximum, lines, result.ok),
    preparedImage: parsePreparedImageMarker(spec.preparedImage, lines, result.ok),
    wakeCapacity: parseWakeCapacityMarker(spec.wakeCapacity, lines, result.ok),
  };
}

export async function runBatchedLaunchHostProbes(
  spec: BatchedLaunchHostProbeSpec,
  env: Record<string, string | undefined>,
  options?: {
    timeoutMs?: number;
    runHostScript?: (
      script: string,
      hostEnv: Record<string, string | undefined>,
      opts?: { timeoutMs?: number },
    ) => Promise<HostScriptResult>;
  },
): Promise<BatchedLaunchHostProbeResult> {
  if (!spec.preparedImage && !spec.resourceMaximum && !spec.wakeCapacity) {
    return {
      resourceMaximumFits: true,
      preparedImage: null,
      wakeCapacity: null,
    };
  }
  const script = buildBatchedLaunchHostProbeScript(spec);
  const runner = options?.runHostScript ?? runProxmoxHostScript;
  try {
    const result = await runner(script, env, {
      timeoutMs: options?.timeoutMs ?? BATCHED_LAUNCH_PROBE_TIMEOUT_MS,
    });
    return parseBatchedLaunchHostProbeOutput(spec, result);
  } catch {
    return parseBatchedLaunchHostProbeOutput(spec, { ok: false, stdout: "" });
  }
}
