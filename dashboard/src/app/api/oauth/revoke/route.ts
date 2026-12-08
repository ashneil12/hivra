import { NextResponse } from "next/server";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { revokeOAuthToken } from "@/lib/mcp/oauth";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=mcp.oauth_token_revoked */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function POST(request: Request) {
  const limited = enforceRateLimit(`oauth-revoke:${getIP(request)}`, { limit: 60, windowMs: 60_000 });
  if (!limited.success) {
    return NextResponse.json({ error: "too_many_requests" }, { status: 429, headers: CORS });
  }

  const raw = await readBoundedText(request, 16 * 1024);
  if (!raw.ok) {
    return NextResponse.json({ error: "invalid_request" }, { status: raw.status, headers: CORS });
  }
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  let token = "";
  if (ct.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(raw.text);
    token = form.get("token") || "";
  } else if (raw.text.trim().length > 0) {
    try {
      const body = JSON.parse(raw.text) as { token?: unknown };
      token = typeof body?.token === "string" ? body.token : "";
    } catch {
      return NextResponse.json({ error: "invalid_request" }, { status: 400, headers: CORS });
    }
  }
  if (token) {
    await revokeOAuthToken(token);
  }
  return NextResponse.json({ revoked: true }, { status: 200, headers: CORS });
}
