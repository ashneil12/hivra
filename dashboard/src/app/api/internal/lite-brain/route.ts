export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { handleLiteBrainBridgeCall } from "@/lib/agent-network/lite-brain-bridge";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { noStoreJson, verifyLiteInternalRequest } from "@/lib/lite-agents/internal-auth";
import {
  LITE_BRAIN_CALLBACK_PATH,
  LITE_BRAIN_SIGNATURE_VERSION,
} from "@/lib/lite-agents/signing";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";

const MAX_BODY_BYTES = 32 * 1024;

export async function POST(request: Request) {
  if (!supabaseAdmin) return noStoreJson({ error: "database_unavailable" }, 503);

  const verified = await verifyLiteInternalRequest(request, {
    callbackPath: LITE_BRAIN_CALLBACK_PATH,
    signatureVersion: LITE_BRAIN_SIGNATURE_VERSION,
    maxBodyBytes: MAX_BODY_BYTES,
    requireAgentId: true,
  });
  if (!verified.ok) return verified.response;

  const rpcBody = "rpc" in verified.body ? verified.body.rpc : verified.body;

  try {
    const result = await handleLiteBrainBridgeCall(supabaseAdmin, {
      ownerUserId: verified.ownerId,
      agentId: verified.agentId!,
      rpcBody,
    });
    return noStoreJson(result, 200);
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return noStoreJson({ error: err.message }, err.status);
    }
    log.error("lite brain bridge failed", err, {
      source: "lite_brain_bridge",
      userId: verified.ownerId,
      agentId: verified.agentId,
    });
    return noStoreJson({ error: "internal_error" }, 500);
  }
}
