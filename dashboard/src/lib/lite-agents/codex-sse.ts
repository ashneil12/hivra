import "server-only";

export const MAX_CODEX_SSE_LINE_CHARS = 512 * 1024;
export const MAX_CODEX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface ParsedCodexToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ParsedCodexResponse {
  ok: true;
  model: string;
  content: string | null;
  toolCalls: ParsedCodexToolCall[];
  usage?: Record<string, unknown>;
}

function extractItemsFromResponseObject(
  resp: Record<string, unknown>,
  fallbackModel: string,
): {
  model: string;
  texts: string[];
  toolCalls: ParsedCodexToolCall[];
  usage?: Record<string, unknown>;
} {
  const model =
    typeof resp.model === "string" && resp.model.trim() ? resp.model.trim() : fallbackModel;
  const texts: string[] = [];
  const toolCalls: ParsedCodexToolCall[] = [];
  if (Array.isArray(resp.output)) {
    for (const rawItem of resp.output) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (!part || typeof part !== "object") continue;
          const p = part as Record<string, unknown>;
          if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
            texts.push(p.text);
          }
        }
      } else if (item.type === "function_call") {
        const callId =
          typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : typeof item.id === "string" && item.id
              ? item.id
              : `call_${toolCalls.length + 1}`;
        const name = typeof item.name === "string" ? item.name : "";
        const args = typeof item.arguments === "string" ? item.arguments : "{}";
        if (name) {
          toolCalls.push({
            id: callId,
            type: "function",
            function: { name, arguments: args },
          });
        }
      }
    }
  }

  let usage: Record<string, unknown> | undefined;
  if (resp.usage && typeof resp.usage === "object" && !Array.isArray(resp.usage)) {
    const u = resp.usage as Record<string, unknown>;
    const promptTokens = typeof u.input_tokens === "number" ? u.input_tokens : u.prompt_tokens;
    const completionTokens =
      typeof u.output_tokens === "number" ? u.output_tokens : u.completion_tokens;
    const rawDetails = u.input_tokens_details ?? u.prompt_tokens_details;
    const inputDetails =
      rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
        ? (rawDetails as Record<string, unknown>)
        : null;
    const cachedTokens =
      inputDetails && typeof inputDetails.cached_tokens === "number" && inputDetails.cached_tokens >= 0
        ? inputDetails.cached_tokens
        : null;
    usage = {
      ...(typeof promptTokens === "number" ? { prompt_tokens: promptTokens } : {}),
      ...(typeof completionTokens === "number" ? { completion_tokens: completionTokens } : {}),
      ...(typeof u.total_tokens === "number" ? { total_tokens: u.total_tokens } : {}),
      ...(cachedTokens !== null ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
    };
  }

  return { model, texts, toolCalls, usage };
}

function createCodexSseParser(
  fallbackModel: string,
  onDelta?: (delta: string) => void,
) {
  let deltaText = "";
  const seenCallIds = new Set<string>();
  const streamedToolCalls: ParsedCodexToolCall[] = [];
  let completedResp: Record<string, unknown> | null = null;
  let failed = false;
  let overflowed = false;
  let lineBuffer = "";
  let dataLines: string[] = [];
  let dataChars = 0;

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const dataStr = dataLines.join("\n").trim();
    dataLines = [];
    dataChars = 0;
    if (!dataStr || dataStr === "[DONE]") return;
    let evt: Record<string, unknown>;
    try {
      const parsed = JSON.parse(dataStr);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      evt = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof evt.type === "string" ? evt.type : "";
    if (type === "response.failed" || type === "response.incomplete" || type === "error") {
      failed = true;
      return;
    }
    if (
      (type === "response.output_text.delta" || type === "response.text.delta") &&
      typeof evt.delta === "string"
    ) {
      deltaText += evt.delta;
      if (evt.delta) onDelta?.(evt.delta);
      return;
    }
    if (type === "response.output_item.done" && evt.item && typeof evt.item === "object") {
      const item = evt.item as Record<string, unknown>;
      if (item.type === "function_call") {
        const callId =
          typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : typeof item.id === "string" && item.id
              ? item.id
              : `call_${streamedToolCalls.length + 1}`;
        const name = typeof item.name === "string" ? item.name : "";
        const args = typeof item.arguments === "string" ? item.arguments : "{}";
        if (name && !seenCallIds.has(callId)) {
          seenCallIds.add(callId);
          streamedToolCalls.push({
            id: callId,
            type: "function",
            function: { name, arguments: args },
          });
        }
      }
      return;
    }
    if (
      (type === "response.completed" || type === "response.done") &&
      evt.response &&
      typeof evt.response === "object"
    ) {
      completedResp = evt.response as Record<string, unknown>;
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushEvent();
    } else if (line.startsWith("data:")) {
      const payload = line.slice(5).trimStart();
      dataChars += payload.length;
      if (dataChars > MAX_CODEX_SSE_LINE_CHARS) {
        overflowed = true;
        return;
      }
      dataLines.push(payload);
    }
  };

  return {
    get overflowed() {
      return overflowed;
    },
    feed(chunk: string) {
      if (overflowed) return;
      lineBuffer += chunk;
      if (lineBuffer.length > MAX_CODEX_SSE_LINE_CHARS && !lineBuffer.includes("\n")) {
        overflowed = true;
        return;
      }
      let nl = lineBuffer.indexOf("\n");
      while (nl !== -1) {
        processLine(lineBuffer.slice(0, nl));
        if (overflowed) return;
        lineBuffer = lineBuffer.slice(nl + 1);
        nl = lineBuffer.indexOf("\n");
      }
    },
    finish(): ParsedCodexResponse | { ok: false; error: string } {
      if (overflowed) return { ok: false, error: "response_too_large" };
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      flushEvent();
      if (overflowed) return { ok: false, error: "response_too_large" };

      if (failed) {
        return { ok: false, error: "codex_upstream_error" };
      }

      if (!completedResp) {
        return { ok: false, error: deltaText || streamedToolCalls.length > 0 ? "incomplete_stream" : "empty_stream" };
      }

      const completed = completedResp as Record<string, unknown>;
      if (completed.error || completed.status === "failed" || completed.status === "incomplete") {
        return { ok: false, error: "codex_upstream_error" };
      }
      const extracted = extractItemsFromResponseObject(completed, fallbackModel);
      const finalText = (extracted.texts.join("") || deltaText).trim();
      const finalTools =
        extracted.toolCalls.length > 0 ? extracted.toolCalls : streamedToolCalls;
      return {
        ok: true,
        model: extracted.model,
        content: finalText || null,
        toolCalls: finalTools,
        ...(extracted.usage ? { usage: extracted.usage } : {}),
      };
    },
  };
}

export function parseCodexResponsesBody(
  rawBody: string,
  contentType: string,
  fallbackModel: string,
): ParsedCodexResponse | { ok: false; error: string } {
  const trimmed = rawBody.trim();
  if (!trimmed) return { ok: false, error: "empty_response" };

  if (contentType.includes("application/json") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.error || parsed.status === "failed" || parsed.status === "incomplete") {
        return { ok: false, error: "codex_upstream_error" };
      }
      const extracted = extractItemsFromResponseObject(parsed, fallbackModel);
      const text = extracted.texts.join("").trim();
      return {
        ok: true,
        model: extracted.model,
        content: text || null,
        toolCalls: extracted.toolCalls,
        ...(extracted.usage ? { usage: extracted.usage } : {}),
      };
    } catch {
      return { ok: false, error: "invalid_json_response" };
    }
  }

  const parser = createCodexSseParser(fallbackModel);
  parser.feed(rawBody);
  return parser.finish();
}

export async function readBoundedText(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        if (total + value.byteLength > maxBytes) {
          const remaining = maxBytes - total;
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return { text: Buffer.concat(chunks).toString("utf8"), truncated };
  }
  const text = await res.text();
  return text.length > maxBytes
    ? { text: text.slice(0, maxBytes), truncated: true }
    : { text, truncated: false };
}

export async function readCodexResponsesStream(
  response: Response,
  fallbackModel: string,
  onDelta: (delta: string) => void,
  signal?: AbortSignal,
): Promise<ParsedCodexResponse | { ok: false; error: string }> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json") || !response.body) {
    const { text, truncated } = await readBoundedText(response, MAX_CODEX_RESPONSE_BYTES);
    if (truncated) return { ok: false, error: "response_too_large" };
    const parsed = parseCodexResponsesBody(text, contentType, fallbackModel);
    if (parsed.ok && parsed.content && parsed.toolCalls.length === 0 && !signal?.aborted) {
      onDelta(parsed.content);
    }
    return parsed;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = createCodexSseParser(fallbackModel, (delta) => {
    if (!signal?.aborted) onDelta(delta);
  });
  let totalBytes = 0;
  let sniffMode: "pending" | "sse" | "json" = "pending";
  let pendingBuf = "";
  let jsonBuf = "";

  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: "stream_aborted" };
      }
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch {
        return { ok: false, error: signal?.aborted ? "stream_aborted" : "codex_stream_error" };
      }
      if (next.done) break;
      const value = next.value;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_CODEX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: "response_too_large" };
      }
      const chunk = decoder.decode(value, { stream: true });
      if (sniffMode === "json") {
        jsonBuf += chunk;
        continue;
      }
      if (sniffMode === "pending") {
        pendingBuf += chunk;
        const trimmed = pendingBuf.trimStart();
        if (!trimmed) continue;
        if (trimmed.startsWith("{")) {
          sniffMode = "json";
          jsonBuf = pendingBuf;
          pendingBuf = "";
          continue;
        }
        sniffMode = "sse";
        parser.feed(pendingBuf);
        pendingBuf = "";
        if (parser.overflowed) {
          await reader.cancel().catch(() => {});
          return { ok: false, error: "response_too_large" };
        }
        continue;
      }
      parser.feed(chunk);
      if (parser.overflowed) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: "response_too_large" };
      }
    }
    const tail = decoder.decode();
    if (sniffMode === "json") {
      const parsed = parseCodexResponsesBody(jsonBuf + tail, "application/json", fallbackModel);
      if (parsed.ok && parsed.content && parsed.toolCalls.length === 0 && !signal?.aborted) {
        onDelta(parsed.content);
      }
      return parsed;
    }
    if (sniffMode === "pending") {
      const combined = pendingBuf + tail;
      if (!combined.trim()) return { ok: false, error: "empty_response" };
      return parseCodexResponsesBody(combined, contentType, fallbackModel);
    }
    if (tail) parser.feed(tail);
    return parser.finish();
  } finally {
    reader.releaseLock();
  }
}
