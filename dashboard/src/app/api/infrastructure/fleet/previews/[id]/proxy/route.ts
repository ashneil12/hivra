export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 60;

import type { NextRequest } from "next/server";
import { apiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { FleetHttpError, isValidUuid, proxyFleetPreviewRequest } from "@/lib/infrastructure/fleet-os";
import { isSameOriginMutationRequest } from "../../../../connections/request-security";

const MAX_PREVIEW_POST_BODY_BYTES = 512 * 1024;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

async function handlePreviewProxy(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
  method: "GET" | "HEAD" | "POST",
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return apiError("Unauthorized", 401);
    const requiredScope = method === "POST" ? "fleet:write" : "fleet:read";
    if (!hasCliScope(resolved, requiredScope)) {
      return apiError(`Token lacks ${requiredScope} scope.`, 403);
    }
    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "fleet_preview_proxy",
      userId: resolved.userId,
      limit: 60,
      windowMs: 60_000,
    });
    if (rateLimit) return rateLimit;
    if (method === "POST" && !isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return apiError("Same-origin request required.", 403);
    }

    const { id } = await context.params;
    if (!isValidUuid(id)) return apiError("Invalid preview ID.", 400);
    const pathParam = request.nextUrl.searchParams.get("path") || "/";

    let bodyBase64: string | undefined;
    const forwardHeaders: Record<string, string> = {};
    if (method === "POST") {
      const contentType = request.headers.get("content-type");
      if (contentType) forwardHeaders["content-type"] = contentType;
      const buf = Buffer.from(await request.arrayBuffer());
      if (buf.byteLength > MAX_PREVIEW_POST_BODY_BYTES) {
        return apiError("Preview POST body exceeds 512 KB limit.", 413);
      }
      if (buf.byteLength > 0) {
        bodyBase64 = buf.toString("base64");
      }
    }

    const proxied = await proxyFleetPreviewRequest(
      resolved.userId,
      id,
      { method, path: pathParam, headers: forwardHeaders, bodyBase64 },
      { isAgentCaller: resolved.authMethod === "cli_token" },
    );
    if (!proxied) return apiError("Preview link not found or disabled.", 404);
    const headers = new Headers({
      "Content-Type": proxied.contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox allow-scripts allow-forms",
    });
    const body =
      method === "HEAD" || NULL_BODY_STATUSES.has(proxied.statusCode)
        ? null
        : new Uint8Array(proxied.body);
    return new Response(body, { status: proxied.statusCode, headers });
  } catch (error) {
    if (error instanceof FleetHttpError) {
      return apiError(error.message, error.statusCode);
    }
    const msg = error instanceof Error ? error.message : "Preview proxy failed.";
    const status =
      msg.includes("paused") ? 403 :
      msg.includes("disabled") ? 400 :
      msg.includes("timed out") ? 504 :
      502;
    return apiError(msg, status);
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return handlePreviewProxy(request, context, "GET");
}

export async function HEAD(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return handlePreviewProxy(request, context, "HEAD");
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return handlePreviewProxy(request, context, "POST");
}
