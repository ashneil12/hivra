import { NextResponse } from "next/server";
import { readBoundedText } from "@/lib/mcp/bounded-body";

import { reserveFailureBudget, resetFailureBudget } from "@/lib/rate-limit";
import {
  CONSOLE_LOCK_COOKIE,
  CONSOLE_LOCK_TTL_SECONDS,
  createConsoleUnlockToken,
  isConsoleUnlockedFromRequest,
} from "@/lib/security/console-lock";
import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { loadLocalOperatorAuthRecord } from "@/lib/self-host/operator-store";
import { verifyLocalOperatorPassword } from "@/lib/self-host/password";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=security.console_unlock */

async function requireLocalUser(request: Request) {
  requireLocalAuthMode();
  const cookie = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
  return verifyLocalSessionToken({ token: cookie, secret: requireLocalJwtSecret() });
}

export async function GET(request: Request) {
  try {
    const claims = await requireLocalUser(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const status = isConsoleUnlockedFromRequest(request, claims.sub);
    return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Console lock unavailable." },
      { status: 503 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const claims = await requireLocalUser(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin unlock is not allowed." }, { status: 403 });
    }

    const budgetKey = `console-unlock:${claims.sub}`;
    const rate = reserveFailureBudget(budgetKey, {
      maxAttempts: 5,
      windowMs: 10 * 60 * 1000,
      maxLockoutMs: 60 * 60 * 1000,
    });
    if (!rate.success) {
      return NextResponse.json({ error: "Too many unlock attempts. Wait before retrying." }, { status: 429 });
    }

    const raw = await readBoundedText(request, 8_192);
    if (!raw.ok) {
      return NextResponse.json({ error: "Invalid unlock request." }, { status: raw.status });
    }
    let body: { password?: unknown } | null = null;
    try {
      const parsed: unknown = JSON.parse(raw.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as { password?: unknown };
      }
    } catch { body = null; }
    const password = typeof body?.password === "string" ? body.password : "";
    if (!password) {
      return NextResponse.json({ error: "Enter your operator password to unlock console actions." }, { status: 400 });
    }
    if (password.length > 1024) {
      return NextResponse.json({ error: "Invalid operator password." }, { status: 403 });
    }

    const record = await loadLocalOperatorAuthRecord();
    if (record.source === "unconfigured" || !(await verifyLocalOperatorPassword(password, record.passwordHash))) {
      return NextResponse.json({ error: "Invalid operator password." }, { status: 403 });
    }

    resetFailureBudget(budgetKey);
    const token = createConsoleUnlockToken({ userId: claims.sub });
    const response = NextResponse.json(
      { unlocked: true, ttlSeconds: CONSOLE_LOCK_TTL_SECONDS },
      { headers: { "Cache-Control": "no-store" } },
    );
    response.cookies.set(CONSOLE_LOCK_COOKIE, token, {
      httpOnly: true,
      maxAge: CONSOLE_LOCK_TTL_SECONDS,
      path: "/",
      sameSite: "strict",
      secure:
        process.env.NEXT_PUBLIC_APP_URL?.trim().toLowerCase().startsWith("https://") ||
        new URL(request.url).protocol === "https:" ||
        request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https",
    });
    return response;
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Console unlock unavailable." },
      { status: 503 },
    );
  }
}

export async function DELETE(request: Request) {
  try {
    const claims = await requireLocalUser(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const response = NextResponse.json({ unlocked: false }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(CONSOLE_LOCK_COOKIE, "", {
      httpOnly: true,
      maxAge: 0,
      path: "/",
      sameSite: "strict",
      secure:
        process.env.NEXT_PUBLIC_APP_URL?.trim().toLowerCase().startsWith("https://") ||
        new URL(request.url).protocol === "https:" ||
        request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https",
    });
    return response;
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Console lock unavailable." },
      { status: 503 },
    );
  }
}
