import { NextResponse } from "next/server";

import { isLocalAuthMode, SELF_HOST_USER_ID } from "@/lib/self-host/config";
import { readSchedulerHeartbeat } from "@/lib/self-host/scheduler-heartbeat";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  if (!isLocalAuthMode()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const startedAt = Date.now();
  const timestamp = new Date(startedAt).toISOString();
  const scheduler = readSchedulerHeartbeat({ nowMs: startedAt });

  if (!supabaseAdmin) {
    return NextResponse.json(
      {
        status: "unhealthy",
        mode: "self-host",
        db: { status: "down", latency_ms: 0 },
        setup: { needsSetup: null },
        scheduler,
        timestamp,
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("self_host_operator_settings")
      .select("operator_id,password_hash")
      .eq("operator_id", SELF_HOST_USER_ID)
      .maybeSingle();

    const latencyMs = Date.now() - startedAt;

    if (error) {
      return NextResponse.json(
        {
          status: "unhealthy",
          mode: "self-host",
          db: { status: "down", latency_ms: latencyMs },
          setup: { needsSetup: null },
          scheduler,
          timestamp: new Date().toISOString(),
        },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }

    const hasEnvHash = Boolean(process.env.HIVRA_OPERATOR_PASSWORD_HASH?.trim());
    const hasDbHash = typeof data?.password_hash === "string" && data.password_hash.trim().length > 0;

    return NextResponse.json(
      {
        status: "healthy",
        mode: "self-host",
        db: { status: "up", latency_ms: latencyMs },
        setup: { needsSetup: !hasEnvHash && !hasDbHash },
        scheduler,
        timestamp: new Date().toISOString(),
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      {
        status: "unhealthy",
        mode: "self-host",
        db: { status: "down", latency_ms: Date.now() - startedAt },
        setup: { needsSetup: null },
        scheduler,
        timestamp: new Date().toISOString(),
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
