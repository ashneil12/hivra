export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { listCliHubTokens, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));

    const sessions = await listCliHubTokens(resolved.userId);
    return noStore(apiSuccess({
      authMethod: resolved.authMethod,
      scopes: resolved.scopes ?? null,
      sessions,
    }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to list connected agent keys.", 500));
  }
}
