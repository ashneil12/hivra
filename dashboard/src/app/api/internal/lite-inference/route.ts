export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

import { handleLiteInternalInferencePost } from "@/lib/lite-agents/internal-inference-route";
import {
  LITE_INFERENCE_CALLBACK_PATH,
  LITE_INFERENCE_SIGNATURE_VERSION,
} from "@/lib/lite-agents/signing";

export async function POST(request: Request) {
  return handleLiteInternalInferencePost(request, {
    callbackPath: LITE_INFERENCE_CALLBACK_PATH,
    signatureVersion: LITE_INFERENCE_SIGNATURE_VERSION,
  });
}
