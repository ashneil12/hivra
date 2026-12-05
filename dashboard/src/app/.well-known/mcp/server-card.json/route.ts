import { NextResponse, type NextRequest } from "next/server";
import { resolvePublicHubOrigin } from "@/lib/infrastructure/cli-auth";
import { HUB_MCP_PROTOCOL_VERSIONS } from "@/lib/mcp/hub-mcp-server";
import { HUB_MCP_TOOLS } from "@/lib/mcp/hub-tools";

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
      name: "hivra-hub",
      title: "Hivra Hub",
      version: "1.0.0",
      description:
        "Open-source control plane for AI agent computers, paired home hosts, and Fleet OS. Authenticated with OAuth 2.1 + PKCE.",
      websiteUrl: origin,
      remotes: [
        {
          type: "streamable-http",
          url: `${origin}/api/mcp/hub`,
          supportedProtocolVersions: [...HUB_MCP_PROTOCOL_VERSIONS],
        },
      ],
      capabilities: { tools: { listChanged: false } },
      authentication: {
        required: true,
        schemes: ["oauth2"],
        authorizationServer: origin,
        metadata: `${origin}/.well-known/oauth-authorization-server`,
      },
      tools: HUB_MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    },
    { status: 200, headers: CORS },
  );
}
