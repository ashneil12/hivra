import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const SOURCE_SCRIPT = path.resolve(
  __dirname,
  "../scripts/check-supabase-migration-hygiene.cjs"
);

function getSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_PREFIX;
  return env;
}

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, {
    cwd,
    env: getSanitizedGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function commitAll(repoRoot: string, message: string): string {
  run("git", ["add", "."], repoRoot);
  run("git", ["commit", "-m", message], repoRoot);
  return run("git", ["rev-parse", "HEAD"], repoRoot);
}

function makeTempRepo(): string {
  const repoRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "migration-hygiene-")
  );
  run("git", ["init"], repoRoot);
  run("git", ["config", "user.email", "tests@example.com"], repoRoot);
  run("git", ["config", "user.name", "Migration Tests"], repoRoot);

  const scriptTarget = path.join(
    repoRoot,
    "dashboard/scripts/check-supabase-migration-hygiene.cjs"
  );
  writeFile(scriptTarget, fs.readFileSync(SOURCE_SCRIPT, "utf8"));

  return repoRoot;
}

function runGuard(repoRoot: string, base: string, head: string): string {
  return run(
    process.execPath,
    [
      path.join(repoRoot, "dashboard/scripts/check-supabase-migration-hygiene.cjs"),
      "--base",
      base,
      "--head",
      head,
    ],
    repoRoot
  );
}

describe("check-supabase-migration-hygiene", () => {
  it("allows brand-new migration files", () => {
    const repoRoot = makeTempRepo();
    const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

    writeFile(
      path.join(migrationsDir, "20260401000000_initial_schema.sql"),
      "create table demo(id int);\n"
    );
    const base = commitAll(repoRoot, "base");

    writeFile(
      path.join(migrationsDir, "20260402000000_add_index.sql"),
      "create index demo_id_idx on demo(id);\n"
    );
    const head = commitAll(repoRoot, "head");

    expect(runGuard(repoRoot, base, head)).toContain(
      "Supabase migration hygiene check passed"
    );
  });

  it("fails when an existing migration is modified", () => {
    const repoRoot = makeTempRepo();
    const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");
    const migrationPath = path.join(
      migrationsDir,
      "20260401000000_initial_schema.sql"
    );

    writeFile(migrationPath, "create table demo(id int);\n");
    const base = commitAll(repoRoot, "base");

    writeFile(migrationPath, "create table demo(id bigint);\n");
    const head = commitAll(repoRoot, "head");

    expect(() => runGuard(repoRoot, base, head)).toThrow(
      "Existing migration was modified"
    );
  });

  describe("when the base branch gains migrations after the branch point", () => {
    // Mirrors PR #132: canary merged 20260924231500_hivra_desktop_prepare_abandon.sql
    // after the PR branched, and a base..head diff reported it as deleted.
    function divergedRepo() {
      const repoRoot = makeTempRepo();
      const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsDir, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const branchPoint = commitAll(repoRoot, "branch point");
      const baseBranch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);

      run("git", ["checkout", "-b", "feature"], repoRoot);
      writeFile(path.join(repoRoot, "dashboard/README.md"), "feature work\n");
      commitAll(repoRoot, "feature");

      run("git", ["checkout", baseBranch], repoRoot);
      writeFile(
        path.join(migrationsDir, "20260402000000_base_only.sql"),
        "create table base_only(id int);\n"
      );
      const base = commitAll(repoRoot, "base gains a migration");
      run("git", ["checkout", "feature"], repoRoot);

      return { repoRoot, migrationsDir, branchPoint, base };
    }

    it("does not report the base-only migration as deleted", () => {
      const { repoRoot, branchPoint, base } = divergedRepo();
      const head = run("git", ["rev-parse", "HEAD"], repoRoot);

      const output = runGuard(repoRoot, base, head);
      expect(output).toContain("Supabase migration hygiene check passed");
      expect(output).toContain(`(${branchPoint}...${head})`);
    });

    it("still fails when the branch deletes a migration that existed at the branch point", () => {
      const { repoRoot, migrationsDir, base } = divergedRepo();
      fs.rmSync(path.join(migrationsDir, "20260401000000_initial_schema.sql"));
      const head = commitAll(repoRoot, "delete migration");

      expect(() => runGuard(repoRoot, base, head)).toThrow(
        "Existing migration was deleted: dashboard/supabase/migrations/20260401000000_initial_schema.sql"
      );
    });

    it("still fails when the branch modifies a migration that existed at the branch point", () => {
      const { repoRoot, migrationsDir, base } = divergedRepo();
      writeFile(
        path.join(migrationsDir, "20260401000000_initial_schema.sql"),
        "create table demo(id bigint);\n"
      );
      const head = commitAll(repoRoot, "modify migration");

      expect(() => runGuard(repoRoot, base, head)).toThrow(
        "Existing migration was modified"
      );
    });
  });
  it("fails when a new migration creates a table without revoking anon/authenticated grants (replays a91f6fe08)", () => {
    const repoRoot = makeTempRepo();
    const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

    writeFile(
      path.join(migrationsDir, "20260401000000_initial_schema.sql"),
      "create table demo(id int);\n"
    );
    const base = commitAll(repoRoot, "base");

    writeFile(
      path.join(migrationsDir, "20261202120000_web_push_subscriptions.sql"),
      "create table public.web_push_subscriptions (id uuid primary key);\nalter table public.web_push_subscriptions enable row level security;\n"
    );
    const head = commitAll(repoRoot, "head");

    expect(() => runGuard(repoRoot, base, head)).toThrow(
      "without revoking anon/authenticated grants"
    );
  });

  it("allows a new table migration that explicitly revokes anon and authenticated grants and enables RLS", () => {
    const repoRoot = makeTempRepo();
    const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

    writeFile(
      path.join(migrationsDir, "20260401000000_initial_schema.sql"),
      "create table demo(id int);\n"
    );
    const base = commitAll(repoRoot, "base");

    writeFile(
      path.join(migrationsDir, "20261202170000_web_push_subscriptions_secure.sql"),
      "create table public.web_push_subscriptions (id uuid primary key);\nalter table public.web_push_subscriptions enable row level security;\nrevoke all on table public.web_push_subscriptions from public, anon, authenticated;\ngrant all on table public.web_push_subscriptions to service_role;\n"
    );
    const head = commitAll(repoRoot, "head");

    expect(runGuard(repoRoot, base, head)).toContain(
      "Supabase migration hygiene check passed"
    );
  });

  it("allows an intentionally public table when annotated with -- allow-api-role-grant:", () => {
    const repoRoot = makeTempRepo();
    const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

    writeFile(
      path.join(migrationsDir, "20260401000000_initial_schema.sql"),
      "create table demo(id int);\n"
    );
    const base = commitAll(repoRoot, "base");

    writeFile(
      path.join(migrationsDir, "20261202180000_public_catalog.sql"),
      "-- allow-api-role-grant: intentionally readable by authenticated users via RLS\ncreate table public.public_catalog (id uuid primary key);\nalter table public.public_catalog enable row level security;\n"
    );
    const head = commitAll(repoRoot, "head");

    expect(runGuard(repoRoot, base, head)).toContain(
      "Supabase migration hygiene check passed"
    );
  });

  describe("added migration security hardening rules", () => {
    it("fails when a new public table omits ENABLE ROW LEVEL SECURITY, unless annotated with -- allow-no-rls:", () => {
      const repoRoot = makeTempRepo();
      const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

      writeFile(
        path.join(migrationsDir, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const base = commitAll(repoRoot, "base");

      writeFile(
        path.join(migrationsDir, "20261203100000_table_without_rls.sql"),
        "create table public.no_rls_table (id uuid primary key);\nrevoke all on table public.no_rls_table from public, anon, authenticated;\ngrant all on table public.no_rls_table to service_role;\n"
      );
      const headBad = commitAll(repoRoot, "add table without rls");

      expect(() => runGuard(repoRoot, base, headBad)).toThrow(
        "without ENABLE ROW LEVEL SECURITY"
      );

      // Escape hatch allows it when explicitly justified
      const repoAllowed = makeTempRepo();
      const migrationsAllowed = path.join(repoAllowed, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsAllowed, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseAllowed = commitAll(repoAllowed, "base");
      writeFile(
        path.join(migrationsAllowed, "20261203100001_table_allow_no_rls.sql"),
        "-- allow-no-rls: internal scratch table locked to service_role\ncreate table public.no_rls_table (id uuid primary key);\nrevoke all on table public.no_rls_table from public, anon, authenticated;\ngrant all on table public.no_rls_table to service_role;\n"
      );
      const headAllowed = commitAll(repoAllowed, "allow no rls");

      expect(runGuard(repoAllowed, baseAllowed, headAllowed)).toContain(
        "Supabase migration hygiene check passed"
      );
    });

    it("fails when a new SECURITY DEFINER function omits SET search_path, unless pinned or annotated", () => {
      const repoRoot = makeTempRepo();
      const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

      writeFile(
        path.join(migrationsDir, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const base = commitAll(repoRoot, "base");

      writeFile(
        path.join(migrationsDir, "20261203110000_unpinned_definer.sql"),
        "create or replace function public.do_secret() returns void language sql security definer as $$ select 1; $$;\nrevoke all on function public.do_secret() from public, anon, authenticated;\ngrant execute on function public.do_secret() to service_role;\n"
      );
      const headBad = commitAll(repoRoot, "add unpinned definer");

      expect(() => runGuard(repoRoot, base, headBad)).toThrow(
        "without SET search_path"
      );

      // Passes when search_path is pinned
      const repoPinned = makeTempRepo();
      const migrationsPinned = path.join(repoPinned, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsPinned, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const basePinned = commitAll(repoPinned, "base");
      writeFile(
        path.join(migrationsPinned, "20261203110001_pinned_definer.sql"),
        "create or replace function public.do_secret() returns void language sql security definer set search_path = public, pg_temp as $$ select 1; $$;\nrevoke all on function public.do_secret() from public, anon, authenticated;\ngrant execute on function public.do_secret() to service_role;\n"
      );
      const headPinned = commitAll(repoPinned, "pinned definer");
      expect(runGuard(repoPinned, basePinned, headPinned)).toContain(
        "Supabase migration hygiene check passed"
      );

      // Passes with escape hatch
      const repoAllowed = makeTempRepo();
      const migrationsAllowed = path.join(repoAllowed, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsAllowed, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseAllowed = commitAll(repoAllowed, "base");
      writeFile(
        path.join(migrationsAllowed, "20261203110002_allowed_definer.sql"),
        "-- allow-mutable-search-path: delegates to caller schema intentionally\ncreate or replace function public.do_secret() returns void language sql security definer as $$ select 1; $$;\nrevoke all on function public.do_secret() from public, anon, authenticated;\ngrant execute on function public.do_secret() to service_role;\n"
      );
      const headAllowed = commitAll(repoAllowed, "allowed definer");
      expect(runGuard(repoAllowed, baseAllowed, headAllowed)).toContain(
        "Supabase migration hygiene check passed"
      );
    });

    it("fails when a new public view omits security_invoker = true, unless set or annotated", () => {
      const repoRoot = makeTempRepo();
      const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

      writeFile(
        path.join(migrationsDir, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const base = commitAll(repoRoot, "base");

      writeFile(
        path.join(migrationsDir, "20261203120000_definer_view.sql"),
        "create or replace view public.demo_summary as select id from public.demo;\n"
      );
      const headBad = commitAll(repoRoot, "add definer view");

      expect(() => runGuard(repoRoot, base, headBad)).toThrow(
        "without security_invoker = true"
      );

      // Passes with WITH (security_invoker = true)
      const repoInvoker = makeTempRepo();
      const migrationsInvoker = path.join(repoInvoker, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsInvoker, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseInvoker = commitAll(repoInvoker, "base");
      writeFile(
        path.join(migrationsInvoker, "20261203120001_invoker_view.sql"),
        "create or replace view public.demo_summary with (security_invoker = true) as select id from public.demo;\n"
      );
      const headInvoker = commitAll(repoInvoker, "add invoker view");
      expect(runGuard(repoInvoker, baseInvoker, headInvoker)).toContain(
        "Supabase migration hygiene check passed"
      );

      // Passes with escape hatch
      const repoAllowed = makeTempRepo();
      const migrationsAllowed = path.join(repoAllowed, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsAllowed, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseAllowed = commitAll(repoAllowed, "base");
      writeFile(
        path.join(migrationsAllowed, "20261203120002_allowed_definer_view.sql"),
        "-- allow-security-definer-view: intentionally aggregates anonymized metrics\ncreate or replace view public.demo_summary as select id from public.demo;\n"
      );
      const headAllowed = commitAll(repoAllowed, "allow definer view");
      expect(runGuard(repoAllowed, baseAllowed, headAllowed)).toContain(
        "Supabase migration hygiene check passed"
      );
    });

    it("fails when a new migration explicitly grants privileges to anon, authenticated, or public, unless annotated", () => {
      const repoRoot = makeTempRepo();
      const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");

      writeFile(
        path.join(migrationsDir, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const base = commitAll(repoRoot, "base");

      writeFile(
        path.join(migrationsDir, "20261203130000_explicit_api_grant.sql"),
        "grant select on table public.demo to authenticated;\n"
      );
      const headBad = commitAll(repoRoot, "explicit grant to authenticated");

      expect(() => runGuard(repoRoot, base, headBad)).toThrow(
        "explicitly grants privileges to API role(s)"
      );

      // Does not false-positive when granting to service_role on a public.* object
      const repoService = makeTempRepo();
      const migrationsService = path.join(repoService, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsService, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseService = commitAll(repoService, "base");
      writeFile(
        path.join(migrationsService, "20261203130001_service_role_grant.sql"),
        "grant select on table public.demo to service_role;\n"
      );
      const headService = commitAll(repoService, "grant to service_role");
      expect(runGuard(repoService, baseService, headService)).toContain(
        "Supabase migration hygiene check passed"
      );

      // Passes with escape hatch
      const repoAllowed = makeTempRepo();
      const migrationsAllowed = path.join(repoAllowed, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsAllowed, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseAllowed = commitAll(repoAllowed, "base");
      writeFile(
        path.join(migrationsAllowed, "20261203130002_allowed_api_grant.sql"),
        "-- allow-api-role-grant: explicit read access for Realtime subscriber\ngrant select on table public.demo to authenticated;\n"
      );
      const headAllowed = commitAll(repoAllowed, "allowed explicit grant");
      expect(runGuard(repoAllowed, baseAllowed, headAllowed)).toContain(
        "Supabase migration hygiene check passed"
      );
    });

    it("fails when a new SECURITY INVOKER function omits SET search_path, and passes when pinned inline or via ALTER FUNCTION", () => {
      // Negative: plain SECURITY INVOKER helper without SET search_path
      const repoBad = makeTempRepo();
      const migrationsBad = path.join(repoBad, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsBad, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseBad = commitAll(repoBad, "base");
      writeFile(
        path.join(migrationsBad, "20261222190100_unpinned_invoker.sql"),
        "create or replace function public.normalize_label(p_val text) returns text language sql immutable as $$ select lower(p_val); $$;\nrevoke all on function public.normalize_label(text) from public, anon, authenticated;\ngrant execute on function public.normalize_label(text) to service_role;\n"
      );
      const headBad = commitAll(repoBad, "add unpinned invoker");
      expect(() => runGuard(repoBad, baseBad, headBad)).toThrow(
        "without SET search_path"
      );

      // Negative: SET search_path FROM CURRENT is not an explicit literal pin
      const repoFromCurrent = makeTempRepo();
      const migrationsFromCurrent = path.join(repoFromCurrent, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsFromCurrent, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseFromCurrent = commitAll(repoFromCurrent, "base");
      writeFile(
        path.join(migrationsFromCurrent, "20261222190101_from_current_invoker.sql"),
        "create or replace function public.normalize_label(p_val text) returns text language sql set search_path from current as $$ select lower(p_val); $$;\nrevoke all on function public.normalize_label(text) from public, anon, authenticated;\ngrant execute on function public.normalize_label(text) to service_role;\n"
      );
      const headFromCurrent = commitAll(repoFromCurrent, "from current");
      expect(() => runGuard(repoFromCurrent, baseFromCurrent, headFromCurrent)).toThrow(
        "without SET search_path"
      );

      // Negative: prefix-similar ALTER FUNCTION does not satisfy unpinned function
      const repoPrefix = makeTempRepo();
      const migrationsPrefix = path.join(repoPrefix, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsPrefix, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const basePrefix = commitAll(repoPrefix, "base");
      writeFile(
        path.join(migrationsPrefix, "20261222190102_prefix_collision.sql"),
        "create function public.normalize(p_val text) returns text language sql as $$ select lower(p_val); $$;\nalter function public.normalize_other(text) set search_path = '';\nrevoke all on function public.normalize(text) from public, anon, authenticated;\ngrant execute on function public.normalize(text) to service_role;\n"
      );
      const headPrefix = commitAll(repoPrefix, "prefix collision");
      expect(() => runGuard(repoPrefix, basePrefix, headPrefix)).toThrow(
        "without SET search_path"
      );

      // Positive: inline SET search_path = '' on SECURITY INVOKER function
      const repoInline = makeTempRepo();
      const migrationsInline = path.join(repoInline, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsInline, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseInline = commitAll(repoInline, "base");
      writeFile(
        path.join(migrationsInline, "20261222190103_pinned_invoker_inline.sql"),
        "create or replace function public.normalize_label(p_val text) returns text language sql immutable set search_path = '' as $$ select lower(p_val); $$;\nrevoke all on function public.normalize_label(text) from public, anon, authenticated;\ngrant execute on function public.normalize_label(text) to service_role;\n"
      );
      const headInline = commitAll(repoInline, "inline pinned invoker");
      expect(runGuard(repoInline, baseInline, headInline)).toContain(
        "Supabase migration hygiene check passed"
      );

      // Positive: pinned via subsequent ALTER FUNCTION ... SET search_path TO ''
      const repoAlter = makeTempRepo();
      const migrationsAlter = path.join(repoAlter, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsAlter, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseAlter = commitAll(repoAlter, "base");
      writeFile(
        path.join(migrationsAlter, "20261222190104_pinned_invoker_alter.sql"),
        "create or replace function public.normalize_label(p_val text) returns text language sql immutable as $$ select lower(p_val); $$;\nalter function public.normalize_label(text) set search_path to '';\nrevoke all on function public.normalize_label(text) from public, anon, authenticated;\ngrant execute on function public.normalize_label(text) to service_role;\n"
      );
      const headAlter = commitAll(repoAlter, "alter pinned invoker");
      expect(runGuard(repoAlter, baseAlter, headAlter)).toContain(
        "Supabase migration hygiene check passed"
      );
    });

    it("requires explicit REVOKE ALL FROM public, anon, authenticated (and exact table RLS match) on newly created public tables", () => {
      const cases: Array<{ name: string; sql: string; expectedError: string }> = [
        {
          name: "revoke from public only (omits anon and authenticated)",
          sql: "create table public.new_items (id uuid primary key);\nalter table public.new_items enable row level security;\nrevoke all on table public.new_items from public;\ngrant all on table public.new_items to service_role;\n",
          expectedError: "explicit REVOKE ALL ... FROM public, anon, authenticated required",
        },
        {
          name: "revoke from anon, authenticated only (omits public)",
          sql: "create table public.new_items (id uuid primary key);\nalter table public.new_items enable row level security;\nrevoke all on table public.new_items from anon, authenticated;\ngrant all on table public.new_items to service_role;\n",
          expectedError: "explicit REVOKE ALL ... FROM public, anon, authenticated required",
        },
        {
          name: "partial REVOKE SELECT instead of REVOKE ALL",
          sql: "create table public.new_items (id uuid primary key);\nalter table public.new_items enable row level security;\nrevoke select on table public.new_items from public, anon, authenticated;\ngrant all on table public.new_items to service_role;\n",
          expectedError: "explicit REVOKE ALL ... FROM public, anon, authenticated required",
        },
        {
          name: "prefix-similar table RLS enable does not satisfy target table",
          sql: "create table public.items (id uuid primary key);\nalter table public.items_audit enable row level security;\nrevoke all on table public.items from public, anon, authenticated;\ngrant all on table public.items to service_role;\n",
          expectedError: "without ENABLE ROW LEVEL SECURITY",
        },
      ];

      for (const [idx, testCase] of cases.entries()) {
        const repoRoot = makeTempRepo();
        const migrationsDir = path.join(repoRoot, "dashboard/supabase/migrations");
        writeFile(
          path.join(migrationsDir, "20260401000000_initial_schema.sql"),
          "create table demo(id int);\n"
        );
        const base = commitAll(repoRoot, "base");
        writeFile(
          path.join(migrationsDir, `2026122219020${idx}_bad_table.sql`),
          testCase.sql
        );
        const head = commitAll(repoRoot, testCase.name);
        expect(() => runGuard(repoRoot, base, head)).toThrow(testCase.expectedError);
      }

      // Positive: multi-target REVOKE ALL covers multiple new tables
      const repoMulti = makeTempRepo();
      const migrationsMulti = path.join(repoMulti, "dashboard/supabase/migrations");
      writeFile(
        path.join(migrationsMulti, "20260401000000_initial_schema.sql"),
        "create table demo(id int);\n"
      );
      const baseMulti = commitAll(repoMulti, "base");
      writeFile(
        path.join(migrationsMulti, "20261222190299_multi_table_secure.sql"),
        "create table public.alpha_items (id uuid primary key);\ncreate table public.beta_items (id uuid primary key);\nalter table public.alpha_items enable row level security;\nalter table public.beta_items enable row level security;\nrevoke all privileges on table public.alpha_items, public.beta_items from public, anon, authenticated;\ngrant all on table public.alpha_items, public.beta_items to service_role;\n"
      );
      const headMulti = commitAll(repoMulti, "multi table secure");
      expect(runGuard(repoMulti, baseMulti, headMulti)).toContain(
        "Supabase migration hygiene check passed"
      );
    });

    it("blocks cross-kind revoke bypasses, argument-list leakage, unrevoked procedures, DEFAULT/RESET search_path, view prefix collisions, and runs linearly on hostile whitespace", () => {
      const {
        validateAddedMigrationApiGrants,
        validateAddedMigrationSecurityHardening,
        // eslint-disable-next-line @typescript-eslint/no-require-imports
      } = require(SOURCE_SCRIPT) as {
        validateAddedMigrationApiGrants: (filename: string, sql: string, later?: string[]) => string[];
        validateAddedMigrationSecurityHardening: (filename: string, sql: string, later?: string[]) => string[];
      };

      // Cross-kind bypass: table revoke without FUNCTION keyword must not satisfy function revoke
      expect(
        validateAddedMigrationApiGrants(
          "20261222190301_table_revoke_for_func.sql",
          "create function public.foo() returns int language sql set search_path = '' as $$ select 1; $$;\nrevoke all on public.foo from public, anon, authenticated;\n"
        )
      ).toEqual([expect.stringContaining("function public.foo")]);

      // Cross-kind bypass: sequence multi-target revoke must not satisfy table or function
      expect(
        validateAddedMigrationApiGrants(
          "20261222190302_seq_revoke.sql",
          "create table public.foo (id int);\nrevoke all on sequence public.other_seq, public.foo from public, anon, authenticated;\n"
        )
      ).toEqual([expect.stringContaining("table public.foo")]);

      // Argument-list leakage: function arg type matching table/function name must not satisfy revoke
      expect(
        validateAddedMigrationApiGrants(
          "20261222190303_arg_leak.sql",
          "create table public.foo (id int);\ncreate function public.foo() returns int language sql set search_path = '' as $$ select 1; $$;\nrevoke all on function public.bar(int, public.foo, int) from public, anon, authenticated;\n"
        )
      ).toEqual([expect.stringMatching(/table public\.foo.*function public\.foo/)]);

      // ALTER DEFAULT PRIVILEGES ... REVOKE must not satisfy direct table revoke
      expect(
        validateAddedMigrationApiGrants(
          "20261222190304_default_priv_revoke.sql",
          "create table public.foo (id int);\nalter default privileges in schema public revoke all on tables from public, anon, authenticated;\n"
        )
      ).toEqual([expect.stringContaining("table public.foo")]);

      // CREATE PROCEDURE must require explicit REVOKE ALL FROM public, anon, authenticated
      expect(
        validateAddedMigrationApiGrants(
          "20261222190305_unrevoked_proc.sql",
          "create procedure public.do_admin() language sql set search_path = '' as $$ select 1; $$;\n"
        )
      ).toEqual([expect.stringContaining("procedure public.do_admin")]);

      // CREATE PROCEDURE passes once explicitly revoked (via PROCEDURE or ROUTINE)
      expect(
        validateAddedMigrationApiGrants(
          "20261222190306_revoked_proc.sql",
          "create procedure public.do_admin() language sql set search_path = '' as $$ select 1; $$;\nrevoke all on procedure public.do_admin() from public, anon, authenticated;\ngrant execute on procedure public.do_admin() to service_role;\n"
        )
      ).toEqual([]);

      expect(
        validateAddedMigrationApiGrants(
          "20261222190306_revoked_proc_routine.sql",
          "create procedure public.do_admin() language sql set search_path = '' as $$ select 1; $$;\nrevoke all on all routines in schema public from public, anon, authenticated;\n"
        )
      ).toEqual([]);

      // Function vs Procedure revoke separation (PostgreSQL ALL FUNCTIONS does not cover PROCEDUREs and vice versa)
      expect(
        validateAddedMigrationApiGrants(
          "20261222190306_func_revoke_for_proc.sql",
          "create procedure public.do_admin() language sql set search_path = '' as $$ select 1; $$;\nrevoke all on all functions in schema public from public, anon, authenticated;\n"
        )
      ).toEqual([expect.stringContaining("procedure public.do_admin")]);

      expect(
        validateAddedMigrationApiGrants(
          "20261222190306_proc_revoke_for_func.sql",
          "create function public.secret_fn() returns int language sql set search_path = '' as $$ select 1; $$;\nrevoke all on all procedures in schema public from public, anon, authenticated;\n"
        )
      ).toEqual([expect.stringContaining("function public.secret_fn")]);

      // SET search_path = DEFAULT / TO DEFAULT / FROM CURRENT and ALTER ... RESET/DEFAULT/FROM CURRENT fail
      for (const unpinSql of [
        "create function public.f() returns int language sql set search_path = default as $$ select 1; $$;",
        "create function public.f() returns int language sql set search_path = '' set search_path = default as $$ select 1; $$;",
        "alter function public.f() reset search_path;",
        "alter routine public.f() reset search_path;",
        "alter function public.f() set search_path = default;",
        "alter function public.f() set search_path to default;",
        "alter function public.f() set search_path from current;",
      ]) {
        expect(
          validateAddedMigrationSecurityHardening("20261222190307_unpin_sp.sql", `${unpinSql}\n`)
        ).toEqual([expect.stringContaining("without SET search_path")]);
      }

      // View prefix collision must not satisfy security_invoker check
      expect(
        validateAddedMigrationSecurityHardening(
          "20261222190309_view_prefix.sql",
          "create view public.items as select 1;\nalter view public.items_v2 set (security_invoker = true);\n"
        )
      ).toEqual([expect.stringContaining("view public.items")]);

      // Linear-time guard against polynomial ReDoS on pathological whitespace without FROM
      const hostileSql = `create table public.t (id int); revoke all on ${" ".repeat(4000)} x;`;
      const started = Date.now();
      const hostileResult = validateAddedMigrationApiGrants("20261222190310_redos.sql", hostileSql);
      const elapsedMs = Date.now() - started;
      expect(hostileResult).toEqual([expect.stringContaining("table public.t")]);
      expect(elapsedMs).toBeLessThan(250);
    });
  });
});
