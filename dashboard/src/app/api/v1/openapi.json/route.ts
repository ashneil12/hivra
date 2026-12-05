import { NextResponse, type NextRequest } from "next/server";
import { resolvePublicHubOrigin } from "@/lib/infrastructure/cli-auth";
import { buildHubOpenApiDocument } from "@/lib/mcp/openapi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const origin = resolvePublicHubOrigin(request);
  const doc = buildHubOpenApiDocument({
    serverUrl: origin,
    version: process.env.HIVRA_PANEL_VERSION?.trim() || "1.0.0",
  });
  return NextResponse.json(doc, {
    status: 200,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "private, max-age=300",
      Vary: "Host, X-Forwarded-Host, X-Forwarded-Proto",
    },
  });
}
