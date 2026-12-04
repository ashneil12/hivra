/**
 * Safe, zero-downtime idle RAM reclaim for Proxmox KVMs (ASH-83 / HIVR-52).
 *
 * Applies to BOTH existing running KVMs and newly provisioned KVMs without
 * restarting the guest, modifying sealed host provisioner bundles, or adding
 * database migrations.
 *
 * Safety invariants (verified in HIVR-52):
 *  - Default OFF behind HIVRA_IDLE_RAM_RECLAIM_ENABLED (opt-in / Canary-ready).
 *  - Enforces minimum idle threshold (default 15 min) and per-VM cooldown
 *    (default 60 min) so an idle VM is never trimmed in a tight loop.
 *  - Refuses if host KSM (/sys/kernel/mm/ksm/run) is enabled (no cross-tenant
 *    content deduplication).
 *  - Refuses if host I/O or memory PSI or CPU iowait is under pressure.
 *  - Verifies QEMU has virtio-balloon free-page-reporting=on before touching
 *    the guest.
 *  - NEVER changes balloon minimum/target, NEVER modifies swap/zram, and NEVER
 *    runs periodic compaction.
 *  - Uses bounded `qm guest exec` inside the running guest (zero downtime) to
 *    lower page_reporting_order from 9 -> 2 (idempotent) and perform a single
 *    clean page-cache drop (`echo 1 > /proc/sys/vm/drop_caches`).
 *  - Provides a clean rollback script restoring page_reporting_order -> 9.
 *
 * Pure module (no `server-only` import) so unit tests can exercise eligibility,
 * script generation, syntax validation, and receipt parsing directly.
 */

import { shellQuote } from "./proxmox-target";
import { buildVmidBoundGuestExecPrelude } from "./vmid-bound-guest-exec";
import { isKvmDensityBundleActive } from "./capacity/density-rollout";

export const IDLE_RAM_RECLAIM_RESULT_PREFIX = "HIVRA_IDLE_RAM_RECLAIM_RESULT ";
export const IDLE_RAM_RECLAIM_ROLLBACK_PREFIX = "HIVRA_IDLE_RAM_RECLAIM_ROLLBACK ";

export const DEFAULT_IDLE_RAM_RECLAIM_THRESHOLD_MS = 15 * 60 * 1000;
export const DEFAULT_IDLE_RAM_RECLAIM_COOLDOWN_MS = 60 * 60 * 1000;

export const MIN_IDLE_RAM_RECLAIM_THRESHOLD_MS = 60 * 1000;
export const MAX_IDLE_RAM_RECLAIM_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export const MIN_IDLE_RAM_RECLAIM_COOLDOWN_MS = 5 * 60 * 1000;
export const MAX_IDLE_RAM_RECLAIM_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** 16 KiB reporting blocks on 4 KiB pages (HIVR-52 measured sweet spot). */
export const TARGET_PAGE_REPORTING_ORDER = 2;
/** Linux kernel default (2 MiB blocks on 4 KiB pages), restored on rollback. */
export const DEFAULT_PAGE_REPORTING_ORDER = 9;

/** Host pressure guard defaults (fail-closed if exceeded). */
export const DEFAULT_MAX_IO_PSI_AVG10 = 10;
export const DEFAULT_MAX_MEM_PSI_AVG10 = 5;
export const DEFAULT_MAX_HOST_IOWAIT_PERCENT = 15;
export const DEFAULT_QGA_TIMEOUT_SECONDS = 15;

const MIN_VMID = 100;
const MAX_VMID = 999_999_999;
const BINDING_TAG_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const CLOCK_SKEW_MS = 60 * 1000;

export type EnvLike = Record<string, string | undefined>;

export interface IdleRamReclaimConfig {
  enabled: boolean;
  idleThresholdMs: number;
  reclaimCooldownMs: number;
}

export type IdleRamReclaimSkipReason =
  | "feature_disabled"
  | "not_running"
  | "operation_in_flight"
  | "not_awake"
  | "unmanaged_host"
  | "invalid_vmid"
  | "active_turn"
  | "provisioning"
  | "unknown_last_activity"
  | "idle_threshold_not_met"
  | "cooldown_active"
  | "invalid_last_reclaimed_at";

export interface IdleRamReclaimCandidate {
  status?: string | null;
  operation_kind?: string | null;
  sleep_state?: string | null;
  proxmox_host?: string | null;
  vmid?: number | string | null;
  /** Epoch ms, ISO string, or Date of the most recent user/agent activity. */
  lastActivityAt?: number | string | Date | null;
  /** Epoch ms, ISO string, or Date of the most recent reclaim run, if any. */
  lastReclaimedAt?: number | string | Date | null;
  /** True when the agent is mid-turn / streaming a response. */
  activeTurn?: boolean | null;
  /** True when the VM is currently being provisioned or booted. */
  provisioning?: boolean | null;
}

export interface EvaluateIdleRamReclaimOptions {
  nowMs?: number;
  env?: EnvLike;
  config?: Partial<IdleRamReclaimConfig>;
}

export interface IdleRamReclaimEligibility {
  eligible: boolean;
  reasons: IdleRamReclaimSkipReason[];
  idleMs: number | null;
  cooldownRemainingMs: number;
  vmid: number | null;
  proxmoxHost: string | null;
}

export interface IdleRamReclaimScriptInput {
  vmid: number;
  /** Optional Hivra binding tag; verified against `qm config` when supplied. */
  bindingTag?: string | null;
  /** Target page_reporting_order (default 2). */
  targetOrder?: number;
  /** Whether to execute one-shot clean page cache drop (`echo 1 > /proc/sys/vm/drop_caches`). */
  dropCleanCache?: boolean;
  /** Max allowed host `/proc/pressure/io` `some avg10` before skipping. */
  maxIoPsiAvg10?: number;
  /** Max allowed host `/proc/pressure/memory` `full avg10` before skipping. */
  maxMemPsiAvg10?: number;
  /** Max allowed host CPU iowait percentage before skipping. */
  maxHostIowaitPercent?: number;
  /** Bounded timeout in seconds for `qm guest exec`. */
  qgaTimeoutSeconds?: number;
}

export interface IdleRamReclaimRollbackInput {
  vmid: number;
  /** Optional Hivra binding tag; verified against `qm config` when supplied. */
  bindingTag?: string | null;
  /** Order to restore (default 9). */
  restoreOrder?: number;
  /** Bounded timeout in seconds for `qm guest exec`. */
  qgaTimeoutSeconds?: number;
}

export interface IdleRamReclaimReceipt {
  ok: boolean;
  vmid: number;
  beforePssKib: number | null;
  orderBefore: number | null;
  orderAfter: number | null;
  cacheDropped: boolean;
  skippedReason: string | null;
}

export interface IdleRamReclaimRollbackReceipt {
  ok: boolean;
  vmid: number;
  orderBefore: number | null;
  orderAfter: number | null;
  restored: boolean;
  skippedReason: string | null;
}

// ---------------------------------------------------------------------------
// Feature flag & configuration
// ---------------------------------------------------------------------------

/**
 * Default OFF (`false`) on prod unless `HIVRA_IDLE_RAM_RECLAIM_ENABLED`,
 * `HIVRA_KVM_DENSITY_ENABLED`, or Canonical Git Canary enables it.
 */
export function isIdleRamReclaimEnabled(env: EnvLike = process.env): boolean {
  const raw = env.HIVRA_IDLE_RAM_RECLAIM_ENABLED?.trim().toLowerCase();
  if (raw) return raw === "1" || raw === "true";
  return isKvmDensityBundleActive(env);
}

function parseBoundedEnvMs(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^[0-9]+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export function resolveIdleRamReclaimConfig(
  env: EnvLike = process.env,
  overrides?: Partial<IdleRamReclaimConfig>,
): IdleRamReclaimConfig {
  const enabled =
    typeof overrides?.enabled === "boolean"
      ? overrides.enabled
      : isIdleRamReclaimEnabled(env);

  const idleThresholdMs =
    typeof overrides?.idleThresholdMs === "number" &&
    Number.isFinite(overrides.idleThresholdMs) &&
    overrides.idleThresholdMs >= MIN_IDLE_RAM_RECLAIM_THRESHOLD_MS &&
    overrides.idleThresholdMs <= MAX_IDLE_RAM_RECLAIM_THRESHOLD_MS
      ? Math.floor(overrides.idleThresholdMs)
      : parseBoundedEnvMs(
          env.HIVRA_IDLE_RAM_RECLAIM_IDLE_THRESHOLD_MS,
          DEFAULT_IDLE_RAM_RECLAIM_THRESHOLD_MS,
          MIN_IDLE_RAM_RECLAIM_THRESHOLD_MS,
          MAX_IDLE_RAM_RECLAIM_THRESHOLD_MS,
        );

  const reclaimCooldownMs =
    typeof overrides?.reclaimCooldownMs === "number" &&
    Number.isFinite(overrides.reclaimCooldownMs) &&
    overrides.reclaimCooldownMs >= MIN_IDLE_RAM_RECLAIM_COOLDOWN_MS &&
    overrides.reclaimCooldownMs <= MAX_IDLE_RAM_RECLAIM_COOLDOWN_MS
      ? Math.floor(overrides.reclaimCooldownMs)
      : parseBoundedEnvMs(
          env.HIVRA_IDLE_RAM_RECLAIM_COOLDOWN_MS,
          DEFAULT_IDLE_RAM_RECLAIM_COOLDOWN_MS,
          MIN_IDLE_RAM_RECLAIM_COOLDOWN_MS,
          MAX_IDLE_RAM_RECLAIM_COOLDOWN_MS,
        );

  return { enabled, idleThresholdMs, reclaimCooldownMs };
}

// ---------------------------------------------------------------------------
// Eligibility guard (fail-closed)
// ---------------------------------------------------------------------------

function parseVmid(value: number | string | null | undefined): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= MIN_VMID && value <= MAX_VMID
      ? value
      : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[0-9]{3,9}$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return parsed >= MIN_VMID && parsed <= MAX_VMID ? parsed : null;
  }
  return null;
}

function parseTimestampMs(value: number | string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return null;
}

/**
 * Pure, fail-closed eligibility check for idle RAM reclaim.
 *
 * Works identically for both existing running KVMs and newly provisioned KVMs.
 * Any missing, unknown, or active-work signal causes the VM to be skipped.
 */
export function evaluateIdleRamReclaimEligibility(
  candidate: IdleRamReclaimCandidate,
  options: EvaluateIdleRamReclaimOptions = {},
): IdleRamReclaimEligibility {
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const config = resolveIdleRamReclaimConfig(options.env ?? process.env, options.config);
  const reasons: IdleRamReclaimSkipReason[] = [];

  const proxmoxHost = candidate.proxmox_host?.trim() || null;
  const vmid = parseVmid(candidate.vmid);

  if (!config.enabled) {
    reasons.push("feature_disabled");
  }
  if (candidate.status !== "running") {
    reasons.push("not_running");
  }
  if (candidate.operation_kind !== null && candidate.operation_kind !== undefined && candidate.operation_kind !== "") {
    reasons.push("operation_in_flight");
  }
  if (candidate.sleep_state !== "awake") {
    reasons.push("not_awake");
  }
  if (!proxmoxHost) {
    reasons.push("unmanaged_host");
  }
  if (vmid === null) {
    reasons.push("invalid_vmid");
  }
  if (candidate.activeTurn === true) {
    reasons.push("active_turn");
  }
  if (candidate.provisioning === true) {
    reasons.push("provisioning");
  }

  let idleMs: number | null = null;
  const lastActivityMs = parseTimestampMs(candidate.lastActivityAt);
  if (lastActivityMs === null || lastActivityMs - nowMs > CLOCK_SKEW_MS) {
    reasons.push("unknown_last_activity");
  } else {
    idleMs = Math.max(0, nowMs - lastActivityMs);
    if (idleMs < config.idleThresholdMs) {
      reasons.push("idle_threshold_not_met");
    }
  }

  let cooldownRemainingMs = 0;
  if (candidate.lastReclaimedAt !== null && candidate.lastReclaimedAt !== undefined) {
    const lastReclaimedMs = parseTimestampMs(candidate.lastReclaimedAt);
    if (lastReclaimedMs === null || lastReclaimedMs - nowMs > CLOCK_SKEW_MS) {
      reasons.push("invalid_last_reclaimed_at");
    } else {
      const elapsedMs = Math.max(0, nowMs - lastReclaimedMs);
      if (elapsedMs < config.reclaimCooldownMs) {
        cooldownRemainingMs = config.reclaimCooldownMs - elapsedMs;
        reasons.push("cooldown_active");
      }
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    idleMs,
    cooldownRemainingMs,
    vmid,
    proxmoxHost,
  };
}

// ---------------------------------------------------------------------------
// Host + QGA script builders
// ---------------------------------------------------------------------------

function assertValidVmid(vmid: number): void {
  if (!Number.isSafeInteger(vmid) || vmid < MIN_VMID || vmid > MAX_VMID) {
    throw new Error(`Invalid idle RAM reclaim VMID: ${String(vmid)}`);
  }
}

function assertValidOptionalBindingTag(bindingTag: string | null | undefined): string {
  if (bindingTag === null || bindingTag === undefined || bindingTag === "") {
    return "";
  }
  if (typeof bindingTag !== "string" || !BINDING_TAG_PATTERN.test(bindingTag)) {
    throw new Error("Invalid idle RAM reclaim binding tag.");
  }
  return bindingTag;
}

function assertValidOrder(order: number, label: string): number {
  if (!Number.isSafeInteger(order) || order < 0 || order > 10) {
    throw new Error(`Invalid ${label}: ${String(order)}`);
  }
  return order;
}

function assertPositiveNumber(value: number, label: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return value;
}

function assertBoundedTimeoutSeconds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120) {
    throw new Error(`Invalid QGA timeout seconds: ${String(value)}`);
  }
  return value;
}

function optionalBindingCheckShell(): string {
  return `if [ -n "$EXPECTED_BINDING_TAG" ]; then
  TAGS="$(qm config "$VMID" 2>/dev/null | sed -n 's/^tags:[[:space:]]*//p')" || TAGS=""
  if ! printf '%s\\n' "$TAGS" | tr ';' '\\n' | grep -Fxq "$EXPECTED_BINDING_TAG"; then
    emit_receipt false null null null false binding_tag_mismatch
    exit 0
  fi
fi`;
}

/**
 * Builds a safe, bounded host+QGA bash script that reclaims idle physical RAM
 * from a running Proxmox KVM with zero downtime.
 *
 * Works for both existing running KVMs and newly provisioned KVMs.
 * Always emits a single JSON receipt line prefixed with
 * `HIVRA_IDLE_RAM_RECLAIM_RESULT ` and exits 0 on clean skip/completion.
 */
export function buildIdleRamReclaimHostScript(input: IdleRamReclaimScriptInput): string {
  assertValidVmid(input.vmid);
  const bindingTag = assertValidOptionalBindingTag(input.bindingTag);
  const targetOrder = assertValidOrder(
    input.targetOrder ?? TARGET_PAGE_REPORTING_ORDER,
    "target page_reporting_order",
  );
  const dropCleanCache = input.dropCleanCache ?? true;
  const maxIoPsiAvg10 = assertPositiveNumber(
    input.maxIoPsiAvg10 ?? DEFAULT_MAX_IO_PSI_AVG10,
    "maxIoPsiAvg10",
    100,
  );
  const maxMemPsiAvg10 = assertPositiveNumber(
    input.maxMemPsiAvg10 ?? DEFAULT_MAX_MEM_PSI_AVG10,
    "maxMemPsiAvg10",
    100,
  );
  const maxHostIowaitPercent = assertPositiveNumber(
    input.maxHostIowaitPercent ?? DEFAULT_MAX_HOST_IOWAIT_PERCENT,
    "maxHostIowaitPercent",
    100,
  );
  const qgaTimeoutSeconds = assertBoundedTimeoutSeconds(
    input.qgaTimeoutSeconds ?? DEFAULT_QGA_TIMEOUT_SECONDS,
  );

  // Guest program executed via bounded `qm guest exec` (zero downtime).
  // Adjusts page_reporting_order -> targetOrder (idempotent) and optionally
  // runs a one-shot clean page cache drop (`echo 1 > /proc/sys/vm/drop_caches`).
  const guestDropLine = dropCleanCache
    ? `if [ -w /proc/sys/vm/drop_caches ]; then
  echo 1 > /proc/sys/vm/drop_caches
  CACHE_DROPPED=1
fi`
    : `CACHE_DROPPED=0`;

  const guestScript = `set -eu
PARAM="/sys/module/page_reporting/parameters/page_reporting_order"
if [ ! -r "$PARAM" ] || [ ! -w "$PARAM" ]; then
  printf 'SKIP=page_reporting_param_missing\\n'
  exit 0
fi
ORDER_BEFORE="$(cat "$PARAM" | tr -d '[:space:]')"
if [ "$ORDER_BEFORE" != "${targetOrder}" ]; then
  echo "${targetOrder}" > "$PARAM"
fi
ORDER_AFTER="$(cat "$PARAM" | tr -d '[:space:]')"
CACHE_DROPPED=0
${guestDropLine}
printf 'ORDER_BEFORE=%s\\nORDER_AFTER=%s\\nCACHE_DROPPED=%s\\n' "$ORDER_BEFORE" "$ORDER_AFTER" "$CACHE_DROPPED"`;

  return `set -euo pipefail
VMID=${input.vmid}
EXPECTED_BINDING_TAG=${shellQuote(bindingTag)}
TARGET_ORDER=${targetOrder}
MAX_IO_PSI_AVG10=${maxIoPsiAvg10}
MAX_MEM_PSI_AVG10=${maxMemPsiAvg10}
MAX_HOST_IOWAIT_PERCENT=${maxHostIowaitPercent}
QGA_TIMEOUT_SECONDS=${qgaTimeoutSeconds}
RECEIPT_PREFIX=${shellQuote(IDLE_RAM_RECLAIM_RESULT_PREFIX.trim())}

qm() { command timeout -k 5 "$QGA_TIMEOUT_SECONDS" qm "$@" </dev/null; }
${buildVmidBoundGuestExecPrelude()}

emit_receipt() {
  local ok="$1" before_pss="$2" order_before="$3" order_after="$4" cache_dropped="$5" skipped="$6"
  local skipped_json="null"
  if [ "$skipped" != "null" ] && [ -n "$skipped" ]; then
    skipped_json="\\"$skipped\\""
  fi
  printf '%s {"ok":%s,"vmid":%s,"beforePssKib":%s,"orderBefore":%s,"orderAfter":%s,"cacheDropped":%s,"skippedReason":%s}\\n' \\
    "$RECEIPT_PREFIX" "$ok" "$VMID" "$before_pss" "$order_before" "$order_after" "$cache_dropped" "$skipped_json"
}

# 1. Safety invariant: KSM must be OFF (no cross-tenant content deduplication).
KSM_RUN="$(cat /sys/kernel/mm/ksm/run 2>/dev/null | tr -d '[:space:]')" || KSM_RUN=""
if [ "$KSM_RUN" != "0" ]; then
  emit_receipt false null null null false ksm_enabled
  exit 0
fi

# 2. Safety invariant: verify host PSI (io/memory) and iowait are not under pressure.
if [ -r /proc/pressure/io ]; then
  IO_PSI_AVG10="$(awk '$1=="some"{for(i=2;i<=NF;i++) if($i~/^avg10=/){sub(/^avg10=/,"",$i); print $i; exit}}' /proc/pressure/io 2>/dev/null)" || IO_PSI_AVG10=""
  if [ -n "$IO_PSI_AVG10" ] && awk -v v="$IO_PSI_AVG10" -v max="$MAX_IO_PSI_AVG10" 'BEGIN{exit !(v+0 > max+0)}'; then
    emit_receipt false null null null false host_io_pressure
    exit 0
  fi
fi

if [ -r /proc/pressure/memory ]; then
  MEM_PSI_AVG10="$(awk '$1=="full"{for(i=2;i<=NF;i++) if($i~/^avg10=/){sub(/^avg10=/,"",$i); print $i; exit}}' /proc/pressure/memory 2>/dev/null)" || MEM_PSI_AVG10=""
  if [ -n "$MEM_PSI_AVG10" ] && awk -v v="$MEM_PSI_AVG10" -v max="$MAX_MEM_PSI_AVG10" 'BEGIN{exit !(v+0 > max+0)}'; then
    emit_receipt false null null null false host_memory_pressure
    exit 0
  fi
fi

if [ -r /proc/stat ]; then
  read -r _ u1 n1 s1 i1 w1 irq1 sirq1 st1 _ < /proc/stat || true
  sleep 0.2
  read -r _ u2 n2 s2 i2 w2 irq2 sirq2 st2 _ < /proc/stat || true
  if [ -n "\${w1:-}" ] && [ -n "\${w2:-}" ]; then
    HOST_IOWAIT_PCT="$(awk -v u1="$u1" -v n1="$n1" -v s1="$s1" -v i1="$i1" -v w1="$w1" -v q1="$irq1" -v sq1="$sirq1" -v st1="$st1" \\
      -v u2="$u2" -v n2="$n2" -v s2="$s2" -v i2="$i2" -v w2="$w2" -v q2="$irq2" -v sq2="$sirq2" -v st2="$st2" \\
      'BEGIN{t1=u1+n1+s1+i1+w1+q1+sq1+st1; t2=u2+n2+s2+i2+w2+q2+sq2+st2; dt=t2-t1; dw=w2-w1; if(dt>0) printf "%.2f", (dw*100.0)/dt; else print "0"}')"
    if awk -v v="$HOST_IOWAIT_PCT" -v max="$MAX_HOST_IOWAIT_PERCENT" 'BEGIN{exit !(v+0 > max+0)}'; then
      emit_receipt false null null null false host_iowait_pressure
      exit 0
    fi
  fi
fi

# 3. Acquire per-VM lock without blocking active sleep/wake/lifecycle operations.
install -d -m 0755 /run/lock
exec 9>/run/lock/hivra-vm-$VMID.lock
if ! flock -n 9; then
  emit_receipt false null null null false vm_busy
  exit 0
fi

# 4. Verify VM ownership tag (when provided) and running state.
${optionalBindingCheckShell()}

VM_STATUS="$(qm status "$VMID" 2>/dev/null | awk '$1=="status:"{print $2;exit}')" || VM_STATUS=""
if [ "$VM_STATUS" != "running" ]; then
  emit_receipt false null null null false vm_not_running
  exit 0
fi

PID_FILE="/var/run/qemu-server/\${VMID}.pid"
if [ ! -r "$PID_FILE" ]; then
  emit_receipt false null null null false qemu_pid_missing
  exit 0
fi
QEMU_PID="$(tr -d '[:space:]' < "$PID_FILE")"
if ! [[ "$QEMU_PID" =~ ^[1-9][0-9]*$ ]] || [ ! -r "/proc/$QEMU_PID/cmdline" ]; then
  emit_receipt false null null null false qemu_pid_missing
  exit 0
fi

# 5. Verify QEMU has virtio-balloon free-page-reporting=on enabled.
if ! tr '\\0' '\\n' < "/proc/$QEMU_PID/cmdline" | grep -Fq 'free-page-reporting=on'; then
  emit_receipt false null null null false free_page_reporting_disabled
  exit 0
fi

# 6. Read QEMU host-resident PSS before reclaim.
BEFORE_PSS_KIB="$(awk '$1=="Pss:"{print $2;exit}' "/proc/$QEMU_PID/smaps_rollup" 2>/dev/null)" || BEFORE_PSS_KIB=""
if ! [[ "$BEFORE_PSS_KIB" =~ ^[0-9]+$ ]]; then
  BEFORE_PSS_KIB="null"
fi

# 7. Run bounded zero-downtime guest reclaim via QGA.
GUEST_OUT=""
if ! GUEST_OUT="$(run_vmid_bound_guest_exec /bin/sh -c ${shellQuote(guestScript)} 2>/dev/null)"; then
  emit_receipt false "$BEFORE_PSS_KIB" null null false qga_exec_failed
  exit 0
fi

GUEST_SKIP="$(printf '%s\\n' "$GUEST_OUT" | sed -n 's/^SKIP=//p' | head -n 1)"
if [ -n "$GUEST_SKIP" ]; then
  emit_receipt false "$BEFORE_PSS_KIB" null null false "$GUEST_SKIP"
  exit 0
fi

ORDER_BEFORE="$(printf '%s\\n' "$GUEST_OUT" | sed -n 's/^ORDER_BEFORE=//p' | head -n 1)"
ORDER_AFTER="$(printf '%s\\n' "$GUEST_OUT" | sed -n 's/^ORDER_AFTER=//p' | head -n 1)"
CACHE_DROPPED_RAW="$(printf '%s\\n' "$GUEST_OUT" | sed -n 's/^CACHE_DROPPED=//p' | head -n 1)"

if ! [[ "$ORDER_BEFORE" =~ ^[0-9]+$ ]] || ! [[ "$ORDER_AFTER" =~ ^[0-9]+$ ]]; then
  emit_receipt false "$BEFORE_PSS_KIB" null null false guest_output_invalid
  exit 0
fi

CACHE_DROPPED="false"
if [ "$CACHE_DROPPED_RAW" = "1" ]; then
  CACHE_DROPPED="true"
fi

emit_receipt true "$BEFORE_PSS_KIB" "$ORDER_BEFORE" "$ORDER_AFTER" "$CACHE_DROPPED" null
exit 0`;
}

/**
 * Builds a bounded host+QGA rollback script that cleanly restores
 * `/sys/module/page_reporting/parameters/page_reporting_order` back to 9
 * inside a running Proxmox KVM with zero downtime.
 */
export function buildIdleRamReclaimRollbackScript(input: IdleRamReclaimRollbackInput): string {
  assertValidVmid(input.vmid);
  const bindingTag = assertValidOptionalBindingTag(input.bindingTag);
  const restoreOrder = assertValidOrder(
    input.restoreOrder ?? DEFAULT_PAGE_REPORTING_ORDER,
    "restore page_reporting_order",
  );
  const qgaTimeoutSeconds = assertBoundedTimeoutSeconds(
    input.qgaTimeoutSeconds ?? DEFAULT_QGA_TIMEOUT_SECONDS,
  );

  const guestRollbackScript = `set -eu
PARAM="/sys/module/page_reporting/parameters/page_reporting_order"
if [ ! -r "$PARAM" ] || [ ! -w "$PARAM" ]; then
  printf 'SKIP=page_reporting_param_missing\\n'
  exit 0
fi
ORDER_BEFORE="$(cat "$PARAM" | tr -d '[:space:]')"
if [ "$ORDER_BEFORE" != "${restoreOrder}" ]; then
  echo "${restoreOrder}" > "$PARAM"
fi
ORDER_AFTER="$(cat "$PARAM" | tr -d '[:space:]')"
printf 'ORDER_BEFORE=%s\\nORDER_AFTER=%s\\n' "$ORDER_BEFORE" "$ORDER_AFTER"`;

  return `set -euo pipefail
VMID=${input.vmid}
EXPECTED_BINDING_TAG=${shellQuote(bindingTag)}
RESTORE_ORDER=${restoreOrder}
QGA_TIMEOUT_SECONDS=${qgaTimeoutSeconds}
RECEIPT_PREFIX=${shellQuote(IDLE_RAM_RECLAIM_ROLLBACK_PREFIX.trim())}

qm() { command timeout -k 5 "$QGA_TIMEOUT_SECONDS" qm "$@" </dev/null; }
${buildVmidBoundGuestExecPrelude()}

emit_rollback_receipt() {
  local ok="$1" order_before="$2" order_after="$3" restored="$4" skipped="$5"
  local skipped_json="null"
  if [ "$skipped" != "null" ] && [ -n "$skipped" ]; then
    skipped_json="\\"$skipped\\""
  fi
  printf '%s {"ok":%s,"vmid":%s,"orderBefore":%s,"orderAfter":%s,"restored":%s,"skippedReason":%s}\\n' \\
    "$RECEIPT_PREFIX" "$ok" "$VMID" "$order_before" "$order_after" "$restored" "$skipped_json"
}

install -d -m 0755 /run/lock
exec 9>/run/lock/hivra-vm-$VMID.lock
if ! flock -n 9; then
  emit_rollback_receipt false null null false vm_busy
  exit 0
fi

if [ -n "$EXPECTED_BINDING_TAG" ]; then
  TAGS="$(qm config "$VMID" 2>/dev/null | sed -n 's/^tags:[[:space:]]*//p')" || TAGS=""
  if ! printf '%s\\n' "$TAGS" | tr ';' '\\n' | grep -Fxq "$EXPECTED_BINDING_TAG"; then
    emit_rollback_receipt false null null false binding_tag_mismatch
    exit 0
  fi
fi

VM_STATUS="$(qm status "$VMID" 2>/dev/null | awk '$1=="status:"{print $2;exit}')" || VM_STATUS=""
if [ "$VM_STATUS" != "running" ]; then
  emit_rollback_receipt false null null false vm_not_running
  exit 0
fi

GUEST_OUT=""
if ! GUEST_OUT="$(run_vmid_bound_guest_exec /bin/sh -c ${shellQuote(guestRollbackScript)} 2>/dev/null)"; then
  emit_rollback_receipt false null null false qga_exec_failed
  exit 0
fi

GUEST_SKIP="$(printf '%s\\n' "$GUEST_OUT" | sed -n 's/^SKIP=//p' | head -n 1)"
if [ -n "$GUEST_SKIP" ]; then
  emit_rollback_receipt false null null false "$GUEST_SKIP"
  exit 0
fi

ORDER_BEFORE="$(printf '%s\\n' "$GUEST_OUT" | sed -n 's/^ORDER_BEFORE=//p' | head -n 1)"
ORDER_AFTER="$(printf '%s\\n' "$GUEST_OUT" | sed -n 's/^ORDER_AFTER=//p' | head -n 1)"

if ! [[ "$ORDER_BEFORE" =~ ^[0-9]+$ ]] || ! [[ "$ORDER_AFTER" =~ ^[0-9]+$ ]]; then
  emit_rollback_receipt false null null false guest_output_invalid
  exit 0
fi

RESTORED="false"
if [ "$ORDER_AFTER" = "$RESTORE_ORDER" ]; then
  RESTORED="true"
fi

emit_rollback_receipt true "$ORDER_BEFORE" "$ORDER_AFTER" "$RESTORED" null
exit 0`;
}

// ---------------------------------------------------------------------------
// Strict receipt parsers
// ---------------------------------------------------------------------------

function readPrefixedJsonLine(stdout: string, prefix: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  let matched: string | null = null;
  for (const line of lines) {
    if (line.startsWith(prefix)) {
      if (matched !== null) return null; // Refuse duplicate/ambiguous receipts.
      matched = line.slice(prefix.length).trim();
    }
  }
  if (!matched) return null;
  try {
    const parsed: unknown = JSON.parse(matched);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseNullableNonNegativeInt(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  return undefined;
}

function parseNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string" && value.length > 0 && value.length <= 128) return value;
  return undefined;
}

/**
 * Strictly parses the single `HIVRA_IDLE_RAM_RECLAIM_RESULT ` JSON receipt line.
 * Returns `null` on missing, duplicate, malformed, or mismatched-VMID output.
 */
export function parseIdleRamReclaimReceipt(
  stdout: string,
  expectedVmid?: number,
): IdleRamReclaimReceipt | null {
  const row = readPrefixedJsonLine(stdout, IDLE_RAM_RECLAIM_RESULT_PREFIX);
  if (!row) return null;
  if (typeof row.ok !== "boolean") return null;
  if (typeof row.vmid !== "number" || !Number.isSafeInteger(row.vmid) || row.vmid < MIN_VMID || row.vmid > MAX_VMID) {
    return null;
  }
  if (expectedVmid !== undefined && row.vmid !== expectedVmid) return null;

  const beforePssKib = parseNullableNonNegativeInt(row.beforePssKib);
  const orderBefore = parseNullableNonNegativeInt(row.orderBefore);
  const orderAfter = parseNullableNonNegativeInt(row.orderAfter);
  const skippedReason = parseNullableString(row.skippedReason);

  if (
    beforePssKib === undefined ||
    orderBefore === undefined ||
    orderAfter === undefined ||
    typeof row.cacheDropped !== "boolean" ||
    skippedReason === undefined
  ) {
    return null;
  }

  return {
    ok: row.ok,
    vmid: row.vmid,
    beforePssKib,
    orderBefore,
    orderAfter,
    cacheDropped: row.cacheDropped,
    skippedReason,
  };
}

/**
 * Strictly parses the single `HIVRA_IDLE_RAM_RECLAIM_ROLLBACK ` JSON receipt line.
 * Returns `null` on missing, duplicate, malformed, or mismatched-VMID output.
 */
export function parseIdleRamReclaimRollbackReceipt(
  stdout: string,
  expectedVmid?: number,
): IdleRamReclaimRollbackReceipt | null {
  const row = readPrefixedJsonLine(stdout, IDLE_RAM_RECLAIM_ROLLBACK_PREFIX);
  if (!row) return null;
  if (typeof row.ok !== "boolean") return null;
  if (typeof row.vmid !== "number" || !Number.isSafeInteger(row.vmid) || row.vmid < MIN_VMID || row.vmid > MAX_VMID) {
    return null;
  }
  if (expectedVmid !== undefined && row.vmid !== expectedVmid) return null;

  const orderBefore = parseNullableNonNegativeInt(row.orderBefore);
  const orderAfter = parseNullableNonNegativeInt(row.orderAfter);
  const skippedReason = parseNullableString(row.skippedReason);

  if (
    orderBefore === undefined ||
    orderAfter === undefined ||
    typeof row.restored !== "boolean" ||
    skippedReason === undefined
  ) {
    return null;
  }

  return {
    ok: row.ok,
    vmid: row.vmid,
    orderBefore,
    orderAfter,
    restored: row.restored,
    skippedReason,
  };
}
