import { NextResponse, type NextRequest } from "next/server";
import { resolvePublicHubOrigin } from "@/lib/infrastructure/cli-auth";
import { OAUTH_SCOPES } from "@/lib/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "public, max-age=3600",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function GET(request: NextRequest) {
  const origin = resolvePublicHubOrigin(request);
  return NextResponse.json(
    {
      resource: `${origin}/api/mcp/hub`,
      authorization_servers: [origin],
      scopes_supported: [...OAUTH_SCOPES],
      bearer_methods_supported: ["header"],
    },
    { status: 200, headers: CORS },
  );
}
