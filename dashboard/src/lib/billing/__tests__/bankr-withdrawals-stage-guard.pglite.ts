/**
 * @jest-environment node
 */
import fs from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");
const BASE_MIGRATION = "20260502120000_bankr_withdrawals_in_flight_lock.sql";
const STAGE_GUARD_MIGRATION = "20261204034000_bankr_withdrawals_stage_guard.sql";

let pg: PGlite;
jest.setTimeout(60_000);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
  `);
  await pg.exec(fs.readFileSync(path.join(MIGRATIONS, BASE_MIGRATION), "utf8"));
});

afterAll(async () => {
  await pg.close();
});

describe("20261204034000_bankr_withdrawals_stage_guard", () => {
  it("defaults pre-existing rows to broadcast_attempted, is idempotent, and enforces stage check", async () => {
    const preExisting = await pg.query<{ id: string }>(
      `insert into public.bankr_withdrawals (user_id, status, amount_raw, recipient, created_at)
       values ('user_preexisting', 'in_flight', 1000, '0x1111111111111111111111111111111111111111', now() - interval '30 minutes')
       returning id`
    );

    const stageGuardSql = fs.readFileSync(path.join(MIGRATIONS, STAGE_GUARD_MIGRATION), "utf8");
    await pg.exec(stageGuardSql);
    // Applying the migration a second time must be a no-op.
    await pg.exec(stageGuardSql);

    const migratedRow = await pg.query<{ id: string; stage: string }>(
      `select id, stage from public.bankr_withdrawals where id = $1`,
      [preExisting.rows[0].id]
    );
    expect(migratedRow.rows[0]).toEqual({
      id: preExisting.rows[0].id,
      stage: "broadcast_attempted",
    });

    // Omitting stage on new inserts defaults safely to broadcast_attempted.
    const defaultInsert = await pg.query<{ stage: string }>(
      `insert into public.bankr_withdrawals (user_id, status)
       values ('user_default', 'in_flight')
       returning stage`
    );
    expect(defaultInsert.rows[0].stage).toBe("broadcast_attempted");

    // Explicit claimed_pre_send inserts and transition to broadcast_attempted succeed.
    const preSend = await pg.query<{ id: string; stage: string }>(
      `insert into public.bankr_withdrawals (user_id, status, stage, created_at)
       values ('user_presend', 'in_flight', 'claimed_pre_send', now() - interval '30 minutes')
       returning id, stage`
    );
    expect(preSend.rows[0].stage).toBe("claimed_pre_send");

    // CHECK constraint rejects unknown stages.
    await expect(
      pg.query(
        `insert into public.bankr_withdrawals (user_id, status, stage)
         values ('user_invalid', 'in_flight', 'unknown_stage')`
      )
    ).rejects.toThrow(/bankr_withdrawals_stage_check|check constraint/i);

    // Scoped stale-claim TTL cleanup clears stale claimed_pre_send rows but never clears broadcast_attempted rows.
    const cleared = await pg.query<{ id: string; user_id: string }>(
      `update public.bankr_withdrawals
       set status = 'failed', error_message = 'Stale pre-broadcast in_flight claim cleared after TTL'
       where status = 'in_flight'
         and stage = 'claimed_pre_send'
         and tx_hash is null
         and error_message is null
         and created_at < now() - interval '15 minutes'
       returning id, user_id`
    );
    expect(cleared.rows.map((r) => r.user_id)).toEqual(["user_presend"]);

    const stillHeld = await pg.query<{ status: string; stage: string }>(
      `select status, stage from public.bankr_withdrawals where id = $1`,
      [preExisting.rows[0].id]
    );
    expect(stillHeld.rows[0]).toEqual({
      status: "in_flight",
      stage: "broadcast_attempted",
    });
  });
});
