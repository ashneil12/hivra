import "server-only";

import { CLOUD_STARTER_DEFAULT_MODEL } from "@/lib/billing/cloud-holder-tiers";
import { log } from "@/lib/logger";
import {
  calculateActualChatCost,
  estimateChatCompletionCost,
  maxAffordableVeniceChatOutputCap,
  resolveVeniceChatPrice,
  type VenicePricingMap,
} from "@/lib/venice/cost-estimator";
import {
  MANAGED_VENICE_CHAT_HOLD_TTL_MS,
  MANAGED_VENICE_OBSERVED_OUTPUT_CAPTURE_POLICY,
  managedVeniceHoldExpiresAt,
} from "@/lib/venice/hold-lifecycle";
import { getVenicePricingMap } from "@/lib/venice/live-pricing";
import { fetchVeniceChat } from "./venice-chat-stream";
import {
  runLiteCodexInference,
  type LiteCodexAuthDeps,
} from "./codex-inference";
import { isVeniceModelVisionCapable } from "./model-catalog";
import {
  buildStarterAllowanceSnapshot,
  createDefaultLiteBillingDeps,
  executeWithManagedWallet,
  executeWithStarterPreDebit,
  type LiteManagedBillingDeps,
  type LiteManagedBillingReceipt,
  type LiteStarterAllowanceSnapshot,
} from "./managed-billing";

export type { LiteManagedBillingReceipt, LiteStarterAllowanceSnapshot };
export { buildStarterAllowanceSnapshot };

export const LITE_VENICE_DEFAULT_MODEL = "deepseek-v4-1-flash";
export const LITE_VENICE_VISION_MODEL = "qwen3-vl-235b-a22b";
const INLINE_IMAGE_DATA_URL_PATTERN = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_INLINE_IMAGES_PER_MESSAGE = 4;
const MAX_INLINE_IMAGE_DATA_URL_CHARS = 650_000;
const MAX_CONTENT_PARTS = 12;
const MIN_AFFORDABLE_OUTPUT_TOKENS = 16;
const DEFAULT_MAX_TOKENS = 1500;
const HARD_MAX_TOKENS = 4096;
export const LITE_VENICE_DEFAULT_TEMPERATURE = 0.78;
const MAX_TEMPERATURE = 1.5;
const MAX_MESSAGES = 96;
const MAX_TOOLS = 48;

export interface LiteManagedInferenceInput {
  userId: string;
  agentId?: string | null;
  provider?: unknown;
  model?: unknown;
  messages: unknown;
  tools?: unknown;
  toolChoice?: unknown;
  maxTokens?: unknown;
  temperature?: unknown;
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export type LiteManagedInferenceResult =
  | {
      ok: true;
      status: 200;
      body: {
        model: string;
        choices: unknown[];
        usage?: Record<string, unknown>;
        billing: LiteManagedBillingReceipt;
      };
    }
  | {
      ok: false;
      status: 400 | 401 | 402 | 429 | 502 | 503;
      body: {
        error: string;
        starterAllowance?: LiteStarterAllowanceSnapshot;
      };
    };

export interface LiteManagedInferenceDeps extends LiteManagedBillingDeps {
  getPricingMap: () => Promise<VenicePricingMap>;
  codexDeps?: Partial<LiteCodexAuthDeps>;
}

/**
 * Legacy rows and constants store "deepseek-4.1-flash", while Venice's live
 * model id is "deepseek-v4-1-flash". Normalize here so both settle identically.
 */
export function resolveLiteVeniceModelId(rawModel: string | null | undefined): string {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed || trimmed === CLOUD_STARTER_DEFAULT_MODEL) {
    return LITE_VENICE_DEFAULT_MODEL;
  }
  return trimmed;
}

function readNumeric(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function extractUsageTokens(usage: unknown): {
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number;
  cacheWriteTokens: number;
} {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return { promptTokens: null, completionTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0 };
  }
  const rec = usage as Record<string, unknown>;
  const promptTokens = readNumeric(rec, "prompt_tokens");
  const completionTokens = readNumeric(rec, "completion_tokens");
  const promptDetails =
    rec.prompt_tokens_details && typeof rec.prompt_tokens_details === "object"
      ? (rec.prompt_tokens_details as Record<string, unknown>)
      : null;
  const cacheReadTokens =
    readNumeric(rec, "cache_read_tokens") ??
    (promptDetails ? readNumeric(promptDetails, "cached_tokens") : null) ??
    0;
  const cacheWriteTokens =
    readNumeric(rec, "cache_write_tokens") ??
    (promptDetails ? readNumeric(promptDetails, "cache_creation_input_tokens") : null) ??
    0;
  return { promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens };
}

function computeActualCostMicroUsd(
  model: string,
  usage: unknown,
  fallbackMicroUsd: number,
  pricingMap: VenicePricingMap,
  userId: string,
): { costMicroUsd: number; promptTokens: number | null; completionTokens: number | null } {
  const tokens = extractUsageTokens(usage);
  if (tokens.promptTokens !== null && tokens.completionTokens !== null) {
    try {
      const boundedCacheRead = Math.min(tokens.promptTokens, tokens.cacheReadTokens);
      const uncachedPromptTokens = Math.max(0, tokens.promptTokens - boundedCacheRead);
      const calc = calculateActualChatCost(
        {
          model,
          promptTokens: uncachedPromptTokens,
          completionTokens: tokens.completionTokens,
          cacheReadTokens: boundedCacheRead,
          cacheWriteTokens: tokens.cacheWriteTokens,
        },
        pricingMap,
      );
      return {
        costMicroUsd: Math.max(1, calc.actualCostMicroUsd),
        promptTokens: tokens.promptTokens,
        completionTokens: tokens.completionTokens,
      };
    } catch {}
  }
  log.warn("Venice chat completion omitted usage tokens; settling with conservative estimate", {
    source: "lite_managed_inference",
    userId,
    model,
    fallbackMicroUsd,
  });
  return {
    costMicroUsd: Math.max(1, Math.trunc(fallbackMicroUsd)),
    promptTokens: tokens.promptTokens,
    completionTokens: tokens.completionTokens,
  };
}

/**
 * Accepts text chat messages plus strictly validated inline base64 images on
 * user turns. Rejects external URLs (SSRF/unbounded fetches), video_url, file,
 * and unknown content part types so Venice billing holds remain bounded.
 */
function validateMessages(raw: unknown): { messages: Array<Record<string, unknown>>; hasImages: boolean } | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) return null;
  const out: Array<Record<string, unknown>> = [];
  let hasImages = false;
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const role = rec.role;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") {
      return null;
    }
    const content = rec.content;
    let cleanContent: unknown = null;
    if (content === null || content === undefined || typeof content === "string") {
      cleanContent = content ?? null;
    } else if (role === "user" && Array.isArray(content) && content.length > 0 && content.length <= MAX_CONTENT_PARTS) {
      const parts: Array<Record<string, unknown>> = [];
      let imageCount = 0;
      for (const part of content) {
        if (!part || typeof part !== "object" || Array.isArray(part)) return null;
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string") {
          parts.push({ type: "text", text: p.text });
        } else if (
          p.type === "image_url" &&
          p.image_url &&
          typeof p.image_url === "object" &&
          !Array.isArray(p.image_url)
        ) {
          const url = (p.image_url as Record<string, unknown>).url;
          if (
            typeof url !== "string" ||
            url.length > MAX_INLINE_IMAGE_DATA_URL_CHARS ||
            !INLINE_IMAGE_DATA_URL_PATTERN.test(url)
          ) {
            return null;
          }
          imageCount += 1;
          if (imageCount > MAX_INLINE_IMAGES_PER_MESSAGE) return null;
          hasImages = true;
          parts.push({ type: "image_url", image_url: { url } });
        } else {
          return null;
        }
      }
      cleanContent = parts;
    } else {
      return null;
    }
    const clean: Record<string, unknown> = {
      role,
      content: cleanContent,
    };
    if (role === "assistant" && Array.isArray(rec.tool_calls)) {
      clean.tool_calls = rec.tool_calls;
    }
    if (role === "tool") {
      if (typeof rec.tool_call_id !== "string" || !rec.tool_call_id.trim()) return null;
      clean.tool_call_id = rec.tool_call_id;
    }
    out.push(clean);
  }
  return { messages: out, hasImages };
}

/** Accepts only standard function tools so billed Venice native tools cannot sneak in. */
function validateTools(raw: unknown): unknown[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_TOOLS) return null;
  for (const tool of raw) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
    const rec = tool as Record<string, unknown>;
    if (rec.type !== "function" || !rec.function || typeof rec.function !== "object") {
      return null;
    }
  }
  return raw;
}

function validateToolChoice(raw: unknown): "auto" | "none" | undefined {
  if (raw === "none") return "none";
  if (raw === "auto") return "auto";
  return undefined;
}

export async function runLiteManagedInference(
  input: LiteManagedInferenceInput,
  overrides: Partial<LiteManagedInferenceDeps> = {},
): Promise<LiteManagedInferenceResult> {
  const deps: LiteManagedInferenceDeps = {
    ...createDefaultLiteBillingDeps(),
    getPricingMap: async () => (await getVenicePricingMap()).map,
    ...overrides,
  };

  const validatedMessages = validateMessages(input.messages);
  if (!validatedMessages) {
    return { ok: false, status: 400, body: { error: "invalid_messages" } };
  }
  const { messages, hasImages } = validatedMessages;
  const tools = validateTools(input.tools);
  if (tools === null) {
    return { ok: false, status: 400, body: { error: "invalid_tools" } };
  }
  const toolChoice = validateToolChoice(input.toolChoice);
  const requestedMaxTokens =
    typeof input.maxTokens === "number" && Number.isInteger(input.maxTokens)
      ? Math.min(HARD_MAX_TOKENS, Math.max(MIN_AFFORDABLE_OUTPUT_TOKENS, input.maxTokens))
      : DEFAULT_MAX_TOKENS;
  const temperature =
    typeof input.temperature === "number" && Number.isFinite(input.temperature)
      ? Math.min(MAX_TEMPERATURE, Math.max(0, input.temperature))
      : LITE_VENICE_DEFAULT_TEMPERATURE;

  const requestedProvider =
    input.provider === "codex"
      ? "codex"
      : input.provider === undefined || input.provider === null || input.provider === "managed"
        ? "managed"
        : null;
  if (!requestedProvider) {
    return { ok: false, status: 400, body: { error: "invalid_provider" } };
  }
  const rawRequestedModel =
    typeof input.model === "string" && input.model.trim() && input.model.trim() !== "auto"
      ? input.model.trim()
      : null;

  if (requestedProvider === "codex") {
    return runLiteCodexInference(
      {
        userId: input.userId,
        model: rawRequestedModel,
        messages,
        tools,
        toolChoice,
        ...(input.onDelta ? { onDelta: input.onDelta } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      },
      {
        fetchFn: deps.fetchFn,
        now: deps.now,
        ...deps.codexDeps,
      },
    );
  }

  if (input.signal?.aborted) {
    return { ok: false, status: 502, body: { error: "managed_reply_failed" } };
  }
  const now = deps.now();
  const [claim, starterActive, pricingMap] = await Promise.all([
    deps.readStarterClaim(input.userId),
    deps.isStarterAccountActive(input.userId),
    deps.getPricingMap(),
  ]);
  let starterSnapshot = buildStarterAllowanceSnapshot(claim, now);

  const normalizedExplicit = rawRequestedModel
    ? resolveLiteVeniceModelId(rawRequestedModel)
    : null;
  const starterDefaultModel = resolveLiteVeniceModelId(claim?.default_model);
  const isExplicitFrontierModel =
    normalizedExplicit !== null && normalizedExplicit !== starterDefaultModel;
  if (isExplicitFrontierModel && !pricingMap.has(normalizedExplicit)) {
    return { ok: false, status: 400, body: { error: "invalid_model" } };
  }

  const baseModel = isExplicitFrontierModel ? normalizedExplicit : starterDefaultModel;
  const model =
    hasImages && !isVeniceModelVisionCapable(baseModel)
      ? LITE_VENICE_VISION_MODEL
      : baseModel;
  const allowStarterAllowance = !isExplicitFrontierModel;

  const referenceId = deps.randomId();
  const upstreamKey = deps.resolveUpstreamKey({
    referenceId,
    model,
    endpoint: "/api/v1/chat/completions",
  });
  if (!upstreamKey) {
    return { ok: false, status: 503, body: { error: "no_model_configured" } };
  }

  const starterBudget = Math.min(
    starterSnapshot.remainingMicroUsd,
    starterSnapshot.remainingDailyMicroUsd,
  );
  const starterEligible = allowStarterAllowance && starterActive && starterSnapshot.claimed;
  const starterAffordableLifetime =
    starterEligible && starterSnapshot.remainingMicroUsd > 0
      ? maxAffordableVeniceChatOutputCap(
          { model, messages, tools, max_tokens: requestedMaxTokens },
          starterSnapshot.remainingMicroUsd,
          pricingMap,
        )
      : 0;
  const starterAffordableToday =
    starterEligible && starterBudget > 0
      ? maxAffordableVeniceChatOutputCap(
          { model, messages, tools, max_tokens: requestedMaxTokens },
          starterBudget,
          pricingMap,
        )
      : 0;
  let starterHitDailyCap =
    starterEligible &&
    starterAffordableLifetime >= MIN_AFFORDABLE_OUTPUT_TOKENS &&
    starterAffordableToday < MIN_AFFORDABLE_OUTPUT_TOKENS;

  if (starterEligible && starterAffordableToday >= MIN_AFFORDABLE_OUTPUT_TOKENS) {
    const effectiveMaxTokens = Math.min(requestedMaxTokens, starterAffordableToday);
    const estimate = estimateChatCompletionCost(
      { model, messages, tools, max_tokens: effectiveMaxTokens },
      pricingMap,
    );
    const payload: Record<string, unknown> = {
      model,
      messages,
      max_tokens: effectiveMaxTokens,
      temperature,
      stream: false,
      venice_parameters: { include_venice_system_prompt: false },
      ...(tools && tools.length > 0 ? { tools, tool_choice: toolChoice ?? "auto" } : {}),
    };

    const starterRun = await executeWithStarterPreDebit({
      userId: input.userId,
      preDebitMicroUsd: estimate.estimatedCostMicroUsd,
      starterSnapshot,
      now,
      deps,
      logSource: "lite_managed_inference",
      runUpstream: async () => {
        const upstream = await fetchVeniceChat(deps.fetchFn, upstreamKey, payload, {
          ...(input.onDelta ? { onDelta: input.onDelta } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        if (!upstream.ok) return { ok: false, upstreamStatus: upstream.status };
        const observedTokens = upstream.observedOutputTokens ?? 0;
        const fallbackCost =
          upstream.aborted || observedTokens > 0
            ? Math.max(
                estimate.inputCostMicroUsd,
                calculateActualChatCost(
                  {
                    model,
                    promptTokens: estimate.inputTokens,
                    completionTokens: observedTokens,
                  },
                  pricingMap,
                ).actualCostMicroUsd,
              )
            : estimate.estimatedCostMicroUsd;
        const actual = computeActualCostMicroUsd(
          model,
          upstream.usage,
          fallbackCost,
          pricingMap,
          input.userId,
        );
        return {
          ok: true,
          value: upstream,
          actualCostMicroUsd: actual.costMicroUsd,
        };
      },
    });

    if (starterRun.status === "ok") {
      if (starterRun.value.aborted) {
        return { ok: false, status: 502, body: { error: "managed_reply_failed" } };
      }
      return {
        ok: true,
        status: 200,
        body: {
          model: starterRun.value.model,
          choices: starterRun.value.choices,
          ...(starterRun.value.usage ? { usage: starterRun.value.usage } : {}),
          billing: {
            source: "starter_allowance",
            model: starterRun.value.model,
            costMicroUsd: starterRun.actualCostMicroUsd,
            starterAllowance: starterRun.starterAllowance,
          },
        },
      };
    }
    if (starterRun.status === "upstream_failed") {
      return { ok: false, status: 502, body: { error: "managed_reply_failed" } };
    }
    starterSnapshot = starterRun.starterAllowance;
    if (starterRun.hitDailyCap) starterHitDailyCap = true;
  }

  const walletSummary = await deps.getWalletSummary(input.userId);
  if (walletSummary) {
    const priceRow = resolveVeniceChatPrice(model, pricingMap);
    const walletRun = await executeWithManagedWallet({
      userId: input.userId,
      walletSummary,
      now,
      deps,
      logSource: "lite_managed_inference",
      endpoint: "/api/v1/chat/completions",
      model,
      expiresAt: managedVeniceHoldExpiresAt(MANAGED_VENICE_CHAT_HOLD_TTL_MS, now.getTime()),
      planForWallet: (candidate) => {
        const affordable = maxAffordableVeniceChatOutputCap(
          { model, messages, tools, max_tokens: requestedMaxTokens },
          candidate.availableMicroUsd,
          pricingMap,
        );
        if (affordable < MIN_AFFORDABLE_OUTPUT_TOKENS) return null;
        const effectiveMaxTokens = Math.min(requestedMaxTokens, affordable);
        const estimate = estimateChatCompletionCost(
          { model, messages, tools, max_tokens: effectiveMaxTokens },
          pricingMap,
        );
        const payload: Record<string, unknown> = {
          model,
          messages,
          max_tokens: effectiveMaxTokens,
          temperature,
          stream: false,
          venice_parameters: { include_venice_system_prompt: false },
          ...(tools && tools.length > 0 ? { tools, tool_choice: toolChoice ?? "auto" } : {}),
        };
        return {
          reservedMicroUsd: estimate.reservedCostMicroUsd,
          estimatedCostMicroUsd: estimate.estimatedCostMicroUsd,
          reservationMetadata: {
            source: "lite_agent",
            inputEstimateMicroUsd: estimate.inputCostMicroUsd,
            outputMicroUsdPerMillion: priceRow.outputMicroUsdPerMillion,
            sweepEstimateMicroUsd: estimate.estimatedCostMicroUsd,
            ...(input.agentId ? { agentId: input.agentId } : {}),
          },
          runUpstream: async () => {
            const upstream = await fetchVeniceChat(deps.fetchFn, upstreamKey, payload, {
              ...(input.onDelta ? { onDelta: input.onDelta } : {}),
              ...(input.signal ? { signal: input.signal } : {}),
            });
            if (!upstream.ok) return { ok: false, upstreamStatus: upstream.status };
            const observedTokens = upstream.observedOutputTokens ?? 0;
            const fallbackCost =
              upstream.aborted || observedTokens > 0
                ? Math.max(
                    estimate.inputCostMicroUsd,
                    calculateActualChatCost(
                      {
                        model,
                        promptTokens: estimate.inputTokens,
                        completionTokens: observedTokens,
                      },
                      pricingMap,
                    ).actualCostMicroUsd,
                  )
                : estimate.estimatedCostMicroUsd;
            const actual = computeActualCostMicroUsd(
              model,
              upstream.usage,
              fallbackCost,
              pricingMap,
              input.userId,
            );
            const missingExactUsage = actual.promptTokens === null || actual.completionTokens === null;
            return {
              ok: true,
              value: upstream,
              actualCostMicroUsd: actual.costMicroUsd,
              chargedMicroUsd: actual.costMicroUsd,
              promptTokens: actual.promptTokens,
              completionTokens: actual.completionTokens,
              modelUsed: upstream.model,
              ...(missingExactUsage
                ? {
                    usageMetadata: {
                      pricingPolicy: MANAGED_VENICE_OBSERVED_OUTPUT_CAPTURE_POLICY,
                      observedOutputTokens: observedTokens,
                      ...(upstream.aborted ? { streamAborted: true } : {}),
                    },
                  }
                : {}),
            };
          },
        };
      },
    });

    if (walletRun.status === "ok") {
      if (walletRun.value.aborted) {
        return { ok: false, status: 502, body: { error: "managed_reply_failed" } };
      }
      return {
        ok: true,
        status: 200,
        body: {
          model: walletRun.value.model,
          choices: walletRun.value.choices,
          ...(walletRun.value.usage ? { usage: walletRun.value.usage } : {}),
          billing: {
            source: "managed_venice",
            walletType: walletRun.walletType,
            model: walletRun.value.model,
            costMicroUsd: walletRun.costMicroUsd,
            managedVeniceAvailableMicroUsd: walletRun.managedVeniceAvailableMicroUsd,
          },
        },
      };
    }
    if (walletRun.status === "upstream_failed") {
      return { ok: false, status: 502, body: { error: "managed_reply_failed" } };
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
      body: {
        error: "starter_daily_cap_reached",
        starterAllowance: starterSnapshot,
      },
    };
  }
  return {
    ok: false,
    status: 402,
    body: {
      error: "managed_credits_required",
      starterAllowance: starterSnapshot,
    },
  };
}
