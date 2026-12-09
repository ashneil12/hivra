// Live Venice pricing cache.
//
// Venice publishes per-model rates (input.usd, output.usd, cache_input.usd)
// at `GET /api/v1/models?type=text`. The static catalog in `pricing.ts` is a
// fallback for when we can't reach Venice — but the source of truth for
// settlement should be whatever Venice would charge us at request time, not
// a snapshot from N days ago.
//
// This module fetches and caches that live data with a short TTL. Consumers
// (cost-estimator, chat completions, models endpoint) call
// `getVenicePricingMap()` which returns a Map<modelId, VeniceChatModelPrice>
// with live rates layered over the static defaults (displayName etc. come
// from static; rates + privacy + context window come from live when
// available).
//
// Failure modes:
//   * No upstream key → the public models list is fetched anonymously.
//   * Key rejected (401/403/429) → retried once anonymously.
//   * A failed refresh keeps the last good live map and retries in 30s.
//   * Venice API errors / network down → fall back to static, retry next TTL.
//   * Live entry malformed → drop that entry, keep the rest, keep static for it.
//
// Concurrency: in-flight fetch is shared across concurrent callers via the
// `inFlight` promise — N parallel chats trigger ONE fetch, not N.

import { log } from "@/lib/logger";
import { resolveManagedVeniceUpstreamKey } from "@/lib/venice/upstream-keys";
import {
  VENICE_CHAT_MODEL_PRICES,
  type VeniceChatModelPrice,
} from "@/lib/venice/pricing";

type PricingSource = "live" | "fallback" | "merged";

interface PricingCacheEntry {
  map: Map<string, VeniceChatModelPrice>;
  source: PricingSource;
  fetchedAt: number;
  liveModelCount: number;
  ttlMs: number;
}

const VENICE_LIVE_MODELS_URL = "https://api.venice.ai/api/v1/models?type=text";
const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
// After a failed refresh, retry soon instead of pinning the fallback for a full TTL.
const FAILURE_RETRY_MS = 30 * 1000;

let cache: PricingCacheEntry | null = null;
let inFlight: Promise<PricingCacheEntry> | null = null;

function staticMap(): Map<string, VeniceChatModelPrice> {
  return new Map(VENICE_CHAT_MODEL_PRICES.map((entry) => [entry.model, entry]));
}

function readNumber(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function usdToMicroUsd(value: number) {
  return Math.round(value * 1_000_000);
}

function normalisePrivacy(value: unknown, modelId = ""): VeniceChatModelPrice["privacy"] {
  const isE2eeModel = modelId.startsWith("e2ee-");
  if (typeof value !== "string") return isE2eeModel ? "e2ee_private" : "private";
  const v = value.toLowerCase();
  if (v === "anonymized") return v;
  if (v === "e2ee_private" || isE2eeModel) return "e2ee_private";
  return "private";
}

// Lift a /v1/models entry into our shape. Falls back to the static entry's
// displayName + maxOutputTokens defaults when the live record is missing
// those fields.
function liftLiveModel(
  entry: unknown,
  staticEntries: Map<string, VeniceChatModelPrice>,
): VeniceChatModelPrice | null {
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) return null;

  const spec = (obj.model_spec || {}) as Record<string, unknown>;

  // Venice has shipped two shapes for the pricing block:
  //   model_spec.pricing.{input,output,cache_input}.usd  (current)
  //   model_spec.{input,output,cache_input}.usd          (older)
  // Tolerate both so a Venice rev that bounces between them doesn't blank
  // our settlement.
  const pricing = (spec.pricing || spec) as Record<string, unknown>;
  const inputBlock = (pricing.input || {}) as Record<string, unknown>;
  const outputBlock = (pricing.output || {}) as Record<string, unknown>;
  const cacheInputBlock = (pricing.cache_input || {}) as Record<string, unknown>;

  const inputUsd = readNumber(inputBlock.usd);
  const outputUsd = readNumber(outputBlock.usd);
  if (inputUsd == null || outputUsd == null) return null;

  const cacheInputUsd = readNumber(cacheInputBlock.usd);
  const contextWindow = readNumber(spec.availableContextTokens) ?? readNumber(spec.context_length);
  // A maximum Venice publishes becomes the output cap the proxy may write into
  // a request, so only a positive whole number counts.
  const liveMaxOutputTokens = readNumber(spec.maxCompletionTokens);
  const maxOutputTokens =
    liveMaxOutputTokens != null && Number.isSafeInteger(liveMaxOutputTokens) && liveMaxOutputTokens > 0
      ? liveMaxOutputTokens
      : null;
  const privacy = normalisePrivacy(spec.privacy, id);

  const fallback = staticEntries.get(id);
  const resolvedContextWindow = contextWindow ?? fallback?.contextWindow ?? 128_000;
  const resolvedMaxOutputTokens =
    maxOutputTokens ?? fallback?.maxOutputTokens ?? Math.min(8_192, resolvedContextWindow);

  return {
    model: id,
    displayName: fallback?.displayName ?? id,
    inputMicroUsdPerMillion: usdToMicroUsd(inputUsd),
    outputMicroUsdPerMillion: usdToMicroUsd(outputUsd),
    cacheReadMicroUsdPerMillion: cacheInputUsd != null ? usdToMicroUsd(cacheInputUsd) : null,
    cacheWriteMicroUsdPerMillion: fallback?.cacheWriteMicroUsdPerMillion ?? null,
    contextWindow: resolvedContextWindow,
    maxOutputTokens: resolvedMaxOutputTokens,
    // Only a maximum Venice published counts as confirmed; a fallback to the
    // catalog stays a guess (chat-output-budget.ts writes the held cap then).
    maxOutputTokensSource: maxOutputTokens != null ? "venice_live" : "catalog",
    privacy,
  };
}

// Venice's /models list is publicly readable, so the fetch must not depend on
// the upstream key pool: a missing or rejected key used to put the whole proxy
// on the static catalog. We still send a key when one is configured (it avoids
// the anonymous rate limit), and fall back to an anonymous call if Venice
// refuses that key.
async function requestLiveModels(key: string | null, signal: AbortSignal): Promise<Response> {
  return fetch(VENICE_LIVE_MODELS_URL, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    cache: "no-store",
    redirect: "error",
    signal,
  });
}

async function fetchLiveVenicePricing(): Promise<{
  map: Map<string, VeniceChatModelPrice>;
  liveModelCount: number;
}> {
  const resolvedKey = resolveManagedVeniceUpstreamKey({
    endpoint: "/api/v1/models?type=text",
  });

  // One timeout covers headers and body, for both attempts.
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let response = await requestLiveModels(resolvedKey?.key ?? null, signal);
  if (resolvedKey && (response.status === 401 || response.status === 403 || response.status === 429)) {
    await response.body?.cancel().catch(() => {});
    response = await requestLiveModels(null, signal);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Venice /v1/models returned HTTP ${response.status}`);
  }
  let json: { data?: unknown } | null = null;
  try { json = (await response.json()) as { data?: unknown } | null; } catch { throw new Error("Venice /v1/models returned invalid JSON"); }
  const items = Array.isArray(json?.data) ? json.data : [];

  const baseline = staticMap();
  // Start from static so models Venice hasn't published prices for still
  // settle. Overwrite each entry with the lifted live record when present.
  const merged = new Map(baseline);
  let liveCount = 0;
  for (const item of items) {
    const lifted = liftLiveModel(item, baseline);
    if (lifted) {
      merged.set(lifted.model, lifted);
      liveCount += 1;
    }
  }

  return { map: merged, liveModelCount: liveCount };
}

export interface VenicePricingMapResult {
  map: Map<string, VeniceChatModelPrice>;
  source: PricingSource;
  fetchedAt: number;
  liveModelCount: number;
}

// Reset hook for tests — never called from prod code paths.
export function _resetVenicePricingCacheForTests() {
  cache = null;
  inFlight = null;
}

export async function getVenicePricingMap(
  opts: { forceRefresh?: boolean } = {},
): Promise<VenicePricingMapResult> {
  const now = Date.now();

  if (!opts.forceRefresh && cache && now - cache.fetchedAt < cache.ttlMs) {
    return {
      map: cache.map,
      source: cache.source,
      fetchedAt: cache.fetchedAt,
      liveModelCount: cache.liveModelCount,
    };
  }

  if (inFlight) {
    const resolved = await inFlight;
    return {
      map: resolved.map,
      source: resolved.source,
      fetchedAt: resolved.fetchedAt,
      liveModelCount: resolved.liveModelCount,
    };
  }

  inFlight = (async () => {
    try {
      const { map, liveModelCount } = await fetchLiveVenicePricing();
      const entry: PricingCacheEntry = {
        map,
        source: liveModelCount > 0 ? "merged" : "fallback",
        fetchedAt: now,
        liveModelCount,
        ttlMs: liveModelCount > 0 ? CACHE_TTL_MS : FAILURE_RETRY_MS,
      };
      cache = entry;
      return entry;
    } catch (error) {
      log.warn("Live Venice pricing fetch failed; settlements will use the last live prices, or the static catalog if none", {
        source: "venice-live-pricing",
        route: VENICE_LIVE_MODELS_URL,
        failureType: "venice_live_pricing_fetch_failed",
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      // Keep the last good live prices over the static catalog when a refresh
      // fails; only fall back to the catalog when we never had live data.
      const entry: PricingCacheEntry = cache && cache.liveModelCount > 0
        ? { ...cache, fetchedAt: now, ttlMs: FAILURE_RETRY_MS }
        : {
            map: staticMap(),
            source: "fallback",
            fetchedAt: now,
            liveModelCount: 0,
            ttlMs: FAILURE_RETRY_MS,
          };
      cache = entry;
      return entry;
    } finally {
      inFlight = null;
    }
  })();

  const resolved = await inFlight;
  return {
    map: resolved.map,
    source: resolved.source,
    fetchedAt: resolved.fetchedAt,
    liveModelCount: resolved.liveModelCount,
  };
}
