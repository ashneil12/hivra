import { randomUUID } from "node:crypto";
import { VENICE_RESPONSES_ENDPOINT, VENICE_RESPONSES_URL } from "./responses-protocol";

import { apiError } from "@/lib/api-response";
import { log } from "@/lib/logger";
import {
  getManagedVeniceWalletSummary,
  ManagedVeniceBalanceHeldError,
  ManagedVeniceInsufficientBalanceError,
  type ManagedVeniceWalletType,
} from "@/lib/billing/managed-venice-wallets";
import { ManagedVeniceSpendCapError } from "@/lib/billing/managed-venice-spend-caps";
import { managedVeniceSpendCapMessage } from "@/lib/billing/managed-venice-agent-spend-caps";
import {
  checkManagedVeniceAgentPrivateOnly,
  managedVenicePrivateOnlyResponse,
} from "@/lib/venice/agent-private-only";
import {
  UnsupportedVeniceModelError,
  checkVeniceChatPricingCatalogStaleness,
} from "@/lib/venice/pricing";
import {
  InvalidVeniceChatRequestError,
  estimateChatCompletionCost,
  type VenicePricingMap,
} from "@/lib/venice/cost-estimator";
import {
  managedVeniceBalanceHeldMessage,
  managedVeniceChatEstimateBody,
  reserveManagedVeniceChatWithinBalance,
  unbilledVeniceChatOption,
  unpricedVeniceChatFallbacks,
  type ManagedVeniceOutputCapPatch,
} from "@/lib/venice/chat-output-budget";
import {
  isManagedVeniceChatSurchargesEnabled,
  planManagedChatSurcharges,
  type ManagedChatSurchargeEvidence,
  type ManagedChatSurchargePlan,
} from "@/lib/venice/chat-surcharges";
import { tryGrantLaunchCredit } from "@/lib/venice/promo/service";
import { getVenicePricingMap } from "@/lib/venice/live-pricing";
import { getDashboardOrigin } from "@/lib/venice/managed-endpoints";
import { type VerifiedManagedVeniceProxyKey, verifyManagedVeniceProxyKey } from "@/lib/venice/proxy-keys";
import { resolveManagedVeniceUpstreamKey } from "@/lib/venice/upstream-keys";
import {
  captureManagedVeniceChatUsage,
  captureManagedVeniceObservedOutput,
  loadManagedVeniceReservationOwner,
  managedVeniceUsageCostMicroUsd,
  markManagedVeniceReconciliationRequired,
} from "@/lib/venice/proxy-settlement";

// SCRIPTURE_ANCHOR: venice-stream | Proverbs 18:4 | Verse: The words of a man's mouth are like deep waters. The fountain of wisdom is like a flowing brook.
export const VENICE_CHAT_COMPLETIONS_URL =
  "https://api.venice.ai/api/v1/chat/completions";

// Single source of truth for the chat proxy's authorize + settle steps so the
// in-Vercel route (`/api/managed-venice/v1/chat/completions`) and the off-Vercel
// Cloudflare Worker path (`/api/managed-venice/internal/{authorize,settle}`)
// can NEVER drift on wallet/billing semantics. The Worker holds the long-lived
// streaming connection (cheap edge egress) while these two short calls keep all
// reservation/settlement logic on Vercel against Supabase. See
// docs/PRODUCT-ARCHITECTURE.md.

export function managedVeniceTopUpUrl(walletType: ManagedVeniceWalletType) {
  const wallet = walletType === "card" ? "card" : "hermesos";
  return `${getDashboardOrigin()}/dashboard/billing?managedVenice=deposit&wallet=${wallet}`;
}

function openAiCompatibleError(params: {
  message: string;
  status: number;
  code: string;
  type: string;
  param?: string | null;
}) {
  return new Response(
    JSON.stringify({
      error: {
        message: params.message,
        type: params.type,
        param: params.param ?? null,
        code: params.code,
      },
    }),
    {
      status: params.status,
      headers: { "Content-Type": "application/json" },
    }
  );
}

interface AuthorizedManagedVeniceChat {
  referenceId: string;
  reservationId: string;
  /** Resolved upstream Venice key for THIS request (pool selection stays centralized). */
  upstreamKey: string;
  upstreamUrl: string;
  walletType: ManagedVeniceWalletType;
  userId: string;
  proxyKeyId: string;
  model: string;
  pricingMap: VenicePricingMap;
  pricingSource: string;
  liveModelCount: number;
  /**
   * Output-cap fields to overwrite in the caller's body before it is sent to
   * Venice, so the forwarded request cannot generate more than was held. Empty
   * when the body goes out as sent. Always empty when `allowBodyRewrite` was
   * false. Every forwarder MUST apply it.
   */
  bodyPatch: ManagedVeniceOutputCapPatch;
  /**
   * The billed options (web search, scraping, X search) this request was held
   * for, or null: always null with MANAGED_VENICE_CHAT_SURCHARGES_ENABLED off.
   * When set, the forwarder passes Venice's cost evidence to settlement.
   */
  surcharge?: ManagedChatSurchargePlan | null;
}

export type AuthorizeManagedVeniceChatResult =
  | { ok: true; value: AuthorizedManagedVeniceChat }
  // `response` is the verbatim error (401/400/402/503) to relay to the caller
  // (and, through the Worker, to the box). OpenAI-compatible bodies preserved.
  | { ok: false; response: Response };

let lastWarnedStaleCatalogAt: string | null = null;

const REFERENCE_ID_PATTERN =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requestsStrippedThinking(body: Record<string, unknown>): boolean {
  const veniceParameters = body.venice_parameters;
  if (!veniceParameters || typeof veniceParameters !== "object" || Array.isArray(veniceParameters)) return false;
  const strip = (veniceParameters as Record<string, unknown>).strip_thinking_response;
  return strip !== undefined && strip !== null && strip !== false;
}

/**
 * Verify the proxy key, validate the model, fetch live pricing, reserve wallet
 * funds (enforcing balance + spend caps), and resolve the upstream Venice key.
 * Everything up to — but not including — the upstream fetch. Returns either an
 * authorized context or the exact error Response to relay.
 */
export async function authorizeManagedVeniceChat(params: {
  plaintextKey: string | null;
  body: Record<string, unknown>;
  protocol?: "responses";
  /**
   * Whether the caller forwards `{...body, ...bodyPatch}`. Default true. The
   * off-Vercel Worker sets it only once it applies the patch; until then its
   * requests hold their full worst case and are never given a lower cap.
   */
  allowBodyRewrite?: boolean;
  /**
   * The Cloudflare Worker chooses the hold's reference (a fresh UUID) before
   * it calls authorize, so it can release the hold even when the authorize
   * response never reaches it. Omitted, a reference is generated here.
   */
  referenceId?: string;
  liteCanaryQa?: { ownerId: string; proxyKeyId: string; permitKey?: VerifiedManagedVeniceProxyKey };
  /** The caller the inference Worker saw, for the key-to-computer binding. Omitted for direct requests. */
  caller?: import("./key-binding").KeyBindingCaller;
}): Promise<AuthorizeManagedVeniceChatResult> {
  if (params.referenceId !== undefined && !REFERENCE_ID_PATTERN.test(params.referenceId)) {
    return {
      ok: false,
      response: apiError("Invalid request reference.", 400, {
        failureType: "managed_venice_invalid_reference_id",
      }),
    };
  }
  const { plaintextKey, body } = params;
  const protocol = params.protocol === "responses" ? "responses" : "chat";

  const permitKey = params.liteCanaryQa?.permitKey;
  if (!plaintextKey && !permitKey) {
    return { ok: false, response: apiError("Unauthorized", 401) };
  }

  const verifiedKey = permitKey ?? (plaintextKey ? await verifyManagedVeniceProxyKey({ plaintextKey, ...(params.caller ? { caller: params.caller } : {}) }) : null);
  if (!verifiedKey) {
    return { ok: false, response: apiError("Unauthorized", 401) };
  }

  if (params.liteCanaryQa && (
    verifiedKey.userId !== params.liteCanaryQa.ownerId ||
    verifiedKey.id !== params.liteCanaryQa.proxyKeyId ||
    verifiedKey.defaultWalletType !== "card" ||
    body.stream !== false ||
    protocol !== "chat"
  )) {
    return { ok: false, response: apiError("Unauthorized", 401) };
  }
  if (typeof body.model !== "string" || !body.model.trim()) {
    return { ok: false, response: apiError("Model is required.", 400) };
  }
  // Venice leaves a reasoning model's thinking out of the stream when asked
  // to strip it, so a stream whose usage frame never arrives could not be
  // charged for it (security review 2026-09, #167 second review).
  if (requestsStrippedThinking(body)) {
    return {
      ok: false,
      response: apiError(
        "venice_parameters.strip_thinking_response is not supported on managed Venice. Use disable_thinking to skip reasoning.",
        400,
        { failureType: "managed_venice_strip_thinking_unsupported" }
      ),
    };
  }
  const endpoint = protocol === "responses" ? VENICE_RESPONSES_ENDPOINT : "/api/v1/chat/completions";

  // Options Venice bills outside token usage cannot be covered by a token
  // hold. (The Responses allowlist already refuses every one of them.)
  //
  // With MANAGED_VENICE_CHAT_SURCHARGES_ENABLED (default OFF) web search,
  // scraping and X search are priced instead: held on top of the token hold
  // and charged at settlement (chat-surcharges.ts). Whatever cannot be priced
  // (model fallbacks, an unreviewed venice_parameters option, an unknown tool
  // type) is still refused here, before any hold: the Worker forwards its own
  // copy of the body, so this is the only control on that path.
  let surcharge: ManagedChatSurchargePlan | null = null;
  let unbilled: string | null = null;
  if (protocol === "chat" && isManagedVeniceChatSurchargesEnabled()) {
    unbilled = unpricedVeniceChatFallbacks(body);
    if (!unbilled) {
      const planned = planManagedChatSurcharges(body);
      if (!planned.ok) {
        return {
          ok: false,
          response: openAiCompatibleError({
            status: 400,
            code: "managed_venice_unpriced_option",
            type: "invalid_request_error",
            message: planned.error,
          }),
        };
      }
      surcharge = planned.plan;
    }
  } else if (protocol === "chat") {
    unbilled = unbilledVeniceChatOption(body);
  }
  if (unbilled) {
    return {
      ok: false,
      response: openAiCompatibleError({
        status: 400,
        code: "managed_venice_unsupported_option",
        type: "invalid_request_error",
        param: unbilled,
        message:
          `${unbilled} is not available on managed Venice: Venice bills it separately ` +
          `from tokens. Remove it or use your own Venice key.`,
      }),
    };
  }

  if (params.liteCanaryQa && !permitKey && (await getManagedVeniceWalletSummary(verifiedKey.userId)).card.availableMicroUsd <= 0) {
    return { ok: false, response: openAiCompatibleError({
      status: 402, code: "managed_venice_insufficient_balance", type: "billing_error",
      message: "Top up LLM credits before sending a managed reply.",
    }) };
  }

  // Live Venice pricing — fetched + cached at module level for 5 minutes.
  // Cache hits cost ~6× less than full input on most models; without this
  // every cache-served token bills at the input rate and we over-bill users.
  // Static catalog is the fallback when /v1/models is unreachable.
  const livePricing = await getVenicePricingMap();
  const pricingMap = livePricing.map;

  let unsizedInputParts = 0;
  try {
    ({ unsizedInputParts } = estimateChatCompletionCost(managedVeniceChatEstimateBody(protocol, body), pricingMap));
  } catch (error) {
    if (error instanceof UnsupportedVeniceModelError) {
      return {
        ok: false,
        response: apiError("Unsupported Venice model.", 400, {
          failureType: "managed_venice_unsupported_model",
        }),
      };
    }
    if (error instanceof InvalidVeniceChatRequestError) {
      return {
        ok: false,
        response: openAiCompatibleError({
          status: 400,
          code: "invalid_request",
          type: "invalid_request_error",
          message: error.message,
        }),
      };
    }
    throw error;
  }

  // "Private models only": an agent whose owner turned it on may call only
  // models Venice marks private. Checked here, after the model is known to be
  // a real one and before any hold, so chat, Responses and the off-Vercel
  // Worker (which authorizes through this function) are all covered. A no-op
  // while MANAGED_VENICE_AGENT_PRIVATE_ONLY_ENABLED is off.
  const privateOnly = await checkManagedVeniceAgentPrivateOnly({
    key: verifiedKey,
    model: body.model,
    endpoint,
    source: "managed-venice-chat",
  });
  if (!privateOnly.allowed) {
    return { ok: false, response: managedVenicePrivateOnlyResponse(privateOnly) };
  }

  // Catalog staleness check. We don't fail closed — Venice may have re-priced
  // models since our last snapshot and we'd rather charge the old rate than
  // 503 the user. But page hard so the operator can refresh the catalog
  // before the drift compounds across many requests.
  const staleness = checkVeniceChatPricingCatalogStaleness();
  // Warn once per catalog snapshot per process, not on every request.
  if (staleness.stale && staleness.updatedAt !== lastWarnedStaleCatalogAt) {
    lastWarnedStaleCatalogAt = staleness.updatedAt;
    log.error(
      "Managed Venice pricing catalog is stale; settlements may drift from Venice's live prices",
      new Error("managed_venice_pricing_catalog_stale"),
      {
        source: "managed-venice-chat",
        route: "/api/managed-venice/v1/chat/completions",
        method: "POST",
        failureType: "managed_venice_pricing_catalog_stale",
        catalogUpdatedAt: staleness.updatedAt,
        catalogAgeDays: staleness.ageDays,
        catalogMaxAgeDays: staleness.maxAgeDays,
        model: body.model,
        userId: verifiedKey.userId,
        proxyKeyId: verifiedKey.id,
      }
    );
  }

  const referenceId = params.referenceId ?? randomUUID();
  // A caller-chosen reference must be new, for every user: reusing one would
  // find the old (possibly settled) hold and forward a request with nothing
  // held for it, or touch another user's hold (#167 second review).
  if (params.referenceId && (await loadManagedVeniceReservationOwner(params.referenceId))) {
    return {
      ok: false,
      response: apiError("Duplicate request reference.", 409, {
        failureType: "managed_venice_duplicate_reference_id",
      }),
    };
  }
  const serverKey = resolveManagedVeniceUpstreamKey({
    referenceId,
    proxyKeyId: verifiedKey.id,
    model: body.model,
    endpoint,
  })?.key;
  if (!serverKey) {
    return {
      ok: false,
      response: apiError("Managed Venice is not configured.", 503, {
        failureType: "managed_venice_server_key_missing",
      }),
    };
  }

  const walletType = verifiedKey.defaultWalletType ?? "hermesos";

  // A card-wallet user who redeemed the Venice code before their key was minted
  // gets the launch credit on their first request (flag-gated, best-effort).
  if (walletType === "card" && !params.liteCanaryQa) {
    await tryGrantLaunchCredit({ userId: verifiedKey.userId });
  }

  let budgeted: Awaited<ReturnType<typeof reserveManagedVeniceChatWithinBalance>>;
  try {
    budgeted = await reserveManagedVeniceChatWithinBalance({
      userId: verifiedKey.userId,
      ...(permitKey ? { existingWalletAccountId: permitKey.accountId } : {}),
      proxyKeyId: verifiedKey.id,
      walletType,
      referenceId,
      protocol,
      body,
      pricingMap,
      allowBodyRewrite: params.allowBodyRewrite !== false,
      ...(surcharge ? { surcharge } : {}),
      route: protocol === "responses" ? "/api/managed-venice/v1/responses" : "/api/managed-venice/v1/chat/completions",
    });
  } catch (error) {
    if (error instanceof ManagedVeniceSpendCapError) {
      // Protective cap, not an empty wallet — the key stays active; the user
      // (or ops) raises the cap or waits for the month to roll over.
      log.warn("Managed Venice request blocked by a spend cap", {
        source: "managed-venice-chat",
        route: "/api/managed-venice/v1/chat/completions",
        method: "POST",
        failureType: "managed_venice_spend_cap_reached",
        userId: verifiedKey.userId,
        proxyKeyId: verifiedKey.id,
        walletType,
        capMicroUsd: error.capMicroUsd,
        spentMicroUsd: error.spentMicroUsd,
      });
      return {
        ok: false,
        response: openAiCompatibleError({
          status: 402,
          code: "managed_venice_spend_cap_reached",
          type: "billing_error",
          message: managedVeniceSpendCapMessage(error, managedVeniceTopUpUrl(walletType)),
        }),
      };
    }
    if (error instanceof ManagedVeniceBalanceHeldError) {
      const topUpUrl = managedVeniceTopUpUrl(walletType);
      log.warn("Managed Venice request refused: the wallet balance is held by requests still running", {
        source: "managed-venice-chat",
        route: "/api/managed-venice/v1/chat/completions",
        method: "POST",
        failureType: "managed_venice_balance_held",
        userId: verifiedKey.userId,
        proxyKeyId: verifiedKey.id,
        walletType,
        heldMicroUsd: error.heldMicroUsd,
        availableMicroUsd: error.balance?.availableMicroUsd ?? null,
      });
      return {
        ok: false,
        response: openAiCompatibleError({
          status: 402,
          code: "managed_venice_insufficient_balance",
          type: "billing_error",
          message: managedVeniceBalanceHeldMessage(error, topUpUrl),
        }),
      };
    }
    if (error instanceof ManagedVeniceInsufficientBalanceError) {
      const topUpUrl = managedVeniceTopUpUrl(walletType);
      log.warn("Managed Venice proxy key blocked by insufficient wallet balance", {
        source: "managed-venice-chat",
        route: "/api/managed-venice/v1/chat/completions",
        method: "POST",
        failureType: "managed_venice_insufficient_balance",
        userId: verifiedKey.userId,
        proxyKeyId: verifiedKey.id,
        walletType,
        unsizedInputParts,
      });
      // A video or file part holds the model's whole context window
      // (cost-estimator.ts), which can be far more than the text around it.
      const unsizedNote = unsizedInputParts
        ? ` This request includes a video, file or other part whose size Hivra cannot see, ` +
          `so it needs credits for the model's whole context window.`
        : "";
      return {
        ok: false,
        response: openAiCompatibleError({
          status: 402,
          code: "managed_venice_insufficient_balance",
          type: "billing_error",
          message:
            `Insufficient managed Venice LLM credits.${unsizedNote} Top up LLM credits in Hivra ` +
            `to keep this proxy key active: ${topUpUrl}`,
        }),
      };
    }
    throw error;
  }

  return {
    ok: true,
    value: {
      referenceId,
      reservationId: budgeted.reservation.reservationId,
      upstreamKey: serverKey,
      upstreamUrl: protocol === "responses" ? VENICE_RESPONSES_URL : VENICE_CHAT_COMPLETIONS_URL,
      walletType,
      userId: verifiedKey.userId,
      proxyKeyId: verifiedKey.id,
      model: body.model,
      pricingMap,
      pricingSource: livePricing.source,
      liveModelCount: livePricing.liveModelCount,
      bodyPatch: budgeted.bodyPatch,
      surcharge,
    },
  };
}

/**
 * Settle a streamed chat completion against its reservation, given the `usage`
 * frame the streamer extracted (or null if none was seen). Mirrors the inline
 * settlement of the chat route (stream-settlement.ts):
 *  - usage present  -> capture actual cost (closes the hold; overage debited)
 *  - usage missing  -> capture the input estimate plus `observedOutputTokens`,
 *                      the output the Worker read from Venice (past the hold,
 *                      as an overage); key stays live
 *  - capture throws -> file reconciliation with the reported cost (the
 *                      stale-hold sweep charges it); key stays live
 * A Worker from before observed output was counted sends no
 * `observedOutputTokens`; its usage-less streams are filed for the sweep,
 * which charges the hold's estimate.
 *
 * Throws only when nothing could be written (not even the reconciliation
 * item), so the settle route answers 5xx and the Worker retries.
 *
 * Used by the off-Vercel Worker via /api/managed-venice/internal/settle. The
 * `pricingMap` defaults to the live (module-cached) map; within the 5-minute
 * cache window this is the same map authorize used, so the settled cost matches
 * what an inline settlement would have charged.
 */
export async function settleManagedVeniceChatUsage(params: {
  userId: string;
  proxyKeyId: string;
  walletType: ManagedVeniceWalletType;
  referenceId: string;
  model: string;
  upstreamStatus: number;
  usage: unknown;
  observedOutputTokens?: number | null;
  cause?: string | null;
  pricingMap?: VenicePricingMap;
  /** Venice's `cost` and web-search citations, for billed options (chat-surcharges.ts). */
  surchargeEvidence?: ManagedChatSurchargeEvidence;
}): Promise<{ settled: boolean; reconciled: boolean }> {
  const pricingMap =
    params.pricingMap ?? (await getVenicePricingMap()).map;
  const cause = params.cause || "completed";

  if (params.usage != null) {
    try {
      await captureManagedVeniceChatUsage({
        userId: params.userId,
        proxyKeyId: params.proxyKeyId,
        walletType: params.walletType,
        referenceId: params.referenceId,
        model: params.model,
        upstreamStatus: params.upstreamStatus,
        usage: params.usage,
        pricingMap,
        ...(params.surchargeEvidence ? { surchargeEvidence: params.surchargeEvidence } : {}),
      });
      return { settled: true, reconciled: false };
    } catch (error) {
      await markManagedVeniceReconciliationRequired({
        userId: params.userId,
        proxyKeyId: params.proxyKeyId,
        referenceId: params.referenceId,
        reason: "managed_venice_stream_settlement_failed",
        metadata: {
          model: params.model,
          upstreamStatus: params.upstreamStatus,
          cause,
          errorType: error instanceof Error ? error.name : typeof error,
          usageCostMicroUsd: managedVeniceUsageCostMicroUsd({ model: params.model, usage: params.usage, pricingMap }),
          observedOutputTokens: params.observedOutputTokens ?? null,
        },
        // Our settlement code threw on an otherwise-successful stream. That's
        // our bug to reconcile, not the user's to be denied service over.
        pauseKey: false,
      });
      return { settled: false, reconciled: true };
    }
  }

  const reconciliationReason =
    cause === "completed" ? "managed_venice_missing_stream_usage" : "managed_venice_stream_settlement_failed";
  if (typeof params.observedOutputTokens === "number") {
    const observed = await captureManagedVeniceObservedOutput({
      userId: params.userId,
      proxyKeyId: params.proxyKeyId,
      referenceId: params.referenceId,
      model: params.model,
      upstreamStatus: params.upstreamStatus,
      observedOutputTokens: params.observedOutputTokens,
      cause,
      reconciliationReason,
      source: "managed-venice-internal-settle",
    });
    if (observed.outcome === "unfiled") {
      throw new Error("Managed Venice could not charge or file a usage-less stream");
    }
    return {
      settled: observed.outcome === "captured" || observed.outcome === "already_settled",
      reconciled: observed.outcome === "filed_for_sweep",
    };
  }

  await markManagedVeniceReconciliationRequired({
    userId: params.userId,
    proxyKeyId: params.proxyKeyId,
    referenceId: params.referenceId,
    reason: reconciliationReason,
    metadata: { model: params.model, upstreamStatus: params.upstreamStatus, cause },
    // Upstream succeeded; we just couldn't read a usage frame. The hold is
    // still held and the stale-hold sweep charges its estimate. Don't brick
    // the key over a telemetry gap.
    pauseKey: false,
  });
  return { settled: false, reconciled: true };
}
