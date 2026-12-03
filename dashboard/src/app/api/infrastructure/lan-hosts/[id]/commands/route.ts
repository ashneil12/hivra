export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import { resolveSecretsForHostExecution } from "@/lib/infrastructure/fleet-os";
import {
  LanHostCommandCreateSchema,
  listLanHostCommands,
  queueLanHostCommand,
} from "@/lib/infrastructure/lan-hosts";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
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
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const { id } = await context.params;
    const parsed = await readBoundedJson(request, 512 * 1024);
    if (!parsed.ok) return noStore(apiError("Invalid command payload.", 400));

    const validated = LanHostCommandCreateSchema.safeParse(parsed.body);
    if (!validated.success) {
      return noStore(apiError(validated.error.issues[0]?.message || "Invalid command fields.", 400));
    }

    const kind = validated.data.kind;
    if ((kind === "file_read" || kind === "file_write") && !hasCliScope(resolved, "hosts:files")) {
      return noStore(apiError("Token lacks hosts:files scope.", 403));
    }
    if ((kind === "job_start" || kind === "job_status" || kind === "job_logs" || kind === "job_kill") && !hasCliScope(resolved, "hosts:jobs")) {
      return noStore(apiError("Token lacks hosts:jobs scope.", 403));
    }

    let commandPayload = validated.data.command;
    if (validated.data.secretsEnv && (kind === "shell" || kind === "job_start")) {
      const injected = await resolveSecretsForHostExecution(userId, {
        environment: validated.data.secretsEnv,
        projectSlug: validated.data.projectSlug || "",
        hostId: id,
      });
      if (Object.keys(injected).length > 0) {
        if (kind === "job_start") {
          const parsedJob = commandPayload.trim().startsWith("{")
            ? (JSON.parse(commandPayload) as Record<string, unknown>)
            : { command: commandPayload };
          const mergedEnv = {
            ...(parsedJob.env && typeof parsedJob.env === "object" ? (parsedJob.env as Record<string, string>) : {}),
            ...injected,
          };
          commandPayload = JSON.stringify({ ...parsedJob, env: mergedEnv });
        } else {
          commandPayload = JSON.stringify({ __hivraShellEnvelope: 1, command: commandPayload, env: injected });
        }
      }
    }

    const command = await queueLanHostCommand(
      userId,
      id,
      { ...validated.data, command: commandPayload },
      { isAgentCaller: resolved?.authMethod === "cli_token" },
    );
    return noStore(apiSuccess({ command }, 201));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to queue host command.";
    const status =
      message.includes("not found") ? 404 :
      message.includes("paused") ? 403 :
      message.includes("disabled") || message.includes("empty") ? 400 :
      500;
    return noStore(apiError(message, status));
  }
}
