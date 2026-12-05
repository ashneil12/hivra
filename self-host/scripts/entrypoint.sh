#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${HIVRA_LOCAL_AVATAR_DIR:-/data/avatars}" "${HIVRA_DATA_DIR:-/data}/install"

if [ "${HIVRA_SKIP_MIGRATIONS:-0}" != "1" ]; then
  /app/self-host/scripts/run-migrations.sh
fi

if [ "${HIVRA_AUTH_MODE:-local}" = "local" ] && [ -z "${HIVRA_OPERATOR_PASSWORD_HASH:-}" ] && [ -f /app/self-host/scripts/setup-code.mjs ]; then
  HAS_DB_HASH="$(psql -t -A -c "select case when password_hash is not null and btrim(password_hash) <> '' then '1' else '0' end from public.self_host_operator_settings where operator_id = 'hivra-local-operator' limit 1;" 2>/dev/null || echo 0)"
  if [ "$HAS_DB_HASH" != "1" ]; then
    node /app/self-host/scripts/setup-code.mjs ensure >/dev/null 2>&1 || true
  fi
fi

cd /app/dashboard
exec node server.js
