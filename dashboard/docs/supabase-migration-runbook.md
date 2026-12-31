# Supabase Migration Runbook

Use this runbook from `dashboard/` in the public `hivra-cloud/hivra` repository.

> [!IMPORTANT]
> After adding any new SQL file under `dashboard/supabase/migrations/`, regenerate `dashboard/src/lib/generated/migrations-manifest.ts` before committing:
> ```bash
> node dashboard/scripts/generate-migrations-manifest.cjs
> ```

## Rules

- Treat `supabase/migrations` as append-only.
- Never edit, rename, or delete a migration that has been pushed anywhere shared.
- If the remote database was changed outside local migrations, reconcile it with `supabase db pull` and then commit the generated migration.
- If migration history is wrong but the schema is already correct, repair history with `supabase migration repair`.

## Normal Release Flow

### Self-Hosted Supabase Postgres (Primary)

Pass the target database connection URL explicitly via `--db-url` (never rely on a stale local `supabase/.temp/project-ref` link):

1. Check local vs remote migration history:

```bash
supabase migration list --db-url "$HIVRA_DB_URL"
```

2. Preview pending migrations before applying:

```bash
supabase db push --dry-run --db-url "$HIVRA_DB_URL"
```

3. Apply them only after the dry run looks correct (or use `self-host/scripts/run-migrations.sh` on the host):

```bash
supabase db push --db-url "$HIVRA_DB_URL"
```

4. Compare Canary vs Production objects in read-only mode (supports direct Postgres port `5432` on either or both sides — avoid poolers that reject startup `PGOPTIONS` — and mixed-mode with `HIVRA_PROD_DB_REF` during cutover):

```bash
HIVRA_CANARY_DB_URL="$HIVRA_CANARY_DB_URL" HIVRA_PROD_DB_URL="$HIVRA_PROD_DB_URL" \
  node ../scripts/release/prod-schema-diff.mjs
```

### Legacy Hosted Supabase (Transition Only)

While an environment still runs on hosted Supabase Cloud:

1. Check local vs remote migration history:

```bash
supabase migration list -p '<DB_PASSWORD>'
```

2. Preview pending migrations before applying:

```bash
supabase db push --dry-run -p '<DB_PASSWORD>'
```

3. Apply them only after the dry run looks correct:

```bash
supabase db push -p '<DB_PASSWORD>'
```

## Drift Recovery

If someone changed a database directly outside local migrations:

1. Inspect history first:

```bash
supabase migration list --db-url "$HIVRA_DB_URL"
```

2. Pull the remote schema into a new migration file:

```bash
supabase db pull reconcile_remote_schema --db-url "$HIVRA_DB_URL"
```

3. Review the generated SQL carefully, then commit it.

## History Repair

If the schema already matches reality but the migration history table is wrong:

Mark a version as applied:

```bash
supabase migration repair --status applied 20260403000000 --db-url "$HIVRA_DB_URL"
```

Mark a version as reverted:

```bash
supabase migration repair --status reverted 20260403000000 --db-url "$HIVRA_DB_URL"
```

Run `supabase migration list --db-url "$HIVRA_DB_URL"` again after any repair.

## Local CI Guard

This repo now has a migration hygiene check:

```bash
node scripts/check-supabase-migration-hygiene.cjs --base origin/canary --head HEAD
```

What it allows:

- adding a brand-new migration file with a timestamped name

What it blocks:

- editing an existing migration
- renaming an existing migration
- deleting an existing migration
- duplicate timestamp prefixes

## After an Emergency Fix

If you had to patch or reconcile production quickly:

1. make the smallest safe schema change
2. pull or add the matching migration locally
3. commit the migration file
4. rerun:

```bash
supabase migration list --db-url "$HIVRA_DB_URL"
supabase db push --dry-run --db-url "$HIVRA_DB_URL"
```
