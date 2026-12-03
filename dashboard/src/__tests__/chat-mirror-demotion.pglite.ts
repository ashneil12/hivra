import type { PGlite } from "@electric-sql/pglite";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- migration-chain helper is CommonJS.
const { openMigratedDatabase } = require("../../scripts/lib/pglite-all-migrations.cjs") as {
  openMigratedDatabase: () => Promise<PGlite>;
};

describe("chat mirror demotion (PGlite real DB)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await openMigratedDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("registers deprecation comments and blocks real inserts into hermes_messages via trigger", async () => {
    const commentRes = await db.query<{ comment: string | null }>(
      "select obj_description('public.hermes_messages'::regclass, 'pg_class') as comment"
    );
    expect(commentRes.rows[0]?.comment).toContain("DEPRECATED");

    const convId = "00000000-0000-4000-8000-000000001001";
    await expect(
      db.query(
        "insert into public.hermes_messages (conversation_id, role, content) values ($1, 'user', 'hello')",
        [convId]
      )
    ).rejects.toThrow(/deprecated|mirror/i);
  });
});
