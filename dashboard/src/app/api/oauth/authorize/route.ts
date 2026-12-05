import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import {
  createOAuthAuthorizationCode,
  getOAuthClient,
  normalizeOAuthScopes,
  OAUTH_SCOPE_DESCRIPTIONS,
} from "@/lib/mcp/oauth";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=mcp.oauth_authorized */

export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const url = new URL(request.url);
  const clientId = url.searchParams.get("client_id") || "";
  const redirectUri = url.searchParams.get("redirect_uri") || "";
  const codeChallenge = url.searchParams.get("code_challenge") || "";
  const method = url.searchParams.get("code_challenge_method") || "S256";
  const scope = url.searchParams.get("scope") || "hub:read";

  if (method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return NextResponse.json({ error: "PKCE S256 code_challenge is required." }, { status: 400 });
  }

  const client = await getOAuthClient(clientId);
  if (!client || !client.redirectUris.includes(redirectUri)) {
    return NextResponse.json({ error: "Unknown OAuth client or unregistered redirect_uri." }, { status: 400 });
  }

  const requestedScopes = normalizeOAuthScopes(scope);
  return NextResponse.json(
    {
      client: { clientId: client.clientId, clientName: client.clientName },
      redirectUri,
      requestedScopes,
      scopeDescriptions: OAUTH_SCOPE_DESCRIPTIONS,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-origin authorization is not allowed." }, { status: 403 });
  }

  const body = (await request.json().catch(() => null)) as {
    clientId?: unknown;
    redirectUri?: unknown;
    codeChallenge?: unknown;
    scopes?: unknown;
    state?: unknown;
  } | null;

  const clientId = typeof body?.clientId === "string" ? body.clientId : "";
  const redirectUri = typeof body?.redirectUri === "string" ? body.redirectUri : "";
  const codeChallenge = typeof body?.codeChallenge === "string" ? body.codeChallenge : "";
  const state = typeof body?.state === "string" ? body.state : "";
  const scopes = normalizeOAuthScopes(
    Array.isArray(body?.scopes) ? body.scopes.map(String) : String(body?.scopes || ""),
  );

  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return NextResponse.json({ error: "PKCE S256 code_challenge is required." }, { status: 400 });
  }

  const client = await getOAuthClient(clientId);
  if (!client || !client.redirectUris.includes(redirectUri)) {
    return NextResponse.json({ error: "Unknown OAuth client or unregistered redirect_uri." }, { status: 400 });
  }

  const { code } = await createOAuthAuthorizationCode({
    clientId,
    userId,
    redirectUri,
    codeChallenge,
    scopes,
  });

  const redirect = new URL(redirectUri);
  redirect.searchParams.set("code", code);
  if (state) redirect.searchParams.set("state", state);

  return NextResponse.json(
    { redirectTo: redirect.toString() },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
