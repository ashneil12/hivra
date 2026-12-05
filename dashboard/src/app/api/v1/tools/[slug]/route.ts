import { NextResponse, type NextRequest } from "next/server";
import { POST as handleHubMcpPost } from "@/app/api/mcp/hub/route";
import { findHubMcpTool } from "@/lib/mcp/hub-tools";
import { readBoundedText } from "@/lib/mcp/bounded-body";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=api.v1.tool_call */

async function dispatchRestTool(
  request: NextRequest,
  slug: string,
  expectedMethod: "GET" | "POST",
): Promise<NextResponse> {
  const toolName = `hivra_${slug.trim().replaceAll("-", "_")}`;
  const tool = findHubMcpTool(toolName);
  if (!tool) {
    return NextResponse.json({ error: `Unknown tool: ${slug}` }, { status: 404 });
  }
  if ((expectedMethod === "GET" && !tool.readOnlyHint) || (expectedMethod === "POST" && tool.readOnlyHint)) {
    return NextResponse.json({ error: "Method not allowed for this tool." }, { status: 405 });
  }

  let args: Record<string, unknown> = {};
  if (expectedMethod === "GET") {
    for (const [k, v] of request.nextUrl.searchParams.entries()) {
      args[k] = v;
    }
  } else {
    const raw = await readBoundedText(request, 64 * 1024);
    if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });
    if (raw.text.trim()) {
      try {
        args = JSON.parse(raw.text) as Record<string, unknown>;
      } catch {
        return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
      }
    }
  }

  const forwarded = new Request(request.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(request.headers.get("authorization") ? { Authorization: request.headers.get("authorization")! } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool.name, arguments: args },
    }),
  }) as unknown as NextRequest;

  const mcpRes = await handleHubMcpPost(forwarded);
  if (mcpRes.status !== 200) return mcpRes;
  const body = (await mcpRes.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  if (body.error) {
    return NextResponse.json({ error: body.error.message ?? "Tool error." }, { status: 400 });
  }
  const text = body.result?.content?.[0]?.text ?? "{}";
  try {
    return NextResponse.json(JSON.parse(text), { status: body.result?.isError ? 403 : 200 });
  } catch {
    return NextResponse.json({ text }, { status: body.result?.isError ? 403 : 200 });
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ slug: string }> }) {
  const { slug } = await context.params;
  return dispatchRestTool(request, slug, "GET");
}

export async function POST(request: NextRequest, context: { params: Promise<{ slug: string }> }) {
  const { slug } = await context.params;
  return dispatchRestTool(request, slug, "POST");
}
