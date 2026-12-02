export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { resolveWebPushConfig, sendWebPushToUser } from "@/lib/push/web-push";

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(request)) {
      return apiError("Same-origin request required.", 403);
    }

    const rateLimited = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "pwa_push_test",
      userId,
      limit: 5,
      windowMs: 5 * 60_000,
    });
    if (rateLimited) return rateLimited;

    const cfg = resolveWebPushConfig();
    if (!cfg) {
      return apiError("Web push notifications are not configured on this server yet.", 503);
    }

    const summary = await sendWebPushToUser({
      userId,
      title: "Hivra notifications are live",
      body: "You'll be notified the moment an agent finishes setup or needs your OK.",
      url: "/dashboard",
      tag: "hivra-test-push",
    });

    if (summary.skippedNoTokens) {
      return apiError("No active browser push subscription found for this account.", 404);
    }

    return apiSuccess(summary);
  } catch (err) {
    return handleApiError(err);
  }
}
