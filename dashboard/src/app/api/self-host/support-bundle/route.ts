import { NextResponse } from "next/server";

import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
  SELF_HOST_USER_ID,
} from "@/lib/self-host/config";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";
import { buildSupportBundleZip } from "@/lib/support-bundle/bundle";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    requireLocalAuthMode();
    const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
    const claims = await verifyLocalSessionToken({
      token: cookieToken,
      secret: requireLocalJwtSecret(),
    });
    if (!claims) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let dbStatus = "unconfigured";
    let dbLatencyMs = 0;
    if (supabaseAdmin) {
      const started = Date.now();
      const { error } = await supabaseAdmin
        .from("self_host_operator_settings")
        .select("operator_id")
        .eq("operator_id", SELF_HOST_USER_ID)
        .maybeSingle();
      dbLatencyMs = Date.now() - started;
      dbStatus = error ? "down" : "up";
    }

    const zip = buildSupportBundleZip({
      health: {
        db: { status: dbStatus, latencyMs: dbLatencyMs },
        checkedAt: new Date().toISOString(),
      },
    });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    return new NextResponse(new Uint8Array(zip), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="hivra-support-${stamp}.zip"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Support bundle unavailable." },
      { status: 503 },
    );
  }
}
