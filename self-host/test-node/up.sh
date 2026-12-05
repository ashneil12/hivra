#!/usr/bin/env bash
set -euo pipefail

NAME="${1:-hivra-test-node}"
DIR="$(cd "$(dirname "$0")" && pwd)"

docker build -t hivra-test-node:local "$DIR"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d \
  --name "$NAME" \
  --hostname "$NAME" \
  --privileged \
  --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
  --add-host=host.docker.internal:host-gateway \
  hivra-test-node:local

printf 'Started %s. Open a shell with: docker exec -it %s bash\n' "$NAME" "$NAME"
