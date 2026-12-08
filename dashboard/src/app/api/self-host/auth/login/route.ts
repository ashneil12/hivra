import { NextResponse } from "next/server";

import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
  SELF_HOST_SESSION_TTL_SECONDS,
} from "@/lib/self-host/config";
import { loadLocalOperatorAuthRecord } from "@/lib/self-host/operator-store";
import { verifyLocalOperatorPassword } from "@/lib/self-host/password";
import { isSameOriginRequest, isSecureCookieRequest } from "@/lib/self-host/request-origin";
import { createLocalSessionToken } from "@/lib/self-host/session-token";
import { resetFailureBudget, reserveFailureBudget } from "@/lib/rate-limit";
import { isSetupCodeRequired } from "@/lib/self-host/setup-code";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// There is one operator account, so its guesses share one budget. The key does
// not use the caller's address: a client can choose the address it presents, so
// a per-address key let every guess start with a fresh bucket. Attempts past the
// budget wait out a lockout that doubles on each repeat, up to an hour.
const OPERATOR_SIGN_IN_BUDGET = "local-login:operator";
const OPERATOR_SIGN_IN_BUDGET_CONFIG = {
  maxAttempts: 10,
  windowMs: 15 * 60 * 1000,
  maxLockoutMs: 60 * 60 * 1000,
};

import { readBoundedText } from "@/lib/mcp/bounded-body";
const MAX_OPERATOR_PASSWORD_CHARS = 1024;

export async function POST(request: Request) {
  try {
    requireLocalAuthMode();
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin sign-in is not allowed." }, { status: 403 });
    }
    const budget = reserveFailureBudget(OPERATOR_SIGN_IN_BUDGET, OPERATOR_SIGN_IN_BUDGET_CONFIG);
    if (!budget.success) {
      return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
    }

    const raw = await readBoundedText(request, 8_192);
    if (!raw.ok) {
      return NextResponse.json({ error: "Invalid sign-in request." }, { status: raw.status });
    }
    let body: { email?: unknown; password?: unknown } | null = null;
    try {
      const parsed: unknown = JSON.parse(raw.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as { email?: unknown; password?: unknown };
      }
    } catch { body = null; }
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    if (password.length > MAX_OPERATOR_PASSWORD_CHARS) {
      return NextResponse.json({ error: "Invalid operator credentials." }, { status: 401 });
    }

    const record = await loadLocalOperatorAuthRecord();
    if (record.source === "unconfigured") {
      return NextResponse.json(
        {
          error: "Operator setup has not been completed yet.",
          needsSetup: true,
          setupCodeRequired: isSetupCodeRequired(),
        },
        { status: 409 },
      );
    }

    const passwordValid = await verifyLocalOperatorPassword(password, record.passwordHash);
    if (email !== record.email || !passwordValid) {
      return NextResponse.json({ error: "Invalid operator credentials." }, { status: 401 });
    }
    // A successful sign-in clears the budget, so only unsuccessful attempts build up.
    resetFailureBudget(OPERATOR_SIGN_IN_BUDGET);

    const token = await createLocalSessionToken({
      email: record.email,
      name: record.name,
      secret: requireLocalJwtSecret(),
    });
    const response = NextResponse.json({ authenticated: true }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(SELF_HOST_SESSION_COOKIE, token, {
      httpOnly: true,
      maxAge: SELF_HOST_SESSION_TTL_SECONDS,
      path: "/",
      sameSite: "strict",
      secure: isSecureCookieRequest(request),
    });
    return response;
  } catch {
    return NextResponse.json(
      { error: "Local authentication is unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
