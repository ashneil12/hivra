import type { SupabaseClient } from "@supabase/supabase-js";

import { apiError } from "@/lib/api-response";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";

const IP_RATE_LIMIT = { limit: 60, windowMs: 60_000 };
const INSTANCE_RATE_LIMIT = { limit: 10, windowMs: 5 * 60_000 };
const FAILURE_DEDUP_WINDOW_MS = 15 * 60_000;
const MAX_DEDUP_ENTRIES = 2_000;

let guardKeyEpoch = 0;
const recentFailureReports = new Map<string, number>();

function pruneDedupMap(now: number): void {
  if (recentFailureReports.size <= MAX_DEDUP_ENTRIES) return;
  for (const [key, recordedAt] of recentFailureReports.entries()) {
    if (now - recordedAt > FAILURE_DEDUP_WINDOW_MS) {
      recentFailureReports.delete(key);
    }
  }
}

function failureDedupKey(instanceId: string, targetDigest: string | null, kind: string): string {
  return `${instanceId}:${targetDigest ?? "none"}:${kind}`;
}

function rateLimitDeniedResponse(retryAfterMs: number) {
  const response = apiError("Too Many Requests", 429);
  response.headers.set("Retry-After", String(retryAfterSeconds(retryAfterMs)));
  return response;
}

export function enforceUpdateReportIpRateLimit(clientIp: string): Response | null {
  const result = enforceRateLimit(
    `instance_update_report_ip:${guardKeyEpoch}:${clientIp}`,
    IP_RATE_LIMIT,
  );
  return result.success ? null : rateLimitDeniedResponse(result.retryAfterMs);
}

export function enforceUpdateReportInstanceRateLimit(instanceId: string): Response | null {
  const result = enforceRateLimit(
    `instance_update_report_instance:${guardKeyEpoch}:${instanceId}`,
    INSTANCE_RATE_LIMIT,
  );
  return result.success ? null : rateLimitDeniedResponse(result.retryAfterMs);
}

export async function isDuplicateFailureReport(
  db: SupabaseClient,
  input: {
    instanceId: string;
    targetDigest: string | null;
    kind: string;
    checkDurableReleaseEvents: boolean;
  },
): Promise<boolean> {
  const now = Date.now();
  const key = failureDedupKey(input.instanceId, input.targetDigest, input.kind);
  const lastSeen = recentFailureReports.get(key);
  if (lastSeen !== undefined && now - lastSeen <= FAILURE_DEDUP_WINDOW_MS) {
    return true;
  }

  if (!input.checkDurableReleaseEvents) {
    return false;
  }

  try {
    const cutoffIso = new Date(now - FAILURE_DEDUP_WINDOW_MS).toISOString();
    let query = db
      .from("hermes_release_events")
      .select("id, created_at")
      .eq("instance_id", input.instanceId)
      .eq("kind", input.kind);

    query = input.targetDigest
      ? query.eq("digest", input.targetDigest)
      : query.is("digest", null);

    if (typeof query.gte === "function") {
      query = query.gte("created_at", cutoffIso);
    }
    if (typeof query.limit === "function") {
      query = query.limit(1);
    }

    const { data, error } = await query;
    if (!error && Array.isArray(data) && data.length > 0) {
      const hasRecent = data.some((row) => {
        const createdAt = (row as { created_at?: unknown })?.created_at;
        if (typeof createdAt !== "string") return true;
        const ts = Date.parse(createdAt);
        return Number.isNaN(ts) || now - ts <= FAILURE_DEDUP_WINDOW_MS;
      });
      if (hasRecent) {
        recentFailureReports.set(key, now);
        return true;
      }
    }
  } catch {
    // Fall back to in-memory dedup if durable lookup is unavailable.
  }

  return false;
}

export function markFailureReportRecorded(input: {
  instanceId: string;
  targetDigest: string | null;
  kind: string;
}): void {
  const now = Date.now();
  pruneDedupMap(now);
  recentFailureReports.set(
    failureDedupKey(input.instanceId, input.targetDigest, input.kind),
    now,
  );
}

export function clearFailureReportsForInstance(instanceId: string): void {
  const prefix = `${instanceId}:`;
  for (const key of recentFailureReports.keys()) {
    if (key.startsWith(prefix)) {
      recentFailureReports.delete(key);
    }
  }
}

export function resetUpdateReportGuardsForTest(): void {
  guardKeyEpoch += 1;
  recentFailureReports.clear();
}
