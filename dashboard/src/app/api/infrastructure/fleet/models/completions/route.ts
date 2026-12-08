export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 60;

import type { NextRequest } from "next/server";
import { apiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  FleetChatCompletionRequestSchema,
  FleetHttpError,
  routeFleetChatCompletion,
} from "@/lib/infrastructure/fleet-os";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "../../../connections/request-security";

function noStore(res: Response): Response {
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest) {
  return noStore(await handlePost(request));
}

async function handlePost(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return apiError("Unauthorized", 401);
    if (!hasCliScope(resolved, "models:use")) return apiError("Token lacks models:use scope.", 403);
    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "fleet_model_completions",
      userId: resolved.userId,
      limit: 60,
      windowMs: 60_000,
    });
    if (rateLimit) return rateLimit;
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return apiError("Same-origin or CLI bearer auth required.", 403);
    }
    if (!hasStrictJsonContentType(request)) return apiError("Content-Type must be application/json.", 415);
    const parsed = await readBoundedJson(request, 256 * 1024);
    if (!parsed.ok) return apiError("Invalid completion payload.", 400);
    const validated = FleetChatCompletionRequestSchema.safeParse(parsed.body);
    if (!validated.success) {
      return apiError(validated.error.issues[0]?.message || "Invalid chat completion fields.", 400);
    }
    const routed = await routeFleetChatCompletion(resolved.userId, validated.data, {
      isAgentCaller: resolved.authMethod === "cli_token",
    });
    return Response.json(
      { ...routed.completion, hivra_gateway: { routedVia: routed.routedVia, failoverAttempts: routed.failoverAttempts } },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof FleetHttpError) {
      return apiError(error.message, error.statusCode);
    }
    const msg = error instanceof Error ? error.message : "Fleet model gateway error.";
    const isNoHealthy = msg.includes("No healthy");
    return apiError(isNoHealthy ? msg : "Fleet model gateway error.", isNoHealthy ? 503 : 502);
  }
}
