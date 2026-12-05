import { NextResponse } from "next/server";

import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import {
  BackupScheduleSchema,
  getBackupSchedule,
  saveBackupSchedule,
} from "@/lib/self-host/panel-updates";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=self_host.backup_schedule_updated */

async function requireOperatorSession(request: Request) {
  requireLocalAuthMode();
  const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
  return verifyLocalSessionToken({ token: cookieToken, secret: requireLocalJwtSecret() });
}

export async function GET(request: Request) {
  try {
    const claims = await requireOperatorSession(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const schedule = await getBackupSchedule();
    return NextResponse.json({ schedule }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Backup schedule unavailable." },
      { status: 503 },
    );
  }
}

export async function PUT(request: Request) {
  try {
    const claims = await requireOperatorSession(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin request is not allowed." }, { status: 403 });
    }
    const body = await request.json().catch(() => null);
    const parsed = BackupScheduleSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid backup schedule." },
        { status: 400 },
      );
    }
    const schedule = await saveBackupSchedule(parsed.data);
    return NextResponse.json({ schedule }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to save backup schedule." },
      { status: 503 },
    );
  }
}
