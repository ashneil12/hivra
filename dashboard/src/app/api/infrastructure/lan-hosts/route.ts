export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostRegisterSchema,
  listLanHostNodes,
  registerLanHostNode,
} from "@/lib/infrastructure/lan-hosts";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { readBearerToken } from "@/lib/self-host/session-token";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "../connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function isAuthorizedMutationOrigin(request: NextRequest): boolean {
  // CLI callers using an explicit Bearer token do not carry browser cookies.
  if (readBearerToken(request.headers.get("authorization"))) {
    return true;
  }
  return isSameOriginMutationRequest(request);
}

export async function GET(request?: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:read")) return noStore(apiError("Token lacks hosts:read scope.", 403));

    const hosts = await listLanHostNodes(userId);
    return noStore(
      apiSuccess({
        hosts,
        localDiscoverySupported: isLocalAuthMode(),
      }),
    );
  } catch (error) {
    return noStore(
      apiError(
        error instanceof Error ? error.message : "Failed to load home hosts.",
        500,
      ),
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) return noStore(apiError("Token lacks hosts:write scope.", 403));
    if (!isAuthorizedMutationOrigin(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const parsedBody = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsedBody.ok) {
      return noStore(apiError("Invalid host registration payload.", 400));
    }

    const validated = LanHostRegisterSchema.safeParse(parsedBody.body);
    if (!validated.success) {
      return noStore(apiError("Invalid host registration fields.", 400));
    }

    const result = await registerLanHostNode(userId, validated.data);
    return noStore(apiSuccess(result, 201));
  } catch (error) {
    return noStore(
      apiError(
        error instanceof Error ? error.message : "Failed to register home host.",
        500,
      ),
    );
  }
}
