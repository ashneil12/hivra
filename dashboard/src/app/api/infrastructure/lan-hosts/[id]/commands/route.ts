export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { isValidUuid, resolveSecretsForHostExecution } from "@/lib/infrastructure/fleet-os";
import { classifyCommandRisk } from "@/lib/security/command-risk";
import { supabaseAdmin } from "@/lib/supabase";
import {
  LanHostCommandCreateSchema,
  getLanHostCommandById,
  isLanHostOnline,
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
    if (!isValidUuid(id)) return noStore(apiError("Invalid host identifier.", 400));
    const commandId = request.nextUrl.searchParams.get("commandId");
    if (commandId) {
      if (!isValidUuid(commandId)) return noStore(apiError("Invalid command identifier.", 400));
      const command = await getLanHostCommandById(userId, id, commandId);
      if (!command) return noStore(apiError("Host command not found.", 404));
      return noStore(apiSuccess({ command, commands: [command] }));
    }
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

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "lan_host_commands_post",
      userId,
      limit: 120,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    const { id } = await context.params;
    if (!isValidUuid(id)) return noStore(apiError("Invalid host identifier.", 400));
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
    if ((kind === "shell" || kind === "job_start") && !hasCliScope(resolved, "computers:exec")) {
      return noStore(apiError("Token lacks computers:exec scope.", 403));
    }

    let commandPayload = validated.data.command;
    if (kind === "shell" && commandPayload.trim().startsWith("{")) {
      try {
        const maybeEnv = JSON.parse(commandPayload) as Record<string, unknown>;
        if (maybeEnv && typeof maybeEnv === "object" && "__hivraShellEnvelope" in maybeEnv) {
          return noStore(apiError("Reserved shell envelope payload is not permitted.", 400));
        }
      } catch {}
    }

    if (resolved?.authMethod === "cli_token" && (kind === "shell" || kind === "job_start")) {
      let commandForRisk = commandPayload;
      if (kind === "job_start" && commandPayload.trim().startsWith("{")) {
        try {
          const parsedForRisk = JSON.parse(commandPayload) as { command?: unknown };
          if (typeof parsedForRisk?.command === "string") {
            commandForRisk = parsedForRisk.command;
          }
        } catch {
          // Leave raw commandPayload for risk classification; JSON validation happens below if needed.
        }
      }
      const risk = classifyCommandRisk(commandForRisk);
      if (risk.requiresApproval) {
        if (!supabaseAdmin) {
          return noStore(apiError("Database not configured.", 503));
        }
        const { data: ownedHost, error: hostCheckErr } = await supabaseAdmin
          .from("hivra_host_nodes")
          .select("id")
          .eq("id", id)
          .eq("user_id", userId)
          .neq("status", "revoked")
          .maybeSingle();
        if (hostCheckErr) {
          return noStore(apiError("Failed to verify host ownership.", 500));
        }
        if (!ownedHost) {
          return noStore(apiError("Host node not found.", 404));
        }
        const { data: held, error: holdErr } = await supabaseAdmin
          .from("host_command_approvals")
          .insert({
            user_id: userId,
            host_node_id: id,
            command: commandForRisk,
            cwd: validated.data.cwd ?? null,
            risk_level: risk.level,
            risk_reasons: risk.reasons,
            state: "held",
            mcp_call_id: null,
            via: "cli_rest",
          })
          .select("id, risk_level, state, created_at")
          .single();
        if (holdErr || !held) {
          return noStore(apiError("Failed to hold risky command for approval.", 500));
        }
        return noStore(
          apiSuccess(
            {
              status: "held_for_approval",
              approvalId: held.id,
              riskLevel: risk.level,
              requiresConsoleUnlock: risk.requiresConsoleUnlock,
              reasons: risk.reasons,
            },
            202,
          ),
        );
      }
    }
    if (validated.data.secretsEnv) {
      if (!hasCliScope(resolved, "secrets:write")) {
        return noStore(apiError("Token lacks secrets:write scope.", 403));
      }
      if (kind === "shell" || kind === "job_start") {
        let parsedJob: Record<string, unknown> | null = null;
        if (kind === "job_start") {
          if (commandPayload.trim().startsWith("{")) {
            try {
              const rawParsed = JSON.parse(commandPayload);
              if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
                return noStore(apiError("Invalid job_start JSON payload.", 400));
              }
              parsedJob = rawParsed as Record<string, unknown>;
            } catch {
              return noStore(apiError("Invalid job_start JSON payload.", 400));
            }
          } else {
            parsedJob = { command: commandPayload };
          }
        }
        const hostOnlineState = await isLanHostOnline(userId, id);
        if (!hostOnlineState.exists) {
          return noStore(apiError("Host node not found.", 404));
        }
        if (!hostOnlineState.online) {
          return noStore(apiError("Cannot inject secrets into an offline host; start the host daemon first.", 409));
        }
        const injected = await resolveSecretsForHostExecution(userId, {
          environment: validated.data.secretsEnv,
          projectSlug: validated.data.projectSlug || "",
          hostId: id,
        });
        if (Object.keys(injected).length > 0) {
          if (kind === "job_start" && parsedJob) {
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
    }

    const command = await queueLanHostCommand(
      userId,
      id,
      { ...validated.data, command: commandPayload },
      {
        isAgentCaller: resolved?.authMethod === "cli_token",
        requireOnline: Boolean(validated.data.secretsEnv),
      },
    );
    return noStore(apiSuccess({ command }, 201));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to queue host command.";
    const status =
      message.includes("not found") ? 404 :
      message.includes("paused") ? 403 :
      message.includes("offline host") ? 409 :
      message.includes("disabled") || message.includes("empty") ? 400 :
      500;
    return noStore(apiError(message, status));
  }
}
