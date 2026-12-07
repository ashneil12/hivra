export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  deleteFleetPreviewLink,
  FleetHttpError,
  FleetPreviewUpdateSchema,
  isValidUuid,
  updateFleetPreviewLink,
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

export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "fleet:write")) return noStore(apiError("Token lacks fleet:write scope.", 403));
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) return noStore(apiError("Content-Type must be application/json.", 415));
    const { id } = await context.params;
    if (!isValidUuid(id)) return noStore(apiError("Invalid preview ID.", 400));
    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) return noStore(apiError("Invalid preview update payload.", 400));
    const validated = FleetPreviewUpdateSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError(validated.error.issues[0]?.message || "Invalid preview update fields.", 400));
    }
    const preview = await updateFleetPreviewLink(resolved.userId, id, validated.data);
    if (!preview) return noStore(apiError("Preview link not found.", 404));
    return noStore(apiSuccess({ preview }));
  } catch (error) {
    if (error instanceof FleetHttpError) return noStore(apiError(error.message, error.statusCode));
    return noStore(apiError(error instanceof Error ? error.message : "Failed to update preview link.", 500));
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
    if (!isValidUuid(id)) return noStore(apiError("Invalid preview ID.", 400));
    const deleted = await deleteFleetPreviewLink(resolved.userId, id);
    if (!deleted) return noStore(apiError("Preview link not found.", 404));
    return noStore(apiSuccess({ deleted: true, id }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to delete preview link.", 500));
  }
}
