export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { checkFleetServiceHealth, deleteFleetService, isValidUuid } from "@/lib/infrastructure/fleet-os";
import { isSameOriginMutationRequest } from "../../../connections/request-security";

function noStore(res: Response): Response {
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "fleet:write")) return noStore(apiError("Token lacks fleet:write scope.", 403));
    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "fleet_service_health",
      userId: resolved.userId,
      limit: 60,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    const { id } = await context.params;
    if (!isValidUuid(id)) return noStore(apiError("Invalid service ID.", 400));
    const service = await checkFleetServiceHealth(resolved.userId, id, {
      isAgentCaller: resolved.authMethod === "cli_token",
    });
    if (!service) return noStore(apiError("Network service not found.", 404));
    return noStore(apiSuccess({ service }));
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to check service health.";
    const status =
      msg.includes("paused") ? 403 :
      msg.includes("disabled") ? 400 :
      msg.includes("not found") ? 404 :
      500;
    return noStore(apiError(msg, status));
  }
}

export async function DELETE(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "fleet:write")) return noStore(apiError("Token lacks fleet:write scope.", 403));
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    const { id } = await context.params;
    if (!isValidUuid(id)) return noStore(apiError("Invalid service ID.", 400));
    const deleted = await deleteFleetService(resolved.userId, id);
    if (!deleted) return noStore(apiError("Network service not found.", 404));
    return noStore(apiSuccess({ deleted: true, id }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to remove network service.", 500));
  }
}
