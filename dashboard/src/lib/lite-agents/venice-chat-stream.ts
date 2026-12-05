import "server-only";

import { VENICE_CHAT_COMPLETIONS_URL } from "@/lib/venice/proxy-chat-core";
import { createManagedVeniceOutputMeter } from "@/lib/venice/stream-output-meter";

const UPSTREAM_TIMEOUT_MS = 55_000;
const MAX_SSE_LINE_CHARS = 512 * 1024;
const MAX_SSE_STREAM_BYTES = 4 * 1024 * 1024;

export type VeniceChatResult =
  | {
      ok: true;
      choices: unknown[];
      model: string;
      usage?: Record<string, unknown>;
      aborted?: boolean;
      observedOutputTokens?: number;
    }
  | { ok: false; status: number };

interface VeniceStreamToolCallAcc {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

function combineTimeoutSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([timer, external]) : timer;
}

export async function fetchVeniceChat(
  fetchFn: typeof fetch,
  upstreamKey: string,
  payload: Record<string, unknown>,
  options?: { onDelta?: (delta: string) => void; signal?: AbortSignal },
): Promise<VeniceChatResult> {
  if (options?.signal?.aborted) {
    return { ok: false, status: 499 };
  }
  const streaming = typeof options?.onDelta === "function";
  const requestPayload = streaming
    ? {
        ...payload,
        stream: true,
        stream_options: { include_usage: true },
      }
    : payload;

  const response = await fetchFn(VENICE_CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${upstreamKey}`,
      "content-type": "application/json",
      ...(streaming ? { accept: "text/event-stream" } : {}),
    },
    body: JSON.stringify(requestPayload),
    signal: combineTimeoutSignal(UPSTREAM_TIMEOUT_MS, options?.signal),
  });
  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!streaming || contentType.includes("application/json") || !response.body) {
    const parsed = (await response.json().catch(() => null)) as {
      model?: unknown;
      choices?: unknown;
      usage?: unknown;
    } | null;
    if (!parsed || !Array.isArray(parsed.choices) || parsed.choices.length === 0) {
      return { ok: false, status: 502 };
    }
    const meter = createManagedVeniceOutputMeter();
    meter.observeChatChunk(parsed);
    const firstMsg = (parsed.choices[0] as { message?: { content?: unknown; tool_calls?: unknown } } | undefined)
      ?.message;
    if (
      streaming &&
      typeof firstMsg?.content === "string" &&
      firstMsg.content &&
      (!Array.isArray(firstMsg.tool_calls) || firstMsg.tool_calls.length === 0) &&
      !options?.signal?.aborted
    ) {
      options?.onDelta?.(firstMsg.content);
    }
    return {
      ok: true,
      choices: parsed.choices,
      model:
        typeof parsed.model === "string" && parsed.model.trim()
          ? parsed.model.trim()
          : String(payload.model),
      usage:
        parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
          ? (parsed.usage as Record<string, unknown>)
          : undefined,
      observedOutputTokens: meter.outputTokens(),
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const meter = createManagedVeniceOutputMeter();
  let lineBuffer = "";
  let dataLines: string[] = [];
  let dataChars = 0;
  let totalBytes = 0;
  let resolvedModel = String(payload.model);
  let content = "";
  let usage: Record<string, unknown> | undefined;
  let sawDone = false;
  let sawFinishReason = false;
  let sawUpstreamError = false;
  let overflowed = false;
  const toolCallsByIndex = new Map<number, VeniceStreamToolCallAcc>();

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const dataStr = dataLines.join("\n").trim();
    dataLines = [];
    dataChars = 0;
    if (!dataStr) return;
    if (dataStr === "[DONE]") {
      sawDone = true;
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(dataStr);
      if (!json || typeof json !== "object" || Array.isArray(json)) return;
      parsed = json as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.error) {
      sawUpstreamError = true;
      return;
    }
    meter.observeChatChunk(parsed);

    if (typeof parsed.model === "string" && parsed.model.trim()) {
      resolvedModel = parsed.model.trim();
    }
    if (parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)) {
      usage = parsed.usage as Record<string, unknown>;
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    if (!first || typeof first !== "object") return;
    if (typeof first.finish_reason === "string" && first.finish_reason) {
      sawFinishReason = true;
    }
    const delta =
      first.delta && typeof first.delta === "object"
        ? (first.delta as Record<string, unknown>)
        : null;
    if (!delta) return;

    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      if (!options?.signal?.aborted) {
        options?.onDelta?.(delta.content);
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls) {
        if (!rawTc || typeof rawTc !== "object") continue;
        const tc = rawTc as {
          index?: unknown;
          id?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        };
        const idx =
          typeof tc.index === "number" && Number.isInteger(tc.index) && tc.index >= 0
            ? tc.index
            : toolCallsByIndex.size;
        let acc = toolCallsByIndex.get(idx);
        if (!acc) {
          acc = {
            id: typeof tc.id === "string" && tc.id ? tc.id : `call_${idx + 1}`,
            type: "function",
            function: { name: "", arguments: "" },
          };
          toolCallsByIndex.set(idx, acc);
        } else if (typeof tc.id === "string" && tc.id) {
          acc.id = tc.id;
        }
        if (typeof tc.function?.name === "string" && tc.function.name) {
          acc.function.name += tc.function.name;
        }
        if (typeof tc.function?.arguments === "string" && tc.function.arguments) {
          acc.function.arguments += tc.function.arguments;
        }
      }
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushEvent();
    } else if (line.startsWith("data:")) {
      const payloadPart = line.slice(5).trimStart();
      dataChars += payloadPart.length;
      if (dataChars > MAX_SSE_LINE_CHARS) {
        overflowed = true;
        return;
      }
      dataLines.push(payloadPart);
    }
  };

  let abortedOrFailed = false;
  try {
    for (;;) {
      if (options?.signal?.aborted) {
        abortedOrFailed = true;
        await reader.cancel().catch(() => {});
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_SSE_STREAM_BYTES) {
        overflowed = true;
        abortedOrFailed = true;
        await reader.cancel().catch(() => {});
        break;
      }
      lineBuffer += decoder.decode(value, { stream: true });
      if (lineBuffer.length > MAX_SSE_LINE_CHARS && !lineBuffer.includes("\n")) {
        overflowed = true;
        abortedOrFailed = true;
        await reader.cancel().catch(() => {});
        break;
      }
      let nl = lineBuffer.indexOf("\n");
      while (nl !== -1) {
        processLine(lineBuffer.slice(0, nl));
        if (overflowed || sawUpstreamError) break;
        lineBuffer = lineBuffer.slice(nl + 1);
        nl = lineBuffer.indexOf("\n");
      }
      if (overflowed || sawUpstreamError) {
        abortedOrFailed = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!abortedOrFailed) {
      const tail = decoder.decode();
      if (tail) lineBuffer += tail;
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      flushEvent();
    }
  } catch {
    abortedOrFailed = true;
  } finally {
    reader.releaseLock();
  }

  const toolCalls = Array.from(toolCallsByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc)
    .filter((tc) => tc.function.name.length > 0);
  const observedOutputTokens = meter.outputTokens();
  const completedCleanly =
    !abortedOrFailed && !sawUpstreamError && !overflowed && (sawDone || sawFinishReason);

  // Venice already returned HTTP 200 OK and ingested the prompt (plus any observed output).
  // Mark aborted so caller settles observed/input cost instead of refunding 100% for free.
  if (!completedCleanly) {
    return {
      ok: true,
      aborted: true,
      observedOutputTokens,
      model: resolvedModel,
      choices: [{ message: { role: "assistant", content: content || null } }],
      ...(usage ? { usage } : {}),
    };
  }

  if (!content && toolCalls.length === 0) {
    return {
      ok: true,
      aborted: true,
      observedOutputTokens,
      model: resolvedModel,
      choices: [{ message: { role: "assistant", content: null } }],
      ...(usage ? { usage } : {}),
    };
  }

  return {
    ok: true,
    model: resolvedModel,
    choices: [
      {
        message: {
          role: "assistant",
          content: content || null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    ...(usage ? { usage } : {}),
    observedOutputTokens,
  };
}
