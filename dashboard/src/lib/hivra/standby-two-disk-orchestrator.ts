import "server-only";

import { log } from "@/lib/logger";
import crypto from "node:crypto";
import {
  runProxmoxHostScript,
  runProxmoxHostScriptWithStdin,
} from "@/lib/services/proxmox-instance-service";
import {
  buildPostRestoreEntropyAndClockScript,
  buildStandbyPageCacheWarmScript,
  parsePostRestoreHygieneReceipt,
  parseStandbyPageCacheWarmReceipt,
  type PostRestoreEntropyAndClockInput,
  type PostRestoreHygieneReceipt,
  type StandbyPageCacheWarmInput,
  type StandbyPageCacheWarmReceipt,
} from "./standby-page-cache";
import {
  buildStandbyDetachRollbackScript,
  buildStandbyHotAttachWakeScript,
  buildTwoDiskColdOffloadScript,
  isSupportedUniversalRuntimeId,
  parseStandbyRollbackReceipt,
  parseStandbyWakeReceipt,
  parseTwoDiskOffloadReceipt,
  type StandbyHotAttachWakeInput,
  type StandbyHotAttachWakeReceipt,
  type TwoDiskColdOffloadInput,
  type TwoDiskColdOffloadReceipt,
} from "./standby-two-disk-kvm";

const LOG_SOURCE = "standby-two-disk-orchestrator";
const OFFLOAD_TIMEOUT_MS = 180_000;
const WAKE_TIMEOUT_MS = 90_000;
const ROLLBACK_TIMEOUT_MS = 60_000;

/**
 * Feature gate for the Universal Two-Disk Standby Hot-Attach Engine.
 * Strictly off by default (merging is not launching); set
 * HIVRA_TWO_DISK_STANDBY_ENABLED=1 on prepared canary hosts with universal
 * standby KVM pools to enable 5-8s Tier-0 cold wakes instead of 110-300s
 * full-disk restores.
 */
export function isTwoDiskStandbyEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.HIVRA_TWO_DISK_STANDBY_ENABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

const TWO_DISK_ALLOWED_STATUSES = new Set(["running", "stopped", "sleeping", "hibernated", "stored"]);

const PRE_CLAIM_WAKE_FAILURE_REASONS = new Set([
  "allocation_lock_timeout",
  "stale_fencing_epoch",
  "standby_vm_not_found",
  "standby_pool_tag_mismatch",
  "standby_scsi0_missing",
  "standby_scsi1_already_attached",
  "standby_vm_not_running",
  "standby_claim_retag_failed",
]);

const QUARANTINE_WAKE_FAILURE_REASONS = new Set([
  "qga_runtime_start_failed",
  "ingress_swap_failed",
]);

export function canUseTwoDiskStandby(agent: {
  type?: unknown;
  computer_substrate?: unknown;
  status?: unknown;
}): boolean {
  if (typeof agent.status === "string" && !TWO_DISK_ALLOWED_STATUSES.has(agent.status)) return false;
  const rawSubstrate = typeof agent.computer_substrate === "string" ? agent.computer_substrate.trim() : "";
  const substrate = rawSubstrate || "proxmox-kvm";
  if (substrate !== "proxmox-kvm") return false;
  return isSupportedUniversalRuntimeId(agent.type);
}

export type TwoDiskOffloadOutcome =
  | { ok: true; receipt: TwoDiskColdOffloadReceipt }
  | { ok: false; reason: string; error: string };

export async function executeTwoDiskColdOffload(
  input: TwoDiskColdOffloadInput,
  hostEnv: Record<string, string | undefined>,
  deps: { runHostScript?: typeof runProxmoxHostScript } = {},
): Promise<TwoDiskOffloadOutcome> {
  const runHost = deps.runHostScript ?? runProxmoxHostScript;
  const script = buildTwoDiskColdOffloadScript(input);
  const res = await runHost(script, hostEnv, { timeoutMs: OFFLOAD_TIMEOUT_MS });
  const receipt = parseTwoDiskOffloadReceipt(res.stdout ?? "");
  if (!res.ok || !receipt || !receipt.ok) {
    const error = receipt?.reason || res.error || res.stderr || "two-disk offload receipt missing";
    log.warn("two-disk standby offload failed", {
      source: LOG_SOURCE,
      failureType: "two_disk_offload_failed",
      agentId: input.agentId,
      vmid: input.vmid,
      errorMessage: error.slice(0, 300),
    });
    return { ok: false, reason: receipt ? "offload_rejected" : "receipt_missing", error };
  }
  return { ok: true, receipt };
}

export type StandbyHotAttachWakeOutcome =
  | { ok: true; receipt: StandbyHotAttachWakeReceipt }
  | { ok: false; reason: string; error: string; rolledBack: boolean };

/**
 * Hot-attach Tier-0 user state (scsi1) onto a pre-booted universal standby KVM,
 * start the pinned runtime, and swap host ingress. Automatically executes the
 * fenced detach rollback if attach/boot fails after touching the standby VM.
 */
export async function executeStandbyHotAttachWake(
  input: StandbyHotAttachWakeInput,
  hostEnv: Record<string, string | undefined>,
  deps: { runHostScript?: typeof runProxmoxHostScript } = {},
): Promise<StandbyHotAttachWakeOutcome> {
  const runHost = deps.runHostScript ?? runProxmoxHostScript;
  const script = buildStandbyHotAttachWakeScript(input);
  const res = await runHost(script, hostEnv, { timeoutMs: WAKE_TIMEOUT_MS });
  const receipt = parseStandbyWakeReceipt(res.stdout ?? "");
  if (res.ok && receipt?.ok) {
    return { ok: true, receipt };
  }

  const error = receipt?.reason || res.error || res.stderr || "standby hot-attach wake failed";
  const skipRollback = Boolean(receipt && PRE_CLAIM_WAKE_FAILURE_REASONS.has(receipt.reason));
  let rolledBack = false;
  if (!skipRollback) {
    const returnToPool = receipt ? !QUARANTINE_WAKE_FAILURE_REASONS.has(receipt.reason) : true;
    try {
      const rollbackScript = buildStandbyDetachRollbackScript({
        agentId: input.agentId,
        standbyVmid: input.standbyVmid,
        bindingTag: input.bindingTag,
        storage: input.storage,
        lvmVgName: input.lvmVgName,
        stateMountPath: input.stateMountPath,
        returnToPool,
        standbyPoolTag: input.standbyPoolTag,
        operationId: input.operationId,
      });
      const rbRes = await runHost(rollbackScript, hostEnv, { timeoutMs: ROLLBACK_TIMEOUT_MS });
      const rbReceipt = parseStandbyRollbackReceipt(rbRes.stdout ?? "");
      rolledBack = Boolean(rbRes.ok && rbReceipt?.ok);
    } catch (rbErr) {
      log.error("standby hot-attach rollback threw", rbErr, {
        source: LOG_SOURCE,
        failureType: "two_disk_rollback_exception",
        agentId: input.agentId,
        standbyVmid: input.standbyVmid,
      });
    }
  }

  log.warn("standby hot-attach wake failed", {
    source: LOG_SOURCE,
    failureType: "two_disk_wake_failed",
    agentId: input.agentId,
    standbyVmid: input.standbyVmid,
    rolledBack,
    errorMessage: error.slice(0, 300),
  });
  return { ok: false, reason: receipt ? "wake_rejected" : "receipt_missing", error, rolledBack };
}

export type StandbyPageCacheWarmOutcome =
  | { ok: true; receipt: StandbyPageCacheWarmReceipt }
  | { ok: false; reason: string; error: string };

export async function warmStandbyVmPageCache(
  input: StandbyPageCacheWarmInput,
  hostEnv: Record<string, string | undefined>,
  deps: { runHostScript?: typeof runProxmoxHostScript } = {},
): Promise<StandbyPageCacheWarmOutcome> {
  const runHost = deps.runHostScript ?? runProxmoxHostScript;
  const script = buildStandbyPageCacheWarmScript(input);
  const timeoutMs = Math.max(30_000, ((input.qgaTimeoutSeconds ?? 25) + 15) * 1000);
  const res = await runHost(script, hostEnv, { timeoutMs });
  const receipt = parseStandbyPageCacheWarmReceipt(res.stdout ?? "");
  if (res.ok && receipt?.ok && receipt.vmid === input.vmid) {
    return { ok: true, receipt };
  }
  const error = receipt?.reason || res.error || res.stderr || "standby page-cache warm failed";
  return { ok: false, reason: receipt ? "warm_rejected" : "receipt_missing", error };
}

export type PostRestoreHygieneOutcome =
  | { ok: true; receipt: PostRestoreHygieneReceipt }
  | { ok: false; reason: string; error: string };

export async function reseedRestoredVmEntropyAndClock(
  input: PostRestoreEntropyAndClockInput,
  hostEnv: Record<string, string | undefined>,
  deps: {
    runHostScriptWithStdin?: typeof runProxmoxHostScriptWithStdin;
    generateSeedHex?: () => string;
  } = {},
): Promise<PostRestoreHygieneOutcome> {
  const runHostWithStdin = deps.runHostScriptWithStdin ?? runProxmoxHostScriptWithStdin;
  const seedHex = (deps.generateSeedHex ?? (() => crypto.randomBytes(64).toString("hex")))();
  if (!/^[0-9a-fA-F]{128}$/.test(seedHex)) {
    return { ok: false, reason: "invalid_seed", error: "Generated entropy seed must be 128 hex characters" };
  }
  const script = buildPostRestoreEntropyAndClockScript(input);
  const timeoutMs = Math.max(30_000, ((input.qgaTimeoutSeconds ?? 20) + 15) * 1000);
  const res = await runHostWithStdin(script, `${seedHex}\n`, hostEnv, { timeoutMs });
  const receipt = parsePostRestoreHygieneReceipt(res.stdout ?? "");
  if (res.ok && receipt?.ok && receipt.vmid === input.vmid) {
    return { ok: true, receipt };
  }
  const error = receipt?.reason || res.error || res.stderr || "post-restore entropy/clock hygiene failed";
  return { ok: false, reason: receipt ? "hygiene_rejected" : "receipt_missing", error };
}
