import { supabaseAdmin } from "@/lib/supabase";
import {
  decryptInstanceBankrApiKey,
  getBankrWalletForInstance,
  getBankrWalletForOwner,
  instanceBankrWalletPublicSummary,
  upsertWithdrawalRecipient,
  type BankrWalletOwner,
  type InstanceBankrWalletPublicSummary,
  type InstanceBankrWalletRecord,
  type SupabaseLike,
} from "@/lib/billing/bankr-instance-wallets";
import {
  BASE_CHAIN_ID,
  fetchTokenBalance,
  fetchHermesTokenBalance,
  formatRawTokenBalance,
  HERMESOS_TOKEN_ADDRESS,
  HERMESOS_TOKEN_DECIMALS,
  normalizeEvmAddress,
  parseTokenAmountToRaw,
  platformTokenBalanceConfig,
} from "@/lib/billing/token-holdings";
import { getActiveHivraToken } from "@/lib/billing/token-registry";
import { BankrTransferHttpError, submitBankrTransfer } from "@/lib/billing/bankr-withdraw";

/**
 * Only an explicit 4xx from Bankr (other than a request timeout) proves the
 * transfer was refused before anything was broadcast. Any other throw leaves
 * the outcome unknown, so the withdrawal claim must stay held.
 */
function transferRefusedBeforeSend(err: unknown): boolean {
  return err instanceof BankrTransferHttpError && err.status >= 400 && err.status < 500 && err.status !== 408;
}
import {
  withdrawDestinationHeldMessage,
  withdrawDestinationHeldUntil,
} from "@/lib/billing/withdraw-destination-policy";
import { log } from "@/lib/logger";

type JsonRpcFetch = typeof fetch;

type QueryError = { code?: string; message?: string; details?: string; hint?: string } | null;

export type InstanceBankrWithdrawAsset = "HERMESOS" | "ETH" | "HIVRA";

const BASE_ETH_DECIMALS = 18;
const BANKR_NATIVE_TOKEN_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEFAULT_BASE_RPC_URL = "https://mainnet.base.org";
const MAX_TOKEN_DECIMALS = 36;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
  };
}

type ClaimTable = {
  insert: (...args: unknown[]) => {
    select: (...args: unknown[]) => {
      single: () => Promise<{ data: unknown; error: QueryError }>;
    };
  };
  update: (...args: unknown[]) => {
    eq: (...args: unknown[]) => Promise<{ error: QueryError }>;
  };
};

export interface InstanceBankrWithdrawResult {
  status:
    | "submitted"
    | "invalid_token"
    | "invalid_amount"
    | "insufficient_balance"
    | "no_wallet"
    | "no_balance"
    | "no_withdrawal_destination"
    | "not_configured"
    | "transfer_failed"
    | "already_in_flight"
    | "destination_cooling_down"
    | "recipient_not_destination";
  txHash?: string | null;
  /** destination_cooling_down: when the saved destination can first receive funds. */
  availableAt?: string;
  amountRaw?: string;
  amountDisplay?: string;
  recipientAddress?: string;
  wallet?: InstanceBankrWalletPublicSummary | null;
  errorMessage?: string;
}

export interface BaseWithdrawalToken {
  symbol: string;
  tokenAddress: string | null;
  decimals: number;
}

function claimTable(db: SupabaseLike): ClaimTable {
  return db.from("bankr_withdrawals") as ClaimTable;
}

/**
 * A destination saved within the cooldown cannot receive anything yet
 * (withdraw-destination-policy.ts). Checked before any claim, key or
 * transfer, so a held withdrawal leaves no trace but the refusal.
 */
function destinationHold(record: InstanceBankrWalletRecord): InstanceBankrWithdrawResult | null {
  const heldUntil = withdrawDestinationHeldUntil(record.withdrawalDestinationSetAt);
  if (!heldUntil) return null;
  return {
    status: "destination_cooling_down",
    availableAt: heldUntil.toISOString(),
    errorMessage: withdrawDestinationHeldMessage(heldUntil),
  };
}

function withdrawalClaimPayload(
  params: {
    userId: string;
    amountRaw: string;
    recipient: string;
    chain: "base";
    tokenSymbol: string;
    tokenAddress: string | null;
    tokenDecimals: number;
  },
  includeTokenMetadata: boolean
) {
  return {
    user_id: params.userId,
    status: "in_flight",
    amount_raw: params.amountRaw,
    recipient: params.recipient,
    ...(includeTokenMetadata
      ? {
          chain: params.chain,
          token_symbol: params.tokenSymbol,
          token_address: params.tokenAddress,
          token_decimals: params.tokenDecimals,
        }
      : {}),
  };
}

function isWithdrawalClaimTokenSchemaDrift(error: QueryError): boolean {
  if (!error) return false;
  const text = `${error.message ?? ""} ${error.details ?? ""} ${error.hint ?? ""}`.toLowerCase();
  return (
    text.includes("bankr_withdrawals") &&
    text.includes("schema cache") &&
    ["chain", "token_symbol", "token_address", "token_decimals"].some((column) => text.includes(column))
  );
}

function getBaseRpcUrl(env: Record<string, string | undefined> = process.env) {
  return (
    env.HERMES_BASE_RPC_URL?.trim() ||
    env.BASE_RPC_URL?.trim() ||
    DEFAULT_BASE_RPC_URL
  );
}

async function rpcCall<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl: JsonRpcFetch
): Promise<T> {
  const response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });

  if (!response.ok) {
    throw new Error(`Base RPC request failed with status ${response.status}`);
  }

  const payload = (await response.json()) as JsonRpcResponse;
  if (payload.error) {
    throw new Error(payload.error.message || "Base RPC returned an error");
  }

  return payload.result as T;
}

function decodeBaseEthBalanceResult(result: unknown) {
  if (typeof result !== "string" || !/^0x[a-fA-F0-9]+$/.test(result)) {
    throw new Error("Invalid Base ETH balance RPC result");
  }

  return BigInt(result).toString();
}

async function fetchBaseEthBalance(params: {
  walletAddress: string;
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
  env?: Record<string, string | undefined>;
}) {
  const normalizedAddress = normalizeEvmAddress(params.walletAddress);
  const rpcUrl = params.rpcUrl || getBaseRpcUrl(params.env);
  const fetchImpl = params.fetchImpl || (fetch as unknown as JsonRpcFetch);
  const balanceRaw = decodeBaseEthBalanceResult(
    await rpcCall<string>(rpcUrl, "eth_getBalance", [normalizedAddress, "latest"], fetchImpl)
  );

  return {
    balanceRaw,
    balanceDisplay: formatRawTokenBalance(balanceRaw, BASE_ETH_DECIMALS),
  };
}

async function createWithdrawalClaim(params: {
  userId: string;
  amountRaw: string;
  recipient: string;
  chain: "base";
  tokenSymbol: string;
  tokenAddress: string | null;
  tokenDecimals: number;
  db: SupabaseLike | null | undefined;
}): Promise<{ claimId: string | null; result?: InstanceBankrWithdrawResult }> {
  // Fail closed if there's no DB client. The `bankr_withdrawals` in-flight
  // claim row is the only cross-process double-withdraw guard (the in-memory
  // lock in the route is per-container and useless across serverless
  // instances). Returning `{ claimId: null }` here would let the caller fall
  // through to submitBankrTransfer with NO lock — refuse instead, mirroring
  // the user-wallet withdraw path (bankr-withdraw.ts).
  if (!params.db) {
    return {
      claimId: null,
      result: {
        status: "transfer_failed",
        errorMessage:
          "Agent wallet withdraw is temporarily unavailable (database not configured).",
      },
    };
  }

  const { data, error } = await claimTable(params.db)
    .insert(withdrawalClaimPayload(params, true))
    .select("id")
    .single();

  if (!error) {
    const claimId = typeof (data as { id?: unknown } | null)?.id === "string" ? (data as { id: string }).id : null;
    if (!claimId) {
      return {
        claimId: null,
        result: {
          status: "transfer_failed",
          errorMessage: "Failed to record withdrawal claim: missing claim id",
        },
      };
    }
    return { claimId };
  }

  if (isWithdrawalClaimTokenSchemaDrift(error)) {
    log.warn("withdrawal claim schema cache missing token columns; retrying legacy claim insert", {
      source: "agent-wallet-withdraw",
      failureType: "agent_wallet_withdraw_claim_schema_drift",
      userId: params.userId,
      tokenSymbol: params.tokenSymbol,
      missingColumnError: error.message ?? null,
    });

    const legacy = await claimTable(params.db)
      .insert(withdrawalClaimPayload(params, false))
      .select("id")
      .single();

    if (!legacy.error) {
      const claimId = typeof (legacy.data as { id?: unknown } | null)?.id === "string"
        ? (legacy.data as { id: string }).id
        : null;
      if (!claimId) {
        return {
          claimId: null,
          result: {
            status: "transfer_failed",
            errorMessage: "Failed to record withdrawal claim: missing claim id",
          },
        };
      }
      return { claimId };
    }

    if (legacy.error.code === "23505") {
      return {
        claimId: null,
        result: {
          status: "already_in_flight",
          errorMessage: "A withdraw is already in flight for this account. Wait for it to settle before retrying.",
        },
      };
    }

    return {
      claimId: null,
      result: {
        status: "transfer_failed",
        errorMessage: `Failed to record withdrawal claim: ${legacy.error.message ?? "unknown error"}`,
      },
    };
  }

  if (error.code === "23505") {
    return {
      claimId: null,
      result: {
        status: "already_in_flight",
        errorMessage: "A withdraw is already in flight for this account. Wait for it to settle before retrying.",
      },
    };
  }

  return {
    claimId: null,
    result: {
      status: "transfer_failed",
      errorMessage: `Failed to record withdrawal claim: ${error.message ?? "unknown error"}`,
    },
  };
}

async function finalizeWithdrawalClaim(params: {
  claimId: string | null;
  db: SupabaseLike | null | undefined;
  status: "submitted" | "failed" | "cancelled";
  txHash?: string | null;
  errorMessage?: string | null;
}) {
  if (!params.db || !params.claimId) return;

  try {
    const { error } = await claimTable(params.db)
      .update({
        status: params.status,
        tx_hash: params.txHash ?? null,
        error_message: params.errorMessage ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", params.claimId);

    if (error) {
      log.error(
        "withdrawal claim release failed; in_flight lock may be stuck",
        error,
        {
          source: "bankr-instance-withdraw",
          failureType: "withdrawal_claim_release_failed",
          claimId: params.claimId,
          finalStatus: params.status,
          txHash: params.txHash ?? null,
        }
      );
    }
  } catch (releaseErr) {
    log.error(
      "withdrawal claim release failed; in_flight lock may be stuck",
      releaseErr,
      {
        source: "bankr-instance-withdraw",
        failureType: "withdrawal_claim_release_failed",
        claimId: params.claimId,
        finalStatus: params.status,
        txHash: params.txHash ?? null,
      }
    );
  }
}

async function executeClaimedTransfer(params: {
  claimId: string | null;
  db: SupabaseLike | null | undefined;
  userId: string;
  amountRaw: string;
  amountDisplay: string;
  recipient: string;
  beforeTransfer?: (claimId: string) => Promise<void>;
  submit: () => Promise<string | null>;
}): Promise<{ ok: true; txHash: string | null } | { ok: false; result: InstanceBankrWithdrawResult }> {
  if (params.beforeTransfer) {
    try {
      if (!params.claimId) throw new Error("Withdrawal claim was not recorded");
      await params.beforeTransfer(params.claimId);
    } catch (prepareErr) {
      const errorMessage = prepareErr instanceof Error ? prepareErr.message : String(prepareErr);
      log.error("agent wallet withdrawal pre-transfer failed; releasing in_flight claim", prepareErr, {
        source: "bankr-instance-withdraw",
        failureType: "withdrawal_pre_transfer_failed",
        claimId: params.claimId,
        userId: params.userId,
      });
      await finalizeWithdrawalClaim({
        claimId: params.claimId,
        db: params.db,
        status: "cancelled",
        errorMessage,
      });
      return {
        ok: false,
        result: {
          status: "transfer_failed",
          errorMessage,
          amountRaw: params.amountRaw,
          amountDisplay: params.amountDisplay,
          recipientAddress: params.recipient,
        },
      };
    }
  }

  let txHash: string | null;
  try {
    txHash = await params.submit();
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (!transferRefusedBeforeSend(err)) {
      // The transfer may already have reached Bankr: keep the in-flight claim
      // held so a retry cannot send the funds a second time.
      log.error("agent wallet withdrawal transfer outcome uncertain; keeping in_flight claim held", err, {
        source: "bankr-instance-withdraw",
        failureType: "withdrawal_transfer_outcome_uncertain",
        claimId: params.claimId,
        userId: params.userId,
        recipientAddress: params.recipient,
        amountRaw: params.amountRaw,
      });
      return {
        ok: false,
        result: {
          status: "transfer_failed",
          errorMessage: `Withdrawal pending verification: ${errorMessage}. Withdrawals stay locked until the outcome is confirmed; try again later.`,
          amountRaw: params.amountRaw,
          amountDisplay: params.amountDisplay,
          recipientAddress: params.recipient,
        },
      };
    }
    await finalizeWithdrawalClaim({
      claimId: params.claimId,
      db: params.db,
      status: "failed",
      errorMessage,
    });
    return {
      ok: false,
      result: {
        status: "transfer_failed",
        errorMessage,
        amountRaw: params.amountRaw,
        amountDisplay: params.amountDisplay,
        recipientAddress: params.recipient,
      },
    };
  }

  await finalizeWithdrawalClaim({
    claimId: params.claimId,
    db: params.db,
    status: "submitted",
    txHash,
  });

  return { ok: true, txHash };
}

type WithdrawForInstanceParams = {
  instanceId: string;
  /** Clock for the $HIVRA live check (tests). */
  now?: Date;
  userId: string;
  expectedRecipient?: string;
  amountDisplay: string;
  beforeTransfer?: (claimId: string) => Promise<void>;
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
  env?: Record<string, string | undefined>;
  db?: SupabaseLike | null;
};

interface WithdrawAssetConfig {
  displayName: string;
  decimals: number;
  bankrTokenAddress: string;
  isNativeToken: boolean;
  readBalance: (params: {
    walletAddress: string;
    rpcUrl?: string;
    fetchImpl?: JsonRpcFetch;
    env?: Record<string, string | undefined>;
  }) => Promise<{ balanceRaw: string; balanceDisplay: string }>;
}

const WITHDRAW_ASSETS: Record<Exclude<InstanceBankrWithdrawAsset, "HIVRA">, WithdrawAssetConfig> = {
  HERMESOS: {
    displayName: "HERMESOS",
    decimals: HERMESOS_TOKEN_DECIMALS,
    bankrTokenAddress: HERMESOS_TOKEN_ADDRESS,
    isNativeToken: false,
    readBalance: fetchHermesTokenBalance,
  },
  ETH: {
    displayName: "Base ETH",
    decimals: BASE_ETH_DECIMALS,
    bankrTokenAddress: BANKR_NATIVE_TOKEN_ADDRESS,
    isNativeToken: true,
    readBalance: fetchBaseEthBalance,
  },
};

/**
 * Withdraw config for an asset selector, or null when it is not withdrawable
 * now. $HIVRA's contract, decimals and symbol come from the token registry
 * (hivra-token-launch.ts), never a copy here.
 */
function resolveWithdrawAsset(
  asset: InstanceBankrWithdrawAsset,
  now: Date = new Date()
): WithdrawAssetConfig | null {
  if (asset !== "HIVRA") return WITHDRAW_ASSETS[asset];
  const hivra = getActiveHivraToken(now);
  if (!hivra) return null;
  const balanceConfig = platformTokenBalanceConfig(hivra);
  return {
    displayName: hivra.displayUnit,
    decimals: hivra.decimals,
    bankrTokenAddress: hivra.address,
    isNativeToken: false,
    readBalance: (readParams) => fetchTokenBalance({ ...readParams, token: balanceConfig }),
  };
}

function normalizeWithdrawalToken(token: BaseWithdrawalToken): BaseWithdrawalToken & {
  bankrTokenAddress: string;
  isNativeToken: boolean;
} {
  const symbol = token.symbol.trim().toUpperCase();
  if (!/^[A-Z0-9._-]{1,24}$/.test(symbol)) {
    throw new Error("Invalid Base token symbol");
  }
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > MAX_TOKEN_DECIMALS) {
    throw new Error("Invalid Base token decimals");
  }

  const rawTokenAddress = token.tokenAddress?.trim() || null;
  const normalizedTokenAddress = rawTokenAddress ? normalizeEvmAddress(rawTokenAddress) : null;
  const isNativeToken =
    !normalizedTokenAddress ||
    normalizedTokenAddress === BANKR_NATIVE_TOKEN_ADDRESS;

  if (isNativeToken) {
    if (symbol !== "ETH") {
      throw new Error("Native Base withdrawals must use ETH as the token symbol");
    }
    return {
      symbol: "ETH",
      tokenAddress: null,
      decimals: BASE_ETH_DECIMALS,
      bankrTokenAddress: BANKR_NATIVE_TOKEN_ADDRESS,
      isNativeToken: true,
    };
  }

  return {
    symbol,
    tokenAddress: normalizedTokenAddress,
    decimals: token.decimals,
    bankrTokenAddress: normalizedTokenAddress,
    isNativeToken: false,
  };
}

async function readBaseTokenBalance(params: {
  walletAddress: string;
  token: BaseWithdrawalToken & { isNativeToken: boolean };
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
  env?: Record<string, string | undefined>;
}) {
  if (params.token.isNativeToken) {
    return fetchBaseEthBalance({
      walletAddress: params.walletAddress,
      rpcUrl: params.rpcUrl,
      fetchImpl: params.fetchImpl,
      env: params.env,
    });
  }

  if (!params.token.tokenAddress) {
    throw new Error("ERC-20 withdrawals require a token address");
  }

  return fetchTokenBalance({
    walletAddress: params.walletAddress,
    token: {
      chainId: BASE_CHAIN_ID,
      tokenAddress: params.token.tokenAddress,
      tokenSymbol: params.token.symbol,
      tokenDecimals: params.token.decimals,
    },
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
  });
}

// ────────────────────────────────────────────────────────────────────
// Shared withdraw cores
//
// The Hermes-instance lane and the owner-agnostic Hivra lane run the EXACT
// same claim→transfer→finalize sequence. Only two things vary: which wallet
// resolver loads the record (instance_id vs owner) and, for token
// withdrawals, how the destination is persisted afterwards. Everything else
// — the expected-recipient confirmation, amount parsing, live balance read,
// the fail-closed in-flight claim, the transfer, the finalize, and the status
// results — lives in these cores so a money-path fix can never land in one
// lane and miss the other.
//
// MONEY-SAFETY: wallet resolution stays strictly per-lane. The Hivra lane
// passes a `loadRecord` bound to `getBankrWalletForOwner` — NEVER the
// instance-locked helper, which would drain the wrong wallet. The per-user
// in-flight claim (`uq_bankr_withdrawals_one_in_flight_per_user`) is shared
// across both lanes, so a Hivra withdraw correctly 409s against a concurrent
// Hermes withdraw for the same user.

type WithdrawCoreParams = {
  userId: string;
  /** Clock for the $HIVRA live check (tests). */
  now?: Date;
  amountDisplay: string;
  expectedRecipient?: string;
  beforeTransfer?: (claimId: string) => Promise<void>;
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
  env?: Record<string, string | undefined>;
  db?: SupabaseLike | null;
};

/** Per-lane wallet resolver, bound to the instance OR owner lookup. */
type LoadWalletRecord = (
  db: SupabaseLike | null | undefined
) => Promise<InstanceBankrWalletRecord | null>;

async function withdrawAssetCore(
  params: WithdrawCoreParams & {
    asset: InstanceBankrWithdrawAsset;
    loadRecord: LoadWalletRecord;
  }
): Promise<InstanceBankrWithdrawResult> {
  const asset = resolveWithdrawAsset(params.asset, params.now);
  if (!asset) {
    // Refused before any wallet read, key decrypt, claim or transfer.
    return {
      status: "invalid_token",
      errorMessage: "$HIVRA withdrawals open once $HIVRA is live.",
    };
  }
  const db = params.db ?? supabaseAdmin;
  const record = await params.loadRecord(db);

  if (!record || record.userId !== params.userId || record.status !== "active") {
    return { status: "no_wallet" };
  }

  if (!record.withdrawalDestinationEvm) {
    return { status: "no_withdrawal_destination" };
  }

  const recipient = normalizeEvmAddress(record.withdrawalDestinationEvm);
  if (params.expectedRecipient) {
    let expected: string;
    try {
      expected = normalizeEvmAddress(params.expectedRecipient);
    } catch {
      return {
        status: "no_withdrawal_destination",
        errorMessage: "Confirmation address is not a valid EVM address. Refresh the page and try again.",
      };
    }
    if (expected !== recipient) {
      return {
        status: "no_withdrawal_destination",
        errorMessage: "Confirmation address does not match the saved withdrawal destination. Refresh the page and try again.",
      };
    }
  }

  const held = destinationHold(record);
  if (held) return { ...held, recipientAddress: recipient };

  const requestedAmountInput = params.amountDisplay.trim().replace(/,/g, "");
  let requestedAmountRaw: bigint;
  try {
    requestedAmountRaw = parseTokenAmountToRaw(requestedAmountInput, asset.decimals);
  } catch {
    return {
      status: "invalid_amount",
      errorMessage: `Enter a valid ${asset.displayName} amount to withdraw.`,
    };
  }

  if (requestedAmountRaw <= 0n) {
    return {
      status: "invalid_amount",
      errorMessage: "Withdrawal amount must be greater than zero.",
    };
  }

  const apiKey = await decryptInstanceBankrApiKey(record);
  if (!apiKey) {
    return {
      status: "not_configured",
      errorMessage: "Agent wallet API key is missing or inactive.",
    };
  }

  const balance = await asset.readBalance({
    walletAddress: record.evmAddress,
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
  });
  const liveBalanceRaw = BigInt(balance.balanceRaw);
  if (liveBalanceRaw === 0n) {
    return { status: "no_balance" };
  }
  const amountRaw = requestedAmountRaw.toString();
  const amountDisplay = formatRawTokenBalance(requestedAmountRaw, asset.decimals);
  // Bankr gas sponsorship covers Base transfer fees for these provisioned
  // wallets, so native ETH withdrawals are limited by transfer value only.
  if (requestedAmountRaw > liveBalanceRaw) {
    return {
      status: "insufficient_balance",
      errorMessage: `Requested withdrawal amount exceeds the live ${asset.displayName} balance (${balance.balanceDisplay}).`,
      amountRaw,
      amountDisplay,
      recipientAddress: recipient,
    };
  }
  const claim = await createWithdrawalClaim({
    userId: params.userId,
    amountRaw,
    recipient,
    chain: "base",
    tokenSymbol: params.asset,
    tokenAddress: asset.isNativeToken ? null : asset.bankrTokenAddress,
    tokenDecimals: asset.decimals,
    db,
  });
  if (claim.result) return claim.result;

  const outcome = await executeClaimedTransfer({
    claimId: claim.claimId,
    db,
    userId: params.userId,
    amountRaw,
    amountDisplay,
    recipient,
    beforeTransfer: params.beforeTransfer,
    submit: () =>
      submitBankrTransfer({
        apiKey,
        tokenAddress: asset.bankrTokenAddress,
        recipientAddress: recipient,
        amountDisplay,
        ...(asset.isNativeToken ? { isNativeToken: true } : {}),
        env: params.env,
        fetchImpl: params.fetchImpl,
      }),
  });
  if (!outcome.ok) return outcome.result;

  return {
    status: "submitted",
    txHash: outcome.txHash,
    amountRaw,
    amountDisplay,
    recipientAddress: recipient,
    wallet: instanceBankrWalletPublicSummary(record),
  };
}

async function withdrawBaseTokenCore(
  params: WithdrawCoreParams & {
    /** Must equal the wallet's saved withdrawal destination. */
    recipientAddress: string | undefined;
    token: BaseWithdrawalToken;
    loadRecord: LoadWalletRecord;
    /** After a submitted transfer, record the use of the destination. The
     *  instance lane counts it in recipient history; the owner lane has no
     *  history table. A withdrawal never changes the saved destination. */
    recordRecipientUse?: (args: {
      recipient: string;
      db: SupabaseLike | null | undefined;
    }) => Promise<void>;
    persistenceWarning: string;
    persistenceFailureType: string;
    persistenceLogContext?: Record<string, unknown>;
  }
): Promise<InstanceBankrWithdrawResult> {
  let token: ReturnType<typeof normalizeWithdrawalToken>;
  let recipient: string;
  try {
    token = normalizeWithdrawalToken(params.token);
    recipient = normalizeEvmAddress(params.recipientAddress ?? "");
  } catch (err) {
    return {
      status: "invalid_token",
      errorMessage: err instanceof Error ? err.message : "Invalid Base withdrawal token or recipient.",
    };
  }

  const db = params.db ?? supabaseAdmin;
  const record = await params.loadRecord(db);

  if (!record || record.userId !== params.userId || record.status !== "active") {
    return { status: "no_wallet" };
  }

  // Funds leave only for the destination the account saved (which needed a
  // fresh sign-in check and emailed the owner), never an address typed into
  // this request.
  if (!record.withdrawalDestinationEvm) {
    return {
      status: "no_withdrawal_destination",
      errorMessage: "Save this agent wallet's withdrawal destination before withdrawing.",
    };
  }
  if (normalizeEvmAddress(record.withdrawalDestinationEvm) !== recipient) {
    return {
      status: "recipient_not_destination",
      errorMessage:
        "Withdrawals go only to this wallet's saved withdrawal destination. To send somewhere else, change the destination first.",
    };
  }

  const held = destinationHold(record);
  if (held) return { ...held, recipientAddress: recipient };

  const requestedAmountInput = params.amountDisplay.trim().replace(/,/g, "");
  let requestedAmountRaw: bigint;
  try {
    requestedAmountRaw = parseTokenAmountToRaw(requestedAmountInput, token.decimals);
  } catch {
    return {
      status: "invalid_amount",
      errorMessage: `Enter a valid ${token.symbol} amount to withdraw.`,
    };
  }

  if (requestedAmountRaw <= 0n) {
    return {
      status: "invalid_amount",
      errorMessage: "Withdrawal amount must be greater than zero.",
    };
  }

  const apiKey = await decryptInstanceBankrApiKey(record);
  if (!apiKey) {
    return {
      status: "not_configured",
      errorMessage: "Agent wallet API key is missing or inactive.",
    };
  }

  const balance = await readBaseTokenBalance({
    walletAddress: record.evmAddress,
    token,
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
  });
  const liveBalanceRaw = BigInt(balance.balanceRaw);
  if (liveBalanceRaw === 0n) {
    return { status: "no_balance" };
  }

  const amountRaw = requestedAmountRaw.toString();
  const amountDisplay = formatRawTokenBalance(requestedAmountRaw, token.decimals);
  // Bankr gas sponsorship covers Base transfer fees for these provisioned
  // wallets, so native ETH withdrawals are limited by transfer value only.
  if (requestedAmountRaw > liveBalanceRaw) {
    return {
      status: "insufficient_balance",
      errorMessage: `Requested withdrawal amount exceeds the live Base ${token.symbol} balance (${balance.balanceDisplay}).`,
      amountRaw,
      amountDisplay,
      recipientAddress: recipient,
    };
  }
  const claim = await createWithdrawalClaim({
    userId: params.userId,
    amountRaw,
    recipient,
    chain: "base",
    tokenSymbol: token.symbol,
    tokenAddress: token.tokenAddress,
    tokenDecimals: token.decimals,
    db,
  });
  if (claim.result) return claim.result;

  const outcome = await executeClaimedTransfer({
    claimId: claim.claimId,
    db,
    userId: params.userId,
    amountRaw,
    amountDisplay,
    recipient,
    beforeTransfer: params.beforeTransfer,
    submit: () =>
      submitBankrTransfer({
        apiKey,
        tokenAddress: token.bankrTokenAddress,
        recipientAddress: recipient,
        amountDisplay,
        ...(token.isNativeToken ? { isNativeToken: true } : {}),
        env: params.env,
        fetchImpl: params.fetchImpl,
      }),
  });
  if (!outcome.ok) return outcome.result;
  const txHash = outcome.txHash;

  const wallet = instanceBankrWalletPublicSummary(record);
  try {
    await params.recordRecipientUse?.({ recipient, db });
  } catch (err) {
    log.warn(params.persistenceWarning, {
      source: "agent-wallet-withdraw",
      ...(params.persistenceLogContext || {}),
      userId: params.userId,
      failureType: params.persistenceFailureType,
      tokenSymbol: token.symbol,
      tokenAddress: token.tokenAddress,
      recipientAddress: recipient,
      errorName: err instanceof Error ? err.name : null,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    status: "submitted",
    txHash,
    amountRaw,
    amountDisplay,
    recipientAddress: recipient,
    wallet,
  };
}

// ────────────────────────────────────────────────────────────────────
// Instance-lane wrappers (Hermes instances)
// ────────────────────────────────────────────────────────────────────

export async function withdrawBaseTokenForInstance(params: {
  instanceId: string;
  userId: string;
  /** Must equal the wallet's saved withdrawal destination. */
  recipientAddress: string;
  amountDisplay: string;
  token: BaseWithdrawalToken;
  beforeTransfer?: (claimId: string) => Promise<void>;
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
  env?: Record<string, string | undefined>;
  db?: SupabaseLike | null;
}): Promise<InstanceBankrWithdrawResult> {
  return withdrawBaseTokenCore({
    userId: params.userId,
    amountDisplay: params.amountDisplay,
    recipientAddress: params.recipientAddress,
    token: params.token,
    beforeTransfer: params.beforeTransfer,
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
    db: params.db,
    loadRecord: (db) => getBankrWalletForInstance({ instanceId: params.instanceId, db }),
    recordRecipientUse: async ({ recipient, db }) => {
      // Count the use in recipient history. Never flips the primary: only
      // setWithdrawalDestination changes where funds go.
      await upsertWithdrawalRecipient({
        instanceId: params.instanceId,
        userId: params.userId,
        address: recipient,
        setPrimary: false,
        db,
      });
    },
    persistenceWarning: "agent wallet withdrawal submitted but recipient history update failed",
    persistenceFailureType: "agent_wallet_withdraw_recipient_history_failed",
    persistenceLogContext: { instanceId: params.instanceId },
  });
}

// ────────────────────────────────────────────────────────────────────
// Owner-agnostic lane (Hermes instance OR Hivra-catalog box).
//
// MONEY-SAFETY: this path resolves the wallet via `getBankrWalletForOwner`
// (NOT `getBankrWalletForInstance`). Using the instance-locked resolver for a
// Hivra agent would drain the WRONG wallet. The instance wrappers above and
// these owner wrappers share the same cores; the ONLY behavioural differences
// are (1) wallet resolution is owner-keyed, and (2) no recipient history is
// recorded after a transfer: the instance-only
// `instance_bankr_wallet_recipients` table's FK would reject a Hivra box.

type WithdrawForOwnerParams = {
  owner: BankrWalletOwner;
  /** Clock for the $HIVRA live check (tests). */
  now?: Date;
  userId: string;
  /** Optional client echo of the saved destination, checked before transfer. */
  expectedRecipient?: string;
  /** Required when `token` is supplied; must equal the saved destination. */
  recipientAddress?: string;
  amountDisplay: string;
  /** Convenience asset selector (HERMESOS / ETH, HIVRA once live) when no explicit token. */
  asset?: InstanceBankrWithdrawAsset;
  /** Explicit Base token (symbol + address + decimals) for arbitrary ERC-20s. */
  token?: BaseWithdrawalToken;
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
  env?: Record<string, string | undefined>;
  db?: SupabaseLike | null;
};

/**
 * Owner-agnostic withdraw entrypoint. Routes to the explicit-token core when a
 * `token` is supplied (arbitrary Base ERC-20 / native ETH), otherwise to the
 * asset core (HERMESOS / ETH). Both send only to the saved destination, once
 * it is past its cooldown. Behaviourally identical to the instance withdraw
 * route's two branches, but wallet resolution is owner-keyed.
 */
export async function withdrawForOwner(
  params: WithdrawForOwnerParams
): Promise<InstanceBankrWithdrawResult> {
  const loadRecord: LoadWalletRecord = (db) =>
    getBankrWalletForOwner({ owner: params.owner, db });

  if (params.token) {
    return withdrawBaseTokenCore({
      userId: params.userId,
      amountDisplay: params.amountDisplay,
      recipientAddress: params.recipientAddress,
      token: params.token,
      rpcUrl: params.rpcUrl,
      fetchImpl: params.fetchImpl,
      env: params.env,
      db: params.db,
      loadRecord,
      persistenceWarning: "agent wallet withdrawal submitted but recipient history update failed",
      persistenceFailureType: "agent_wallet_withdraw_recipient_history_failed",
    });
  }

  return withdrawAssetCore({
    userId: params.userId,
    amountDisplay: params.amountDisplay,
    expectedRecipient: params.expectedRecipient,
    asset: params.asset ?? "HERMESOS",
    now: params.now,
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
    db: params.db,
    loadRecord,
  });
}

export async function withdrawHermesTokensForInstance(
  params: WithdrawForInstanceParams
): Promise<InstanceBankrWithdrawResult> {
  return withdrawAssetCore({
    userId: params.userId,
    amountDisplay: params.amountDisplay,
    expectedRecipient: params.expectedRecipient,
    beforeTransfer: params.beforeTransfer,
    asset: "HERMESOS",
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
    db: params.db,
    loadRecord: (db) => getBankrWalletForInstance({ instanceId: params.instanceId, db }),
  });
}

/**
 * $HIVRA from a Hermes instance's agent wallet. Refused (invalid_token) until
 * $HIVRA is live in the token registry.
 */
export async function withdrawHivraTokensForInstance(
  params: WithdrawForInstanceParams
): Promise<InstanceBankrWithdrawResult> {
  return withdrawAssetCore({
    userId: params.userId,
    amountDisplay: params.amountDisplay,
    expectedRecipient: params.expectedRecipient,
    beforeTransfer: params.beforeTransfer,
    asset: "HIVRA",
    now: params.now,
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
    db: params.db,
    loadRecord: (db) => getBankrWalletForInstance({ instanceId: params.instanceId, db }),
  });
}

export async function withdrawBaseEthForInstance(
  params: WithdrawForInstanceParams
): Promise<InstanceBankrWithdrawResult> {
  return withdrawAssetCore({
    userId: params.userId,
    amountDisplay: params.amountDisplay,
    expectedRecipient: params.expectedRecipient,
    beforeTransfer: params.beforeTransfer,
    asset: "ETH",
    rpcUrl: params.rpcUrl,
    fetchImpl: params.fetchImpl,
    env: params.env,
    db: params.db,
    loadRecord: (db) => getBankrWalletForInstance({ instanceId: params.instanceId, db }),
  });
}
