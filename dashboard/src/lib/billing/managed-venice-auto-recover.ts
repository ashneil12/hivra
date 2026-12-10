import { requireDb } from "@/lib/billing/db-utils";
import { supabaseAdmin } from "@/lib/supabase";
import {
  debitManagedVeniceWallet,
  getManagedVeniceWalletSummary,
  ManagedVeniceInsufficientBalanceError,
  type ManagedVeniceWalletType,
} from "@/lib/billing/managed-venice-wallets";
import { isCanonicalGitCanaryEnv } from "@/lib/hivra/capacity/density-rollout";

type QueryError = { code?: string; message?: string } | null;

type DbUpdateFilter = {
  eq: (...args: unknown[]) => DbUpdateFilter;
  select: (...args: unknown[]) => Promise<{ data?: unknown; error: QueryError }>;
};
type DbUpdateChain = { update: (...args: unknown[]) => DbUpdateFilter };

type DbSelectFilter = {
  eq: (...args: unknown[]) => DbSelectFilter;
  order?: (...args: unknown[]) => Promise<{ data?: unknown; error: QueryError }>;
  then?: PromiseLike<{ data?: unknown; error: QueryError }>["then"];
};
type DbSelectChain = { select: (...args: unknown[]) => DbSelectFilter };

type SupabaseLike = { from: (table: string) => unknown };

export const OVERAGE_PAUSE_REASON = "managed_venice_overage_uncovered";

export function isManagedVeniceAutoRecoverEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env.MANAGED_VENICE_AUTO_RECOVER_ENABLED?.trim();
  if (raw) return raw === "true";
  return isCanonicalGitCanaryEnv(env);
}

export interface AutoRecoverResult {
  reactivated: number;
  reason: "disabled" | "no_balance" | "no_paused_keys" | "reactivated" | "debt_unsettled";
  debtCollectedMicroUsd?: number;
}

type OpenOverageItem = {
  id: string;
  reference_id?: string | null;
  metadata?: { overageMicroUsd?: unknown; walletType?: unknown } | null;
};

async function collectOpenUncoveredOverages(
  userId: string,
  client: SupabaseLike
): Promise<{ unsettled: number; collectedMicroUsd: number }> {
  let openItems: OpenOverageItem[] = [];
  try {
    const tbl = client.from("managed_venice_reconciliation_items") as Partial<DbSelectChain>;
    if (typeof tbl?.select !== "function") return { unsettled: 0, collectedMicroUsd: 0 };
    const q = tbl
      .select("id, reference_id, metadata")
      .eq("user_id", userId)
      .eq("reason", OVERAGE_PAUSE_REASON)
      .eq("status", "open");
    const res = await (q as unknown as Promise<{ data?: unknown; error?: QueryError }>);
    if (res?.error) return { unsettled: 1, collectedMicroUsd: 0 };
    if (!Array.isArray(res?.data)) return { unsettled: 0, collectedMicroUsd: 0 };
    openItems = res.data as OpenOverageItem[];
  } catch {
    return { unsettled: 1, collectedMicroUsd: 0 };
  }

  let unsettled = 0;
  let collectedMicroUsd = 0;
  const nowIso = new Date().toISOString();

  for (const item of openItems) {
    const owed = Number(item.metadata?.overageMicroUsd ?? 0);
    if (!Number.isFinite(owed) || owed <= 0) continue;
    const preferredWallet: ManagedVeniceWalletType =
      item.metadata?.walletType === "hermesos" ? "hermesos" : "card";
    const fallbackWallet: ManagedVeniceWalletType =
      preferredWallet === "card" ? "hermesos" : "card";
    const refId = item.reference_id ? item.reference_id + ":overage" : item.id + ":overage";

    let settled = false;
    for (const walletType of [preferredWallet, fallbackWallet]) {
      try {
        await debitManagedVeniceWallet(
          { userId, walletType, amountMicroUsd: owed, referenceId: refId },
          client as never
        );
        settled = true;
        break;
      } catch (err) {
        if (err instanceof ManagedVeniceInsufficientBalanceError) continue;
        const errCode = (err as { code?: string } | null)?.code;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (errCode === "23505" || /duplicate key/i.test(errMsg)) {
          settled = true;
          break;
        }
        throw err;
      }
    }

    if (settled) {
      const upd = client.from("managed_venice_reconciliation_items") as Partial<DbUpdateChain>;
      if (typeof upd?.update === "function") {
        const res = await upd
          .update({ status: "resolved", resolved_at: nowIso, updated_at: nowIso })
          .eq("id", item.id)
          .eq("user_id", userId)
          .eq("status", "open")
          .select("id") as { error?: QueryError };
        if (res?.error) {
          unsettled += 1;
          continue;
        }
      }
      collectedMicroUsd += owed;
    } else {
      unsettled += 1;
    }
  }

  return { unsettled, collectedMicroUsd };
}

export async function tryReactivateManagedVeniceKeysAfterTopUp(
  userId: string,
  db: SupabaseLike | null | undefined = supabaseAdmin,
  env: Record<string, string | undefined> = process.env
): Promise<AutoRecoverResult> {
  if (!isManagedVeniceAutoRecoverEnabled(env)) return { reactivated: 0, reason: "disabled" };
  const client = requireDb(db) as SupabaseLike;

  const summary = await getManagedVeniceWalletSummary(userId, client);
  const available =
    summary.hermesos.availableMicroUsd + summary.card.availableMicroUsd;
  if (available <= 0) return { reactivated: 0, reason: "no_balance" };

  const debt = await collectOpenUncoveredOverages(userId, client);
  if (debt.unsettled > 0) {
    return {
      reactivated: 0,
      reason: "debt_unsettled",
      debtCollectedMicroUsd: debt.collectedMicroUsd,
    };
  }

  const { data, error } = await (client.from("managed_venice_proxy_keys") as DbUpdateChain)
    .update({
      status: "active",
      paused_reason: null,
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId)
    .eq("status", "paused")
    .eq("paused_reason", OVERAGE_PAUSE_REASON)
    .select("id");
  if (error) {
    throw new Error(error.message || "Failed to reactivate managed Venice proxy keys");
  }
  const reactivated = Array.isArray(data) ? data.length : 0;
  return {
    reactivated,
    reason: reactivated > 0 ? "reactivated" : "no_paused_keys",
    ...(debt.collectedMicroUsd > 0 ? { debtCollectedMicroUsd: debt.collectedMicroUsd } : {}),
  };
}
