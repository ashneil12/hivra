/**
 * @jest-environment node
 */
// Verifies 20261201164000_cloud_holder_tiers.sql against real Postgres semantics in PGlite.
import fs from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";

const MIGRATION_FILE = path.resolve(
  __dirname,
  "../../../../supabase/migrations/20261201164000_cloud_holder_tiers.sql"
);
const REFUND_MIGRATION_FILE = path.resolve(
  __dirname,
  "../../../../supabase/migrations/20261202031500_cloud_starter_allowance_refund.sql"
);

let pg: PGlite;
jest.setTimeout(60_000);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
  `);
  await pg.exec(fs.readFileSync(MIGRATION_FILE, "utf8"));
  await pg.exec(fs.readFileSync(REFUND_MIGRATION_FILE, "utf8"));
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`
    delete from public.cloud_starter_allowance_claims;
    delete from public.cloud_holder_qualifications;
  `);
});

async function consume(userId: string, costMicroUsd: number, at: string) {
  const { rows } = await pg.query<{ r: Record<string, unknown> }>(
    "select public.consume_cloud_starter_allowance($1, $2, $3::timestamptz) as r",
    [userId, costMicroUsd, at]
  );
  return rows[0].r;
}

describe("20261201164000_cloud_holder_tiers.sql", () => {
  it("enforces unique (user_id, tier) on cloud_holder_qualifications", async () => {
    await pg.query(
      `insert into public.cloud_holder_qualifications
         (user_id, tier, token_key, token_address, wallet_address, threshold_code, qualifying_quantity, status)
       values ('u1', 'starter', 'hivra', '0xabc', '0x1111111111111111111111111111111111111111', 'STARTER_STANDARD', 500, 'active')`
    );

    await expect(
      pg.query(
        `insert into public.cloud_holder_qualifications
           (user_id, tier, token_key, token_address, wallet_address, threshold_code, qualifying_quantity, status)
         values ('u1', 'starter', 'hivra', '0xabc', '0x1111111111111111111111111111111111111111', 'STARTER_STANDARD', 600, 'active')`
      )
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it("enforces one-claim-ever per user_id AND per wallet_address", async () => {
    await pg.query(
      `insert into public.cloud_starter_allowance_claims (user_id, wallet_address)
       values ('u1', '0x1111111111111111111111111111111111111111')`
    );

    // Same wallet on a fresh account must fail (anti-sybil)
    await expect(
      pg.query(
        `insert into public.cloud_starter_allowance_claims (user_id, wallet_address)
         values ('u2', '0x1111111111111111111111111111111111111111')`
      )
    ).rejects.toThrow(/duplicate key|unique/i);

    // Same user with a second wallet must also fail
    await expect(
      pg.query(
        `insert into public.cloud_starter_allowance_claims (user_id, wallet_address)
         values ('u1', '0x2222222222222222222222222222222222222222')`
      )
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it("enforces $0.25/day cap, UTC day rollover, and $1.00 lifetime cap atomically", async () => {
    expect(await consume("u1", 100_000, "2026-12-01T10:00:00Z")).toMatchObject({
      ok: false,
      reason: "not_claimed",
    });

    await pg.query(
      `insert into public.cloud_starter_allowance_claims (user_id, wallet_address, daily_day_utc)
       values ('u1', '0x1111111111111111111111111111111111111111', '2026-12-01')`
    );

    // Day 1: $0.20 + $0.05 = $0.25 succeeds, next $0.01 hits daily_cap_reached
    expect(await consume("u1", 200_000, "2026-12-01T10:00:00Z")).toMatchObject({
      ok: true,
      remainingMicroUsd: 800_000,
      remainingDailyMicroUsd: 50_000,
    });
    expect(await consume("u1", 50_000, "2026-12-01T11:00:00Z")).toMatchObject({
      ok: true,
      remainingMicroUsd: 750_000,
      remainingDailyMicroUsd: 0,
    });
    expect(await consume("u1", 10_000, "2026-12-01T12:00:00Z")).toMatchObject({
      ok: false,
      reason: "daily_cap_reached",
      remainingMicroUsd: 750_000,
      remainingDailyMicroUsd: 0,
    });

    // Days 2, 3, 4: UTC rollover resets daily cap until $1.00 lifetime total is spent
    expect(await consume("u1", 250_000, "2026-12-02T01:00:00Z")).toMatchObject({
      ok: true,
      remainingMicroUsd: 500_000,
      remainingDailyMicroUsd: 0,
    });
    expect(await consume("u1", 250_000, "2026-12-03T01:00:00Z")).toMatchObject({
      ok: true,
      remainingMicroUsd: 250_000,
      remainingDailyMicroUsd: 0,
    });
    expect(await consume("u1", 250_000, "2026-12-04T01:00:00Z")).toMatchObject({
      ok: true,
      remainingMicroUsd: 0,
      remainingDailyMicroUsd: 0,
    });

    // Day 5: lifetime $1.00 exhausted
    expect(await consume("u1", 1_000, "2026-12-05T01:00:00Z")).toMatchObject({
      ok: false,
      reason: "exhausted",
      remainingMicroUsd: 0,
    });
  });

  it("refunds pre-debited Starter holds atomically on failure or lower actual cost", async () => {
    await pg.query(
      `insert into public.cloud_starter_allowance_claims (user_id, wallet_address, daily_day_utc)
       values ('u1', '0x1111111111111111111111111111111111111111', '2026-12-02')`
    );
    expect(await consume("u1", 50_000, "2026-12-02T10:00:00Z")).toMatchObject({
      ok: true,
      remainingMicroUsd: 950_000,
      remainingDailyMicroUsd: 200_000,
    });

    const { rows } = await pg.query<{ r: Record<string, unknown> }>(
      "select public.refund_cloud_starter_allowance($1, $2, $3::date, $4::timestamptz) as r",
      ["u1", 40_000, "2026-12-02", "2026-12-02T10:00:05Z"],
    );
    expect(rows[0].r).toMatchObject({
      ok: true,
      reason: "refunded",
      remainingMicroUsd: 990_000,
      remainingDailyMicroUsd: 240_000,
    });
  });
});
