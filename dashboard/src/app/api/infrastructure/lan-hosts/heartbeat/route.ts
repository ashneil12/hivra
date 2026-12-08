export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostHeartbeatSchema,
  recordLanHostHeartbeat,
} from "@/lib/infrastructure/lan-hosts";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { readBearerToken } from "@/lib/self-host/session-token";
import {
  hasStrictJsonContentType,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "../../connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  try {
    if (request.headers.get("origin") || request.headers.get("sec-fetch-site")) {
      return noStore(apiError("Browser origins cannot post host heartbeats.", 403));
    }

    const rateLimit = enforceRateLimit(`lan_host_heartbeat:${getIP(request)}`, {
      limit: 120,
      windowMs: 60_000,
    });
    if (!rateLimit.success) {
      return noStore(apiError("Too many heartbeat requests.", 429));
    }

    const bearer = readBearerToken(request.headers.get("authorization"));
    if (!bearer || !bearer.startsWith("hvn_")) {
      return noStore(apiError("Unauthorized", 401));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) {
      return noStore(apiError("Invalid heartbeat payload.", 400));
    }

    const validated = LanHostHeartbeatSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError("Invalid heartbeat fields.", 400));
    }

    const result = await recordLanHostHeartbeat(bearer, validated.data);
    if (!result.ok) {
      return noStore(apiError("Unauthorized", 401));
    }

    return noStore(apiSuccess({ ok: true, id: result.id }));
  } catch (error) {
    return noStore(
      apiError(
        error instanceof Error ? error.message : "Heartbeat failed.",
        500,
      ),
    );
  }
}
