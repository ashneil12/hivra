export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { dispatchFleetWorkload, FleetDispatchSchema } from "@/lib/infrastructure/fleet-os";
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
    if (!hasCliScope(resolved, "hosts:write") && !hasCliScope(resolved, "computers:exec")) {
      return noStore(apiError("Token lacks hosts:write or computers:exec scope.", 403));
    }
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
    const dispatched = await dispatchFleetWorkload(resolved.userId, validated.data, {
      isAgentCaller: resolved.authMethod === "cli_token",
    });
    return noStore(apiSuccess(dispatched, 201));
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to dispatch fleet workload.";
    return noStore(apiError(msg, msg.includes("No online") || msg.includes("No eligible") ? 503 : 500));
  }
}
