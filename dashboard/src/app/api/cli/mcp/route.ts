import { log } from "@/lib/logger";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 300;

import { NextResponse, type NextRequest } from "next/server";
import { apiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import {
  authenticateCliHubToken,
  extractCliHubToken,
  resolvePublicHubOrigin,
} from "@/lib/infrastructure/cli-auth";
import { handleCliMcpPayload } from "@/lib/infrastructure/cli-mcp";
import {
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

function methodNotAllowed(): Response {
  return noStore(
    NextResponse.json(
      { error: "Use POST with a JSON-RPC 2.0 payload and Authorization: Bearer hvu_..." },
      { status: 405, headers: { Allow: "POST" } },
    ),
  );
}

export async function GET() {
  return methodNotAllowed();
}

export async function DELETE() {
  return methodNotAllowed();
}

export async function POST(request: NextRequest) {
  try {
    if (request.headers.get("cookie")) {
      return noStore(
        apiError("Remote MCP accepts only a Hivra agent bearer token, not browser cookies.", 403),
      );
    }

    const rawToken = extractCliHubToken(request);
    if (!rawToken) {
      return noStore(apiError("Missing Hivra agent bearer token (hvu_...).", 401));
    }

    const authed = await authenticateCliHubToken(rawToken);
    if (!authed) {
      return noStore(apiError("Invalid or revoked Hivra agent bearer token.", 401));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_mcp_rpc",
      userId: authed.userId,
      limit: 120,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (!isJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const parsed = await readBoundedJson(request, 64 * 1024, 5_000);
    if (!parsed.ok) {
      return noStore(
        NextResponse.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          },
          { status: 400 },
        ),
      );
    }

    const response = await handleCliMcpPayload(parsed.body, {
      resolved: {
        userId: authed.userId,
        authMethod: "cli_token",
        scopes: authed.scopes,
        tokenId: authed.tokenId,
      },
      hubUrl: resolvePublicHubOrigin(request),
      checkRateLimit: (routeKey, limit, windowMs) => {
        const limited = enforceAuthenticatedRouteRateLimit(request, {
          routeKey,
          userId: authed.userId,
          limit,
          windowMs,
        });
        return limited ? "Rate limit exceeded for this operation. Try again shortly." : null;
      },
    });

    if (response === null) {
      return noStore(new Response(null, { status: 202 }));
    }

    return noStore(NextResponse.json(response, { status: 200 }));
  } catch (error) {
    log.error("[cli/mcp] unhandled JSON-RPC error", error, { source: "cli-mcp" });
    return noStore(
      NextResponse.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: "Internal error",
          },
        },
        { status: 500 },
      ),
    );
  }
}
