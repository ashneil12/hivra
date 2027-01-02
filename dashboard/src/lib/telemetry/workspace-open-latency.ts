import "server-only";

import { randomUUID } from "node:crypto";
import { after } from "next/server";

import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import {
  OPEN_ID_HEADER,
  parseOpenId,
  type WorkspaceOpenOutcome,
  type WorkspaceOpenResourceKind,
  type WorkspaceOpenStage,
} from "./open-id";

export {
  OPEN_ID_HEADER,
  parseOpenId,
  type WorkspaceOpenOutcome,
  type WorkspaceOpenResourceKind,
  type WorkspaceOpenStage,
};

const LOG_SOURCE = "telemetry.workspace-open-latency";
const MAX_DURATION_MS = 86_400_000;
const MAX_DETAIL_KEYS = 16;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
// Closed lowercase enum grammar: rejects uppercase hex digests, AWS key prefixes,
// and mixed-case secret strings while accepting snake_case / kebab-case enums.
const SAFE_SHORT_STRING_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const SAFE_SOURCE_RE = /^[a-z0-9_./:-]{1,64}$/i;
const FORBIDDEN_KEY_RE = /(?:token|secret|password|passwd|cookie|email|auth|api_?key|bearer|url|host|ip|prompt|message|body|header|private|jwt|credential|user_?id|verifier|pkce|signature|(?:access|signing|ssh|session|encryption)_?key)/i;
const SECRET_VALUE_PREFIX_RE = /^(?:sk-|sk_|hws1_|hwe1_|hrs1_|hbg_|hven_|hvra_|sb_|sbp_|whsec_|pk_|rk_|phc_|ghp_|gho_|gh[sur]_|github_pat_|npm_|hf_|akia|aiza|xox|glpat-|pat_|user_|org_|sess_|cus_|sub_|bearer|eyj)/i;
// Rejects 32+ char hex/alphanumeric runs and 16+ char hex+digit digests anywhere
// in a token (including prefixed secrets) while allowing lowercase snake_case enums.
const HIGH_ENTROPY_RUN_RE = /^(?:[0-9a-f]{32,}|[a-z0-9-]{32,})$/i;
const HEX_RUN_16_RE = /[0-9a-f]{16,}/gi;
const UUID_DETAIL_KEYS = new Set(["session_id", "operation_id"]);

function hasEmbeddedHexDigest(value: string): boolean {
  const matches = value.match(HEX_RUN_16_RE);
  if (!matches) return false;
  return matches.some((run) => /[0-9]/.test(run) && /[a-f]/i.test(run));
}

export interface WorkspaceOpenSpanInput {
  openId: string;
  resourceKind: WorkspaceOpenResourceKind;
  resourceId: string;
  stage: WorkspaceOpenStage;
  outcome: WorkspaceOpenOutcome;
  durationMs: number;
  source: string;
  runtime?: string | null;
  detail?: Record<string, unknown> | null;
}

export function clampDurationMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_DURATION_MS, Math.round(value)));
}

export function elapsedMsSince(isoOrEpoch: unknown, nowMs = Date.now()): number | null {
  if (typeof isoOrEpoch === "number" && Number.isFinite(isoOrEpoch) && isoOrEpoch > 0) {
    return clampDurationMs(nowMs - isoOrEpoch);
  }
  if (typeof isoOrEpoch === "string" && isoOrEpoch.trim()) {
    const parsed = Date.parse(isoOrEpoch);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampDurationMs(nowMs - parsed);
    }
  }
  return null;
}

export function extractOpenIdFromHeaders(
  headers: Headers | { get(name: string): string | null } | null | undefined,
): string | null {
  if (!headers || typeof headers.get !== "function") return null;
  return parseOpenId(headers.get(OPEN_ID_HEADER));
}

export function resolveOpenId(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const parsed = parseOpenId(candidate);
    if (parsed) return parsed;
  }
  return randomUUID().toLowerCase();
}

function sanitizeIdentifier(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_SOURCE_RE.test(trimmed)) return null;
  return trimmed.slice(0, 64);
}

/**
 * Strict allowlist sanitizer for operational span metadata. Accepts only flat
 * finite numbers, booleans, and safe short enum tokens (or UUIDs for explicit
 * correlation keys). Rejects any key or value that could carry PII, URLs,
 * headers, or secrets.
 */
export function sanitizeOpenLatencyDetail(
  detail?: Record<string, unknown> | null,
): Record<string, number | boolean | string> {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return {};
  const out: Record<string, number | boolean | string> = {};
  let count = 0;

  for (const [rawKey, rawValue] of Object.entries(detail)) {
    if (count >= MAX_DETAIL_KEYS) break;
    if (rawValue === undefined || rawValue === null) continue;
    if (PROTOTYPE_KEYS.has(rawKey) || !SAFE_KEY_RE.test(rawKey) || FORBIDDEN_KEY_RE.test(rawKey)) continue;

    if (typeof rawValue === "boolean") {
      out[rawKey] = rawValue;
      count += 1;
      continue;
    }

    if (typeof rawValue === "number") {
      if (!Number.isFinite(rawValue)) continue;
      out[rawKey] = Math.round(rawValue);
      count += 1;
      continue;
    }

    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      if (!trimmed) continue;
      if (UUID_DETAIL_KEYS.has(rawKey)) {
        const uuid = parseOpenId(trimmed);
        if (uuid) {
          out[rawKey] = uuid;
          count += 1;
        }
        continue;
      }
      if (
        !SAFE_SHORT_STRING_RE.test(trimmed) ||
        SECRET_VALUE_PREFIX_RE.test(trimmed) ||
        HIGH_ENTROPY_RUN_RE.test(trimmed) ||
        hasEmbeddedHexDigest(trimmed)
      ) {
        continue;
      }
      out[rawKey] = trimmed;
      count += 1;
    }
  }

  return out;
}

/**
 * Writes one append-only latency span to public.workspace_open_latency_events.
 * Best-effort by contract: never throws and never fails a caller path.
 */
export async function recordWorkspaceOpenSpan(
  input: WorkspaceOpenSpanInput,
): Promise<boolean> {
  try {
    if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") return false;
    const openId = parseOpenId(input.openId);
    const resourceId = parseOpenId(input.resourceId);
    const source = sanitizeIdentifier(input.source);
    if (!openId || !resourceId || !source) return false;

    const runtime = sanitizeIdentifier(input.runtime);
    const detail = sanitizeOpenLatencyDetail(input.detail);

    const { error } = await supabaseAdmin
      .from("workspace_open_latency_events")
      .insert({
        open_id: openId,
        resource_kind: input.resourceKind,
        resource_id: resourceId,
        stage: input.stage,
        outcome: input.outcome,
        duration_ms: clampDurationMs(input.durationMs),
        source,
        runtime,
        detail,
      });

    if (error) {
      log.warn("workspace open latency span insert failed", {
        source: LOG_SOURCE,
        failureType: "workspace_open_latency_insert_failed",
        stage: input.stage,
        outcome: input.outcome,
      });
      return false;
    }
    return true;
  } catch {
    log.warn("workspace open latency span insert threw", {
      source: LOG_SOURCE,
      failureType: "workspace_open_latency_insert_threw",
      stage: input.stage,
      outcome: input.outcome,
    });
    return false;
  }
}

/**
 * Schedules a workspace open latency span strictly off the response critical
 * path via Next.js `after()`. Falls back to fire-and-forget when invoked
 * outside a Next.js request scope (e.g. background workers or unit tests).
 */
export function scheduleWorkspaceOpenSpan(input: WorkspaceOpenSpanInput): void {
  const work = () => recordWorkspaceOpenSpan(input).then(() => undefined, () => undefined);
  try {
    after(work);
  } catch {
    void work();
  }
}

export interface WakeTimingSummary {
  via?: string;
  healthzMs?: number;
  chatGatewayMs?: number;
  appMs?: number;
}

export function extractWakeTimingSummary(
  detail: Record<string, number | string | boolean | null>,
): WakeTimingSummary | undefined {
  const out: WakeTimingSummary = {};
  if (typeof detail.via === "string") out.via = detail.via;
  if (typeof detail.healthz_ms === "number" && Number.isFinite(detail.healthz_ms)) out.healthzMs = detail.healthz_ms;
  if (typeof detail.chat_gateway_ms === "number" && Number.isFinite(detail.chat_gateway_ms)) out.chatGatewayMs = detail.chat_gateway_ms;
  if (typeof detail.app_ms === "number" && Number.isFinite(detail.app_ms)) out.appMs = detail.app_ms;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function scheduleProvisionAppReadySpan(input: {
  agentId: string;
  operationId: string;
  agentType: string | null;
  evidence: string;
  source: string;
  operationStartedAt?: unknown;
  createdAt?: unknown;
  operationPayload?: unknown;
  nowMs?: number;
}): { totalProvisionMs: number | null; containerToAppMs: number | null } {
  const nowMs = input.nowMs ?? Date.now();
  const payload =
    input.operationPayload && typeof input.operationPayload === "object"
      ? (input.operationPayload as Record<string, unknown>)
      : null;
  // Anchor first-provision duration on immutable createdAt so recovery lease
  // rewrites of operation_started_at cannot truncate total_provision_ms.
  const totalProvisionMs = elapsedMsSince(input.createdAt ?? input.operationStartedAt, nowMs);
  const containerToAppMs = elapsedMsSince(payload?.container_ready_at, nowMs);
  const containerReadyMs =
    totalProvisionMs !== null && containerToAppMs !== null
      ? Math.max(0, totalProvisionMs - containerToAppMs)
      : null;
  scheduleWorkspaceOpenSpan({
    openId: input.operationId,
    resourceKind: "hivra_agent",
    resourceId: input.agentId,
    stage: "app_ready",
    outcome: "ok",
    durationMs: containerToAppMs ?? totalProvisionMs ?? 0,
    source: input.source,
    runtime: input.agentType,
    detail: {
      evidence: input.evidence,
      container_handoff_observed: containerToAppMs !== null,
      ...(totalProvisionMs !== null ? { total_provision_ms: totalProvisionMs } : {}),
      ...(containerReadyMs !== null ? { container_ready_ms: containerReadyMs } : {}),
    },
  });
  return { totalProvisionMs, containerToAppMs };
}
