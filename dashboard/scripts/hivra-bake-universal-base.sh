#!/usr/bin/env bash
# hivra-bake-universal-base.sh — build a verified Hivra Universal Base qcow2
# image (Ubuntu + qemu-guest-agent + Node + ttyd + cloudflared + Docker +
# docker-compose-v2) and optionally register an LVM-thin Proxmox template VM
# so every launch clones in ~1-2s and skips ~60-90s of guest apt/downloads.
#
# Run on a Proxmox host as root:
#   bash dashboard/scripts/hivra-bake-universal-base.sh [--source-img PATH] [--template-vmid 9000] [--storage local-lvm]
set -euo pipefail
umask 022

SOURCE_IMG="${HIVRA_UBUNTU_IMG:-/var/lib/vz/template/iso/hivra-ubuntu-jammy.img}"
OUT_DIR="/var/lib/vz/template/iso"
TEMPLATE_DIR="/var/lib/hivra/base-templates"
TEMPLATE_VMID=""
STORAGE="${HIVRA_STORAGE:-local-lvm}"
NODE_VERSION="22.23.2"
CLOUDFLARED_VERSION="2026.8.2"
TTYD_VERSION="1.7.7"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source-img) SOURCE_IMG="$2"; shift 2 ;;
    --template-vmid) TEMPLATE_VMID="$2"; shift 2 ;;
    --storage) STORAGE="$2"; shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" = "0" ] || { echo "must run as root" >&2; exit 1; }
[ -f "$SOURCE_IMG" ] || { echo "source image not found: $SOURCE_IMG" >&2; exit 1; }
command -v virt-customize >/dev/null 2>&1 || { echo "install libguestfs-tools (virt-customize) first" >&2; exit 1; }
command -v qemu-img >/dev/null 2>&1 || { echo "qemu-img is required" >&2; exit 1; }

WORK_DIR="$(mktemp -d /var/tmp/hivra-universal-bake.XXXXXX)"
trap 'rm -rf -- "$WORK_DIR"' EXIT
STAGE_IMG="$WORK_DIR/universal-base.qcow2"

echo "[bake] copying source image -> $STAGE_IMG"
qemu-img convert -f qcow2 -O qcow2 "$SOURCE_IMG" "$STAGE_IMG"
qemu-img resize "$STAGE_IMG" 8G

echo "[bake] customizing universal base packages and runtimes"
virt-customize -a "$STAGE_IMG"   --run-command 'set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Languages=none update -y
apt-get -o Acquire::Languages=none install -y --no-install-recommends   curl ca-certificates git wget gnupg tmux sudo xz-utils qemu-guest-agent   docker.io docker-compose-v2 python3-pip
systemctl enable qemu-guest-agent docker
install -d -m 0755 /opt/hivra /etc/hivra /etc/docker
curl -fsSL "https://nodejs.org/dist/v'"$NODE_VERSION"'/node-v'"$NODE_VERSION"'-linux-x64.tar.xz" | tar -xJf - -C /opt/hivra
curl -fsSL "https://github.com/cloudflare/cloudflared/releases/download/'"$CLOUDFLARED_VERSION"'/cloudflared-linux-amd64" -o /usr/local/bin/cloudflared
chmod 0755 /usr/local/bin/cloudflared
curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/'"$TTYD_VERSION"'/ttyd.x86_64" -o /usr/local/bin/ttyd
chmod 0755 /usr/local/bin/ttyd
printf "{\"max-concurrent-downloads\": 10}\n" > /etc/docker/daemon.json
printf "{\"schema\":1,\"node\":\"'"$NODE_VERSION"'\",\"cloudflared\":\"'"$CLOUDFLARED_VERSION"'\",\"ttyd\":\"'"$TTYD_VERSION"'\"}\n" > /etc/hivra/universal-base-bake.json
chown root:root /etc/hivra/universal-base-bake.json
chmod 0644 /etc/hivra/universal-base-bake.json
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/*'   --truncate /etc/machine-id

SHA="$(sha256sum "$STAGE_IMG" | awk '{print $1}')"
FINAL_IMG="${OUT_DIR}/hivra-universal-base-${SHA}.qcow2"
install -o root -g root -m 0444 "$STAGE_IMG" "$FINAL_IMG"
echo "[bake] installed immutable universal base image: $FINAL_IMG"
echo "[bake] set HIVRA_UNIVERSAL_BASE_IMAGE_SHA256=$SHA in dashboard env"

if [ -n "$TEMPLATE_VMID" ]; then
  command -v qm >/dev/null 2>&1 || { echo "qm is required for --template-vmid" >&2; exit 1; }
  if qm status "$TEMPLATE_VMID" >/dev/null 2>&1; then
    if ! qm config "$TEMPLATE_VMID" | grep -Eq '^template:[[:space:]]*1$'; then
      echo "[bake] REFUSING to destroy VMID $TEMPLATE_VMID: it is not a template (template: 1 missing)" >&2
      exit 1
    fi
    qm destroy "$TEMPLATE_VMID" --purge >/dev/null
  fi
  qm create "$TEMPLATE_VMID" --name "hivra-universal-base" --memory 2048 --cores 2 --cpu host     --scsihw virtio-scsi-single --serial0 socket --vga serial0 --ostype l26 --agent enabled=1 >/dev/null
  qm set "$TEMPLATE_VMID" --scsi0 "${STORAGE}:0,import-from=${FINAL_IMG},discard=on,ssd=1" >/dev/null
  qm template "$TEMPLATE_VMID" >/dev/null
  install -d -o root -g root -m 0755 "$TEMPLATE_DIR"
  printf '%s\n' "$TEMPLATE_VMID" > "${TEMPLATE_DIR}/$(basename "$FINAL_IMG").vmid"
  chown root:root "${TEMPLATE_DIR}/$(basename "$FINAL_IMG").vmid"
  chmod 0644 "${TEMPLATE_DIR}/$(basename "$FINAL_IMG").vmid"
  echo "[bake] registered LVM-thin template VM $TEMPLATE_VMID for $(basename "$FINAL_IMG")"
fi
