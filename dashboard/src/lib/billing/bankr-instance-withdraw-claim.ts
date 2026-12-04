import type { SupabaseLike } from "@/lib/billing/bankr-instance-wallets";
import type { InstanceBankrWithdrawResult } from "@/lib/billing/bankr-instance-withdraw";
import { BankrTransferHttpError } from "@/lib/billing/bankr-withdraw";
import { log } from "@/lib/logger";

type QueryError = { code?: string; message?: string; details?: string; hint?: string } | null;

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

/**
 * Only an explicit 4xx from Bankr (other than a request timeout) proves the
 * transfer was refused before anything was broadcast. Any other throw leaves
 * the outcome unknown, so the withdrawal claim must stay held.
 */
function transferRefusedBeforeSend(err: unknown): boolean {
  return err instanceof BankrTransferHttpError && err.status >= 400 && err.status < 500 && err.status !== 408;
}

function claimTable(db: SupabaseLike): ClaimTable {
  return db.from("bankr_withdrawals") as ClaimTable;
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

export async function createWithdrawalClaim(params: {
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

export async function finalizeWithdrawalClaim(params: {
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

export async function executeClaimedTransfer(params: {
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
