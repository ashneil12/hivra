import { NextResponse } from "next/server";

import { readBoundedText } from "@/lib/mcp/bounded-body";
import { reserveFailureBudget, resetFailureBudget } from "@/lib/rate-limit";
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
import {
  clearSetupCode,
  isSetupCodeRequired,
  verifySetupCode,
} from "@/lib/self-host/setup-code";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=self_host.operator_setup_completed */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SETUP_CODE_BUDGET = "local-setup-code:operator";
const SETUP_CODE_BUDGET_CONFIG = {
  maxAttempts: 5,
  windowMs: 10 * 60 * 1000,
  maxLockoutMs: 60 * 60 * 1000,
};

function isSecureCookieRequest(request: Request): boolean {
  if (process.env.NEXT_PUBLIC_APP_URL?.trim().toLowerCase().startsWith("https://")) return true;
  if (new URL(request.url).protocol === "https:") return true;
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https";
}

export async function GET() {
  try {
    requireLocalAuthMode();
    const record = await loadLocalOperatorAuthRecord();
    const needsSetup = record.source === "unconfigured";
    return NextResponse.json(
      {
        needsSetup,
        source: record.source,
        setupCodeRequired: needsSetup && isSetupCodeRequired(),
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

    const rawBody = await readBoundedText(request, 8_192);
    if (!rawBody.ok) {
      return NextResponse.json({ error: "Invalid setup request." }, { status: rawBody.status });
    }

    const existing = await loadLocalOperatorAuthRecord();
    if (existing.source !== "unconfigured") {
      return NextResponse.json(
        { error: "Operator setup has already been completed for this installation." },
        { status: 409 },
      );
    }

    type SetupBody = {
      email?: unknown;
      name?: unknown;
      password?: unknown;
      setupCode?: unknown;
    };
    let body: SetupBody | null = null;
    try {
      body = JSON.parse(rawBody.text) as SetupBody;
    } catch {
      body = null;
    }

    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const setupCode = typeof body?.setupCode === "string" ? body.setupCode : "";

    if (isSetupCodeRequired()) {
      const budget = reserveFailureBudget(SETUP_CODE_BUDGET, SETUP_CODE_BUDGET_CONFIG);
      if (!budget.success) {
        return NextResponse.json(
          { error: "Too many setup code attempts. Wait before trying again." },
          { status: 429 },
        );
      }
      const validCode = await verifySetupCode(setupCode);
      if (!validCode) {
        return NextResponse.json(
          { error: "Invalid setup code. Run 'hivra-panel setup-code' on your server." },
          { status: 403 },
        );
      }
      resetFailureBudget(SETUP_CODE_BUDGET);
    }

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

    clearSetupCode();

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
      secure: isSecureCookieRequest(request),
    });
    return response;
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Local operator setup is unavailable." },
      { status: 503 },
    );
  }
}
