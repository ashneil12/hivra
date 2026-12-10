export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { auth } from "@clerk/nextjs/server";
import { NextRequest, NextResponse } from "next/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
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

export interface PoolPreference {
  mode: PoolControlMode;
  oversubscriptionRatio: number;
}

async function readSavedPreference(userId: string, defaultRatio: number): Promise<PoolPreference> {
  if (!supabaseAdmin) return { mode: "basic", oversubscriptionRatio: defaultRatio };
  try {
    const { data, error } = await supabaseAdmin
      .from("user_pool_preferences")
      .select("control_mode, oversubscription_ratio")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) return { mode: "basic", oversubscriptionRatio: defaultRatio };
    const row = data as { control_mode?: string; oversubscription_ratio?: number | string } | null;
    if (!row) return { mode: "basic", oversubscriptionRatio: defaultRatio };
    const mode: PoolControlMode = row.control_mode === "advanced" ? "advanced" : "basic";
    const parsedRatio = Number(row.oversubscription_ratio);
    return {
      mode,
      oversubscriptionRatio: Number.isFinite(parsedRatio) && parsedRatio >= 1 ? parsedRatio : defaultRatio,
    };
  } catch {
    return { mode: "basic", oversubscriptionRatio: defaultRatio };
  }
}

async function loadAllocations(userId: string): Promise<PoolAgentAllocation[]> {
  const allocations: PoolAgentAllocation[] = [];
  if (!supabaseAdmin) return allocations;
  try {
    const { data: agents, error } = await supabaseAdmin
      .from("hivra_agents")
      .select("id, name, status, sleep_state, cpu, ram, isolation_driver")
      .eq("user_id", userId)
      .neq("status", "deleted");
    if (error) return allocations;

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
  } catch {
    // Return empty list if table read fails.
  }
  return allocations;
}

/**
 * Pool telemetry and persisted preference for Basic and Advanced pool controls.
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

  const sub = await resolveEffectiveSubscription(userId);
  const planKey: PlanKey = sub?.plan && sub.plan in PLANS ? (sub.plan as PlanKey) : "free";
  const plan = PLANS[planKey];

  const saved = await readSavedPreference(userId, plan.defaultOversubscription);

  const url = new URL(request.url);
  const queryMode = url.searchParams.get("mode");
  const mode: PoolControlMode =
    queryMode === "advanced" ? "advanced" : queryMode === "basic" ? "basic" : saved.mode;
  const rawRatio = Number(url.searchParams.get("oversubscription"));
  const requestedOversubscription =
    Number.isFinite(rawRatio) && rawRatio > 0 ? rawRatio : saved.oversubscriptionRatio;

  const allocations = await loadAllocations(userId);
  const telemetry = computePoolTelemetry({
    planKey,
    mode,
    requestedOversubscription,
    agents: allocations,
  });

  return NextResponse.json(
    {
      telemetry,
      preference: {
        mode,
        oversubscriptionRatio: telemetry.appliedOversubscriptionRatio,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * Saves the user's Basic or Advanced pool mode and shared headroom ratio
 * bounded strictly to their own plan's hardware pool.
 */
export async function PATCH(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!isSameOriginMutationRequest(request)) {
    return NextResponse.json({ error: "same_origin_required" }, { status: 403 });
  }

  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: "pools_telemetry_write",
    userId,
    ...RATE_LIMIT_PRESETS.settingsWrite,
  });
  if (limited) return limited;

  if (!supabaseAdmin) {
    return NextResponse.json({ error: "database_not_configured" }, { status: 503, headers: { "cache-control": "no-store" } });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const body = rawBody as { mode?: unknown; oversubscriptionRatio?: unknown };

  const sub = await resolveEffectiveSubscription(userId);
  const planKey: PlanKey = sub?.plan && sub.plan in PLANS ? (sub.plan as PlanKey) : "free";
  const plan = PLANS[planKey];

  const saved = await readSavedPreference(userId, plan.defaultOversubscription);
  const mode: PoolControlMode =
    body.mode === "advanced" ? "advanced" : body.mode === "basic" ? "basic" : saved.mode;

  const rawRatio = typeof body.oversubscriptionRatio === "number" ? body.oversubscriptionRatio : saved.oversubscriptionRatio;
  if (!Number.isFinite(rawRatio) || rawRatio < 1.0 || rawRatio > 3.0) {
    return NextResponse.json({ error: "invalid_oversubscription_ratio" }, { status: 400 });
  }

  const clampedRatio = Math.round(Math.min(plan.maxOversubscription, Math.max(1.0, rawRatio)) * 10) / 10;

  if (supabaseAdmin) {
    const { error } = await supabaseAdmin
      .from("user_pool_preferences")
      .upsert(
        {
          user_id: userId,
          control_mode: mode,
          oversubscription_ratio: clampedRatio,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id" },
      );
    if (error) {
      return NextResponse.json({ error: "save_failed" }, { status: 500 });
    }
  }

  const allocations = await loadAllocations(userId);
  const telemetry = computePoolTelemetry({
    planKey,
    mode,
    requestedOversubscription: clampedRatio,
    agents: allocations,
  });

  return NextResponse.json(
    {
      telemetry,
      preference: {
        mode,
        oversubscriptionRatio: telemetry.appliedOversubscriptionRatio,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}
