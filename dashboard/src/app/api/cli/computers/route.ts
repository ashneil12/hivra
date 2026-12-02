export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";
import { isActiveComputeStatus } from "@/lib/hivra/resource-gate";
import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { listLanHostNodes } from "@/lib/infrastructure/lan-hosts";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return noStore(apiError("Unauthorized", 401));
    if (!supabaseAdmin) return noStore(apiError("Database unavailable.", 500));

    const [{ data: agentRows, error: agentError }, lanHosts] = await Promise.all([
      supabaseAdmin
        .from("hivra_agents")
        .select("id, name, status, type, computer_substrate, deployment_mode, gvisor_sandbox_id, cpu, ram, created_at")
        .eq("user_id", resolved.userId)
        .neq("status", "deleted")
        .order("created_at", { ascending: false })
        .limit(100),
      listLanHostNodes(resolved.userId),
    ]);

    if (agentError) {
      return noStore(apiError("Failed to list computers.", 500));
    }

    const computers = (Array.isArray(agentRows) ? agentRows : [])
      .filter((row) => isActiveComputeStatus((row as { status?: unknown }).status))
      .map((row) => {
        const record = row as Record<string, unknown>;
        const substrate = typeof record.computer_substrate === "string" ? record.computer_substrate : null;
        const execSupported = Boolean(record.gvisor_sandbox_id) || substrate === "gvisor";
        return {
          id: String(record.id),
          name: String(record.name || record.id),
          status: String(record.status || "unknown"),
          type: typeof record.type === "string" ? record.type : null,
          substrate,
          deploymentMode: typeof record.deployment_mode === "string" ? record.deployment_mode : null,
          cpu: typeof record.cpu === "number" ? record.cpu : null,
          ram: typeof record.ram === "number" ? record.ram : null,
          execSupported,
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
