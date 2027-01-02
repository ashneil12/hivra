import { redactSensitiveCommandOutput } from '@/lib/command-output-redaction';
import { supabaseAdmin } from '@/lib/supabase';
import type { OpsEventSeverity } from '@/lib/ops-events';

export const OPS_EVENT_RESOLUTION_REASONS = [
  'fixed',
  'rollback',
  'auto_recovered',
  'manual_archive',
  'false_positive',
  'superseded_verdict',
  'quota_counter',
  'expired_unresolved',
  'stale_no_new_receipts',
] as const;

export type OpsEventResolutionReason = (typeof OPS_EVENT_RESOLUTION_REASONS)[number];

export const NON_MTTR_RESOLUTION_REASONS = [
  'false_positive',
  'superseded_verdict',
  'quota_counter',
  'expired_unresolved',
  'stale_no_new_receipts',
] as const;

const VALID_SEVERITIES: ReadonlySet<string> = new Set(['info', 'warn', 'error', 'fatal']);
const NON_MTTR_REASON_SET: ReadonlySet<string> = new Set(NON_MTTR_RESOLUTION_REASONS);
const VALID_REASON_SET: ReadonlySet<string> = new Set(OPS_EVENT_RESOLUTION_REASONS);

const MAX_RESOLVE_BATCH_IDS = 100;
const MAX_ACTOR_ID_LENGTH = 128;
const MAX_RELEASE_SHA_LENGTH = 128;
const MAX_ENVIRONMENT_LENGTH = 64;
const MAX_MTTR_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;
const MIN_RESOLVED_AT_MS = Date.UTC(2020, 0, 1, 0, 0, 0);
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const OCI_DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const RELEASE_TAG_RE = /^v?\d{1,12}\.\d{1,12}\.\d{1,12}(?:-[0-9A-Za-z.-]{1,32})?$/;
const SAFE_ACTOR_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

export interface ResolveOpsEventsInput {
  ids: string[];
  resolvedBy: string | null;
  resolutionReason: OpsEventResolutionReason;
  resolvedAt?: string;
  releaseSha?: string | null;
}

export interface ArchiveOpsEventsInput {
  ids: string[];
  archivedByUserId: string;
  resolutionReason?: OpsEventResolutionReason;
  releaseSha?: string | null;
}

export interface DeleteOpsEventsInput {
  ids: string[];
}

export const OPS_EVENT_SELECT_WITH_MTTR =
  'id, occurrence_count, archived_at, archived_by_user_id, first_seen_at, last_seen_at, incident_opened_at, resolved_at, resolved_by, resolution_reason, release_sha';
export const OPS_EVENT_SELECT_LEGACY =
  'id, occurrence_count, archived_at, archived_by_user_id, first_seen_at, last_seen_at';

export function isMissingOpsResolutionColumnError(
  error: { code?: string | null } | null | undefined,
): boolean {
  return error?.code === '42703' || error?.code === 'PGRST204';
}

export function buildOpsReopenCompensatePatch(
  row: {
    archived_at: string | null;
    archived_by_user_id: string | null;
    last_seen_at?: string | null;
    occurrence_count: number | null;
    incident_opened_at?: string | null;
    resolved_at?: string | null;
    resolved_by?: string | null;
    resolution_reason?: string | null;
    release_sha?: string | null;
  },
  includeResolutionCols: boolean,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    archived_at: row.archived_at,
    archived_by_user_id: row.archived_by_user_id ?? null,
  };
  if (row.last_seen_at !== undefined && row.last_seen_at !== null) patch.last_seen_at = row.last_seen_at;
  if (row.occurrence_count !== null && row.occurrence_count !== undefined) {
    patch.occurrence_count = row.occurrence_count;
  }
  if (!includeResolutionCols) return patch;
  if (row.incident_opened_at !== undefined) patch.incident_opened_at = row.incident_opened_at;
  if (row.resolved_at !== undefined) patch.resolved_at = row.resolved_at;
  if (row.resolved_by !== undefined) patch.resolved_by = row.resolved_by;
  if (row.resolution_reason !== undefined) patch.resolution_reason = row.resolution_reason;
  if (row.release_sha !== undefined) patch.release_sha = row.release_sha;
  return patch;
}

export interface OpsEventResolutionRecord {
  openedAt: string;
  resolvedAt: string;
  durationMs?: number;
  resolutionReason: OpsEventResolutionReason;
}

export interface OpsEventsMttrSummary {
  resolvedCount: number;
  excludedCount: number;
  meanMttrMs: number | null;
  p50MttrMs: number | null;
  p95MttrMs: number | null;
  minMttrMs: number | null;
  maxMttrMs: number | null;
  openCount?: number;
}

export interface GetOpsEventsMttrInput {
  since?: string;
  until?: string;
  severity?: OpsEventSeverity | null;
  environment?: string | null;
}

export function isMttrEligibleResolutionReason(reason: string): boolean {
  return VALID_REASON_SET.has(reason) && !NON_MTTR_REASON_SET.has(reason);
}

/**
 * Strictly allowlists Git SHAs (7–40 hex), OCI/OpenShip digests (`sha256:<64 hex>`),
 * and clean semver release tags. Rejects secrets, URLs, emails, and redacted strings
 * by returning `null` so sensitive data can never freeze into the append-only ledger.
 */
export function sanitizeReleaseSha(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_RELEASE_SHA_LENGTH) return null;
  const redacted = redactSensitiveCommandOutput(trimmed, Math.max(trimmed.length, 256));
  if (redacted !== trimmed) return null;
  if (GIT_SHA_RE.test(trimmed) || OCI_DIGEST_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (RELEASE_TAG_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Sanitizes an operator/service actor ID before writing to tenant-visible
 * `ops_events.resolved_by` and immutable `ops_event_resolutions.resolved_by`.
 * Rejects secret-like values, emails, URLs, control chars, and whitespace.
 */
export function sanitizeOpsActorId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ACTOR_ID_LENGTH) return null;
  const redacted = redactSensitiveCommandOutput(trimmed, Math.max(trimmed.length, 256));
  if (redacted !== trimmed) return null;
  if (trimmed.includes('@') || trimmed.includes('://')) return null;
  if (!SAFE_ACTOR_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function interpolatePercentile(sorted: number[], percentilePct: number): number {
  if (sorted.length === 1) return sorted[0];
  const numerator = BigInt(sorted.length - 1) * BigInt(percentilePct);
  const lower = Number(numerator / BigInt(100));
  const remainder = numerator % BigInt(100);
  if (remainder === BigInt(0)) return sorted[lower];
  const upper = lower + 1;
  const base = BigInt(sorted[lower]);
  const diff = BigInt(sorted[upper] - sorted[lower]);
  const scaled = base * BigInt(100) + diff * remainder;
  return Number((scaled + BigInt(50)) / BigInt(100));
}

/**
 * Pure MTTR rollup matching public.get_ops_events_mttr() semantics:
 * excludes non-MTTR reasons (`false_positive`, `superseded_verdict`, `quota_counter`,
 * `expired_unresolved`, `stale_no_new_receipts`) while reporting `excludedCount`
 * alongside mean, p50, p95, min, and max duration_ms.
 */
export function computeOpsEventsMttrSummary(
  records: ReadonlyArray<OpsEventResolutionRecord>,
): OpsEventsMttrSummary {
  const durations: number[] = [];
  let excludedCount = 0;

  for (const record of records) {
    if (NON_MTTR_REASON_SET.has(record.resolutionReason)) {
      excludedCount += 1;
      continue;
    }
    if (!VALID_REASON_SET.has(record.resolutionReason)) {
      continue;
    }
    let durationMs = record.durationMs;
    if (durationMs == null || !Number.isFinite(durationMs)) {
      const openedMs = Date.parse(record.openedAt);
      const resolvedMs = Date.parse(record.resolvedAt);
      if (!Number.isFinite(openedMs) || !Number.isFinite(resolvedMs)) {
        continue;
      }
      durationMs = Math.max(0, Math.floor(resolvedMs - openedMs));
    } else {
      durationMs = Math.max(0, Math.floor(durationMs));
    }
    durations.push(durationMs);
  }

  if (durations.length === 0) {
    return {
      resolvedCount: 0,
      excludedCount,
      meanMttrMs: null,
      p50MttrMs: null,
      p95MttrMs: null,
      minMttrMs: null,
      maxMttrMs: null,
    };
  }

  durations.sort((a, b) => a - b);
  const total = durations.reduce((acc, value) => acc + value, 0);

  return {
    resolvedCount: durations.length,
    excludedCount,
    meanMttrMs: Math.round(total / durations.length),
    p50MttrMs: interpolatePercentile(durations, 50),
    p95MttrMs: interpolatePercentile(durations, 95),
    minMttrMs: durations[0],
    maxMttrMs: durations[durations.length - 1],
  };
}

/**
 * Resolve one or more open `ops_events` with explicit MTTR metadata.
 *
 * Strictly scoped to currently open rows (`.is('archived_at', null).is('resolved_at', null)`),
 * bounded to 100 validated UUIDs per call, rejects out-of-bounds timestamps that would
 * poison the immutable ledger, and sets both `resolved_at` and `archived_at` so active
 * inbox queries (`archived_at IS NULL`) and fatal alert dedupe stay consistent.
 */
export async function resolveOpsEvents(
  input: ResolveOpsEventsInput,
): Promise<{ resolvedCount: number; error?: string }> {
  try {
    if (!supabaseAdmin) return { resolvedCount: 0, error: 'supabase admin client unavailable' };

    if (!VALID_REASON_SET.has(input.resolutionReason)) {
      return { resolvedCount: 0, error: 'invalid resolution reason' };
    }

    if (!Array.isArray(input.ids)) {
      return { resolvedCount: 0, error: 'invalid ids list' };
    }

    const ids = Array.from(
      new Set(
        input.ids
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => id.length > 0),
      ),
    );
    if (ids.length === 0) return { resolvedCount: 0 };
    if (ids.length > MAX_RESOLVE_BATCH_IDS) {
      return { resolvedCount: 0, error: `too many ids (max ${MAX_RESOLVE_BATCH_IDS})` };
    }
    if (!ids.every((id) => UUID_RE.test(id))) {
      return { resolvedCount: 0, error: 'invalid event id format' };
    }

    let resolvedAt: string;
    if (input.resolvedAt !== undefined) {
      const parsed = Date.parse(input.resolvedAt);
      const maxAllowedMs = Date.now() + MAX_FUTURE_SKEW_MS;
      if (!Number.isFinite(parsed) || parsed < MIN_RESOLVED_AT_MS || parsed > maxAllowedMs) {
        return { resolvedCount: 0, error: 'invalid resolvedAt timestamp' };
      }
      resolvedAt = new Date(parsed).toISOString();
    } else {
      resolvedAt = new Date().toISOString();
    }

    const releaseSha = sanitizeReleaseSha(input.releaseSha);
    const resolvedBy = sanitizeOpsActorId(input.resolvedBy);

    const { data, error } = await supabaseAdmin
      .from('ops_events')
      .update({
        resolved_at: resolvedAt,
        resolved_by: resolvedBy,
        resolution_reason: input.resolutionReason,
        release_sha: releaseSha,
        archived_at: resolvedAt,
        archived_by_user_id: resolvedBy,
      })
      .in('id', ids)
      .is('archived_at', null)
      .is('resolved_at', null)
      .select('id');

    if (error) return { resolvedCount: 0, error: error.message };

    return {
      resolvedCount: data?.length || 0,
    };
  } catch (err) {
    return { resolvedCount: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

function toNullableNumber(value: unknown): number | null {
  if (value == null) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Query reopen-safe incident MTTR rollup from `public.get_ops_events_mttr()`.
 */
export async function getOpsEventsMttr(
  input: GetOpsEventsMttrInput = {},
): Promise<{ summary: OpsEventsMttrSummary | null; error?: string }> {
  try {
    if (!supabaseAdmin) return { summary: null, error: 'supabase admin client unavailable' };

    const params: Record<string, string | null> = {};
    let sinceMs: number | null = null;
    let untilMs: number | null = null;

    if (input.since !== undefined) {
      const parsed = Date.parse(input.since);
      if (!Number.isFinite(parsed)) {
        return { summary: null, error: 'invalid since timestamp' };
      }
      sinceMs = parsed;
      params.p_since = new Date(parsed).toISOString();
    }
    if (input.until !== undefined) {
      const parsed = Date.parse(input.until);
      if (!Number.isFinite(parsed)) {
        return { summary: null, error: 'invalid until timestamp' };
      }
      untilMs = parsed;
      params.p_until = new Date(parsed).toISOString();
    }
    const effectiveUntil = untilMs ?? Date.now();
    const effectiveSince = sinceMs ?? effectiveUntil - 7 * 24 * 60 * 60 * 1000;
    if (effectiveSince > effectiveUntil) {
      return { summary: null, error: 'since must be before or equal to until' };
    }
    if (effectiveUntil - effectiveSince > MAX_MTTR_WINDOW_MS) {
      return { summary: null, error: 'MTTR query window must not exceed 366 days' };
    }

    if (input.severity !== undefined) {
      if (input.severity !== null && !VALID_SEVERITIES.has(input.severity)) {
        return { summary: null, error: 'invalid severity filter' };
      }
      params.p_severity = input.severity;
    }
    if (input.environment !== undefined) {
      if (input.environment !== null) {
        const trimmedEnv = input.environment.trim();
        if (!trimmedEnv || trimmedEnv.length > MAX_ENVIRONMENT_LENGTH) {
          return { summary: null, error: 'invalid environment filter' };
        }
        params.p_environment = trimmedEnv;
      } else {
        params.p_environment = null;
      }
    }

    const { data, error } = await supabaseAdmin.rpc('get_ops_events_mttr', params);
    if (error) return { summary: null, error: error.message };

    const row = Array.isArray(data)
      ? (data[0] as Record<string, unknown> | undefined)
      : (data as Record<string, unknown> | null);
    if (!row) {
      return {
        summary: {
          resolvedCount: 0,
          excludedCount: 0,
          meanMttrMs: null,
          p50MttrMs: null,
          p95MttrMs: null,
          minMttrMs: null,
          maxMttrMs: null,
          openCount: 0,
        },
      };
    }

    return {
      summary: {
        resolvedCount: Number(row.resolved_count ?? 0),
        excludedCount: Number(row.excluded_count ?? 0),
        meanMttrMs: toNullableNumber(row.mean_mttr_ms),
        p50MttrMs: toNullableNumber(row.p50_mttr_ms),
        p95MttrMs: toNullableNumber(row.p95_mttr_ms),
        minMttrMs: toNullableNumber(row.min_mttr_ms),
        maxMttrMs: toNullableNumber(row.max_mttr_ms),
        openCount: Number(row.open_count ?? 0),
      },
    };
  } catch (err) {
    return { summary: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function archiveOpsEvents(
  input: ArchiveOpsEventsInput,
): Promise<{ archivedCount: number; error?: string }> {
  try {
    if (!supabaseAdmin) return { archivedCount: 0, error: 'supabase admin client unavailable' };
    if (!Array.isArray(input.ids)) return { archivedCount: 0, error: 'invalid ids list' };

    const ids = Array.from(
      new Set(
        input.ids
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => id.length > 0),
      ),
    );
    if (ids.length === 0) return { archivedCount: 0 };

    const archivedAt = new Date().toISOString();
    const resolutionReason = input.resolutionReason ?? 'manual_archive';
    if (!VALID_REASON_SET.has(resolutionReason)) {
      return { archivedCount: 0, error: 'invalid resolution reason' };
    }
    const actorId = sanitizeOpsActorId(input.archivedByUserId);
    const releaseSha = sanitizeReleaseSha(input.releaseSha);

    const legacyPatch = { archived_at: archivedAt, archived_by_user_id: actorId };
    let { data, error } = await supabaseAdmin
      .from('ops_events')
      .update({
        ...legacyPatch,
        resolved_at: archivedAt,
        resolved_by: actorId,
        resolution_reason: resolutionReason,
        ...(releaseSha !== null ? { release_sha: releaseSha } : {}),
      })
      .in('id', ids)
      .is('archived_at', null)
      .select('id');

    if (isMissingOpsResolutionColumnError(error)) {
      ({ data, error } = await supabaseAdmin
        .from('ops_events')
        .update(legacyPatch)
        .in('id', ids)
        .is('archived_at', null)
        .select('id'));
    }

    if (error) return { archivedCount: 0, error: error.message };
    return { archivedCount: data?.length || 0 };
  } catch (err) {
    return { archivedCount: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteOpsEvents(
  input: DeleteOpsEventsInput,
): Promise<{ deletedCount: number; error?: string }> {
  try {
    if (!supabaseAdmin) return { deletedCount: 0, error: 'supabase admin client unavailable' };
    if (!Array.isArray(input.ids)) return { deletedCount: 0, error: 'invalid ids list' };

    const ids = Array.from(
      new Set(
        input.ids
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => id.length > 0),
      ),
    );
    if (ids.length === 0) return { deletedCount: 0 };

    const { data, error } = await supabaseAdmin
      .from('ops_events')
      .delete()
      .in('id', ids)
      .select('id');

    if (error) return { deletedCount: 0, error: error.message };
    return { deletedCount: data?.length || 0 };
  } catch (err) {
    return { deletedCount: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
