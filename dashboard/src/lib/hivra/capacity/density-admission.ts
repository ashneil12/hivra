/**
 * Reclaim-Aware Multi-Tier KVM Density Admission Engine.
 *
 * Pure module (no `server-only` import, no I/O) that evaluates whether a Proxmox
 * KVM host can safely admit an additional VM seat while enforcing all four host
 * walls simultaneously:
 *
 *  1. Physical RAM + Reclaim Overcommit Guard:
 *     - Always preserves >= 8 GiB host MemAvailable reserve.
 *     - Requires KSM === 0 (no cross-tenant memory deduplication).
 *     - Refuses on host swap-out, OOM kills, or memory PSI pressure.
 *     - Enforces configurable hard overcommit ratio:
 *         * 1.0x stock default (or whenever feature flag / ASH-83 reclaim is off)
 *         * 1.5x conservative reclaimed default (when ASH-83 idle reclaim is active)
 *         * 2.0x hard ceiling (never exceeded)
 *  2. CPU Core Contention Guard:
 *     - Caps simultaneous active vCPU load against physical host cores so dense
 *       packing never starves active chats.
 *  3. LVM-Thin Storage Guard:
 *     - Enforces both thin-data watermark (<= 75%) and thin-metadata watermark
 *       (<= 60%) so thin pools never silently exhaust.
 *  4. Tiered Sleep Accounting (`computeServerDensityReport`):
 *     - Tracks Awake Stock, Awake Reclaimed, Local-NVMe Hibernated (0 MiB RAM),
 *       and Cold-Offloaded (0 MiB RAM + 0 GiB NVMe) seats per host.
 *     - Computes exact remaining 4 GiB and 8 GiB KVM slots and identifies which
 *       bottleneck wall hits first.
 *
 * Feature-flagged behind `HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED` (default `false`
 * on prod). When the flag is off, the engine enforces the stock 1.0x RAM ratio
 * while keeping all four safety guards active.
 */

import { isKvmDensityBundleActive } from "./density-rollout";

export type EnvLike = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// Constants & hard invariants
// ---------------------------------------------------------------------------

/** Unbreakable minimum host MemAvailable reserve (8 GiB). */
export const MIN_HOST_MEM_AVAILABLE_RESERVE_MIB = 8192;

/** Stock RAM overcommit ratio (no reclaim overcommit). */
export const OVERCOMMIT_RATIO_STOCK = 1.0;

/** Conservative RAM overcommit ratio when ASH-83 idle reclaim is active. */
export const OVERCOMMIT_RATIO_CONSERVATIVE_RECLAIMED = 1.5;

/** Absolute hard ceiling for RAM overcommit when ASH-83 idle reclaim is active. */
export const OVERCOMMIT_RATIO_HARD_CEILING = 2.0;

/** Default CPU contention cap: simultaneous active vCPU load per physical core. */
export const DEFAULT_MAX_ACTIVE_VCPU_PER_CORE = 1.0;
export const MIN_MAX_ACTIVE_VCPU_PER_CORE = 0.5;
export const MAX_MAX_ACTIVE_VCPU_PER_CORE = 2.0;

/** Default LVM-thin watermarks (fail-closed when exceeded). */
export const DEFAULT_MAX_THIN_DATA_PERCENT = 75;
export const DEFAULT_MAX_THIN_METADATA_PERCENT = 60;

/** Default host memory pressure limits (fail-closed when exceeded). */
export const DEFAULT_MAX_MEM_PSI_FULL_AVG10 = 5;
export const DEFAULT_MAX_MEM_PSI_SOME_AVG10 = 10;
export const DEFAULT_MAX_HOST_SWAP_OUT_PAGES = 0;
export const DEFAULT_MAX_HOST_OOM_KILLS = 0;

const FLOAT_EPSILON = 1e-9;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BottleneckWall =
  | "ram"
  | "cpu"
  | "nvme-data"
  | "nvme-meta"
  | "pressure"
  | "none";

export type DensityAdmissionRefusalCode =
  | "invalid_input"
  | "ksm_enabled"
  | "host_swap_out_detected"
  | "host_oom_detected"
  | "host_mem_psi_pressure"
  | "mem_available_reserve_breached"
  | "ram_overcommit_ratio_exceeded"
  | "cpu_core_contention"
  | "thin_pool_unmeasured"
  | "thin_data_watermark_exceeded"
  | "thin_metadata_watermark_exceeded";

export interface DensityAdmissionRefusal {
  code: DensityAdmissionRefusalCode;
  wall: Exclude<BottleneckWall, "none">;
  detail: string;
}

export interface DensityAdmissionConfig {
  /** Whether reclaim-aware overcommit (> 1.0x) is enabled via feature flag. */
  enabled: boolean;
  /** Minimum MemAvailable kept free on the host (always >= 8192 MiB). */
  memAvailableReserveMib: number;
  /** Target RAM overcommit ratio when enabled AND host ASH-83 reclaim is active (clamped to [1.0, 2.0]). */
  reclaimOvercommitRatio: number;
  /** Maximum simultaneous active vCPU load per physical host core. */
  maxActiveVcpuPerCore: number;
  /** Maximum LVM-thin data usage percentage (default 75). */
  maxThinDataPercent: number;
  /** Maximum LVM-thin metadata usage percentage (default 60). */
  maxThinMetadataPercent: number;
  /** Maximum host `/proc/pressure/memory` `full avg10` (default 5). */
  maxMemPsiFullAvg10: number;
  /** Maximum host `/proc/pressure/memory` `some avg10` (default 10). */
  maxMemPsiSomeAvg10: number;
  /** Maximum allowed host swap-out pages in observation window (default 0). */
  maxHostSwapOutPages: number;
  /** Maximum allowed host OOM kills in observation window (default 0). */
  maxHostOomKills: number;
}

export interface HostPressureSnapshot {
  /** Host swap-out page count / delta observed on the host (must be 0 by default). */
  swapOutPages: number;
  /** Host OOM killer invocations observed on the host (must be 0 by default). */
  oomKills: number;
  /** Host `/proc/pressure/memory` `full avg10` percentage. */
  memPsiFullAvg10: number;
  /** Optional host `/proc/pressure/memory` `some avg10` percentage. */
  memPsiSomeAvg10?: number;
}

export interface HostCpuSnapshot {
  /** Number of physical CPU cores on the host (e.g. 6 for a 6-core Ryzen 5 3600). */
  physicalCores: number;
  /** Current simultaneous active vCPU load on the host. */
  activeVcpuLoad: number;
}

export interface HostThinPoolSnapshot {
  /** Thin pool identifier (e.g. `vg/thinpool`). */
  name: string;
  /** Total thin pool size in GiB. */
  sizeGib: number;
  /** Current LVM-thin data usage percentage (0..100). */
  dataUsedPercent: number;
  /** Current LVM-thin metadata usage percentage (0..100). */
  metadataUsedPercent: number;
}

export interface DensityHostSnapshot {
  /** Generic host identifier (e.g. `pve-test-1`). */
  hostId: string;
  /** Total host physical RAM in MiB. */
  memTotalMib: number;
  /** Current host MemAvailable in MiB. */
  memAvailableMib: number;
  /** Sum of nominal RAM (MiB) of all currently awake VMs on this host. */
  awakeCommittedRamMib: number;
  /** Value of `/sys/kernel/mm/ksm/run` on the host. Must be 0. */
  ksmRun: number;
  /** True when ASH-83 idle RAM reclaim is active and verified on this host. */
  idleReclaimActive: boolean;
  /** Host memory/swap/OOM pressure signals. */
  pressure: HostPressureSnapshot;
  /** Host physical core count and active vCPU load. */
  cpu: HostCpuSnapshot;
  /** Host LVM-thin pool state, or null if unmeasured (fails closed). */
  thinPool: HostThinPoolSnapshot | null;
}

export interface DensityAdmissionRequest {
  /** Nominal RAM of the incoming KVM seat in MiB (e.g. 4096 or 8192). */
  ramMib: number;
  /** Configured vCPUs for the incoming KVM seat (e.g. 2). */
  vcpus: number;
  /** Expected thin-pool NVMe disk consumption in GiB for this seat. */
  diskGib: number;
  /**
   * Fraction of `vcpus` expected to be simultaneously active (in `(0, 1]`).
   * Defaults to `1.0` (fail-safe: a newly booting/launching VM is active).
   */
  activeVcpuWeight?: number;
  /**
   * Optional explicit expected physical RAM footprint in MiB on a reclaimed host.
   * Defaults to `Math.ceil(ramMib / effectiveOvercommitRatio)`.
   */
  expectedPhysicalRamMib?: number;
  /**
   * Optional estimated thin-pool metadata percentage added by this seat (default `0`).
   */
  metadataPercentDelta?: number;
}

export interface DensityAdmissionEvaluation {
  admitted: boolean;
  hostId: string;
  /** Feature flag state (`HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED`). */
  featureEnabled: boolean;
  /** Effective RAM overcommit ratio applied to this decision (`1.0`..`2.0`). */
  effectiveOvercommitRatio: number;
  /** `"reclaimed"` only when both feature flag and host ASH-83 reclaim are active; else `"stock"`. */
  mode: "stock" | "reclaimed";
  /** Primary blocking wall (`"none"` when admitted). */
  blockingWall: BottleneckWall;
  /** Every guard that refused admission (empty when admitted). */
  refusals: DensityAdmissionRefusal[];
  /** Post-admission projections for observability and auditing. */
  projections: {
    usableRamMib: number;
    maxCommittedAwakeRamMib: number;
    projectedCommittedAwakeRamMib: number;
    projectedOvercommitRatio: number;
    expectedFootprintMib: number;
    projectedMemAvailableMib: number;
    maxActiveVcpuBudget: number;
    projectedActiveVcpuLoad: number;
    projectedThinDataPercent: number | null;
    projectedThinMetadataPercent: number | null;
  };
}

export type SeatSleepTier =
  | "awake-stock"
  | "awake-reclaimed"
  | "hibernated-nvme"
  | "cold-offloaded";

export interface DensitySeatSummary {
  /** Nominal configured RAM of the seat in MiB. */
  ramMib: number;
  /** Configured vCPUs of the seat. */
  vcpus: number;
  /** Local NVMe thin-pool consumption in GiB (ignored / forced to 0 for `cold-offloaded`). */
  nvmeDiskGib: number;
  /** Current sleep/reclaim tier. */
  tier: SeatSleepTier;
  /** Optional measured physical host RAM in MiB for awake seats. */
  physicalRamMib?: number;
}

export interface TierAccountingBucket {
  count: number;
  /** Nominal RAM committed in host memory (0 for hibernated & cold-offloaded). */
  committedRamMib: number;
  /** Physical RAM consumed on host (0 for hibernated & cold-offloaded). */
  physicalRamMib: number;
  /** Local NVMe thin-pool disk footprint in GiB (0 for cold-offloaded). */
  nvmeDiskGib: number;
}

export interface TieredSleepAccounting {
  awakeStock: TierAccountingBucket;
  awakeReclaimed: TierAccountingBucket;
  /** Local-NVMe hibernated seats: 0 MiB RAM, >0 GiB local NVMe. */
  hibernatedNvme: TierAccountingBucket;
  /** Cold-offloaded seats: 0 MiB RAM and 0 GiB local NVMe. */
  coldOffloaded: TierAccountingBucket;
  totalSeats: number;
  totalAwakeSeats: number;
  totalAwakeCommittedRamMib: number;
  totalLocalNvmeGib: number;
}

export interface SlotProfile {
  ramMib: number;
  vcpus: number;
  /** Typical simultaneous active vCPU fraction per awake seat (default 0.25). */
  activeVcpuWeight: number;
  /** Local NVMe thin-pool footprint per seat in GiB. */
  diskGib: number;
  /** Estimated LVM-thin metadata percentage per seat (default 0.25). */
  metadataPercentPerSeat: number;
}

export interface RemainingSlotCapacity {
  remainingSlots: number;
  /** Which bottleneck wall hits first as seats are added. */
  firstBottleneckWall: BottleneckWall;
  /** Which wall is currently blocking (0 remaining slots), or `"none"` if slots remain. */
  blockingWall: BottleneckWall;
  byWall: {
    ram: number;
    cpu: number;
    nvmeData: number;
    nvmeMeta: number;
    pressureBlocked: boolean;
  };
}

export interface ServerDensityReport {
  hostId: string;
  featureEnabled: boolean;
  mode: "stock" | "reclaimed";
  effectiveOvercommitRatio: number;
  usableRamMib: number;
  maxCommittedAwakeRamMib: number;
  currentOvercommitRatio: number;
  tiers: TieredSleepAccounting;
  slots4Gib: RemainingSlotCapacity;
  slots8Gib: RemainingSlotCapacity;
  /** Overall primary bottleneck wall for the host (based on 4 GiB standard density packing). */
  firstBottleneckWall: BottleneckWall;
  /** Pressure guard refusals currently active on this host, if any. */
  pressureRefusals: DensityAdmissionRefusal[];
}

export interface ComputeServerDensityOptions {
  env?: EnvLike;
  config?: Partial<DensityAdmissionConfig>;
  profile4Gib?: Partial<SlotProfile>;
  profile8Gib?: Partial<SlotProfile>;
}

export const DEFAULT_SLOT_PROFILE_4GIB: SlotProfile = {
  ramMib: 4096,
  vcpus: 2,
  activeVcpuWeight: 0.25,
  diskGib: 12,
  metadataPercentPerSeat: 0.25,
};

export const DEFAULT_SLOT_PROFILE_8GIB: SlotProfile = {
  ramMib: 8192,
  vcpus: 2,
  activeVcpuWeight: 0.25,
  diskGib: 20,
  metadataPercentPerSeat: 0.25,
};

// ---------------------------------------------------------------------------
// Feature flag & config resolution
// ---------------------------------------------------------------------------

/**
 * Default OFF (`false`) on prod unless `HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED`,
 * `HIVRA_KVM_DENSITY_ENABLED`, or Canonical Git Canary enables it.
 */
export function isReclaimAwareAdmissionEnabled(env: EnvLike = process.env): boolean {
  const raw = env.HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED?.trim().toLowerCase();
  if (raw) return raw === "1" || raw === "true";
  return isKvmDensityBundleActive(env);
}

function parseBoundedFloat(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return fallback;
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function clampFinite(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolves density admission configuration from environment variables and optional
 * overrides. Enforces hard safety bounds (e.g. `memAvailableReserveMib >= 8192`,
 * `reclaimOvercommitRatio <= 2.0`).
 */
export function resolveDensityAdmissionConfig(
  env: EnvLike = process.env,
  overrides?: Partial<DensityAdmissionConfig>,
): DensityAdmissionConfig {
  const enabled =
    typeof overrides?.enabled === "boolean"
      ? overrides.enabled
      : isReclaimAwareAdmissionEnabled(env);

  const envReserve = parseBoundedInt(
    env.HIVRA_DENSITY_MEM_RESERVE_MIB,
    MIN_HOST_MEM_AVAILABLE_RESERVE_MIB,
    MIN_HOST_MEM_AVAILABLE_RESERVE_MIB,
    1_048_576,
  );
  const memAvailableReserveMib = Math.max(
    MIN_HOST_MEM_AVAILABLE_RESERVE_MIB,
    Math.floor(
      clampFinite(
        overrides?.memAvailableReserveMib,
        envReserve,
        MIN_HOST_MEM_AVAILABLE_RESERVE_MIB,
        1_048_576,
      ),
    ),
  );

  const envRatio = parseBoundedFloat(
    env.HIVRA_DENSITY_OVERCOMMIT_RATIO,
    OVERCOMMIT_RATIO_CONSERVATIVE_RECLAIMED,
    OVERCOMMIT_RATIO_STOCK,
    OVERCOMMIT_RATIO_HARD_CEILING,
  );
  const reclaimOvercommitRatio = clampFinite(
    overrides?.reclaimOvercommitRatio,
    envRatio,
    OVERCOMMIT_RATIO_STOCK,
    OVERCOMMIT_RATIO_HARD_CEILING,
  );

  const envMaxActiveVcpu = parseBoundedFloat(
    env.HIVRA_DENSITY_MAX_ACTIVE_VCPU_PER_CORE,
    DEFAULT_MAX_ACTIVE_VCPU_PER_CORE,
    MIN_MAX_ACTIVE_VCPU_PER_CORE,
    MAX_MAX_ACTIVE_VCPU_PER_CORE,
  );
  const maxActiveVcpuPerCore = clampFinite(
    overrides?.maxActiveVcpuPerCore,
    envMaxActiveVcpu,
    MIN_MAX_ACTIVE_VCPU_PER_CORE,
    MAX_MAX_ACTIVE_VCPU_PER_CORE,
  );

  const envThinData = parseBoundedFloat(
    env.HIVRA_DENSITY_MAX_THIN_DATA_PERCENT,
    DEFAULT_MAX_THIN_DATA_PERCENT,
    10,
    90,
  );
  const maxThinDataPercent = clampFinite(overrides?.maxThinDataPercent, envThinData, 10, 90);

  const envThinMeta = parseBoundedFloat(
    env.HIVRA_DENSITY_MAX_THIN_METADATA_PERCENT,
    DEFAULT_MAX_THIN_METADATA_PERCENT,
    10,
    80,
  );
  const maxThinMetadataPercent = clampFinite(overrides?.maxThinMetadataPercent, envThinMeta, 10, 80);

  const envPsiFull = parseBoundedFloat(
    env.HIVRA_DENSITY_MAX_MEM_PSI_FULL_AVG10,
    DEFAULT_MAX_MEM_PSI_FULL_AVG10,
    0,
    100,
  );
  const maxMemPsiFullAvg10 = clampFinite(overrides?.maxMemPsiFullAvg10, envPsiFull, 0, 100);

  const envPsiSome = parseBoundedFloat(
    env.HIVRA_DENSITY_MAX_MEM_PSI_SOME_AVG10,
    DEFAULT_MAX_MEM_PSI_SOME_AVG10,
    0,
    100,
  );
  const maxMemPsiSomeAvg10 = clampFinite(overrides?.maxMemPsiSomeAvg10, envPsiSome, 0, 100);

  const maxHostSwapOutPages = Math.floor(
    clampFinite(overrides?.maxHostSwapOutPages, DEFAULT_MAX_HOST_SWAP_OUT_PAGES, 0, 1_000_000),
  );
  const maxHostOomKills = Math.floor(
    clampFinite(overrides?.maxHostOomKills, DEFAULT_MAX_HOST_OOM_KILLS, 0, 1_000_000),
  );

  return {
    enabled,
    memAvailableReserveMib,
    reclaimOvercommitRatio,
    maxActiveVcpuPerCore,
    maxThinDataPercent,
    maxThinMetadataPercent,
    maxMemPsiFullAvg10,
    maxMemPsiSomeAvg10,
    maxHostSwapOutPages,
    maxHostOomKills,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function resolveEffectiveMode(
  config: DensityAdmissionConfig,
  idleReclaimActive: boolean,
): { mode: "stock" | "reclaimed"; ratio: number } {
  if (!config.enabled || !idleReclaimActive) {
    return { mode: "stock", ratio: OVERCOMMIT_RATIO_STOCK };
  }
  const ratio = Math.min(
    OVERCOMMIT_RATIO_HARD_CEILING,
    Math.max(OVERCOMMIT_RATIO_STOCK, config.reclaimOvercommitRatio),
  );
  return {
    mode: ratio > OVERCOMMIT_RATIO_STOCK ? "reclaimed" : "stock",
    ratio,
  };
}

function evaluatePressureGuards(
  host: DensityHostSnapshot,
  config: DensityAdmissionConfig,
): DensityAdmissionRefusal[] {
  const refusals: DensityAdmissionRefusal[] = [];

  if (host.ksmRun !== 0) {
    refusals.push({
      code: "ksm_enabled",
      wall: "pressure",
      detail: `Host KSM must be 0 (got ${String(host.ksmRun)}).`,
    });
  }

  if (!isNonNegativeFinite(host.pressure.swapOutPages) || host.pressure.swapOutPages > config.maxHostSwapOutPages) {
    refusals.push({
      code: "host_swap_out_detected",
      wall: "pressure",
      detail: `Host swap-out pages ${String(host.pressure.swapOutPages)} exceeds limit ${config.maxHostSwapOutPages}.`,
    });
  }

  if (!isNonNegativeFinite(host.pressure.oomKills) || host.pressure.oomKills > config.maxHostOomKills) {
    refusals.push({
      code: "host_oom_detected",
      wall: "pressure",
      detail: `Host OOM kills ${String(host.pressure.oomKills)} exceeds limit ${config.maxHostOomKills}.`,
    });
  }

  if (
    !isNonNegativeFinite(host.pressure.memPsiFullAvg10) ||
    host.pressure.memPsiFullAvg10 > config.maxMemPsiFullAvg10 + FLOAT_EPSILON
  ) {
    refusals.push({
      code: "host_mem_psi_pressure",
      wall: "pressure",
      detail: `Host memory PSI full avg10 ${String(host.pressure.memPsiFullAvg10)} exceeds limit ${config.maxMemPsiFullAvg10}.`,
    });
  } else if (
    host.pressure.memPsiSomeAvg10 !== undefined &&
    (!isNonNegativeFinite(host.pressure.memPsiSomeAvg10) ||
      host.pressure.memPsiSomeAvg10 > config.maxMemPsiSomeAvg10 + FLOAT_EPSILON)
  ) {
    refusals.push({
      code: "host_mem_psi_pressure",
      wall: "pressure",
      detail: `Host memory PSI some avg10 ${String(host.pressure.memPsiSomeAvg10)} exceeds limit ${config.maxMemPsiSomeAvg10}.`,
    });
  }

  return refusals;
}

const WALL_PRIORITY: readonly Exclude<BottleneckWall, "none">[] = [
  "pressure",
  "nvme-meta",
  "nvme-data",
  "ram",
  "cpu",
];

function selectPrimaryWall(refusals: readonly DensityAdmissionRefusal[]): BottleneckWall {
  if (refusals.length === 0) return "none";
  const present = new Set(refusals.map((r) => r.wall));
  for (const wall of WALL_PRIORITY) {
    if (present.has(wall)) return wall;
  }
  return refusals[0].wall;
}

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

// ---------------------------------------------------------------------------
// Core Multi-Dimensional Admission Evaluator
// ---------------------------------------------------------------------------

/**
 * Evaluates whether a host can admit a new KVM seat while enforcing all four
 * host walls simultaneously (RAM/reclaim/pressure, CPU core contention,
 * LVM-thin data watermark, and LVM-thin metadata watermark).
 */
export function evaluateDensityAdmission(
  host: DensityHostSnapshot,
  request: DensityAdmissionRequest,
  options: { env?: EnvLike; config?: Partial<DensityAdmissionConfig> } = {},
): DensityAdmissionEvaluation {
  const config = resolveDensityAdmissionConfig(options.env, options.config);
  const { mode, ratio: effectiveOvercommitRatio } = resolveEffectiveMode(config, host.idleReclaimActive);

  const refusals: DensityAdmissionRefusal[] = [];

  // Validate core host & request numbers (fail-closed on bad telemetry).
  const hostValid =
    isPositiveFinite(host.memTotalMib) &&
    isNonNegativeFinite(host.memAvailableMib) &&
    host.memAvailableMib <= host.memTotalMib &&
    isNonNegativeFinite(host.awakeCommittedRamMib) &&
    isPositiveFinite(host.cpu.physicalCores) &&
    isNonNegativeFinite(host.cpu.activeVcpuLoad);

  const activeWeight = request.activeVcpuWeight ?? 1.0;
  const metaDelta = request.metadataPercentDelta ?? 0;
  const requestValid =
    isPositiveFinite(request.ramMib) &&
    isPositiveFinite(request.vcpus) &&
    isNonNegativeFinite(request.diskGib) &&
    isPositiveFinite(activeWeight) &&
    activeWeight <= 1.0 &&
    isNonNegativeFinite(metaDelta) &&
    (request.expectedPhysicalRamMib === undefined || isPositiveFinite(request.expectedPhysicalRamMib));

  const usableRamMib = hostValid
    ? Math.max(0, Math.floor(host.memTotalMib) - config.memAvailableReserveMib)
    : 0;
  const maxCommittedAwakeRamMib = Math.floor(usableRamMib * effectiveOvercommitRatio);
  const expectedFootprintMib = requestValid
    ? request.expectedPhysicalRamMib !== undefined
      ? Math.ceil(request.expectedPhysicalRamMib)
      : effectiveOvercommitRatio > OVERCOMMIT_RATIO_STOCK
        ? Math.ceil(request.ramMib / effectiveOvercommitRatio)
        : Math.ceil(request.ramMib)
    : 0;

  const projectedCommittedAwakeRamMib =
    hostValid && requestValid ? host.awakeCommittedRamMib + request.ramMib : 0;
  const projectedOvercommitRatio =
    usableRamMib > 0 ? round2(projectedCommittedAwakeRamMib / usableRamMib) : 0;
  const projectedMemAvailableMib =
    hostValid && requestValid ? host.memAvailableMib - expectedFootprintMib : 0;

  const maxActiveVcpuBudget = hostValid
    ? round2(host.cpu.physicalCores * config.maxActiveVcpuPerCore)
    : 0;
  const projectedActiveVcpuLoad =
    hostValid && requestValid ? round2(host.cpu.activeVcpuLoad + request.vcpus * activeWeight) : 0;

  const thinPoolValid =
    host.thinPool !== null &&
    isPositiveFinite(host.thinPool.sizeGib) &&
    isNonNegativeFinite(host.thinPool.dataUsedPercent) &&
    host.thinPool.dataUsedPercent <= 100 &&
    isNonNegativeFinite(host.thinPool.metadataUsedPercent) &&
    host.thinPool.metadataUsedPercent <= 100;

  const projectedThinDataPercent =
    thinPoolValid && requestValid && host.thinPool
      ? round2(host.thinPool.dataUsedPercent + (request.diskGib / host.thinPool.sizeGib) * 100)
      : null;
  const projectedThinMetadataPercent =
    thinPoolValid && requestValid && host.thinPool
      ? round2(host.thinPool.metadataUsedPercent + metaDelta)
      : null;

  if (!hostValid || !requestValid) {
    refusals.push({
      code: "invalid_input",
      wall: "pressure",
      detail: "Host telemetry or admission request contains invalid or out-of-range values.",
    });
  } else {
    // Wall 1a: KSM === 0 and host pressure (swap-out / OOM / memory PSI)
    refusals.push(...evaluatePressureGuards(host, config));

    // Wall 1b: Physical RAM >= 8 GiB MemAvailable reserve
    if (
      host.memAvailableMib < config.memAvailableReserveMib ||
      projectedMemAvailableMib < config.memAvailableReserveMib
    ) {
      refusals.push({
        code: "mem_available_reserve_breached",
        wall: "ram",
        detail: `Projected MemAvailable ${projectedMemAvailableMib} MiB drops below mandatory ${config.memAvailableReserveMib} MiB reserve.`,
      });
    }

    // Wall 1c: Reclaim-aware hard overcommit ratio (1.0x stock / 1.5x conservative / 2.0x hard ceiling)
    if (projectedCommittedAwakeRamMib > maxCommittedAwakeRamMib) {
      refusals.push({
        code: "ram_overcommit_ratio_exceeded",
        wall: "ram",
        detail: `Projected awake committed RAM ${projectedCommittedAwakeRamMib} MiB exceeds ${effectiveOvercommitRatio}x cap (${maxCommittedAwakeRamMib} MiB).`,
      });
    }

    // Wall 2: CPU Core Contention Guard
    const rawProjectedCpu = host.cpu.activeVcpuLoad + request.vcpus * activeWeight;
    const rawCpuBudget = host.cpu.physicalCores * config.maxActiveVcpuPerCore;
    if (rawProjectedCpu > rawCpuBudget + FLOAT_EPSILON) {
      refusals.push({
        code: "cpu_core_contention",
        wall: "cpu",
        detail: `Projected active vCPU load ${round2(rawProjectedCpu)} exceeds ${round2(rawCpuBudget)} budget across ${host.cpu.physicalCores} physical cores.`,
      });
    }

    // Wall 3: LVM-Thin Storage Guard (data <= 75% AND metadata <= 60%)
    if (!thinPoolValid || !host.thinPool) {
      refusals.push({
        code: "thin_pool_unmeasured",
        wall: "nvme-data",
        detail: "Host LVM-thin pool telemetry is missing or invalid; refusing fail-closed.",
      });
    } else {
      const rawProjectedData =
        host.thinPool.dataUsedPercent + (request.diskGib / host.thinPool.sizeGib) * 100;
      if (
        host.thinPool.dataUsedPercent > config.maxThinDataPercent + FLOAT_EPSILON ||
        rawProjectedData > config.maxThinDataPercent + FLOAT_EPSILON
      ) {
        refusals.push({
          code: "thin_data_watermark_exceeded",
          wall: "nvme-data",
          detail: `Projected thin-pool data usage ${round2(rawProjectedData)}% exceeds ${config.maxThinDataPercent}% watermark.`,
        });
      }

      const rawProjectedMeta = host.thinPool.metadataUsedPercent + metaDelta;
      if (
        host.thinPool.metadataUsedPercent > config.maxThinMetadataPercent + FLOAT_EPSILON ||
        rawProjectedMeta > config.maxThinMetadataPercent + FLOAT_EPSILON
      ) {
        refusals.push({
          code: "thin_metadata_watermark_exceeded",
          wall: "nvme-meta",
          detail: `Projected thin-pool metadata usage ${round2(rawProjectedMeta)}% exceeds ${config.maxThinMetadataPercent}% watermark.`,
        });
      }
    }
  }

  return {
    admitted: refusals.length === 0,
    hostId: host.hostId,
    featureEnabled: config.enabled,
    effectiveOvercommitRatio,
    mode,
    blockingWall: selectPrimaryWall(refusals),
    refusals,
    projections: {
      usableRamMib,
      maxCommittedAwakeRamMib,
      projectedCommittedAwakeRamMib,
      projectedOvercommitRatio,
      expectedFootprintMib,
      projectedMemAvailableMib,
      maxActiveVcpuBudget,
      projectedActiveVcpuLoad,
      projectedThinDataPercent,
      projectedThinMetadataPercent,
    },
  };
}

// ---------------------------------------------------------------------------
// Tiered Sleep Accounting & Server Density Report
// ---------------------------------------------------------------------------

function emptyBucket(): TierAccountingBucket {
  return { count: 0, committedRamMib: 0, physicalRamMib: 0, nvmeDiskGib: 0 };
}

/**
 * Aggregates seats across the four density tiers:
 *  - Awake Stock (full nominal RAM + local NVMe)
 *  - Awake Reclaimed (nominal RAM committed, lower physical RSS + local NVMe)
 *  - Local-NVMe Hibernated (0 MiB RAM + local NVMe)
 *  - Cold-Offloaded (0 MiB RAM + 0 GiB local NVMe)
 */
export function summarizeTieredSeats(seats: readonly DensitySeatSummary[]): TieredSleepAccounting {
  const awakeStock = emptyBucket();
  const awakeReclaimed = emptyBucket();
  const hibernatedNvme = emptyBucket();
  const coldOffloaded = emptyBucket();

  for (const seat of seats) {
    const ram = isNonNegativeFinite(seat.ramMib) ? seat.ramMib : 0;
    const disk = isNonNegativeFinite(seat.nvmeDiskGib) ? seat.nvmeDiskGib : 0;
    const phys = isNonNegativeFinite(seat.physicalRamMib) ? seat.physicalRamMib : ram;

    switch (seat.tier) {
      case "awake-stock":
        awakeStock.count += 1;
        awakeStock.committedRamMib += ram;
        awakeStock.physicalRamMib += phys;
        awakeStock.nvmeDiskGib += disk;
        break;
      case "awake-reclaimed":
        awakeReclaimed.count += 1;
        awakeReclaimed.committedRamMib += ram;
        awakeReclaimed.physicalRamMib += phys;
        awakeReclaimed.nvmeDiskGib += disk;
        break;
      case "hibernated-nvme":
        // Hibernated seats hold 0 MiB host RAM; they occupy local NVMe only.
        hibernatedNvme.count += 1;
        hibernatedNvme.nvmeDiskGib += disk;
        break;
      case "cold-offloaded":
        // Cold-offloaded seats hold 0 MiB host RAM and 0 GiB local NVMe.
        coldOffloaded.count += 1;
        break;
    }
  }

  awakeStock.nvmeDiskGib = round2(awakeStock.nvmeDiskGib);
  awakeReclaimed.nvmeDiskGib = round2(awakeReclaimed.nvmeDiskGib);
  hibernatedNvme.nvmeDiskGib = round2(hibernatedNvme.nvmeDiskGib);

  const totalAwakeSeats = awakeStock.count + awakeReclaimed.count;
  const totalSeats = totalAwakeSeats + hibernatedNvme.count + coldOffloaded.count;
  const totalAwakeCommittedRamMib = awakeStock.committedRamMib + awakeReclaimed.committedRamMib;
  const totalLocalNvmeGib = round2(
    awakeStock.nvmeDiskGib + awakeReclaimed.nvmeDiskGib + hibernatedNvme.nvmeDiskGib,
  );

  return {
    awakeStock,
    awakeReclaimed,
    hibernatedNvme,
    coldOffloaded,
    totalSeats,
    totalAwakeSeats,
    totalAwakeCommittedRamMib,
    totalLocalNvmeGib,
  };
}

function computeRemainingSlotsForProfile(
  host: DensityHostSnapshot,
  awakeCommittedRamMib: number,
  config: DensityAdmissionConfig,
  effectiveOvercommitRatio: number,
  pressureBlocked: boolean,
  profile: SlotProfile,
): RemainingSlotCapacity {
  const usableRamMib = Math.max(0, Math.floor(host.memTotalMib) - config.memAvailableReserveMib);
  const maxCommittedMib = Math.floor(usableRamMib * effectiveOvercommitRatio);

  // Wall 1: RAM (both live MemAvailable reserve and committed overcommit cap)
  const availHeadroomMib = Math.max(0, host.memAvailableMib - config.memAvailableReserveMib);
  const expectedFootprintMib =
    effectiveOvercommitRatio > OVERCOMMIT_RATIO_STOCK
      ? Math.ceil(profile.ramMib / effectiveOvercommitRatio)
      : Math.ceil(profile.ramMib);
  const slotsByMemAvailable =
    expectedFootprintMib > 0 ? Math.floor(availHeadroomMib / expectedFootprintMib) : 0;

  const commitHeadroomMib = Math.max(0, maxCommittedMib - awakeCommittedRamMib);
  const slotsByOvercommit = profile.ramMib > 0 ? Math.floor(commitHeadroomMib / profile.ramMib) : 0;
  const ramSlots = Math.max(0, Math.min(slotsByMemAvailable, slotsByOvercommit));

  // Wall 2: CPU core contention
  const maxActiveVcpuBudget = host.cpu.physicalCores * config.maxActiveVcpuPerCore;
  const cpuHeadroom = Math.max(0, maxActiveVcpuBudget - host.cpu.activeVcpuLoad);
  const vcpuPerSeat = profile.vcpus * profile.activeVcpuWeight;
  const cpuSlots = vcpuPerSeat > 0 ? Math.max(0, Math.floor((cpuHeadroom + FLOAT_EPSILON) / vcpuPerSeat)) : Number.POSITIVE_INFINITY;

  // Wall 3a & 3b: LVM-thin data (<= 75%) and metadata (<= 60%)
  let nvmeDataSlots = 0;
  let nvmeMetaSlots = 0;
  if (
    host.thinPool &&
    isPositiveFinite(host.thinPool.sizeGib) &&
    isNonNegativeFinite(host.thinPool.dataUsedPercent) &&
    isNonNegativeFinite(host.thinPool.metadataUsedPercent)
  ) {
    const dataPercentHeadroom = Math.max(0, config.maxThinDataPercent - host.thinPool.dataUsedPercent);
    const dataGibHeadroom = (dataPercentHeadroom / 100) * host.thinPool.sizeGib;
    nvmeDataSlots =
      profile.diskGib > 0
        ? Math.max(0, Math.floor((dataGibHeadroom + FLOAT_EPSILON) / profile.diskGib))
        : Number.POSITIVE_INFINITY;

    if (host.thinPool.metadataUsedPercent > config.maxThinMetadataPercent + FLOAT_EPSILON) {
      nvmeMetaSlots = 0;
    } else {
      const metaPercentHeadroom = Math.max(
        0,
        config.maxThinMetadataPercent - host.thinPool.metadataUsedPercent,
      );
      nvmeMetaSlots =
        profile.metadataPercentPerSeat > 0
          ? Math.max(0, Math.floor((metaPercentHeadroom + FLOAT_EPSILON) / profile.metadataPercentPerSeat))
          : Number.POSITIVE_INFINITY;
    }
  }

  const minWallSlots = Math.min(ramSlots, cpuSlots, nvmeDataSlots, nvmeMetaSlots);
  const remainingSlots = pressureBlocked ? 0 : Number.isFinite(minWallSlots) ? minWallSlots : 0;

  let firstBottleneckWall: BottleneckWall = "none";
  if (pressureBlocked) {
    firstBottleneckWall = "pressure";
  } else if (Number.isFinite(minWallSlots)) {
    // Tie-break order matches safety criticality: nvme-meta > nvme-data > ram > cpu
    const candidates: Array<{ wall: Exclude<BottleneckWall, "none" | "pressure">; slots: number }> = [
      { wall: "nvme-meta", slots: nvmeMetaSlots },
      { wall: "nvme-data", slots: nvmeDataSlots },
      { wall: "ram", slots: ramSlots },
      { wall: "cpu", slots: cpuSlots },
    ];
    for (const candidate of candidates) {
      if (candidate.slots === minWallSlots) {
        firstBottleneckWall = candidate.wall;
        break;
      }
    }
  }

  const blockingWall: BottleneckWall = remainingSlots === 0 ? firstBottleneckWall : "none";

  return {
    remainingSlots,
    firstBottleneckWall,
    blockingWall,
    byWall: {
      ram: ramSlots,
      cpu: Number.isFinite(cpuSlots) ? cpuSlots : 0,
      nvmeData: Number.isFinite(nvmeDataSlots) ? nvmeDataSlots : 0,
      nvmeMeta: Number.isFinite(nvmeMetaSlots) ? nvmeMetaSlots : 0,
      pressureBlocked,
    },
  };
}

/**
 * Computes a complete tiered density report for one host, tracking Awake Stock,
 * Awake Reclaimed, Local-NVMe Hibernated (0 MiB RAM), and Cold-Offloaded
 * (0 MiB RAM + 0 GiB NVMe) seats, plus exact remaining 4 GiB and 8 GiB KVM
 * slots and which bottleneck wall hits first.
 */
export function computeServerDensityReport(
  host: DensityHostSnapshot,
  seats: readonly DensitySeatSummary[],
  options: ComputeServerDensityOptions = {},
): ServerDensityReport {
  const config = resolveDensityAdmissionConfig(options.env, options.config);
  const { mode, ratio: effectiveOvercommitRatio } = resolveEffectiveMode(config, host.idleReclaimActive);

  const tiers = summarizeTieredSeats(seats);
  // Use the greater of the snapshot's awakeCommittedRamMib and the seat list sum (fail-closed).
  const awakeCommittedRamMib = Math.max(
    isNonNegativeFinite(host.awakeCommittedRamMib) ? host.awakeCommittedRamMib : 0,
    tiers.totalAwakeCommittedRamMib,
  );

  const usableRamMib = isPositiveFinite(host.memTotalMib)
    ? Math.max(0, Math.floor(host.memTotalMib) - config.memAvailableReserveMib)
    : 0;
  const maxCommittedAwakeRamMib = Math.floor(usableRamMib * effectiveOvercommitRatio);
  const currentOvercommitRatio =
    usableRamMib > 0 ? round2(awakeCommittedRamMib / usableRamMib) : 0;

  const pressureRefusals = evaluatePressureGuards(host, config);
  const pressureBlocked = pressureRefusals.length > 0;

  const profile4Gib: SlotProfile = { ...DEFAULT_SLOT_PROFILE_4GIB, ...options.profile4Gib };
  const profile8Gib: SlotProfile = { ...DEFAULT_SLOT_PROFILE_8GIB, ...options.profile8Gib };

  const slots4Gib = computeRemainingSlotsForProfile(
    host,
    awakeCommittedRamMib,
    config,
    effectiveOvercommitRatio,
    pressureBlocked,
    profile4Gib,
  );
  const slots8Gib = computeRemainingSlotsForProfile(
    host,
    awakeCommittedRamMib,
    config,
    effectiveOvercommitRatio,
    pressureBlocked,
    profile8Gib,
  );

  return {
    hostId: host.hostId,
    featureEnabled: config.enabled,
    mode,
    effectiveOvercommitRatio,
    usableRamMib,
    maxCommittedAwakeRamMib,
    currentOvercommitRatio,
    tiers,
    slots4Gib,
    slots8Gib,
    firstBottleneckWall: slots4Gib.firstBottleneckWall,
    pressureRefusals,
  };
}
