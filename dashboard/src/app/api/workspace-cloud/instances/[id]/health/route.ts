export const runtime = "nodejs";

import { auth } from "@clerk/nextjs/server";

import { supabaseAdmin } from "@/lib/supabase";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";

const ROUTE = "/api/workspace-cloud/instances/[id]/health";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { userId } = await auth();
    if (!userId) return noStore(apiError("Unauthorized", 401, undefined, undefined, { route: ROUTE }));
    if (!supabaseAdmin) return noStore(apiError("Database not configured", 500, undefined, undefined, { route: ROUTE }));
    const { id } = await params;
    if (!UUID_RE.test(id)) return noStore(apiError("Invalid agent ID", 400, undefined, undefined, { route: ROUTE }));

    if (!enforceRateLimit(`wc_instance_health_${userId}_${getIP(req)}`, { limit: 60, windowMs: 60_000 }).success) {
      return noStore(apiError("Too Many Requests", 429, undefined, undefined, { route: ROUTE }));
    }

    const { data: inst, error: instError } = await supabaseAdmin
      .from("hermes_instances")
      .select("gateway_url")
      .eq("id", id)
      .eq("user_id", userId)
      .eq("product_surface", "workspace_cloud")
      .neq("status", "deleted")
      .maybeSingle<{ gateway_url: string | null }>();

    if (instError) return noStore(apiError("Could not load agent", 503, undefined, undefined, { route: ROUTE }));
    if (!inst) return noStore(apiError("Agent not found", 404, undefined, undefined, { route: ROUTE }));
    if (!inst.gateway_url) return noStore(apiSuccess({ healthy: false, reason: "no_gateway" }));

    let base = inst.gateway_url.trim();
    while (base.endsWith("/")) base = base.slice(0, -1);
    const url = `${base}/health`;
    const started = Date.now();
    let res: Response | null = null;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(6000), cache: "no-store", redirect: "error" });
      return noStore(
        apiSuccess({
          healthy: res.ok,
          code: res.status,
          latencyMs: Date.now() - started,
        }),
      );
    } catch {
      return noStore(apiSuccess({ healthy: false, reason: "unreachable", latencyMs: Date.now() - started }));
    } finally {
      await res?.body?.cancel?.().catch(() => undefined);
    }
  } catch (err) {
    return noStore(handleApiError(err));
  }
}
