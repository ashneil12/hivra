import { NextResponse } from "next/server";

import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { listPanelUpdates, requestPanelUpdate } from "@/lib/self-host/panel-updates";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=self_host.panel_update_requested */

async function requireOperatorSession(request: Request) {
  requireLocalAuthMode();
  const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
  return verifyLocalSessionToken({ token: cookieToken, secret: requireLocalJwtSecret() });
}

export async function GET(request: Request) {
  try {
    const claims = await requireOperatorSession(request);
    if (!claims) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const updates = await listPanelUpdates(20);
    return NextResponse.json(
      {
        currentVersion: process.env.HIVRA_PANEL_VERSION?.trim() || process.env.npm_package_version || "dev",
        updates,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Panel updates are unavailable." },
      { status: 503 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const claims = await requireOperatorSession(request);
    if (!claims) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin update request is not allowed." }, { status: 403 });
    }
    const body = (await request.json().catch(() => null)) as { targetVersion?: unknown } | null;
    const targetVersion = typeof body?.targetVersion === "string" ? body.targetVersion.trim() : "";
    if (!targetVersion) {
      return NextResponse.json({ error: "targetVersion is required." }, { status: 400 });
    }

    const update = await requestPanelUpdate({
      fromVersion: process.env.HIVRA_PANEL_VERSION?.trim() || "current",
      targetVersion,
    });
    return NextResponse.json(
      { update },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to queue update.";
    const status = /invalid|already queued/i.test(message) ? 400 : 503;
    return NextResponse.json({ error: message }, { status });
  }
}
