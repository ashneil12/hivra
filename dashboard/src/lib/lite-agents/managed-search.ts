import "server-only";

import {
  MANAGED_VENICE_MEDIA_HOLD_TTL_MS,
  managedVeniceHoldExpiresAt,
} from "@/lib/venice/hold-lifecycle";
import {
  applyVeniceMultimodalMarkup,
  computeVeniceMultimodalCost,
  resolveVeniceMultimodalMarkup,
} from "@/lib/venice/multimodal-pricing";
import {
  buildStarterAllowanceSnapshot,
  createDefaultLiteBillingDeps,
  executeWithManagedWallet,
  executeWithStarterPreDebit,
  type LiteManagedBillingDeps,
  type LiteManagedBillingReceipt,
  type LiteStarterAllowanceSnapshot,
} from "./managed-billing";

const VENICE_AUGMENT_SEARCH_URL = "https://api.venice.ai/api/v1/augment/search";
const SEARCH_ENDPOINT = "/api/v1/augment/search";
const MAX_QUERY_CHARS = 400;
const MIN_LIMIT = 1;
const MAX_LIMIT = 8;
const DEFAULT_LIMIT = 5;
const MAX_TITLE_CHARS = 160;
const MAX_URL_CHARS = 500;
const MAX_SNIPPET_CHARS = 360;
const UPSTREAM_TIMEOUT_MS = 25_000;

export interface LiteSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface LiteManagedSearchInput {
  userId: string;
  agentId?: string | null;
  query: unknown;
  limit?: unknown;
  searchProvider?: unknown;
}

export type LiteManagedSearchResult =
  | {
      ok: true;
      status: 200;
      body: {
        query: string;
        results: LiteSearchResultItem[];
        billing: LiteManagedBillingReceipt;
      };
    }
  | {
      ok: false;
      status: 400 | 402 | 429 | 502 | 503;
      body: {
        error: string;
        starterAllowance?: LiteStarterAllowanceSnapshot;
      };
    };

export type LiteManagedSearchDeps = LiteManagedBillingDeps;

function safeHttpUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().slice(0, MAX_URL_CHARS);
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function sanitizeResults(raw: unknown, limit: number): LiteSearchResultItem[] {
  const list =
    raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { results?: unknown }).results)
      ? (raw as { results: unknown[] }).results
      : [];
  const items: LiteSearchResultItem[] = [];
  for (const entry of list) {
    if (items.length >= limit) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const url = safeHttpUrl(rec.url);
    const title = typeof rec.title === "string" ? rec.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS) : "";
    const contentSource =
      typeof rec.content === "string" ? rec.content : typeof rec.snippet === "string" ? rec.snippet : "";
    const snippet = contentSource.replace(/\s+/g, " ").trim().slice(0, MAX_SNIPPET_CHARS);
    if (!title && !url && !snippet) continue;
    items.push({ title: title || url || "Result", url, snippet });
  }
  return items;
}

function resolveSearchCostsMicroUsd(provider: "brave" | "google"): {
  baseCostMicroUsd: number;
  walletCostMicroUsd: number;
} | null {
  const pricing = computeVeniceMultimodalCost({
    endpoint: SEARCH_ENDPOINT,
    model: `venice-search-${provider}`,
    metadata: {},
  });
  if (!pricing.priced) return null;
  const baseCostMicroUsd = pricing.listCostMicroUsd;
  const walletCostMicroUsd = applyVeniceMultimodalMarkup(
    baseCostMicroUsd,
    resolveVeniceMultimodalMarkup(),
  );
  return { baseCostMicroUsd, walletCostMicroUsd };
}

async function fetchVeniceSearch(
  fetchFn: typeof fetch,
  upstreamKey: string,
  payload: { query: string; limit: number; search_provider: "brave" | "google" },
): Promise<{ ok: true; results: LiteSearchResultItem[] } | { ok: false; status: number }> {
  const response = await fetchFn(VENICE_AUGMENT_SEARCH_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${upstreamKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (!response.ok) return { ok: false, status: response.status };
  const parsed = await response.json().catch(() => null);
  return { ok: true, results: sanitizeResults(parsed, payload.limit) };
}

export async function runLiteManagedSearch(
  input: LiteManagedSearchInput,
  overrides: Partial<LiteManagedSearchDeps> = {},
): Promise<LiteManagedSearchResult> {
  const deps: LiteManagedSearchDeps = { ...createDefaultLiteBillingDeps(), ...overrides };
  const query = typeof input.query === "string" ? input.query.trim().slice(0, MAX_QUERY_CHARS) : "";
  if (!query) {
    return { ok: false, status: 400, body: { error: "query_required" } };
  }
  const limit =
    typeof input.limit === "number" && Number.isInteger(input.limit)
      ? Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, input.limit))
      : DEFAULT_LIMIT;
  const searchProvider: "brave" | "google" =
    input.searchProvider === "google" ? "google" : "brave";

  const costs = resolveSearchCostsMicroUsd(searchProvider);
  if (!costs) {
    return { ok: false, status: 503, body: { error: "search_not_configured" } };
  }
  const { baseCostMicroUsd, walletCostMicroUsd } = costs;

  const now = deps.now();
  const model = `venice-search-${searchProvider}`;
  const upstreamKey = deps.resolveUpstreamKey({
    referenceId: deps.randomId(),
    model,
    endpoint: SEARCH_ENDPOINT,
  });
  if (!upstreamKey) {
    return { ok: false, status: 503, body: { error: "search_not_configured" } };
  }

  const [claim, starterActive] = await Promise.all([
    deps.readStarterClaim(input.userId),
    deps.isStarterAccountActive(input.userId),
  ]);
  let starterSnapshot = buildStarterAllowanceSnapshot(claim, now);
  const starterBudget = Math.min(
    starterSnapshot.remainingMicroUsd,
    starterSnapshot.remainingDailyMicroUsd,
  );
  let starterHitDailyCap =
    starterActive &&
    starterSnapshot.claimed &&
    starterSnapshot.remainingMicroUsd >= baseCostMicroUsd &&
    starterSnapshot.remainingDailyMicroUsd < baseCostMicroUsd;

  if (starterActive && starterSnapshot.claimed && starterBudget >= baseCostMicroUsd) {
    const starterRun = await executeWithStarterPreDebit({
      userId: input.userId,
      preDebitMicroUsd: baseCostMicroUsd,
      starterSnapshot,
      now,
      deps,
      logSource: "lite_managed_search",
      runUpstream: async () => {
        const upstream = await fetchVeniceSearch(deps.fetchFn, upstreamKey, {
          query,
          limit,
          search_provider: searchProvider,
        });
        if (!upstream.ok) return { ok: false, upstreamStatus: upstream.status };
        return {
          ok: true,
          value: upstream.results,
          actualCostMicroUsd: baseCostMicroUsd,
        };
      },
    });
    if (starterRun.status === "ok") {
      return {
        ok: true,
        status: 200,
        body: {
          query,
          results: starterRun.value,
          billing: {
            source: "starter_allowance",
            costMicroUsd: baseCostMicroUsd,
            starterAllowance: starterRun.starterAllowance,
          },
        },
      };
    }
    if (starterRun.status === "upstream_failed") {
      return { ok: false, status: 502, body: { error: "search_failed" } };
    }
    starterSnapshot = starterRun.starterAllowance;
    if (starterRun.hitDailyCap) starterHitDailyCap = true;
  }

  const walletSummary = await deps.getWalletSummary(input.userId);
  if (walletSummary) {
    const walletRun = await executeWithManagedWallet({
      userId: input.userId,
      walletSummary,
      now,
      deps,
      logSource: "lite_managed_search",
      endpoint: SEARCH_ENDPOINT,
      model,
      expiresAt: managedVeniceHoldExpiresAt(MANAGED_VENICE_MEDIA_HOLD_TTL_MS, now.getTime()),
      planForWallet: (candidate) => {
        if (candidate.availableMicroUsd < walletCostMicroUsd) return null;
        return {
          reservedMicroUsd: walletCostMicroUsd,
          estimatedCostMicroUsd: baseCostMicroUsd,
          reservationMetadata: {
            source: "lite_agent_search",
            queryLength: query.length,
            limit,
            captureOnSuccessMicroUsd: walletCostMicroUsd,
            captureOnSuccessListMicroUsd: baseCostMicroUsd,
            ...(input.agentId ? { agentId: input.agentId } : {}),
          },
          runUpstream: async () => {
            const upstream = await fetchVeniceSearch(deps.fetchFn, upstreamKey, {
              query,
              limit,
              search_provider: searchProvider,
            });
            if (!upstream.ok) return { ok: false, upstreamStatus: upstream.status };
            return {
              ok: true,
              value: upstream.results,
              actualCostMicroUsd: baseCostMicroUsd,
              chargedMicroUsd: walletCostMicroUsd,
              modelUsed: model,
            };
          },
        };
      },
    });

    if (walletRun.status === "ok") {
      return {
        ok: true,
        status: 200,
        body: {
          query,
          results: walletRun.value,
          billing: {
            source: "managed_venice",
            walletType: walletRun.walletType,
            costMicroUsd: walletRun.costMicroUsd,
            managedVeniceAvailableMicroUsd: walletRun.managedVeniceAvailableMicroUsd,
          },
        },
      };
    }
    if (walletRun.status === "upstream_failed") {
      return { ok: false, status: 502, body: { error: "search_failed" } };
    }
    if (walletRun.status === "spend_cap") {
      return {
        ok: false,
        status: 402,
        body: { error: "managed_credits_required", starterAllowance: starterSnapshot },
      };
    }
  }

  if (starterHitDailyCap) {
    return {
      ok: false,
      status: 429,
      body: { error: "starter_daily_cap_reached", starterAllowance: starterSnapshot },
    };
  }
  return {
    ok: false,
    status: 402,
    body: { error: "managed_credits_required", starterAllowance: starterSnapshot },
  };
}
