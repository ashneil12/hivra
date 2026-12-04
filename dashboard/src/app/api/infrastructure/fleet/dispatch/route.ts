export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 180;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { dispatchFleetWorkload, FleetDispatchSchema, FleetHttpError } from "@/lib/infrastructure/fleet-os";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "../../connections/request-security";

function noStore(res: Response): Response {
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    const allowLanHost = hasCliScope(resolved, "hosts:write");
    const allowCloudOverflow = hasCliScope(resolved, "computers:exec");
    if (!allowLanHost && !allowCloudOverflow) {
      return noStore(apiError("Token lacks hosts:write or computers:exec scope.", 403));
    }
    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "fleet_dispatch",
      userId: resolved.userId,
      limit: 60,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) return noStore(apiError("Content-Type must be application/json.", 415));
    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) return noStore(apiError("Invalid dispatch payload.", 400));
    const validated = FleetDispatchSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError(validated.error.issues[0]?.message || "Invalid dispatch fields.", 400));
    }
    if (validated.data.secretsEnv && !hasCliScope(resolved, "secrets:write")) {
      return noStore(apiError("Token lacks secrets:write scope for secret injection.", 403));
    }
    const dispatched = await dispatchFleetWorkload(resolved.userId, validated.data, {
      isAgentCaller: resolved.authMethod === "cli_token",
      allowLanHost,
      allowCloudOverflow,
      allowSecrets: hasCliScope(resolved, "secrets:write"),
    });
    return noStore(apiSuccess(dispatched, 201));
  } catch (error) {
    if (error instanceof FleetHttpError) {
      return noStore(apiError(error.message, error.statusCode));
    }
    const statusFromError =
      error && typeof error === "object" && "statusCode" in error && typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : null;
    const msg = error instanceof Error ? error.message : "Failed to dispatch fleet workload.";
    const status = statusFromError ?? (msg.includes("No online") || msg.includes("No eligible") ? 503 : 500);
    return noStore(apiError(msg, status));
  }
}
