export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostClaimTokenCreateSchema,
  createLanHostClaimToken,
} from "@/lib/infrastructure/lan-hosts";
import { readBearerToken } from "@/lib/self-host/session-token";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "../../connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return raw.slice(0, end);
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) return noStore(apiError("Token lacks hosts:write scope.", 403));
    if (
      !readBearerToken(request.headers.get("authorization")) &&
      !isSameOriginMutationRequest(request)
    ) {
      return noStore(apiError("Same-origin request required.", 403));
    }

    let rawBody: unknown = {};
    const contentType = request.headers.get("content-type");
    if (contentType) {
      if (!hasStrictJsonContentType(request)) {
        return noStore(apiError("Content-Type must be application/json.", 415));
      }
      const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
      if (!parsed.ok) {
        return noStore(apiError("Invalid claim token request.", 400));
      }
      rawBody = parsed.body ?? {};
    }

    const validated = LanHostClaimTokenCreateSchema.safeParse(rawBody);
    if (!validated.success) {
      return noStore(apiError("Invalid claim token parameters.", 400));
    }

    const issued = await createLanHostClaimToken(userId, validated.data);
    const hubUrl = stripTrailingSlashes(
      process.env.NEXT_PUBLIC_APP_URL?.trim() || new URL(request.url).origin,
    );
    const joinCommand = `npx @hivra/cli host enable --lid-closed --hub ${hubUrl} --claim-token ${issued.claimToken}`;

    return noStore(
      apiSuccess(
        {
          id: issued.id,
          claimToken: issued.claimToken,
          expiresAt: issued.expiresAt,
          hostName: issued.hostName,
          hubUrl,
          joinCommand,
        },
        201,
      ),
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to create host claim token.";
    return noStore(apiError(message, 500));
  }
}
