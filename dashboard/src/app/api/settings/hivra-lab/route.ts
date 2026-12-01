export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { auth } from "@clerk/nextjs/server";
import { NextRequest, NextResponse } from "next/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { enforceAuthenticatedRouteRateLimit, RATE_LIMIT_PRESETS } from "@/lib/authenticated-rate-limit";
import { resolveHivraLabStatus, setHivraLabOptIn } from "@/lib/billing/hivra-lab";

export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: "settings_hivra_lab_read",
    userId,
    ...RATE_LIMIT_PRESETS.settingsWrite,
  });
  if (limited) return limited;

  const lab = await resolveHivraLabStatus(userId);
  return NextResponse.json({ lab }, { headers: { "cache-control": "no-store" } });
}

export async function PATCH(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!isSameOriginMutationRequest(request)) {
    return NextResponse.json({ error: "same_origin_required" }, { status: 403 });
  }

  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: "settings_hivra_lab_write",
    userId,
    ...RATE_LIMIT_PRESETS.settingsWrite,
  });
  if (limited) return limited;

  let body: { enabled?: unknown };
  try {
    body = (await request.json()) as { enabled?: unknown };
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled_boolean_required" }, { status: 400 });
  }

  const lab = await setHivraLabOptIn(userId, body.enabled);
  if (!lab.eligible) {
    return NextResponse.json({ error: "hivra_lab_not_eligible", lab }, { status: 403 });
  }

  return NextResponse.json({ lab }, { headers: { "cache-control": "no-store" } });
}
