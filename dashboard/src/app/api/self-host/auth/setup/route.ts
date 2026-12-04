import { NextResponse } from "next/server";

import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
  SELF_HOST_SESSION_TTL_SECONDS,
} from "@/lib/self-host/config";
import {
  claimLocalOperatorCredentials,
  loadLocalOperatorAuthRecord,
} from "@/lib/self-host/operator-store";
import { hashLocalOperatorPassword } from "@/lib/self-host/password";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { createLocalSessionToken } from "@/lib/self-host/session-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function GET() {
  try {
    requireLocalAuthMode();
    const record = await loadLocalOperatorAuthRecord();
    return NextResponse.json(
      {
        needsSetup: record.source === "unconfigured",
        source: record.source,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Local setup status is unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function POST(request: Request) {
  try {
    requireLocalAuthMode();
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin setup is not allowed." }, { status: 403 });
    }

    const rateLimit = enforceRateLimit(`local-setup:${getIP(request)}`, {
      limit: 5,
      windowMs: 15 * 60 * 1000,
    });
    if (!rateLimit.success) {
      return NextResponse.json({ error: "Too many setup attempts. Try again later." }, { status: 429 });
    }

    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > 8_192) {
      return NextResponse.json({ error: "Invalid setup request." }, { status: 413 });
    }

    const existing = await loadLocalOperatorAuthRecord();
    if (existing.source !== "unconfigured") {
      return NextResponse.json(
        { error: "Operator setup has already been completed for this installation." },
        { status: 409 },
      );
    }

    const body = await request.json().catch(() => null) as {
      email?: unknown;
      name?: unknown;
      password?: unknown;
    } | null;

    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
      return NextResponse.json({ error: "Enter a valid operator email address." }, { status: 400 });
    }
    if (!name || name.length > 80) {
      return NextResponse.json({ error: "Enter an operator name (1–80 characters)." }, { status: 400 });
    }
    if (password.length < 12) {
      return NextResponse.json(
        { error: "Operator password must contain at least 12 characters." },
        { status: 400 },
      );
    }

    const passwordHash = await hashLocalOperatorPassword(password);
    const claim = await claimLocalOperatorCredentials({ email, name, passwordHash });
    if (!claim.claimed) {
      return NextResponse.json(
        { error: "Operator setup has already been completed for this installation." },
        { status: 409 },
      );
    }

    const token = await createLocalSessionToken({
      email,
      name,
      secret: requireLocalJwtSecret(),
    });
    const response = NextResponse.json(
      { authenticated: true, setupCompleted: true },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
    response.cookies.set(SELF_HOST_SESSION_COOKIE, token, {
      httpOnly: true,
      maxAge: SELF_HOST_SESSION_TTL_SECONDS,
      path: "/",
      sameSite: "strict",
      secure: new URL(request.url).protocol === "https:",
    });
    return response;
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Local operator setup is unavailable." },
      { status: 503 },
    );
  }
}
