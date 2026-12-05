import { NextResponse } from "next/server";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { exchangeOAuthAuthorizationCode } from "@/lib/mcp/oauth";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=mcp.oauth_token_exchanged */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

async function readFormOrJsonFields(request: Request): Promise<Record<string, string> | null> {
  const raw = await readBoundedText(request, 16 * 1024);
  if (!raw.ok) return null;
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(raw.text);
    return Object.fromEntries(form.entries());
  }
  try {
    const json = JSON.parse(raw.text) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json || {})) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export async function POST(request: Request) {
  const limited = enforceRateLimit(`oauth-token:${getIP(request)}`, { limit: 60, windowMs: 60_000 });
  if (!limited.success) {
    return NextResponse.json({ error: "too_many_requests" }, { status: 429, headers: CORS });
  }

  const params = await readFormOrJsonFields(request);
  if (!params) {
    return NextResponse.json({ error: "invalid_request" }, { status: 413, headers: CORS });
  }
  if (params.grant_type !== "authorization_code") {
    return NextResponse.json({ error: "unsupported_grant_type" }, { status: 400, headers: CORS });
  }

  const exchanged = await exchangeOAuthAuthorizationCode({
    code: params.code || "",
    clientId: params.client_id || "",
    redirectUri: params.redirect_uri || "",
    codeVerifier: params.code_verifier || "",
  });

  if (!exchanged) {
    return NextResponse.json({ error: "invalid_grant" }, { status: 400, headers: CORS });
  }

  return NextResponse.json(
    {
      access_token: exchanged.accessToken,
      token_type: exchanged.tokenType,
      scope: exchanged.scope,
    },
    { status: 200, headers: CORS },
  );
}
