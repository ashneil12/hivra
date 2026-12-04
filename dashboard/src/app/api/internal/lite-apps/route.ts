export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

import {
  executeLiteComposioTool,
  getLiteUserAppsStatus,
  requestLiteComposioConnectLink,
  searchLiteComposioTools,
} from "@/lib/lite-agents/apps-bridge";
import { noStoreJson, verifyLiteInternalRequest } from "@/lib/lite-agents/internal-auth";
import {
  LITE_APPS_CALLBACK_PATH,
  LITE_APPS_SIGNATURE_VERSION,
} from "@/lib/lite-agents/signing";
import { log } from "@/lib/logger";

const MAX_BODY_BYTES = 32 * 1024;

export async function POST(request: Request) {
  const verified = await verifyLiteInternalRequest(request, {
    callbackPath: LITE_APPS_CALLBACK_PATH,
    signatureVersion: LITE_APPS_SIGNATURE_VERSION,
    maxBodyBytes: MAX_BODY_BYTES,
    requireAgentId: true,
  });
  if (!verified.ok) return verified.response;

  const { ownerId, body } = verified;
  const action = body.action;

  try {
    if (action === "status") {
      const slugs = Array.isArray(body.slugs)
        ? body.slugs.filter((s): s is string => typeof s === "string").slice(0, 20)
        : undefined;
      return noStoreJson(await getLiteUserAppsStatus(ownerId, slugs), 200);
    }
    if (action === "search_tools") {
      const res = await searchLiteComposioTools(ownerId, body.query, body.toolkits);
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "execute_tool") {
      const res = await executeLiteComposioTool(ownerId, body.toolSlug, body.arguments);
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "connect_app") {
      const res = await requestLiteComposioConnectLink(ownerId, body.toolkitSlug);
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    return noStoreJson({ ok: false, error: "invalid_action" }, 400);
  } catch (error) {
    log.error("lite-apps bridge error", error, {
      source: "lite_apps_route",
      ownerId,
      action: typeof action === "string" ? action : "unknown",
    });
    return noStoreJson({ ok: false, error: "apps_bridge_failed" }, 500);
  }
}
