export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 180;

import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { supabaseAdmin } from "@/lib/supabase";
import { sanitizeHivraAgentRow } from "@/lib/hivra/agent-llm";
import {
  GvisorComputerError,
  mutateGvisorComputer,
  observeGvisorComputer,
} from "@/lib/hivra/gvisor-computer-service";
import {
  hasCliScope,
  isDirectCliTokenRequest,
  resolveHubUserId,
} from "@/lib/infrastructure/cli-auth";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MutateComputerSchema = z.object({
  action: z.enum(["start", "stop", "resize"]),
  cpu: z.number().min(0.5).max(32).optional(),
  ramGb: z.number().int().min(1).max(128).optional(),
}).strict();

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function mapGvisorError(error: unknown, fallback: string): Response {
  if (error instanceof GvisorComputerError) {
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "plan_required"
          ? 402
          : error.code === "conflict" || error.code === "not_ready"
            ? 409
            : 503;
    return noStore(apiError(error.message, status, undefined, { code: error.code }));
  }
  return noStore(apiError(fallback, 500));
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:read")) {
      return noStore(apiError("Token lacks computers:read scope.", 403));
    }
    if (!supabaseAdmin) return noStore(apiError("Database unavailable.", 500));

    const { id } = await context.params;
    if (!UUID_REGEX.test(id)) return noStore(apiError("Invalid computer ID.", 400));
    const { data: row, error } = await supabaseAdmin
      .from("hivra_agents")
      .select("id, name, status, type, computer_substrate, deployment_mode, gvisor_sandbox_id, cpu, ram, created_at")
      .eq("id", id)
      .eq("user_id", resolved.userId)
      .neq("status", "deleted")
      .maybeSingle();

    if (error) return noStore(apiError("Failed to inspect computer.", 500));
    if (!row) return noStore(apiError("Computer not found.", 404));

    const isGvisor = Boolean(row.gvisor_sandbox_id) || row.computer_substrate === "gvisor";
    let observation: unknown = null;
    let observationError: string | null = null;
    if (isGvisor) {
      try {
        observation = await observeGvisorComputer(resolved.userId, id);
      } catch (obsErr) {
        observation = null;
        observationError = obsErr instanceof Error ? obsErr.message : "Could not observe sandbox.";
      }
    }

    return noStore(apiSuccess({
      computer: {
        id: String(row.id),
        name: String(row.name || row.id),
        status: String(row.status || "unknown"),
        type: typeof row.type === "string" ? row.type : null,
        substrate: typeof row.computer_substrate === "string" ? row.computer_substrate : null,
        deploymentMode: typeof row.deployment_mode === "string" ? row.deployment_mode : null,
        cpu: typeof row.cpu === "number" ? row.cpu : null,
        ram: typeof row.ram === "number" ? row.ram : null,
        execSupported: isGvisor,
        createdAt: typeof row.created_at === "string" ? row.created_at : null,
      },
      observation,
      ...(observationError ? { observationError } : {}),
    }));
  } catch (error) {
    return mapGvisorError(error, "Failed to inspect computer.");
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:manage")) {
      return noStore(apiError("Token lacks computers:manage scope.", 403));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_computer_mutate",
      userId: resolved.userId,
      limit: 20,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (
      request.nextUrl.search ||
      (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request))
    ) {
      return noStore(apiError("Authenticate with a CLI bearer token or open from Hivra.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const body = await readBoundedJson(request, 4 * 1024, 5_000);
    const parsed = body.ok ? MutateComputerSchema.safeParse(body.body) : null;
    if (!parsed?.success) {
      return noStore(apiError(parsed?.error.issues[0]?.message || "Invalid computer action.", 400));
    }

    const { id } = await context.params;
    if (!UUID_REGEX.test(id)) return noStore(apiError("Invalid computer ID.", 400));
    const rawResult = await mutateGvisorComputer(resolved.userId, id, parsed.data);
    const result =
      rawResult && typeof rawResult === "object"
        ? sanitizeHivraAgentRow(rawResult as Record<string, unknown>)
        : rawResult;
    return noStore(apiSuccess({ result }));
  } catch (error) {
    return mapGvisorError(error, "Failed to update computer state.");
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:manage")) {
      return noStore(apiError("Token lacks computers:manage scope.", 403));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_computer_delete",
      userId: resolved.userId,
      limit: 10,
      windowMs: 60_000,
    });
    if (rateLimit) return noStore(rateLimit);

    if (
      request.nextUrl.search ||
      (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request))
    ) {
      return noStore(apiError("Authenticate with a CLI bearer token or open from Hivra.", 403));
    }

    const { id } = await context.params;
    if (!UUID_REGEX.test(id)) return noStore(apiError("Invalid computer ID.", 400));
    const rawResult = await mutateGvisorComputer(resolved.userId, id, { action: "delete" });
    const result =
      rawResult && typeof rawResult === "object"
        ? sanitizeHivraAgentRow(rawResult as Record<string, unknown>)
        : rawResult;
    return noStore(apiSuccess({ deleted: true, result }));
  } catch (error) {
    return mapGvisorError(error, "Failed to delete computer.");
  }
}
