export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { auth } from "@clerk/nextjs/server";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { log } from "@/lib/logger";
import { resolveWebPushConfig } from "@/lib/push/web-push";
import { supabaseAdmin } from "@/lib/supabase";

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const cfg = resolveWebPushConfig();
    if (!cfg) {
      return apiSuccess({
        enabled: false,
        vapidPublicKey: null,
        subscribedCount: 0,
        endpoints: [],
      });
    }

    let endpoints: string[] = [];
    if (supabaseAdmin) {
      const { data, error } = await supabaseAdmin
        .from("web_push_subscriptions")
        .select("endpoint")
        .eq("user_id", userId)
        .eq("enabled", true);
      if (error) {
        log.warn("web push subscription lookup failed in config route", {
          source: "pwa-push-config",
          userId,
          code: error.code,
          message: error.message,
        });
      } else if (Array.isArray(data)) {
        endpoints = data
          .map((row) => (typeof row.endpoint === "string" ? row.endpoint : ""))
          .filter(Boolean);
      }
    }

    const res = apiSuccess({
      enabled: true,
      vapidPublicKey: cfg.publicKey,
      subscribedCount: endpoints.length,
      endpoints,
    });
    res.headers.set("Cache-Control", "no-store");
    return res;
  } catch (err) {
    return handleApiError(err);
  }
}
