/** @jest-environment node */
import {
  BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED,
  BANKR_WITHDRAWAL_STAGE_PRE_SEND,
  WITHDRAWAL_RECONCILIATION_REQUIRED_MESSAGE,
  markWithdrawalClaimBroadcastAttempted,
  resolveInFlightClaimConflict,
} from "../bankr-withdraw-helpers";
import {
  createWithdrawalClaim,
  executeClaimedTransfer,
} from "../bankr-instance-withdraw-claim";

jest.mock("@/lib/logger", () => ({
  log: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

interface MockRow {
  id: string;
  user_id: string;
  status: string;
  stage: string;
  tx_hash: string | null;
  error_message: string | null;
  created_at: string;
}

function makeInMemoryClaimsDb(initialRows: MockRow[] = [], options?: { failBroadcastStageUpdate?: boolean }) {
  const rows: MockRow[] = initialRows.map((r) => ({ ...r }));
  const operations: string[] = [];
  let seq = 1;

  const db = {
    rows,
    operations,
    from: (table: string) => {
      if (table !== "bankr_withdrawals") throw new Error(`Unexpected table: ${table}`);
      return {
        insert: (payload: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              operations.push(`insert:${String(payload.stage ?? "default")}`);
              const existing = rows.find(
                (r) => r.user_id === payload.user_id && r.status === "in_flight"
              );
              if (existing) {
                return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
              }
              const row: MockRow = {
                id: `claim_${seq++}`,
                user_id: String(payload.user_id),
                status: String(payload.status),
                stage: String(payload.stage ?? BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED),
                tx_hash: null,
                error_message: null,
                created_at: new Date().toISOString(),
              };
              rows.push(row);
              return { data: { id: row.id }, error: null };
            },
          }),
        }),
        select: () => {
          const filters: Array<(r: MockRow) => boolean> = [];
          const chain = {
            eq: (col: string, val: unknown) => {
              filters.push((r) => (r as unknown as Record<string, unknown>)[col] === val);
              return chain;
            },
            maybeSingle: async () => {
              const found = rows.find((r) => filters.every((f) => f(r))) ?? null;
              return { data: found ? { ...found } : null, error: null };
            },
          };
          return chain;
        },
        update: (values: Record<string, unknown>) => {
          const filters: Array<(r: MockRow) => boolean> = [];
          const apply = () => {
            if (
              options?.failBroadcastStageUpdate &&
              values.stage === BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED
            ) {
              operations.push("update:stage_failed");
              return { data: null, error: { message: "db write timeout" } };
            }
            const matched: MockRow[] = [];
            for (const row of rows) {
              if (filters.every((f) => f(row))) {
                Object.assign(row, values);
                matched.push({ ...row });
              }
            }
            operations.push(`update:${String(values.stage ?? values.status ?? "other")}`);
            return { data: matched.map((r) => ({ id: r.id })), error: null };
          };
          const chain = {
            eq: (col: string, val: unknown) => {
              filters.push((r) => (r as unknown as Record<string, unknown>)[col] === val);
              return chain;
            },
            is: (col: string, val: null) => {
              filters.push((r) => (r as unknown as Record<string, unknown>)[col] === val);
              return chain;
            },
            lt: (col: string, val: string) => {
              filters.push((r) => String((r as unknown as Record<string, unknown>)[col]) < val);
              return chain;
            },
            select: async () => apply(),
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              Promise.resolve(apply()).then(resolve, reject),
          };
          return chain;
        },
      };
    },
  };
  return db;
}

describe("bankr withdrawal 2-stage claim machine & reconciler", () => {
  const nowMs = Date.now();
  const staleCreatedAt = new Date(nowMs - 30 * 60 * 1000).toISOString();
  const freshCreatedAt = new Date(nowMs - 2 * 60 * 1000).toISOString();

  it("stamps broadcast_attempted strictly before submit and fails closed if stamping fails", async () => {
    const db = makeInMemoryClaimsDb([], { failBroadcastStageUpdate: true });
    const claim = await createWithdrawalClaim({
      userId: "user_fail_closed",
      amountRaw: "100",
      recipient: "0x1111111111111111111111111111111111111111",
      chain: "base",
      tokenSymbol: "HERMESOS",
      tokenAddress: "0x95ccfd2b81a9667b0cc979992632f98fc853eba3",
      tokenDecimals: 18,
      db: db as never,
    });
    expect(claim.claimId).toBe("claim_1");
    expect(db.rows[0].stage).toBe(BANKR_WITHDRAWAL_STAGE_PRE_SEND);

    const submit = jest.fn(async () => "0xshould_not_run");
    const outcome = await executeClaimedTransfer({
      claimId: claim.claimId,
      db: db as never,
      userId: "user_fail_closed",
      amountRaw: "100",
      amountDisplay: "1",
      recipient: "0x1111111111111111111111111111111111111111",
      submit,
    });

    expect(outcome.ok).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(db.rows[0].status).toBe("cancelled");
    expect(db.rows[0].stage).toBe(BANKR_WITHDRAWAL_STAGE_PRE_SEND);
  });

  it("transitions to broadcast_attempted before invoking submit on the happy path", async () => {
    const db = makeInMemoryClaimsDb();
    const claim = await createWithdrawalClaim({
      userId: "user_happy",
      amountRaw: "100",
      recipient: "0x1111111111111111111111111111111111111111",
      chain: "base",
      tokenSymbol: "HERMESOS",
      tokenAddress: "0x95ccfd2b81a9667b0cc979992632f98fc853eba3",
      tokenDecimals: 18,
      db: db as never,
    });
    let stageDuringSubmit: string | null = null;
    const outcome = await executeClaimedTransfer({
      claimId: claim.claimId,
      db: db as never,
      userId: "user_happy",
      amountRaw: "100",
      amountDisplay: "1",
      recipient: "0x1111111111111111111111111111111111111111",
      submit: async () => {
        stageDuringSubmit = db.rows[0].stage;
        return "0xtx";
      },
    });

    expect(outcome).toEqual({ ok: true, txHash: "0xtx" });
    expect(stageDuringSubmit).toBe(BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED);
    expect(db.operations).toEqual([
      "insert:claimed_pre_send",
      "update:broadcast_attempted",
      "update:submitted",
    ]);
  });

  it("auto-clears stale claimed_pre_send claims with null tx_hash and retries the insert", async () => {
    const db = makeInMemoryClaimsDb([
      {
        id: "stale_presend",
        user_id: "user_stale_presend",
        status: "in_flight",
        stage: BANKR_WITHDRAWAL_STAGE_PRE_SEND,
        tx_hash: null,
        error_message: null,
        created_at: staleCreatedAt,
      },
    ]);

    const claim = await createWithdrawalClaim({
      userId: "user_stale_presend",
      amountRaw: "100",
      recipient: "0x1111111111111111111111111111111111111111",
      chain: "base",
      tokenSymbol: "HERMESOS",
      tokenAddress: "0x95ccfd2b81a9667b0cc979992632f98fc853eba3",
      tokenDecimals: 18,
      db: db as never,
    });

    expect(claim.claimId).toBe("claim_1");
    expect(db.rows.find((r) => r.id === "stale_presend")?.status).toBe("failed");
    expect(db.rows.find((r) => r.id === "claim_1")?.stage).toBe(BANKR_WITHDRAWAL_STAGE_PRE_SEND);
  });

  it("never auto-clears stale broadcast_attempted claims without on-chain confirmation", async () => {
    const db = makeInMemoryClaimsDb([
      {
        id: "stale_broadcast",
        user_id: "user_sigkill",
        status: "in_flight",
        stage: BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED,
        tx_hash: null,
        error_message: null,
        created_at: staleCreatedAt,
      },
    ]);

    const claim = await createWithdrawalClaim({
      userId: "user_sigkill",
      amountRaw: "100",
      recipient: "0x1111111111111111111111111111111111111111",
      chain: "base",
      tokenSymbol: "HERMESOS",
      tokenAddress: "0x95ccfd2b81a9667b0cc979992632f98fc853eba3",
      tokenDecimals: 18,
      db: db as never,
    });

    expect(claim.claimId).toBeNull();
    expect(claim.result).toEqual({
      status: "already_in_flight",
      errorMessage: WITHDRAWAL_RECONCILIATION_REQUIRED_MESSAGE,
    });
    expect(db.rows[0].status).toBe("in_flight");
    expect(db.rows[0].stage).toBe(BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED);
  });

  it("reconciles stale broadcast_attempted claims when on-chain receipt confirms mined or reverted", async () => {
    const txHash = `0x${"ab".repeat(32)}`;
    const db = makeInMemoryClaimsDb([
      {
        id: "stale_with_hash",
        user_id: "user_reconcile",
        status: "in_flight",
        stage: BANKR_WITHDRAWAL_STAGE_BROADCAST_ATTEMPTED,
        tx_hash: txHash,
        error_message: null,
        created_at: staleCreatedAt,
      },
    ]);

    const fetchImpl = jest.fn(async () => ({
      ok: true,
      json: async () => ({ result: { status: "0x1" } }),
    }));

    const resolution = await resolveInFlightClaimConflict({
      db: db as never,
      userId: "user_reconcile",
      nowMs,
      rpcUrl: "https://base.example.test",
      fetchImpl: fetchImpl as never,
    });

    expect(resolution).toEqual({ action: "retry_insert" });
    expect(db.rows[0].status).toBe("submitted");
  });

  it("keeps fresh claims in_flight without clearing", async () => {
    const db = makeInMemoryClaimsDb([
      {
        id: "fresh_presend",
        user_id: "user_fresh",
        status: "in_flight",
        stage: BANKR_WITHDRAWAL_STAGE_PRE_SEND,
        tx_hash: null,
        error_message: null,
        created_at: freshCreatedAt,
      },
    ]);

    const resolution = await resolveInFlightClaimConflict({
      db: db as never,
      userId: "user_fresh",
      nowMs,
    });

    expect(resolution).toEqual({ action: "in_flight" });
    expect(db.rows[0].status).toBe("in_flight");
  });

  it("fails closed in markWithdrawalClaimBroadcastAttempted when claimId or db is missing", async () => {
    const res = await markWithdrawalClaimBroadcastAttempted({ db: null, claimId: "claim_1" });
    expect(res.ok).toBe(false);
  });
});
