import "server-only";

import { noStoreJson, verifyLiteInternalRequest } from "@/lib/lite-agents/internal-auth";
import { log } from "@/lib/logger";
import { runLiteManagedInference } from "@/lib/lite-agents/managed-inference";

const MAX_BODY_BYTES = Math.floor(3.5 * 1024 * 1024);

export async function handleLiteInternalInferencePost(
  request: Request,
  options: {
    callbackPath: string;
    signatureVersion: string;
  },
): Promise<Response> {
  const verified = await verifyLiteInternalRequest(request, {
    callbackPath: options.callbackPath,
    signatureVersion: options.signatureVersion,
    maxBodyBytes: MAX_BODY_BYTES,
  });
  if (!verified.ok) return verified.response;

  const baseInput = {
    userId: verified.ownerId,
    agentId: verified.agentId,
    messages: verified.body.messages,
    tools: verified.body.tools,
    toolChoice: verified.body.tool_choice,
    maxTokens: verified.body.max_tokens,
    ...(verified.body.temperature !== undefined ? { temperature: verified.body.temperature } : {}),
    ...(verified.body.provider !== undefined ? { provider: verified.body.provider } : {}),
    ...(verified.body.model !== undefined ? { model: verified.body.model } : {}),
  };

  const wantsStream =
    verified.body.stream === true ||
    (request.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");

  if (!wantsStream) {
    const result = await runLiteManagedInference(baseInput);
    return noStoreJson(result.body, result.status);
  }

  const encoder = new TextEncoder();
  const abortController = new AbortController();
  const abort = () => {
    if (!abortController.signal.aborted) abortController.abort();
  };
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });

  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: string, data: unknown) => {
        if (closed || abortController.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
          abort();
        }
      };

      try {
        const result = await runLiteManagedInference({
          ...baseInput,
          onDelta: (delta) => emit("delta", { delta }),
          signal: abortController.signal,
        });
        if (result.ok) {
          emit("done", result.body);
        } else {
          emit("error", { status: result.status, ...result.body });
        }
      } catch (error) {
        if (!abortController.signal.aborted) {
          log.error("Lite internal inference stream threw unexpectedly", error, {
            source: "lite_internal_inference",
            userId: verified.ownerId,
          });
        }
        emit("error", { status: 502, error: "managed_reply_failed" });
      } finally {
        request.signal.removeEventListener("abort", abort);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
        }
      }
    },
    cancel() {
      closed = true;
      abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
