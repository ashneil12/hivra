import {
  runProxmoxHostScript,
  type HostScriptResult,
} from "@/lib/services/proxmox-instance-service";
import { shellQuote } from "@/lib/hivra/proxmox-target";
import { HERMES_STANDBY_PROVISIONER_VERSIONS } from "@/lib/hivra/hermes-standby";

export const STOCK_QGA_AGENT_KINDS: readonly string[] = [
  "claude",
  "codex",
  "openclaw",
  "deepseek-harness",
  "agent-zero",
  "catalog-app",
  "openbot",
  "nuphos",
  "aeon",
  "linux-server",
];

export const PREPARED_RUNTIME_BUNDLE_VERSION = "2026.11.27.6";
export const UNIVERSAL_BASE_MIN_PROVISIONER_VERSION = "2026.12.02.1";
export const UNIVERSAL_BASE_AGENT_KINDS: readonly string[] = [
  "catalog-app",
  "openbot",
  "nuphos",
  "hermes",
  "claude",
  "codex",
  "openclaw",
  "agent-zero",
  "aeon",
];

function parseProvisionerVersionTuple(
  version: string | undefined,
): [number, number, number, number] | null {
  if (!version) return null;
  const match = /^(\d{4})\.(\d{2})\.(\d{2})\.(\d+)$/.exec(version);
  if (!match) return null;
  const tuple: [number, number, number, number] = [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
    Number.parseInt(match[4], 10),
  ];
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}

export function isProvisionerVersionAtLeast(
  version: string | undefined,
  minimum: string,
): boolean {
  const actual = parseProvisionerVersionTuple(version);
  const floor = parseProvisionerVersionTuple(minimum);
  if (!actual || !floor) return false;
  for (let i = 0; i < 4; i++) {
    if (actual[i] !== floor[i]) return actual[i] > floor[i];
  }
  return true;
}

export function supportsPreparedKvmImage(
  kind: PreparedKvmImage["kind"],
  version: string | undefined,
  agentKind: string,
): boolean {
  if (kind === "universal-base") {
    return (
      HERMES_STANDBY_PROVISIONER_VERSIONS.includes(version ?? "") &&
      isProvisionerVersionAtLeast(version, UNIVERSAL_BASE_MIN_PROVISIONER_VERSION) &&
      UNIVERSAL_BASE_AGENT_KINDS.includes(agentKind)
    );
  }
  if (kind === "agent-zero" || kind === "bux-dependencies") {
    return (
      (version === PREPARED_RUNTIME_BUNDLE_VERSION ||
        HERMES_STANDBY_PROVISIONER_VERSIONS.includes(version ?? "")) &&
      (kind === "agent-zero" ? agentKind === kind : agentKind === "claude" || agentKind === "codex")
    );
  }
  return (
    [
      "2026.11.27.4",
      "2026.11.27.5",
      ...HERMES_STANDBY_PROVISIONER_VERSIONS,
      PREPARED_RUNTIME_BUNDLE_VERSION,
    ].some(candidate => candidate === version) &&
    (kind === "ubuntu-qga" ? STOCK_QGA_AGENT_KINDS.includes(agentKind) : agentKind === kind)
  );
}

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
export const BATCHED_LAUNCH_PREPARED_IMAGE_PROBE_TIMEOUT_MS = 45_000;
const OPTIONAL_PREPARED_IMAGE_VERIFY_TIMEOUT_SECONDS = 25;
const FALLBACK_BRANCH_VERIFY_TIMEOUT_SECONDS = 15;
const WAKE_RAM_SAFETY_MARGIN_MB = 512;

const PREPARED_DIGEST_RE = /^[a-f0-9]{64}$/;
const PREPARED_KVM_IMAGE_KINDS: ReadonlySet<string> = new Set<PreparedKvmImageKind>([
  "deepseek-harness",
  "ubuntu-qga",
  "agent-zero",
  "bux-dependencies",
  "universal-base",
]);

function assertValidPreparedKvmImage(image: PreparedKvmImage): void {
  if (!PREPARED_KVM_IMAGE_KINDS.has(image.kind)) {
    throw new Error("Invalid prepared KVM image kind");
  }
  if (!PREPARED_DIGEST_RE.test(image.digest)) {
    throw new Error("Invalid prepared KVM image digest");
  }
}

export function preparedKvmImagePath(image: PreparedKvmImage): string {
  assertValidPreparedKvmImage(image);
  return `/var/lib/vz/template/iso/hivra-${image.kind}-${image.digest}.qcow2`;
}

export const PREPARED_IMAGE_VERIFIED_STAMP_DIR = "/run/hivra-provision/verified-images";

export function preparedKvmImageGate(
  image: PreparedKvmImage,
  options?: { hashTimeoutSeconds?: number },
): string {
  assertValidPreparedKvmImage(image);
  const diskGiB = image.kind === "agent-zero" ? 24 : 8;
  const stampFile = `${PREPARED_IMAGE_VERIFIED_STAMP_DIR}/${image.kind}-${image.digest}.stamp`;
  const hashTimeoutSeconds = options?.hashTimeoutSeconds;
  const hasTimeout = Boolean(hashTimeoutSeconds && Number.isInteger(hashTimeoutSeconds) && hashTimeoutSeconds > 0);
  const shaCheckCmd = hasTimeout
    ? `if command -v timeout >/dev/null 2>&1; then timeout --kill-after=5s ${hashTimeoutSeconds}s sha256sum --check --status; else sha256sum --check --status; fi`
    : "sha256sum --check --status";
  const qemuCmd = hasTimeout
    ? `if command -v timeout >/dev/null 2>&1; then timeout --kill-after=5s ${hashTimeoutSeconds}s qemu-img info --output=json "$PREPARED_IMAGE"; else qemu-img info --output=json "$PREPARED_IMAGE"; fi`
    : `qemu-img info --output=json "$PREPARED_IMAGE"`;
  // Fail-closed tmpfs verification stamp: the immutable 0:0:444:1 file check
  // runs on every call; full multi-GB sha256sum + qemu-img inspection is
  // skipped ONLY when a root-only 0600 tmpfs stamp matches the exact live
  // UTC device/inode/size/mtime/ctime/digest fingerprint. After a cold
  // verification, the image is re-statted fail-closed before returning or
  // writing the stamp to eliminate TOCTOU races. Any host reboot (tmpfs), file
  // replacement, metadata change, non-tmpfs directory, or missing/tampered
  // stamp falls through to full digest + standalone qcow2 verification.
  return `PREPARED_IMAGE=${shellQuote(preparedKvmImagePath(image))}
[ -f "$PREPARED_IMAGE" ] && [ ! -L "$PREPARED_IMAGE" ] \\
  && [ "$(stat -c '%u:%g:%a:%h' -- "$PREPARED_IMAGE")" = '0:0:444:1' ] \\
  || { echo 'prepared KVM image is missing or not a read-only root-owned file' >&2; exit 1; }
PREPARED_STAMP_PARENT='/run/hivra-provision'
PREPARED_STAMP_DIR=${shellQuote(PREPARED_IMAGE_VERIFIED_STAMP_DIR)}
PREPARED_STAMP=${shellQuote(stampFile)}
PREPARED_IMAGE_META="$(LC_ALL=C TZ=UTC stat -c '%d:%i:%s:%y:%z' -- "$PREPARED_IMAGE")"
PREPARED_FP="${diskGiB}:$PREPARED_IMAGE_META:"${shellQuote(image.digest)}
PREPARED_VERIFIED=0
PREPARED_PARENT_STAT="$(stat -c '%u:%g:%a' -- "$PREPARED_STAMP_PARENT" 2>/dev/null || true)"
if [ -d "$PREPARED_STAMP_PARENT" ] && [ ! -L "$PREPARED_STAMP_PARENT" ] \\
  && [[ "$PREPARED_PARENT_STAT" == '0:0:755' || "$PREPARED_PARENT_STAT" == '0:0:750' || "$PREPARED_PARENT_STAT" == '0:0:700' ]] \\
  && [ -d "$PREPARED_STAMP_DIR" ] && [ ! -L "$PREPARED_STAMP_DIR" ] \\
  && [ "$(stat -c '%u:%g:%a' -- "$PREPARED_STAMP_DIR" 2>/dev/null)" = '0:0:700' ] \\
  && [ "$(stat -fc '%T' -- "$PREPARED_STAMP_DIR" 2>/dev/null)" = 'tmpfs' ] \\
  && [ -f "$PREPARED_STAMP" ] && [ ! -L "$PREPARED_STAMP" ] \\
  && [ "$(stat -c '%u:%g:%a:%h' -- "$PREPARED_STAMP" 2>/dev/null)" = '0:0:600:1' ] \\
  && cmp -s -- "$PREPARED_STAMP" <(printf '%s\\n' "$PREPARED_FP") 2>/dev/null; then
  PREPARED_VERIFIED=1
fi
if [ "$PREPARED_VERIFIED" != '1' ]; then
  printf '%s  %s\\n' ${shellQuote(image.digest)} "$PREPARED_IMAGE" | { ${shaCheckCmd}; } \\
    || { echo 'prepared KVM image digest mismatch' >&2; exit 1; }
  { ${qemuCmd}; } | python3 -I -B -c '
import json, sys
d = json.load(sys.stdin)
sys.exit(0 if d.get("format") == "qcow2" and d.get("virtual-size") == ${diskGiB} * 1024**3
         and not any(k in d for k in ("backing-filename", "full-backing-filename"))
         and not d.get("format-specific", {}).get("data", {}).get("data-file") else 1)
' || { echo 'prepared KVM image is not standalone ${diskGiB} GiB qcow2' >&2; exit 1; }
  # Re-stat fail-closed after hashing and inspection to ensure the exact same
  # immutable root-owned inode was both hashed and inspected (zero TOCTOU).
  [ -f "$PREPARED_IMAGE" ] && [ ! -L "$PREPARED_IMAGE" ] \\
    && [ "$(stat -c '%u:%g:%a:%h' -- "$PREPARED_IMAGE" 2>/dev/null)" = '0:0:444:1' ] \\
    && [ "$(LC_ALL=C TZ=UTC stat -c '%d:%i:%s:%y:%z' -- "$PREPARED_IMAGE" 2>/dev/null)" = "$PREPARED_IMAGE_META" ] \\
    || { echo 'prepared KVM image changed during verification' >&2; exit 1; }
  if [ ! -L "$PREPARED_STAMP_PARENT" ] && [ ! -L "$PREPARED_STAMP_DIR" ]; then
    (
      PREPARED_STAMP_TMP=''
      trap 'if [ -n "$PREPARED_STAMP_TMP" ]; then rm -f -- "$PREPARED_STAMP_TMP" 2>/dev/null || true; fi' EXIT
      if [ ! -d "$PREPARED_STAMP_PARENT" ]; then
        install -d -o root -g root -m 0755 "$PREPARED_STAMP_PARENT" 2>/dev/null || exit 0
      fi
      [ -d "$PREPARED_STAMP_PARENT" ] && [ ! -L "$PREPARED_STAMP_PARENT" ] || exit 0
      PREPARED_PARENT_STAT="$(stat -c '%u:%g:%a' -- "$PREPARED_STAMP_PARENT" 2>/dev/null || true)"
      [[ "$PREPARED_PARENT_STAT" == '0:0:755' || "$PREPARED_PARENT_STAT" == '0:0:750' || "$PREPARED_PARENT_STAT" == '0:0:700' ]] || exit 0
      if [ ! -d "$PREPARED_STAMP_DIR" ]; then
        install -d -o root -g root -m 0700 "$PREPARED_STAMP_DIR" 2>/dev/null || exit 0
      fi
      [ -d "$PREPARED_STAMP_DIR" ] && [ ! -L "$PREPARED_STAMP_DIR" ] \\
        && [ "$(stat -c '%u:%g:%a' -- "$PREPARED_STAMP_DIR" 2>/dev/null)" = '0:0:700' ] \\
        && [ "$(stat -fc '%T' -- "$PREPARED_STAMP_DIR" 2>/dev/null)" = 'tmpfs' ] || exit 0
      PREPARED_STAMP_TMP="$(mktemp "$PREPARED_STAMP_DIR/.stamp.XXXXXX" 2>/dev/null || true)"
      [ -n "$PREPARED_STAMP_TMP" ] || exit 0
      chmod 0600 "$PREPARED_STAMP_TMP" 2>/dev/null || exit 0
      printf '%s\\n' "$PREPARED_FP" > "$PREPARED_STAMP_TMP" 2>/dev/null || exit 0
      mv -fT -- "$PREPARED_STAMP_TMP" "$PREPARED_STAMP" 2>/dev/null && PREPARED_STAMP_TMP='' || true
    ) || true
  fi
fi`;
}

function buildPreparedImageProbeSection(spec: PreparedImageProbeSpec): string {
  if (spec.mode === "explicit_with_fallback") {
    return `if (
  set -euo pipefail
  ${preparedKvmImageGate(spec.explicit, { hashTimeoutSeconds: FALLBACK_BRANCH_VERIFY_TIMEOUT_SECONDS })}
); then
  printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} explicit\\n'
elif (
  set -euo pipefail
  ${preparedKvmImageGate(spec.fallback, { hashTimeoutSeconds: FALLBACK_BRANCH_VERIFY_TIMEOUT_SECONDS })}
); then
  printf '${HIVRA_PREPARED_IMAGE_VERIFIED_MARKER} fallback\\n'
else
  printf '${HIVRA_PREPARED_IMAGE_FAILED_MARKER}\\n'
fi`;
  }
  const gate = spec.mode === "optional"
    ? preparedKvmImageGate(spec.image, { hashTimeoutSeconds: OPTIONAL_PREPARED_IMAGE_VERIFY_TIMEOUT_SECONDS })
    : preparedKvmImageGate(spec.image);
  return `if (
  set -euo pipefail
  ${gate}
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
  // Run fast millisecond probes first so cold multi-GB image hashing cannot
  // delay or obscure host CPU/RAM capacity markers.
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
  const defaultTimeoutMs = spec.preparedImage
    ? BATCHED_LAUNCH_PREPARED_IMAGE_PROBE_TIMEOUT_MS
    : BATCHED_LAUNCH_PROBE_TIMEOUT_MS;
  try {
    const result = await runner(script, env, {
      timeoutMs: options?.timeoutMs ?? defaultTimeoutMs,
    });
    return parseBatchedLaunchHostProbeOutput(spec, result);
  } catch {
    return parseBatchedLaunchHostProbeOutput(spec, { ok: false, stdout: "" });
  }
}
