#!/usr/bin/env bash
# hivra-setup-registry-mirror.sh — run a bridge-only Docker Hub pull-through
# registry mirror on a Proxmox host so guest Docker pulls hit local NVMe/LAN
# at 500+ MB/s instead of repeating Docker Hub downloads.
#
# Usage (as root on Proxmox host):
#   bash dashboard/scripts/hivra-setup-registry-mirror.sh [--gw 10.251.20.1] [--subnet 10.251.20.0/24] [--cache-dir /var/lib/hivra/registry-cache]
set -euo pipefail
umask 022

GW="${HIVRA_GW:-10.251.20.1}"
SUBNET="${HIVRA_SUBNET_CIDR:-10.251.20.0/24}"
CACHE_DIR="/var/lib/hivra/registry-cache"
CONTAINER_NAME="hivra-registry-mirror"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --gw) GW="$2"; shift 2 ;;
    --subnet) SUBNET="$2"; shift 2 ;;
    --cache-dir) CACHE_DIR="$2"; shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" = "0" ] || { echo "must run as root" >&2; exit 1; }
if ! command -v docker >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get update -y >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y docker-registry >/dev/null
  install -d -o root -g root -m 0755 "$CACHE_DIR" /etc/docker/registry
  cat > /etc/docker/registry/config.yml <<EOF
version: 0.1
log:
  fields:
    service: registry
storage:
  cache:
    blobdescriptor: inmemory
  filesystem:
    rootdirectory: ${CACHE_DIR}
  delete:
    enabled: true
http:
  addr: ${GW}:5000
proxy:
  remoteurl: https://registry-1.docker.io
EOF
  systemctl enable --now docker-registry
  systemctl restart docker-registry
  if command -v nft >/dev/null 2>&1; then
    nft -f - <<NFT
table inet hivra_registry_mirror {
  chain input {
    type filter hook input priority -5; policy accept;
    ip daddr ${GW} tcp dport 5000 ip saddr ${SUBNET} accept
    ip daddr ${GW} tcp dport 5000 drop
  }
}
NFT
  elif command -v iptables >/dev/null 2>&1; then
    iptables -C INPUT -p tcp -d "$GW" --dport 5000 ! -s "$SUBNET" -j DROP 2>/dev/null \
      || iptables -I INPUT 1 -p tcp -d "$GW" --dport 5000 ! -s "$SUBNET" -j DROP
  fi
  curl -fsS --max-time 5 "http://${GW}:5000/v2/" >/dev/null
  echo "[mirror] native docker-registry pull-through mirror is live at http://${GW}:5000 (allowed: ${SUBNET})"
  exit 0
fi

install -d -o root -g root -m 0755 "$CACHE_DIR"
docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

docker run -d   --name "$CONTAINER_NAME"   --restart unless-stopped   -p "${GW}:5000:5000"   -e REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io   -e REGISTRY_STORAGE_DELETE_ENABLED=true   -v "${CACHE_DIR}:/var/lib/registry"   registry:2 >/dev/null

# Restrict host port 5000 strictly to the private guest subnet (DOCKER-USER intercepts
# Docker PREROUTING DNAT traffic that bypasses INPUT).
if command -v iptables >/dev/null 2>&1; then
  if iptables -L DOCKER-USER -n >/dev/null 2>&1; then
    iptables -C DOCKER-USER -p tcp --dport 5000 ! -s "$SUBNET" -j DROP 2>/dev/null \
      || iptables -I DOCKER-USER 1 -p tcp --dport 5000 ! -s "$SUBNET" -j DROP
  fi
  iptables -C INPUT -p tcp -d "$GW" --dport 5000 ! -s "$SUBNET" -j DROP 2>/dev/null \
    || iptables -I INPUT 1 -p tcp -d "$GW" --dport 5000 ! -s "$SUBNET" -j DROP
fi

curl -fsS --max-time 5 "http://${GW}:5000/v2/" >/dev/null
echo "[mirror] Docker Hub pull-through mirror is live at http://${GW}:5000 (allowed: ${SUBNET})"
