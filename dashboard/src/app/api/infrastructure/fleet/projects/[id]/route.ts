export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  deleteFleetProject,
  FleetProjectActionSchema,
  isValidUuid,
  triggerFleetProjectAction,
} from "@/lib/infrastructure/fleet-os";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "../../../connections/request-security";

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
      routeKey: "fleet_project_action",
      userId: resolved.userId,
      limit: 60,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) return noStore(apiError("Content-Type must be application/json.", 415));
    const { id } = await context.params;
    if (!isValidUuid(id)) return noStore(apiError("Invalid project ID.", 400));
    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) return noStore(apiError("Invalid action payload.", 400));
    const validated = FleetProjectActionSchema.safeParse(parsed.body);
    if (!validated.success) return noStore(apiError("Invalid sync action.", 400));
    const result = await triggerFleetProjectAction(resolved.userId, id, validated.data.action, {
      isAgentCaller: resolved.authMethod === "cli_token",
    });
    if (!result) return noStore(apiError("Shared project not found.", 404));
    return noStore(apiSuccess(result));
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to run project sync action.";
    const status = msg.includes("paused") ? 403 : msg.includes("peer target") ? 400 : 500;
    return noStore(apiError(status >= 500 ? "Failed to run project sync action." : msg, status));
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
    if (!isValidUuid(id)) return noStore(apiError("Invalid project ID.", 400));
    const deleted = await deleteFleetProject(resolved.userId, id);
    if (!deleted) return noStore(apiError("Shared project not found.", 404));
    return noStore(apiSuccess({ deleted: true, id }));
  } catch (error) {
    return noStore(apiError("Failed to delete shared project.", 500));
  }
}
