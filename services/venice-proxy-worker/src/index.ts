/**
 * Managed-Venice chat proxy — Cloudflare Worker.
 *
 * Off-loads the LLM streaming byte-pump from Vercel Fluid functions (which bill
 * 2 GB provisioned memory + active CPU + fast-origin-transfer for the ENTIRE
 * duration of every completion, fleet-wide) onto cheap Workers egress. ALL
 * wallet/billing logic stays on Vercel via two short calls:
 *
 *   1. POST {VERCEL_BASE_URL}/api/managed-venice/internal/authorize
 *        -> verify proxy key, reserve wallet funds, resolve upstream Venice key
 *   2. (Worker holds the long-lived stream itself, straight from Venice)
 *   3. POST {VERCEL_BASE_URL}/api/managed-venice/internal/settle
 *        -> capture actual usage against the reservation (or release on failure)
 *
 * The Worker chooses each hold's reference before authorizing, so it can
 * release the hold after ANY failure that follows authorize, even a lost
 * authorize response. Settle and release calls are retried until Vercel
 * answers 2xx: a hold nobody settles is charged an estimate a day later, and a
 * refused request must never be. When the box disconnects mid-stream the
 * Worker stops forwarding but keeps reading Venice to its usage frame (within
 * DRAIN_AFTER_DISCONNECT_MS), so the exact usage is charged, hidden reasoning
 * included. A stream that ends without a usage frame is settled with the
 * output that was read, counted as it streamed. Everything after the hold is
 * made runs under waitUntil, so a box that disconnects cannot cut the Worker
 * off before the hold is settled.
 *
 * Only POST /v1/chat/completions is intercepted. Every other /v1/* path
 * (embeddings, images, models, audio, augment, ...) is transparently reverse-
 * proxied back to Vercel — those are short request/response calls and cheap to
 * leave where they are. See docs/PRODUCT-ARCHITECTURE.md.
 */

export interface Env {
  /** Base URL of the dashboard/control-plane on Vercel, no trailing slash. */
  VERCEL_BASE_URL: string;
  /** Shared secret for /api/managed-venice/internal/* (set via wrangler secret). */
  MANAGED_VENICE_INTERNAL_SECRET: string;
}

const INTERNAL_SECRET_HEADER = "x-managed-venice-internal-secret";

interface AuthorizedChat {
  referenceId: string;
  upstreamKey: string;
  upstreamUrl: string;
  walletType: string;
  userId: string;
  proxyKeyId: string;
  model: string;
  /**
   * Output-cap fields to overwrite before forwarding. The wallet hold covers
   * the request only as patched (a lower max_tokens when the wallet cannot
   * cover the model maximum), so it MUST be applied. Sent because this Worker
   * declares `acceptsBodyPatch: true`.
   */
  bodyPatch?: Record<string, unknown>;
}

const OUTPUT_CAP_FIELDS = ["max_completion_tokens", "max_tokens", "max_output_tokens"] as const;

/** Mirror of the dashboard's bodyPatch contract: only positive-integer output caps. */
function applyBodyPatch(
  body: Record<string, unknown>,
  patch: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!patch || typeof patch !== "object") return body;
  const patched = { ...body };
  for (const field of OUTPUT_CAP_FIELDS) {
    const value = patch[field];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      patched[field] = value;
    }
  }
  return patched;
}

function jsonError(status: number, message: string, code: string, type = "server_error") {
  return new Response(
    JSON.stringify({ error: { message, type, param: null, code } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

function readBearer(request: Request): string | null {
  const header = request.headers.get("authorization")?.trim() || "";
  if (!header.toLowerCase().startsWith("bearer ")) return null;
  return header.slice(7).trim() || null;
}

function safeJsonParse(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// Mirror of dashboard/src/lib/venice/stream-output-meter.ts (chat parts):
// keep in lockstep. Estimates the output tokens read as the larger of the
// frames that carried text and a floor for batched frames: a token per 4
// ASCII characters plus a token per other character.
const OBSERVED_OUTPUT_ASCII_CHARS_PER_TOKEN = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// The floor's weight of a text, in quarter tokens: 1 per ASCII character, 4
// (a whole token) per other character.
function quarterTokens(text: string): number {
  let units = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      units += 1;
      continue;
    }
    units += OBSERVED_OUTPUT_ASCII_CHARS_PER_TOKEN;
    // A surrogate pair is one character.
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) index += 1;
  }
  return units;
}

function textQuarterTokensOf(value: unknown): number {
  if (typeof value === "string") return value ? quarterTokens(value) : 0;
  if (Array.isArray(value)) {
    let total = 0;
    for (let i = 0; i < value.length; i += 1) total += textQuarterTokensOf(value[i]);
    return total;
  }
  if (isRecord(value) && typeof value.text === "string") {
    return value.text ? quarterTokens(value.text) : 0;
  }
  return 0;
}

function chatChoiceQuarterTokens(part: unknown): number {
  if (!isRecord(part)) return 0;
  let total =
    textQuarterTokensOf(part.content) +
    textQuarterTokensOf(part.reasoning_content) +
    textQuarterTokensOf(part.reasoning) +
    textQuarterTokensOf(part.refusal);
  if (Array.isArray(part.tool_calls)) {
    for (let i = 0; i < part.tool_calls.length; i += 1) {
      const call = part.tool_calls[i];
      if (!isRecord(call) || !isRecord(call.function)) continue;
      total += textQuarterTokensOf(call.function.name) + textQuarterTokensOf(call.function.arguments);
    }
  }
  if (isRecord(part.function_call)) {
    total += textQuarterTokensOf(part.function_call.name) + textQuarterTokensOf(part.function_call.arguments);
  }
  return total;
}

function createOutputMeter() {
  let textFrames = 0;
  let textQuarterTokens = 0;
  const observeChatChunk = (chunk: unknown) => {
    if (!isRecord(chunk) || !Array.isArray(chunk.choices)) return;
    for (const choice of chunk.choices) {
      if (!isRecord(choice)) continue;
      const units = chatChoiceQuarterTokens(choice.delta) + chatChoiceQuarterTokens(choice.message);
      if (units <= 0) continue;
      textFrames += 1;
      textQuarterTokens += units;
    }
  };
  return {
    observeChatChunk,
    /** Parses one SSE frame once, metering output and returning usage + surcharge evidence. */
    observeChatSseFrame(frame: string): { usage: unknown; surchargeEvidence: SurchargeEvidence } {
      let usage: unknown = null;
      let surchargeEvidence = NO_SURCHARGE_EVIDENCE;
      for (const line of frame.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue; // non-JSON keep-alive / comment frame
        }
        observeChatChunk(parsed);
        if (isRecord(parsed)) {
          if (parsed.usage) usage = parsed.usage;
          if (parsed.cost !== undefined || parsed.venice_parameters !== undefined) {
            surchargeEvidence = mergeSurchargeEvidence(surchargeEvidence, readSurchargeEvidence(parsed));
          }
        }
      }
      return { usage, surchargeEvidence };
    },
    observeUnparsedText(text: string) {
      if (text) textQuarterTokens += quarterTokens(text);
    },
    outputTokens(): number {
      return Math.max(textFrames, Math.ceil(textQuarterTokens / OBSERVED_OUTPUT_ASCII_CHARS_PER_TOKEN));
    },
  };
}

interface SurchargeEvidence {
  veniceCostMicroUsd: number | null;
  webSearchCitations: number | null;
}

const NO_SURCHARGE_EVIDENCE: SurchargeEvidence = { veniceCostMicroUsd: null, webSearchCitations: null };

/**
 * Mirror of dashboard readSurchargeEvidence (lib/venice/chat-surcharges.ts),
 * keep in lockstep: Venice's per-request `cost` (usd + diem) and the web
 * search citation count, so settle can charge web search / scraping / X search
 * from Venice's own figure. Without it settle charges the published rates
 * from the plan held on the reservation.
 */
function readSurchargeEvidence(payload: unknown): SurchargeEvidence {
  if (!isRecord(payload)) return NO_SURCHARGE_EVIDENCE;
  const cost = payload.cost;
  let veniceCostMicroUsd: number | null = null;
  if (isRecord(cost) && (cost.usd !== undefined || cost.diem !== undefined)) {
    const usd = cost.usd ?? 0;
    const diem = cost.diem ?? 0;
    if (
      typeof usd === "number" &&
      typeof diem === "number" &&
      Number.isFinite(usd) &&
      Number.isFinite(diem) &&
      usd >= 0 &&
      diem >= 0
    ) {
      veniceCostMicroUsd = Math.round((usd + diem) * 1_000_000);
    }
  }
  const citations = isRecord(payload.venice_parameters) ? payload.venice_parameters.web_search_citations : undefined;
  return { veniceCostMicroUsd, webSearchCitations: Array.isArray(citations) ? citations.length : null };
}

function mergeSurchargeEvidence(seen: SurchargeEvidence, next: SurchargeEvidence): SurchargeEvidence {
  return {
    veniceCostMicroUsd: next.veniceCostMicroUsd ?? seen.veniceCostMicroUsd,
    webSearchCitations:
      seen.webSearchCitations === null && next.webSearchCitations === null
        ? null
        : Math.max(seen.webSearchCitations ?? 0, next.webSearchCitations ?? 0),
  };
}

const SETTLE_ATTEMPTS = 5;
const SETTLE_RETRY_BASE_MS = 250;
const SETTLE_ATTEMPT_TIMEOUT_MS = 5_000;
const AUTHORIZE_TIMEOUT_MS = 15_000;
const MAX_CHAT_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SSE_BUFFER_CHARS = 512 * 1024;

/**
 * How long the Worker keeps reading Venice after the box disconnects, waiting
 * for the usage frame. Cloudflare keeps a Worker alive for 30 s of waitUntil
 * work after its client leaves; this leaves the rest for the settle call and
 * its retries.
 */
const DRAIN_AFTER_DISCONNECT_MS = 20_000;

/**
 * POST to /internal/settle until it answers 2xx (at most SETTLE_ATTEMPTS
 * tries, backing off from SETTLE_RETRY_BASE_MS). Settle and release are both
 * safe to repeat: a hold that is already settled is never charged or released
 * again. A 4xx other than 408/429 is a request the route will never accept,
 * so it is not retried.
 */
async function callSettle(env: Env, payload: Record<string, unknown>): Promise<boolean> {
  for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetch(`${env.VERCEL_BASE_URL}/api/managed-venice/internal/settle`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_SECRET_HEADER]: env.MANAGED_VENICE_INTERNAL_SECRET,
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: AbortSignal.timeout(SETTLE_ATTEMPT_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) return true;
      if (res.status < 500 && res.status !== 408 && res.status !== 429) {
        console.error("managed-venice settle call rejected", res.status, String(payload.outcome));
        return false;
      }
      console.error("managed-venice settle call failed", res.status, `attempt ${attempt}`);
    } catch (err) {
      console.error("managed-venice settle call failed", String(err), `attempt ${attempt}`);
    }
    if (attempt < SETTLE_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_RETRY_BASE_MS * 2 ** (attempt - 1)));
    }
  }
  // Retries exhausted. The hold is left to the stale-hold sweep.
  console.error("managed-venice settle call gave up", String(payload.outcome), String(payload.referenceId));
  return false;
}

interface ProxiedChat {
  response: Response;
  /** Resolves once the request's hold is settled or released. */
  settled?: Promise<unknown>;
}

async function handleChatCompletions(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  // Everything after the hold is made, the wait for Venice's answer included,
  // runs under waitUntil, so a box that disconnects cannot cut the Worker off
  // before the hold is settled or released (#167 second review).
  let done!: () => void;
  ctx.waitUntil(new Promise<void>((resolve) => (done = resolve)));
  try {
    const { response, settled } = await proxyChatCompletion(request, env);
    if (settled) void settled.catch(() => undefined).finally(done);
    else done();
    return response;
  } catch (error) {
    done();
    throw error;
  }
}

async function proxyChatCompletion(request: Request, env: Env): Promise<ProxiedChat> {
  const plaintextKey = readBearer(request);
  const declaredLen = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLen) && declaredLen > MAX_CHAT_BODY_BYTES) {
    return { response: jsonError(413, "Request body too large.", "invalid_request_error", "invalid_request_error") };
  }

  let rawBody: unknown;
  try {
    const rawText = await request.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_CHAT_BODY_BYTES) {
      return { response: jsonError(413, "Request body too large.", "invalid_request_error", "invalid_request_error") };
    }
    rawBody = JSON.parse(rawText);
  } catch {
    return { response: jsonError(400, "Invalid JSON body.", "invalid_request_error", "invalid_request_error") };
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { response: jsonError(400, "Request body must be a JSON object.", "invalid_request_error", "invalid_request_error") };
  }
  if (!plaintextKey) {
    return { response: jsonError(401, "Missing API key.", "invalid_api_key", "authentication_error") };
  }
  const body = rawBody as Record<string, unknown>;

  // The hold's reference, chosen here so the hold can be released after any
  // failure below, even when the authorize response itself is lost.
  const referenceId = crypto.randomUUID();
  const releaseByReference = (cause: string) => callSettle(env, { outcome: "release", referenceId, cause });

  // 1. Authorize on Vercel (verify key + reserve funds + resolve upstream key).
  let authRes: Response;
  try {
    authRes = await fetch(`${env.VERCEL_BASE_URL}/api/managed-venice/internal/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_SECRET_HEADER]: env.MANAGED_VENICE_INTERNAL_SECRET,
      },
      // acceptsBodyPatch: this Worker forwards `{ ...body, ...bodyPatch }`, so
      // authorize may lower the output cap to what the wallet covers instead
      // of refusing the request outright.
      // clientAddress: the address Cloudflare saw, for the key-to-computer
      // binding. Set by Cloudflare's edge, so the caller cannot choose it.
      body: JSON.stringify({
        plaintextKey,
        body,
        referenceId,
        acceptsBodyPatch: true,
        clientAddress: request.headers.get("CF-Connecting-IP"),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(AUTHORIZE_TIMEOUT_MS),
    });
  } catch (err) {
    console.error("managed-venice authorize call failed", String(err));
    // Vercel may have reserved before the connection broke.
    return {
      response: jsonError(502, "Proxy authorization upstream failed.", "proxy_upstream_error"),
      settled: releaseByReference("authorize_unreachable"),
    };
  }

  // 403 == our shared-secret is wrong (Worker misconfig), NOT the box's key.
  // Don't relay it as a key/billing error — surface a generic 502.
  if (authRes.status === 403) {
    await authRes.body?.cancel().catch(() => undefined);
    console.error("managed-venice authorize rejected the internal secret (worker misconfigured)");
    return { response: jsonError(502, "Proxy authorization misconfigured.", "proxy_misconfigured") };
  }
  // A 5xx may follow a reservation (the function failed after reserving, or
  // the platform cut it off): release by reference and fail the request.
  if (authRes.status >= 500 || (authRes.status >= 300 && authRes.status < 400)) {
    await authRes.body?.cancel().catch(() => undefined);
    console.error("managed-venice authorize failed", authRes.status);
    return {
      response: jsonError(502, "Proxy authorization upstream failed.", "proxy_upstream_error"),
      settled: releaseByReference("authorize_failed"),
    };
  }
  // Any other non-2xx is a relay-able client error (401 bad key, 402 no balance,
  // 400 bad model) — forward to the box verbatim. Nothing was reserved.
  if (!authRes.ok) {
    const text = await authRes.text();
    return {
      response: new Response(text, {
        status: authRes.status,
        headers: {
          "Content-Type": authRes.headers.get("Content-Type") || "application/json",
        },
      }),
    };
  }

  let auth: AuthorizedChat;
  try {
    auth = (await authRes.json()) as AuthorizedChat;
    if (!auth || typeof auth.upstreamUrl !== "string" || typeof auth.upstreamKey !== "string") {
      throw new Error("authorize response is missing its upstream");
    }
    if (new URL(auth.upstreamUrl).protocol !== "https:") {
      throw new Error("authorize response upstreamUrl must use https");
    }
  } catch (err) {
    console.error("managed-venice authorize response unreadable", String(err));
    return {
      response: jsonError(502, "Proxy authorization upstream failed.", "proxy_upstream_error"),
      settled: releaseByReference("authorize_response_unreadable"),
    };
  }
  const streaming = body.stream === true;
  const cappedBody = applyBodyPatch(body, auth.bodyPatch);
  // An older control plane chooses its own reference and returns it.
  const holdReference = typeof auth.referenceId === "string" && auth.referenceId ? auth.referenceId : referenceId;
  const release = (cause: string, upstreamStatus: number | null = null) =>
    callSettle(env, {
      outcome: "release",
      userId: auth.userId,
      proxyKeyId: auth.proxyKeyId,
      referenceId: holdReference,
      cause,
      upstreamStatus,
    });
  const settle = (
    usage: unknown,
    upstreamStatus: number,
    cause: string,
    observedOutputTokens: number | null,
    evidence: SurchargeEvidence = NO_SURCHARGE_EVIDENCE
  ) =>
    callSettle(env, {
      outcome: "settle",
      userId: auth.userId,
      proxyKeyId: auth.proxyKeyId,
      walletType: auth.walletType,
      referenceId: holdReference,
      model: auth.model,
      upstreamStatus,
      usage,
      cause,
      // Only a usage-less response is charged by the output it delivered.
      ...(usage == null && observedOutputTokens !== null ? { observedOutputTokens } : {}),
      // Sent only when the response carried Venice's `cost` or citations. The
      // control plane uses it only for a hold made for web search / scraping /
      // X search, and ignores it otherwise.
      ...(evidence.veniceCostMicroUsd !== null || evidence.webSearchCitations !== null
        ? { surchargeEvidence: evidence }
        : {}),
    });

  const upstreamBody = streaming
    ? {
        ...cappedBody,
        stream_options: {
          ...((body.stream_options && typeof body.stream_options === "object"
            ? body.stream_options
            : {}) as Record<string, unknown>),
          include_usage: true,
        },
      }
    : cappedBody;

  // 2. Hold the long-lived connection to Venice from the edge.
  let upstream: Response;
  try {
    upstream = await fetch(auth.upstreamUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.upstreamKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(upstreamBody),
      redirect: "manual",
    });
  } catch (err) {
    console.error("managed-venice venice upstream fetch failed", String(err));
    // Answer the box now; the release retries run under waitUntil.
    return {
      response: jsonError(502, "Venice upstream request failed.", "venice_upstream_error"),
      settled: release("upstream_fetch_failed"),
    };
  }

  if (streaming) {
    if (!upstream.ok || !upstream.body) {
      // Upstream error before any billable stream — release the hold and relay
      // the error to the box so the agent can retry. Key stays live. The
      // release starts now and is awaited under waitUntil, not before the reply.
      const settled = release(upstream.ok ? "stream_missing_body" : "upstream_non_2xx", upstream.status);
      const text = await upstream.text().catch(() => "");
      return {
        response: new Response(text || JSON.stringify({ error: { message: "Venice stream unavailable." } }), {
          status: upstream.ok ? 502 : upstream.status,
          headers: { "Content-Type": "application/json" },
        }),
        settled,
      };
    }
    return streamToBox(upstream, upstream.body, settle);
  }

  // Non-streaming: read the full body, settle on usage, return JSON.
  let text: string;
  try {
    text = await upstream.text();
  } catch (err) {
    console.error("managed-venice venice response unreadable", String(err));
    const response = jsonError(502, "Venice response could not be read.", "venice_upstream_error");
    if (upstream.ok) return { response, settled: settle(null, upstream.status, "body_unreadable", 0) };
    return { response, settled: release("upstream_non_2xx", upstream.status) };
  }
  const json = safeJsonParse(text);
  const usage = json?.usage ?? null;

  if (!upstream.ok && !usage) {
    return {
      response: new Response(text, {
        status: upstream.status,
        headers: { "Content-Type": "application/json" },
      }),
      settled: release("upstream_non_2xx", upstream.status),
    };
  }

  const meter = createOutputMeter();
  if (json) meter.observeChatChunk(json);
  else meter.observeUnparsedText(text);
  return {
    response: new Response(text, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") || "application/json",
      },
    }),
    // Settled after the response, so the box isn't blocked on the round-trip.
    settled: settle(
      usage,
      upstream.status,
      usage ? "completed" : "missing_usage",
      meter.outputTokens(),
      readSurchargeEvidence(json)
    ),
  };
}

/**
 * Forward Venice's stream to the box, counting the output and keeping the
 * usage frame, and settle once, however the stream ends. When the box
 * disconnects, stop forwarding but keep reading Venice to its usage frame (or
 * the end of the stream, or DRAIN_AFTER_DISCONNECT_MS), so the exact usage is
 * charged: a reasoning model's hidden thinking never appears in the stream,
 * and a box that left after the first line used to pay for that line only
 * (security review 2026-09, #167 second review).
 */
function streamToBox(
  upstream: Response,
  body: ReadableStream<Uint8Array>,
  settle: (
    usage: unknown,
    upstreamStatus: number,
    cause: string,
    observedOutputTokens: number | null,
    evidence: SurchargeEvidence
  ) => Promise<boolean>
): ProxiedChat {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const meter = createOutputMeter();
  let buffer = "";
  let finalUsage: unknown = null;
  let surchargeEvidence = NO_SURCHARGE_EVIDENCE;
  let boxGone = false;
  // The pull in progress, which a drain after disconnect waits for.
  let reading: Promise<void> = Promise.resolve();
  let settlement: Promise<void> | null = null;
  let markSettled!: () => void;
  const settled = new Promise<void>((resolve) => (markSettled = resolve));
  const finish = (cause: string) => {
    settlement ??= settle(finalUsage, upstream.status, cause, meter.outputTokens(), surchargeEvidence)
      .then(() => undefined)
      .finally(() => markSettled());
    return settlement;
  };
  const observe = (text: string, flush: boolean) => {
    buffer += text;
    const frames = buffer.split(/\r?\n\r?\n/);
    const tail = flush ? "" : frames.pop() ?? "";
    buffer = tail.length > MAX_SSE_BUFFER_CHARS ? tail.slice(-MAX_SSE_BUFFER_CHARS) : tail;
    for (const frame of frames) {
      const observed = meter.observeChatSseFrame(frame);
      if (observed.usage) finalUsage = observed.usage;
      if (observed.surchargeEvidence !== NO_SURCHARGE_EVIDENCE) {
        surchargeEvidence = mergeSurchargeEvidence(surchargeEvidence, observed.surchargeEvidence);
      }
    }
  };
  let drainPromise: Promise<void> | null = null;
  const drainAfterDisconnect = (): Promise<void> => {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
    const stop = setTimeout(() => void reader.cancel().catch(() => undefined), DRAIN_AFTER_DISCONNECT_MS);
    try {
      await reading.catch(() => undefined);
      while (!finalUsage) {
        const { done, value } = await reader.read();
        if (done) {
          observe(decoder.decode(), true);
          break;
        }
        if (value) observe(decoder.decode(value, { stream: true }), false);
      }
    } catch (err) {
      console.error("managed-venice stream read after disconnect ended", String(err));
    } finally {
      clearTimeout(stop);
      void reader.cancel().catch(() => undefined);
      if (buffer) {
        observe(decoder.decode(), true);
      }
    }
    await finish("client_cancelled");
    })();
    return drainPromise;
  };

  const toClient = new ReadableStream<Uint8Array>({
    pull(controller) {
      reading = (async () => {
        try {
          const { done, value } = await reader.read();
          if (done) {
            observe(decoder.decode(), true);
            if (!boxGone) {
              try {
                controller.close();
              } catch {
                // Client already disconnected.
              }
            }
            void finish("completed");
            return;
          }
          if (!value) return;
          observe(decoder.decode(value, { stream: true }), false);
          if (!boxGone) {
            try {
              controller.enqueue(value);
            } catch {
              boxGone = true;
              void drainAfterDisconnect();
            }
          }
        } catch (err) {
          if (boxGone) return;
          console.error("managed-venice upstream stream failed", String(err));
          if (buffer) {
            observe(decoder.decode(), true);
          }
          try {
            controller.error(err);
          } catch {
            // Client already disconnected.
          }
          void finish("upstream_failed");
        }
      })();
      return reading;
    },
    cancel() {
      boxGone = true;
      void drainAfterDisconnect();
    },
  });

  return {
    response: new Response(toClient, {
      status: upstream.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
      },
    }),
    settled,
  };
}

function normalizeSafeSubpath(raw: string): string | null {
  if (/(?:%2e|%2f|%5c|\.\.|\\)/i.test(raw)) {
    return null;
  }
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 47) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 47) end -= 1;
  const trimmed = raw.slice(start, end);
  if (trimmed.includes("//")) return null;
  return trimmed;
}

async function reverseProxyToVercel(
  request: Request,
  env: Env,
  subpath: string,
  basePrefix = "/api/managed-venice/v1/"
): Promise<Response> {
  const safeSubpath = normalizeSafeSubpath(subpath);
  if (safeSubpath === null) {
    return jsonError(400, "Invalid path.", "invalid_request_error", "invalid_request_error");
  }
  const url = new URL(request.url);
  const target = `${env.VERCEL_BASE_URL}${basePrefix}${safeSubpath}${url.search}`;
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("cookie");
  headers.delete(INTERNAL_SECRET_HEADER);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return fetch(target, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.VERCEL_BASE_URL || !env.MANAGED_VENICE_INTERNAL_SECRET) {
      return jsonError(500, "Worker is not configured.", "worker_misconfigured");
    }

    const url = new URL(request.url);

    // Health check.
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }

    // Route Anthropic-protocol requests to /api/managed-venice/anthropic/v1/*.
    const anthropicMarker = "/anthropic/v1/";
    const anthropicIdx = url.pathname.indexOf(anthropicMarker);
    if (anthropicIdx >= 0) {
      const anthropicSubpath = url.pathname.slice(anthropicIdx + anthropicMarker.length);
      return reverseProxyToVercel(
        request,
        env,
        anthropicSubpath,
        "/api/managed-venice/anthropic/v1/"
      );
    }

    // Extract everything after `/v1/` so we work regardless of the base prefix
    // the box was configured with (.../v1 or .../api/managed-venice/v1).
    const marker = "/v1/";
    const idx = url.pathname.indexOf(marker);
    if (idx < 0) {
      return jsonError(404, "Not found.", "not_found", "invalid_request_error");
    }
    const rawSubpath = url.pathname.slice(idx + marker.length);
    const subpath = normalizeSafeSubpath(rawSubpath);
    if (subpath === null) {
      return jsonError(400, "Invalid path.", "invalid_request_error", "invalid_request_error");
    }

    if (request.method === "POST" && subpath === "chat/completions") {
      return handleChatCompletions(request, env, ctx);
    }

    // Everything else stays on Vercel (cheap, short request/response).
    return reverseProxyToVercel(request, env, subpath);
  },
};
