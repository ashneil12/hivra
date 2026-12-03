import { requireDb } from "@/lib/billing/db-utils";
import { supabaseAdmin } from "@/lib/supabase";
import { appendManagedVeniceFinancialEvent } from "./managed-venice-financial-events";
import { agentSpendCapErrorFromDb } from "@/lib/billing/managed-venice-agent-spend-caps";

// SCRIPTURE_ANCHOR: venice-wallet | Proverbs 3:9 | Verse: Honor Yahweh with your substance, with the first fruits of all your increase.
export type ManagedVeniceWalletType = "hermesos" | "card";

type QueryError = { code?: string; message?: string } | null;

type DbChain = {
  select: (...args: unknown[]) => DbChain;
  eq: (...args: unknown[]) => DbChain;
  order: (...args: unknown[]) => DbChain;
  single: () => Promise<{ data: unknown; error: QueryError }>;
  maybeSingle: () => Promise<{ data: unknown; error: QueryError }>;
  then: Promise<{ data?: unknown; error: QueryError }>["then"];
};

type DbUpdateFilter = {
  eq: (...args: unknown[]) => DbUpdateFilter;
  // PostgREST returns the rows the update actually changed.
  select: (...args: unknown[]) => PromiseLike<{ data: unknown; error: QueryError }>;
  then: Promise<{ error: QueryError }>["then"];
};

type DbTable = {
  insert: (...args: unknown[]) => Promise<{ error: QueryError }> & { select: (...args: unknown[]) => DbChain };
  select: (...args: unknown[]) => DbChain;
  update: (...args: unknown[]) => DbUpdateFilter;
  upsert: (...args: unknown[]) => DbChain;
};

type SupabaseLike = {
  from: (table: string) => unknown;
};

interface WalletAccountRow {
  id: string;
  user_id: string;
  default_payment_wallet?: ManagedVeniceWalletType | null;
}

interface TokenLotRow {
  id: string;
  user_id: string;
  status: string;
  remaining_value_micro_usd: number;
  remaining_token_amount_raw: string | number | bigint;
  created_at?: string | null;
}

interface CardLedgerRow {
  id?: string;
  user_id?: string;
  amount_micro_usd?: number | null;
  source?: string | null;
  reason?: string | null;
  reference_id?: string | null;
}

interface ReservationRow {
  id: string;
  user_id: string;
  wallet_type: ManagedVeniceWalletType;
  status: string;
  reference_id: string;
  reserved_micro_usd: number;
  captured_micro_usd?: number | null;
  metadata?: Record<string, unknown> | null;
}

/** One wallet's balance: everything in it, what active holds take, and the rest. */
export interface ManagedVeniceWalletBalance {
  totalValueMicroUsd: number;
  reservedMicroUsd: number;
  availableMicroUsd: number;
}

export class ManagedVeniceInsufficientBalanceError extends Error {
  /**
   * The balance the refusal was judged against, when it came from the
   * reservation pre-check. Null when the database balance guard refused (a
   * concurrent hold won the race), which reports no balance.
   */
  readonly balance: ManagedVeniceWalletBalance | null;

  constructor(
    message = "Insufficient managed Venice wallet balance",
    balance: ManagedVeniceWalletBalance | null = null
  ) {
    super(message);
    this.name = "ManagedVeniceInsufficientBalanceError";
    this.balance = balance;
  }
}

/**
 * The wallet holds enough for the request, but requests still running hold it.
 * It frees up as they settle, so the caller is told to retry, not only to top
 * up (review of #166: a "top up" 402 while the money was only held).
 */
export class ManagedVeniceBalanceHeldError extends ManagedVeniceInsufficientBalanceError {
  constructor(balance: ManagedVeniceWalletBalance) {
    super("Managed Venice wallet balance is held by requests in progress", balance);
    this.name = "ManagedVeniceBalanceHeldError";
  }

  get heldMicroUsd() {
    return this.balance?.reservedMicroUsd ?? 0;
  }
}

// The DB-level balance-guard triggers (migration
// 20260606140000_managed_venice_reservation_balance_guard) raise this marker
// when a concurrent insert would overdraft. Map it back to the typed error so a
// race-loss surfaces identically to the application-level pre-check.
function isInsufficientBalanceDbError(error: QueryError): boolean {
  return Boolean(error?.message?.includes("managed_venice_insufficient_balance"));
}

function table(db: SupabaseLike, name: string): DbTable {
  return db.from(name) as DbTable;
}

function requireUserId(userId: string) {
  if (!userId.trim()) {
    throw new Error("Managed Venice wallet user ID is required");
  }
}

function requirePositiveMicroUsd(value: number, label: string) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer microdollar amount`);
  }
}

function requireNonNegativeMicroUsd(value: number, label: string) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer microdollar amount`);
  }
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asBigInt(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  return BigInt(value || "0");
}

async function selectUserRows<T>(
  db: SupabaseLike,
  tableName: string,
  userId: string,
  opts?: { status?: string; columns?: string }
): Promise<T[]> {
  // Push a status filter into the query when the caller only needs one status.
  // This table grows ~1 row per inference and is never pruned, so an
  // all-status `.eq(user_id)` read is O(lifetime-requests) on the hottest
  // (authorize/settle) path. Filtering to status='active' engages the existing
  // (user_id, status) partial indexes and reads ~the active rows only.
  // `columns` narrows the payload for callers that need one field.
  const pageSize = 1000;
  const rows: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    let query = table(db, tableName).select(opts?.columns ?? "*").eq("user_id", userId);
    if (opts?.status) {
      query = query.eq("status", opts.status);
    }
    const rangeable = query as typeof query & {
      order?: (col: string, o?: { ascending?: boolean }) => typeof query;
      range?: (from: number, to: number) => Promise<{ data: unknown; error: QueryError }>;
    };
    if (typeof rangeable.range === "function") {
      const ordered = typeof rangeable.order === "function" ? rangeable.order("id", { ascending: true }) : query;
      const { data, error } = await (ordered as typeof rangeable).range!(offset, offset + pageSize - 1);
      if (error) throw new Error(error.message || `Failed to load ${tableName}`);
      const batch = Array.isArray(data) ? (data as T[]) : [];
      rows.push(...batch);
      if (batch.length < pageSize) break;
      continue;
    }
    const { data, error } = await query;
    if (error) throw new Error(error.message || `Failed to load ${tableName}`);
    return Array.isArray(data) ? (data as T[]) : [];
  }
  return rows;
}

async function loadCardLedgerEntry(
  db: SupabaseLike,
  params: { userId: string; source: string; reason: string; referenceId: string }
): Promise<CardLedgerRow | null> {
  const { data, error } = await table(db, "managed_venice_card_ledger_entries")
    .select("*")
    .eq("user_id", params.userId)
    .eq("source", params.source)
    .eq("reason", params.reason)
    .eq("reference_id", params.referenceId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message || "Failed to load managed Venice card ledger entry");
  }

  return (data as CardLedgerRow | null) ?? null;
}

export async function loadManagedVeniceReservation(
  userId: string,
  referenceId: string,
  db: SupabaseLike | null | undefined = supabaseAdmin
): Promise<ReservationRow | null> {
  return loadReservation(requireDb(db), userId, referenceId);
}

async function loadReservation(
  db: SupabaseLike,
  userId: string,
  referenceId: string
): Promise<ReservationRow | null> {
  const { data, error } = await table(db, "managed_venice_reservations")
    .select("*")
    .eq("user_id", userId)
    .eq("reference_id", referenceId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message || "Failed to load managed Venice reservation");
  }

  return (data as ReservationRow | null) ?? null;
}

async function loadWalletAccountRow(
  db: SupabaseLike,
  userId: string
): Promise<WalletAccountRow | null> {
  const { data, error } = await table(db, "managed_venice_wallet_accounts")
    .select("id, user_id, default_payment_wallet")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message || "Failed to load managed Venice wallet account");
  }

  return (data as WalletAccountRow | null) ?? null;
}

export async function ensureManagedVeniceWalletAccount(
  userId: string,
  db: SupabaseLike | null | undefined = supabaseAdmin
) {
  requireUserId(userId);
  const client = requireDb(db);
  // Read first: this runs on every balance read (inference path), so it must
  // not write the account row each time, which churned its updated_at.
  let row = await loadWalletAccountRow(client, userId);
  if (!row) {
    // First read for this user: create the row. ignoreDuplicates leaves a row
    // a concurrent first read inserted in the meantime, and the re-read below
    // returns whichever row won.
    const { error } = await table(client, "managed_venice_wallet_accounts").upsert(
      { user_id: userId, updated_at: new Date().toISOString() },
      { onConflict: "user_id", ignoreDuplicates: true }
    );
    if (error) {
      throw new Error(error.message || "Failed to ensure managed Venice wallet account");
    }
    row = await loadWalletAccountRow(client, userId);
  }

  if (!row) {
    throw new Error("Failed to ensure managed Venice wallet account");
  }

  return {
    id: row.id,
    userId: row.user_id,
    defaultPaymentWallet: row.default_payment_wallet || "hermesos",
  };
}

export async function getManagedVeniceWalletSummary(
  userId: string,
  db: SupabaseLike | null | undefined = supabaseAdmin,
  existingWalletAccountId?: string,
) {
  requireUserId(userId);
  const client = requireDb(db);
  if (existingWalletAccountId) {
    if ((await loadWalletAccountRow(client, userId))?.id !== existingWalletAccountId) {
      throw new ManagedVeniceInsufficientBalanceError();
    }
  } else {
    await ensureManagedVeniceWalletAccount(userId, client);
  }
  return readManagedVeniceWalletSummary(userId, client);
}

export async function getExistingFundedManagedVeniceCardWallet(
  userId: string,
  db: SupabaseLike | null | undefined = supabaseAdmin,
): Promise<string | null> {
  requireUserId(userId);
  const client = requireDb(db);
  const account = await loadWalletAccountRow(client, userId);
  if (!account) return null;
  const { card } = await readManagedVeniceWalletSummary(userId, client);
  return card.availableMicroUsd > 0 ? account.id : null;
}

async function readManagedVeniceWalletSummary(userId: string, client: SupabaseLike) {
  const rpcClient = client as SupabaseLike & {
    rpc?: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string } | null }>;
  };
  if (typeof rpcClient.rpc === "function") {
    const { data, error } = await rpcClient.rpc("get_managed_venice_wallet_totals", {
      p_user_id: userId,
    });
    if (error) {
      throw new Error(error.message || "Failed to load managed Venice wallet totals");
    }
    const totals = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const hermesosTotal = Number(totals.hermesos_total_micro_usd ?? 0);
    const hermesosReserved = Number(totals.hermesos_reserved_micro_usd ?? 0);
    const cardTotal = Number(totals.card_total_micro_usd ?? 0);
    const cardReserved = Number(totals.card_reserved_micro_usd ?? 0);
    const hermesosTokenRaw = asBigInt(
      typeof totals.hermesos_token_raw === "string" || typeof totals.hermesos_token_raw === "number"
        ? totals.hermesos_token_raw
        : "0"
    );
    return {
      hermesos: {
        totalValueMicroUsd: Number.isFinite(hermesosTotal) ? hermesosTotal : 0,
        reservedMicroUsd: Number.isFinite(hermesosReserved) ? hermesosReserved : 0,
        availableMicroUsd: Math.max(0, (Number.isFinite(hermesosTotal) ? hermesosTotal : 0) - (Number.isFinite(hermesosReserved) ? hermesosReserved : 0)),
        remainingTokenAmountRaw: hermesosTokenRaw.toString(),
      },
      card: {
        totalValueMicroUsd: Number.isFinite(cardTotal) ? cardTotal : 0,
        reservedMicroUsd: Number.isFinite(cardReserved) ? cardReserved : 0,
        availableMicroUsd: Math.max(0, (Number.isFinite(cardTotal) ? cardTotal : 0) - (Number.isFinite(cardReserved) ? cardReserved : 0)),
      },
    };
  }
  const [lots, cardEntries, reservations] = await Promise.all([
    selectUserRows<TokenLotRow>(client, "managed_venice_token_lots", userId, { status: "active" }),
    // Only the amount is summed below. Summing in SQL would avoid reading the
    // whole lifetime ledger, but needs a migration (not written here).
    selectUserRows<CardLedgerRow>(client, "managed_venice_card_ledger_entries", userId, {
      columns: "amount_micro_usd",
    }),
    selectUserRows<ReservationRow>(client, "managed_venice_reservations", userId, { status: "active" }),
  ]);

  const activeLots = lots.filter((lot) => lot.status === "active");
  const hermesosTotal = activeLots.reduce(
    (sum, lot) => sum + asNumber(lot.remaining_value_micro_usd),
    0
  );
  const hermesosTokenRaw = activeLots.reduce(
    (sum, lot) => sum + asBigInt(lot.remaining_token_amount_raw),
    0n
  );
  const cardTotal = cardEntries.reduce(
    (sum, entry) => sum + asNumber(entry.amount_micro_usd),
    0
  );

  const activeReservations = reservations.filter(
    (reservation) => reservation.status === "active"
  );
  const hermesosReserved = activeReservations
    .filter((reservation) => reservation.wallet_type === "hermesos" || (reservation.wallet_type as string) === "hivra")
    .reduce((sum, reservation) => sum + asNumber(reservation.reserved_micro_usd), 0);
  const cardReserved = activeReservations
    .filter((reservation) => reservation.wallet_type === "card")
    .reduce((sum, reservation) => sum + asNumber(reservation.reserved_micro_usd), 0);

  return {
    hermesos: {
      totalValueMicroUsd: hermesosTotal,
      reservedMicroUsd: hermesosReserved,
      availableMicroUsd: Math.max(0, hermesosTotal - hermesosReserved),
      remainingTokenAmountRaw: hermesosTokenRaw.toString(),
    },
    card: {
      totalValueMicroUsd: cardTotal,
      reservedMicroUsd: cardReserved,
      availableMicroUsd: Math.max(0, cardTotal - cardReserved),
    },
  };
}

function isUniqueViolation(error: { code?: string; message?: string } | null | undefined): boolean {
  return error?.code === "23505" || /duplicate key|unique constraint/i.test(error?.message || "");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function holdProxyKeyId(metadata: Record<string, unknown> | undefined): string | null {
  const id = metadata?.proxyKeyId;
  return typeof id === "string" && UUID_RE.test(id) ? id : null;
}

export async function createManagedVeniceReservation(
  params: {
    userId: string;
    walletType: ManagedVeniceWalletType;
    existingWalletAccountId?: string;
    amountMicroUsd: number;
    referenceId: string;
    estimatedCostMicroUsd?: number;
    discountRateBps?: number;
    discountMicroUsd?: number;
    model?: string | null;
    endpoint?: string | null;
    metadata?: Record<string, unknown>;
    expiresAt?: string | null;
    /**
     * Refuse (ManagedVeniceInsufficientBalanceError, with the balance) a hold
     * larger than this share of the available balance, in basis points. The
     * pre-check applies it, not the database guard, so it is a sizing rule for
     * callers that can ask for less, not an overdraft guarantee.
     */
    maxShareOfAvailableBps?: number;
  },
  db: SupabaseLike | null | undefined = supabaseAdmin
) {
  requireUserId(params.userId);
  requirePositiveMicroUsd(params.amountMicroUsd, "reservation amount");
  const shareBps = params.maxShareOfAvailableBps;
  if (shareBps !== undefined && (!Number.isInteger(shareBps) || shareBps <= 0 || shareBps > 10_000)) {
    throw new Error("Managed Venice reservation share must be 1 to 10,000 basis points");
  }
  if (!params.referenceId.trim()) {
    throw new Error("Managed Venice reservation reference ID is required");
  }

  const client = requireDb(db);
  const existing = await loadReservation(client, params.userId, params.referenceId);
  if (existing) {
    return {
      id: existing.id,
      status: existing.status,
      reservedMicroUsd: existing.reserved_micro_usd,
    };
  }

  const summary = await getManagedVeniceWalletSummary(params.userId, client, params.existingWalletAccountId);
  const wallet = params.walletType === "hermesos" ? summary.hermesos : summary.card;
  const balance: ManagedVeniceWalletBalance = {
    totalValueMicroUsd: wallet.totalValueMicroUsd,
    reservedMicroUsd: wallet.reservedMicroUsd,
    availableMicroUsd: wallet.availableMicroUsd,
  };
  const overShare =
    shareBps !== undefined &&
    BigInt(params.amountMicroUsd) * BigInt(10_000) >
      BigInt(Math.floor(balance.availableMicroUsd)) * BigInt(shareBps);
  if (balance.availableMicroUsd < params.amountMicroUsd || overShare) {
    throw new ManagedVeniceInsufficientBalanceError(undefined, balance);
  }

  const accountId = params.existingWalletAccountId ?? (await ensureManagedVeniceWalletAccount(params.userId, client)).id;
  // A plain insert, so the balance guard trigger always runs and a reference
  // already in use (by anyone) fails instead of overwriting that hold. An
  // upsert on reference_id updated the existing row, skipping the guard
  // (security review 2026-09, #167 second review).
  const { data, error } = await table(client, "managed_venice_reservations")
    .insert({
      account_id: accountId,
      user_id: params.userId,
      wallet_type: params.walletType,
      status: "active",
      reference_id: params.referenceId,
      estimated_cost_micro_usd: params.estimatedCostMicroUsd ?? params.amountMicroUsd,
      reserved_micro_usd: params.amountMicroUsd,
      discount_rate_bps: params.discountRateBps ?? 0,
      discount_micro_usd: params.discountMicroUsd ?? 0,
      model: params.model ?? null,
      endpoint: params.endpoint ?? "/api/v1/chat/completions",
      expires_at: params.expiresAt || null,
      metadata: params.metadata || {},
      // The key the hold belongs to, as a column, so the per-agent daily limit
      // guard counts it with an index.
      proxy_key_id: holdProxyKeyId(params.metadata),
      updated_at: new Date().toISOString(),
    })
    .select("id, status, reserved_micro_usd")
    .single();

  if (error || !data) {
    if (isInsufficientBalanceDbError(error)) {
      throw new ManagedVeniceInsufficientBalanceError();
    }
    const capError = agentSpendCapErrorFromDb(error, holdProxyKeyId(params.metadata));
    if (capError) throw capError;
    throw new Error(error?.message || "Failed to create managed Venice reservation");
  }

  const row = data as ReservationRow;
  return {
    id: row.id,
    status: row.status,
    reservedMicroUsd: row.reserved_micro_usd,
  };
}

export async function releaseManagedVeniceReservation(
  params: { userId: string; referenceId: string },
  db: SupabaseLike | null | undefined = supabaseAdmin
) {
  requireUserId(params.userId);
  const client = requireDb(db);
  const reservation = await loadReservation(client, params.userId, params.referenceId);
  if (!reservation || reservation.status !== "active") {
    return { released: false };
  }

  const captured = asNumber(reservation.captured_micro_usd);
  const released = Math.max(0, reservation.reserved_micro_usd - captured);
  const { data, error } = await table(client, "managed_venice_reservations")
    .update({
      status: "released",
      released_micro_usd: released,
      released_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", reservation.id)
    // Only a hold that is still active: a capture that landed since the read
    // above has already moved the money, and stays captured.
    .eq("status", "active")
    .select("id");

  if (error) {
    throw new Error(error.message || "Failed to release managed Venice reservation");
  }
  if (Array.isArray(data) && data.length === 0) {
    return { released: false };
  }

  return { released: true, releasedMicroUsd: released };
}

// Every wallet debit is one database function call
// (supabase/migrations/20260925201500_managed_venice_atomic_wallet_debits.sql).
// Each runs in one transaction under the per-user wallet lock that the
// reservation and card balance guards take, with the token lots row-locked
// oldest first, so:
//   * concurrent debits never lose one another (the pre-launch review's
//     "token-lot debit race": ten $0.05 captures on a $1.00 lot left $0.95);
//   * a debit spanning several lots lands whole or not at all;
//   * a capture debits the wallet and closes its hold together, so retrying
//     one whose outcome was lost (the stale-hold sweep does) never charges
//     twice.
type WalletRpcClient = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: QueryError }>;
};

async function callWalletFunction(
  db: SupabaseLike,
  fn: "capture_managed_venice_reservation" | "debit_managed_venice_wallet",
  args: Record<string, unknown>
) {
  const client = db as SupabaseLike & Partial<WalletRpcClient>;
  if (typeof client.rpc !== "function") {
    throw new Error(`Managed Venice wallet debits need a database client that can call ${fn}`);
  }
  const { data, error } = await client.rpc(fn, args);
  if (error) {
    if (isInsufficientBalanceDbError(error)) {
      throw new ManagedVeniceInsufficientBalanceError();
    }
    const message = error.message || "";
    if (message.includes("managed_venice_reservation_not_found")) {
      throw new Error("Managed Venice reservation not found");
    }
    if (message.includes("managed_venice_capture_exceeds_reservation")) {
      throw new Error("Capture amount exceeds reservation");
    }
    throw new Error(`${fn} failed: ${message || error.code || "unknown error"}`);
  }
  if (!data || typeof data !== "object") {
    throw new Error(`${fn} returned no result`);
  }
  return data as Record<string, unknown>;
}

export async function debitManagedVeniceWallet(
  params: {
    userId: string;
    walletType: ManagedVeniceWalletType;
    existingWalletAccountId?: string;
    amountMicroUsd: number;
    referenceId: string;
  },
  db: SupabaseLike | null | undefined = supabaseAdmin
) {
  requireUserId(params.userId);
  requirePositiveMicroUsd(params.amountMicroUsd, "debit amount");
  if (!params.referenceId.trim()) {
    throw new Error("Managed Venice debit reference ID is required");
  }
  const client = requireDb(db);
  if (params.existingWalletAccountId && (await loadWalletAccountRow(client, params.userId))?.id !== params.existingWalletAccountId) {
    throw new ManagedVeniceInsufficientBalanceError();
  }
  // A debit with no hold behind it (chat overage, multimodal backlog). A card
  // debit still leaves every active card hold covered.
  await callWalletFunction(client, "debit_managed_venice_wallet", {
    p_user_id: params.userId,
    p_wallet_type: params.walletType,
    p_amount_micro_usd: params.amountMicroUsd,
    p_reference_id: params.referenceId,
  });
  return getManagedVeniceWalletSummary(params.userId, client, params.existingWalletAccountId);
}

export async function grantManagedVeniceCardTopUpCredit(
  params: {
    userId: string;
    amountMicroUsd: number;
    sessionId: string;
    amountTotalCents?: number | null;
    metadata?: Record<string, unknown>;
  },
  db: SupabaseLike | null | undefined = supabaseAdmin
) {
  requireUserId(params.userId);
  requirePositiveMicroUsd(params.amountMicroUsd, "managed Venice card top-up amount");
  if (!params.sessionId.trim()) {
    throw new Error("Managed Venice card top-up session ID is required");
  }

  const client = requireDb(db);
  const account = await ensureManagedVeniceWalletAccount(params.userId, client);
  const existing = await loadCardLedgerEntry(client, {
    userId: params.userId,
    source: "stripe",
    reason: "stripe_topup",
    referenceId: params.sessionId,
  });

  if (!existing) {
    const { error } = await table(client, "managed_venice_card_ledger_entries").insert({
      account_id: account.id,
      user_id: params.userId,
      amount_micro_usd: params.amountMicroUsd,
      source: "stripe",
      actor: "stripe_webhook",
      reason: "stripe_topup",
      reference_id: params.sessionId,
      metadata: {
        amountTotalCents: params.amountTotalCents ?? null,
        ...(params.metadata || {}),
      },
    });

    if (error && !isUniqueViolation(error)) {
      throw new Error(error.message || "Failed to credit managed Venice card wallet");
    }
  }

  await appendManagedVeniceFinancialEvent(
    {
      userId: params.userId,
      accountId: account.id,
      walletType: "card",
      eventType: "card_topup",
      referenceId: params.sessionId,
      idempotencyKey: `managed_venice_card_topup:${params.sessionId}`,
      amountMicroUsd: params.amountMicroUsd,
      metadata: {
        amountTotalCents: params.amountTotalCents ?? null,
        ...(params.metadata || {}),
      },
    },
    client
  );

  return getManagedVeniceWalletSummary(params.userId, client);
}

// Credit a user back for an overcharge surfaced by the daily reconciliation
// cron. The USD refund itself is always paid into the CARD ledger — refunds are
// stable USD amounts and the lots-based hermesos wallet can't take an arbitrary
// mid-stream USD credit without a token price + quote we don't have at refund
// time (inventing one would corrupt the lot ledger). The card credit is
// spendable from either wallet on future managed Venice usage, so the user is
// made whole regardless.
//
// What DID need fixing (F177): the financial-event row hardcoded
// walletType:'card', so a token-funded user's refund was attributed to the
// wrong wallet in the financial ledger — it looked like they paid from card
// when they paid from hermesos. We now thread the ORIGINAL walletType through
// and stamp the financial event + ledger metadata with it, so the ledger
// correctly reflects which wallet the user paid from while the refund still
// lands as a card credit. `creditedWallet` in metadata makes the card-credit
// settlement explicit for audit.
//
// Idempotent on (user_id, source="reconciliation", reason="overcharge_refund",
// reference_id) so re-running the reconciliation cron doesn't double-refund.
// The financial-event row is also gated on its idempotency key.
export async function refundManagedVeniceOvercharge(
  params: {
    userId: string;
    amountMicroUsd: number;
    referenceId: string;
    // The wallet the user ORIGINALLY paid from. Defaults to "card" to preserve
    // the historical attribution for callers that don't yet supply it.
    walletType?: ManagedVeniceWalletType;
    metadata?: Record<string, unknown>;
  },
  db: SupabaseLike | null | undefined = supabaseAdmin
) {
  requireUserId(params.userId);
  requirePositiveMicroUsd(params.amountMicroUsd, "reconciliation refund amount");
  if (!params.referenceId.trim()) {
    throw new Error("Managed Venice reconciliation refund reference ID is required");
  }

  const originalWalletType: ManagedVeniceWalletType = params.walletType ?? "card";
  const client = requireDb(db);
  const account = await ensureManagedVeniceWalletAccount(params.userId, client);

  const refundMetadata = {
    ...(params.metadata || {}),
    originalWalletType,
    creditedWallet: "card" as const,
  };

  const existingLedger = await loadCardLedgerEntry(client, {
    userId: params.userId,
    source: "reconciliation",
    reason: "overcharge_refund",
    referenceId: params.referenceId,
  });

  let alreadyRefunded = Boolean(existingLedger);
  if (!existingLedger) {
    const { error } = await table(client, "managed_venice_card_ledger_entries").insert({
      account_id: account.id,
      user_id: params.userId,
      amount_micro_usd: params.amountMicroUsd,
      source: "reconciliation",
      actor: "managed_venice_reconciliation_cron",
      reason: "overcharge_refund",
      reference_id: params.referenceId,
      metadata: refundMetadata,
    });
    if (error) {
      if (isUniqueViolation(error)) {
        alreadyRefunded = true;
      } else {
        throw new Error(
          error.message || "Failed to credit managed Venice card wallet for reconciliation refund",
        );
      }
    }
  }

  const event = await appendManagedVeniceFinancialEvent(
    {
      userId: params.userId,
      accountId: account.id,
      walletType: originalWalletType,
      eventType: "reconciliation_refund",
      referenceId: params.referenceId,
      idempotencyKey: `managed_venice_reconciliation_refund:${params.referenceId}`,
      amountMicroUsd: params.amountMicroUsd,
      metadata: refundMetadata,
    },
    client,
  );

  return { event, alreadyRefunded };
}

export async function captureManagedVeniceReservation(
  params: { userId: string; referenceId: string; captureMicroUsd: number },
  db: SupabaseLike | null | undefined = supabaseAdmin
) {
  requireUserId(params.userId);
  requireNonNegativeMicroUsd(params.captureMicroUsd, "capture amount");
  if (!params.referenceId.trim()) {
    throw new Error("Managed Venice reservation reference ID is required");
  }
  const result = await callWalletFunction(requireDb(db), "capture_managed_venice_reservation", {
    p_user_id: params.userId,
    p_reference_id: params.referenceId,
    p_capture_micro_usd: params.captureMicroUsd,
  });

  if (result.captured !== true) {
    // Already captured or released: nothing moved. A retry lands here.
    return {
      captured: false,
      capturedMicroUsd: asNumber(result.capturedMicroUsd),
    };
  }

  return {
    captured: true,
    capturedMicroUsd: asNumber(result.capturedMicroUsd),
    releasedMicroUsd: asNumber(result.releasedMicroUsd),
  };
}
