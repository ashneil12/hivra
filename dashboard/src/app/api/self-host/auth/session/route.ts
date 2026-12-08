import { NextResponse } from "next/server";

import {
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { createLocalOperatorUser } from "@/lib/self-host/local-user";
import { loadLocalOperatorState } from "@/lib/self-host/operator-store";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    requireLocalAuthMode();
    const token = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
    const claims = await verifyLocalSessionToken({ token, secret: requireLocalJwtSecret() });
    if (!claims || !token) {
      return NextResponse.json({ authenticated: false }, { status: 401, headers: { "Cache-Control": "no-store" } });
    }
    const state = await loadLocalOperatorState();
    // The session stays in the httpOnly cookie. The token is never echoed into
    // the body, where page scripts could read it; server routes accept the cookie.
    return NextResponse.json(
      {
        authenticated: true,
        user: createLocalOperatorUser(state.publicMetadata, {
          email: state.email,
          name: state.displayName,
        }),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: "Local authentication is unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
