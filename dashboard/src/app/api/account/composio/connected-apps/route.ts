// /api/account/composio/connected-apps
//
// GET  → the surfaced toolkit slugs the user has an ACTIVE Composio connection
//        for (the sidebar's "connected apps" row / quick-connect tiles).
// POST → the ACTIVE subset of an explicit slug batch ({ slugs: [...] }) — used by
//        the app picker to badge the currently-visible page (which spans the full
//        catalog, beyond the surfaced set).
// Clerk-authed; uses the user's own consumer key via the Tool Router.

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

import { hasStrictJsonContentType, isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { apiError, apiSuccess } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { isComposioConnectFlagOn } from "@/lib/composio/config";
import { listComposioConnectedApps } from "@/lib/composio/connect";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// Batch cap — Composio's action:list is happiest with a few dozen slugs per call.
const MAX_BATCH = 50;

const SlugBatchSchema = z.object({
  slugs: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .min(1)
        .max(64)
        .regex(/^[a-z0-9_]+$/, "Invalid app slug."),
    )
    .max(MAX_BATCH)
    .optional(),
});

export async function GET() {
  const { userId } = await auth();
  if (!userId) return apiError("Unauthorized", 401);
  if (!isComposioConnectFlagOn()) return apiSuccess({ apps: [] });

  const apps = await listComposioConnectedApps(userId);
  const res = apiSuccess({ apps: apps ?? [] });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return apiError("Unauthorized", 401);
  if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
  if (!hasStrictJsonContentType(req)) return apiError("Content-Type must be application/json.", 415);
  if (!isComposioConnectFlagOn()) return apiSuccess({ apps: [] });

  const rateLimitError = enforceAuthenticatedRouteRateLimit(req, {
    routeKey: "composio_connected_apps_post",
    userId,
    limit: 60,
    windowMs: 60_000,
  });
  if (rateLimitError) return rateLimitError;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return apiError("Invalid JSON body.", 400);
  }
  const parsed = SlugBatchSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError("Invalid slugs payload.", 400);
  }

  const apps = await listComposioConnectedApps(userId, parsed.data.slugs);
  const res = apiSuccess({ apps: apps ?? [] });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
