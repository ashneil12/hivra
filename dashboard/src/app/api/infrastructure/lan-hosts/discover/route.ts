export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import { probeLanHostsFromControlPlane } from "@/lib/infrastructure/lan-hosts";
import { readBearerToken } from "@/lib/self-host/session-token";
import { isSameOriginMutationRequest } from "../../connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:read")) return noStore(apiError("Token lacks hosts:read scope.", 403));
    if (!readBearerToken(request.headers.get("authorization")) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }

    const result = await probeLanHostsFromControlPlane();
    return noStore(apiSuccess(result));
  } catch (error) {
    return noStore(
      apiError(
        error instanceof Error ? error.message : "Local network scan failed.",
        500,
      ),
    );
  }
}
