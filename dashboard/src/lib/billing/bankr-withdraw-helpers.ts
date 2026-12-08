import { normalizeEvmAddress } from "./token-holdings";
import { getBankrPartnerConfig } from "./bankr-wallets";

type JsonRpcFetch = typeof fetch;

export interface SubmitTransferParams {
  apiKey: string;
  tokenAddress: string;
  recipientAddress: string;
  amountDisplay: string;
  isNativeToken?: boolean;
  env?: Record<string, string | undefined>;
  fetchImpl?: JsonRpcFetch;
}

/**
 * Bankr answered /wallet/transfer with a non-2xx status. Carries the status so
 * a caller can tell a refused request from one whose outcome is unknown.
 */
export class BankrTransferHttpError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`Bankr transfer failed status=${status} body=${detail.slice(0, 200)}`);
    this.name = "BankrTransferHttpError";
    this.status = status;
  }
}

export async function submitBankrTransfer(params: SubmitTransferParams): Promise<string | null> {
  const config = getBankrPartnerConfig(params.env);
  const fetchImpl = params.fetchImpl || (fetch as unknown as JsonRpcFetch);
  const response = await fetchImpl(`${config.apiBaseUrl}/wallet/transfer`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": params.apiKey,
    },
    // Bankr's transfer endpoint is Base-only today; sending an extra
    // `chain` field can make provider-side validation ambiguous.
    body: JSON.stringify({
      tokenAddress: params.tokenAddress,
      recipientAddress: normalizeEvmAddress(params.recipientAddress),
      amount: params.amountDisplay,
      isNativeToken: params.isNativeToken ?? false,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new BankrTransferHttpError(response.status, detail);
  }

  const payload = (await response.json().catch(() => ({}))) as {
    txHash?: string;
    transactionHash?: string;
    hash?: string;
  };
  return payload.txHash || payload.transactionHash || payload.hash || null;
}

/**
 * Wait (bounded) for a submitted transfer to be mined successfully. Returns
 * "mined", "failed" (reverted) or "pending" (not mined within the budget).
 */
export async function waitForTransferReceipt(params: {
  txHash: string;
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
  sleepImpl?: (ms: number) => Promise<void>;
  attempts?: number;
  intervalMs?: number;
}): Promise<"mined" | "failed" | "pending"> {
  const fetchImpl = params.fetchImpl ?? (fetch as unknown as JsonRpcFetch);
  const rpcUrl = params.rpcUrl || process.env.HERMES_BASE_RPC_URL?.trim() || process.env.BASE_RPC_URL?.trim() || "https://mainnet.base.org";
  const sleepImpl = params.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = params.attempts ?? 10;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleepImpl(params.intervalMs ?? 2_000);
    try {
      const response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [params.txHash] }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) { await response.body?.cancel?.().catch(() => {}); continue; }
      const payload = (await response.json()) as { result?: { status?: string } | null };
      const status = payload.result?.status;
      if (typeof status === "string") return /^0x0*1$/i.test(status) ? "mined" : "failed";
    } catch {
      // Transient RPC failure: try again within the budget.
    }
  }
  return "pending";
}

export type BankrWithdrawalStage = "claimed_pre_send" | "broadcast_attempted";

export const BANKR_WITHDRAWAL_STAGE_PRE_SEND: BankrWithdrawalStage = "claimed_pre_send";
export const BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED: BankrWithdrawalStage = "broadcast_attempted";
export const STALE_PRE_SEND_CLAIM_TTL_MS = 15 * 60 * 1000;

export const WITHDRAWAL_ALREADY_IN_FLIGHT_MESSAGE =
  "A withdraw is already in flight for this account. Wait for it to settle before retrying.";
export const WITHDRAWAL_RECONCILIATION_REQUIRED_MESSAGE =
  "A previous withdrawal reached broadcast and requires reconciliation before a new withdrawal can start. Wait for verification to complete or contact support.";

interface ClaimQueryError {
  code?: string;
  message?: string;
  details?: string;
  hint?: string;
}

interface ClaimDbLike {
  from: (table: string) => unknown;
}

interface ActiveInFlightClaimRow {
  id: string;
  stage?: string | null;
  tx_hash?: string | null;
  created_at?: string | null;
}

export type InFlightConflictResolution =
  | { action: "retry_insert" }
  | { action: "reconciliation_required"; claimId: string; txHash: string | null }
  | { action: "in_flight" };

/**
 * Transitions an in-flight withdrawal claim from 'claimed_pre_send' to
 * 'broadcast_attempted' immediately before calling Bankr /wallet/transfer.
 * Fails closed on any DB error so callers never broadcast without stamping
 * the row first.
 */
export async function markWithdrawalClaimBroadcastAttempted(params: {
  db: ClaimDbLike | null | undefined;
  claimId: string | null;
}): Promise<{ ok: true } | { ok: false; errorMessage: string }> {
  if (!params.db || !params.claimId) {
    return {
      ok: false,
      errorMessage: "Failed to record broadcast stage before transfer: missing withdrawal claim",
    };
  }
  try {
    type CasChain = {
      eq?: (col: string, val: string) => CasChain & Promise<{ data?: unknown[] | null; error?: ClaimQueryError | null }>;
      select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: ClaimQueryError | null }>;
      then?: Promise<{ data?: unknown[] | null; error?: ClaimQueryError | null }>["then"];
    };
    const table = params.db.from("bankr_withdrawals") as {
      update?: (values: Record<string, unknown>) => CasChain;
    };
    let q = table
      .update?.({
        stage: BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED,
        updated_at: new Date().toISOString(),
      })
      ?.eq?.("id", params.claimId);
    if (q && typeof q.eq === "function") {
      q = q.eq("status", "in_flight");
      if (q && typeof q.eq === "function") {
        q = q.eq("stage", BANKR_WITHDRAWAL_STAGE_PRE_SEND);
      }
    }
    const result = q
      ? (typeof q.select === "function" ? await q.select("id") : await q)
      : undefined;
    if (!result) {
      return {
        ok: false,
        errorMessage: "Failed to record broadcast stage before transfer: update unavailable",
      };
    }
    if (result.error) {
      return {
        ok: false,
        errorMessage: `Failed to record broadcast stage before transfer: ${result.error.message ?? "unknown error"}`,
      };
    }
    if (Array.isArray(result.data) && result.data.length === 0) {
      return {
        ok: false,
        errorMessage: "Failed to record broadcast stage before transfer: claim is no longer active in pre-send stage",
      };
    }
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorMessage: `Failed to record broadcast stage before transfer: ${message}`,
    };
  }
}

async function tryClearStalePreSendClaim(params: {
  db: ClaimDbLike;
  userId: string;
  nowMs: number;
}): Promise<boolean> {
  try {
    const staleCutoff = new Date(params.nowMs - STALE_PRE_SEND_CLAIM_TTL_MS).toISOString();
    const table = params.db.from("bankr_withdrawals") as {
      update?: (values: Record<string, unknown>) => {
        eq?: (col: string, val: string) => {
          eq?: (col: string, val: string) => {
            eq?: (col: string, val: string) => {
              is?: (col: string, val: null) => {
                is?: (col: string, val: null) => {
                  lt?: (col: string, val: string) => {
                    select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }>;
                  };
                };
              };
            };
          };
        };
      };
    };
    const query = table
      .update?.({
        status: "failed",
        error_message: "Stale pre-broadcast in_flight claim cleared after TTL",
        updated_at: new Date(params.nowMs).toISOString(),
      })
      ?.eq?.("user_id", params.userId)
      ?.eq?.("status", "in_flight")
      ?.eq?.("stage", BANKR_WITHDRAWAL_STAGE_PRE_SEND)
      ?.is?.("tx_hash", null)
      ?.is?.("error_message", null)
      ?.lt?.("created_at", staleCutoff);
    if (typeof query?.select !== "function") return false;
    const { data, error } = await query.select("id");
    if (error) return false;
    return Array.isArray(data) && data.length > 0;
  } catch {
    return false;
  }
}

async function loadActiveInFlightClaim(params: {
  db: ClaimDbLike;
  userId: string;
}): Promise<ActiveInFlightClaimRow | null> {
  try {
    const table = params.db.from("bankr_withdrawals") as {
      select?: (cols: string) => {
        eq?: (col: string, val: string) => {
          eq?: (col: string, val: string) => {
            maybeSingle?: () => Promise<{ data?: unknown; error?: unknown }>;
          };
        };
      };
    };
    const query = table
      .select?.("id, stage, tx_hash, created_at")
      ?.eq?.("user_id", params.userId)
      ?.eq?.("status", "in_flight");
    if (typeof query?.maybeSingle !== "function") return null;
    const { data, error } = await query.maybeSingle();
    if (error || !data || typeof data !== "object") return null;
    const row = data as ActiveInFlightClaimRow;
    return typeof row.id === "string" ? row : null;
  } catch {
    return null;
  }
}

async function finalizeReconciledClaim(params: {
  db: ClaimDbLike;
  claimId: string;
  status: "submitted" | "failed";
  errorMessage?: string | null;
  nowMs: number;
}): Promise<boolean> {
  try {
    const table = params.db.from("bankr_withdrawals") as {
      update?: (values: Record<string, unknown>) => {
        eq?: (col: string, val: string) => Promise<{ error?: ClaimQueryError | null }>;
      };
    };
    const res = await table
      .update?.({
        status: params.status,
        ...(params.errorMessage !== undefined ? { error_message: params.errorMessage } : {}),
        updated_at: new Date(params.nowMs).toISOString(),
      })
      ?.eq?.("id", params.claimId);
    return Boolean(res && !res.error);
  } catch {
    return false;
  }
}

/**
 * Resolves a 23505 unique-index conflict on bankr_withdrawals.
 * - Strictly clears stale (>15m) pre-broadcast claims (stage = 'claimed_pre_send'
 *   AND tx_hash IS NULL AND error_message IS NULL) so a crashed pre-send
 *   invocation does not wedge the account.
 * - Never auto-clears 'broadcast_attempted' rows by TTL. If a stale broadcast
 *   row already recorded a tx_hash and on-chain receipt confirms terminal status
 *   ('mined' or 'failed'), reconciles it; otherwise returns
 *   'reconciliation_required'.
 */
export async function resolveInFlightClaimConflict(params: {
  db: ClaimDbLike;
  userId: string;
  nowMs?: number;
  rpcUrl?: string;
  fetchImpl?: JsonRpcFetch;
}): Promise<InFlightConflictResolution> {
  const nowMs = params.nowMs ?? Date.now();
  const clearedStalePreSend = await tryClearStalePreSendClaim({
    db: params.db,
    userId: params.userId,
    nowMs,
  });
  if (clearedStalePreSend) {
    return { action: "retry_insert" };
  }

  const active = await loadActiveInFlightClaim({ db: params.db, userId: params.userId });
  if (!active || active.stage !== BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED) {
    return { action: "in_flight" };
  }

  const createdAtMs = typeof active.created_at === "string" ? Date.parse(active.created_at) : Number.NaN;
  const isStale = Number.isFinite(createdAtMs) && createdAtMs < nowMs - STALE_PRE_SEND_CLAIM_TTL_MS;
  if (!isStale) {
    return { action: "in_flight" };
  }

  const txHash = typeof active.tx_hash === "string" ? active.tx_hash : null;
  if (txHash && /^0x[a-fA-F0-9]{64}$/.test(txHash)) {
    const receipt = await waitForTransferReceipt({
      txHash,
      rpcUrl: params.rpcUrl,
      fetchImpl: params.fetchImpl,
      attempts: 1,
    });
    if (receipt === "mined") {
      const updated = await finalizeReconciledClaim({
        db: params.db,
        claimId: active.id,
        status: "submitted",
        nowMs,
      });
      if (updated) return { action: "retry_insert" };
    } else if (receipt === "failed") {
      const updated = await finalizeReconciledClaim({
        db: params.db,
        claimId: active.id,
        status: "failed",
        errorMessage: "Reconciled reverted withdrawal transaction",
        nowMs,
      });
      if (updated) return { action: "retry_insert" };
    }
  }

  return {
    action: "reconciliation_required",
    claimId: active.id,
    txHash,
  };
}
