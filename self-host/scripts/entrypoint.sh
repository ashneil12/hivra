#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${HIVRA_LOCAL_AVATAR_DIR:-/data/avatars}"

if [ "${HIVRA_SKIP_MIGRATIONS:-0}" != "1" ]; then
  /app/self-host/scripts/run-migrations.sh
fi

cd /app/dashboard
exec node server.js
