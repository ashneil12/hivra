export const runtime = "nodejs";

import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { z } from "zod";

import { supabaseAdmin } from "@/lib/supabase";
import { decryptApiKey } from "@/lib/crypto";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { readHttpsAuthorizationUrl } from "@/lib/safe-http-url";
import {
  startWorkspaceCloudOAuth,
  pollWorkspaceCloudOAuth,
} from "@/lib/services/workspace-cloud-provisioner";

const ROUTE = "/api/workspace-cloud/oauth";

const Schema = z.object({
  instanceId: z.string().uuid(),
  // Proof-of-possession: the agent's API server key (from the handoff bundle).
  // This is the auth — the cloud client is a machine, no Clerk session.
  apiServerKey: z.string().min(16).max(256),
  provider: z.string().min(2).max(40),
  action: z.enum(["start", "status"]).default("start"),
});

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Run an OAuth device-login on a connected cloud agent via its own CLI.
 *
 * action=start  → launches `hermes auth add <provider> --type oauth` on the
 *   agent and returns the verification URL + user code to show the user.
 * action=status → reports whether the agent has finished authenticating.
 *
 * The agent owns the token + refresh; nothing sensitive ever touches us.
 * Authenticated by proving possession of the agent's api_server_key.
 */
export async function POST(request: NextRequest) {
  try {
    const ip = getIP(request);
    const { success } = enforceRateLimit(`wc_oauth_${ip}`, { limit: 30, windowMs: 60 * 1000 });
    if (!success) return apiError("Too Many Requests", 429, undefined, undefined, { route: ROUTE });
    if (!supabaseAdmin) return apiError("Database not configured", 500, undefined, undefined, { route: ROUTE });

    const bounded = await readBoundedText(request, 16_384);
    if (!bounded.ok) return apiError("Request body too large", bounded.status, undefined, undefined, { route: ROUTE });
    let rawBody: unknown = {};
    try { rawBody = bounded.text ? JSON.parse(bounded.text) : {}; } catch { rawBody = {}; }
    const parsed = Schema.safeParse(rawBody);
    if (!parsed.success) return apiError(parsed.error.issues[0].message, 400, undefined, undefined, { route: ROUTE });

    const { data: inst, error: instError } = await supabaseAdmin
      .from("hermes_instances")
      .select("ipv4_address, api_server_key_encrypted, status")
      .eq("id", parsed.data.instanceId)
      .eq("product_surface", "workspace_cloud")
      .neq("status", "deleted")
      .maybeSingle<{ ipv4_address: string | null; api_server_key_encrypted: string | null; status: string }>();

    if (instError) {
      return apiError("Could not load agent", 503, undefined, undefined, { route: ROUTE });
    }
    if (!inst?.ipv4_address || !inst.api_server_key_encrypted) {
      return apiError("Unauthorized", 401, undefined, undefined, { route: ROUTE });
    }

    let storedKey = "";
    try {
      storedKey = decryptApiKey(inst.api_server_key_encrypted);
    } catch {
      storedKey = "";
    }
    if (!storedKey || !safeEqual(storedKey, parsed.data.apiServerKey)) {
      return apiError("Unauthorized", 401, undefined, undefined, { route: ROUTE });
    }

    if (parsed.data.action === "status") {
      const r = await pollWorkspaceCloudOAuth({ ip: inst.ipv4_address, provider: parsed.data.provider });
      if (!r.ok) return apiError("Failed to poll OAuth status on agent.", 502, undefined, undefined, { route: ROUTE });
      const res = apiSuccess({ status: r.status });
      res.headers.set("Cache-Control", "no-store");
      return res;
    }

    const r = await startWorkspaceCloudOAuth({ ip: inst.ipv4_address, provider: parsed.data.provider });
    if (!r.ok) return apiError("Failed to start OAuth login on agent.", 502, undefined, undefined, { route: ROUTE });
    // The owner is sent to this address, so only an https one is returned.
    const url = readHttpsAuthorizationUrl(r.url);
    if (!url) return apiError("Could not start the device login", 502, undefined, undefined, { route: ROUTE });
    const res = apiSuccess({ url, code: r.code });
    res.headers.set("Cache-Control", "no-store");
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
