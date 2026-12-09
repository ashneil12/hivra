#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${HIVRA_LOCAL_AVATAR_DIR:-/data/avatars}" "${HIVRA_DATA_DIR:-/data}/install"

if [ "${HIVRA_SKIP_MIGRATIONS:-0}" != "1" ]; then
  /app/self-host/scripts/run-migrations.sh
fi

if [ "${HIVRA_AUTH_MODE:-local}" = "local" ] && [ -z "${HIVRA_OPERATOR_PASSWORD_HASH:-}" ] && [ -f /app/self-host/scripts/setup-code.mjs ]; then
  if HAS_DB_HASH="$(psql -v ON_ERROR_STOP=1 -q -t -A -c "select case when password_hash is not null and btrim(password_hash) <> '' then '1' else '0' end from public.self_host_operator_settings where operator_id = 'hivra-local-operator' limit 1;" 2>/dev/null)"; then
    if [ "$HAS_DB_HASH" != "1" ]; then
      if [ "${HIVRA_SETUP_CODE_REQUIRED:-0}" = "1" ]; then
        node /app/self-host/scripts/setup-code.mjs ensure >/dev/null
      else
        node /app/self-host/scripts/setup-code.mjs ensure >/dev/null 2>&1 || true
      fi
    fi
  else
    echo "[hivra-entrypoint] Warning: could not query operator settings; skipping setup-code bootstrap." >&2
  fi
fi

cd /app/dashboard
exec node server.js
