import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { registerOAuthClient } from "@/lib/mcp/oauth";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=mcp.oauth_client_registered */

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
  const ip = getIP(request);
  const limited = enforceRateLimit(`oauth-register:${ip}`, { limit: 20, windowMs: 60_000 });
  if (!limited.success) {
    return NextResponse.json({ error: "too_many_requests" }, { status: 429, headers: CORS });
  }

  const rawBody = await readBoundedText(request, 16 * 1024);
  if (!rawBody.ok) {
    return NextResponse.json({ error: "invalid_request" }, { status: rawBody.status, headers: CORS });
  }
  let body: { client_name?: unknown; redirect_uris?: unknown } | null = null;
  try {
    body = JSON.parse(rawBody.text) as { client_name?: unknown; redirect_uris?: unknown };
  } catch {
    body = null;
  }

  const clientName = typeof body?.client_name === "string" ? body.client_name : "MCP Client";
  const redirectUris = Array.isArray(body?.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];

  try {
    const ipHash = crypto.createHash("sha256").update(ip, "utf8").digest("hex").slice(0, 32);
    const client = await registerOAuthClient({ clientName, redirectUris, ipHash });
    return NextResponse.json(
      {
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      },
      { status: 201, headers: CORS },
    );
  } catch (error) {
    return NextResponse.json(
      {
        error: "invalid_client_metadata",
        error_description: error instanceof Error ? error.message : "Invalid OAuth client metadata.",
      },
      { status: 400, headers: CORS },
    );
  }
}
