export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 300;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import {
  hasCliScope,
  isDirectCliTokenRequest,
  resolveHubUserId,
} from "@/lib/infrastructure/cli-auth";
import {
  CreateCustomServiceInputSchema,
  createCustomServiceForUser,
  listCustomServicesForUser,
} from "@/lib/services/custom-services-service";
import {
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

function isJsonContentType(request: NextRequest): boolean {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:read")) {
      return noStore(apiError("Token lacks computers:read scope.", 403));
    }

    const { id } = await context.params;
    const wantProbe = new URL(request.url).searchParams.get("probe") === "1";
    if (wantProbe) {
      const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
        routeKey: "cli_custom_service_probe",
        userId: resolved.userId,
        limit: 15,
        windowMs: 60_000,
      });
      if (rateLimit) return noStore(rateLimit);
    }
    const result = await listCustomServicesForUser(resolved.userId, id, {
      probe: wantProbe,
      allowNameLookup: true,
    });
    if (!result.ok) {
      return noStore(apiError(result.error, result.status));
    }

    return noStore(apiSuccess(result.data));
  } catch (error) {
    return noStore(
      apiError("Failed to list custom services.", 500),
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:manage")) {
      return noStore(apiError("Token lacks computers:manage scope.", 403));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_custom_service_mutate",
      userId: resolved.userId,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (
      request.nextUrl.search ||
      (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request))
    ) {
      return noStore(apiError("Authenticate with a CLI bearer token or open from Hivra.", 403));
    }
    if (!isJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, 16 * 1024, 5_000);
    const parsed = body.ok ? CreateCustomServiceInputSchema.safeParse(body.body) : null;
    if (!parsed?.success) {
      return noStore(
        apiError(parsed?.error.issues[0]?.message ?? "Invalid custom service payload.", 400),
      );
    }

    const canExecuteCommands = hasCliScope(resolved, "computers:exec");
    if (
      !canExecuteCommands &&
      typeof parsed.data.startCommand === "string" &&
      parsed.data.startCommand.trim().length > 0
    ) {
      return noStore(
        apiError(
          "Token lacks computers:exec scope to configure a custom service startCommand.",
          403,
          undefined,
          { code: "insufficient_scope" },
        ),
      );
    }

    const { id } = await context.params;
    const result = await createCustomServiceForUser(resolved.userId, id, parsed.data, {
      allowNameLookup: true,
      canExecuteCommands,
    });
    if (!result.ok) {
      return noStore(
        apiError(result.error, result.status, undefined, result.code ? { code: result.code } : undefined),
      );
    }

    return noStore(apiSuccess(result.data, 201));
  } catch (error) {
    return noStore(
      apiError("Failed to create custom service.", 500),
    );
  }
}
