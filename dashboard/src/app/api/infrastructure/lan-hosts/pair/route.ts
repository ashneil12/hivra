export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostPairRequestSchema,
  pairLanHostFromControlPlane,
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

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) return noStore(apiError("Token lacks hosts:write scope.", 403));
    if (!readBearerToken(request.headers.get("authorization")) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) {
      return noStore(apiError("Invalid pairing request.", 400));
    }

    const validated = LanHostPairRequestSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError("Enter a valid LAN IP address and pairing code.", 400));
    }

    const hubUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || new URL(request.url).origin;
    const result = await pairLanHostFromControlPlane(userId, validated.data, hubUrl);
    return noStore(apiSuccess(result, 201));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to pair home host.";
    const status = message.includes("Only private LAN") || message.includes("Invalid pairing code") ? 400 : 502;
    return noStore(apiError(message, status));
  }
}
