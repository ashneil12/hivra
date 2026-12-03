export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { approveCliDeviceSession, CliAuthApproveSchema } from "@/lib/infrastructure/cli-auth";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return noStore(apiError("Unauthorized", 401));

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_auth_approve",
      userId,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (!isSameOriginMutationRequest(request)) {
      return noStore(apiError("Approve coding-agent sign-in from this Hivra page.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!body.ok) return noStore(apiError("Invalid request body.", 400));

    const parsed = CliAuthApproveSchema.safeParse(body.body);
    if (!parsed.success) {
      return noStore(apiError("Enter the 8-character sign-in code.", 400));
    }

    const approved = await approveCliDeviceSession(userId, parsed.data.userCode);
    if (!approved.ok) {
      return noStore(apiError(approved.error, approved.status));
    }

    return noStore(apiSuccess({
      ok: true,
      label: approved.label,
      userCode: approved.userCode,
    }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to approve CLI login.", 500));
  }
}
