export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import {
  CliExchangeCodeCreateSchema,
  createCliExchangeCode,
  resolveHubUserId,
  resolvePublicHubOrigin,
} from "@/lib/infrastructure/cli-auth";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_exchange_code_create",
      userId: resolved.userId,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (resolved.authMethod !== "session" || !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Request coding-agent connect codes from this Hivra dashboard.", 403));
    }

    let label: string | undefined;
    const contentType = request.headers.get("content-type");
    if (contentType) {
      if (!hasStrictJsonContentType(request)) {
        return noStore(apiError("Content-Type must be application/json.", 415));
      }
      const body = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
      if (!body.ok) {
        return noStore(
          apiError(
            body.reason === "too_large" ? "Request body too large." : "Invalid JSON payload.",
            body.reason === "too_large" ? 413 : 400,
          ),
        );
      }
      const parsed = CliExchangeCodeCreateSchema.safeParse(body.body);
      if (!parsed.success) {
        return noStore(apiError("Invalid label.", 400));
      }
      label = parsed.data.label;
    }

    const created = await createCliExchangeCode(resolved.userId, label);
    const hubUrl = resolvePublicHubOrigin(request);
    const deepLinkUrl = `hivra://agents/connect?hub=${encodeURIComponent(hubUrl)}&code=${encodeURIComponent(created.code)}`;

    return noStore(apiSuccess({
      code: created.code,
      expiresAt: created.expiresAt,
      label: created.label,
      hubUrl,
      deepLinkUrl,
    }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to create connect code.", 500));
  }
}
