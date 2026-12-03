export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { CliAuthStartSchema, createCliDeviceSession, resolvePublicHubOrigin } from "@/lib/infrastructure/cli-auth";
import {
  hasStrictJsonContentType,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  try {
    if (request.headers.get("origin") || request.headers.get("sec-fetch-site")) {
      return noStore(apiError("Browser origins cannot start CLI device login.", 403));
    }

    const ip = getIP(request);
    const limited = enforceRateLimit(`cli_auth_start_${ip}`, { limit: 30, windowMs: 60_000 });
    if (!limited.success) {
      return noStore(apiError("Too many login requests. Wait a moment and retry.", 429));
    }

    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!body.ok) return noStore(apiError("Invalid request body.", 400));

    const parsed = CliAuthStartSchema.safeParse(body.body);
    if (!parsed.success) {
      return noStore(apiError(parsed.error.issues[0]?.message || "Invalid CLI login request.", 400));
    }

    const session = await createCliDeviceSession(parsed.data);
    const origin = resolvePublicHubOrigin(request);
    const verificationUrl = `${origin}/dashboard/cli-auth?code=${encodeURIComponent(session.userCode)}`;

    return noStore(apiSuccess({
      deviceCode: session.deviceCode,
      userCode: session.userCode,
      verificationUrl,
      expiresAt: session.expiresAt,
      intervalSeconds: session.intervalSeconds,
    }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to start CLI login.", 500));
  }
}
