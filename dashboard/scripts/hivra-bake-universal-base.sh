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
NODE_LINUX_X64_SHA256="d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307"
CLOUDFLARED_VERSION="2026.8.2"
CLOUDFLARED_LINUX_AMD64_SHA256="fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2"
TTYD_VERSION="1.7.7"
TTYD_LINUX_X64_SHA256="8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source-img)
      [ "$#" -ge 2 ] || { echo "--source-img requires a value" >&2; exit 2; }
      SOURCE_IMG="$2"; shift 2 ;;
    --template-vmid)
      [ "$#" -ge 2 ] || { echo "--template-vmid requires a value" >&2; exit 2; }
      TEMPLATE_VMID="$2"; shift 2 ;;
    --storage)
      [ "$#" -ge 2 ] || { echo "--storage requires a value" >&2; exit 2; }
      STORAGE="$2"; shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" = "0" ] || { echo "must run as root" >&2; exit 1; }
[[ "$STORAGE" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "invalid storage name: $STORAGE" >&2; exit 2; }
if [ -n "$TEMPLATE_VMID" ]; then
  [[ "$TEMPLATE_VMID" =~ ^[0-9]+$ ]] && [ "$TEMPLATE_VMID" -ge 100 ] \
    && { [ "$TEMPLATE_VMID" -lt 9300 ] || [ "$TEMPLATE_VMID" -gt 9399 ]; } \
    || { echo "invalid --template-vmid (must be integer >= 100 outside standby range 9300-9399): $TEMPLATE_VMID" >&2; exit 2; }
fi
[ -f "$SOURCE_IMG" ] && [ ! -L "$SOURCE_IMG" ] && [ "$(LC_ALL=C stat -c '%u:%g' -- "$SOURCE_IMG")" = "0:0" ] \
  || { echo "source image missing or not a root-owned regular file: $SOURCE_IMG" >&2; exit 1; }
command -v virt-customize >/dev/null 2>&1 || { echo "install libguestfs-tools (virt-customize) first" >&2; exit 1; }
command -v virt-resize >/dev/null 2>&1 || { echo "install libguestfs-tools (virt-resize) first" >&2; exit 1; }
command -v qemu-img >/dev/null 2>&1 || { echo "qemu-img is required" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "python3 is required" >&2; exit 1; }

qemu-img info --output=json "$SOURCE_IMG" | python3 -I -B -c '
import json, sys
d = json.load(sys.stdin)
sys.exit(0 if d.get("format") in ("qcow2", "raw")
         and not any(k in d for k in ("backing-filename", "full-backing-filename"))
         and not d.get("format-specific", {}).get("data", {}).get("data-file") else 1)
' || { echo "source image must be a standalone qcow2/raw image without backing or external data files" >&2; exit 1; }

WORK_DIR="$(mktemp -d /var/tmp/hivra-universal-bake.XXXXXX)"
FINAL_TMP=""
VMID_TMP=""
trap 'rm -rf -- "$WORK_DIR" "${FINAL_TMP:-}" "${VMID_TMP:-}"' EXIT
STAGE_IMG="$WORK_DIR/universal-base.qcow2"
CUSTOMIZE_SCRIPT="$WORK_DIR/customize.sh"

ROOT_PART="/dev/sda1"
if command -v virt-filesystems >/dev/null 2>&1; then
  DETECTED_PART="$(virt-filesystems -a "$SOURCE_IMG" --partitions --long --no-title 2>/dev/null \
    | awk '$1 ~ /^\/dev\// && $4 ~ /^[0-9]+$/ { print $4, $1 }' | sort -nr | awk 'NR==1 { print $2 }' || true)"
  if [[ "$DETECTED_PART" =~ ^/dev/[a-z]+[0-9]+$ ]]; then
    ROOT_PART="$DETECTED_PART"
  fi
fi

echo "[bake] expanding source image ($ROOT_PART) -> 8G standalone qcow2 at $STAGE_IMG"
qemu-img create -f qcow2 -o preallocation=off "$STAGE_IMG" 8G >/dev/null
virt-resize --expand "$ROOT_PART" "$SOURCE_IMG" "$STAGE_IMG"

cat > "$CUSTOMIZE_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

NODE_VERSION=${NODE_VERSION@Q}
NODE_LINUX_X64_SHA256=${NODE_LINUX_X64_SHA256@Q}
CLOUDFLARED_VERSION=${CLOUDFLARED_VERSION@Q}
CLOUDFLARED_LINUX_AMD64_SHA256=${CLOUDFLARED_LINUX_AMD64_SHA256@Q}
TTYD_VERSION=${TTYD_VERSION@Q}
TTYD_LINUX_X64_SHA256=${TTYD_LINUX_X64_SHA256@Q}

apt-get -o Acquire::Languages=none update -y
apt-get -o Acquire::Languages=none install -y --no-install-recommends \
  curl ca-certificates git wget gnupg tmux sudo xz-utils libatomic1 qemu-guest-agent \
  docker.io docker-compose-v2 python3-pip
systemctl enable qemu-guest-agent
systemctl disable docker.service docker.socket >/dev/null 2>&1 || true

install -d -m 0755 /opt/hivra /etc/hivra /etc/docker
DL_DIR="\$(mktemp -d /tmp/hivra-bake-dl.XXXXXX)"
trap 'rm -rf -- "\$DL_DIR"' EXIT

CURL_OPTS=(--proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 -fsSL)

curl "\${CURL_OPTS[@]}" "https://nodejs.org/dist/v\${NODE_VERSION}/node-v\${NODE_VERSION}-linux-x64.tar.xz" -o "\$DL_DIR/node.tar.xz"
printf '%s  %s\n' "\$NODE_LINUX_X64_SHA256" "\$DL_DIR/node.tar.xz" | sha256sum --check --status
tar --no-same-owner -xJf "\$DL_DIR/node.tar.xz" -C /opt/hivra
rm -f -- "\$DL_DIR/node.tar.xz"

curl "\${CURL_OPTS[@]}" "https://github.com/cloudflare/cloudflared/releases/download/\${CLOUDFLARED_VERSION}/cloudflared-linux-amd64" -o "\$DL_DIR/cloudflared"
printf '%s  %s\n' "\$CLOUDFLARED_LINUX_AMD64_SHA256" "\$DL_DIR/cloudflared" | sha256sum --check --status
install -o root -g root -m 0755 "\$DL_DIR/cloudflared" /usr/local/bin/cloudflared
rm -f -- "\$DL_DIR/cloudflared"

curl "\${CURL_OPTS[@]}" "https://github.com/tsl0922/ttyd/releases/download/\${TTYD_VERSION}/ttyd.x86_64" -o "\$DL_DIR/ttyd"
printf '%s  %s\n' "\$TTYD_LINUX_X64_SHA256" "\$DL_DIR/ttyd" | sha256sum --check --status
install -o root -g root -m 0755 "\$DL_DIR/ttyd" /usr/local/bin/ttyd
rm -f -- "\$DL_DIR/ttyd"

printf '{"max-concurrent-downloads": 10}\n' > /etc/docker/daemon.json
printf '{"schema":1,"node":"%s","cloudflared":"%s","ttyd":"%s"}\n' \
  "\$NODE_VERSION" "\$CLOUDFLARED_VERSION" "\$TTYD_VERSION" > /etc/hivra/universal-base-bake.json
chown root:root /etc/hivra/universal-base-bake.json
chmod 0644 /etc/hivra/universal-base-bake.json

apt-get clean
rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* /var/lib/cloud/instances
if [ -e /var/lib/dbus/machine-id ] && [ ! -L /var/lib/dbus/machine-id ]; then
  : > /var/lib/dbus/machine-id
fi
EOF
chmod 0700 "$CUSTOMIZE_SCRIPT"

echo "[bake] customizing universal base packages and runtimes"
virt-customize -a "$STAGE_IMG" --run "$CUSTOMIZE_SCRIPT" --truncate /etc/machine-id

SHA="$(sha256sum "$STAGE_IMG" | awk '{print $1}')"
FINAL_IMG="${OUT_DIR}/hivra-universal-base-${SHA}.qcow2"
[ -d "$OUT_DIR" ] && [ ! -L "$OUT_DIR" ] || { echo "output dir invalid: $OUT_DIR" >&2; exit 1; }
FINAL_TMP="$(mktemp "${OUT_DIR}/.hivra-universal-base-${SHA}.XXXXXX")"
cp -- "$STAGE_IMG" "$FINAL_TMP"
chown root:root "$FINAL_TMP"
chmod 0444 "$FINAL_TMP"
mv -fT -- "$FINAL_TMP" "$FINAL_IMG"
FINAL_TMP=""
echo "[bake] installed immutable universal base image: $FINAL_IMG"
echo "[bake] set HIVRA_UNIVERSAL_BASE_IMAGE_SHA256=$SHA in dashboard env"

if [ -n "$TEMPLATE_VMID" ]; then
  command -v qm >/dev/null 2>&1 || { echo "qm is required for --template-vmid" >&2; exit 1; }
  if qm status "$TEMPLATE_VMID" >/dev/null 2>&1; then
    EXISTING_CFG="$(qm config "$TEMPLATE_VMID")"
    if ! printf '%s\n' "$EXISTING_CFG" | grep -Eq '^template:[[:space:]]*1$'; then
      echo "[bake] REFUSING to destroy VMID $TEMPLATE_VMID: it is not a template (template: 1 missing)" >&2
      exit 1
    fi
    if ! printf '%s\n' "$EXISTING_CFG" | grep -Eq '^name:[[:space:]]*hivra-universal-base$'; then
      echo "[bake] REFUSING to destroy template VMID $TEMPLATE_VMID: name is not hivra-universal-base" >&2
      exit 1
    fi
    qm destroy "$TEMPLATE_VMID" --purge >/dev/null
  fi
  qm create "$TEMPLATE_VMID" --name "hivra-universal-base" --memory 2048 --cores 2 --cpu host \
    --scsihw virtio-scsi-single --serial0 socket --vga serial0 --ostype l26 --agent enabled=1 \
    --description "hivra-base-image=$(basename "$FINAL_IMG")" >/dev/null
  qm set "$TEMPLATE_VMID" --scsi0 "${STORAGE}:0,import-from=${FINAL_IMG},discard=on,ssd=1" >/dev/null
  qm template "$TEMPLATE_VMID" >/dev/null
  [ ! -L "$TEMPLATE_DIR" ] || { echo "template dir is a symlink: $TEMPLATE_DIR" >&2; exit 1; }
  install -d -o root -g root -m 0755 "$TEMPLATE_DIR"
  # Remove stale .vmid pointers for any older image SHA that previously owned this template VMID.
  shopt -s nullglob
  for existing_ptr in "${TEMPLATE_DIR}"/*.vmid; do
    [ -f "$existing_ptr" ] && [ ! -L "$existing_ptr" ] || continue
    if [ "$(tr -d '[:space:]' < "$existing_ptr" 2>/dev/null || true)" = "$TEMPLATE_VMID" ]; then
      rm -f -- "$existing_ptr"
    fi
  done
  VMID_TMP="$(mktemp "${TEMPLATE_DIR}/.vmid.XXXXXX")"
  printf '%s\n' "$TEMPLATE_VMID" > "$VMID_TMP"
  chown root:root "$VMID_TMP"
  chmod 0644 "$VMID_TMP"
  mv -fT -- "$VMID_TMP" "${TEMPLATE_DIR}/$(basename "$FINAL_IMG").vmid"
  VMID_TMP=""
  echo "[bake] registered LVM-thin template VM $TEMPLATE_VMID for $(basename "$FINAL_IMG")"
fi
