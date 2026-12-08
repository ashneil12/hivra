export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostCommandResultSchema,
  completeLanHostCommand,
} from "@/lib/infrastructure/lan-hosts";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { readBearerToken } from "@/lib/self-host/session-token";
import {
  hasStrictJsonContentType,
  readBoundedJson,
} from "../../../../connections/request-security";

const MAX_COMMAND_RESULT_BODY_BYTES = 2 * 1024 * 1024;

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ commandId: string }> },
) {
  try {
    if (request.headers.get("origin") || request.headers.get("sec-fetch-site")) {
      return noStore(apiError("Browser origins cannot post host command results.", 403));
    }

    const rateLimit = enforceRateLimit(`lan_host_command_result:${getIP(request)}`, {
      limit: 120,
      windowMs: 60_000,
    });
    if (!rateLimit.success) {
      return noStore(apiError("Too many command result submissions.", 429));
    }

    const token = readBearerToken(request.headers.get("authorization"));
    if (!token || !token.startsWith("hvn_")) {
      return noStore(apiError("Unauthorized", 401));
    }

    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const { commandId } = await context.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(commandId)) {
      return noStore(apiError("Invalid command identifier.", 400));
    }
    const parsed = await readBoundedJson(request, MAX_COMMAND_RESULT_BODY_BYTES);
    if (!parsed.ok) return noStore(apiError("Invalid command result payload.", 400));

    const validated = LanHostCommandResultSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError("Invalid command result fields.", 400));
    }

    const saved = await completeLanHostCommand(token, commandId, validated.data);
    if (!saved) return noStore(apiError("Command not found or unauthorized.", 404));

    return noStore(apiSuccess({ command: saved }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save command result.";
    return noStore(apiError(message, 500));
  }
}
