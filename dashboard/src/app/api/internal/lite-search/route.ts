export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

import { noStoreJson, verifyLiteInternalRequest } from "@/lib/lite-agents/internal-auth";
import { runLiteManagedSearch } from "@/lib/lite-agents/managed-search";
import {
  LITE_SEARCH_CALLBACK_PATH,
  LITE_SEARCH_SIGNATURE_VERSION,
} from "@/lib/lite-agents/signing";

const MAX_BODY_BYTES = 16 * 1024;

export async function POST(request: Request) {
  const verified = await verifyLiteInternalRequest(request, {
    callbackPath: LITE_SEARCH_CALLBACK_PATH,
    signatureVersion: LITE_SEARCH_SIGNATURE_VERSION,
    maxBodyBytes: MAX_BODY_BYTES,
  });
  if (!verified.ok) return verified.response;

  const result = await runLiteManagedSearch({
    userId: verified.ownerId,
    agentId: verified.agentId,
    query: verified.body.query,
    limit: verified.body.limit,
    searchProvider: verified.body.search_provider,
  });
  return noStoreJson(result.body, result.status);
}
