export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 180;

import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { runAgentBootstrapUpkeep } from "@/lib/hivra/agent-bootstrap-upkeep";
import { resolveHivraAgentExecutionContext, type HivraAgentExecutionContext } from "@/lib/hivra/agent-execution-context";
import { sanitizeHivraAgentRow } from "@/lib/hivra/agent-llm";
import { isAgentAwake } from "@/lib/hivra/agent-sleep-store";
import { supportsCloudComputerExecRow } from "@/lib/hivra/cloud-computer-exec";
import { deleteProxmoxHivraAgent } from "@/lib/hivra/delete-hivra-agent";
import {
  GvisorComputerError,
  mutateGvisorComputer,
  observeGvisorComputer,
} from "@/lib/hivra/gvisor-computer-service";
import { advanceProxmoxProvisionPoll } from "@/lib/hivra/proxmox-provision-poll";
import { supabaseAdmin } from "@/lib/supabase";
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

function lookupOwnedComputerRow(userId: string, id: string) {
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") return null;
  const builder = supabaseAdmin.from("hivra_agents");
  if (!builder || typeof builder.select !== "function") return null;
  return builder
    .select("*")
    .eq("id", id)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .maybeSingle();
}

async function cleanupPreviewLinksForComputer(userId: string, computerId: string): Promise<void> {
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") return;
  try {
    await supabaseAdmin
      .from("hivra_fleet_preview_links")
      .delete()
      .eq("user_id", userId)
      .eq("computer_id", computerId);
  } catch {
    // Non-fatal cleanup when deleting computer
  }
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
    const { data: initialRow, error } = await supabaseAdmin
      .from("hivra_agents")
      .select("*")
      .eq("id", id)
      .eq("user_id", resolved.userId)
      .neq("status", "deleted")
      .maybeSingle();

    if (error) return noStore(apiError("Failed to inspect computer.", 500));
    if (!initialRow) return noStore(apiError("Computer not found.", 404));

    let row = initialRow as Record<string, unknown>;
    const isGvisor = Boolean(row.gvisor_sandbox_id) || row.computer_substrate === "gvisor";
    const isProxmoxLane = !isGvisor && (row.computer_substrate == null || row.computer_substrate === "proxmox-kvm");
    let observation: unknown = null;
    let observationError: string | null = null;
    if (isGvisor) {
      try {
        observation = await observeGvisorComputer(resolved.userId, id);
      } catch (obsErr) {
        observation = null;
        observationError = obsErr instanceof Error ? obsErr.message : "Could not observe sandbox.";
      }
    } else if (isProxmoxLane && row.vmid) {
      let cachedCtx: HivraAgentExecutionContext | null = null;
      const getExecCtx = async () => {
        if (!cachedCtx) {
          cachedCtx = await resolveHivraAgentExecutionContext(resolved.userId, row);
        }
        return cachedCtx;
      };
      if (row.status === "provisioning") {
        try {
          const polled = await advanceProxmoxProvisionPoll(resolved.userId, row, getExecCtx);
          if ("agent" in polled) {
            row = polled.agent as Record<string, unknown>;
          } else {
            observationError = polled.error.message;
          }
        } catch (pollErr) {
          observationError = pollErr instanceof Error ? pollErr.message : "Could not check provisioning progress.";
        }
      }
      if (isAgentAwake(row) && row.status === "running" && row.ip) {
        try {
          const seeded = await runAgentBootstrapUpkeep(row, resolved.userId, getExecCtx);
          if (seeded) {
            const refreshed = await lookupOwnedComputerRow(resolved.userId, id);
            if (refreshed?.data) row = refreshed.data as Record<string, unknown>;
          }
        } catch (seedErr) {
          observationError = observationError || (seedErr instanceof Error ? seedErr.message : "Could not complete computer bootstrap.");
        }
      }
    }

    const rowId = String(row.id);
    return noStore(apiSuccess({
      computer: {
        id: rowId,
        name: String(row.name || rowId),
        status: String(row.status || "unknown"),
        type: typeof row.type === "string" ? row.type : null,
        computerProfile: typeof row.computer_profile === "string" ? row.computer_profile : null,
        substrate: typeof row.computer_substrate === "string" ? row.computer_substrate : null,
        deploymentMode: typeof row.deployment_mode === "string" ? row.deployment_mode : null,
        cpu: typeof row.cpu === "number" ? row.cpu : null,
        ram: typeof row.ram === "number" ? row.ram : null,
        execSupported: supportsCloudComputerExecRow(row),
        bootstrapped: Boolean(row.bootstrapped_at),
        dashboardPath: `/dashboard/agent/${rowId}`,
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
    const lookup = lookupOwnedComputerRow(resolved.userId, id);
    if (lookup) {
      const { data: row, error } = await lookup;
      if (error) return noStore(apiError("Failed to load computer.", 500));
      if (!row) return noStore(apiError("Computer not found.", 404));
      const rec = row as Record<string, unknown>;
      const isGvisor = Boolean(rec.gvisor_sandbox_id) || rec.computer_substrate === "gvisor";
      if (!isGvisor) {
        return noStore(
          apiError(
            "Power/resize mutations for this computer use the web dashboard Manage tab (/dashboard/agent/" + id + ").",
            409,
            undefined,
            { code: "use_dashboard_action" },
          ),
        );
      }
    }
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

    const lookup = lookupOwnedComputerRow(resolved.userId, id);
    if (lookup) {
      const { data: row, error } = await lookup;
      if (error) return noStore(apiError("Failed to load computer.", 500));
      if (!row) return noStore(apiError("Computer not found.", 404));
      const rec = row as Record<string, unknown>;
      const isGvisor = Boolean(rec.gvisor_sandbox_id) || rec.computer_substrate === "gvisor";
      if (!isGvisor) {
        if (rec.computer_substrate != null && rec.computer_substrate !== "proxmox-kvm") {
          return noStore(
            apiError(
              "Delete for " + String(rec.computer_substrate) + " computers uses the web dashboard (/dashboard/agent/" + id + ").",
              409,
              undefined,
              { code: "use_dashboard_action" },
            ),
          );
        }
        const deleted = await deleteProxmoxHivraAgent(resolved.userId, rec);
        if (!deleted.ok) {
          return noStore(apiError(deleted.message, deleted.status));
        }
        await cleanupPreviewLinksForComputer(resolved.userId, id);
        return noStore(apiSuccess({ deleted: true, result: { id, status: "deleted" } }));
      }
    }

    const rawResult = await mutateGvisorComputer(resolved.userId, id, { action: "delete" });
    await cleanupPreviewLinksForComputer(resolved.userId, id);
    const result =
      rawResult && typeof rawResult === "object"
        ? sanitizeHivraAgentRow(rawResult as Record<string, unknown>)
        : rawResult;
    return noStore(apiSuccess({ deleted: true, result }));
  } catch (error) {
    return mapGvisorError(error, "Failed to delete computer.");
  }
}
