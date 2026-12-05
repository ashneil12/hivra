import { createHash } from "node:crypto";

import { apiError } from "@/lib/api-response";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { enforceRateLimit } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const QUOTA_SOURCE = "platform-key-quota";
const MAX_CAS_ATTEMPTS = 3;
const FALLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;
const STORE_UNAVAILABLE_RETRY_MS = 60_000;

export interface PlatformKeyDailyQuotaOptions {
  scope: string;
  route: string;
  userId: string;
  dailyLimit: number;
}

export type PlatformKeyDailyQuotaResult =
  | { allowed: true; used: number; limit: number }
  | { allowed: false; retryAfterMs: number; reason: "quota_exceeded" | "quota_store_unavailable" };

function utcDayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function msUntilNextUtcMidnight(now: Date): number {
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(1_000, nextMidnight - now.getTime());
}

function quotaFingerprint(scope: string, userId: string, utcDay: string): string {
  return createHash("sha256")
    .update(`${QUOTA_SOURCE}:${scope}:${userId}:${utcDay}`, "utf8")
    .digest("hex");
}

function isUniqueViolation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === "23505" || Boolean(error.message?.toLowerCase().includes("duplicate key"));
}

/**
 * Enforces a durable per-user UTC-day cap for routes that fall back to a
 * shared platform API key.
 *
 * Counts are stored as already-archived `info` rows in `ops_events` (keyed by
 * a deterministic per-scope/user/day fingerprint) using compare-and-swap on
 * `occurrence_count`. Keeping `archived_at` set ensures these rows never
 * appear as open ops incidents. When `supabaseAdmin` is configured, database
 * errors fail closed so platform-key spend cannot bypass the cap.
 */
export async function consumePlatformKeyDailyQuota(
  options: PlatformKeyDailyQuotaOptions,
): Promise<PlatformKeyDailyQuotaResult> {
  const now = new Date();
  const nowIso = now.toISOString();
  const utcDay = utcDayKey(now);
  const retryAfterMs = msUntilNextUtcMidnight(now);

  if (!supabaseAdmin) {
    const memoryResult = enforceRateLimit(
      `${QUOTA_SOURCE}:${options.scope}:${options.userId}:${utcDay}`,
      { limit: options.dailyLimit, windowMs: FALLBACK_WINDOW_MS },
    );
    if (!memoryResult.success) {
      return { allowed: false, retryAfterMs: memoryResult.retryAfterMs, reason: "quota_exceeded" };
    }
    return { allowed: true, used: 1, limit: options.dailyLimit };
  }

  const fingerprint = quotaFingerprint(options.scope, options.userId, utcDay);

  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const { data: existing, error: selectError } = await supabaseAdmin
      .from("ops_events")
      .select("id, occurrence_count")
      .eq("fingerprint", fingerprint)
      .maybeSingle<{ id: string; occurrence_count: number | null }>();

    if (selectError) {
      return {
        allowed: false,
        retryAfterMs: STORE_UNAVAILABLE_RETRY_MS,
        reason: "quota_store_unavailable",
      };
    }

    if (!existing) {
      const { error: insertError } = await supabaseAdmin.from("ops_events").insert({
        fingerprint,
        source: QUOTA_SOURCE,
        severity: "info",
        title: `Platform key daily quota (${options.scope})`,
        message: `Daily platform-key usage counter for ${options.scope} on ${utcDay}.`,
        route: options.route,
        user_id: options.userId,
        occurrence_count: 1,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        archived_at: nowIso,
        metadata: {
          closed_reason: "quota_counter",
          scope: options.scope,
          utcDay,
          dailyLimit: options.dailyLimit,
        },
      });

      if (!insertError) {
        return { allowed: true, used: 1, limit: options.dailyLimit };
      }
      if (isUniqueViolation(insertError)) {
        continue;
      }
      return {
        allowed: false,
        retryAfterMs: STORE_UNAVAILABLE_RETRY_MS,
        reason: "quota_store_unavailable",
      };
    }

    const currentCount = typeof existing.occurrence_count === "number" ? existing.occurrence_count : 0;
    if (currentCount >= options.dailyLimit) {
      return { allowed: false, retryAfterMs, reason: "quota_exceeded" };
    }

    const nextCount = currentCount + 1;
    const { data: updated, error: updateError } = await supabaseAdmin
      .from("ops_events")
      .update({
        occurrence_count: nextCount,
        last_seen_at: nowIso,
        archived_at: nowIso,
      })
      .eq("id", existing.id)
      .eq("occurrence_count", currentCount)
      .select("id")
      .maybeSingle<{ id: string }>();

    if (updateError) {
      return {
        allowed: false,
        retryAfterMs: STORE_UNAVAILABLE_RETRY_MS,
        reason: "quota_store_unavailable",
      };
    }
    if (updated?.id) {
      return { allowed: true, used: nextCount, limit: options.dailyLimit };
    }
  }

  return {
    allowed: false,
    retryAfterMs: STORE_UNAVAILABLE_RETRY_MS,
    reason: "quota_store_unavailable",
  };
}

export function platformKeyQuotaDeniedResponse(
  result: Extract<PlatformKeyDailyQuotaResult, { allowed: false }>,
  exceededMessage: string,
): Response {
  const status = result.reason === "quota_exceeded" ? 429 : 503;
  const message =
    result.reason === "quota_exceeded"
      ? exceededMessage
      : "Daily quota check is temporarily unavailable. Please try again shortly.";
  const response = apiError(message, status);
  response.headers.set("Retry-After", String(retryAfterSeconds(result.retryAfterMs)));
  return response;
}
