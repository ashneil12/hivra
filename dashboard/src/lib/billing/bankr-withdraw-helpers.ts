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
      });
      if (!response.ok) continue;
      const payload = (await response.json()) as { result?: { status?: string } | null };
      const status = payload.result?.status;
      if (typeof status === "string") return /^0x0*1$/i.test(status) ? "mined" : "failed";
    } catch {
      // Transient RPC failure: try again within the budget.
    }
  }
  return "pending";
}
