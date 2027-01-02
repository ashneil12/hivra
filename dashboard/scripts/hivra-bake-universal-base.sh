#!/usr/bin/env bash
# hivra-bake-universal-base.sh — build a verified, generalized Hivra Universal
# Base qcow2 image (Ubuntu + qemu-guest-agent + libatomic1 + Node + ttyd +
# cloudflared + Docker + docker-compose-v2) and optionally register an LVM-thin
# Proxmox template VM so every launch clones in ~1-2s and skips ~60-90s of
# guest apt/downloads.
#
# Run on a Proxmox host as root:
#   bash dashboard/scripts/hivra-bake-universal-base.sh \
#     [--source-img PATH --source-sha256 SHA256] [--template-vmid 9000] [--storage local-lvm]
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/runtime-bake-pins.env"
source "${SCRIPT_DIR}/bake-fetch.sh"

SOURCE_IMG=""
SOURCE_SHA256=""
OUT_DIR="/var/lib/vz/template/iso"
TEMPLATE_DIR="/var/lib/hivra/base-templates"
TEMPLATE_VMID=""
STORAGE="${HIVRA_STORAGE:-local-lvm}"
DISK_GB=8
DISK_BYTES=$((DISK_GB * 1024 * 1024 * 1024))
MEMORY_MB="${HIVRA_BAKE_MEMORY_MB:-4096}"

NODE_VERSION="${NODE_VERSION:-22.23.2}"
NODE_LINUX_X64_SHA256="${NODE_SHA256:-d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307}"
CLOUDFLARED_VERSION="2026.8.2"
CLOUDFLARED_LINUX_AMD64_SHA256="fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2"
TTYD_VERSION="1.7.7"
TTYD_LINUX_X64_SHA256="8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source-img) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; SOURCE_IMG="$2"; shift 2 ;;
    --source-sha256) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; SOURCE_SHA256="$2"; shift 2 ;;
    --template-vmid) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; TEMPLATE_VMID="$2"; shift 2 ;;
    --storage) [ "$#" -ge 2 ] || { echo "missing value for $1" >&2; exit 2; }; STORAGE="$2"; shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" = "0" ] || { echo "must run as root" >&2; exit 1; }
[[ "$STORAGE" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "invalid storage name: $STORAGE" >&2; exit 2; }
if [ -z "$SOURCE_IMG" ] && [ -n "$SOURCE_SHA256" ]; then
  echo "--source-sha256 requires --source-img" >&2
  exit 2
fi
case "$MEMORY_MB" in 2048|4096|6144|8192) ;; *) echo "unsupported HIVRA_BAKE_MEMORY_MB: $MEMORY_MB" >&2; exit 2 ;; esac
[[ "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "invalid NODE_VERSION: $NODE_VERSION" >&2; exit 2; }
[[ "$CLOUDFLARED_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "invalid CLOUDFLARED_VERSION: $CLOUDFLARED_VERSION" >&2; exit 2; }
[[ "$TTYD_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "invalid TTYD_VERSION: $TTYD_VERSION" >&2; exit 2; }
for pin_sha in "$NODE_LINUX_X64_SHA256" "$CLOUDFLARED_LINUX_AMD64_SHA256" "$TTYD_LINUX_X64_SHA256"; do
  [[ "$pin_sha" =~ ^[0-9a-f]{64}$ ]] || { echo "invalid pinned SHA-256: $pin_sha" >&2; exit 2; }
done
if [ -n "$TEMPLATE_VMID" ]; then
  [[ "$TEMPLATE_VMID" =~ ^[1-9][0-9]{2,8}$ ]] \
    && ! { [ "$TEMPLATE_VMID" -ge 9300 ] && [ "$TEMPLATE_VMID" -le 9399 ]; } \
    || { echo "invalid or reserved --template-vmid: $TEMPLATE_VMID (9300-9399 reserved for Hermes standby)" >&2; exit 2; }
fi

for cmd in guestfish virt-customize virt-sparsify qemu-img python3 sha256sum; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "required command missing: $cmd" >&2; exit 1; }
done
if [ -z "$SOURCE_IMG" ]; then
  command -v curl >/dev/null 2>&1 || { echo "required command missing: curl" >&2; exit 1; }
fi
if [ -n "$TEMPLATE_VMID" ]; then
  for cmd in qm flock; do
    command -v "$cmd" >/dev/null 2>&1 || { echo "required command missing for --template-vmid: $cmd" >&2; exit 1; }
  done
fi

WORK_DIR="$(mktemp -d /var/tmp/hivra-universal-bake.XXXXXX)"
PUBLISH_TMP=""
VMID_TMP=""
CREATED_TEMPLATE_VMID=""
SHA=""
cleanup_bake() {
  if [ -n "${CREATED_TEMPLATE_VMID:-}" ] && [ -n "${SHA:-}" ]; then
    local cleanup_cfg
    cleanup_cfg="$(qm config "$CREATED_TEMPLATE_VMID" --current 1 2>/dev/null || true)"
    if grep -Eq '^name:[[:space:]]*hivra-universal-base$' <<< "$cleanup_cfg" \
      && grep -Eq "^description:[[:space:]]*.*hivra-image-sha256(=|%3[Dd])${SHA}([[:space:]]|$)" <<< "$cleanup_cfg"; then
      qm destroy "$CREATED_TEMPLATE_VMID" --purge 1 --destroy-unreferenced-disks 1 >/dev/null 2>&1 || true
    fi
  fi
  if [ -n "${PUBLISH_TMP:-}" ]; then rm -f -- "$PUBLISH_TMP" 2>/dev/null || true; fi
  if [ -n "${VMID_TMP:-}" ]; then rm -f -- "$VMID_TMP" 2>/dev/null || true; fi
  rm -rf -- "$WORK_DIR"
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup_bake EXIT

VERIFIED_BASE_IMG="$WORK_DIR/base.qcow2"
if [ -n "$SOURCE_IMG" ]; then
  [ -f "$SOURCE_IMG" ] && [ ! -L "$SOURCE_IMG" ] || { echo "source image missing or symlink: $SOURCE_IMG" >&2; exit 1; }
  [[ "$SOURCE_SHA256" =~ ^[0-9a-f]{64}$ ]] || { echo "--source-img requires --source-sha256 <64-hex>" >&2; exit 2; }
  # Copy into root-only 0700 workspace before hashing so backing-file reads
  # cannot be swapped via TOCTOU and relative --source-img paths resolve safely.
  cp --no-dereference -- "$SOURCE_IMG" "$VERIFIED_BASE_IMG"
  [ -f "$VERIFIED_BASE_IMG" ] && [ ! -L "$VERIFIED_BASE_IMG" ] \
    || { echo "copied source image is missing or symlink" >&2; exit 1; }
  printf '%s  %s\n' "$SOURCE_SHA256" "$VERIFIED_BASE_IMG" | sha256sum --strict --check --status - \
    || { echo "source image digest mismatch" >&2; exit 1; }
  qemu-img info --output=json "$VERIFIED_BASE_IMG" | python3 -I -B -c '
import json, sys
d = json.load(sys.stdin)
vsize = d.get("virtual-size", 0)
sys.exit(0 if d.get("format") == "qcow2"
         and isinstance(vsize, int) and not isinstance(vsize, bool) and 0 < vsize <= 8 * 1024**3
         and not any(k in d for k in ("backing-filename", "full-backing-filename"))
         and not d.get("format-specific", {}).get("data", {}).get("data-file") else 1)
' || { echo "source image must be a standalone qcow2 (<= 8 GiB) without backing/data files" >&2; exit 1; }
  VERIFIED_BASE_SHA256="$SOURCE_SHA256"
else
  [[ "$BASE_IMAGE_SHA256" =~ ^[0-9a-f]{64}$ ]] || { echo "invalid BASE_IMAGE_SHA256" >&2; exit 2; }
  VERIFIED_BASE_SHA256="$BASE_IMAGE_SHA256"
  echo "[bake] fetching pinned Ubuntu base image ($VERIFIED_BASE_SHA256)"
  fetch "$BASE_IMAGE_URL" "$VERIFIED_BASE_SHA256" "$VERIFIED_BASE_IMG"
fi

STAGE_IMG="$WORK_DIR/universal-base.qcow2"
SEALED_IMG="$WORK_DIR/universal-base-sealed.qcow2"

echo "[bake] preparing 8 GiB qcow2 workspace and expanding rootfs"
export LIBGUESTFS_BACKEND=direct
qemu-img create -f qcow2 -F qcow2 -b "$VERIFIED_BASE_IMG" "$STAGE_IMG" "$DISK_BYTES" >/dev/null
guestfish --format=qcow2 -a "$STAGE_IMG" run \
  : part-expand-gpt /dev/sda \
  : part-resize /dev/sda 1 "$((DISK_BYTES / 512 - 34))" \
  : e2fsck-f /dev/sda1 \
  : resize2fs /dev/sda1

GUEST_SCRIPT="$WORK_DIR/customize-universal-base.sh"
cat > "$GUEST_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
umask 022
export DEBIAN_FRONTEND=noninteractive

BAKE_DL="\$(mktemp -d /tmp/hivra-universal-dl.XXXXXX)"
trap 'rm -rf -- "\${BAKE_DL:-}"' EXIT

apt-get -o Acquire::Retries=3 -o Acquire::Languages=none \\
  -o APT::Update::Error-Mode=any \\
  -o Acquire::AllowInsecureRepositories=false \\
  -o Acquire::AllowDowngradeToInsecureRepositories=false \\
  -o APT::Get::AllowUnauthenticated=false update -y
apt-get -o Acquire::Retries=3 -o Acquire::Languages=none \\
  -o Acquire::AllowInsecureRepositories=false \\
  -o Acquire::AllowDowngradeToInsecureRepositories=false \\
  -o APT::Get::AllowUnauthenticated=false install -y --no-install-recommends \\
  curl ca-certificates git wget gnupg tmux sudo xz-utils libatomic1 \\
  qemu-guest-agent docker.io docker-compose-v2 python3-pip

for pkg in qemu-guest-agent libatomic1; do
  [ "\$(dpkg-query -W -f='\${db:Status-Status}' "\$pkg" 2>/dev/null || true)" = "installed" ] \\
    || { echo "required package not installed: \$pkg" >&2; exit 1; }
done
[ -x /usr/sbin/qemu-ga ] || { echo "qemu-ga binary missing" >&2; exit 1; }

# Only enable qemu-guest-agent by default; container runtimes enable docker on demand.
systemctl enable qemu-guest-agent.service
systemctl disable docker.service docker.socket >/dev/null 2>&1 || true

install -d -o root -g root -m 0755 /opt/hivra /etc/hivra /etc/docker

curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --max-time 300 \\
  "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o "\$BAKE_DL/node.tar.xz"
printf '%s  %s\\n' '${NODE_LINUX_X64_SHA256}' "\$BAKE_DL/node.tar.xz" | sha256sum --strict --check --status -
tar --no-same-owner -xJf "\$BAKE_DL/node.tar.xz" -C /opt/hivra
NODE_ROOT="/opt/hivra/node-v${NODE_VERSION}-linux-x64"
chown -R root:root "\$NODE_ROOT"
[ "\$(stat -c '%u:%g' -- "\$NODE_ROOT")" = "0:0" ]
[ "\$(stat -c '%u:%g' -- "\$NODE_ROOT/bin/node")" = "0:0" ]
[ "\$("\$NODE_ROOT/bin/node" --version)" = "v${NODE_VERSION}" ]

curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --max-time 300 \\
  "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64" -o "\$BAKE_DL/cloudflared"
printf '%s  %s\\n' '${CLOUDFLARED_LINUX_AMD64_SHA256}' "\$BAKE_DL/cloudflared" | sha256sum --strict --check --status -
install -o root -g root -m 0755 "\$BAKE_DL/cloudflared" /usr/local/bin/cloudflared

curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --max-time 300 \\
  "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.x86_64" -o "\$BAKE_DL/ttyd"
printf '%s  %s\\n' '${TTYD_LINUX_X64_SHA256}' "\$BAKE_DL/ttyd" | sha256sum --strict --check --status -
install -o root -g root -m 0755 "\$BAKE_DL/ttyd" /usr/local/bin/ttyd

printf '{"max-concurrent-downloads": 10}\\n' > /etc/docker/daemon.json
chown root:root /etc/docker/daemon.json
chmod 0644 /etc/docker/daemon.json

printf '{"schema":1,"kind":"universal-base","baseImageSha256":"%s","node":"%s","cloudflared":"%s","ttyd":"%s","libatomic1":true}\\n' \\
  '${VERIFIED_BASE_SHA256}' '${NODE_VERSION}' '${CLOUDFLARED_VERSION}' '${TTYD_VERSION}' > /etc/hivra/universal-base-bake.json
chown root:root /etc/hivra/universal-base-bake.json
chmod 0644 /etc/hivra/universal-base-bake.json

rm -rf -- "\$BAKE_DL"
BAKE_DL=""

# Generalize image so no SSH host keys, PRNG seed, machine-id, cloud-init
# state, or Docker engine identity is shared across tenant VMs.
cloud-init clean --logs --machine-id
install -o root -g root -m 0444 /dev/null /etc/machine-id
rm -f /etc/ssh/ssh_host_* /var/lib/dbus/machine-id /var/lib/systemd/random-seed \\
  /etc/docker/key.json /var/lib/docker/engine-id
rm -rf /root/.ssh /home/ubuntu/.ssh /var/lib/cloud/seed
apt-get clean
rm -rf /var/lib/apt/lists/* /tmp/* /tmp/.[!.]* /tmp/..?* /var/tmp/*
find /var/log -type f -exec truncate -s 0 -- {} +
EOF
chmod 0700 "$GUEST_SCRIPT"

echo "[bake] customizing universal base packages and runtimes"
virt-customize --format qcow2 -a "$STAGE_IMG" --no-logfile --memsize "$MEMORY_MB" --smp 4 \
  --copy-in "$GUEST_SCRIPT:/root" \
  --run-command 'env -i HOME=/root LANG=C.UTF-8 PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /bin/bash /root/customize-universal-base.sh' \
  --delete /root/customize-universal-base.sh

echo "[bake] sparsifying and verifying standalone 8 GiB qcow2"
virt-sparsify --format qcow2 --convert qcow2 --compress "$STAGE_IMG" "$SEALED_IMG"
qemu-img check -f qcow2 "$SEALED_IMG"
qemu-img info --output=json "$SEALED_IMG" | python3 -I -B -c '
import json, sys
d = json.load(sys.stdin)
sys.exit(0 if d.get("format") == "qcow2" and d.get("virtual-size") == 8 * 1024**3
         and not any(k in d for k in ("backing-filename", "full-backing-filename"))
         and not d.get("format-specific", {}).get("data", {}).get("data-file") else 1)
' || { echo "sealed universal-base image failed standalone 8 GiB qcow2 validation" >&2; exit 1; }

SHA="$(sha256sum "$SEALED_IMG" | awk '{print $1}')"
[ -d "$OUT_DIR" ] && [ ! -L "$OUT_DIR" ] && [ "$(stat -c '%u:%g' -- "$OUT_DIR")" = "0:0" ] \
  || { echo "output dir $OUT_DIR is missing, symlinked, or not root-owned" >&2; exit 1; }
FINAL_IMG="${OUT_DIR}/hivra-universal-base-${SHA}.qcow2"
if [ ! -e "$FINAL_IMG" ] && [ ! -L "$FINAL_IMG" ]; then
  PUBLISH_TMP="$(mktemp "${OUT_DIR}/.hivra-universal-base-${SHA}.XXXXXX")"
  cp -- "$SEALED_IMG" "$PUBLISH_TMP"
  chown root:root "$PUBLISH_TMP"
  chmod 0444 "$PUBLISH_TMP"
  mv -fT -- "$PUBLISH_TMP" "$FINAL_IMG"
  PUBLISH_TMP=""
else
  [ -f "$FINAL_IMG" ] && [ ! -L "$FINAL_IMG" ] \
    && [ "$(stat -c '%u:%g:%a:%h' -- "$FINAL_IMG")" = "0:0:444:1" ] \
    && printf '%s  %s\n' "$SHA" "$FINAL_IMG" | sha256sum --strict --check --status - \
    || { echo "existing $FINAL_IMG failed immutability or digest verification" >&2; exit 1; }
fi
echo "[bake] installed immutable universal base image: $FINAL_IMG"
echo "[bake] set HIVRA_UNIVERSAL_BASE_IMAGE_SHA256=$SHA in dashboard env"

if [ -n "$TEMPLATE_VMID" ]; then
  [ -d /run/lock ] && [ ! -L /run/lock ] || install -d -o root -g root -m 1777 /run/lock
  exec 8>/run/lock/hivra-allocation.lock
  flock -w 60 8 || { echo "[bake] timed out waiting for /run/lock/hivra-allocation.lock" >&2; exit 1; }
  TEMPLATE_CONF="/etc/pve/qemu-server/${TEMPLATE_VMID}.conf"
  LXC_CONF="/etc/pve/lxc/${TEMPLATE_VMID}.conf"
  if [ -e "$LXC_CONF" ] || [ -L "$LXC_CONF" ]; then
    echo "[bake] REFUSING to use VMID $TEMPLATE_VMID: already belongs to an LXC container" >&2
    exit 1
  fi
  TEMPLATE_EXISTS=0
  if [ -e "$TEMPLATE_CONF" ] || [ -L "$TEMPLATE_CONF" ] || qm status "$TEMPLATE_VMID" >/dev/null 2>&1; then
    TEMPLATE_EXISTS=1
    EXISTING_CFG="$(qm config "$TEMPLATE_VMID" --current 1)" \
      || { echo "[bake] REFUSING to destroy VMID $TEMPLATE_VMID: config could not be verified" >&2; exit 1; }
    if ! grep -Eq '^template:[[:space:]]*1$' <<< "$EXISTING_CFG"; then
      echo "[bake] REFUSING to destroy VMID $TEMPLATE_VMID: it is not a template (template: 1 missing)" >&2
      exit 1
    fi
    if ! grep -Eq '^name:[[:space:]]*hivra-universal-base$' <<< "$EXISTING_CFG"; then
      echo "[bake] REFUSING to destroy VMID $TEMPLATE_VMID: not a hivra-universal-base template" >&2
      exit 1
    fi
  fi
  [ ! -L /var/lib/hivra ] && [ ! -L "$TEMPLATE_DIR" ] \
    || { echo "[bake] refusing to use symlinked template directory" >&2; exit 1; }
  install -d -o root -g root -m 0755 "$TEMPLATE_DIR"
  if [ "$TEMPLATE_EXISTS" = "1" ]; then
    qm destroy "$TEMPLATE_VMID" --purge 1 --destroy-unreferenced-disks 1 >/dev/null
  fi
  # Purge stale .vmid pointers referencing TEMPLATE_VMID AFTER destroy succeeds
  # (keeping a working pointer intact if destroy fails due to linked clones)
  # and BEFORE qm create so no crash window maps an old SHA to a newer image.
  for stale in "${TEMPLATE_DIR}"/*.vmid; do
    [ -f "$stale" ] && [ ! -L "$stale" ] || continue
    if [ "$(tr -d '[:space:]' < "$stale" 2>/dev/null || true)" = "$TEMPLATE_VMID" ]; then
      rm -f -- "$stale"
    fi
  done
  qm create "$TEMPLATE_VMID" --name "hivra-universal-base" \
    --description "hivra-image-sha256=${SHA}" \
    --memory 2048 --cores 2 --cpu host --scsihw virtio-scsi-single \
    --serial0 socket --vga serial0 --ostype l26 --agent enabled=1 >/dev/null
  CREATED_TEMPLATE_VMID="$TEMPLATE_VMID"
  qm set "$TEMPLATE_VMID" --scsi0 "${STORAGE}:0,import-from=${FINAL_IMG},discard=on,ssd=1" >/dev/null
  qm template "$TEMPLATE_VMID" >/dev/null
  CREATED_TEMPLATE_VMID=""
  VMID_TMP="$(mktemp "${TEMPLATE_DIR}/.vmid.XXXXXX")"
  printf '%s\n' "$TEMPLATE_VMID" > "$VMID_TMP"
  chown root:root "$VMID_TMP"
  chmod 0644 "$VMID_TMP"
  mv -fT -- "$VMID_TMP" "${TEMPLATE_DIR}/$(basename "$FINAL_IMG").vmid"
  VMID_TMP=""
  flock -u 8
  exec 8>&-
  echo "[bake] registered LVM-thin template VM $TEMPLATE_VMID for $(basename "$FINAL_IMG")"
fi
