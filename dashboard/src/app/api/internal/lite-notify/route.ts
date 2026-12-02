export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

import { noStoreJson, verifyLiteInternalRequest } from "@/lib/lite-agents/internal-auth";
import {
  LITE_NOTIFY_CALLBACK_PATH,
  LITE_NOTIFY_SIGNATURE_VERSION,
} from "@/lib/lite-agents/signing";
import { log } from "@/lib/logger";
import { sendWebPushToUser } from "@/lib/push/web-push";

const MAX_BODY_BYTES = 16 * 1024;

export async function POST(request: Request) {
  const verified = await verifyLiteInternalRequest(request, {
    callbackPath: LITE_NOTIFY_CALLBACK_PATH,
    signatureVersion: LITE_NOTIFY_SIGNATURE_VERSION,
    maxBodyBytes: MAX_BODY_BYTES,
    requireAgentId: true,
  });
  if (!verified.ok) return verified.response;

  const rawTitle = typeof verified.body.title === "string" ? verified.body.title.trim() : "";
  const rawBody = typeof verified.body.body === "string" ? verified.body.body.trim() : "";
  const rawTag = typeof verified.body.tag === "string" ? verified.body.tag.trim() : "";
  if (!rawTitle) {
    return noStoreJson({ error: "invalid_notification" }, 400);
  }

  try {
    const summary = await sendWebPushToUser({
      userId: verified.ownerId,
      title: rawTitle.slice(0, 120),
      body: rawBody ? rawBody.slice(0, 280) : undefined,
      url: "/dashboard/free-agent",
      tag: rawTag ? rawTag.slice(0, 80) : `lite-agent-${verified.agentId}`,
      data: { agentId: verified.agentId, kind: "lite_checkin" },
    });
    return noStoreJson({ ok: true, summary }, 200);
  } catch (error) {
    log.warn("lite agent push notification failed", {
      source: "lite_notify",
      userId: verified.ownerId,
      agentId: verified.agentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return noStoreJson({ error: "notify_failed" }, 502);
  }
}
