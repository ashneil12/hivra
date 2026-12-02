export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostCommandCreateSchema,
  listLanHostCommands,
  queueLanHostCommand,
} from "@/lib/infrastructure/lan-hosts";
import { readBearerToken } from "@/lib/self-host/session-token";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "../../../connections/request-security";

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
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:read")) return noStore(apiError("Token lacks hosts:read scope.", 403));
    const { id } = await context.params;
    const limitParam = Number(request.nextUrl.searchParams.get("limit") || "20");
    const commands = await listLanHostCommands(
      userId,
      id,
      Number.isFinite(limitParam) ? limitParam : 20,
    );
    return noStore(apiSuccess({ commands }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to list host commands.";
    return noStore(apiError(message, 500));
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) return noStore(apiError("Token lacks hosts:write scope.", 403));
    if (
      !isDirectCliTokenRequest(request, resolved) &&
      !readBearerToken(request.headers.get("authorization")) &&
      !isSameOriginMutationRequest(request)
    ) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const { id } = await context.params;
    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) return noStore(apiError("Invalid command payload.", 400));

    const validated = LanHostCommandCreateSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError("Invalid command fields.", 400));
    }

    const command = await queueLanHostCommand(userId, id, validated.data, {
      isAgentCaller: resolved?.authMethod === "cli_token",
    });
    return noStore(apiSuccess({ command }, 201));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to queue host command.";
    const status =
      message.includes("not found") ? 404 :
      message.includes("disabled") || message.includes("empty") ? 400 :
      500;
    return noStore(apiError(message, status));
  }
}
