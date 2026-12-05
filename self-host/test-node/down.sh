#!/usr/bin/env bash
set -euo pipefail

NAME="${1:-hivra-test-node}"
docker rm -f "$NAME" >/dev/null 2>&1 || true
printf 'Removed %s.\n' "$NAME"
