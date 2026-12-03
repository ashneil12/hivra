import type { CreditLedgerReason } from "@/lib/billing/credits";
import {
  CREDIT_UNIT_LABEL,
  appendCreditLedgerEntry,
  createCreditReservation,
  creditsToUsd,
  deriveCreditBalance,
  deriveReservedCreditBalance,
  getCachedCreditBalance,
  getCreditSummary,
  grantStripeTopUpCredits,
  isTopUpPackageCredits,
  recordComputeUsageDebit,
  recordLlmUsageEvent,
  releaseCreditReservation,
} from "@/lib/billing/credits";
import * as creditsModule from "@/lib/billing/credits";

interface LedgerEntry {
  user_id: string;
  amount_credits: number;
  source: string;
  reason: string;
  reference_id: string;
}

function createMemoryDb() {
  const accounts = new Map<
    string,
    {
      id: string;
      user_id: string;
      balance_cached_credits: number;
      stripe_customer_id: string | null;
    }
  >();
  const ledger: LedgerEntry[] = [];
  const ledgerKeys = new Set<string>();
  const payments = new Map<string, unknown>();
  const reservations: Array<Record<string, unknown>> = [];
  const usageEvents: Array<Record<string, unknown>> = [];
  const usageEventKeys = new Set<string>();
  const llmUsageEvents: Array<Record<string, unknown>> = [];
  const llmUsageEventKeys = new Set<string>();

  function creditAccountsTable() {
    return {
      select: () => ({
        eq: async (_column: string, userId: string) => {
          const existing = accounts.get(userId);
          return { data: existing ? [existing] : [], error: null };
        },
      }),
      upsert: (row: { user_id: string }) => ({
        select: () => ({
          single: async () => {
            const existing = accounts.get(row.user_id);
            if (existing) return { data: existing, error: null };

            const created = {
              id: `acct_${accounts.size + 1}`,
              user_id: row.user_id,
              balance_cached_credits: 0,
              stripe_customer_id: null,
            };
            accounts.set(row.user_id, created);
            return { data: created, error: null };
          },
        }),
      }),
      update: (patch: { balance_cached_credits?: number; stripe_customer_id?: string }) => ({
        eq: async (_column: string, id: string) => {
          for (const account of accounts.values()) {
            if (account.id === id) {
              Object.assign(account, patch);
            }
          }
          return { error: null };
        },
      }),
    };
  }

  function ledgerTable() {
    return {
      insert: async (row: LedgerEntry) => {
        const key = `${row.source}:${row.reference_id}:${row.reason}`;
        if (ledgerKeys.has(key)) {
          return { error: { code: "23505", message: "duplicate key" } };
        }

        ledgerKeys.add(key);
        ledger.push(row);
        return { error: null };
      },
      select: () => ({
        eq: async (_column: string, userId: string) => ({
          data: ledger.filter((entry) => entry.user_id === userId),
          error: null,
        }),
      }),
    };
  }

  function paymentTransactionsTable() {
    return {
      upsert: async (row: { provider: string; provider_reference_id: string }) => {
        payments.set(`${row.provider}:${row.provider_reference_id}`, row);
        return { error: null };
      },
    };
  }

  function creditReservationsTable() {
    return {
      upsert: (
        row: Record<string, unknown>,
        options?: { onConflict?: string; ignoreDuplicates?: boolean }
      ) => {
        const existingIndex = reservations.findIndex((reservation) =>
          reservation.user_id === row.user_id &&
          reservation.reason === row.reason &&
          reservation.reference_id === row.reference_id
        );

        let returnedRows: Array<Record<string, unknown>>;
        if (existingIndex >= 0 && options?.ignoreDuplicates) {
          returnedRows = [];
        } else {
          const stored = {
            id: existingIndex >= 0 ? reservations[existingIndex].id : `reservation_${reservations.length + 1}`,
            ...row,
          };
          if (existingIndex >= 0) {
            reservations[existingIndex] = { ...reservations[existingIndex], ...stored };
          } else {
            reservations.push(stored);
          }
          returnedRows = [stored];
        }

        return {
          select: () => ({
            single: async () =>
              returnedRows.length === 1
                ? { data: returnedRows[0], error: null }
                : { data: null, error: { code: "PGRST116", message: "0 rows" } },
            then: (
              resolve: (value: { data: Array<Record<string, unknown>>; error: null }) => unknown,
              reject?: (reason: unknown) => unknown
            ) => Promise.resolve({ data: returnedRows, error: null }).then(resolve, reject),
          }),
        };
      },
      select: () => {
        const filters: Record<string, unknown> = {};
        const orPredicates: Array<(reservation: Record<string, unknown>) => boolean> = [];
        const query: {
          eq: jest.Mock;
          or: jest.Mock;
          then: Promise<{ data: Array<Record<string, unknown>>; error: null }>["then"];
        } = {} as {
          eq: jest.Mock;
          or: jest.Mock;
          then: Promise<{ data: Array<Record<string, unknown>>; error: null }>["then"];
        };

        query.eq = jest.fn((column: string, value: unknown) => {
          filters[column] = value;
          return query;
        });
        query.or = jest.fn((expr: string) => {
          const clauses = expr.split(",").map((clause) => clause.trim());
          orPredicates.push((reservation) =>
            clauses.some((clause) => {
              const isNull = /^([a-z0-9_]+).is.null$/i.exec(clause);
              if (isNull) {
                return reservation[isNull[1]] === null || reservation[isNull[1]] === undefined;
              }
              const gt = /^([a-z0-9_]+).gt.(.+)$/i.exec(clause);
              if (gt) {
                const raw = reservation[gt[1]];
                if (typeof raw !== "string") return false;
                return Date.parse(raw) > Date.parse(gt[2]);
              }
              throw new Error(`Unsupported .or() clause in test double: ${clause}`);
            })
          );
          return query;
        });
        query.then = (resolve, reject) =>
          Promise.resolve({
            data: reservations.filter(
              (reservation) =>
                Object.entries(filters).every(([column, value]) => reservation[column] === value) &&
                orPredicates.every((predicate) => predicate(reservation))
            ),
            error: null,
          }).then(resolve, reject);

        return query;
      },
      update: (patch: Record<string, unknown>) => {
        const filters: Record<string, unknown> = {};
        const lteFilters: Array<[string, string]> = [];
        const query: {
          eq: jest.Mock;
          lte: jest.Mock;
          then: Promise<{ error: null }>["then"];
        } = {} as {
          eq: jest.Mock;
          lte: jest.Mock;
          then: Promise<{ error: null }>["then"];
        };

        query.eq = jest.fn((column: string, value: unknown) => {
          filters[column] = value;
          return query;
        });
        query.lte = jest.fn((column: string, value: unknown) => {
          lteFilters.push([column, String(value)]);
          return query;
        });
        query.then = (resolve, reject) => {
          for (const reservation of reservations) {
            const eqMatch = Object.entries(filters).every(([column, value]) => reservation[column] === value);
            const lteMatch = lteFilters.every(([column, bound]) => {
              const raw = reservation[column];
              return typeof raw === "string" && Date.parse(raw) <= Date.parse(bound);
            });
            if (eqMatch && lteMatch) {
              Object.assign(reservation, patch);
            }
          }

          return Promise.resolve({ error: null }).then(resolve, reject);
        };

        return query;
      },
    };
  }

  function computeUsageEventsTable() {
    return {
      insert: async (row: Record<string, unknown>) => {
        const key = `${row.usage_kind}:${row.reference_id}`;
        if (usageEventKeys.has(key)) {
          return { error: { code: "23505", message: "duplicate key" } };
        }

        usageEventKeys.add(key);
        usageEvents.push(row);
        return { error: null };
      },
    };
  }

  function llmUsageEventsTable() {
    return {
      insert: async (row: Record<string, unknown>) => {
        const key = `${row.billing_source}:${row.reference_id}`;
        if (llmUsageEventKeys.has(key)) {
          return { error: { code: "23505", message: "duplicate key" } };
        }

        llmUsageEventKeys.add(key);
        llmUsageEvents.push(row);
        return { error: null };
      },
    };
  }

  function table(name: string) {
    if (name === "credit_accounts") return creditAccountsTable();
    if (name === "credit_ledger_entries") return ledgerTable();
    if (name === "payment_transactions") return paymentTransactionsTable();
    if (name === "credit_reservations") return creditReservationsTable();
    if (name === "compute_usage_events") return computeUsageEventsTable();
    if (name === "llm_usage_events") return llmUsageEventsTable();

    throw new Error(`Unexpected table ${name}`);
  }

  return {
    db: { from: table },
    ledger,
    payments,
    reservations,
    usageEvents,
    llmUsageEvents,
  };
}

describe("credits billing domain", () => {
  it("uses integer credits and grants no monthly plan credits", () => {
    expect(CREDIT_UNIT_LABEL).toBe("100 credits = $1");
    expect(creditsToUsd(500)).toBe(5);
    // Plans no longer grant monthly credits: nothing spends them, so the
    // grant (and its helpers) were removed rather than shown as a balance.
    expect(Object.keys(creditsModule)).not.toEqual(expect.arrayContaining(["grantSubscriptionCycleCredits"]));
    expect(Object.keys(creditsModule)).not.toEqual(expect.arrayContaining(["getPlanMonthlyCreditGrant"]));
  });

  it("validates allowed top-up packages", () => {
    expect(isTopUpPackageCredits(500)).toBe(true);
    expect(isTopUpPackageCredits(1000)).toBe(true);
    expect(isTopUpPackageCredits(2500)).toBe(true);
    expect(isTopUpPackageCredits(5000)).toBe(true);
    expect(isTopUpPackageCredits(750)).toBe(false);
  });

  it("derives balance from append-only ledger entries", async () => {
    const { db } = createMemoryDb();

    await appendCreditLedgerEntry(
      {
        userId: "user_1",
        amountCredits: 500,
        source: "stripe",
        actor: "stripe_webhook",
        reason: "stripe_topup",
        referenceId: "cs_1",
      },
      db
    );
    await appendCreditLedgerEntry(
      {
        userId: "user_1",
        amountCredits: -125,
        source: "system",
        actor: "billing_worker",
        reason: "compute_debit",
        referenceId: "usage_1",
      },
      db
    );

    await expect(deriveCreditBalance("user_1", db)).resolves.toBe(375);
  });

  it("uses the atomic recompute RPC for the cached balance when it is available", async () => {
    const { db } = createMemoryDb();
    // The real RPC recomputes + persists atomically and returns the balance.
    const rpc = jest.fn(async () => ({ data: 999, error: null }));
    const dbWithRpc = { ...db, rpc };

    const result = await appendCreditLedgerEntry(
      {
        userId: "user_1",
        amountCredits: 500,
        source: "stripe",
        actor: "stripe_webhook",
        reason: "stripe_topup",
        referenceId: "cs_rpc",
      },
      dbWithRpc
    );

    // Returned the RPC's value (proves the atomic path was taken, not the
    // derive-then-write fallback which would return the real ledger sum, 500).
    expect(result.balance).toBe(999);
    expect(rpc).toHaveBeenCalledWith("refresh_credit_account_cached_balance", {
      p_account_id: "acct_1",
    });
  });

  it("falls back to derive-then-write when the recompute RPC is unavailable", async () => {
    const { db } = createMemoryDb(); // no `.rpc` on this client

    await appendCreditLedgerEntry(
      {
        userId: "user_1",
        amountCredits: 500,
        source: "stripe",
        actor: "stripe_webhook",
        reason: "stripe_topup",
        referenceId: "cs_fb1",
      },
      db
    );
    const second = await appendCreditLedgerEntry(
      {
        userId: "user_1",
        amountCredits: -125,
        source: "system",
        actor: "billing_worker",
        reason: "compute_debit",
        referenceId: "usage_fb1",
      },
      db
    );

    // Fallback derives the real balance from the ledger.
    expect(second.balance).toBe(375);
  });

  it("does not double-credit duplicate references", async () => {
    const { db, ledger } = createMemoryDb();

    const first = await grantStripeTopUpCredits(
      {
        userId: "user_1",
        sessionId: "cs_duplicate",
        packageCredits: 1000,
        amountTotalCents: 1000,
      },
      db
    );
    const second = await grantStripeTopUpCredits(
      {
        userId: "user_1",
        sessionId: "cs_duplicate",
        packageCredits: 1000,
        amountTotalCents: 1000,
      },
      db
    );

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.balance).toBe(1000);
    expect(ledger).toHaveLength(1);
  });

  it("requires user, actor, reference, and a non-zero integer amount", async () => {
    const { db } = createMemoryDb();

    await expect(
      appendCreditLedgerEntry(
        {
          userId: "user_1",
          amountCredits: 0,
          source: "stripe",
          actor: "stripe_webhook",
          reason: "stripe_topup",
          referenceId: "cs_1",
        },
        db
      )
    ).rejects.toThrow(/non-zero integer/);

    await expect(
      appendCreditLedgerEntry(
        {
          userId: "user_1",
          amountCredits: 500,
          source: "stripe",
          actor: "",
          reason: "stripe_topup",
          referenceId: "cs_1",
        },
        db
      )
    ).rejects.toThrow(/actor is required/);

    await expect(
      appendCreditLedgerEntry(
        {
          userId: "",
          amountCredits: 500,
          source: "stripe",
          actor: "stripe_webhook",
          reason: "stripe_topup",
          referenceId: "cs_1",
        },
        db
      )
    ).rejects.toThrow(/user ID is required/);

    await expect(
      appendCreditLedgerEntry(
        {
          userId: "user_1",
          amountCredits: 500,
          source: "stripe",
          actor: "stripe_webhook",
          reason: "stripe_topup",
          referenceId: "",
        },
        db
      )
    ).rejects.toThrow(/reference ID is required/);
  });

  // Characterization: with NO provenance params the grant writes exactly what
  // the pre-parameterization code hardcoded — Stripe callers see zero change.
  it("tracks active credit reservations separately from ledger balance", async () => {
    const { db, reservations } = createMemoryDb();

    const reservation = await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 250,
        reason: "compute_hour_buffer",
        referenceId: "inst_1:2026-04-24T12",
        metadata: { instanceId: "inst_1" },
      },
      db
    );

    expect(reservation).toEqual({
      id: "reservation_1",
      amountCredits: 250,
      status: "active",
    });
    await expect(deriveReservedCreditBalance("user_1", db)).resolves.toBe(250);

    await releaseCreditReservation(
      {
        userId: "user_1",
        reason: "compute_hour_buffer",
        referenceId: "inst_1:2026-04-24T12",
      },
      db
    );

    await expect(deriveReservedCreditBalance("user_1", db)).resolves.toBe(0);
    expect(reservations[0]).toEqual(expect.objectContaining({
      status: "released",
    }));
  });

  it("excludes expired active reservations when deriving reserved credit balance", async () => {
    const { db } = createMemoryDb();

    await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 100,
        reason: "compute_hour_buffer",
        referenceId: "expired_1",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
      db
    );
    await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 250,
        reason: "compute_hour_buffer",
        referenceId: "future_1",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      db
    );
    await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 150,
        reason: "compute_hour_buffer",
        referenceId: "no_expiry_1",
        expiresAt: null,
      },
      db
    );

    await expect(deriveReservedCreditBalance("user_1", db)).resolves.toBe(400);
  });

  it("transitions past-due active reservations to expired before inserting a new reservation", async () => {
    const { db, reservations } = createMemoryDb();
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const futureIso = new Date(Date.now() + 60_000).toISOString();

    reservations.push(
      {
        id: "reservation_past",
        user_id: "user_1",
        account_id: "account_1",
        amount_credits: 500,
        status: "active",
        reason: "compute_hour_buffer",
        reference_id: "past_1",
        expires_at: pastIso,
      },
      {
        id: "reservation_future",
        user_id: "user_1",
        account_id: "account_1",
        amount_credits: 100,
        status: "active",
        reason: "compute_hour_buffer",
        reference_id: "future_1",
        expires_at: futureIso,
      },
      {
        id: "reservation_no_expiry",
        user_id: "user_1",
        account_id: "account_1",
        amount_credits: 50,
        status: "active",
        reason: "compute_hour_buffer",
        reference_id: "no_expiry_1",
        expires_at: null,
      },
      {
        id: "reservation_other_user_past",
        user_id: "user_2",
        account_id: "account_2",
        amount_credits: 300,
        status: "active",
        reason: "compute_hour_buffer",
        reference_id: "other_past_1",
        expires_at: pastIso,
      }
    );

    let activeAtUpsert: number | null = null;
    const origFrom = db.from;
    const wrappedDb = {
      ...db,
      from: (name: string) => {
        const tbl = origFrom(name) as Record<string, unknown>;
        if (name !== "credit_reservations") return tbl;
        const origUpsert = tbl.upsert as (...args: unknown[]) => unknown;
        return {
          ...tbl,
          upsert: (...args: unknown[]) => {
            activeAtUpsert = reservations
              .filter((r) => r.user_id === "user_1" && r.status === "active")
              .reduce((sum, r) => sum + Number(r.amount_credits), 0);
            return origUpsert(...args);
          },
        };
      },
    };

    const created = await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 400,
        reason: "compute_hour_buffer",
        referenceId: "fresh_1",
        expiresAt: futureIso,
      },
      wrappedDb
    );

    expect(created.status).toBe("active");
    // Mirrors Postgres BEFORE INSERT trigger enforce_credit_reservation_balance():
    // expired row was transitioned out of status='active' before the upsert ran.
    expect(activeAtUpsert).toBe(150);
    expect(reservations.find((r) => r.id === "reservation_past")?.status).toBe("expired");
    expect(reservations.find((r) => r.id === "reservation_future")?.status).toBe("active");
    expect(reservations.find((r) => r.id === "reservation_no_expiry")?.status).toBe("active");
    expect(reservations.find((r) => r.id === "reservation_other_user_past")?.status).toBe("active");
  });

  it("does not resurrect a released or captured reservation on delayed retry", async () => {
    const { db, reservations } = createMemoryDb();

    const initial = await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 250,
        reason: "compute_hour_buffer",
        referenceId: "retry_ref_1",
      },
      db
    );
    expect(initial.status).toBe("active");

    await releaseCreditReservation(
      {
        userId: "user_1",
        reason: "compute_hour_buffer",
        referenceId: "retry_ref_1",
      },
      db
    );

    const retried = await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 250,
        reason: "compute_hour_buffer",
        referenceId: "retry_ref_1",
      },
      db
    );

    expect(retried).toEqual({
      id: initial.id,
      amountCredits: 250,
      status: "released",
    });
    expect(reservations).toHaveLength(1);
    expect(reservations[0].status).toBe("released");
    await expect(deriveReservedCreditBalance("user_1", db)).resolves.toBe(0);

    reservations[0].status = "captured";
    const retriedCaptured = await createCreditReservation(
      {
        userId: "user_1",
        amountCredits: 250,
        reason: "compute_hour_buffer",
        referenceId: "retry_ref_1",
      },
      db
    );
    expect(retriedCaptured.status).toBe("captured");
    expect(reservations[0].status).toBe("captured");
    await expect(deriveReservedCreditBalance("user_1", db)).resolves.toBe(0);
  });

  it("records compute usage debits idempotently through usage events and ledger entries", async () => {
    const { db, ledger, usageEvents } = createMemoryDb();

    await grantStripeTopUpCredits(
      {
        userId: "user_1",
        sessionId: "cs_1",
        packageCredits: 500,
        amountTotalCents: 500,
      },
      db
    );

    const first = await recordComputeUsageDebit(
      {
        userId: "user_1",
        instanceId: "inst_1",
        amountCredits: 125,
        referenceId: "inst_1:2026-04-24T12",
        periodStart: "2026-04-24T12:00:00.000Z",
        periodEnd: "2026-04-24T13:00:00.000Z",
      },
      db
    );
    const duplicate = await recordComputeUsageDebit(
      {
        userId: "user_1",
        instanceId: "inst_1",
        amountCredits: 125,
        referenceId: "inst_1:2026-04-24T12",
        periodStart: "2026-04-24T12:00:00.000Z",
        periodEnd: "2026-04-24T13:00:00.000Z",
      },
      db
    );

    expect(first).toEqual({ inserted: true, balance: 375 });
    expect(duplicate).toEqual({ inserted: false, balance: 375 });
    expect(usageEvents).toEqual([
      expect.objectContaining({
        user_id: "user_1",
        instance_id: "inst_1",
        credits_delta: -125,
        usage_kind: "compute",
        reference_id: "inst_1:2026-04-24T12",
        status: "recorded",
      }),
    ]);
    expect(ledger).toEqual([
      expect.objectContaining({
        reason: "stripe_topup",
        amount_credits: 500,
      }),
      expect.objectContaining({
        reason: "compute_debit",
        source: "system",
        actor: "billing_worker",
        amount_credits: -125,
        reference_id: "inst_1:2026-04-24T12",
      }),
    ]);
  });

  it("records Hermes credit LLM usage separately from compute usage", async () => {
    const { db, ledger, llmUsageEvents, usageEvents } = createMemoryDb();

    await grantStripeTopUpCredits(
      {
        userId: "user_1",
        sessionId: "cs_llm",
        packageCredits: 1000,
        amountTotalCents: 1000,
      },
      db
    );

    const first = await recordLlmUsageEvent(
      {
        userId: "user_1",
        referenceId: "llm:chat_1:turn_1",
        provider: "bankr",
        model: "claude-opus-4.7",
        billingSource: "hermes_credits",
        amountCredits: 75,
        instanceId: "00000000-0000-4000-8000-000000000001",
        conversationId: "chat_1",
        promptTokens: 1000,
        completionTokens: 500,
      },
      db
    );
    const duplicate = await recordLlmUsageEvent(
      {
        userId: "user_1",
        referenceId: "llm:chat_1:turn_1",
        provider: "bankr",
        model: "claude-opus-4.7",
        billingSource: "hermes_credits",
        amountCredits: 75,
        instanceId: "00000000-0000-4000-8000-000000000001",
        conversationId: "chat_1",
      },
      db
    );

    expect(first).toEqual({ inserted: true, debited: true, balance: 925 });
    expect(duplicate).toEqual({ inserted: false, debited: false, balance: 925 });
    expect(usageEvents).toHaveLength(0);
    expect(llmUsageEvents).toEqual([
      expect.objectContaining({
        user_id: "user_1",
        provider: "bankr",
        model: "claude-opus-4.7",
        billing_source: "hermes_credits",
        credits_delta: -75,
        prompt_tokens: 1000,
        completion_tokens: 500,
        total_tokens: 1500,
        reference_id: "llm:chat_1:turn_1",
      }),
    ]);
    expect(ledger).toEqual([
      expect.objectContaining({
        reason: "stripe_topup",
        amount_credits: 1000,
      }),
      expect.objectContaining({
        reason: "llm_debit",
        source: "system",
        actor: "llm_gateway",
        amount_credits: -75,
        reference_id: "llm:chat_1:turn_1",
      }),
    ]);
  });

  it("tracks Bankr LLM credits without debiting Hermes credits", async () => {
    const { db, ledger, llmUsageEvents } = createMemoryDb();

    const result = await recordLlmUsageEvent(
      {
        userId: "user_1",
        referenceId: "bankr-llm-request-1",
        provider: "bankr",
        model: "gemini-3-flash",
        billingSource: "bankr_llm_credits",
        promptTokens: 250,
        completionTokens: 125,
      },
      db
    );

    expect(result).toEqual({ inserted: true, debited: false, balance: null });
    expect(ledger).toHaveLength(0);
    expect(llmUsageEvents).toEqual([
      expect.objectContaining({
        billing_source: "bankr_llm_credits",
        credits_delta: 0,
        total_tokens: 375,
      }),
    ]);
  });

  it("rejects non-Hermes LLM usage that tries to debit Hermes credits", async () => {
    const { db } = createMemoryDb();

    await expect(
      recordLlmUsageEvent(
        {
          userId: "user_1",
          referenceId: "byo-key-request-1",
          provider: "openrouter",
          model: "openai/gpt-5.4",
          billingSource: "byo_key",
          amountCredits: 25,
        },
        db
      )
    ).rejects.toThrow(/Only Hermes credit LLM usage/);
  });

  it("returns credit summary for the billing usage API", async () => {
    const { db } = createMemoryDb();

    await grantStripeTopUpCredits(
      {
        userId: "user_1",
        sessionId: "cs_1",
        packageCredits: 500,
        amountTotalCents: 500,
      },
      db
    );

    await expect(getCreditSummary("user_1", "operator", db)).resolves.toEqual({
      balance: 500,
      unit: "100 credits = $1",
    });
  });

  it("getCachedCreditBalance reads the cached column, not a full ledger scan", async () => {
    // Performance regression guard: the dashboard polls this on a timer.
    // The cached column is maintained synchronously by every
    // appendCreditLedgerEntry, so a read should NEVER hit the
    // credit_ledger_entries table when the cache is populated.
    //
    // Approach: build a minimal db where credit_ledger_entries throws on
    // any access. If getCachedCreditBalance returns successfully, we know
    // it didn't touch the ledger.
    const accounts = new Map<
      string,
      { id: string; user_id: string; balance_cached_credits: number | null }
    >();
    accounts.set("user_cached", {
      id: "acct_cached",
      user_id: "user_cached",
      balance_cached_credits: 500,
    });
    const db = {
      from: (name: string) => {
        if (name === "credit_accounts") {
          return {
            select: () => ({
              eq: async () => ({ data: [accounts.get("user_cached")], error: null }),
            }),
            upsert: () => {
              throw new Error("BUG: the cached read should not upsert credit_accounts");
            },
          };
        }
        if (name === "credit_ledger_entries") {
          throw new Error("BUG: read path should not hit credit_ledger_entries");
        }
        throw new Error(`Unexpected table: ${name}`);
      },
    };

    const balance = await getCachedCreditBalance(
      "user_cached",
      db as unknown as Parameters<typeof getCachedCreditBalance>[1]
    );
    expect(balance).toBe(500);
  });

  it("getCachedCreditBalance falls back to derive + write on a null cache", async () => {
    // Legacy account row whose balance_cached_credits has never been set.
    // The first read should derive once and backfill so subsequent reads
    // are fast.
    const accounts = new Map<
      string,
      { id: string; user_id: string; balance_cached_credits: number | null }
    >();
    accounts.set("user_legacy", {
      id: "acct_legacy",
      user_id: "user_legacy",
      balance_cached_credits: null,
    });
    const ledger: Array<{ user_id: string; amount_credits: number }> = [
      { user_id: "user_legacy", amount_credits: 200 },
      { user_id: "user_legacy", amount_credits: 50 },
    ];
    let updateWritten: number | null = null;

    const db = {
      from: (name: string) => {
        if (name === "credit_accounts") {
          return {
            select: () => ({
              eq: async () => ({ data: [accounts.get("user_legacy")], error: null }),
            }),
            upsert: () => {
              throw new Error("BUG: the cached read should not upsert credit_accounts");
            },
            update: (patch: { balance_cached_credits?: number }) => ({
              eq: async () => {
                if (typeof patch.balance_cached_credits === "number") {
                  updateWritten = patch.balance_cached_credits;
                  const a = accounts.get("user_legacy");
                  if (a) a.balance_cached_credits = patch.balance_cached_credits;
                }
                return { error: null };
              },
            }),
          };
        }
        if (name === "credit_ledger_entries") {
          return {
            select: () => ({
              eq: async () => ({ data: ledger, error: null }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${name}`);
      },
    };

    const balance = await getCachedCreditBalance(
      "user_legacy",
      db as unknown as Parameters<typeof getCachedCreditBalance>[1]
    );

    expect(balance).toBe(250);
    // Critical: the cache was actually written so the next read is cheap.
    expect(updateWritten).toBe(250);
  });

  it("getCachedCreditBalance backfills through the SQL recompute RPC, not a ledger sum in app code", async () => {
    // Null cache on an existing account: the backfill must ask the database to
    // sum the ledger. The ledger table throws on access, so an app-side sum
    // would fail this test.
    const account = {
      id: "acct_rpc",
      user_id: "user_rpc",
      balance_cached_credits: null,
      stripe_customer_id: null,
    };
    const rpc = jest.fn(async () => ({ data: 175, error: null }));
    const db = {
      from: (name: string) => {
        if (name === "credit_accounts") {
          return {
            select: () => ({
              eq: async () => ({ data: [account], error: null }),
            }),
            upsert: () => {
              throw new Error("BUG: the cached read should not upsert credit_accounts");
            },
          };
        }
        if (name === "credit_ledger_entries") {
          throw new Error("BUG: backfill should not sum credit_ledger_entries in app code");
        }
        throw new Error(`Unexpected table: ${name}`);
      },
      rpc,
    };

    const balance = await getCachedCreditBalance(
      "user_rpc",
      db as unknown as Parameters<typeof getCachedCreditBalance>[1]
    );

    expect(balance).toBe(175);
    expect(rpc).toHaveBeenCalledWith("refresh_credit_account_cached_balance", {
      p_account_id: "acct_rpc",
    });
  });

  it("admits the Wave 6.1 marketplace/transfer ledger reasons (and keeps existing ones)", () => {
    // CreditLedgerReason gates every appendCreditLedgerEntry call site at the
    // type level; it must mirror the DB reason CHECK widened in migration
    // 20260613200000. If a value here stops type-checking, the union and the
    // CHECK have drifted apart.
    const existingReasons: CreditLedgerReason[] = [
      "stripe_topup",
      "subscription_grant",
      "admin_adjustment",
      "refund",
      "bonus_credit",
      "compute_debit",
      "llm_debit",
      "crypto_topup",
    ];
    const newReasons: CreditLedgerReason[] = [
      "marketplace_purchase",
      "marketplace_earn",
      "transfer",
    ];

    expect(existingReasons).toHaveLength(8);
    expect(newReasons).toEqual([
      "marketplace_purchase",
      "marketplace_earn",
      "transfer",
    ]);

    // The new reasons flow through appendCreditLedgerEntry unchanged — they are
    // valid `reason` values, not just standalone strings.
    const accepts = (reason: CreditLedgerReason): CreditLedgerReason => reason;
    expect(accepts("marketplace_purchase")).toBe("marketplace_purchase");
    expect(accepts("marketplace_earn")).toBe("marketplace_earn");
    expect(accepts("transfer")).toBe("transfer");
  });
});
