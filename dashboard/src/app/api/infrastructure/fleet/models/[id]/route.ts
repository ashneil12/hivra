export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { deleteFleetModelAccount, isValidUuid } from "@/lib/infrastructure/fleet-os";
import { isSameOriginMutationRequest } from "../../../connections/request-security";

function noStore(res: Response): Response {
  res.headers.set("Cache-Control", "no-store");
  return res;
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
    if (!isValidUuid(id)) return noStore(apiError("Invalid account ID.", 400));
    const deleted = await deleteFleetModelAccount(resolved.userId, id);
    if (!deleted) return noStore(apiError("Model account not found.", 404));
    return noStore(apiSuccess({ deleted: true, id }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to delete model account.", 500));
  }
}
