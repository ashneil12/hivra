export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 300;

import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { supabaseAdmin } from "@/lib/supabase";
import { isActiveComputeStatus } from "@/lib/hivra/resource-gate";
import { supportsCloudComputerExecRow } from "@/lib/hivra/cloud-computer-exec";
import { launchHivraAgentForUser } from "@/lib/hivra/launch-agent";
import {
  hasCliScope,
  isDirectCliTokenRequest,
  resolveHubUserId,
} from "@/lib/infrastructure/cli-auth";
import { resolveCliDeploymentDestination } from "@/lib/infrastructure/cli-placement";
import { listLanHostNodes } from "@/lib/infrastructure/lan-hosts";
import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  readBoundedJson,
} from "@/app/api/infrastructure/connections/request-security";

const LaunchComputerSchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z.enum([
    "linux-terminal",
    "linux-desktop",
    "claude-code",
    "codex",
    "hermes",
    "openclaw",
    "agent-zero",
    "aeon",
  ]).default("linux-terminal"),
  computerProfile: z.enum(["ubuntu-desktop", "ubuntu-server"]).optional(),
  browser: z.boolean().optional(),
  cpu: z.number().min(0.5).max(32).default(2),
  ram: z.number().int().min(1).max(128).default(4),
  targetId: z.string().uuid().optional(),
  launchRequestId: z.string().uuid().optional(),
}).strict();

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:read")) {
      return noStore(apiError("Token lacks computers:read scope.", 403));
    }
    if (!supabaseAdmin) return noStore(apiError("Database unavailable.", 500));

    const [{ data: agentRows, error: agentError }, lanHosts] = await Promise.all([
      supabaseAdmin
        .from("hivra_agents")
        .select("id, name, status, type, computer_substrate, deployment_mode, gvisor_sandbox_id, vmid, infrastructure_binding_token_enforced, computer_profile, cpu, ram, bootstrapped_at, created_at")
        .eq("user_id", resolved.userId)
        .neq("status", "deleted")
        .order("created_at", { ascending: false })
        .limit(100),
      hasCliScope(resolved, "hosts:read") ? listLanHostNodes(resolved.userId) : Promise.resolve([]),
    ]);

    if (agentError) {
      return noStore(apiError("Failed to list computers.", 500));
    }

    const computers = (Array.isArray(agentRows) ? agentRows : [])
      .filter((row) => isActiveComputeStatus((row as { status?: unknown }).status))
      .map((row) => {
        const record = row as Record<string, unknown>;
        const id = String(record.id);
        const substrate = typeof record.computer_substrate === "string" ? record.computer_substrate : null;
        return {
          id,
          name: String(record.name || id),
          status: String(record.status || "unknown"),
          type: typeof record.type === "string" ? record.type : null,
          computerProfile: typeof record.computer_profile === "string" ? record.computer_profile : null,
          substrate,
          deploymentMode: typeof record.deployment_mode === "string" ? record.deployment_mode : null,
          cpu: typeof record.cpu === "number" ? record.cpu : null,
          ram: typeof record.ram === "number" ? record.ram : null,
          execSupported: supportsCloudComputerExecRow(record),
          bootstrapped: Boolean(record.bootstrapped_at),
          dashboardPath: `/dashboard/agent/${id}`,
          createdAt: typeof record.created_at === "string" ? record.created_at : null,
        };
      });

    return noStore(apiSuccess({
      computers,
      lanHosts,
    }));
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to list computers.", 500));
  }
}

export async function POST(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "computers:launch")) {
      return noStore(apiError("Token lacks computers:launch scope.", 403));
    }

    const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
      routeKey: "cli_computer_launch",
      userId: resolved.userId,
      limit: 10,
      windowMs: 5 * 60_000,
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

    const body = await readBoundedJson(request, 16 * 1024, 5_000);
    const parsed = body.ok ? LaunchComputerSchema.safeParse(body.body) : null;
    if (!parsed?.success) {
      return noStore(apiError(parsed?.error.issues[0]?.message || "Invalid computer launch parameters.", 400));
    }

    const resolvedDeployment = await resolveCliDeploymentDestination(
      resolved.userId,
      parsed.data.targetId,
    );
    if (!resolvedDeployment.ok) {
      return noStore(apiError(resolvedDeployment.error, resolvedDeployment.status));
    }
    const deployment = resolvedDeployment.deployment;

    const launchBody: Record<string, unknown> = {
      type: parsed.data.type,
      name: parsed.data.name,
      cpu: parsed.data.cpu,
      ram: parsed.data.ram,
      deployment,
    };
    const supportsLaunchRequestId =
      parsed.data.type === "linux-terminal" ||
      parsed.data.type === "codex" ||
      parsed.data.type === "linux-desktop";
    if (supportsLaunchRequestId) {
      launchBody.launchRequestId = parsed.data.launchRequestId ?? crypto.randomUUID();
    }
    if (parsed.data.type === "linux-terminal") {
      launchBody.computerProfile = "linux-terminal";
      launchBody.maximumCpu = parsed.data.cpu;
      launchBody.maximumRam = parsed.data.ram;
    } else if (parsed.data.type === "linux-desktop" && parsed.data.computerProfile) {
      launchBody.computerProfile = parsed.data.computerProfile;
    }
    if (parsed.data.browser !== undefined) {
      launchBody.browser = parsed.data.browser;
    }

    const response = await launchHivraAgentForUser(resolved.userId, launchBody);
    return noStore(response);
  } catch (error) {
    return noStore(apiError(error instanceof Error ? error.message : "Failed to launch computer.", 500));
  }
}
