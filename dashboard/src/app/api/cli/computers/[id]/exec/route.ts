export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 180;

import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { LINK_EXEC_STDIN_MAX, LINK_EXEC_TIMEOUT_MAX_SECONDS } from "@/lib/agent-links/exec-program";
import { CloudComputerExecError, executeCloudComputerCommand } from "@/lib/hivra/cloud-computer-exec";
import { GvisorComputerError } from "@/lib/hivra/gvisor-computer-service";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

const SharedExecOptions = {
  stdin: z.string().max(LINK_EXEC_STDIN_MAX).optional(),
  stdinBase64: z.string().max(Math.ceil((LINK_EXEC_STDIN_MAX * 4) / 3) + 8).optional(),
  timeoutSeconds: z.number().int().min(1).max(LINK_EXEC_TIMEOUT_MAX_SECONDS).optional(),
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ArgvInputSchema = z.object({
  argv: z.array(z.string().min(1).max(4096)).min(1).max(32),
  ...SharedExecOptions,
}).strict().refine(
  (value) => value.argv.reduce((size, item) => size + Buffer.byteLength(item), 0) <= 16 * 1024,
  "Command arguments exceed 16 KB limit.",
);

const CommandInputSchema = z.object({
  command: z.string().trim().min(1).max(16 * 1024),
  ...SharedExecOptions,
}).strict();

const ExecInputSchema = z.union([ArgvInputSchema, CommandInputSchema]);

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:exec")) {
      return noStore(apiError("Token lacks computers:exec scope.", 403));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_computer_exec",
      userId: resolved.userId,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (request.nextUrl.search || (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request))) {
      return noStore(apiError("Authenticate with a CLI bearer token or open from Hivra.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, 768 * 1024, 5_000);
    const parsed = body.ok ? ExecInputSchema.safeParse(body.body) : null;
    if (!parsed?.success) {
      return noStore(apiError("Send a bounded argv array or shell command string.", 400));
    }

    if (parsed.data.stdin !== undefined && parsed.data.stdinBase64 !== undefined) {
      return noStore(apiError("Provide stdin or stdinBase64, not both.", 400));
    }
    const stdinBuf =
      typeof parsed.data.stdinBase64 === "string"
        ? Buffer.from(parsed.data.stdinBase64, "base64")
        : typeof parsed.data.stdin === "string"
          ? Buffer.from(parsed.data.stdin, "utf8")
          : undefined;
    if (stdinBuf && stdinBuf.length > LINK_EXEC_STDIN_MAX) {
      return noStore(apiError("Stdin exceeds 512 KB maximum.", 413));
    }

    const argv = "argv" in parsed.data
      ? parsed.data.argv
      : ["/bin/sh", "-lc", parsed.data.command];

    const { id } = await context.params;
    if (!UUID_REGEX.test(id)) return noStore(apiError("Invalid computer ID.", 400));
    const result = await executeCloudComputerCommand(resolved.userId, id, {
      argv,
      ...("command" in parsed.data ? { command: parsed.data.command } : {}),
      ...(stdinBuf ? { stdin: stdinBuf } : {}),
      ...(parsed.data.timeoutSeconds !== undefined ? { timeoutSeconds: parsed.data.timeoutSeconds } : {}),
    });
    return noStore(apiSuccess({ result }));
  } catch (error) {
    if (error instanceof CloudComputerExecError) {
      return noStore(apiError(error.message, error.statusCode, undefined, { code: error.code }));
    }
    if (error instanceof GvisorComputerError) {
      const status = error.code === "not_found"
        ? 404
        : error.code === "plan_required"
          ? 402
          : error.code === "conflict" || error.code === "not_ready"
            ? 409
            : 503;
      return noStore(apiError(error.message, status, undefined, { code: error.code }));
    }
    return noStore(apiError("The computer command could not be completed.", 500));
  }
}
