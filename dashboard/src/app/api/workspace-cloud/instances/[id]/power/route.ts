import { NextResponse } from "next/server";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";
export const runtime = "nodejs";

import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { powerWorkspaceCloudAgent } from "@/lib/services/workspace-cloud-provisioner";

const ROUTE = "/api/workspace-cloud/instances/[id]/power";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PowerSchema = z.object({ action: z.enum(["start", "stop", "reboot"]) });

/** Basic VM power ops for the simple dashboard (pause/restart). Owner-scoped. */
async function handlePOST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401, undefined, undefined, { route: ROUTE });
    const { id } = await params;
    if (!UUID_RE.test(id)) return apiError("Invalid agent ID", 400, undefined, undefined, { route: ROUTE });
    if (!enforceRateLimit(`wc_instance_power_${userId}_${getIP(req)}`, { limit: 12, windowMs: 60_000 }).success) {
      return apiError("Too Many Requests", 429, undefined, undefined, { route: ROUTE });
    }
    const parsed = PowerSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return apiError(parsed.error.issues[0].message, 400, undefined, undefined, { route: ROUTE });
    const result = await powerWorkspaceCloudAgent({ instanceId: id, userId, action: parsed.data.action });
    if (!result.ok) return apiError(result.error, result.status, undefined, undefined, { route: ROUTE });
    return apiSuccess({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handlePOST(request, context);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
