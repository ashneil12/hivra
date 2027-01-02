import "server-only";

import { randomUUID } from "node:crypto";

import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";

/**
 * Append-only container/VM startup telemetry writer for public.sandbox_startup_events.
 *
 * Emits fail-open, replay-safe rows stamped with open_id (UUID) and
 * boot_stage = 'container_ready' across both Proxmox KVM wakes and gVisor
 * sandbox create/start paths. Never stores secrets, emails, URLs, or user payloads,
 * and never aborts a launch or wake on transient telemetry errors.
 */

const LOG_SOURCE = "sandbox-startup-events";
/** Postgres-compatible 8-4-4-4-12 UUID regex (supports RFC 9562 UUIDv1-v8 including UUIDv7 open_id). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const STRICT_ERROR_CODE_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:._-]{1,256}$/;
const MAX_BOOT_MS = 3_600_000;
const SELF_MANAGED_SENTINEL_HOST = "__hivra_self_managed_no_ambient_authority__";
const MANAGED_GVISOR_SENTINEL_HOST = "__hivra_managed_gvisor_no_ambient_authority__";

type RpcResult = { data?: unknown; error?: { code?: string; message?: string } | null };
export type StartupEventsDb = {
  rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<RpcResult> | RpcResult;
} | null | undefined;

export type StartupRuntimeKind = "gvisor" | "kvm";
export type StartupTriggerKind = "create" | "start" | "wake";
export type StartupBootStage = "container_ready";
export type StartupOutcome = "ready" | "failed" | "timeout";

export interface SandboxStartupEventInput {
  /** Correlation UUID linking container_ready to downstream chat_alive traces (#2048 / #2043). */
  openId?: string | null;
  /** Canonical hivra_agents.id UUID (KVM agent or gVisor sandbox). */
  agentId?: string | null;
  /** Sandbox UUID (same as hivra_agents.id for gVisor sandboxes; null for KVM). */
  sandboxId?: string | null;
  /** Proxmox host slug or deployment target ID (normalized lowercase, null if unknown). */
  hostId?: string | null;
  runtimeKind: StartupRuntimeKind;
  triggerKind: StartupTriggerKind;
  bootStage?: StartupBootStage;
  outcome: StartupOutcome;
  /** Measured startup duration in milliseconds; null when unmeasured. */
  bootMs?: number | null;
  warmPoolHit?: boolean;
  /** Short machine-readable failure code (never raw error messages, URLs, or secrets). */
  errorCode?: string | null;
  /** Replay-safe operation/launch deduplication key. */
  idempotencyKey?: string | null;
  recordedAt?: string | null;
}

export interface RecordSandboxStartupEventResult {
  openId: string;
  recorded: boolean;
  deduplicated: boolean;
  failed: boolean;
  skipped?: boolean;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

/** Returns a canonical lowercase UUID, preserving a valid caller-supplied openId or minting a fresh one. */
export function normalizeStartupOpenId(value?: string | null): string {
  if (isUuid(value)) return value.trim().toLowerCase();
  return randomUUID();
}

/** Normalizes hostId strictly to `[a-z0-9][a-z0-9._-]{0,127}` and strips sentinel/URL/PII strings. */
export function normalizeStartupHostId(value?: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed === SELF_MANAGED_SENTINEL_HOST ||
    trimmed === MANAGED_GVISOR_SENTINEL_HOST ||
    !HOST_ID_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Fail-closed machine error code sanitizer: accepts only single-token codes
 * matching `/^[a-z][a-z0-9_-]{0,63}$/i` (no whitespace, `.`, `:`, `=`, `@`, `/`, `?`).
 * Non-conforming inputs collapse to `"unclassified_error"` so URLs, tokens, or PII never persist.
 */
export function sanitizeStartupErrorCode(value?: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  return STRICT_ERROR_CODE_RE.test(trimmed) ? trimmed : "unclassified_error";
}

/** Maps timeout error reasons to 'timeout' and all other failures to 'failed'. */
export function classifyStartupFailureOutcome(reason?: string | null): "failed" | "timeout" {
  const code = sanitizeStartupErrorCode(reason);
  if (!code) return "failed";
  if (
    code === "timeout" ||
    code.endsWith("_timeout") ||
    code.includes("timed_out") ||
    code === "wake_deadline"
  ) {
    return "timeout";
  }
  return "failed";
}

function normalizeBootMs(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < 0 || rounded > MAX_BOOT_MS) return null;
  return rounded;
}

function normalizeIdempotencyKey(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, 256);
  if (!trimmed || !IDEMPOTENCY_KEY_RE.test(trimmed)) return null;
  return trimmed;
}

function isMissingSchemaError(error: { code?: string; message?: string } | null | undefined): boolean {
  const code = error?.code ?? "";
  return code === "42P01" || code === "42883" || code === "PGRST202" || code === "PGRST205";
}

/**
 * Appends one row to public.sandbox_startup_events via record_sandbox_startup_event RPC.
 * Strictly fail-open: never throws and never aborts a sandbox boot or KVM wake.
 */
export async function recordSandboxStartupEvent(
  input: SandboxStartupEventInput,
  db: StartupEventsDb = supabaseAdmin as unknown as StartupEventsDb,
): Promise<RecordSandboxStartupEventResult> {
  const openId = normalizeStartupOpenId(input.openId);
  const agentId = isUuid(input.agentId) ? input.agentId.trim().toLowerCase() : null;
  const sandboxId = isUuid(input.sandboxId) ? input.sandboxId.trim().toLowerCase() : null;

  if (!agentId && !sandboxId) {
    return { openId, recorded: false, deduplicated: false, failed: false, skipped: true };
  }
  if (!db || typeof db.rpc !== "function") {
    return { openId, recorded: false, deduplicated: false, failed: false, skipped: true };
  }

  try {
    const res = await db.rpc("record_sandbox_startup_event", {
      p_open_id: openId,
      p_agent_id: agentId,
      p_sandbox_id: sandboxId,
      p_host_id: normalizeStartupHostId(input.hostId),
      p_runtime_kind: input.runtimeKind,
      p_trigger_kind: input.triggerKind,
      p_boot_stage: input.bootStage ?? "container_ready",
      p_outcome: input.outcome,
      p_boot_ms: normalizeBootMs(input.bootMs),
      p_warm_pool_hit: input.warmPoolHit === true,
      p_error_code: input.outcome === "ready" ? null : sanitizeStartupErrorCode(input.errorCode),
      p_idempotency_key: normalizeIdempotencyKey(input.idempotencyKey),
      p_recorded_at: input.recordedAt ?? null,
    });
    if (!res || typeof res !== "object") {
      return { openId, recorded: false, deduplicated: false, failed: true };
    }
    if (res.error) {
      if (isMissingSchemaError(res.error)) {
        return { openId, recorded: false, deduplicated: false, failed: false, skipped: true };
      }
      log.warn("Failed to record sandbox startup event", {
        source: LOG_SOURCE,
        failureType: "sandbox_startup_event_insert_failed",
        runtimeKind: input.runtimeKind,
        triggerKind: input.triggerKind,
        outcome: input.outcome,
        agentId: agentId ?? undefined,
        sandboxId: sandboxId ?? undefined,
      });
      return { openId, recorded: false, deduplicated: false, failed: true };
    }
    if (res.data === true) {
      return { openId, recorded: true, deduplicated: false, failed: false };
    }
    if (res.data === false) {
      return { openId, recorded: false, deduplicated: true, failed: false };
    }
    return { openId, recorded: false, deduplicated: false, failed: true };
  } catch {
    log.warn("Unexpected error recording sandbox startup event", {
      source: LOG_SOURCE,
      failureType: "sandbox_startup_event_insert_exception",
      runtimeKind: input.runtimeKind,
      triggerKind: input.triggerKind,
      outcome: input.outcome,
      agentId: agentId ?? undefined,
      sandboxId: sandboxId ?? undefined,
    });
    return { openId, recorded: false, deduplicated: false, failed: true };
  }
}

/** Compact helper for KVM wake telemetry (keeps agent-wake.ts lean and fail-open). */
export async function recordKvmWakeStartupEvent(input: {
  openId: string;
  agentId: string;
  operationId: string;
  afterHost: unknown;
  fallbackHost: unknown;
  fallbackTargetId?: unknown;
  result: "awake" | "wake_failed";
  cold: boolean;
  reason: string;
  wakeMs: number;
}): Promise<void> {
  if (input.cold) return;
  await recordSandboxStartupEvent({
    openId: input.openId,
    agentId: input.agentId,
    sandboxId: null,
    hostId:
      normalizeStartupHostId(input.afterHost) ??
      normalizeStartupHostId(input.fallbackHost) ??
      normalizeStartupHostId(input.fallbackTargetId),
    runtimeKind: "kvm",
    triggerKind: "wake",
    bootStage: "container_ready",
    outcome: input.result === "awake" ? "ready" : classifyStartupFailureOutcome(input.reason),
    bootMs: input.wakeMs,
    warmPoolHit: false,
    errorCode: input.result === "awake" ? null : input.reason,
    idempotencyKey: `kvm:wake:${input.agentId}:${input.operationId}`,
  });
}
