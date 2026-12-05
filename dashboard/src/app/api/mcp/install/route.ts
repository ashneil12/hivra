import { NextResponse } from "next/server";

import { readBoundedText } from "@/lib/mcp/bounded-body";
import { handleInstallMcpPayload } from "@/lib/mcp/install-mcp";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit not-audited reason="Stateless read-only install planner and public preflight MCP endpoint." */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  "Cache-Control": "no-store",
};

const MAX_BODY_BYTES = 64 * 1024;

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET() {
  return NextResponse.json(
    {
      name: "hivra-install",
      transport: "streamable-http",
      endpoint: "/api/mcp/install",
      authentication: "none",
    },
    { status: 200, headers: CORS_HEADERS },
  );
}

export async function DELETE() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  const rawBody = await readBoundedText(request, MAX_BODY_BYTES);
  if (!rawBody.ok) {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: rawBody.error } },
      { status: rawBody.status, headers: CORS_HEADERS },
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.text);
  } catch {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const ip = getIP(request);
  const response = await handleInstallMcpPayload(payload, {
    allowNetworkCheck: () =>
      enforceRateLimit(`install-mcp-net:${ip}`, { limit: 20, windowMs: 60_000 }).success,
  });

  if (response === null) {
    return new NextResponse(null, { status: 202, headers: CORS_HEADERS });
  }
  return NextResponse.json(response, { status: 200, headers: CORS_HEADERS });
}
