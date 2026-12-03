export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError } from "@/lib/api-response";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { isValidUuid, proxyFleetPreviewRequest } from "@/lib/infrastructure/fleet-os";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return apiError("Unauthorized", 401);
    if (!hasCliScope(resolved, "fleet:read")) return apiError("Token lacks fleet:read scope.", 403);
    const { id } = await context.params;
    if (!isValidUuid(id)) return apiError("Invalid preview ID.", 400);
    const pathParam = request.nextUrl.searchParams.get("path") || "/";
    const proxied = await proxyFleetPreviewRequest(
      resolved.userId,
      id,
      { method: "GET", path: pathParam },
      { isAgentCaller: resolved.authMethod === "cli_token" },
    );
    if (!proxied) return apiError("Preview link not found or disabled.", 404);
    const headers = new Headers({
      "Content-Type": proxied.contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox allow-scripts allow-forms",
    });
    return new Response(new Uint8Array(proxied.body), { status: proxied.statusCode, headers });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Preview proxy failed.";
    return apiError(msg, msg.includes("timed out") ? 504 : 502);
  }
}
