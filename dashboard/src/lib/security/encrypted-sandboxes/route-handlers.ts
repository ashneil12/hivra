import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { resolvePublicHubOrigin } from "@/lib/infrastructure/cli-auth";
import {
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";
import {
  createBreakGlassGrantForOwner,
  listBreakGlassGrantsForOwner,
  revokeBreakGlassGrantForOwner,
  type AccessGrantsServiceDeps,
} from "./access-grants-service";
import {
  isValidAuditActorClass,
  readUnifiedAccessLogForOwner,
  type AccessLogServiceDeps,
} from "./access-log-service";
import {
  readInstanceAttestationForOwner,
  type AttestationServiceDeps,
} from "./attestation-service";
import {
  EncryptedAccessError,
  encryptedApiErrorResponse,
  encryptedApiJsonResponse,
  encryptedErrorToResponse,
  generateEncryptedRequestId,
} from "./errors";
import {
  assertPrincipalHasScope,
  resolveEncryptedRoutePrincipal,
} from "./route-auth";
import { AUDIT_ACTOR_CLASSES } from "./types";

function isJsonMediaType(request: NextRequest): boolean {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function checkRateLimit(
  request: NextRequest,
  routeKey: string,
  userId: string,
  limit: number,
  windowMs: number,
  requestId: string,
): NextResponse | null {
  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey,
    userId,
    limit,
    windowMs,
  });
  if (!limited) return null;
  const response = encryptedApiErrorResponse({
    status: 429,
    code: "rate_limited",
    message: "Too many security requests. Wait a moment and try again.",
    requestId,
    retryable: true,
  });
  const retryAfter = limited.headers.get("Retry-After");
  if (retryAfter) {
    response.headers.set("Retry-After", retryAfter);
  }
  return response;
}

export async function handleListAccessGrantsRoute(
  request: NextRequest,
  instanceId: string,
  deps: AccessGrantsServiceDeps = {},
  expectedTargetType?: "computer" | "sandbox",
): Promise<NextResponse> {
  const requestId = generateEncryptedRequestId();
  try {
    const principal = await resolveEncryptedRoutePrincipal(request);
    if (!principal) {
      return encryptedApiErrorResponse({
        status: 401,
        code: "unauthorized",
        message: "Authentication required.",
        requestId,
      });
    }
    assertPrincipalHasScope(principal, "computers:read");

    const limited = checkRateLimit(request, "v1_access_grants_read", principal.userId, 60, 60_000, requestId);
    if (limited) return limited;

    const rawLimit = request.nextUrl.searchParams.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null && rawLimit.trim() !== "") {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new EncryptedAccessError({
          status: 400,
          code: "validation_error",
          message: "limit must be an integer between 1 and 100.",
        });
      }
      limit = parsedLimit;
    }

    const result = await listBreakGlassGrantsForOwner(
      { userId: principal.userId, instanceId, expectedTargetType, limit },
      deps,
    );
    return encryptedApiJsonResponse(result, { status: 200, requestId });
  } catch (error) {
    return encryptedErrorToResponse(error, requestId);
  }
}

export async function handleCreateAccessGrantRoute(
  request: NextRequest,
  instanceId: string,
  deps: AccessGrantsServiceDeps = {},
  expectedTargetType?: "computer" | "sandbox",
): Promise<NextResponse> {
  const requestId = generateEncryptedRequestId();
  try {
    const principal = await resolveEncryptedRoutePrincipal(request);
    if (!principal) {
      return encryptedApiErrorResponse({
        status: 401,
        code: "unauthorized",
        message: "Authentication required.",
        requestId,
      });
    }
    assertPrincipalHasScope(principal, "computers:manage");

    const limited = checkRateLimit(request, "v1_access_grants_create", principal.userId, 15, 60_000, requestId);
    if (limited) return limited;

    if (principal.authChannel === "cookie" && !isSameOriginMutationRequest(request)) {
      return encryptedApiErrorResponse({
        status: 403,
        code: "forbidden",
        message: "Cross-origin cookie mutations are not allowed.",
        requestId,
      });
    }

    if (!isJsonMediaType(request)) {
      return encryptedApiErrorResponse({
        status: 415,
        code: "unsupported_media_type",
        message: "Content-Type must be application/json.",
        requestId,
      });
    }

    const read = await readBoundedJson(request, 16 * 1024, 5_000);
    if (!read.ok) {
      return encryptedApiErrorResponse({
        status: read.reason === "too_large" ? 413 : 400,
        code: read.reason === "too_large" ? "payload_too_large" : "validation_error",
        message:
          read.reason === "too_large"
            ? "Request payload exceeds 16 KB limit."
            : "Request body must be valid JSON.",
        requestId,
      });
    }

    const result = await createBreakGlassGrantForOwner(
      {
        request,
        userId: principal.userId,
        instanceId,
        expectedTargetType,
        hubOrigin: resolvePublicHubOrigin(request),
        authChannel: principal.authChannel,
        sessionOrigin: principal.sessionOrigin,
        body: read.body,
      },
      deps,
    );

    if (result.kind === "pending_approval") {
      return encryptedApiJsonResponse(
        {
          grantId: result.grant.grantId,
          jti: result.grant.jti,
          status: result.grant.status,
          approvalUrl: result.approvalUrl,
          approvalExpiresAt: result.approvalExpiresAt,
          grant: result.grant,
          message: result.message,
        },
        { status: 202, requestId },
      );
    }

    return encryptedApiJsonResponse(
      {
        grantId: result.grant.grantId,
        jti: result.grant.jti,
        status: result.grant.status,
        token: result.token,
        expiresAt: result.grant.expiresAt,
        scopes: result.grant.scopes,
        revokeUrl: result.revokeUrl,
        grant: result.grant,
        warning: result.warning,
      },
      { status: 201, requestId },
    );
  } catch (error) {
    return encryptedErrorToResponse(error, requestId);
  }
}

export async function handleRevokeAccessGrantRoute(
  request: NextRequest,
  grantId: string,
  deps: AccessGrantsServiceDeps = {},
): Promise<NextResponse> {
  const requestId = generateEncryptedRequestId();
  try {
    const principal = await resolveEncryptedRoutePrincipal(request);
    if (!principal) {
      return encryptedApiErrorResponse({
        status: 401,
        code: "unauthorized",
        message: "Authentication required.",
        requestId,
      });
    }
    assertPrincipalHasScope(principal, "computers:manage");

    const limited = checkRateLimit(request, "v1_access_grants_revoke", principal.userId, 30, 60_000, requestId);
    if (limited) return limited;

    if (principal.authChannel === "cookie" && !isSameOriginMutationRequest(request)) {
      return encryptedApiErrorResponse({
        status: 403,
        code: "forbidden",
        message: "Cross-origin cookie mutations are not allowed.",
        requestId,
      });
    }

    const result = await revokeBreakGlassGrantForOwner(
      { userId: principal.userId, grantId },
      deps,
    );
    return encryptedApiJsonResponse(result, { status: 200, requestId });
  } catch (error) {
    return encryptedErrorToResponse(error, requestId);
  }
}

export async function handleReadAccessLogRoute(
  request: NextRequest,
  instanceId: string,
  deps: AccessLogServiceDeps = {},
  expectedTargetType?: "computer" | "sandbox",
): Promise<NextResponse> {
  const requestId = generateEncryptedRequestId();
  try {
    const principal = await resolveEncryptedRoutePrincipal(request);
    if (!principal) {
      return encryptedApiErrorResponse({
        status: 401,
        code: "unauthorized",
        message: "Authentication required.",
        requestId,
      });
    }
    assertPrincipalHasScope(principal, "computers:read");

    const limited = checkRateLimit(request, "v1_access_log_read", principal.userId, 60, 60_000, requestId);
    if (limited) return limited;

    const verifyParam = request.nextUrl.searchParams.get("verify");
    const verify = verifyParam === "true" || verifyParam === "1";

    const rawLimit = request.nextUrl.searchParams.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null && rawLimit.trim() !== "") {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        throw new EncryptedAccessError({
          status: 400,
          code: "validation_error",
          message: "limit must be an integer between 1 and 1000.",
        });
      }
      limit = parsedLimit;
    }

    const rawActorClass = request.nextUrl.searchParams.get("actorClass");
    let actorClass = null;
    if (rawActorClass !== null && rawActorClass.trim() !== "") {
      if (!isValidAuditActorClass(rawActorClass.trim())) {
        throw new EncryptedAccessError({
          status: 400,
          code: "validation_error",
          message: `actorClass must be one of: ${AUDIT_ACTOR_CLASSES.join(", ")}.`,
        });
      }
      actorClass = rawActorClass.trim() as (typeof AUDIT_ACTOR_CLASSES)[number];
    }

    const result = await readUnifiedAccessLogForOwner(
      { userId: principal.userId, instanceId, expectedTargetType, verify, limit, actorClass },
      deps,
    );
    return encryptedApiJsonResponse(result, { status: 200, requestId });
  } catch (error) {
    return encryptedErrorToResponse(error, requestId);
  }
}

export async function handleReadAttestationRoute(
  request: NextRequest,
  instanceId: string,
  deps: AttestationServiceDeps = {},
  expectedTargetType?: "computer" | "sandbox",
): Promise<NextResponse> {
  const requestId = generateEncryptedRequestId();
  try {
    const principal = await resolveEncryptedRoutePrincipal(request);
    if (!principal) {
      return encryptedApiErrorResponse({
        status: 401,
        code: "unauthorized",
        message: "Authentication required.",
        requestId,
      });
    }
    assertPrincipalHasScope(principal, "computers:read");

    const limited = checkRateLimit(request, "v1_attestation_read", principal.userId, 60, 60_000, requestId);
    if (limited) return limited;

    const result = await readInstanceAttestationForOwner(
      { userId: principal.userId, instanceId, expectedTargetType },
      deps,
    );
    return encryptedApiJsonResponse(result, { status: 200, requestId });
  } catch (error) {
    return encryptedErrorToResponse(error, requestId);
  }
}
