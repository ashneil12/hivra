#!/usr/bin/env bash
set -euo pipefail

PGHOST="${PGHOST:-postgres}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-postgres}"
PGDATABASE="${PGDATABASE:-hivra}"
COMPAT_SQL="${HIVRA_COMPAT_SQL:-/app/self-host/postgres/00-supabase-compat.sql}"
MIGRATIONS_DIR="${HIVRA_MIGRATIONS_DIR:-/app/dashboard/supabase/migrations}"

export PGHOST PGPORT PGUSER PGDATABASE

echo "[hivra-migrate] waiting for PostgreSQL at ${PGHOST}:${PGPORT}/${PGDATABASE}..."
for _ in $(seq 1 60); do
  if pg_isready -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

if ! pg_isready -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" >/dev/null 2>&1; then
  echo "[hivra-migrate] PostgreSQL did not become ready within 60 seconds." >&2
  exit 1
fi

echo "[hivra-migrate] applying Supabase-compatibility bootstrap..."
psql -v ON_ERROR_STOP=1 --quiet -f "$COMPAT_SQL"

if [ -n "${POSTGRES_PASSWORD:-}" ]; then
  psql -v ON_ERROR_STOP=1 --quiet -v auth_pass="$POSTGRES_PASSWORD" <<'SQL'
SELECT format('ALTER ROLE authenticator WITH PASSWORD %L', :'auth_pass') \gexec
SQL
fi

if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "[hivra-migrate] migrations directory not found: $MIGRATIONS_DIR" >&2
  exit 1
fi

applied_count=0
skipped_count=0

export LC_ALL=C
migration_requires_autocommit() {
  local sql_file="$1"
  local stripped
  stripped="$(sed 's/--.*$//' "$sql_file")"
  if printf '%s\n' "$stripped" | grep -qiE '^[[:space:]]*(begin|start[[:space:]]+transaction|commit|rollback)[[:space:]]*;'; then
    return 0
  fi
  local flattened
  flattened="$(printf '%s\n' "$stripped" | tr '\r\n\t' '   ')"
  if printf '%s\n' "$flattened" | grep -qiE '(^|[^[:alnum:]_])(create|drop|reindex|refresh[[:space:]]+materialized[[:space:]]+view)([^[:alnum:]_]|$).*([^[:alnum:]_]|^)concurrently([^[:alnum:]_]|$)|(^|[^[:alnum:]_])vacuum([^[:alnum:]_]|$)'; then
    return 0
  fi
  return 1
}

shopt -s nullglob
for file in "$MIGRATIONS_DIR"/*.sql; do
  base="$(basename "$file")"
  version="${base%%_*}"
  name="${base#*_}"
  name="${name%.sql}"

  if ! [[ "$version" =~ ^[0-9]{14}$ ]]; then
    echo "[hivra-migrate] skipping non-migration SQL file: $base"
    continue
  fi

  already="$(psql -tA -v ON_ERROR_STOP=1 -v ver="$version" <<'SQL'
SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = :'ver' LIMIT 1;
SQL
)"

  if [ "$already" = "1" ]; then
    skipped_count=$((skipped_count + 1))
    continue
  fi

  echo "[hivra-migrate] applying ${base}..."
  if migration_requires_autocommit "$file"; then
    psql -v ON_ERROR_STOP=1 --quiet -f "$file"
    psql -v ON_ERROR_STOP=1 --quiet -v ver="$version" -v mname="$name" <<'SQL'
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES (:'ver', :'mname')
ON CONFLICT (version) DO NOTHING;
SQL
  else
    psql -v ON_ERROR_STOP=1 --single-transaction --quiet -v ver="$version" -v mname="$name" -v mig_file="$file" <<'SQL'
SELECT pg_advisory_xact_lock(7421908142);
\i :mig_file
INSERT INTO supabase_migrations.schema_migrations (version, name)
VALUES (:'ver', :'mname')
ON CONFLICT (version) DO NOTHING;
SQL
  fi
  applied_count=$((applied_count + 1))
done

echo "[hivra-migrate] notifying PostgREST to reload schema cache..."
psql -v ON_ERROR_STOP=1 --quiet -c "NOTIFY pgrst, 'reload schema';"

echo "[hivra-migrate] complete (applied=${applied_count}, skipped=${skipped_count})."
