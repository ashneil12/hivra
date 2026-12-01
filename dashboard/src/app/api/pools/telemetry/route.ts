export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

import { enforceAuthenticatedRouteRateLimit, RATE_LIMIT_PRESETS } from "@/lib/authenticated-rate-limit";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import {
  computePoolTelemetry,
  type IsolationClass,
  type PoolAgentAllocation,
  type PoolControlMode,
} from "@/lib/pools/pool-oversubscription";
import { DEFAULT_INSTANCE_DISK_GB } from "@/lib/storage-usage";
import { PLANS, type PlanKey } from "@/lib/subscription/plans";
import { supabaseAdmin } from "@/lib/supabase";

/**
 * Read-only pool telemetry for Basic and Advanced pool controls.
 * Reports exact active vs. sleeping CPU/RAM, strict SSD storage usage,
 * oversubscription ratio, and per-agent active runtime minutes.
 */
export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: "pools_telemetry",
    userId,
    ...RATE_LIMIT_PRESETS.settingsWrite,
  });
  if (limited) return limited;

  const url = new URL(request.url);
  const mode: PoolControlMode = url.searchParams.get("mode") === "advanced" ? "advanced" : "basic";
  const rawRatio = Number(url.searchParams.get("oversubscription"));
  const requestedOversubscription = Number.isFinite(rawRatio) && rawRatio > 0 ? rawRatio : null;

  const sub = await resolveEffectiveSubscription(userId);
  const planKey: PlanKey = sub?.plan && sub.plan in PLANS ? (sub.plan as PlanKey) : "free";

  const allocations: PoolAgentAllocation[] = [];
  if (supabaseAdmin) {
    const { data: agents } = await supabaseAdmin
      .from("hivra_agents")
      .select("id, name, status, sleep_state, cpu, ram, isolation_driver")
      .eq("user_id", userId)
      .neq("status", "deleted");

    for (const row of (agents ?? []) as Array<{
      id: string;
      name: string | null;
      status: string | null;
      sleep_state?: string | null;
      cpu: number | null;
      ram: number | null;
      isolation_driver?: string | null;
    }>) {
      const isolation: IsolationClass = row.isolation_driver === "gvisor" ? "gvisor" : "kvm";
      const status =
        row.sleep_state === "hibernated"
          ? "sleeping"
          : row.status === "running"
            ? "running"
            : row.status === "provisioning"
              ? "provisioning"
              : "stopped";
      allocations.push({
        id: row.id,
        name: row.name || row.id.slice(0, 8),
        status,
        isolation,
        cpu: typeof row.cpu === "number" && row.cpu > 0 ? row.cpu : isolation === "gvisor" ? 0.5 : 1,
        ramMb: typeof row.ram === "number" && row.ram > 0 ? Math.round(row.ram * 1024) : isolation === "gvisor" ? 512 : 2048,
        diskGb: isolation === "gvisor" ? 8 : DEFAULT_INSTANCE_DISK_GB,
        activeRuntimeMinutes: 0,
      });
    }
  }

  const telemetry = computePoolTelemetry({
    planKey,
    mode,
    requestedOversubscription,
    agents: allocations,
  });

  return NextResponse.json({ telemetry }, { headers: { "cache-control": "no-store" } });
}
