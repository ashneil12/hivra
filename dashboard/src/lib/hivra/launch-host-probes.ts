import {
  runProxmoxHostScript,
  type HostScriptResult,
} from "@/lib/services/proxmox-instance-service";
import { shellQuote } from "@/lib/hivra/proxmox-target";
import { isCompatibleProxmoxVersionAtLeast } from "@/lib/hivra/hermes-standby";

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

export const PREPARED_IMAGE_DIGEST_CACHE_DIR = "/var/lib/hivra/verified-image-digests";
export const PREPARED_KVM_IMAGE_KINDS: ReadonlySet<PreparedKvmImageKind> = new Set([
  "deepseek-harness",
  "ubuntu-qga",
  "agent-zero",
  "bux-dependencies",
  "universal-base",
]);
export const STOCK_QGA_AGENT_KINDS: readonly string[] = [
  "claude", "codex", "openclaw", "deepseek-harness", "agent-zero", "catalog-app", "openbot", "nuphos", "aeon", "linux-server",
];
export const UNIVERSAL_BASE_AGENT_KINDS: readonly string[] = [
  "catalog-app", "openbot", "nuphos", "hermes", "claude", "codex", "openclaw", "agent-zero", "aeon",
];
export const PREPARED_RUNTIME_BUNDLE_VERSION = "2026.11.27.6";
const UNIVERSAL_BASE_MIN_PROVISIONER_VERSION = "2026.12.02.1";
const STOCK_QGA_MIN_PROVISIONER_VERSION = "2026.11.27.4";
const OPTIONAL_PREPARED_IMAGE_HASH_TIMEOUT_SECONDS = 10;

export { isCompatibleProxmoxVersionAtLeast };

function assertValidPreparedKvmImage(image: PreparedKvmImage): void {
  if (!PREPARED_KVM_IMAGE_KINDS.has(image.kind)) {
    throw new Error("unsupported prepared KVM image kind");
  }
  if (!/^[a-f0-9]{64}$/.test(image.digest)) {
    throw new Error("prepared KVM image digest must be 64 lowercase hex characters");
  }
}

export function supportsPreparedKvmImage(
  kind: PreparedKvmImage["kind"],
  version: string | undefined,
  agentKind: string,
): boolean {
  if (kind === "universal-base") {
    return isCompatibleProxmoxVersionAtLeast(version, UNIVERSAL_BASE_MIN_PROVISIONER_VERSION)
      && UNIVERSAL_BASE_AGENT_KINDS.includes(agentKind);
  }
  if (kind === "agent-zero" || kind === "bux-dependencies") {
    return isCompatibleProxmoxVersionAtLeast(version, PREPARED_RUNTIME_BUNDLE_VERSION)
      && (kind === "agent-zero" ? agentKind === kind : agentKind === "claude" || agentKind === "codex");
  }
  if (kind === "ubuntu-qga") {
    return isCompatibleProxmoxVersionAtLeast(version, STOCK_QGA_MIN_PROVISIONER_VERSION)
      && STOCK_QGA_AGENT_KINDS.includes(agentKind);
  }
  if (kind === "deepseek-harness") {
    return isCompatibleProxmoxVersionAtLeast(version, STOCK_QGA_MIN_PROVISIONER_VERSION)
      && agentKind === "deepseek-harness";
  }
  return false;
}

export function preparedKvmImagePath(image: PreparedKvmImage): string {
  assertValidPreparedKvmImage(image);
  return `/var/lib/vz/template/iso/hivra-${image.kind}-${image.digest}.qcow2`;
}

export function preparedKvmImageGate(
  image: PreparedKvmImage,
  options?: { hashTimeoutSeconds?: number },
): string {
  assertValidPreparedKvmImage(image);
  const diskGiB = image.kind === "agent-zero" ? 24 : 8;
  const stampName = `${image.kind}-${image.digest}.stamp`;
  const hashTimeoutSeconds = options?.hashTimeoutSeconds;
  const hashCmd = typeof hashTimeoutSeconds === "number" && Number.isInteger(hashTimeoutSeconds) && hashTimeoutSeconds > 0
    ? `timeout -k 2s ${hashTimeoutSeconds}s sha256sum --check --status`
    : "sha256sum --check --status";
  return `PREPARED_IMAGE=${shellQuote(preparedKvmImagePath(image))}
[ -f "$PREPARED_IMAGE" ] && [ ! -L "$PREPARED_IMAGE" ] \\
  && [ "$(LC_ALL=C stat -c '%u:%g:%a:%h' -- "$PREPARED_IMAGE")" = '0:0:444:1' ] \\
  || { echo 'prepared KVM image is missing or not a read-only root-owned file' >&2; exit 1; }
PREPARED_STAMP_DIR=${shellQuote(PREPARED_IMAGE_DIGEST_CACHE_DIR)}
PREPARED_STAMP_PARENT="$(dirname -- "$PREPARED_STAMP_DIR")"
PREPARED_STAMP_FILE="$PREPARED_STAMP_DIR/"${shellQuote(stampName)}
PREPARED_IMAGE_IDENTITY=""
PREPARED_DIGEST_CACHED=0
if [ "$(id -u)" = 0 ]; then
  PREPARED_IMAGE_IDENTITY="$(LC_ALL=C stat -c '%u:%g:%a:%h:%d:%i:%s:%.Y:%.Z' -- "$PREPARED_IMAGE" 2>/dev/null || true)"
  if [[ "$PREPARED_IMAGE_IDENTITY" =~ ^0:0:444:1:[0-9]+:[0-9]+:[0-9]+:[0-9]+(\\.[0-9]+)?:[0-9]+(\\.[0-9]+)?$ ]] \\
    && [ -d "$PREPARED_STAMP_PARENT" ] && [ ! -L "$PREPARED_STAMP_PARENT" ] \\
    && [[ "$(LC_ALL=C stat -c '%u:%g:%a' -- "$PREPARED_STAMP_PARENT" 2>/dev/null || true)" =~ ^0:0:[0-7][0145][0145]$ ]] \\
    && [ -d "$PREPARED_STAMP_DIR" ] && [ ! -L "$PREPARED_STAMP_DIR" ] \\
    && [ "$(LC_ALL=C stat -c '%u:%g:%a' -- "$PREPARED_STAMP_DIR" 2>/dev/null || true)" = '0:0:700' ] \\
    && [ -f "$PREPARED_STAMP_FILE" ] && [ ! -L "$PREPARED_STAMP_FILE" ] \\
    && [ "$(LC_ALL=C stat -c '%u:%g:%a:%h' -- "$PREPARED_STAMP_FILE" 2>/dev/null || true)" = '0:0:600:1' ] \\
    && [ "$(LC_ALL=C stat -c '%s' -- "$PREPARED_STAMP_FILE" 2>/dev/null || echo 999)" -le 256 ] \\
    && [ "$(head -c 257 -- "$PREPARED_STAMP_FILE" 2>/dev/null || true)" = "\${PREPARED_IMAGE_IDENTITY}:"${shellQuote(image.digest)} ]; then
    PREPARED_DIGEST_CACHED=1
  fi
fi
if [ "$PREPARED_DIGEST_CACHED" != 1 ]; then
  printf '%s  %s\\n' ${shellQuote(image.digest)} "$PREPARED_IMAGE" | ${hashCmd} \\
    || { echo 'prepared KVM image digest mismatch' >&2; exit 1; }
  if [ "$(id -u)" = 0 ] && [[ "$PREPARED_IMAGE_IDENTITY" =~ ^0:0:444:1:[0-9]+:[0-9]+:[0-9]+:[0-9]+(\\.[0-9]+)?:[0-9]+(\\.[0-9]+)?$ ]]; then
    PREPARED_IMAGE_IDENTITY_AFTER="$(LC_ALL=C stat -c '%u:%g:%a:%h:%d:%i:%s:%.Y:%.Z' -- "$PREPARED_IMAGE" 2>/dev/null || true)"
    if [ "$PREPARED_IMAGE_IDENTITY_AFTER" = "$PREPARED_IMAGE_IDENTITY" ]; then
      (
        umask 077
        STAMP_TMP=""
        trap 'rm -f -- "\${STAMP_TMP:-}"' EXIT
        [ -L "$PREPARED_STAMP_PARENT" ] || [ -L "$PREPARED_STAMP_DIR" ] && exit 0
        if [ -d "$PREPARED_STAMP_PARENT" ]; then
          [[ "$(LC_ALL=C stat -c '%u:%g:%a' -- "$PREPARED_STAMP_PARENT" 2>/dev/null || true)" =~ ^0:0:[0-7][0145][0145]$ ]] || exit 0
        else
          install -d -o root -g root -m 0755 "$PREPARED_STAMP_PARENT" 2>/dev/null || exit 0
        fi
        install -d -o root -g root -m 0700 "$PREPARED_STAMP_DIR" 2>/dev/null || exit 0
        [ ! -L "$PREPARED_STAMP_DIR" ] && [ "$(LC_ALL=C stat -c '%u:%g:%a' -- "$PREPARED_STAMP_DIR" 2>/dev/null || true)" = '0:0:700' ] || exit 0
        STAMP_TMP="$(mktemp "$PREPARED_STAMP_DIR/.stamp.XXXXXX" 2>/dev/null)" || exit 0
        chmod 0600 "$STAMP_TMP" 2>/dev/null || exit 0
        printf '%s:%s\\n' "$PREPARED_IMAGE_IDENTITY" ${shellQuote(image.digest)} > "$STAMP_TMP" \\
          && mv -fT -- "$STAMP_TMP" "$PREPARED_STAMP_FILE" 2>/dev/null \\
          && STAMP_TMP="" || true
      ) || true
    fi
  fi
fi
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
    return `PREPARED_EXPLICIT_RC=0
(
  set -euo pipefail
  ${preparedKvmImageGate(spec.explicit)}
) || PREPARED_EXPLICIT_RC=$?
if [ "$PREPARED_EXPLICIT_RC" = 0 ]; then
  printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} explicit\\n'
else
  PREPARED_FALLBACK_RC=0
  (
    set -euo pipefail
    ${preparedKvmImageGate(spec.fallback, { hashTimeoutSeconds: OPTIONAL_PREPARED_IMAGE_HASH_TIMEOUT_SECONDS })}
  ) || PREPARED_FALLBACK_RC=$?
  if [ "$PREPARED_FALLBACK_RC" = 0 ]; then
    printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} fallback\\n'
  else
    printf '${HIVRA_PREPARED_IMAGE_FAILED_MARKER}\\n'
  fi
fi`;
  }
  const gate = spec.mode === "optional"
    ? preparedKvmImageGate(spec.image, { hashTimeoutSeconds: OPTIONAL_PREPARED_IMAGE_HASH_TIMEOUT_SECONDS })
    : preparedKvmImageGate(spec.image);
  return `PREPARED_IMAGE_RC=0
(
  set -euo pipefail
  ${gate}
) || PREPARED_IMAGE_RC=$?
if [ "$PREPARED_IMAGE_RC" = 0 ]; then
  printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER}\\n'
else
  printf '${HIVRA_PREPARED_IMAGE_FAILED_MARKER}\\n'
fi`;
}

function buildResourceMaximumProbeSection(spec: ResourceMaximumProbeSpec): string {
  if (!Number.isFinite(spec.maximumCpu) || spec.maximumCpu <= 0
    || !Number.isFinite(spec.maximumRamMb) || spec.maximumRamMb <= 0) {
    throw new Error("resource maximum probe requires finite positive CPU and RAM bounds");
  }
  const requiredCpu = Math.ceil(spec.maximumCpu);
  const requiredRamMb = Math.ceil(spec.maximumRamMb);
  return `RESOURCE_MAX_RC=0
(
  set -euo pipefail
  HOST_CPU="$(nproc)"
  HOST_RAM_MB="$(awk '$1=="MemTotal:" {print int($2/1024)}' /proc/meminfo)"
  [[ "$HOST_CPU" =~ ^[0-9]+$ && "$HOST_RAM_MB" =~ ^[0-9]+$ ]] \\
    || { echo "could not measure selected host totals" >&2; exit 1; }
  [ "$HOST_CPU" -ge ${requiredCpu} ] && [ "$HOST_RAM_MB" -ge ${requiredRamMb} ] \\
    || { echo "resource maximum exceeds selected host totals" >&2; exit 1; }
  printf '${HIVRA_RESOURCE_MAXIMUM_FITS_MARKER} %s %s\\n' "$HOST_CPU" "$HOST_RAM_MB"
) || RESOURCE_MAX_RC=$?
if [ "$RESOURCE_MAX_RC" != 0 ]; then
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
  // Run fast host probes first so a cold optional prepared-image hash can never
  // starve resourceMaximum or wakeCapacity inside the shared SSH deadline.
  if (spec.resourceMaximum) {
    sections.push(buildResourceMaximumProbeSection(spec.resourceMaximum));
  }
  if (spec.wakeCapacity) {
    sections.push(buildWakeCapacityProbeSection());
  }
  if (spec.preparedImage) {
    sections.push(buildPreparedImageProbeSection(spec.preparedImage));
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
