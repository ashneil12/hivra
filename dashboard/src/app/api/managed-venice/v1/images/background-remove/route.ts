import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { apiError } from "@/lib/api-response";
import { log } from "@/lib/logger";
import { verifyManagedVeniceProxyKey } from "@/lib/venice/proxy-keys";
import { resolveManagedVeniceUpstreamKey } from "@/lib/venice/upstream-keys";
import { holdManagedVeniceMediaSpend, sendManagedVeniceMediaRequest } from "@/lib/venice/media-spend-gate";
import { readBearerKey } from "@/lib/venice/proxy-bearer";

// SCRIPTURE_ANCHOR: venice-bg-remove | Psalm 51:7 | Verse: Wash me, and I shall be whiter than snow.
const VENICE_BG_REMOVE_URL = "https://api.venice.ai/api/v1/image/background-remove";
const ENDPOINT_LABEL = "/api/v1/image/background-remove";

export async function POST(req: NextRequest) {
  const plaintextKey = readBearerKey(req);
  if (!plaintextKey) return apiError("Unauthorized", 401);

  const verifiedKey = await verifyManagedVeniceProxyKey({ plaintextKey });
  if (!verifiedKey) return apiError("Unauthorized", 401);

  const serverKey = resolveManagedVeniceUpstreamKey({
    proxyKeyId: verifiedKey.id,
    endpoint: "/api/v1/image/background-remove",
  })?.key;
  if (!serverKey) {
    return apiError("Managed Venice is not configured.", 503, {
      failureType: "managed_venice_server_key_missing",
    });
  }

  const referenceId = randomUUID();
  // Venice accepts either JSON `{ image_url }` or multipart with `image`.
  // Pass either through to upstream verbatim.
  const contentTypeIn = req.headers.get("content-type") || "";
  const isMultipart = contentTypeIn.toLowerCase().includes("multipart/form-data");
  const isJson = contentTypeIn.toLowerCase().includes("application/json");
  let upstreamBody: string | FormData;
  if (isJson) {
    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf8") > 20 * 1024 * 1024) {
      return apiError("Request body too large.", 413);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return apiError("Invalid JSON body.", 400);
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return apiError("Request body must be a JSON object.", 400);
    }
    upstreamBody = JSON.stringify(parsedJson);
  } else if (isMultipart) {
    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return apiError("Invalid multipart/form-data payload.", 400);
    }
    if (!formData.get("image")) {
      return apiError("image is required.", 400);
    }
    upstreamBody = formData;
  } else {
    return apiError("Expected application/json or multipart/form-data.", 415);
  }

  const gate = await holdManagedVeniceMediaSpend({
    key: verifiedKey,
    operation: {
      endpoint: ENDPOINT_LABEL,
      model: "venice-bg-remover",
      metadata: { inputShape: isJson ? "json" : "multipart" },
    },
    referenceId,
    source: "managed-venice-bg-remove",
  });
  if (!gate.ok) return gate.response;

  const sent = await sendManagedVeniceMediaRequest({
    hold: gate.hold,
    mode: "stream",
    fetchFailureType: "managed_venice_bg_remove_upstream_fetch_failed",
    send: () =>
      fetch(VENICE_BG_REMOVE_URL, {
        method: "POST",
        headers: isJson
          ? { Authorization: `Bearer ${serverKey}`, "Content-Type": "application/json" }
          : { Authorization: `Bearer ${serverKey}` },
        body: upstreamBody,
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      }),
  });
  if (!sent.ok) return sent.response;

  if (!sent.upstream.ok) {
    log.warn("Managed Venice upstream returned non-2xx", {
      source: "managed-venice-bg-remove",
      route: ENDPOINT_LABEL,
      method: "POST",
      failureType: "managed_venice_bg_remove_upstream_non_2xx",
      upstreamStatus: sent.upstream.status,
      userId: verifiedKey.userId,
      proxyKeyId: verifiedKey.id,
      model: "venice-bg-remover",
    });
  }

  const contentType = sent.upstream.headers.get("content-type") || "image/png";
  return new Response(sent.upstream.body, {
    status: sent.upstream.status,
    headers: { "Content-Type": contentType },
  });
}
