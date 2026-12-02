export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import {
  hasCliScope,
  isDirectCliTokenRequest,
  resolveHubUserId,
  revokeCliHubToken,
} from "@/lib/infrastructure/cli-auth";
import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) {
      return noStore(apiError("Token lacks hosts:write scope.", 403));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_session_revoke",
      userId: resolved.userId,
      limit: 30,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Revoke coding-agent keys from Hivra or via direct CLI bearer auth.", 403));
    }

    const { id } = await context.params;
    if (!UUID_REGEX.test(id)) return noStore(apiError("Invalid key ID.", 400));

    if (resolved.authMethod === "cli_token" && resolved.tokenId !== id) {
      return noStore(
        apiError("CLI tokens can only revoke themselves; revoke other keys from the Hivra dashboard.", 403),
      );
    }

    const revoked = await revokeCliHubToken(resolved.userId, id);
    if (!revoked) return noStore(apiError("Key not found or already revoked.", 404));

    return noStore(apiSuccess({ revoked: true, id }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to revoke key.", 500));
  }
}
