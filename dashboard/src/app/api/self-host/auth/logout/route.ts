import { NextResponse } from "next/server";

import { requireLocalAuthMode, SELF_HOST_SESSION_COOKIE } from "@/lib/self-host/config";
import { isSameOriginRequest, isSecureCookieRequest } from "@/lib/self-host/request-origin";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    requireLocalAuthMode();
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin sign-out is not allowed." }, { status: 403 });
    }
    const response = NextResponse.json({ authenticated: false }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(SELF_HOST_SESSION_COOKIE, "", {
      expires: new Date(0),
      httpOnly: true,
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
