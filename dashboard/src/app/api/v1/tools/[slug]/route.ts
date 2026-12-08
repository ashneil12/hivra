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
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, { type?: string }>;
    for (const [k, v] of request.nextUrl.searchParams.entries()) {
      const schemaType = props[k]?.type;
      if (schemaType === "number" || schemaType === "integer") {
        const parsedNum = Number(v);
        if (v.trim() === "" || !Number.isFinite(parsedNum) || (schemaType === "integer" && !Number.isInteger(parsedNum))) {
          return NextResponse.json({ error: `Invalid numeric query parameter: ${k}` }, { status: 400 });
        }
        args[k] = parsedNum;
      } else if (schemaType === "boolean") {
        const lower = v.trim().toLowerCase();
        if (lower === "true" || lower === "1") args[k] = true;
        else if (lower === "false" || lower === "0") args[k] = false;
        else return NextResponse.json({ error: `Invalid boolean query parameter: ${k}` }, { status: 400 });
      } else {
        args[k] = v;
      }
    }
  } else {
    const raw = await readBoundedText(request, 64 * 1024);
    if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });
    if (raw.text.trim()) {
      try {
        const parsed = JSON.parse(raw.text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
        }
        args = parsed as Record<string, unknown>;
      } catch {
        return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
      }
    }
  }

  const forwardHeaders: Record<string, string> = { "Content-Type": "application/json" };
  const passHeaders = [
    "authorization",
    "x-hivra-token",
    "x-vercel-forwarded-for",
    "x-real-ip",
    "x-forwarded-for",
    "host",
    "x-forwarded-host",
    "x-forwarded-proto",
  ];
  const trustedIpHeader = process.env.HIVRA_TRUSTED_CLIENT_ADDRESS_HEADER?.trim().toLowerCase();
  if (trustedIpHeader && !passHeaders.includes(trustedIpHeader)) passHeaders.push(trustedIpHeader);
  for (const h of passHeaders) {
    const val = request.headers.get(h);
    if (val) forwardHeaders[h] = val;
  }

  const forwarded = new Request(request.url, {
    method: "POST",
    headers: forwardHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool.name, arguments: args },
    }),
  }) as unknown as NextRequest;

  const mcpRes = await handleHubMcpPost(forwarded);
  if (mcpRes.status !== 200) return mcpRes;
  const body = (await mcpRes.json().catch(() => null)) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  } | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid tool response." }, { status: 502 });
  }
  if (body.error) {
    return NextResponse.json({ error: body.error.message ?? "Tool error." }, { status: 400 });
  }
  const text = body.result?.content?.[0]?.text ?? "{}";
  const errorStatus = (rawText: string): number => {
    const lower = rawText.toLowerCase();
    if (lower.includes("not found")) return 404;
    if (lower.includes("database unavailable") || lower.includes("database not configured")) return 503;
    if (lower.includes("failed to")) return 500;
    if (lower.includes("required") && !lower.includes("required scope")) return 400;
    if (lower.includes("invalid")) return 400;
    return 403;
  };
  const status = body.result?.isError ? errorStatus(text) : 200;
  try {
    return NextResponse.json(JSON.parse(text), { status });
  } catch {
    return NextResponse.json({ text }, { status });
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
