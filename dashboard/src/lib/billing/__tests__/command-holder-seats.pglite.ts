/**
 * @jest-environment node
 */
// Verifies 20261201170000_command_holder_tier_and_box_caps.sql in PGlite:
// - Widens holder_admissions.tier to accept 'command'
// - Updates holder_admission_tier_resources('command') -> (16, 32768)
// - Enforces predictable 128 GB per-box seat releases (Pro 5, Power 5, Command 2)
import fs from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");
const COMMAND_MIGRATION = path.join(MIGRATIONS, "20261201173500_command_holder_tier_and_box_caps.sql");

let pg: PGlite;
jest.setTimeout(60_000);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table public.holder_admissions (
      user_id text primary key,
      state text not null check (state in ('waitlisted','admitted','released')),
      tier text not null check (tier in ('pro','power')),
      reserved_cpu numeric(8,2) not null,
      reserved_ram_mb integer not null
    );
  `);
  await pg.exec(fs.readFileSync(COMMAND_MIGRATION, "utf8"));
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`
    delete from public.holder_admissions;
    delete from public.holder_box_inventory;
  `);
});

describe("20261201170000_command_holder_tier_and_box_caps.sql", () => {
  it("resolves Command tier resources to 16 vCPU / 32768 MB and allows command rows in holder_admissions", async () => {
    const { rows } = await pg.query<{ cpu: string; ram_mb: number }>(
      "select cpu::text as cpu, ram_mb from public.holder_admission_tier_resources('command')"
    );
    expect(rows[0]).toEqual({ cpu: "16", ram_mb: 32768 });

    await pg.query(
      `insert into public.holder_admissions (user_id, state, tier, reserved_cpu, reserved_ram_mb)
       values ('u-whale', 'admitted', 'command', 16, 32768)`
    );
    const check = await pg.query<{ tier: string }>(
      "select tier from public.holder_admissions where user_id = 'u-whale'"
    );
    expect(check.rows[0].tier).toBe("command");
  });

  it("scales seats predictably at 5 Pro, 5 Power, and 2 Command per fresh 128 GB box", async () => {
    await pg.exec(`
      insert into public.holder_box_inventory (host_id, ram_gb)
      values ('sys-1', 128), ('sys-2', 128), ('sys-3', 128);
      insert into public.holder_admissions (user_id, state, tier, reserved_cpu, reserved_ram_mb)
      values
        ('u1', 'admitted', 'command', 16, 32768),
        ('u2', 'waitlisted', 'command', 16, 32768),
        ('u3', 'admitted', 'pro', 2, 4096);
    `);

    const threeBoxes = await pg.query<{
      tier: string;
      total_seats: number;
      admitted_seats: number;
      waitlisted_seats: number;
      open_seats: number;
    }>("select * from public.holder_tier_seat_summary()");

    expect(threeBoxes.rows).toEqual([
      { tier: "pro", total_seats: 15, admitted_seats: 1, waitlisted_seats: 0, open_seats: 14 },
      { tier: "power", total_seats: 15, admitted_seats: 0, waitlisted_seats: 0, open_seats: 15 },
      { tier: "command", total_seats: 6, admitted_seats: 1, waitlisted_seats: 1, open_seats: 5 },
    ]);

    // Adding a 4th fresh 128 GB box predictably adds +5 Pro, +5 Power, +2 Command.
    await pg.exec(`insert into public.holder_box_inventory (host_id, ram_gb) values ('sys-4', 128);`);
    const fourBoxes = await pg.query<{ tier: string; total_seats: number }>(
      "select tier, total_seats from public.holder_tier_seat_summary()"
    );
    expect(fourBoxes.rows).toEqual([
      { tier: "pro", total_seats: 20 },
      { tier: "power", total_seats: 20 },
      { tier: "command", total_seats: 8 },
    ]);
  });
});
