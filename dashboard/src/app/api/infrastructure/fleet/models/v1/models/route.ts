export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { apiError } from "@/lib/api-response";
import { hasCliScope, resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { listFleetGatewayModels } from "@/lib/infrastructure/fleet-os";

export async function GET(request: NextRequest) {
  try {
    const resolved = await resolveHubUserId(request);
    if (!resolved) return apiError("Unauthorized", 401);
    if (!hasCliScope(resolved, "models:use") && !hasCliScope(resolved, "fleet:read")) {
      return apiError("Token lacks models:use or fleet:read scope.", 403);
    }
    const data = await listFleetGatewayModels(resolved.userId);
    return Response.json(
      { object: "list", data },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return apiError(error instanceof Error ? error.message : "Failed to list gateway models.", 500);
  }
}
