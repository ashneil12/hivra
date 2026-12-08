export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostRegisterSchema,
  claimLanHostWithToken,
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
    // Defense-in-depth: claim tokens are redeemed directly by a host daemon over
    // HTTPS, never from a browser page.
    if (request.headers.get("origin") || request.headers.get("sec-fetch-site")) {
      return noStore(apiError("Browser origins cannot redeem host claim tokens.", 403));
    }

    const rateLimit = enforceRateLimit(`lan_host_claim:${getIP(request)}`, {
      limit: 20,
      windowMs: 60_000,
    });
    if (!rateLimit.success) {
      return noStore(apiError("Too many host claim attempts.", 429));
    }

    const claimToken = readBearerToken(request.headers.get("authorization"));
    if (!claimToken || !claimToken.startsWith("hvc_")) {
      return noStore(apiError("Missing or invalid host claim token.", 401));
    }

    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) {
      return noStore(apiError("Invalid host registration payload.", 400));
    }

    const validated = LanHostRegisterSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError("Invalid host registration fields.", 400));
    }

    const claimed = await claimLanHostWithToken(claimToken, validated.data);
    if (!claimed) {
      return noStore(apiError("Invalid, expired, or already-used host claim token.", 401));
    }

    return noStore(apiSuccess(claimed, 201));
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to claim host registration.";
    return noStore(apiError(message, 500));
  }
}
