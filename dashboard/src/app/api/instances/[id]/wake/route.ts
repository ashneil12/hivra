// Gateway auto-wake Phase 1: wake-status endpoint backing the public
// /wake/[instanceId] page.
//
// GET returns a minimal owner-scoped snapshot the wake page needs to drive an
// honest progress UI: the row's status/lifecycle plus the box URL to send the
// user back to. It deliberately does NOT probe the gateway — the existing
// /api/instances/[id]/health route owns probing (and the promote-to-running
// DB flip); the wake page polls that for readiness and uses this route for
// facts + the wake_succeeded telemetry emit.
//
// Telemetry: when called with ?wake_id=<id minted by the wake page> and the
// row is running, emits wake_succeeded (deduped in PostHog via $insert_id on
// the wake_id) so reactivation campaigns can measure completed wakes.
//
// Auth: Clerk session required (the /api/instances(.*) middleware matcher
// also force-protects this path). Unauthenticated visitors never reach this —
// the wake page shows them a sign-in CTA instead.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { supabaseAdmin } from "@/lib/supabase";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { enforceRateLimit } from "@/lib/rate-limit";
import { getAllowedRequestOrigins } from "@/lib/self-host/request-origin";
import { captureWakeEvent } from "@/lib/telemetry/wake-events";
import {
  clampDurationMs,
  extractOpenIdFromHeaders,
  OPEN_ID_HEADER,
  parseOpenId,
  scheduleWorkspaceOpenSpan,
} from "@/lib/telemetry/workspace-open-latency";

interface WakeStatusRow {
  id: string;
  status: string | null;
  lifecycle_state: string | null;
  paused_reason: string | null;
  gateway_url: string | null;
  backend?: string | null;
}

/** Statuses the wake page may fire a start action for. Transitional states
 *  (provisioning/redeploying) skip straight to health polling; error rows get
 *  pointed at the dashboard where the richer recovery UI lives. */
const WAKEABLE_STATUSES = new Set(["stopped", "paused"]);

function noStore<T extends Response>(response: T): T {
  response.headers.set("Cache-Control", "no-store, private");
  return response;
}

/**
 * Only allow telemetry side-effects on same-origin GET requests so a same-site
 * or cross-site page (e.g. a user/model-controlled box-*.hermesos.cloud page)
 * cannot poison wake SLOs via SameSite=Lax subresource GETs. Fails closed when
 * Sec-Fetch-Site, Origin, and Referer are all absent, and compares Origin and
 * Referer against proxy-aware allowed public origins.
 */
function isSameOriginTelemetryGet(req: NextRequest): boolean {
  const fetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? "";
  const originHeader = req.headers.get("origin")?.trim() ?? "";
  const refererHeader = req.headers.get("referer")?.trim() ?? "";

  if (!fetchSite && !originHeader && !refererHeader) return false;
  if (fetchSite && fetchSite !== "same-origin") return false;

  const allowed = getAllowedRequestOrigins(req);
  if (originHeader) {
    try {
      if (!allowed.has(new URL(originHeader).origin)) return false;
    } catch {
      return false;
    }
  }
  if (refererHeader) {
    try {
      if (!allowed.has(new URL(refererHeader).origin)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const startedAt = Date.now();
  try {
    const { userId } = await auth();
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!supabaseAdmin) return noStore(apiError("Database not configured", 500));

    const { id } = await params;

    const { data: instance, error: instError } = await supabaseAdmin
      .from("hermes_instances")
      .select("id, status, lifecycle_state, paused_reason, gateway_url, backend")
      .eq("id", id)
      .eq("user_id", userId)
      .is("deleted_at", null)
      .not("status", "in", '("deleted","scheduled_for_deletion")')
      .single<WakeStatusRow>();
    if (instError && !["PGRST116", "22P02"].includes(instError.code)) {
      return noStore(apiError("Failed to look up instance", 500));
    }
    if (!instance) return noStore(apiError("Instance not found or unauthorized", 404));

    const status = instance.status ?? null;
    const running = status === "running";

    const wakeId = req.nextUrl.searchParams.get("wake_id")?.trim().slice(0, 64) || null;
    const explicitOpenId =
      parseOpenId(req.nextUrl.searchParams.get("open_id")) ??
      extractOpenIdFromHeaders(req.headers);
    const correlatedOpenId = explicitOpenId ?? parseOpenId(wakeId);
    const rawElapsed = req.nextUrl.searchParams.get("elapsed_ms");
    const elapsedMsRaw = rawElapsed !== null && rawElapsed.trim() !== "" ? Number(rawElapsed) : Number.NaN;
    const hasElapsedMs = Number.isFinite(elapsedMsRaw) && elapsedMsRaw >= 0;
    const clampedElapsedMs = hasElapsedMs ? clampDurationMs(Math.floor(elapsedMsRaw)) : null;
    const allowTelemetryWrite = isSameOriginTelemetryGet(req);

    // Only emit wake telemetry on same-origin calls and throttle per user so
    // repeated polls or cross-origin/same-site GETs cannot poison SLOs or
    // flood PostHog / workspace_open_latency_events.
    if (
      running &&
      allowTelemetryWrite &&
      (wakeId || correlatedOpenId) &&
      enforceRateLimit(`instance_wake_span:${userId}`, { limit: 30, windowMs: 60_000 }).success
    ) {
      if (wakeId) {
        captureWakeEvent("wake_succeeded", {
          userId,
          instanceId: id,
          wakeId,
          source: "wake_page",
          properties: {
            ...(clampedElapsedMs !== null ? { elapsed_ms: clampedElapsedMs } : {}),
            ...(explicitOpenId ? { open_id: explicitOpenId } : {}),
          },
        });
      }

      if (correlatedOpenId) {
        scheduleWorkspaceOpenSpan({
          openId: correlatedOpenId,
          resourceKind: "hermes_instance",
          resourceId: instance.id,
          stage: "wake_instance",
          outcome: "ok",
          durationMs: clampedElapsedMs ?? Date.now() - startedAt,
          source: "api-instance-wake",
          runtime: instance.backend ?? null,
          detail: {
            has_wake_id: Boolean(wakeId),
            elapsed_reported: clampedElapsedMs !== null,
          },
        });
      }
    }

    const response = noStore(apiSuccess({
      status,
      lifecycleState: instance.lifecycle_state ?? null,
      pausedReason: instance.paused_reason ?? null,
      running,
      wakeable: !running && WAKEABLE_STATUSES.has(status ?? ""),
      boxUrl: instance.gateway_url ?? null,
    }));
    if (correlatedOpenId) {
      response.headers.set(OPEN_ID_HEADER, correlatedOpenId);
    }
    return response;
  } catch (err) {
    return noStore(handleApiError(err));
  }
}
