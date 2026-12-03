export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  FleetHttpError,
  FleetSecretUpsertSchema,
  listFleetSecrets,
  upsertFleetSecret,
} from "@/lib/infrastructure/fleet-os";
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

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "fleet:read")) return noStore(apiError("Token lacks fleet:read scope.", 403));
    const secrets = await listFleetSecrets(resolved.userId);
    return noStore(apiSuccess({ secrets }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to list fleet secrets.", 500));
  }
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "secrets:write")) return noStore(apiError("Token lacks secrets:write scope.", 403));
    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "fleet_secrets_post",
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
    if (!parsed.ok) return noStore(apiError("Invalid secret payload.", 400));
    const validated = FleetSecretUpsertSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError(validated.error.issues[0]?.message || "Invalid secret fields.", 400));
    }
    const secret = await upsertFleetSecret(resolved.userId, validated.data);
    return noStore(apiSuccess({ secret }, 201));
  } catch (error) {
    if (error instanceof FleetHttpError) return noStore(apiError(error.message, error.statusCode));
    return noStore(apiError(error instanceof Error ? error.message : "Failed to store fleet secret.", 500));
  }
}
