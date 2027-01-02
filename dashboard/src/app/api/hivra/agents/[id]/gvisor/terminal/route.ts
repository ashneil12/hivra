import { randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { apiError } from "@/lib/api-response";
import { GvisorComputerError, openClaudeSandboxTerminal } from "@/lib/hivra/gvisor-computer-service";
import { touchHivraAgentLastActivity } from "@/lib/hivra/agent-last-activity";
import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const maxDuration = 90;

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { userId } = await auth();
  if (!userId) return apiError("Unauthorized", 401);
  if (request.nextUrl.search || !isSameOriginMutationRequest(request)) return apiError("Open Claude Code from Hivra.", 403);
  const limit = enforceAuthenticatedRouteRateLimit(request, { routeKey: "hivra_claude_sandbox_terminal", userId, limit: 10, windowMs: 60_000 });
  if (limit) return limit;
  try {
    const agentId = (await context.params).id;
    const { origin, token } = await openClaudeSandboxTerminal(userId, agentId);
    let safeOrigin: string;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "https:" || parsed.origin !== origin) {
        return apiError("Invalid terminal origin.", 502);
      }
      safeOrigin = parsed.origin;
    } catch {
      return apiError("Invalid terminal origin.", 502);
    }
    await touchHivraAgentLastActivity(supabaseAdmin, { agentId, userId });
    const escapedToken = token.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const nonce = randomBytes(18).toString("base64");
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Open Claude Code</title>
<form method="post" action="${safeOrigin}/auth/bootstrap">
<input type="hidden" name="destination" value="/terminal/">
<input type="hidden" name="token" value="${escapedToken}">
<button>Open Claude Code</button></form>
<script nonce="${nonce}">document.forms[0].submit()</script></html>`, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "origin",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${safeOrigin}; frame-ancestors 'none'; base-uri 'none'`,
      },
    });
  } catch (error) {
    if (error instanceof GvisorComputerError) {
      return apiError(error.message, error.code === "not_found" ? 404 : error.code === "not_ready" ? 409 : 503);
    }
    return apiError("The Claude Code terminal could not be opened.", 503);
  }
}
