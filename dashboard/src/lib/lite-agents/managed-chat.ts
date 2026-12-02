import "server-only";

import { randomUUID } from "node:crypto";

import {
  claimCloudStarterAllowance,
  consumeCloudStarterAllowance,
} from "@/lib/billing/cloud-holder-eligibility";
import {
  debitManagedVeniceWallet,
  getManagedVeniceWalletSummary,
  type ManagedVeniceWalletType,
} from "@/lib/billing/managed-venice-wallets";
import { resolveLiteAgentEntitlement } from "@/lib/lite-agents/entitlement";
import { DEFAULT_LITE_MANAGED_VENICE_MODEL } from "@/lib/lite-agents/signing";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import {
  calculateVeniceTokenCostMicroUsd,
  getVeniceChatModelPrice,
} from "@/lib/venice/pricing";
import { resolveManagedVeniceUpstreamKey } from "@/lib/venice/upstream-keys";

const VENICE_CHAT_URL = "https://api.venice.ai/api/v1/chat/completions";
const FALLBACK_VENICE_MODEL = "deepseek-v4-flash";
const MIN_CHARGE_MICRO_USD = 1_000; // $0.001 floor so missing/zero usage never bypasses metering
const UPSTREAM_TIMEOUT_MS = 55_000;

export interface LiteManagedChatInput {
  ownerId: string;
  messages: unknown[];
  tools?: unknown[];
  toolChoice?: unknown;
  maxTokens?: number;
  requestedModel?: string;
}

export type LiteManagedChatResult =
  | { ok: true; status: 200; body: Record<string, unknown> }
  | { ok: false; status: number; error: string };

type FundingSource =
  | { kind: "starter_allowance" }
  | { kind: "wallet"; walletType: ManagedVeniceWalletType };

async function resolveFundingSource(ownerId: string): Promise<FundingSource | null> {
  const entitlement = await resolveLiteAgentEntitlement(ownerId);

  // 1. Starter / Builder included $1 allowance ($0.25/day UTC cap)
  if (
    (entitlement.tier === "starter" || entitlement.tier === "builder") &&
    entitlement.starterAllowance.remainingMicroUsd > 0 &&
    entitlement.starterAllowance.remainingDailyMicroUsd > 0
  ) {
    if (entitlement.starterAllowance.claimed) {
      return { kind: "starter_allowance" };
    }
    if (supabaseAdmin) {
      try {
        const { data: qual } = await supabaseAdmin
          .from("cloud_holder_qualifications")
          .select("wallet_address")
          .eq("user_id", ownerId)
          .eq("status", "active")
          .order("updated_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        const walletAddress =
          typeof (qual as { wallet_address?: unknown } | null)?.wallet_address === "string"
            ? (qual as { wallet_address: string }).wallet_address
            : "";
        if (walletAddress) {
          const claimed = await claimCloudStarterAllowance({ userId: ownerId, walletAddress });
          if (claimed.ok) {
            return { kind: "starter_allowance" };
          }
        }
      } catch {
        // Fall through to Managed Venice wallets if starter claim is unavailable.
      }
    }
  }

  // 2. Managed Venice wallets (card first, then token wallet)
  try {
    const wallets = await getManagedVeniceWalletSummary(ownerId);
    if (wallets.card.availableMicroUsd > 0) {
      return { kind: "wallet", walletType: "card" };
    }
    if (wallets.hermesos.availableMicroUsd > 0) {
      return { kind: "wallet", walletType: "hermesos" };
    }
  } catch {
    // Unfunded or wallet read error -> fail closed below.
  }

  return null;
}

function resolveModelName(requested?: string): string {
  const trimmed = requested?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed === "deepseek-4.1-flash" || trimmed === DEFAULT_LITE_MANAGED_VENICE_MODEL) {
    return DEFAULT_LITE_MANAGED_VENICE_MODEL;
  }
  if (trimmed === FALLBACK_VENICE_MODEL) {
    return FALLBACK_VENICE_MODEL;
  }
  return DEFAULT_LITE_MANAGED_VENICE_MODEL;
}

function computeMicroUsdCost(model: string, usage: { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined): number {
  const inputTokens =
    typeof usage?.prompt_tokens === "number" && Number.isFinite(usage.prompt_tokens) && usage.prompt_tokens >= 0
      ? Math.trunc(usage.prompt_tokens)
      : 0;
  const outputTokens =
    typeof usage?.completion_tokens === "number" && Number.isFinite(usage.completion_tokens) && usage.completion_tokens >= 0
      ? Math.trunc(usage.completion_tokens)
      : 0;

  try {
    const price = getVeniceChatModelPrice(model);
    const total =
      calculateVeniceTokenCostMicroUsd(inputTokens, price.inputMicroUsdPerMillion) +
      calculateVeniceTokenCostMicroUsd(outputTokens, price.outputMicroUsdPerMillion);
    return Math.max(MIN_CHARGE_MICRO_USD, total);
  } catch {
    return MIN_CHARGE_MICRO_USD;
  }
}

async function callVeniceOnce(params: {
  apiKey: string;
  model: string;
  messages: unknown[];
  tools?: unknown[];
  toolChoice?: unknown;
  maxTokens: number;
}): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number }> {
  const payload: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    max_tokens: params.maxTokens,
    stream: false,
    venice_parameters: { include_venice_system_prompt: false },
  };
  if (Array.isArray(params.tools) && params.tools.length > 0) {
    payload.tools = params.tools;
    payload.tool_choice = params.toolChoice ?? "auto";
  }

  const res = await fetch(VENICE_CHAT_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (!res.ok) {
    return { ok: false, status: res.status };
  }

  const body = (await res.json()) as Record<string, unknown>;
  return { ok: true, body };
}

export async function handleLiteManagedVeniceChat(
  input: LiteManagedChatInput,
): Promise<LiteManagedChatResult> {
  const funding = await resolveFundingSource(input.ownerId);
  if (!funding) {
    return { ok: false, status: 402, error: "managed_credits_required" };
  }

  const primaryModel = resolveModelName(input.requestedModel);
  const referenceId = `lite-chat:${randomUUID()}`;
  const upstreamKey = resolveManagedVeniceUpstreamKey({
    referenceId,
    model: primaryModel,
    endpoint: "/api/internal/lite-chat",
  });
  if (!upstreamKey) {
    return { ok: false, status: 503, error: "managed_venice_unconfigured" };
  }

  const maxTokens =
    typeof input.maxTokens === "number" && Number.isInteger(input.maxTokens)
      ? Math.min(1500, Math.max(1, input.maxTokens))
      : 1500;

  let usedModel = primaryModel;
  let attempt = await callVeniceOnce({
    apiKey: upstreamKey.key,
    model: primaryModel,
    messages: input.messages,
    tools: input.tools,
    toolChoice: input.toolChoice,
    maxTokens,
  });

  if (!attempt.ok && attempt.status >= 500 && primaryModel !== FALLBACK_VENICE_MODEL) {
    usedModel = FALLBACK_VENICE_MODEL;
    attempt = await callVeniceOnce({
      apiKey: upstreamKey.key,
      model: FALLBACK_VENICE_MODEL,
      messages: input.messages,
      tools: input.tools,
      toolChoice: input.toolChoice,
      maxTokens,
    });
  }

  if (!attempt.ok) {
    log.warn("Lite managed Venice upstream error", {
      source: "lite-managed-venice",
      userId: input.ownerId,
      model: usedModel,
      status: attempt.status,
    });
    return { ok: false, status: 502, error: "upstream_model_failed" };
  }

  const usage = attempt.body.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
  const costMicroUsd = computeMicroUsdCost(usedModel, usage);

  try {
    if (funding.kind === "starter_allowance") {
      await consumeCloudStarterAllowance({
        userId: input.ownerId,
        costMicroUsd,
      });
    } else {
      await debitManagedVeniceWallet({
        userId: input.ownerId,
        walletType: funding.walletType,
        amountMicroUsd: costMicroUsd,
        referenceId,
      });
    }
  } catch (err) {
    log.warn("Lite managed Venice settlement failed", {
      source: "lite-managed-venice",
      userId: input.ownerId,
      fundingKind: funding.kind,
      costMicroUsd,
      error: String(err),
    });
  }

  return { ok: true, status: 200, body: attempt.body };
}
