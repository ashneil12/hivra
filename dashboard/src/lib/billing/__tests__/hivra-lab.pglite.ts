import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const MIGRATION_PATH = path.resolve(
  __dirname,
  "../../../../supabase/migrations/20261201193000_hivra_lab_opt_in.sql",
);

describe("hivra_lab_enrollments migration (PGlite)", () => {
  it("applies cleanly and supports upsert per user_id", async () => {
    const db = new PGlite();
    await db.exec(readFileSync(MIGRATION_PATH, "utf8"));

    await db.query(
      `INSERT INTO public.hivra_lab_enrollments (user_id, enabled) VALUES ($1, $2)`,
      ["user_lab_1", true],
    );
    await db.query(
      `INSERT INTO public.hivra_lab_enrollments (user_id, enabled) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled`,
      ["user_lab_1", false],
    );

    const res = await db.query<{ enabled: boolean }>(
      `SELECT enabled FROM public.hivra_lab_enrollments WHERE user_id = $1`,
      ["user_lab_1"],
    );
    expect(res.rows[0]?.enabled).toBe(false);
    await db.close();
  });
});
