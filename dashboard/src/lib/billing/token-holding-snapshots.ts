import {
  HERMESOS_TOKEN_ADDRESS,
  VVV_TOKEN_ADDRESS,
  normalizeNumericToBigIntString,
} from "@/lib/billing/token-holdings";
import { supabaseAdmin } from "@/lib/supabase";
import { livePlatformTokens, type PlatformTokenKey } from "@/lib/billing/token-registry";

interface SnapshotRow {
  user_id: string;
  balance_raw: string;
}

type SnapshotReaderDb = {
  from: (name: string) => unknown;
};

type SnapshotQuery = {
  select: (...args: unknown[]) => SnapshotQuery;
  in: (...args: unknown[]) => SnapshotQuery;
  eq: (...args: unknown[]) => SnapshotQuery;
  order: (...args: unknown[]) => Promise<{ data: unknown; error: unknown }>;
};

async function fetchLatestSnapshotsByUserForToken(
  tokenAddress: string,
  userIds: string[],
  db: SnapshotReaderDb | null | undefined
): Promise<Map<string, bigint>> {
  const map = new Map<string, bigint>();
  if (!db || userIds.length === 0) return map;

  // Read the latest row per user_id for a SPECIFIC token address so the
  // Hivra tier balance and the VVV boost balance can never be mistaken
  // for one another.
  const pageSize = 1000;
  const uniqueTargetCount = new Set(userIds).size;
  for (let from = 0; ; from += pageSize) {
    const query = (db.from("token_holding_snapshots") as SnapshotQuery)
      .select("user_id, balance_raw::text, checked_at")
      .in("user_id", userIds)
      .eq("token_address", tokenAddress)
      .order("checked_at", { ascending: false });
    const rangeFn = (query as unknown as { range?: (a: number, b: number) => Promise<{ data?: unknown; error?: { message?: string } | null }> }).range;
    const canPage = typeof rangeFn === "function";
    const { data, error } = (canPage ? await rangeFn.call(query, from, from + pageSize - 1) : await query) as { data?: unknown; error?: { message?: string } | null };
    if (error) throw new Error(error.message || "Failed to read token holding snapshots");
    const rows = Array.isArray(data) ? (data as Array<SnapshotRow & { checked_at: string }>) : [];
    for (const row of rows) {
      if (map.has(row.user_id)) continue;
      try {
        map.set(row.user_id, BigInt(normalizeNumericToBigIntString(row.balance_raw)));
      } catch {
        // Skip malformed snapshot rows; caller treats missing balance as unevaluated.
      }
    }
    if (!canPage || rows.length < pageSize || map.size >= uniqueTargetCount) break;
  }
  return map;
}

export async function fetchLatestHermesSnapshotsByUser(
  userIds: string[],
  db: SnapshotReaderDb | null | undefined = supabaseAdmin
): Promise<Map<string, bigint>> {
  return fetchLatestSnapshotsByUserForToken(HERMESOS_TOKEN_ADDRESS, userIds, db);
}

/**
 * Latest VVV (Venice token) balance per user, in raw base units. Used by
 * the compute-boost evaluator to value a holding against the $199 threshold.
 */
export async function fetchLatestVvvSnapshotsByUser(
  userIds: string[],
  db: SnapshotReaderDb | null | undefined = supabaseAdmin
): Promise<Map<string, bigint>> {
  return fetchLatestSnapshotsByUserForToken(VVV_TOKEN_ADDRESS, userIds, db);
}

/**
 * Latest balance per live platform token ($HermesOS, plus $HIVRA once active)
 * per user. A token with no snapshot for a user is absent from that user's
 * entry, so the evaluator never judges a tier on a balance it did not read.
 *
 * One query reads every live token's rows for these users, newest first, and
 * the first row per (user, token) wins. A row that fails to parse falls back to
 * the next older row for that pair, as the per-token reader did.
 */
export async function fetchLatestPlatformTokenBalancesByUser(
  userIds: string[],
  db: SnapshotReaderDb | null | undefined = supabaseAdmin,
  now: Date = new Date()
): Promise<Map<string, Partial<Record<PlatformTokenKey, bigint>>>> {
  const out = new Map<string, Partial<Record<PlatformTokenKey, bigint>>>();
  const tokens = livePlatformTokens(now);
  if (!db || userIds.length === 0 || tokens.length === 0) return out;

  const keyByAddress = new Map<string, PlatformTokenKey>(
    tokens.map((token) => [token.address, token.key] as const)
  );

  const pageSize = 1000;
  const targetPairs = new Set(userIds).size * tokens.length;
  let resolvedPairs = 0;
  for (let from = 0; ; from += pageSize) {
    const query = (db.from("token_holding_snapshots") as SnapshotQuery)
      .select("user_id, token_address, balance_raw::text, checked_at")
      .in("user_id", userIds)
      .in("token_address", tokens.map((token) => token.address))
      .order("checked_at", { ascending: false });
    const rangeFn = (query as unknown as { range?: (a: number, b: number) => Promise<{ data?: unknown; error?: { message?: string } | null }> }).range;
    const canPage = typeof rangeFn === "function";
    const { data, error } = (canPage ? await rangeFn.call(query, from, from + pageSize - 1) : await query) as { data?: unknown; error?: { message?: string } | null };
    if (error) throw new Error(error.message || "Failed to read platform token snapshots");
    const rows = Array.isArray(data) ? (data as Array<SnapshotRow & { token_address: string; checked_at: string }>) : [];
    for (const row of rows) {
      const key = keyByAddress.get(row.token_address);
      if (!key) continue;
      const byUser = out.get(row.user_id) ?? {};
      if (byUser[key] !== undefined) continue;
      try {
        byUser[key] = BigInt(normalizeNumericToBigIntString(row.balance_raw));
      } catch {
        continue;
      }
      out.set(row.user_id, byUser);
      resolvedPairs += 1;
    }
    if (!canPage || rows.length < pageSize || resolvedPairs >= targetPairs) break;
  }
  return out;
}
