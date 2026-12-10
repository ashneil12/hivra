export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { decryptApiKey } from "@/lib/crypto";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { supabaseAdmin } from "@/lib/supabase";
import { MAX_INGEST_DAYS, normalizeUsageRows } from "./usage-normalization";

const ROUTE = "/api/agent-usage/ingest";
const INSTANCE_SOURCE = "agent_usage_beacon";
const OPERATOR_SOURCE = "operator_usage_beacon";
const MAX_PAYLOAD_BYTES = 256 * 1024;
const IP_RATE_LIMIT = { limit: 60, windowMs: 60_000 };
const INSTANCE_RATE_LIMIT = { limit: 12, windowMs: 60_000 };

const PayloadSchema = z.object({
  instanceId: z.string().uuid(),
  days: z.array(z.unknown()).min(1).max(MAX_INGEST_DAYS),
});

function bearerFromRequest(request: NextRequest): string | null {
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  const bearer = match?.[1]?.trim();
  return bearer || null;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function rateLimitDeniedResponse(retryAfterMs: number) {
  const response = apiError("Too Many Requests", 429);
  response.headers.set("Retry-After", String(retryAfterSeconds(retryAfterMs)));
  return response;
}

export async function POST(request: NextRequest) {
  try {
    const ipLimit = enforceRateLimit(`agent_usage_ingest_ip:${getIP(request)}`, IP_RATE_LIMIT);
    if (!ipLimit.success) {
      return rateLimitDeniedResponse(ipLimit.retryAfterMs);
    }

    const bearer = bearerFromRequest(request);
    if (!bearer) {
      return apiError("Unauthorized", 401, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: INSTANCE_SOURCE,
        failureType: "missing_bearer",
        logLevel: "warn",
      });
    }


    const contentLength = Number(request.headers.get("content-length") || "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_PAYLOAD_BYTES) {
      return apiError("Usage payload too large", 413, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: INSTANCE_SOURCE,
        failureType: "payload_too_large",
      });
    }

    if (!supabaseAdmin) {
      return apiError("Database not configured", 500, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: INSTANCE_SOURCE,
        failureType: "supabase_admin_missing",
      });
    }

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_PAYLOAD_BYTES) {
        return apiError("Usage payload too large", 413, undefined, undefined, {
          route: ROUTE,
          method: "POST",
          source: INSTANCE_SOURCE,
          failureType: "payload_too_large",
        });
      }
    }

    const rawBody = await request.text().catch(() => "");
    if (Buffer.byteLength(rawBody, "utf8") > MAX_PAYLOAD_BYTES) {
      return apiError("Usage payload too large", 413, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: INSTANCE_SOURCE,
        failureType: "payload_too_large",
      });
    }

    let decodedBody: unknown = {};
    try {
      decodedBody = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      decodedBody = {};
    }

    const parsed = PayloadSchema.safeParse(decodedBody);
    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message || "Invalid usage payload", 400, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: INSTANCE_SOURCE,
        failureType: "invalid_payload",
      });
    }

    const days = normalizeUsageRows(parsed.data.days);
    if (!days) {
      return apiError("Invalid usage rows", 400, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: INSTANCE_SOURCE,
        failureType: "invalid_usage_rows",
        instanceId: parsed.data.instanceId,
      });
    }

    const { data: instance, error: instanceError } = await supabaseAdmin
      .from("hermes_instances")
      .select("api_server_key_encrypted")
      .eq("id", parsed.data.instanceId)
      .neq("status", "deleted")
      .maybeSingle<{ api_server_key_encrypted: string | null }>();

    if (instanceError) {
      return apiError("Failed to load agent", 500, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: INSTANCE_SOURCE,
        failureType: "instance_lookup_failed",
        instanceId: parsed.data.instanceId,
      });
    }

    const harvestedAt = new Date().toISOString();

    if (instance?.api_server_key_encrypted) {
      let storedKey = "";
      try {
        storedKey = decryptApiKey(instance.api_server_key_encrypted);
      } catch {
        storedKey = "";
      }

      if (!storedKey || !safeEqual(storedKey, bearer)) {
        return apiError("Unauthorized", 401, undefined, undefined, {
          route: ROUTE,
          method: "POST",
          source: INSTANCE_SOURCE,
          failureType: "bearer_mismatch",
          instanceId: parsed.data.instanceId,
          logLevel: "warn",
        });
      }

      const instanceLimit = enforceRateLimit(
        `agent_usage_ingest_instance:${parsed.data.instanceId}`,
        INSTANCE_RATE_LIMIT,
      );
      if (!instanceLimit.success) {
        return rateLimitDeniedResponse(instanceLimit.retryAfterMs);
      }

      const rows = days.map((day) => ({
        instance_id: parsed.data.instanceId,
        stat_date: day.stat_date,
        input_tokens: day.input_tokens,
        output_tokens: day.output_tokens,
        total_tokens: day.total_tokens,
        cache_read_tokens: day.cache_read_tokens,
        reasoning_tokens: day.reasoning_tokens,
        estimated_cost_usd: day.estimated_cost_usd,
        sessions: day.sessions,
        api_calls: day.api_calls,
        by_model: day.by_model,
        by_provider: day.by_provider,
        source: INSTANCE_SOURCE,
        harvested_at: harvestedAt,
      }));

      const { error: upsertError } = await supabaseAdmin
        .from("instance_usage_snapshots")
        .upsert(rows, { onConflict: "instance_id,stat_date" });

      if (upsertError) {
        return apiError("Failed to save usage snapshot", 500, undefined, undefined, {
          route: ROUTE,
          method: "POST",
          source: INSTANCE_SOURCE,
          failureType: "usage_snapshot_upsert_failed",
          instanceId: parsed.data.instanceId,
        });
      }

      const rollupDates = Array.from(new Set(days.map((day) => day.stat_date))).sort();

      return apiSuccess({
        ingested: rows.length,
        instanceId: parsed.data.instanceId,
        source: INSTANCE_SOURCE,
        rollupOk: true,
        rollupDeferred: true,
        rollupDates,
      });
    }

    const { data: operatorSource, error: operatorError } = await supabaseAdmin
      .from("operator_usage_sources")
      .select("id, name, source_type, api_key_sha256, active")
      .eq("id", parsed.data.instanceId)
      .eq("active", true)
      .maybeSingle<{
        id: string;
        name: string | null;
        source_type: string | null;
        api_key_sha256: string | null;
        active: boolean | null;
      }>();

    if (operatorError) {
      return apiError("Failed to load agent", 500, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: OPERATOR_SOURCE,
        failureType: "operator_source_lookup_failed",
        instanceId: parsed.data.instanceId,
      });
    }
    // An unknown or keyless source gets the same 401 as a wrong bearer, so the
    // response cannot tell which agent ids exist.
    if (!operatorSource?.api_key_sha256) {
      return apiError("Unauthorized", 401, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: OPERATOR_SOURCE,
        failureType: "source_not_found",
        instanceId: parsed.data.instanceId,
        logLevel: "warn",
      });
    }

    if (!safeEqual(operatorSource.api_key_sha256, sha256Hex(bearer))) {
      return apiError("Unauthorized", 401, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: OPERATOR_SOURCE,
        failureType: "bearer_hash_mismatch",
        instanceId: parsed.data.instanceId,
        logLevel: "warn",
      });
    }

    const operatorLimit = enforceRateLimit(
      `agent_usage_ingest_instance:${parsed.data.instanceId}`,
      INSTANCE_RATE_LIMIT,
    );
    if (!operatorLimit.success) {
      return rateLimitDeniedResponse(operatorLimit.retryAfterMs);
    }

    const sourceType = operatorSource.source_type || "internal_operator_canary";
    const rows = days.map((day) => ({
      source_id: operatorSource.id,
      source_type: sourceType,
      stat_date: day.stat_date,
      input_tokens: day.input_tokens,
      output_tokens: day.output_tokens,
      total_tokens: day.total_tokens,
      cache_read_tokens: day.cache_read_tokens,
      reasoning_tokens: day.reasoning_tokens,
      estimated_cost_usd: day.estimated_cost_usd,
      sessions: day.sessions,
      api_calls: day.api_calls,
      by_model: day.by_model,
      by_provider: day.by_provider,
      source: OPERATOR_SOURCE,
      harvested_at: harvestedAt,
    }));

    const { error: upsertError } = await supabaseAdmin
      .from("operator_usage_snapshots")
      .upsert(rows, { onConflict: "source_id,stat_date" });

    if (upsertError) {
      return apiError("Failed to save usage snapshot", 500, undefined, undefined, {
        route: ROUTE,
        method: "POST",
        source: OPERATOR_SOURCE,
        failureType: "operator_usage_snapshot_upsert_failed",
        instanceId: parsed.data.instanceId,
      });
    }

    let anchorOk = true;
    try {
      const { error: anchorError } = await supabaseAdmin.rpc("roll_token_anchor");
      if (anchorError) anchorOk = false;
    } catch {
      anchorOk = false;
    }

    return apiSuccess({
      ingested: rows.length,
      instanceId: parsed.data.instanceId,
      source: OPERATOR_SOURCE,
      rollupOk: true,
      anchorOk,
      rollupDates: Array.from(new Set(days.map((day) => day.stat_date))).sort(),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
