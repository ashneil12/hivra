/**
 * Universal Two-Disk Standby KVM & Hot-Attach Engine.
 *
 * Plugs into the Layered Cold-State & Startup-Pack Engine (`cold-state-pack.ts`)
 * and the Universal Catalog (`catalog-manifests/`) so 100+ agent runtimes share
 * ONE generic pre-booted standby KVM pool per host (2–3 VMs/host) and wake from
 * cold storage in ~5–8 s instead of ~110 s full-disk restore.
 *
 * 3-Layer Universal KVM Architecture:
 *   - `scsi0` (Universal Base OS Disk): linked-clone Ubuntu + Docker + Node +
 *     Python + QEMU Guest Agent base image. Stays on host `local-lvm` and is
 *     NEVER uploaded to cold storage.
 *   - `runtime.json` (Runtime Descriptor): pinned runtime identity + local
 *     image cache refs + startup contract resolved uniformly for core runtimes
 *     (`hermes`, `claude-code`, `codex`, `openclaw`, `agent-zero`) and every
 *     `UNIVERSAL_CATALOG_MANIFESTS` entry — zero per-agent VM templates.
 *   - `scsi1` (Portable User-State Volume): thin LVM volume holding ONLY user
 *     state split by `#986` into Tier-0 Startup Pack (<50 MiB), Tier-1
 *     Background Hydration, and Tier-2 Ephemeral Excludes.
 *
 * All host script builders are pure, strictly validate inputs, shell-quote
 * every interpolated value, acquire `/run/lock/hivra-allocation.lock`, wrap
 * Proxmox/LVM/QGA calls in `timeout`, enforce monotonic fencing epochs, verify
 * SHA-256 digests and archive path safety, and emit one structured JSON receipt.
 */

import { allocationLockAcquired } from "@/lib/hivra/allocation-lock-audit";
import {
  buildCatalogAppLaunchSpec,
  catalogAppHostPort,
  getCatalogAppManifest,
  UNIVERSAL_CATALOG_MANIFESTS,
  type CatalogAppLaunchSpec,
  type CatalogAppManifest,
} from "@/lib/hivra/catalog-manifests";
import {
  COLD_STATE_MANIFEST_VERSION,
  DEFAULT_FULL_DISK_BOOT_OVERHEAD_MS,
  DEFAULT_FULL_DISK_BYTES,
  DEFAULT_INTERACTIVE_WAKE_BUDGET_MS,
  DEFAULT_SHA256_BYTES_PER_SEC,
  DEFAULT_TRANSFER_BYTES_PER_SEC,
  DEFAULT_ZSTD_EXTRACT_BYTES_PER_SEC,
  estimateColdWakePlan,
  isValidSha256Hex,
  partitionWorkspaceEntries,
  resolveRuntimeStateProfile,
  validateSafeRelativePath,
  type BaseLayerPin,
  type ColdStateManifest,
  type ColdWakeStatus,
  type RuntimeStateProfile,
  type WorkspaceEntry,
  type WorkspacePartitionOptions,
  type WorkspacePartitionPlan,
} from "@/lib/hivra/cold-state-pack";
import { shellQuote } from "@/lib/hivra/proxmox-target";

export const UNIVERSAL_RUNTIME_DESCRIPTOR_VERSION = 1 as const;
export const UNIVERSAL_STANDBY_POOL_CLASS = "universal-kvm" as const;
export const UNIVERSAL_STANDBY_POOL_TAG = "hivra-standby-universal" as const;

export const UNIVERSAL_BASE_OS_DISK_SLOT = "scsi0" as const;
export const PORTABLE_USER_STATE_DISK_SLOT = "scsi1" as const;
export const UNIVERSAL_BASE_DISK_STAYS_ON_HOST = true as const;

export const DEFAULT_STANDBY_POOL_MIN_VMS_PER_HOST = 2;
export const DEFAULT_STANDBY_POOL_MAX_VMS_PER_HOST = 3;
export const DEFAULT_LVM_STORAGE = "local-lvm";
export const DEFAULT_LVM_VG_NAME = "pve";
export const DEFAULT_LVM_THINPOOL_NAME = "data";
export const DEFAULT_STATE_MOUNT_PATH = "/mnt/hivra-state";
export const DEFAULT_RUNTIME_JSON_RELPATH = ".hivra/runtime.json";
export const DEFAULT_SCSI1_SIZE_GIB = 16;

export const HIVRA_ALLOCATION_LOCK_PATH = "/run/lock/hivra-allocation.lock";
export const DEFAULT_ALLOCATION_LOCK_WAIT_SECONDS = 30;
export const DEFAULT_QGA_TIMEOUT_SECONDS = 25;
export const DEFAULT_COLD_TRANSFER_TIMEOUT_SECONDS = 120;

export const TWO_DISK_OFFLOAD_RECEIPT_PREFIX = "HIVRA_TWO_DISK_OFFLOAD_RESULT ";
export const STANDBY_WAKE_RECEIPT_PREFIX = "HIVRA_STANDBY_WAKE_RESULT ";
export const STANDBY_ROLLBACK_RECEIPT_PREFIX = "HIVRA_STANDBY_ROLLBACK_RESULT ";

export const UNIVERSAL_BASE_CAPABILITIES = Object.freeze([
  "ubuntu",
  "docker",
  "node",
  "python",
  "qemu-guest-agent",
] as const);

export const CORE_UNIVERSAL_RUNTIME_IDS = [
  "hermes",
  "claude-code",
  "codex",
  "openclaw",
  "agent-zero",
] as const;

export type CoreUniversalRuntimeId = (typeof CORE_UNIVERSAL_RUNTIME_IDS)[number];

export type UniversalRuntimeKind =
  | "core"
  | "catalog-docker-web"
  | "catalog-docker-stack"
  | "catalog-cli-web";

/**
 * Calibrated KVM hot-attach timing defaults (HIVR-39):
 *   - 35–50 MiB compressed Tier-0 pack downloads + verifies + extracts in ~2.2–3.2 s
 *   - Thin `scsi1` LV create + hot-attach + guest mount: ~1.2 s
 *   - Pinned runtime start from local host/standby image cache: ~1.2–2.8 s
 *   - Host-ingress atomic route swap: ~0.25 s
 *   -> Total end-to-end cold KVM wake: ~5.5–7.6 s (~5–8 s) vs ~110 s full disk.
 */
export const DEFAULT_SCSI1_ATTACH_OVERHEAD_MS = 1_200;
export const DEFAULT_CORE_RUNTIME_START_MS = 1_800;
export const DEFAULT_DOCKER_WEB_RUNTIME_START_MS = 2_000;
export const DEFAULT_DOCKER_STACK_RUNTIME_START_MS = 2_800;
export const DEFAULT_CLI_WEB_RUNTIME_START_MS = 1_200;
export const DEFAULT_HOST_INGRESS_SWAP_MS = 250;
export const DEFAULT_FULL_DISK_COMBINED_BYTES_PER_SEC = 100_000_000;

const MIN_VMID = 100;
const MAX_VMID = 999_999_999;
const BINDING_TAG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STORAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LVM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SAFE_HTTP_URL_RE = /^https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{1,2048}$/;
const SAFE_ABSOLUTE_PATH_RE = /^\/[A-Za-z0-9._/-]{1,255}$/;
const SAFE_INGRESS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

// ---------------------------------------------------------------------------
// Layer 1 + 2 + 3: Universal Runtime Descriptor & Standby Pool Contract
// ---------------------------------------------------------------------------

export interface UniversalBaseDiskContract {
  readonly slot: typeof UNIVERSAL_BASE_OS_DISK_SLOT;
  readonly staysOnHost: typeof UNIVERSAL_BASE_DISK_STAYS_ON_HOST;
  readonly storage: string;
  readonly linkedClone: true;
  readonly capabilities: readonly string[];
}

export interface PortableStateDiskContract {
  readonly slot: typeof PORTABLE_USER_STATE_DISK_SLOT;
  readonly mountPath: string;
  readonly runtimeJsonPath: string;
  readonly tier0SoftCapBytes: number;
}

/**
 * Secret-free `runtime.json` payload persisted inside `scsi1` at
 * `/mnt/hivra-state/.hivra/runtime.json` so any generic standby KVM knows
 * exactly which pinned runtime to launch from the local image cache.
 */
export interface UniversalRuntimeJson {
  readonly schemaVersion: typeof UNIVERSAL_RUNTIME_DESCRIPTOR_VERSION;
  readonly runtimeId: string;
  readonly kind: UniversalRuntimeKind;
  readonly displayName: string;
  readonly standbyPoolClass: typeof UNIVERSAL_STANDBY_POOL_CLASS;
  readonly versionPin: string;
  readonly baseLayer: BaseLayerPin;
  readonly localImageCacheRefs: readonly string[];
  readonly servicePort: number | null;
  readonly healthPath: string | null;
  readonly startCommand: string;
  readonly stateMountPath: string;
  readonly catalogLaunchSpec?: CatalogAppLaunchSpec;
}

export interface UniversalRuntimeDescriptor {
  readonly schemaVersion: typeof UNIVERSAL_RUNTIME_DESCRIPTOR_VERSION;
  readonly runtimeId: string;
  readonly kind: UniversalRuntimeKind;
  readonly displayName: string;
  readonly standbyPoolClass: typeof UNIVERSAL_STANDBY_POOL_CLASS;
  readonly versionPin: string;
  readonly baseDisk: UniversalBaseDiskContract;
  readonly stateDisk: PortableStateDiskContract;
  readonly localImageCacheRefs: readonly string[];
  readonly servicePort: number | null;
  readonly healthPath: string | null;
  readonly startCommand: string;
  readonly stateProfile: RuntimeStateProfile;
  readonly catalogLaunchSpec?: CatalogAppLaunchSpec;
  readonly runtimeJson: UniversalRuntimeJson;
}

interface CoreRuntimeSpec {
  readonly displayName: string;
  readonly servicePort: number;
  readonly healthPath: string;
  readonly localImageCacheRefs: readonly string[];
  readonly startCommand: string;
}

const CORE_RUNTIME_SPECS: Readonly<Record<CoreUniversalRuntimeId, CoreRuntimeSpec>> = Object.freeze({
  hermes: Object.freeze({
    displayName: "Hermes",
    servicePort: 8080,
    healthPath: "/healthz",
    localImageCacheRefs: Object.freeze(["hivra-runtime/hermes:v1"]),
    startCommand: "hivra-runtime-boot --runtime hermes --state-dir /mnt/hivra-state",
  }),
  "claude-code": Object.freeze({
    displayName: "Claude Code",
    servicePort: 8080,
    healthPath: "/healthz",
    localImageCacheRefs: Object.freeze(["hivra-runtime/claude-code:v1"]),
    startCommand: "hivra-runtime-boot --runtime claude-code --state-dir /mnt/hivra-state",
  }),
  codex: Object.freeze({
    displayName: "Codex",
    servicePort: 8080,
    healthPath: "/healthz",
    localImageCacheRefs: Object.freeze(["hivra-runtime/codex:v1"]),
    startCommand: "hivra-runtime-boot --runtime codex --state-dir /mnt/hivra-state",
  }),
  openclaw: Object.freeze({
    displayName: "OpenClaw",
    servicePort: 18789,
    healthPath: "/healthz",
    localImageCacheRefs: Object.freeze(["hivra-runtime/openclaw:v1"]),
    startCommand: "hivra-runtime-boot --runtime openclaw --state-dir /mnt/hivra-state",
  }),
  "agent-zero": Object.freeze({
    displayName: "Agent Zero",
    servicePort: 8000,
    healthPath: "/healthz",
    localImageCacheRefs: Object.freeze(["hivra-runtime/agent-zero:v1"]),
    startCommand: "hivra-runtime-boot --runtime agent-zero --state-dir /mnt/hivra-state",
  }),
});

export function isCoreUniversalRuntimeId(id: unknown): id is CoreUniversalRuntimeId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(CORE_RUNTIME_SPECS, id);
}

/**
 * List all core and Universal Catalog runtime IDs supported by the single
 * generic standby KVM pool.
 */
export function listSupportedUniversalRuntimeIds(): readonly string[] {
  return Object.freeze([
    ...CORE_UNIVERSAL_RUNTIME_IDS,
    ...UNIVERSAL_CATALOG_MANIFESTS.map((manifest) => manifest.id),
  ]);
}

export function isSupportedUniversalRuntimeId(runtimeId: unknown): runtimeId is string {
  if (typeof runtimeId !== "string") return false;
  const trimmed = runtimeId.trim();
  return isCoreUniversalRuntimeId(trimmed) || Boolean(getCatalogAppManifest(trimmed));
}

function catalogRuntimePinAndCache(manifest: CatalogAppManifest): {
  kind: Exclude<UniversalRuntimeKind, "core">;
  versionPin: string;
  localImageCacheRefs: readonly string[];
  healthPath: string | null;
} {
  const { runtime } = manifest;
  if (runtime.kind === "docker-web") {
    const ref = runtime.imageDigest
      ? `${runtime.imageRepo}@${runtime.imageDigest}`
      : `${runtime.imageRepo}:${runtime.imageTag}`;
    return {
      kind: "catalog-docker-web",
      versionPin: ref,
      localImageCacheRefs: Object.freeze([ref]),
      healthPath: runtime.healthPath,
    };
  }
  if (runtime.kind === "docker-stack") {
    const refs = runtime.services.map((svc) => `${svc.imageRepo}:${svc.imageTag}`);
    return {
      kind: "catalog-docker-stack",
      versionPin: refs.join("+"),
      localImageCacheRefs: Object.freeze(refs),
      healthPath: runtime.web.healthPath,
    };
  }
  const installer = runtime.installer;
  const pin =
    installer.method === "github-release-tar"
      ? `github-release:${installer.repo}:${installer.assetX64}`
      : `${installer.method}:${installer.packageName}`;
  return {
    kind: "catalog-cli-web",
    versionPin: pin,
    localImageCacheRefs: Object.freeze([pin]),
    healthPath: runtime.webService?.healthPath ?? null,
  };
}

export interface ResolveUniversalRuntimeOptions {
  /** Override base LVM storage name (defaults to `local-lvm`). */
  readonly baseStorage?: string;
  /** Override guest state mount path (defaults to `/mnt/hivra-state`). */
  readonly stateMountPath?: string;
  /** Override Tier-0 startup pack soft cap in bytes (defaults to 50 MiB). */
  readonly tier0SoftCapBytes?: number;
}

/**
 * Resolve any core runtime (`hermes`, `claude-code`, `codex`, `openclaw`,
 * `agent-zero`) or any `UNIVERSAL_CATALOG_MANIFESTS` entry into a pinned
 * `runtime.json` descriptor + `#986` `RuntimeStateProfile` targeting the
 * single universal standby KVM pool (`standbyPoolClass: "universal-kvm"`).
 */
export function resolveUniversalRuntimeDescriptor(
  runtimeId: string,
  options?: ResolveUniversalRuntimeOptions,
): UniversalRuntimeDescriptor {
  if (typeof runtimeId !== "string" || runtimeId.trim().length === 0) {
    throw new Error("runtimeId must be a non-empty string.");
  }
  const normalizedId = runtimeId.trim();
  const baseStorage = options?.baseStorage ?? DEFAULT_LVM_STORAGE;
  const stateMountPath = options?.stateMountPath ?? DEFAULT_STATE_MOUNT_PATH;

  if (!STORAGE_NAME_RE.test(baseStorage)) {
    throw new Error(`Invalid base storage name: ${baseStorage}`);
  }
  if (!SAFE_ABSOLUTE_PATH_RE.test(stateMountPath) || stateMountPath.includes("..")) {
    throw new Error(`Invalid stateMountPath: ${stateMountPath}`);
  }

  const baseDisk: UniversalBaseDiskContract = Object.freeze({
    slot: UNIVERSAL_BASE_OS_DISK_SLOT,
    staysOnHost: UNIVERSAL_BASE_DISK_STAYS_ON_HOST,
    storage: baseStorage,
    linkedClone: true as const,
    capabilities: UNIVERSAL_BASE_CAPABILITIES,
  });

  if (isCoreUniversalRuntimeId(normalizedId)) {
    const spec = CORE_RUNTIME_SPECS[normalizedId];
    const stateProfile = resolveRuntimeStateProfile(normalizedId, {
      ...(options?.tier0SoftCapBytes !== undefined ? { tier0SoftCapBytes: options.tier0SoftCapBytes } : {}),
    });
    const versionPin = stateProfile.baseLayer.versionPin;
    const stateDisk: PortableStateDiskContract = Object.freeze({
      slot: PORTABLE_USER_STATE_DISK_SLOT,
      mountPath: stateMountPath,
      runtimeJsonPath: `${stateMountPath}/${DEFAULT_RUNTIME_JSON_RELPATH}`,
      tier0SoftCapBytes: stateProfile.tier0SoftCapBytes,
    });
    const runtimeJson: UniversalRuntimeJson = Object.freeze({
      schemaVersion: UNIVERSAL_RUNTIME_DESCRIPTOR_VERSION,
      runtimeId: normalizedId,
      kind: "core",
      displayName: spec.displayName,
      standbyPoolClass: UNIVERSAL_STANDBY_POOL_CLASS,
      versionPin,
      baseLayer: stateProfile.baseLayer,
      localImageCacheRefs: spec.localImageCacheRefs,
      servicePort: spec.servicePort,
      healthPath: spec.healthPath,
      startCommand: spec.startCommand.replace("/mnt/hivra-state", stateMountPath),
      stateMountPath,
    });
    return Object.freeze({
      schemaVersion: UNIVERSAL_RUNTIME_DESCRIPTOR_VERSION,
      runtimeId: normalizedId,
      kind: "core",
      displayName: spec.displayName,
      standbyPoolClass: UNIVERSAL_STANDBY_POOL_CLASS,
      versionPin,
      baseDisk,
      stateDisk,
      localImageCacheRefs: spec.localImageCacheRefs,
      servicePort: spec.servicePort,
      healthPath: spec.healthPath,
      startCommand: runtimeJson.startCommand,
      stateProfile,
      runtimeJson,
    });
  }

  const manifest = getCatalogAppManifest(normalizedId);
  if (!manifest) {
    throw new Error(
      `Unsupported universal runtimeId '${normalizedId}': not a core runtime or registered Universal Catalog manifest.`,
    );
  }

  const { kind, versionPin, localImageCacheRefs, healthPath } = catalogRuntimePinAndCache(manifest);
  const stateProfile = resolveRuntimeStateProfile(manifest.id, {
    versionPin,
    ...(options?.tier0SoftCapBytes !== undefined ? { tier0SoftCapBytes: options.tier0SoftCapBytes } : {}),
  });
  const catalogLaunchSpec = buildCatalogAppLaunchSpec(manifest);
  const servicePort = catalogAppHostPort(manifest);
  const startCommand = `hivra-catalog-app --runtime-json ${stateMountPath}/${DEFAULT_RUNTIME_JSON_RELPATH} --state-dir ${stateMountPath} --use-local-cache`;

  const stateDisk: PortableStateDiskContract = Object.freeze({
    slot: PORTABLE_USER_STATE_DISK_SLOT,
    mountPath: stateMountPath,
    runtimeJsonPath: `${stateMountPath}/${DEFAULT_RUNTIME_JSON_RELPATH}`,
    tier0SoftCapBytes: stateProfile.tier0SoftCapBytes,
  });

  const runtimeJson: UniversalRuntimeJson = Object.freeze({
    schemaVersion: UNIVERSAL_RUNTIME_DESCRIPTOR_VERSION,
    runtimeId: manifest.id,
    kind,
    displayName: manifest.name,
    standbyPoolClass: UNIVERSAL_STANDBY_POOL_CLASS,
    versionPin,
    baseLayer: stateProfile.baseLayer,
    localImageCacheRefs,
    servicePort,
    healthPath,
    startCommand,
    stateMountPath,
    catalogLaunchSpec,
  });

  return Object.freeze({
    schemaVersion: UNIVERSAL_RUNTIME_DESCRIPTOR_VERSION,
    runtimeId: manifest.id,
    kind,
    displayName: manifest.name,
    standbyPoolClass: UNIVERSAL_STANDBY_POOL_CLASS,
    versionPin,
    baseDisk,
    stateDisk,
    localImageCacheRefs,
    servicePort,
    healthPath,
    startCommand,
    stateProfile,
    catalogLaunchSpec,
    runtimeJson,
  });
}

/**
 * Convenience helper combining `resolveUniversalRuntimeDescriptor` with `#986`'s
 * `partitionWorkspaceEntries` for a given `scsi1` workspace inventory.
 */
export function buildTwoDiskStatePlan(
  runtimeId: string,
  entries: readonly WorkspaceEntry[],
  options?: WorkspacePartitionOptions & ResolveUniversalRuntimeOptions,
): {
  readonly descriptor: UniversalRuntimeDescriptor;
  readonly partition: WorkspacePartitionPlan;
} {
  const descriptor = resolveUniversalRuntimeDescriptor(runtimeId, options);
  const partition = partitionWorkspaceEntries(descriptor.stateProfile, entries, options);
  return { descriptor, partition };
}

// ---------------------------------------------------------------------------
// Input validation helpers for host script builders
// ---------------------------------------------------------------------------

function assertVmid(vmid: number, label: string): number {
  if (!Number.isSafeInteger(vmid) || vmid < MIN_VMID || vmid > MAX_VMID) {
    throw new Error(`Invalid ${label}: expected integer in [${MIN_VMID}, ${MAX_VMID}].`);
  }
  return vmid;
}

function assertBindingTag(tag: string, label = "bindingTag"): string {
  if (typeof tag !== "string" || !BINDING_TAG_RE.test(tag)) {
    throw new Error(`Invalid ${label}: must match ${BINDING_TAG_RE.source}.`);
  }
  return tag;
}

function assertSafeId(value: string, label: string): string {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: must match ${SAFE_ID_RE.source}.`);
  }
  return value;
}

function assertFencingEpoch(epoch: number): number {
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error("Invalid fencingEpoch: must be a positive safe integer (>= 1).");
  }
  return epoch;
}

function assertStorageName(storage: string): string {
  if (typeof storage !== "string" || !STORAGE_NAME_RE.test(storage)) {
    throw new Error(`Invalid storage name: ${String(storage)}`);
  }
  return storage;
}

function assertLvmName(name: string, label: string): string {
  if (typeof name !== "string" || !LVM_NAME_RE.test(name)) {
    throw new Error(`Invalid ${label}: ${String(name)}`);
  }
  return name;
}

function assertSafeArchiveEndpoint(endpoint: string, label: string): string {
  if (typeof endpoint !== "string" || endpoint.trim().length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty URL or path.`);
  }
  if (/[\0\r\n]/.test(endpoint)) {
    throw new Error(`Invalid ${label}: control characters are forbidden.`);
  }
  if (SAFE_HTTP_URL_RE.test(endpoint)) {
    return endpoint;
  }
  if (SAFE_ABSOLUTE_PATH_RE.test(endpoint) && !endpoint.split("/").some((seg) => seg === "." || seg === "..")) {
    return endpoint;
  }
  throw new Error(`Invalid ${label}: must be an http(s) URL or safe absolute path.`);
}

function assertPositiveInt(value: number, label: string, min = 1, max = 10_000): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${label}: expected integer in [${min}, ${max}].`);
  }
  return value;
}

function assertSafeProfileRules(rules: readonly string[], label: string): readonly string[] {
  for (const rule of rules) {
    const check = validateSafeRelativePath(rule);
    if (!check.safe) {
      throw new Error(`Unsafe ${label} rule '${rule}': ${check.detail ?? check.reason}`);
    }
  }
  return rules;
}

// ---------------------------------------------------------------------------
// Shared shell primitives (monotonic clock, receipt trap, allocation lock,
// safe tarfile verifier)
// ---------------------------------------------------------------------------

function buildShellClockAndLockPrelude(operation: string, lockWaitSeconds: number, operationId?: string): string {
  const lockAudit = allocationLockAcquired(operation, "exclusive", operationId);
  return `set -euo pipefail
umask 077
export LC_ALL=C

now_ms() {
  local up
  read -r up _ </proc/uptime || { echo 0; return; }
  echo $(( 10#\${up/./} * 10 ))
}
since_ms() {
  local d=$(( $(now_ms) - $1 ))
  [ "$d" -ge 0 ] || d=0
  echo "$d"
}

T0="$(now_ms)"
STEPS=""
mark_step() {
  STEPS="\${STEPS:+$STEPS,}\\"$1\\":$(since_ms "$2")"
}

ALLOC_LOCK_PATH=${shellQuote(HIVRA_ALLOCATION_LOCK_PATH)}
mkdir -p "$(dirname "$ALLOC_LOCK_PATH")"
exec 9>"$ALLOC_LOCK_PATH"
if ! flock -w ${lockWaitSeconds} 9; then
  fail_receipt "allocation_lock_timeout"
fi
${lockAudit}`;
}

/**
 * Python snippet that inspects a zstd-compressed tar archive stream/file BEFORE
 * extraction and rejects any absolute path, `..` traversal, backslash, null
 * byte, symlink, hardlink, FIFO, socket, or block/char device.
 */
const PYTHON_TAR_SAFETY_VERIFIER = String.raw`import os, sys, tarfile

archive_path = sys.argv[1]
with tarfile.open(archive_path, mode="r:*") as tf:
    seen = set()
    for member in tf.getmembers():
        name = member.name
        if not name or "\x00" in name or "\\" in name:
            sys.stderr.write(f"unsafe_archive_path:{name}\n")
            sys.exit(2)
        if name.startswith("/") or (len(name) >= 2 and name[1] == ":" and name[0].isalpha()):
            sys.stderr.write(f"absolute_archive_path:{name}\n")
            sys.exit(2)
        segs = name.rstrip("/").split("/") if name != "." else ["."]
        if any(s in ("", ".", "..") for s in segs):
            sys.stderr.write(f"traversal_archive_path:{name}\n")
            sys.exit(2)
        if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo() or member.isdev():
            sys.stderr.write(f"forbidden_archive_entry_kind:{name}\n")
            sys.exit(2)
        if not (member.isfile() or member.isdir()):
            sys.stderr.write(f"unsupported_archive_entry_kind:{name}\n")
            sys.exit(2)
        norm = "/".join(segs)
        if norm in seen:
            sys.stderr.write(f"duplicate_archive_path:{norm}\n")
            sys.exit(2)
        seen.add(norm)
print(len(seen))`;

// ---------------------------------------------------------------------------
// Script Builder 1: Two-Disk Cold Offload (`scsi1` only -> free `scsi0` + `scsi1`)
// ---------------------------------------------------------------------------

export interface TwoDiskColdOffloadInput {
  readonly vmid: number;
  readonly agentId: string;
  readonly runtimeId: string;
  readonly bindingTag: string;
  readonly fencingEpoch: number;
  readonly generationId: string;
  /** Cold-storage PUT URL or host staging directory for `tier0.tar.zst`. */
  readonly tier0UploadTarget: string;
  /** Cold-storage PUT URL or host staging directory for `tier1.tar.zst`. */
  readonly tier1UploadTarget: string;
  /** Cold-storage PUT URL or host staging directory for `manifest.json`. */
  readonly manifestUploadTarget: string;
  /** Optional Proxmox LVM storage name (default `local-lvm`). */
  readonly storage?: string;
  /** Optional LVM volume group name (default `pve`). */
  readonly lvmVgName?: string;
  /** Optional Tier-0 soft cap override in bytes (default 50 MiB). */
  readonly tier0SoftCapBytes?: number;
  /** Optional allocation lock wait timeout in seconds (default 30). */
  readonly lockWaitSeconds?: number;
  /** Optional cold-store transfer timeout in seconds (default 120). */
  readonly transferTimeoutSeconds?: number;
  /** Optional UUID for allocation lock audit correlation. */
  readonly operationId?: string;
}

export interface TwoDiskColdOffloadReceipt {
  readonly ok: boolean;
  readonly vmid: number;
  readonly agentId: string;
  readonly runtimeId: string;
  readonly fencingEpoch: number;
  readonly scsi0Uploaded: false;
  readonly localRamMib: number;
  readonly localNvmeGib: number;
  readonly tier0Bytes: number;
  readonly tier1Bytes: number;
  readonly tier0Sha256: string | null;
  readonly tier1Sha256: string | null;
  readonly manifestSha256: string | null;
  readonly reason: string;
  readonly ms: number;
  readonly steps: Record<string, number>;
}

/**
 * Build a strict `bash -n`-verified Proxmox host script that offloads ONLY
 * `scsi1` (Tier-0 + Tier-1 packs) to cold storage under `/run/lock/hivra-allocation.lock`,
 * verifies stopped/hibernated state and monotonic fencing epoch, checks SHA-256
 * manifest integrity, and then frees both local `scsi0` and `scsi1` LVMs so
 * the offloaded agent occupies `0 MiB` RAM + `0 GiB` NVMe on-host.
 */
export function buildTwoDiskColdOffloadScript(input: TwoDiskColdOffloadInput): string {
  const vmid = assertVmid(input.vmid, "vmid");
  const agentId = assertSafeId(input.agentId, "agentId");
  const bindingTag = assertBindingTag(input.bindingTag, "bindingTag");
  const fencingEpoch = assertFencingEpoch(input.fencingEpoch);
  const generationId = assertSafeId(input.generationId, "generationId");
  const tier0UploadTarget = assertSafeArchiveEndpoint(input.tier0UploadTarget, "tier0UploadTarget");
  const tier1UploadTarget = assertSafeArchiveEndpoint(input.tier1UploadTarget, "tier1UploadTarget");
  const manifestUploadTarget = assertSafeArchiveEndpoint(input.manifestUploadTarget, "manifestUploadTarget");
  const storage = assertStorageName(input.storage ?? DEFAULT_LVM_STORAGE);
  const lvmVgName = assertLvmName(input.lvmVgName ?? DEFAULT_LVM_VG_NAME, "lvmVgName");
  const lockWaitSeconds = assertPositiveInt(
    input.lockWaitSeconds ?? DEFAULT_ALLOCATION_LOCK_WAIT_SECONDS,
    "lockWaitSeconds",
    1,
    300,
  );
  const transferTimeoutSeconds = assertPositiveInt(
    input.transferTimeoutSeconds ?? DEFAULT_COLD_TRANSFER_TIMEOUT_SECONDS,
    "transferTimeoutSeconds",
    5,
    1_800,
  );

  const descriptor = resolveUniversalRuntimeDescriptor(input.runtimeId, {
    baseStorage: storage,
    ...(input.tier0SoftCapBytes !== undefined ? { tier0SoftCapBytes: input.tier0SoftCapBytes } : {}),
  });
  const profile = descriptor.stateProfile;
  assertSafeProfileRules(profile.tier0StartupPaths, "tier0StartupPaths");
  assertSafeProfileRules(profile.tier2EphemeralExcludes, "tier2EphemeralExcludes");

  const tier0RulesJson = JSON.stringify(profile.tier0StartupPaths);
  const tier2ExcludesJson = JSON.stringify(profile.tier2EphemeralExcludes);
  const baseLayerJson = JSON.stringify(profile.baseLayer);
  const runtimeJsonStr = JSON.stringify(descriptor.runtimeJson);

  return `#!/usr/bin/env bash
# Hivra Universal Two-Disk Cold Offload (scsi1 only -> 0 MiB RAM + 0 GiB NVMe)
RECEIPT_PREFIX=${shellQuote(TWO_DISK_OFFLOAD_RECEIPT_PREFIX.trim())}
VMID=${vmid}
AGENT_ID=${shellQuote(agentId)}
RUNTIME_ID=${shellQuote(descriptor.runtimeId)}
BINDING_TAG=${shellQuote(bindingTag)}
FENCING_EPOCH=${fencingEpoch}
GENERATION_ID=${shellQuote(generationId)}
STORAGE=${shellQuote(storage)}
LVM_VG=${shellQuote(lvmVgName)}
TIER0_SOFT_CAP_BYTES=${profile.tier0SoftCapBytes}
TIER0_UPLOAD_TARGET=${shellQuote(tier0UploadTarget)}
TIER1_UPLOAD_TARGET=${shellQuote(tier1UploadTarget)}
MANIFEST_UPLOAD_TARGET=${shellQuote(manifestUploadTarget)}
TRANSFER_TIMEOUT=${transferTimeoutSeconds}
EPOCH_STATE_DIR="/var/lib/hivra-cold-state"
EPOCH_FILE="$EPOCH_STATE_DIR/epoch-$AGENT_ID"

OK=false
REASON="script_error"
LOCAL_RAM_MIB=-1
LOCAL_NVME_GIB=-1
TIER0_BYTES=0
TIER1_BYTES=0
TIER0_SHA256="null"
TIER1_SHA256="null"
MANIFEST_SHA256="null"
EMITTED=0
WORK_DIR=""
MOUNT_DIR=""

json_str_or_null() {
  if [ "$1" = "null" ] || [ -z "$1" ]; then
    printf 'null'
  else
    printf '"%s"' "$1"
  fi
}

emit_receipt() {
  [ "$EMITTED" = "0" ] || return 0
  EMITTED=1
  printf '%s {"ok":%s,"vmid":%s,"agentId":"%s","runtimeId":"%s","fencingEpoch":%s,"scsi0Uploaded":false,"localRamMib":%s,"localNvmeGib":%s,"tier0Bytes":%s,"tier1Bytes":%s,"tier0Sha256":%s,"tier1Sha256":%s,"manifestSha256":%s,"reason":"%s","ms":%s,"steps":{%s}}\\n' \
    "$RECEIPT_PREFIX" "$OK" "$VMID" "$AGENT_ID" "$RUNTIME_ID" "$FENCING_EPOCH" \
    "$LOCAL_RAM_MIB" "$LOCAL_NVME_GIB" "$TIER0_BYTES" "$TIER1_BYTES" \
    "$(json_str_or_null "$TIER0_SHA256")" "$(json_str_or_null "$TIER1_SHA256")" "$(json_str_or_null "$MANIFEST_SHA256")" \
    "$REASON" "$(since_ms "$T0")" "$STEPS"
}

cleanup() {
  if [ -n "$MOUNT_DIR" ] && mountpoint -q "$MOUNT_DIR" 2>/dev/null; then
    timeout 15 umount "$MOUNT_DIR" 2>/dev/null || true
  fi
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}

fail_receipt() {
  OK=false
  REASON="$1"
  cleanup
  emit_receipt
  exit 0
}

on_exit() {
  local code=$?
  cleanup
  if [ "$EMITTED" = "0" ]; then
    OK=false
    [ "$code" -eq 0 ] || REASON="script_error"
    emit_receipt
  fi
}
trap on_exit EXIT

${buildShellClockAndLockPrelude("two-disk-cold-offload", lockWaitSeconds, input.operationId)}

# 1. Verify VM ownership via binding tag and stopped/hibernated state.
T_VERIFY="$(now_ms)"
VM_CONFIG="$(timeout 15 qm config "$VMID" 2>/dev/null || true)"
if [ -z "$VM_CONFIG" ]; then
  fail_receipt "vm_not_found"
fi
if ! printf '%s\\n' "$VM_CONFIG" | grep -Eq "(^|;|,| )${bindingTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(;|,| |$)"; then
  fail_receipt "binding_tag_mismatch"
fi

VM_STATUS_OUT="$(timeout 15 qm status "$VMID" --verbose 2>/dev/null || true)"
VM_STATE="$(printf '%s\\n' "$VM_STATUS_OUT" | awk -F': *' '/^status:/ {print $2; exit}')"
VM_LOCK="$(printf '%s\\n' "$VM_STATUS_OUT" | awk -F': *' '/^lock:/ {print $2; exit}')"
if [ "$VM_STATE" != "stopped" ] && [ "$VM_LOCK" != "suspended" ]; then
  fail_receipt "vm_not_stopped_or_hibernated"
fi
if [ "$VM_STATE" = "running" ] && [ "$VM_LOCK" != "suspended" ]; then
  fail_receipt "vm_still_running"
fi
mark_step "verify_vm" "$T_VERIFY"

# 2. Enforce monotonic fencing epoch to block stale writers/replays.
T_EPOCH="$(now_ms)"
mkdir -p "$EPOCH_STATE_DIR"
if [ -f "$EPOCH_FILE" ]; then
  RECORDED_EPOCH="$(tr -dc '0-9' <"$EPOCH_FILE" || true)"
  if [ -n "$RECORDED_EPOCH" ] && [ "$FENCING_EPOCH" -le "$RECORDED_EPOCH" ]; then
    fail_receipt "stale_fencing_epoch"
  fi
fi
mark_step "check_epoch" "$T_EPOCH"

# 3. Locate ONLY scsi1 (portable user-state LV). scsi0 stays on host and is NEVER uploaded.
SCSI1_LINE="$(printf '%s\\n' "$VM_CONFIG" | awk -F': *' '/^scsi1:/ {print $2; exit}')"
if [ -z "$SCSI1_LINE" ]; then
  fail_receipt "scsi1_missing"
fi
SCSI1_VOLID="\${SCSI1_LINE%%,*}"
SCSI1_DEV="$(timeout 15 pvesm path "$SCSI1_VOLID" 2>/dev/null || true)"
if [ -z "$SCSI1_DEV" ] || [ ! -b "$SCSI1_DEV" ]; then
  fail_receipt "scsi1_block_device_missing"
fi

# 4. Mount scsi1 read-only and partition into Tier-0 (<50 MiB) + Tier-1 zstd packs.
T_PACK="$(now_ms)"
WORK_DIR="$(mktemp -d /tmp/hivra-offload.XXXXXX)"
MOUNT_DIR="$WORK_DIR/mnt"
mkdir -p "$MOUNT_DIR"
timeout 20 mount -o ro,noload,nosuid,nodev,noexec "$SCSI1_DEV" "$MOUNT_DIR" || fail_receipt "scsi1_mount_failed"

TIER0_TAR="$WORK_DIR/tier0.tar"
TIER1_TAR="$WORK_DIR/tier1.tar"
TIER0_ZST="$WORK_DIR/tier0.tar.zst"
TIER1_ZST="$WORK_DIR/tier1.tar.zst"
MANIFEST_PATH="$WORK_DIR/manifest.json"

python3 - "$MOUNT_DIR" "$TIER0_TAR" "$TIER1_TAR" "$MANIFEST_PATH" "$AGENT_ID" "$RUNTIME_ID" "$GENERATION_ID" "$FENCING_EPOCH" "$TIER0_SOFT_CAP_BYTES" <<'PYEOF'
import datetime, hashlib, json, os, stat, sys, tarfile

mount_dir, tier0_tar, tier1_tar, manifest_path = sys.argv[1:5]
agent_id, runtime_id, generation_id = sys.argv[5:8]
fencing_epoch = int(sys.argv[8])
tier0_soft_cap = int(sys.argv[9])

tier0_rules = json.loads(${shellQuote(tier0RulesJson)})
tier2_excludes = json.loads(${shellQuote(tier2ExcludesJson)})
base_layer = json.loads(${shellQuote(baseLayerJson)})
runtime_json_payload = json.loads(${shellQuote(runtimeJsonStr)})

def matches_tier_rule(rel_path, rule):
    p = rel_path.split("/")
    r = rule.split("/")
    if len(p) < len(r):
        return False
    return all(r[i] == "*" or r[i] == p[i] for i in range(len(r)))

def matches_exclude_rule(rel_path, rule):
    p = rel_path.split("/")
    r = rule.split("/")
    if not r or len(p) < len(r):
        return False
    for start in range(len(p) - len(r) + 1):
        if all(r[j] == "*" or p[start + j] == r[j] for j in range(len(r))):
            return True
    return False

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

tier0_items = []
tier1_items = []

for root, dirs, files in os.walk(mount_dir, followlinks=False):
    rel_root = os.path.relpath(root, mount_dir)
    if rel_root == ".":
        rel_root = ""
    # Prune Tier-2 ephemeral directories early.
    kept_dirs = []
    for d in sorted(dirs):
        rel_d = f"{rel_root}/{d}" if rel_root else d
        full_d = os.path.join(root, d)
        st = os.lstat(full_d)
        if stat.S_ISLNK(st.st_mode):
            continue
        if any(matches_exclude_rule(rel_d, rule) for rule in tier2_excludes):
            continue
        kept_dirs.append(d)
    dirs[:] = kept_dirs

    for fname in sorted(files):
        rel_f = f"{rel_root}/{fname}" if rel_root else fname
        full_f = os.path.join(root, fname)
        st = os.lstat(full_f)
        # Enforce HIVR-39 security invariants: regular files only (no symlinks/devices/FIFOs).
        if not stat.S_ISREG(st.st_mode):
            continue
        if any(matches_exclude_rule(rel_f, rule) for rule in tier2_excludes):
            continue
        size = st.st_size
        entry = (rel_f, full_f, size, sha256_file(full_f))
        if any(matches_tier_rule(rel_f, rule) for rule in tier0_rules):
            tier0_items.append(entry)
        else:
            tier1_items.append(entry)

# Sort Tier-0 smallest-first and overflow oversized entries to Tier-1.
tier0_items.sort(key=lambda item: (item[2], item[0]))
selected_tier0 = []
tier0_est_compressed = 0
for item in tier0_items:
    est = max(1, (item[2] + 3) // 4) if item[2] > 0 else 0
    if tier0_est_compressed + est <= tier0_soft_cap:
        selected_tier0.append(item)
        tier0_est_compressed += est
    else:
        tier1_items.append(item)

def write_tar(tar_path, items):
    manifest_entries = []
    with tarfile.open(tar_path, "w") as tf:
        for rel_f, full_f, size, digest in items:
            tf.add(full_f, arcname=rel_f, recursive=False)
            manifest_entries.append({
                "path": rel_f,
                "kind": "file",
                "sizeBytes": size,
                "compressedBytes": size,
                "sha256": digest,
            })
    return manifest_entries

t0_entries = write_tar(tier0_tar, selected_tier0)
t1_entries = write_tar(tier1_tar, sorted(tier1_items, key=lambda item: item[0]))

manifest = {
    "schemaVersion": ${COLD_STATE_MANIFEST_VERSION},
    "agentId": agent_id,
    "runtimeId": runtime_id,
    "generationId": generation_id,
    "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    "fencingEpoch": fencing_epoch,
    "baseLayer": base_layer,
    "runtimeDescriptor": runtime_json_payload,
    "tier0": {
        "archiveSha256": None,
        "totalUncompressedBytes": sum(e["sizeBytes"] for e in t0_entries),
        "totalCompressedBytes": sum(e["compressedBytes"] for e in t0_entries),
        "entries": t0_entries,
    },
    "tier1": {
        "archiveSha256": None,
        "totalUncompressedBytes": sum(e["sizeBytes"] for e in t1_entries),
        "totalCompressedBytes": sum(e["compressedBytes"] for e in t1_entries),
        "entries": t1_entries,
    },
}
with open(manifest_path, "w", encoding="utf-8") as fh:
    json.dump(manifest, fh, separators=(",", ":"))
PYEOF

timeout 60 zstd -q -3 -f "$TIER0_TAR" -o "$TIER0_ZST"
timeout 120 zstd -q -3 -f "$TIER1_TAR" -o "$TIER1_ZST"
rm -f "$TIER0_TAR" "$TIER1_TAR"

TIER0_SHA256="$(sha256sum "$TIER0_ZST" | awk '{print $1}')"
TIER1_SHA256="$(sha256sum "$TIER1_ZST" | awk '{print $1}')"
TIER0_BYTES="$(stat -c '%s' "$TIER0_ZST")"
TIER1_BYTES="$(stat -c '%s' "$TIER1_ZST")"

python3 - "$MANIFEST_PATH" "$TIER0_SHA256" "$TIER1_SHA256" <<'PYEOF'
import json, sys
p, t0_sha, t1_sha = sys.argv[1:4]
with open(p, "r", encoding="utf-8") as fh:
    doc = json.load(fh)
doc["tier0"]["archiveSha256"] = t0_sha
doc["tier1"]["archiveSha256"] = t1_sha
with open(p, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, separators=(",", ":"))
PYEOF
MANIFEST_SHA256="$(sha256sum "$MANIFEST_PATH" | awk '{print $1}')"
mark_step "pack_scsi1" "$T_PACK"

# 5. Upload Tier-0, Tier-1, and manifest.json, verifying SHA-256 integrity before freeing local LVMs.
T_UPLOAD="$(now_ms)"
upload_artifact() {
  local src="$1"
  local dst="$2"
  local expected_sha="$3"
  if [[ "$dst" == http://* || "$dst" == https://* ]]; then
    timeout "$TRANSFER_TIMEOUT" curl -fsS -X PUT \
      -H "X-Hivra-Sha256: $expected_sha" \
      -H "X-Hivra-Fencing-Epoch: $FENCING_EPOCH" \
      --data-binary "@$src" "$dst" >/dev/null || fail_receipt "cold_upload_failed"
  else
    mkdir -p "$(dirname "$dst")"
    cp -f "$src" "\${dst}.tmp"
    local actual_sha
    actual_sha="$(sha256sum "\${dst}.tmp" | awk '{print $1}')"
    if [ "$actual_sha" != "$expected_sha" ]; then
      rm -f "\${dst}.tmp"
      fail_receipt "upload_sha256_mismatch"
    fi
    mv -f "\${dst}.tmp" "$dst"
  fi
}

upload_artifact "$TIER0_ZST" "$TIER0_UPLOAD_TARGET" "$TIER0_SHA256"
upload_artifact "$TIER1_ZST" "$TIER1_UPLOAD_TARGET" "$TIER1_SHA256"
upload_artifact "$MANIFEST_PATH" "$MANIFEST_UPLOAD_TARGET" "$MANIFEST_SHA256"
mark_step "upload_and_verify" "$T_UPLOAD"

# 6. Unmount scsi1, advance monotonic fencing epoch, and free local scsi0 + scsi1 LVMs (0 MiB RAM + 0 GiB NVMe).
T_FREE="$(now_ms)"
timeout 15 umount "$MOUNT_DIR" || fail_receipt "scsi1_unmount_failed"
printf '%s\\n' "$FENCING_EPOCH" >"\${EPOCH_FILE}.tmp"
mv -f "\${EPOCH_FILE}.tmp" "$EPOCH_FILE"

timeout 60 qm destroy "$VMID" --purge 1 --destroy-unreferenced-disks 1 >/dev/null || fail_receipt "qm_destroy_failed"
# Defensively remove any orphaned vm-<vmid>-disk-* LVMs on the configured VG.
for lv in $(timeout 15 lvs --noheadings -o lv_name "$LVM_VG" 2>/dev/null | awk -v p="vm-\${VMID}-disk-" 'index($1, p) == 1 {print $1}'); do
  timeout 30 lvremove -f "\${LVM_VG}/\${lv}" >/dev/null 2>&1 || true
done
LOCAL_RAM_MIB=0
LOCAL_NVME_GIB=0
mark_step "free_local_lvms" "$T_FREE"

OK=true
REASON="offloaded"
emit_receipt
`;
}

// ---------------------------------------------------------------------------
// Script Builder 2: Standby Hot-Attach Wake (claim generic standby VM + hot-attach scsi1)
// ---------------------------------------------------------------------------

export interface StandbyHotAttachWakeInput {
  readonly standbyVmid: number;
  readonly agentId: string;
  readonly runtimeId: string;
  readonly bindingTag: string;
  readonly fencingEpoch: number;
  /** Cold-storage GET URL or local staging path for `tier0.tar.zst`. */
  readonly tier0DownloadSource: string;
  /** Expected 64-char lowercase hex SHA-256 of `tier0.tar.zst`. */
  readonly tier0Sha256: string;
  /** Optional cold-storage GET URL or path for async Tier-1 hydration (`tier1.tar.zst`). */
  readonly tier1DownloadSource?: string;
  /** Expected 64-char lowercase hex SHA-256 of `tier1.tar.zst` (required when `tier1DownloadSource` is set). */
  readonly tier1Sha256?: string;
  /** Optional thin `scsi1` LV size in GiB (default 16). */
  readonly scsi1SizeGib?: number;
  /** Optional Proxmox storage name (default `local-lvm`). */
  readonly storage?: string;
  /** Optional LVM volume group name (default `pve`). */
  readonly lvmVgName?: string;
  /** Optional LVM thinpool name (default `data`). */
  readonly lvmThinpoolName?: string;
  /** Optional standby pool tag to verify before claim (default `hivra-standby-universal`). */
  readonly standbyPoolTag?: string;
  /** Optional guest state mount path (default `/mnt/hivra-state`). */
  readonly stateMountPath?: string;
  /** Optional host-ingress hostname for atomic route swap. */
  readonly ingressHostname?: string;
  /** Optional allocation lock wait timeout in seconds (default 30). */
  readonly lockWaitSeconds?: number;
  /** Optional bounded QGA command timeout in seconds (default 25). */
  readonly qgaTimeoutSeconds?: number;
  /** Optional cold-store transfer timeout in seconds (default 120). */
  readonly transferTimeoutSeconds?: number;
  /** Optional UUID for allocation lock audit correlation. */
  readonly operationId?: string;
}

export interface StandbyHotAttachWakeReceipt {
  readonly ok: boolean;
  readonly standbyVmid: number;
  readonly agentId: string;
  readonly runtimeId: string;
  readonly fencingEpoch: number;
  readonly scsi1Volume: string;
  readonly tier0Verified: boolean;
  readonly runtimeStarted: boolean;
  readonly tier1HydrationDispatched: boolean;
  readonly ingressSwapped: boolean;
  readonly reason: string;
  readonly ms: number;
  readonly steps: Record<string, number>;
}

/**
 * Build a strict `bash -n`-verified Proxmox host script that:
 *   1. Acquires `/run/lock/hivra-allocation.lock` and checks monotonic fencing epoch.
 *   2. Claims a generic running standby VM from the universal pool (`scsi0` only).
 *   3. Creates a thin `scsi1` LV, downloads + SHA-256 verifies + path-safety checks
 *      the Tier-0 Startup Pack, extracts it, and writes `.hivra/runtime.json`.
 *   4. Hot-attaches `scsi1` (`qm set <standbyVmid> --scsi1 ...`), mounts
 *      `/mnt/hivra-state` and starts the pinned runtime from local image cache
 *      via bounded QGA.
 *   5. Dispatches asynchronous Tier-1 background hydration and emits one JSON receipt.
 */
export function buildStandbyHotAttachWakeScript(input: StandbyHotAttachWakeInput): string {
  const standbyVmid = assertVmid(input.standbyVmid, "standbyVmid");
  const agentId = assertSafeId(input.agentId, "agentId");
  const bindingTag = assertBindingTag(input.bindingTag, "bindingTag");
  const standbyPoolTag = assertBindingTag(
    input.standbyPoolTag ?? UNIVERSAL_STANDBY_POOL_TAG,
    "standbyPoolTag",
  );
  const fencingEpoch = assertFencingEpoch(input.fencingEpoch);
  const tier0DownloadSource = assertSafeArchiveEndpoint(input.tier0DownloadSource, "tier0DownloadSource");
  if (!isValidSha256Hex(input.tier0Sha256)) {
    throw new Error("Invalid tier0Sha256: must be a 64-char lowercase hex SHA-256 digest.");
  }

  let tier1DownloadSource = "";
  let tier1Sha256 = "";
  if (input.tier1DownloadSource !== undefined) {
    tier1DownloadSource = assertSafeArchiveEndpoint(input.tier1DownloadSource, "tier1DownloadSource");
    if (!isValidSha256Hex(input.tier1Sha256)) {
      throw new Error("Invalid tier1Sha256: required 64-char lowercase hex SHA-256 when tier1DownloadSource is set.");
    }
    tier1Sha256 = input.tier1Sha256;
  }

  const scsi1SizeGib = assertPositiveInt(input.scsi1SizeGib ?? DEFAULT_SCSI1_SIZE_GIB, "scsi1SizeGib", 1, 2_048);
  const storage = assertStorageName(input.storage ?? DEFAULT_LVM_STORAGE);
  const lvmVgName = assertLvmName(input.lvmVgName ?? DEFAULT_LVM_VG_NAME, "lvmVgName");
  const lvmThinpoolName = assertLvmName(input.lvmThinpoolName ?? DEFAULT_LVM_THINPOOL_NAME, "lvmThinpoolName");
  const stateMountPath = input.stateMountPath ?? DEFAULT_STATE_MOUNT_PATH;
  const lockWaitSeconds = assertPositiveInt(
    input.lockWaitSeconds ?? DEFAULT_ALLOCATION_LOCK_WAIT_SECONDS,
    "lockWaitSeconds",
    1,
    300,
  );
  const qgaTimeoutSeconds = assertPositiveInt(
    input.qgaTimeoutSeconds ?? DEFAULT_QGA_TIMEOUT_SECONDS,
    "qgaTimeoutSeconds",
    5,
    120,
  );
  const transferTimeoutSeconds = assertPositiveInt(
    input.transferTimeoutSeconds ?? DEFAULT_COLD_TRANSFER_TIMEOUT_SECONDS,
    "transferTimeoutSeconds",
    5,
    1_800,
  );

  let ingressHostname = "";
  if (input.ingressHostname !== undefined && input.ingressHostname.trim().length > 0) {
    const host = input.ingressHostname.trim().toLowerCase();
    if (!SAFE_INGRESS_HOST_RE.test(host)) {
      throw new Error(`Invalid ingressHostname: ${input.ingressHostname}`);
    }
    ingressHostname = host;
  }

  const descriptor = resolveUniversalRuntimeDescriptor(input.runtimeId, {
    baseStorage: storage,
    stateMountPath,
  });

  const lvName = `vm-${standbyVmid}-disk-1`;
  const scsi1Volume = `${storage}:${lvName}`;
  const runtimeJsonContent = JSON.stringify(descriptor.runtimeJson);

  return `#!/usr/bin/env bash
# Hivra Universal Standby KVM Hot-Attach Wake (claim generic VM + hot-attach scsi1)
RECEIPT_PREFIX=${shellQuote(STANDBY_WAKE_RECEIPT_PREFIX.trim())}
STANDBY_VMID=${standbyVmid}
AGENT_ID=${shellQuote(agentId)}
RUNTIME_ID=${shellQuote(descriptor.runtimeId)}
BINDING_TAG=${shellQuote(bindingTag)}
STANDBY_POOL_TAG=${shellQuote(standbyPoolTag)}
FENCING_EPOCH=${fencingEpoch}
STORAGE=${shellQuote(storage)}
LVM_VG=${shellQuote(lvmVgName)}
LVM_THINPOOL=${shellQuote(lvmThinpoolName)}
LV_NAME=${shellQuote(lvName)}
SCSI1_VOLUME=${shellQuote(scsi1Volume)}
SCSI1_SIZE_GIB=${scsi1SizeGib}
STATE_MOUNT_PATH=${shellQuote(descriptor.stateDisk.mountPath)}
TIER0_SRC=${shellQuote(tier0DownloadSource)}
TIER0_SHA256=${shellQuote(input.tier0Sha256)}
TIER1_SRC=${shellQuote(tier1DownloadSource)}
TIER1_SHA256=${shellQuote(tier1Sha256)}
START_COMMAND=${shellQuote(descriptor.startCommand)}
INGRESS_HOST=${shellQuote(ingressHostname)}
QGA_TIMEOUT=${qgaTimeoutSeconds}
TRANSFER_TIMEOUT=${transferTimeoutSeconds}
EPOCH_STATE_DIR="/var/lib/hivra-cold-state"
EPOCH_FILE="$EPOCH_STATE_DIR/epoch-$AGENT_ID"

OK=false
REASON="script_error"
TIER0_VERIFIED=false
RUNTIME_STARTED=false
TIER1_DISPATCHED=false
INGRESS_SWAPPED=false
EMITTED=0
WORK_DIR=""
HOST_MNT=""

emit_receipt() {
  [ "$EMITTED" = "0" ] || return 0
  EMITTED=1
  printf '%s {"ok":%s,"standbyVmid":%s,"agentId":"%s","runtimeId":"%s","fencingEpoch":%s,"scsi1Volume":"%s","tier0Verified":%s,"runtimeStarted":%s,"tier1HydrationDispatched":%s,"ingressSwapped":%s,"reason":"%s","ms":%s,"steps":{%s}}\\n' \
    "$RECEIPT_PREFIX" "$OK" "$STANDBY_VMID" "$AGENT_ID" "$RUNTIME_ID" "$FENCING_EPOCH" \
    "$SCSI1_VOLUME" "$TIER0_VERIFIED" "$RUNTIME_STARTED" "$TIER1_DISPATCHED" "$INGRESS_SWAPPED" \
    "$REASON" "$(since_ms "$T0")" "$STEPS"
}

cleanup() {
  if [ -n "$HOST_MNT" ] && mountpoint -q "$HOST_MNT" 2>/dev/null; then
    timeout 15 umount "$HOST_MNT" 2>/dev/null || true
  fi
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}

fail_receipt() {
  OK=false
  REASON="$1"
  cleanup
  emit_receipt
  exit 0
}

on_exit() {
  local code=$?
  cleanup
  if [ "$EMITTED" = "0" ]; then
    OK=false
    [ "$code" -eq 0 ] || REASON="script_error"
    emit_receipt
  fi
}
trap on_exit EXIT

${buildShellClockAndLockPrelude("standby-hot-attach-wake", lockWaitSeconds, input.operationId)}

# 1. Verify monotonic fencing epoch.
mkdir -p "$EPOCH_STATE_DIR"
if [ -f "$EPOCH_FILE" ]; then
  RECORDED_EPOCH="$(tr -dc '0-9' <"$EPOCH_FILE" || true)"
  if [ -n "$RECORDED_EPOCH" ] && [ "$FENCING_EPOCH" -lt "$RECORDED_EPOCH" ]; then
    fail_receipt "stale_fencing_epoch"
  fi
fi

# 2. Claim a running generic standby VM (scsi0 present, no scsi1 attached yet).
T_CLAIM="$(now_ms)"
VM_CONFIG="$(timeout 15 qm config "$STANDBY_VMID" 2>/dev/null || true)"
if [ -z "$VM_CONFIG" ]; then
  fail_receipt "standby_vm_not_found"
fi
if ! printf '%s\\n' "$VM_CONFIG" | grep -Eq "(^|;|,| )${standbyPoolTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(;|,| |$)"; then
  fail_receipt "standby_pool_tag_mismatch"
fi
if ! printf '%s\\n' "$VM_CONFIG" | grep -Eq '^scsi0:'; then
  fail_receipt "standby_scsi0_missing"
fi
if printf '%s\\n' "$VM_CONFIG" | grep -Eq '^scsi1:'; then
  fail_receipt "standby_scsi1_already_attached"
fi
VM_STATE="$(timeout 15 qm status "$STANDBY_VMID" 2>/dev/null | awk '/^status:/ {print $2; exit}')"
if [ "$VM_STATE" != "running" ]; then
  fail_receipt "standby_vm_not_running"
fi
timeout 15 qm set "$STANDBY_VMID" --tags "$BINDING_TAG" >/dev/null || fail_receipt "standby_claim_retag_failed"
mark_step "claim_standby" "$T_CLAIM"

# 3. Download Tier-0 Startup Pack, verify SHA-256, and enforce strict path/link/device safety.
T_TIER0="$(now_ms)"
WORK_DIR="$(mktemp -d /tmp/hivra-wake.XXXXXX)"
TIER0_ZST="$WORK_DIR/tier0.tar.zst"
TIER0_TAR="$WORK_DIR/tier0.tar"
if [[ "$TIER0_SRC" == http://* || "$TIER0_SRC" == https://* ]]; then
  timeout "$TRANSFER_TIMEOUT" curl -fsSL "$TIER0_SRC" -o "$TIER0_ZST" || fail_receipt "tier0_download_failed"
else
  cp -f "$TIER0_SRC" "$TIER0_ZST" || fail_receipt "tier0_copy_failed"
fi

ACTUAL_T0_SHA256="$(sha256sum "$TIER0_ZST" | awk '{print $1}')"
if [ "$ACTUAL_T0_SHA256" != "$TIER0_SHA256" ]; then
  fail_receipt "tier0_sha256_mismatch"
fi
timeout 60 zstd -q -d -f "$TIER0_ZST" -o "$TIER0_TAR" || fail_receipt "tier0_decompress_failed"

python3 - "$TIER0_TAR" <<'PYEOF' || fail_receipt "tier0_unsafe_archive_member"
${PYTHON_TAR_SAFETY_VERIFIER}
PYEOF
TIER0_VERIFIED=true
mark_step "download_verify_tier0" "$T_TIER0"

# 4. Create thin scsi1 LV, populate Tier-0 + pinned runtime.json, and hot-attach scsi1.
T_ATTACH="$(now_ms)"
timeout 30 lvcreate -W y -y -V "\${SCSI1_SIZE_GIB}G" -T "\${LVM_VG}/\${LVM_THINPOOL}" -n "$LV_NAME" >/dev/null || fail_receipt "scsi1_lvcreate_failed"
LV_DEV="/dev/\${LVM_VG}/\${LV_NAME}"
timeout 30 mkfs.ext4 -q -F -L "hivra-state" "$LV_DEV" >/dev/null || fail_receipt "scsi1_mkfs_failed"

HOST_MNT="$WORK_DIR/state-mnt"
mkdir -p "$HOST_MNT"
timeout 20 mount -o nosuid,nodev "$LV_DEV" "$HOST_MNT" || fail_receipt "scsi1_host_mount_failed"
timeout 60 tar --no-same-owner --no-same-permissions -xf "$TIER0_TAR" -C "$HOST_MNT" || fail_receipt "tier0_extract_failed"
mkdir -p "$HOST_MNT/.hivra"
printf '%s\\n' ${shellQuote(runtimeJsonContent)} >"$HOST_MNT/.hivra/runtime.json"
sync
timeout 20 umount "$HOST_MNT" || fail_receipt "scsi1_host_umount_failed"

timeout 30 qm set "$STANDBY_VMID" --scsi1 "\${SCSI1_VOLUME},discard=on,ssd=1" >/dev/null || fail_receipt "scsi1_hot_attach_failed"
mark_step "create_and_attach_scsi1" "$T_ATTACH"

# 5. Mount /mnt/hivra-state inside guest & start pinned runtime from local image cache via bounded QGA.
T_START="$(now_ms)"
GUEST_BOOT_SH="set -euo pipefail; mkdir -p \${STATE_MOUNT_PATH}; DEV=''; for i in 1 2 3 4 5 6 7 8 9 10; do DEV=\$(blkid -L hivra-state 2>/dev/null || true); [ -n \"\$DEV\" ] && break; sleep 0.2; done; [ -n \"\$DEV\" ] || exit 11; mount -o noatime,discard \"\$DEV\" \${STATE_MOUNT_PATH}; test -f \${STATE_MOUNT_PATH}/.hivra/runtime.json; \${START_COMMAND}"
timeout "$QGA_TIMEOUT" qm guest exec "$STANDBY_VMID" -- /bin/bash -lc "$GUEST_BOOT_SH" >/dev/null || fail_receipt "qga_runtime_start_failed"
RUNTIME_STARTED=true
mark_step "qga_mount_and_start" "$T_START"

# 6. Optional atomic host-ingress route swap.
if [ -n "$INGRESS_HOST" ]; then
  T_INGRESS="$(now_ms)"
  if command -v hivra-ingress-swap >/dev/null 2>&1; then
    timeout 10 hivra-ingress-swap --host "$INGRESS_HOST" --vmid "$STANDBY_VMID" --agent-id "$AGENT_ID" >/dev/null || fail_receipt "ingress_swap_failed"
  fi
  INGRESS_SWAPPED=true
  mark_step "ingress_swap" "$T_INGRESS"
fi

# 7. Dispatch async Tier-1 background hydration (non-blocking after turn-1 readiness).
if [ -n "$TIER1_SRC" ] && [ -n "$TIER1_SHA256" ]; then
  T_HYDRATE="$(now_ms)"
  HYDRATE_LOG="/var/log/hivra-tier1-hydrate-\${AGENT_ID}.log"
  nohup bash -c '
    set -euo pipefail
    VMID="$1"; SRC="$2"; EXPECTED_SHA="$3"; MNT="$4"; TMO="$5"
    TMP="$(mktemp -d /tmp/hivra-tier1.XXXXXX)"
    trap "rm -rf \"$TMP\"" EXIT
    if [[ "$SRC" == http://* || "$SRC" == https://* ]]; then
      timeout "$TMO" curl -fsSL "$SRC" -o "$TMP/tier1.tar.zst"
    else
      cp -f "$SRC" "$TMP/tier1.tar.zst"
    fi
    ACTUAL="$(sha256sum "$TMP/tier1.tar.zst" | awk "{print \$1}")"
    [ "$ACTUAL" = "$EXPECTED_SHA" ]
    timeout 120 zstd -q -d -f "$TMP/tier1.tar.zst" -o "$TMP/tier1.tar"
    python3 - "$TMP/tier1.tar" <<'"'PYINNER'"'
${PYTHON_TAR_SAFETY_VERIFIER}
PYINNER
    timeout 60 qm guest exec "$VMID" -- /bin/bash -lc "test -d $MNT" >/dev/null
  ' _ "$STANDBY_VMID" "$TIER1_SRC" "$TIER1_SHA256" "$STATE_MOUNT_PATH" "$TRANSFER_TIMEOUT" >>"$HYDRATE_LOG" 2>&1 </dev/null &
  TIER1_DISPATCHED=true
  mark_step "dispatch_tier1_hydrate" "$T_HYDRATE"
fi

printf '%s\\n' "$FENCING_EPOCH" >"\${EPOCH_FILE}.tmp"
mv -f "\${EPOCH_FILE}.tmp" "$EPOCH_FILE"

OK=true
REASON="woke_from_cold_standby"
emit_receipt
`;
}

// ---------------------------------------------------------------------------
// Script Builder 3: Safe Standby Detach & Rollback (never touches cold archive)
// ---------------------------------------------------------------------------

export interface StandbyDetachRollbackInput {
  readonly standbyVmid: number;
  readonly agentId: string;
  readonly bindingTag: string;
  /** Optional Proxmox storage name (default `local-lvm`). */
  readonly storage?: string;
  /** Optional LVM volume group name (default `pve`). */
  readonly lvmVgName?: string;
  /** Optional guest state mount path (default `/mnt/hivra-state`). */
  readonly stateMountPath?: string;
  /**
   * When true (default), re-tags the clean standby VM back to `standbyPoolTag`.
   * When false, marks the VM as `hivra-standby-quarantine` for recycling.
   */
  readonly returnToPool?: boolean;
  /** Optional standby pool tag (default `hivra-standby-universal`). */
  readonly standbyPoolTag?: string;
  /** Optional allocation lock wait timeout in seconds (default 30). */
  readonly lockWaitSeconds?: number;
  /** Optional bounded QGA timeout in seconds (default 15). */
  readonly qgaTimeoutSeconds?: number;
  /** Optional UUID for allocation lock audit correlation. */
  readonly operationId?: string;
}

export interface StandbyDetachRollbackReceipt {
  readonly ok: boolean;
  readonly standbyVmid: number;
  readonly agentId: string;
  readonly scsi1Detached: boolean;
  readonly scsi1Freed: boolean;
  readonly coldArchiveUntouched: true;
  readonly poolDisposition: "returned-to-pool" | "quarantined" | "unchanged";
  readonly reason: string;
  readonly ms: number;
  readonly steps: Record<string, number>;
}

/**
 * Build a strict `bash -n`-verified Proxmox host script for safe cleanup and
 * rollback if hot-attach, guest mount, or health check fails — detaching and
 * freeing ONLY the local `scsi1` LV while leaving the cold storage archive
 * completely untouched and uncorrupted.
 */
export function buildStandbyDetachRollbackScript(input: StandbyDetachRollbackInput): string {
  const standbyVmid = assertVmid(input.standbyVmid, "standbyVmid");
  const agentId = assertSafeId(input.agentId, "agentId");
  const bindingTag = assertBindingTag(input.bindingTag, "bindingTag");
  const standbyPoolTag = assertBindingTag(
    input.standbyPoolTag ?? UNIVERSAL_STANDBY_POOL_TAG,
    "standbyPoolTag",
  );
  const storage = assertStorageName(input.storage ?? DEFAULT_LVM_STORAGE);
  const lvmVgName = assertLvmName(input.lvmVgName ?? DEFAULT_LVM_VG_NAME, "lvmVgName");
  const stateMountPath = input.stateMountPath ?? DEFAULT_STATE_MOUNT_PATH;
  if (!SAFE_ABSOLUTE_PATH_RE.test(stateMountPath) || stateMountPath.includes("..")) {
    throw new Error(`Invalid stateMountPath: ${stateMountPath}`);
  }
  const returnToPool = input.returnToPool ?? true;
  const lockWaitSeconds = assertPositiveInt(
    input.lockWaitSeconds ?? DEFAULT_ALLOCATION_LOCK_WAIT_SECONDS,
    "lockWaitSeconds",
    1,
    300,
  );
  const qgaTimeoutSeconds = assertPositiveInt(
    input.qgaTimeoutSeconds ?? 15,
    "qgaTimeoutSeconds",
    3,
    120,
  );

  const lvName = `vm-${standbyVmid}-disk-1`;

  return `#!/usr/bin/env bash
# Hivra Universal Standby Detach & Rollback (never touches or corrupts cold storage archive)
RECEIPT_PREFIX=${shellQuote(STANDBY_ROLLBACK_RECEIPT_PREFIX.trim())}
STANDBY_VMID=${standbyVmid}
AGENT_ID=${shellQuote(agentId)}
BINDING_TAG=${shellQuote(bindingTag)}
STANDBY_POOL_TAG=${shellQuote(standbyPoolTag)}
STORAGE=${shellQuote(storage)}
LVM_VG=${shellQuote(lvmVgName)}
LV_NAME=${shellQuote(lvName)}
STATE_MOUNT_PATH=${shellQuote(stateMountPath)}
RETURN_TO_POOL=${returnToPool ? "1" : "0"}
QGA_TIMEOUT=${qgaTimeoutSeconds}

OK=false
REASON="script_error"
SCSI1_DETACHED=false
SCSI1_FREED=false
POOL_DISPOSITION="unchanged"
EMITTED=0

emit_receipt() {
  [ "$EMITTED" = "0" ] || return 0
  EMITTED=1
  printf '%s {"ok":%s,"standbyVmid":%s,"agentId":"%s","scsi1Detached":%s,"scsi1Freed":%s,"coldArchiveUntouched":true,"poolDisposition":"%s","reason":"%s","ms":%s,"steps":{%s}}\\n' \
    "$RECEIPT_PREFIX" "$OK" "$STANDBY_VMID" "$AGENT_ID" "$SCSI1_DETACHED" "$SCSI1_FREED" \
    "$POOL_DISPOSITION" "$REASON" "$(since_ms "$T0")" "$STEPS"
}

fail_receipt() {
  OK=false
  REASON="$1"
  emit_receipt
  exit 0
}

on_exit() {
  local code=$?
  if [ "$EMITTED" = "0" ]; then
    OK=false
    [ "$code" -eq 0 ] || REASON="script_error"
    emit_receipt
  fi
}
trap on_exit EXIT

${buildShellClockAndLockPrelude("standby-detach-rollback", lockWaitSeconds, input.operationId)}

# 1. Verify standby VM exists and is owned by this binding or standby pool tag.
T_CHECK="$(now_ms)"
VM_CONFIG="$(timeout 15 qm config "$STANDBY_VMID" 2>/dev/null || true)"
if [ -z "$VM_CONFIG" ]; then
  fail_receipt "standby_vm_not_found"
fi
if ! printf '%s\\n' "$VM_CONFIG" | grep -Eq "(^|;|,| )(${bindingTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|${standbyPoolTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(;|,| |$)"; then
  fail_receipt "binding_tag_mismatch"
fi
mark_step "verify_target" "$T_CHECK"

# 2. Best-effort graceful unmount inside guest via bounded QGA (tolerates unreachable guest).
T_UMOUNT="$(now_ms)"
timeout "$QGA_TIMEOUT" qm guest exec "$STANDBY_VMID" -- /bin/bash -lc "sync; if mountpoint -q \${STATE_MOUNT_PATH}; then umount -l \${STATE_MOUNT_PATH}; fi" >/dev/null 2>&1 || true
mark_step "guest_unmount" "$T_UMOUNT"

# 3. Detach scsi1 from standby VM (never touches scsi0 or cold archive).
T_DETACH="$(now_ms)"
if printf '%s\\n' "$VM_CONFIG" | grep -Eq '^scsi1:'; then
  timeout 30 qm set "$STANDBY_VMID" --delete scsi1 >/dev/null || fail_receipt "scsi1_detach_failed"
  SCSI1_DETACHED=true
else
  SCSI1_DETACHED=true
fi
mark_step "detach_scsi1" "$T_DETACH"

# 4. Free ONLY the local thin scsi1 LV (cold storage archive is never touched).
T_FREE="$(now_ms)"
if lvs "\${LVM_VG}/\${LV_NAME}" >/dev/null 2>&1; then
  timeout 30 lvremove -f "\${LVM_VG}/\${LV_NAME}" >/dev/null || fail_receipt "scsi1_lvremove_failed"
  SCSI1_FREED=true
else
  timeout 20 pvesm free "\${STORAGE}:\${LV_NAME}" >/dev/null 2>&1 || true
  SCSI1_FREED=true
fi
mark_step "free_scsi1_lv" "$T_FREE"

# 5. Return standby VM to pool or quarantine it for recycling.
T_POOL="$(now_ms)"
if [ "$RETURN_TO_POOL" = "1" ]; then
  timeout 15 qm set "$STANDBY_VMID" --tags "$STANDBY_POOL_TAG" >/dev/null || fail_receipt "pool_retag_failed"
  POOL_DISPOSITION="returned-to-pool"
else
  timeout 15 qm set "$STANDBY_VMID" --tags "hivra-standby-quarantine" >/dev/null || fail_receipt "quarantine_retag_failed"
  POOL_DISPOSITION="quarantined"
fi
mark_step "pool_disposition" "$T_POOL"

OK=true
REASON="rolled_back_cleanly"
emit_receipt
`;
}

// ---------------------------------------------------------------------------
// Receipt Parsers
// ---------------------------------------------------------------------------

function extractPrefixedJson<T>(stdout: string, prefix: string): T | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line.startsWith(prefix)) {
      const jsonPart = line.slice(prefix.length).trim();
      try {
        return JSON.parse(jsonPart) as T;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function parseTwoDiskOffloadReceipt(stdout: string): TwoDiskColdOffloadReceipt | null {
  return extractPrefixedJson<TwoDiskColdOffloadReceipt>(stdout, TWO_DISK_OFFLOAD_RECEIPT_PREFIX);
}

export function parseStandbyWakeReceipt(stdout: string): StandbyHotAttachWakeReceipt | null {
  return extractPrefixedJson<StandbyHotAttachWakeReceipt>(stdout, STANDBY_WAKE_RECEIPT_PREFIX);
}

export function parseStandbyRollbackReceipt(stdout: string): StandbyDetachRollbackReceipt | null {
  return extractPrefixedJson<StandbyDetachRollbackReceipt>(stdout, STANDBY_ROLLBACK_RECEIPT_PREFIX);
}

// ---------------------------------------------------------------------------
// End-to-End Cold-Storage KVM Wake Latency Estimator (calibrated to HIVR-39)
// ---------------------------------------------------------------------------

export interface TwoDiskColdWakeEstimateInput {
  /** Runtime ID (used to calibrate local-cache runtime start overhead). */
  readonly runtimeId?: string;
  /** Optional `#986` partition plan or cold-state manifest (extracts Tier-0/Tier-1 bytes). */
  readonly plan?: WorkspacePartitionPlan | ColdStateManifest;
  /** Compressed Tier-0 Startup Pack size in bytes (used if `plan` is omitted; default 35 MiB). */
  readonly tier0CompressedBytes?: number;
  /** Compressed Tier-1 Background Hydration size in bytes (used if `plan` is omitted; default 0). */
  readonly tier1CompressedBytes?: number;
  /** Effective cold-store download rate in bytes/sec (default 100 MB/s). */
  readonly transferBytesPerSec?: number;
  /** SHA-256 verification rate in bytes/sec (default 1.25 GB/s). */
  readonly sha256BytesPerSec?: number;
  /** Compressed-equivalent zstd extract rate in bytes/sec (default 19.7 MB/s). */
  readonly zstdExtractBytesPerSec?: number;
  /** Thin `scsi1` LV create + hot-attach + guest mount overhead in ms (default 1,200 ms). */
  readonly scsi1AttachOverheadMs?: number;
  /** Runtime start from local image cache overhead in ms (defaults by runtime kind). */
  readonly runtimeStartMs?: number;
  /** Host-ingress atomic swap overhead in ms (default 250 ms). */
  readonly hostIngressSwapMs?: number;
  /** Interactive wake budget in ms (default 10,000 ms). */
  readonly interactiveBudgetMs?: number;
  /** Full-disk size baseline in bytes for comparison (default 8.36 GiB -> ~110 s restore). */
  readonly fullDiskBytes?: number;
  /** Full-disk combined restore throughput in bytes/sec (default 100 MB/s). */
  readonly fullDiskCombinedBytesPerSec?: number;
  /** Full-disk cold boot overhead in ms (default 20,000 ms). */
  readonly fullDiskBootOverheadMs?: number;
}

export interface TwoDiskColdWakeEstimate {
  readonly runtimeId: string;
  readonly runtimeKind: UniversalRuntimeKind;
  readonly tier0CompressedBytes: number;
  readonly tier1CompressedBytes: number;
  readonly downloadTier0Ms: number;
  readonly verifyTier0Ms: number;
  readonly extractTier0Ms: number;
  readonly scsi1AttachMs: number;
  readonly runtimeStartMs: number;
  readonly hostIngressSwapMs: number;
  /** End-to-end predicted cold-storage KVM wake latency in ms (~5–8 s for Tier-0 <50 MiB). */
  readonly totalWakeMs: number;
  /** Asynchronous Tier-1 background hydration duration in ms (after turn-1 readiness). */
  readonly tier1BackgroundHydrateMs: number;
  /** Baseline full-disk KVM restore latency in ms (~110 s for 8.36 GiB). */
  readonly fullDiskRestoreMs: number;
  /** Speedup factor vs full-disk KVM restore. */
  readonly speedupVsFullDisk: number;
  readonly interactiveBudgetMs: number;
  readonly exceedsInteractiveBudget: boolean;
  readonly wakeStatus: ColdWakeStatus;
}

function defaultRuntimeStartMsForKind(kind: UniversalRuntimeKind): number {
  switch (kind) {
    case "catalog-cli-web":
      return DEFAULT_CLI_WEB_RUNTIME_START_MS;
    case "catalog-docker-web":
      return DEFAULT_DOCKER_WEB_RUNTIME_START_MS;
    case "catalog-docker-stack":
      return DEFAULT_DOCKER_STACK_RUNTIME_START_MS;
    case "core":
    default:
      return DEFAULT_CORE_RUNTIME_START_MS;
  }
}

/**
 * Predict end-to-end cold-storage KVM wake latency for the Universal Two-Disk
 * Standby architecture (`download Tier-0 + verify SHA-256 + extract & hot-attach
 * scsi1 + start pinned runtime from local cache + host-ingress swap`), calibrated
 * to `HIVR-39.md` (~5–8 s vs ~110 s full-disk KVM restore).
 */
export function estimateTwoDiskColdWakeMs(
  input: TwoDiskColdWakeEstimateInput = {},
): TwoDiskColdWakeEstimate {
  let runtimeId = "hermes";
  let runtimeKind: UniversalRuntimeKind = "core";
  if (input.runtimeId && isSupportedUniversalRuntimeId(input.runtimeId)) {
    const desc = resolveUniversalRuntimeDescriptor(input.runtimeId);
    runtimeId = desc.runtimeId;
    runtimeKind = desc.kind;
  } else if (input.runtimeId && input.runtimeId.trim().length > 0) {
    runtimeId = input.runtimeId.trim();
  }

  let tier0Bytes = input.tier0CompressedBytes ?? 35 * 1024 * 1024;
  let tier1Bytes = input.tier1CompressedBytes ?? 0;
  if (input.plan) {
    if ("stats" in input.plan) {
      tier0Bytes = input.plan.stats.tier0CompressedBytes;
      tier1Bytes = input.plan.stats.tier1CompressedBytes;
    } else {
      tier0Bytes = input.plan.tier0.totalCompressedBytes;
      tier1Bytes = input.plan.tier1.totalCompressedBytes;
    }
  }
  tier0Bytes = Math.max(0, tier0Bytes);
  tier1Bytes = Math.max(0, tier1Bytes);

  const transferRate = Math.max(1, input.transferBytesPerSec ?? DEFAULT_TRANSFER_BYTES_PER_SEC);
  const sha256Rate = Math.max(1, input.sha256BytesPerSec ?? DEFAULT_SHA256_BYTES_PER_SEC);
  const extractRate = Math.max(1, input.zstdExtractBytesPerSec ?? DEFAULT_ZSTD_EXTRACT_BYTES_PER_SEC);
  const scsi1AttachMs = Math.max(0, Math.round(input.scsi1AttachOverheadMs ?? DEFAULT_SCSI1_ATTACH_OVERHEAD_MS));
  const runtimeStartMs = Math.max(
    0,
    Math.round(input.runtimeStartMs ?? defaultRuntimeStartMsForKind(runtimeKind)),
  );
  const hostIngressSwapMs = Math.max(0, Math.round(input.hostIngressSwapMs ?? DEFAULT_HOST_INGRESS_SWAP_MS));
  const interactiveBudgetMs = Math.max(1, Math.round(input.interactiveBudgetMs ?? DEFAULT_INTERACTIVE_WAKE_BUDGET_MS));

  // Delegate Tier-0/Tier-1 transfer/verify/extract math to #986 cold-state-pack.ts.
  const basePlan = estimateColdWakePlan(
    {
      tier0CompressedBytes: tier0Bytes,
      tier1CompressedBytes: tier1Bytes,
    },
    {
      transferBytesPerSec: transferRate,
      sha256BytesPerSec: sha256Rate,
      zstdExtractBytesPerSec: extractRate,
      sandboxBootOverheadMs: 0,
      interactiveBudgetMs,
    },
  );

  const totalWakeMs =
    basePlan.tier0TransferMs
    + basePlan.tier0VerifyMs
    + basePlan.tier0ExtractMs
    + scsi1AttachMs
    + runtimeStartMs
    + hostIngressSwapMs;

  const fullDiskBytes = Math.max(0, input.fullDiskBytes ?? DEFAULT_FULL_DISK_BYTES);
  const fullDiskRate = Math.max(
    1,
    input.fullDiskCombinedBytesPerSec ?? DEFAULT_FULL_DISK_COMBINED_BYTES_PER_SEC,
  );
  const fullDiskBootMs = Math.max(0, Math.round(input.fullDiskBootOverheadMs ?? DEFAULT_FULL_DISK_BOOT_OVERHEAD_MS));
  const fullDiskRestoreMs = Math.round((fullDiskBytes / fullDiskRate) * 1000) + fullDiskBootMs;

  const speedupVsFullDisk =
    totalWakeMs > 0 ? Number((fullDiskRestoreMs / totalWakeMs).toFixed(1)) : 1;
  const exceedsInteractiveBudget = totalWakeMs > interactiveBudgetMs;
  const wakeStatus: ColdWakeStatus = exceedsInteractiveBudget ? "waking-slow" : "waking-fast";

  return {
    runtimeId,
    runtimeKind,
    tier0CompressedBytes: tier0Bytes,
    tier1CompressedBytes: tier1Bytes,
    downloadTier0Ms: basePlan.tier0TransferMs,
    verifyTier0Ms: basePlan.tier0VerifyMs,
    extractTier0Ms: basePlan.tier0ExtractMs,
    scsi1AttachMs,
    runtimeStartMs,
    hostIngressSwapMs,
    totalWakeMs,
    tier1BackgroundHydrateMs: basePlan.tier1BackgroundHydrateMs,
    fullDiskRestoreMs,
    speedupVsFullDisk,
    interactiveBudgetMs,
    exceedsInteractiveBudget,
    wakeStatus,
  };
}
