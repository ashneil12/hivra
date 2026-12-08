export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import {
  isValidWebPushEndpoint,
  isValidWebPushKeys,
  resolveWebPushConfig,
} from "@/lib/push/web-push";
import { supabaseAdmin } from "@/lib/supabase";

const SubscribeSchema = z.object({
  endpoint: z.string().min(16).max(2048),
  keys: z.object({
    p256dh: z.string().min(16).max(256),
    auth: z.string().min(8).max(128),
  }),
  userAgent: z.string().max(256).optional(),
});

const UnsubscribeSchema = z.object({
  endpoint: z.string().min(16).max(2048),
});

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(request)) {
      return apiError("Same-origin request required.", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 500);
    if (!resolveWebPushConfig()) {
      return apiError("Web push notifications are not configured on this server yet.", 503);
    }

    const body = await request.json().catch(() => null);
    const parsed = SubscribeSchema.safeParse(body);
    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message || "Invalid push subscription", 400);
    }

    const { endpoint, keys, userAgent } = parsed.data;
    if (!isValidWebPushEndpoint(endpoint)) {
      return apiError("Invalid push endpoint URL", 400);
    }
    if (!isValidWebPushKeys(keys)) {
      return apiError("Invalid Web Push encryption keys", 400);
    }

    const countChain = supabaseAdmin
      .from("web_push_subscriptions")
      .select("endpoint", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("enabled", true);
    if (typeof (countChain as { neq?: unknown }).neq === "function") {
      const { count: existingCount, error: countErr } = await (countChain as unknown as { neq: (c: string, v: string) => Promise<{ count?: number | null; error?: unknown }> }).neq("endpoint", endpoint.trim());
      if (!countErr && typeof existingCount === "number" && existingCount >= 25) {
        return apiError("Maximum active web push subscriptions reached.", 429);
      }
    }

    const nowIso = new Date().toISOString();
    const { error } = await supabaseAdmin
      .from("web_push_subscriptions")
      .upsert(
        {
          user_id: userId,
          endpoint: endpoint.trim(),
          p256dh: keys.p256dh.trim(),
          auth: keys.auth.trim(),
          user_agent: userAgent?.trim() || request.headers.get("user-agent")?.slice(0, 256) || null,
          enabled: true,
          last_seen_at: nowIso,
        },
        { onConflict: "endpoint" },
      );

    if (error) {
      return apiError("Failed to save push subscription", 500, error);
    }

    return apiSuccess({ registered: true });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(request)) {
      return apiError("Same-origin request required.", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 500);

    const body = await request.json().catch(() => null);
    const parsed = UnsubscribeSchema.safeParse(body);
    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message || "Invalid push endpoint", 400);
    }

    const { error } = await supabaseAdmin
      .from("web_push_subscriptions")
      .update({ enabled: false })
      .eq("user_id", userId)
      .eq("endpoint", parsed.data.endpoint.trim());

    if (error) {
      return apiError("Failed to disable push subscription", 500, error);
    }

    return apiSuccess({ disabled: true });
  } catch (err) {
    return handleApiError(err);
  }
}
