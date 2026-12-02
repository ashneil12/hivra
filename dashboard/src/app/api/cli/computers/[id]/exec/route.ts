export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 180;

import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { executeGvisorComputerCommand, GvisorComputerError } from "@/lib/hivra/gvisor-computer-service";
import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

const ArgvInputSchema = z.object({
  argv: z.array(z.string().min(1).max(4096)).min(1).max(32),
}).strict().refine(
  (value) => value.argv.reduce((size, item) => size + Buffer.byteLength(item), 0) <= 16 * 1024,
  "Command arguments exceed 16 KB limit.",
);

const CommandInputSchema = z.object({
  command: z.string().trim().min(1).max(16 * 1024),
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

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_computer_exec",
      userId: resolved.userId,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    const isDirectCliTokenCall =
      resolved.authMethod === "cli_token" &&
      !request.headers.get("cookie") &&
      !request.headers.get("origin") &&
      !request.headers.get("sec-fetch-site");
    if (request.nextUrl.search || (!isDirectCliTokenCall && !isSameOriginMutationRequest(request))) {
      return noStore(apiError("Authenticate with a CLI bearer token or open from Hivra.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, 20 * 1024, 5_000);
    const parsed = body.ok ? ExecInputSchema.safeParse(body.body) : null;
    if (!parsed?.success) {
      return noStore(apiError("Send a bounded argv array or shell command string.", 400));
    }

    const argv = "argv" in parsed.data
      ? parsed.data.argv
      : ["/bin/sh", "-lc", parsed.data.command];

    const { id } = await context.params;
    const result = await executeGvisorComputerCommand(resolved.userId, id, argv);
    return noStore(apiSuccess({ result }));
  } catch (error) {
    if (error instanceof GvisorComputerError) {
      const status = error.code === "not_found"
        ? 404
        : error.code === "plan_required"
          ? 402
          : error.code === "conflict"
            ? 409
            : 503;
      return noStore(apiError(error.message, status, undefined, { code: error.code }));
    }
    return noStore(apiError("The computer command could not be completed.", 500));
  }
}
