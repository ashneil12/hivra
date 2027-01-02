/**
 * Shared client/server correlation identifiers and best-effort client span
 * reporting for workspace open latency telemetry (#2043).
 *
 * Strictly operational: carries only UUID open_id / resource_id, closed stage
 * and outcome enums, integer duration_ms, and bounded short-enum/numeric detail.
 * Never transmits tokens, cookies, URLs, emails, or user content.
 */

export const OPEN_ID_HEADER = "x-hivra-open-id";

export const WORKSPACE_OPEN_RESOURCE_KINDS = [
  "hivra_agent",
  "hermes_instance",
] as const;
export type WorkspaceOpenResourceKind = (typeof WORKSPACE_OPEN_RESOURCE_KINDS)[number];

export const WORKSPACE_OPEN_STAGES = [
  "container_ready",
  "app_ready",
  "wake_agent",
  "wake_instance",
  "wake_ingress_request",
  "wake_ingress_report",
  "broker_issue",
  "broker_exchange",
  "broker_authorize",
  "readiness_probe",
  "chat_alive",
] as const;
export type WorkspaceOpenStage = (typeof WORKSPACE_OPEN_STAGES)[number];

export const CLIENT_WORKSPACE_OPEN_STAGES = [
  "readiness_probe",
  "chat_alive",
] as const;
export type ClientWorkspaceOpenStage = (typeof CLIENT_WORKSPACE_OPEN_STAGES)[number];

export const WORKSPACE_OPEN_OUTCOMES = [
  "ok",
  "waking",
  "cold",
  "deferred",
  "denied",
  "unavailable",
  "error",
] as const;
export type WorkspaceOpenOutcome = (typeof WORKSPACE_OPEN_OUTCOMES)[number];

export const CLIENT_WORKSPACE_OPEN_OUTCOMES = [
  "ok",
  "unavailable",
  "error",
] as const;
export type ClientWorkspaceOpenOutcome = (typeof CLIENT_WORKSPACE_OPEN_OUTCOMES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseOpenId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function mintOpenId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const MAX_TRACKED_ATTEMPTS = 200;
const ATTEMPT_STALE_MS = 10 * 60_000;

interface OpenAttempt {
  openId: string;
  startedAt: number;
}

const activeAttempts = new Map<string, OpenAttempt>();

function pruneAttempts(now: number): void {
  if (activeAttempts.size < MAX_TRACKED_ATTEMPTS) return;
  for (const [key, entry] of activeAttempts) {
    if (now - entry.startedAt > ATTEMPT_STALE_MS) activeAttempts.delete(key);
  }
  while (activeAttempts.size >= MAX_TRACKED_ATTEMPTS) {
    const oldest = activeAttempts.keys().next().value;
    if (oldest === undefined) break;
    activeAttempts.delete(oldest);
  }
}

function attemptKey(resourceId: string): string {
  return resourceId.trim().toLowerCase();
}

export function getOrCreateWorkspaceOpenAttempt(resourceId: string, now = Date.now()): OpenAttempt {
  const key = attemptKey(resourceId);
  const existing = activeAttempts.get(key);
  if (existing && now - existing.startedAt <= ATTEMPT_STALE_MS) {
    return existing;
  }
  pruneAttempts(now);
  const created: OpenAttempt = { openId: mintOpenId(), startedAt: now };
  activeAttempts.set(key, created);
  return created;
}

export function resetWorkspaceOpenAttempt(resourceId: string, now = Date.now()): OpenAttempt {
  const key = attemptKey(resourceId);
  pruneAttempts(now);
  const created: OpenAttempt = { openId: mintOpenId(), startedAt: now };
  activeAttempts.set(key, created);
  return created;
}

export function getWorkspaceOpenId(resourceId: string, now = Date.now()): string | null {
  const key = attemptKey(resourceId);
  const existing = activeAttempts.get(key);
  if (!existing) return null;
  if (now - existing.startedAt > ATTEMPT_STALE_MS) {
    activeAttempts.delete(key);
    return null;
  }
  return existing.openId;
}

export function jsonHeadersWithOpenId(resourceId: string): Record<string, string> {
  const openId = parseOpenId(resourceId) ? getOrCreateWorkspaceOpenAttempt(resourceId).openId : null;
  return openId
    ? { "content-type": "application/json", [OPEN_ID_HEADER]: openId }
    : { "content-type": "application/json" };
}

export function buildAgentWakeFetchInit(
  id: string,
  signal?: AbortSignal,
  source?: string,
): RequestInit {
  const openId = parseOpenId(id) ? getOrCreateWorkspaceOpenAttempt(id).openId : null;
  const headers: Record<string, string> = {};
  if (source) headers["Content-Type"] = "application/json";
  if (openId) headers[OPEN_ID_HEADER] = openId;
  return {
    method: "POST",
    cache: "no-store",
    signal,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(source ? { body: JSON.stringify({ source }) } : {}),
  };
}

export function emitChatAliveTelemetry(
  instanceId: string,
  loadAttempt: number,
  source: "postmessage" | "probe",
): { open_id: string; duration_ms: number } {
  const now = Date.now();
  const attempt = getOrCreateWorkspaceOpenAttempt(instanceId, now);
  const durationMs = Math.max(0, now - attempt.startedAt);
  reportClientWorkspaceOpenSpan({
    openId: attempt.openId,
    resourceKind: "hermes_instance",
    resourceId: instanceId,
    stage: "chat_alive",
    outcome: "ok",
    durationMs,
    detail: { load_attempt: loadAttempt, liveness_source: source },
  });
  return { open_id: attempt.openId, duration_ms: durationMs };
}

export interface ClientWorkspaceOpenSpanPayload {
  openId: string;
  resourceKind: WorkspaceOpenResourceKind;
  resourceId: string;
  stage: ClientWorkspaceOpenStage;
  outcome: ClientWorkspaceOpenOutcome;
  durationMs: number;
  runtime?: string | null;
  detail?: Record<string, number | boolean | string>;
}

/**
 * Best-effort client telemetry reporter for browser-observed workspace open
 * milestones (`readiness_probe`, `chat_alive`). Never throws, never blocks UI,
 * and skips non-UUID synthetic IDs.
 */
export function reportClientWorkspaceOpenSpan(payload: ClientWorkspaceOpenSpanPayload): void {
  if (typeof window === "undefined") return;
  const openId = parseOpenId(payload.openId);
  const resourceId = parseOpenId(payload.resourceId);
  if (!openId || !resourceId) return;
  if (!Number.isFinite(payload.durationMs) || payload.durationMs < 0) return;

  const body = JSON.stringify({
    openId,
    resourceKind: payload.resourceKind,
    resourceId,
    stage: payload.stage,
    outcome: payload.outcome,
    durationMs: Math.min(86_400_000, Math.max(0, Math.round(payload.durationMs))),
    ...(payload.runtime ? { runtime: payload.runtime.slice(0, 64) } : {}),
    ...(payload.detail ? { detail: payload.detail } : {}),
  });

  try {
    if (typeof fetch === "function") {
      void fetch("/api/telemetry/workspace-open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        credentials: "same-origin",
        keepalive: true,
      }).catch(() => undefined);
    }
  } catch {
    // Telemetry is strictly best-effort.
  }
}
