export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { CliExchangeRedeemSchema, redeemCliExchangeCode } from "@/lib/infrastructure/cli-auth";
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
      return noStore(apiError("Browser origins cannot redeem coding-agent connect codes.", 403));
    }

    const ip = getIP(request);
    const limited = enforceRateLimit(`cli_auth_exchange_${ip}`, { limit: 30, windowMs: 60_000 });
    if (!limited.success) {
      return noStore(apiError("Too many exchange attempts. Wait a moment and retry.", 429));
    }

    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!body.ok) return noStore(apiError("Invalid request body.", 400));

    const parsed = CliExchangeRedeemSchema.safeParse(body.body);
    if (!parsed.success) {
      return noStore(apiError("Invalid connect code.", 400));
    }

    const redeemed = await redeemCliExchangeCode(parsed.data.code, parsed.data.label);
    if (!redeemed.ok) {
      return noStore(apiError(redeemed.error, redeemed.status));
    }

    return noStore(apiSuccess({
      token: redeemed.token,
      label: redeemed.label,
      scopes: redeemed.scopes,
    }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to redeem connect code.", 500));
  }
}
