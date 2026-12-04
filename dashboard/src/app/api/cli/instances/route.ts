export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { listHermesInstancesForUser } from "@/lib/services/custom-services-service";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:read")) {
      return noStore(apiError("Token lacks computers:read scope.", 403));
    }

    const result = await listHermesInstancesForUser(resolved.userId);
    if (!result.ok) {
      return noStore(apiError(result.error, result.status));
    }

    return noStore(apiSuccess(result.data));
  } catch (error) {
    return noStore(
      apiError(error instanceof Error ? error.message : "Failed to list Hermes instances.", 500),
    );
  }
}
