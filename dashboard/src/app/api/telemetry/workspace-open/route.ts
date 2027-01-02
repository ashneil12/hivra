export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { supabaseAdmin } from "@/lib/supabase";
import {
  CLIENT_WORKSPACE_OPEN_OUTCOMES,
  CLIENT_WORKSPACE_OPEN_STAGES,
  WORKSPACE_OPEN_RESOURCE_KINDS,
} from "@/lib/telemetry/open-id";
import { scheduleWorkspaceOpenSpan } from "@/lib/telemetry/workspace-open-latency";

const BODY_LIMIT_BYTES = 1_024;
const CHAT_READINESS_STATES = [
  "provider_configured",
  "native_connected",
  "sign_in_required",
  "upgrade_required",
  "unavailable",
] as const;

const detailSchema = z
  .object({
    readiness_state: z.enum(CHAT_READINESS_STATES).optional(),
    from_wake_overlap: z.boolean().optional(),
    revision: z.number().int().min(0).max(1_000_000).optional(),
    load_attempt: z.number().int().min(0).max(1_000).optional(),
    liveness_source: z.enum(["postmessage", "probe"]).optional(),
  })
  .strict();

const requestSchema = z
  .object({
    openId: z.string().uuid(),
    resourceKind: z.enum(WORKSPACE_OPEN_RESOURCE_KINDS),
    resourceId: z.string().uuid(),
    stage: z.enum(CLIENT_WORKSPACE_OPEN_STAGES),
    outcome: z.enum(CLIENT_WORKSPACE_OPEN_OUTCOMES),
    durationMs: z.number().int().min(0).max(86_400_000),
    runtime: z.string().regex(/^[a-z0-9_.:-]{1,64}$/i).optional(),
    detail: detailSchema.optional(),
  })
  .strict();

function noStore(response: Response) {
  response.headers.set("Cache-Control", "no-store, private");
  return response;
}

/**
 * Authenticated, owner-scoped ingest for client-observed workspace open
 * milestones (`readiness_probe` and `chat_alive`), correlated on `open_id`.
 * Persists strictly off the critical path via Next.js `after()`.
 */
export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (request.nextUrl.search || !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }

    const limited = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "telemetry_workspace_open",
      userId,
      limit: 120,
      windowMs: 60_000,
    });
    if (limited) return noStore(limited);

    if (!hasStrictJsonContentType(request) || request.headers.has("content-encoding")) {
      return noStore(apiError("JSON required", 415));
    }

    const parsedBody = await readBoundedJson(request, BODY_LIMIT_BYTES, 5_000);
    if (!parsedBody.ok) {
      const status = parsedBody.reason === "too_large" ? 413 : parsedBody.reason === "timeout" ? 408 : 400;
      return noStore(apiError("Invalid request", status));
    }

    const parsed = requestSchema.safeParse(parsedBody.body);
    if (!parsed.success) {
      return noStore(apiError("Invalid telemetry payload", 400));
    }

    if (!supabaseAdmin) {
      return noStore(apiError("Database not configured", 500));
    }

    const { openId, resourceKind, resourceId, stage, outcome, durationMs, detail } = parsed.data;
    const table = resourceKind === "hivra_agent" ? "hivra_agents" : "hermes_instances";
    const selectCols = resourceKind === "hivra_agent" ? "id,type" : "id,backend";
    const baseQuery = supabaseAdmin
      .from(table)
      .select(selectCols)
      .eq("id", resourceId)
      .eq("user_id", userId);
    const activeQuery =
      resourceKind === "hermes_instance"
        ? baseQuery
            .is("deleted_at", null)
            .not("status", "in", '("deleted","scheduled_for_deletion")')
        : baseQuery.neq("status", "deleted");
    const { data: ownedRow, error: lookupError } = await activeQuery.maybeSingle();

    if (lookupError && !["PGRST116", "22P02"].includes(lookupError.code)) {
      return noStore(apiError("Telemetry unavailable", 503));
    }
    if (!ownedRow) {
      return noStore(apiError("Resource not found", 404));
    }

    const rowRecord = ownedRow as unknown as Record<string, unknown>;
    // Derive runtime strictly from the owned DB record (never persist untrusted client strings).
    const resolvedRuntime =
      resourceKind === "hivra_agent"
        ? typeof rowRecord.type === "string" ? rowRecord.type : null
        : typeof rowRecord.backend === "string" ? rowRecord.backend : null;

    scheduleWorkspaceOpenSpan({
      openId,
      resourceKind,
      resourceId,
      stage,
      outcome,
      durationMs,
      source: "client-workspace-open",
      runtime: resolvedRuntime,
      detail,
    });

    return noStore(apiSuccess({ accepted: true, openId: openId.toLowerCase() }, 202));
  } catch (error) {
    return noStore(handleApiError(error));
  }
}
