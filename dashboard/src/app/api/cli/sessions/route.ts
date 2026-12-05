export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import {
  DEFAULT_CLI_SCOPES,
  hasCliScope,
  issueCliHubToken,
  listCliHubTokens,
  resolveHubUserId,
  resolvePublicHubOrigin,
} from "@/lib/infrastructure/cli-auth";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

const CreateCliSessionSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  scopes: z.array(z.enum(DEFAULT_CLI_SCOPES)).min(1).max(DEFAULT_CLI_SCOPES.length).optional(),
}).strict();

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:read") && !hasCliScope(resolved, "computers:read")) {
      return noStore(apiError("Token lacks hosts:read or computers:read scope.", 403));
    }

    const sessions = await listCliHubTokens(resolved.userId);
    return noStore(apiSuccess({
      authMethod: resolved.authMethod,
      tokenId: resolved.tokenId ?? null,
      scopes: resolved.scopes ?? null,
      sessions,
    }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to list connected agent keys.", 500));
  }
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));

    if (resolved.authMethod !== "session" || !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Create agent keys from the Hivra dashboard.", 403));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_session_create",
      userId: resolved.userId,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, 8 * 1024, 5_000);
    const parsed = body.ok ? CreateCliSessionSchema.safeParse(body.body) : null;
    if (!parsed?.success) {
      return noStore(
        apiError(parsed?.error.issues[0]?.message || "Invalid agent key parameters.", 400),
      );
    }

    const scopes = parsed.data.scopes
      ? Array.from(new Set(parsed.data.scopes))
      : [...DEFAULT_CLI_SCOPES];
    const issued = await issueCliHubToken(
      resolved.userId,
      parsed.data.label || "External Agent",
      scopes,
    );
    const hubUrl = resolvePublicHubOrigin(request);

    return noStore(
      apiSuccess(
        {
          id: issued.id,
          label: issued.label,
          token: issued.token,
          scopes: issued.scopes,
          createdAt: issued.createdAt,
          hubUrl,
          mcpUrl: `${hubUrl}/api/cli/mcp`,
        },
        201,
      ),
    );
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to create agent key.", 500));
  }
}
