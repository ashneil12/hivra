export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostPairRequestSchema,
  pairLanHostFromControlPlane,
} from "@/lib/infrastructure/lan-hosts";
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
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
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
    const result = await pairLanHostFromControlPlane(userId, validated.data, hubUrl, undefined, {
      allowOverwriteExisting: resolved?.authMethod !== "cli_token",
    });
    return noStore(apiSuccess(result, 201));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to pair home host.";
    if (message.includes("only available in self-hosted")) {
      return noStore(apiError(message, 403));
    }
    if (message.includes("revoked") || message.includes("already registered")) {
      return noStore(apiError(message, 409));
    }
    if (message.includes("Only private LAN") || message.includes("Invalid pairing code") || message.includes("Host rejected pairing")) {
      return noStore(apiError(message, 400));
    }
    return noStore(apiError("Unable to reach the LAN host daemon for pairing.", 502));
  }
}
