/**
 * @jest-environment node
 */
import fs from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");
const FILES = [
  "20260512180000_managed_venice_wallets.sql",
  "20260606140100_managed_venice_reservation_balance_guard.sql",
  "20260925201500_managed_venice_atomic_wallet_debits.sql",
  "20261203193000_managed_venice_token_debit_reservation_guard.sql",
];

const M = 1_000_000;
let pg: PGlite;
jest.setTimeout(60_000);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
    create function public.update_updated_at() returns trigger language plpgsql as $$
      begin new.updated_at = now(); return new; end $$;

  `);
  for (const f of FILES) {
    await pg.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"));
  }
  await pg.exec(`
    alter table public.managed_venice_reservations
      drop constraint if exists managed_venice_reservations_wallet_type_check;
    alter table public.managed_venice_reservations
      add constraint managed_venice_reservations_wallet_type_check
      check (wallet_type in ('hermesos', 'hivra', 'card'));
    create or replace function public.enforce_managed_venice_reservation_balance()
    returns trigger language plpgsql security definer set search_path = public as $$
    declare v_available bigint;
    begin
      if new.status is distinct from 'active' then return new; end if;
      if exists (select 1 from public.managed_venice_reservations where reference_id = new.reference_id) then return new; end if;
      perform pg_advisory_xact_lock(hashtext('managed_venice_wallet:' || new.user_id));
      if new.wallet_type in ('hermesos', 'hivra') then
        v_available :=
          coalesce((select sum(remaining_value_micro_usd) from public.managed_venice_token_lots where user_id = new.user_id and status = 'active'), 0)
          - coalesce((select sum(reserved_micro_usd) from public.managed_venice_reservations where user_id = new.user_id and status = 'active' and wallet_type in ('hermesos', 'hivra')), 0);
      else
        v_available :=
          coalesce((select sum(amount_micro_usd) from public.managed_venice_card_ledger_entries where user_id = new.user_id), 0)
          - coalesce((select sum(reserved_micro_usd) from public.managed_venice_reservations where user_id = new.user_id and status = 'active' and wallet_type = 'card'), 0);
      end if;
      if v_available < new.reserved_micro_usd then
        raise exception 'managed_venice_insufficient_balance: available=% requested=%', v_available, new.reserved_micro_usd using errcode = 'P0001';
      end if;
      return new;
    end;
    $$;
  `);
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`
    delete from public.managed_venice_reservations;
    delete from public.managed_venice_token_lots;
    delete from public.managed_venice_wallet_accounts;
  `);
});

async function seedAccountAndLot(userId: string, valueMicroUsd: number) {
  const { rows } = await pg.query<{ id: string }>(
    `insert into public.managed_venice_wallet_accounts (user_id) values ($1) returning id`,
    [userId],
  );
  const accountId = rows[0].id;
  await pg.query(
    `insert into public.managed_venice_token_lots
      (account_id, user_id, token_amount_raw, remaining_token_amount_raw,
       snapshot_price_usd, original_value_micro_usd, remaining_value_micro_usd,
       quote_source, quoted_at, status)
     values ($1, $2, $3, $3, '1.0', $4, $4, 'test', now(), 'active')`,
    [accountId, userId, valueMicroUsd, valueMicroUsd],
  );
  return accountId;
}

async function createHold(accountId: string, userId: string, walletType: "hermesos" | "hivra", amount: number, ref: string) {
  await pg.query(
    `insert into public.managed_venice_reservations
      (account_id, user_id, wallet_type, reference_id, estimated_cost_micro_usd, reserved_micro_usd, status, expires_at)
     values ($1, $2, $3, $4, $5, $5, 'active', now() + interval '10 minutes')`,
    [accountId, userId, walletType, ref, amount],
  );
}

describe("managed_venice_debit_wallet_locked token-lot reservation isolation", () => {
  it("refuses unheld token debit that would cannibalize another active reservation", async () => {
    const accountId = await seedAccountAndLot("u1", 10 * M);
    await createHold(accountId, "u1", "hermesos", 8 * M, "req-A");

    // Unheld overage/backlog debit of $5 must fail because only $2 is unreserved.
    await expect(
      pg.query("select public.debit_managed_venice_wallet('u1', 'hermesos', $1, 'overage-B')", [5 * M]),
    ).rejects.toThrow(/managed_venice_insufficient_balance/);

    // Unheld debit within the $2 unreserved headroom succeeds.
    await pg.query("select public.debit_managed_venice_wallet('u1', 'hermesos', $1, 'overage-ok')", [2 * M]);

    // Request A's $8 reservation still captures cleanly.
    const cap = await pg.query<{ r: Record<string, unknown> }>(
      "select public.capture_managed_venice_reservation('u1', 'req-A', $1) as r",
      [8 * M],
    );
    expect(cap.rows[0].r).toMatchObject({ captured: true, status: "captured", capturedMicroUsd: 8 * M });
  });

  it("isolates mixed hermesos and hivra reservations sharing the same token lot pool", async () => {
    const accountId = await seedAccountAndLot("u2", 10 * M);
    await createHold(accountId, "u2", "hivra", 7 * M, "req-hivra");

    await expect(
      pg.query("select public.debit_managed_venice_wallet('u2', 'hermesos', $1, 'overage-hermesos')", [4 * M]),
    ).rejects.toThrow(/managed_venice_insufficient_balance/);

    const cap = await pg.query<{ r: Record<string, unknown> }>(
      "select public.capture_managed_venice_reservation('u2', 'req-hivra', $1) as r",
      [7 * M],
    );
    expect(cap.rows[0].r).toMatchObject({ captured: true, capturedMicroUsd: 7 * M });
  });
});
