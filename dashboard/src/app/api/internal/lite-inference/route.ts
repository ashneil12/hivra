export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

import { noStoreJson, verifyLiteInternalRequest } from "@/lib/lite-agents/internal-auth";
import { runLiteManagedInference } from "@/lib/lite-agents/managed-inference";
import {
  LITE_INFERENCE_CALLBACK_PATH,
  LITE_INFERENCE_SIGNATURE_VERSION,
} from "@/lib/lite-agents/signing";

const MAX_BODY_BYTES = Math.floor(3.5 * 1024 * 1024);

export async function POST(request: Request) {
  const verified = await verifyLiteInternalRequest(request, {
    callbackPath: LITE_INFERENCE_CALLBACK_PATH,
    signatureVersion: LITE_INFERENCE_SIGNATURE_VERSION,
    maxBodyBytes: MAX_BODY_BYTES,
  });
  if (!verified.ok) return verified.response;

  const result = await runLiteManagedInference({
    userId: verified.ownerId,
    agentId: verified.agentId,
    messages: verified.body.messages,
    tools: verified.body.tools,
    toolChoice: verified.body.tool_choice,
    maxTokens: verified.body.max_tokens,
    ...(verified.body.temperature !== undefined ? { temperature: verified.body.temperature } : {}),
    ...(verified.body.provider !== undefined ? { provider: verified.body.provider } : {}),
    ...(verified.body.model !== undefined ? { model: verified.body.model } : {}),
  });
  return noStoreJson(result.body, result.status);
}
