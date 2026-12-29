#!/usr/bin/env bash
# hivra-provision-on-host.sh — run ON a Proxmox host as root.
#
# Creates a fresh Ubuntu VM, provisions the selected agent or Linux computer
# profile through provision-claude-code-box.sh, opens a cloudflared http2 tunnel
# to its authenticated access gateway, and prints a single JSON result line.
# This is the host-side primitive the Hivra dashboard SSHes in to invoke.
#
# Usage: hivra-provision-on-host.sh VMID LAST_OCTET [CORES] [MEM_MB] [AGENT_KIND] [CPU_LIMIT]
#   VMID        Proxmox VM id (e.g. 1098)
#   LAST_OCTET  guest IP last octet on the prepared Hivra /24
#   CORES       vCPUs (default 4)        <- the dashboard "Advanced" CPU choice
#   MEM_MB      RAM in MB (default 8192) <- the dashboard "Advanced" RAM choice
#   AGENT_KIND  claude | codex | aeon | openclaw | agent-zero | hermes | openbot | nuphos | deepseek-harness | linux-desktop | linux-server (default claude) <- which runtime the box runs
#               (aeon + openclaw + agent-zero + hermes + openbot + nuphos host a web dashboard/Control UI instead of a chat CLI)
#
# Result (stdout, last line):
#   {"vmid":1098,"ip":"10.250.20.241","cores":4,"mem_mb":8192,"agent_kind":"claude","chat_url":"https://x.trycloudflare.com","ready":true}
#
# Prereqs on the host are installed by prepare-proxmox-host.sh.
set -euo pipefail
umask 077

VMID="${1:?usage: hivra-provision-on-host.sh VMID LAST_OCTET [CORES] [MEM_MB] [AGENT_KIND]}"
OCTET="${2:?need LAST_OCTET}"
CORES="${3:-4}"
MEM_MB="${4:-8192}"
AGENT_KIND="${5:-claude}"
CPU_LIMIT="${6:-$CORES}"
# empty: make the computer's place on this host (number, address, blank disk,
# settings) and stop there. Used to bring a stored computer back on a host other
# than the one it left: its disks are then written from the storage box. No
# guest is booted and no installer runs.
PROVISION_MODE="${HIVRA_PROVISION_MODE:-install}"
case "$PROVISION_MODE" in install|empty) ;; *)
  echo "[hivra-prov] unsupported provision mode" >&2
  exit 1
;; esac
case "$AGENT_KIND" in claude|codex|aeon|openclaw|agent-zero|hermes|openbot|nuphos|catalog-app|deepseek-harness|linux-desktop|linux-server) ;; *)
  echo "[hivra-prov] unsupported agent kind" >&2
  exit 1
;; esac

SUBNET_PREFIX="${HIVRA_SUBNET_PREFIX:-10.251.20}"
GW="${HIVRA_GW:-${SUBNET_PREFIX}.1}"
BRIDGE="${HIVRA_BRIDGE:-hivra0}"
IMG="${HIVRA_UBUNTU_IMG:-/var/lib/vz/template/iso/hivra-ubuntu-jammy.img}"
HERMES_IMAGE_SHA256="${HIVRA_HERMES_IMAGE_SHA256:-}"
STANDBY_ACTION="${HIVRA_HERMES_STANDBY_ACTION:-}"
STANDBY_GENERATION="${HIVRA_HERMES_STANDBY_CLAIM_GENERATION:-}"
if [ -z "$STANDBY_ACTION" ] && [ -n "$STANDBY_GENERATION" ]; then STANDBY_ACTION=continue; fi
case "$STANDBY_ACTION" in ''|stage|claim|continue|retire) ;; *) echo "invalid standby action" >&2; exit 1 ;; esac
PREPARED_RUNTIME="${HIVRA_PREPARED_RUNTIME:-}"
PROV_DIR="${HIVRA_PROV_DIR:-/opt/hivra/provisioner}"
STORAGE="${HIVRA_STORAGE:-local-lvm}"
DISK_GB="${HIVRA_DISK_GB:-40}"
ENCRYPTED_WORKSPACE="${HIVRA_ENCRYPTED_WORKSPACE:-0}"
case "$ENCRYPTED_WORKSPACE" in 0|1) ;; *)
  echo "[hivra-prov] invalid HIVRA_ENCRYPTED_WORKSPACE value (expected 0 or 1)" >&2
  exit 1
;; esac
OS_DISK_GB="${HIVRA_OS_DISK_GB:-16}"
[[ "$OS_DISK_GB" =~ ^[0-9]+$ ]] && [ "$OS_DISK_GB" -ge 8 ] && [ "$OS_DISK_GB" -le 256 ] \
  || { echo "[hivra-prov] invalid HIVRA_OS_DISK_GB value" >&2; exit 1; }
if [ "$ENCRYPTED_WORKSPACE" = "1" ] && [ -n "$STANDBY_ACTION" ]; then
  echo "[hivra-prov] encrypted workspace cannot be combined with standby actions" >&2
  exit 1
fi
ACCESSD_DIR="${HIVRA_ACCESSD_DIR:-${PROV_DIR}/accessd}"
LOCKDOWN_LUKS_UUID=""
LOCKDOWN_RECEIPT_JSON=""
LOCKDOWN_GUEST_PUBKEY_SHA256=""
LOCKDOWN_GUEST_PUBKEY_PEM=""
CHAT_PORT="${HIVRA_CHAT_PORT:-8080}"
NAMESERVERS="${HIVRA_NAMESERVERS:-185.12.64.1 185.12.64.2 1.1.1.1 8.8.8.8}"
VM_KEY="${HIVRA_VM_SSH_KEY_PATH:-/etc/hivra/keys/vm-orchestrator}"
IP="${SUBNET_PREFIX}.${OCTET}"
ALLOCATION_LOCK_FD="${HIVRA_ALLOCATION_LOCK_FD:-}"
OPERATION_ID="${HIVRA_OPERATION_ID:-}"
OPERATION_TAG=""
BINDING_TAG="${HIVRA_BINDING_TAG:-}"
SECRET_RESULT_FILE="${HIVRA_SECRET_RESULT_FILE:-/var/lib/hivra/provision-results/${VMID}.secret}"
SECRET_TMP=""
SECRET_ENV_FILE="${HIVRA_SECRET_ENV_FILE:-}"
ALLOCATION_RECEIPT_FILE="/run/hivra-provision/${VMID}.allocated"
GUEST_SSH_IDENTITY_DIR=""
STANDBY_INPUT_OWNED=0
CLOUD_INIT_SNIPPET=""
CLOUD_INIT_SNIPPET_STORAGE="${HIVRA_CLOUD_INIT_SNIPPET_STORAGE:-local}"
CLOUD_INIT_SNIPPET_DIR="${HIVRA_CLOUD_INIT_SNIPPET_DIR:-/var/lib/vz/snippets}"

log() { echo "[hivra-prov] $*" >&2; }
fail() { log "$*"; exit 1; }
notify_provision_callback() {
  local stage="$1"
  [ -n "${HIVRA_CALLBACK_URL:-}" ] && [ -n "${HIVRA_CALLBACK_TOKEN:-}" ]     && [ -n "${HIVRA_CALLBACK_AGENT_ID:-}" ] && [ -n "${OPERATION_ID:-}" ] || return 0
  [[ "${HIVRA_CALLBACK_URL}" == https://* ]] || return 0
  (
    exec 8>&- 9>&- 2>/dev/null || true
    curl -fsS --max-time 3 -X POST "${HIVRA_CALLBACK_URL}"       -H "X-Hivra-Callback-Token: ${HIVRA_CALLBACK_TOKEN}"       -H "Content-Type: application/json"       -d "{\"agentId\":\"${HIVRA_CALLBACK_AGENT_ID}\",\"operationId\":\"${OPERATION_ID}\",\"stage\":\"${stage}\"}"       >/dev/null 2>&1 || true
  ) &
}
launch_stage() {
  local elapsed uptime ignored
  IFS=' ' read -r uptime ignored < /proc/uptime || return 0
  [[ "$uptime" =~ ^[0-9]+[.][0-9]{2}$ ]] || return 0
  elapsed="${uptime/./}"
  if [ -n "${LAUNCH_STAGE_CLOCK:-}" ]; then
    local duration=$((10#$elapsed - 10#$LAUNCH_STAGE_CLOCK))
    if [ "${2:-}" != hermes_only ]; then
      printf 'HIVRA_LAUNCH_STAGE %s %s %d\n' "$OPERATION_ID" "$1" "$duration" >&2
      ! declare -F notify_provision_callback >/dev/null 2>&1 || notify_provision_callback "$1"
    fi
    if [ "$AGENT_KIND" = hermes ]; then
      printf 'HIVRA_HERMES_STAGE %s %d\n' "$1" "$duration" >&2
    fi
  fi
  LAUNCH_STAGE_CLOCK="$elapsed"
}

[[ "$VMID" =~ ^[0-9]+$ ]] && [ "$VMID" -ge 100 ] || fail "invalid VMID"
[[ "$OCTET" =~ ^[0-9]+$ ]] && [ "$OCTET" -ge 2 ] && [ "$OCTET" -le 254 ] || fail "invalid IP octet"
[[ "$CORES" =~ ^[0-9]+$ ]] && [ "$CORES" -ge 1 ] && [ "$CORES" -le 256 ] || fail "invalid vCPU count"
[[ "$CPU_LIMIT" =~ ^[0-9]+([.][0-9]+)?$ ]] || fail "invalid CPU limit"
[[ "$MEM_MB" =~ ^[0-9]+$ ]] && [ "$MEM_MB" -ge 512 ] || fail "invalid memory size"
[[ "$DISK_GB" =~ ^[0-9]+$ ]] && [ "$DISK_GB" -ge 8 ] || fail "invalid disk size"
UUID_PATTERN='^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
case "$STANDBY_ACTION" in
  stage|retire)
    [ -z "$OPERATION_ID$BINDING_TAG" ] || fail "standby maintenance does not accept a tenant binding" ;;
  *)
    [[ "$OPERATION_ID" =~ $UUID_PATTERN ]] || fail "HIVRA_OPERATION_ID must be a lowercase UUID"
    OPERATION_TAG="hivra-op-${OPERATION_ID//-/}"
    [[ "$BINDING_TAG" =~ ^hivra-bind-[0-9a-f]{32}$ ]] || fail "HIVRA_BINDING_TAG must be an exact Hivra binding tag" ;;
esac
[[ "$SECRET_RESULT_FILE" =~ ^/var/lib/hivra/provision-results/${VMID}\.secret$ ]] \
  || fail "invalid secret result path"
if [ -z "$STANDBY_ACTION" ]; then
  [ ! -e "/etc/pve/qemu-server/${VMID}.conf" ] || fail "refusing to overwrite existing VMID $VMID"
  qm status "$VMID" >/dev/null 2>&1 && fail "refusing to overwrite existing VMID $VMID"
fi

[ -d "$PROV_DIR" ] || { echo "provisioner dir $PROV_DIR missing" >&2; exit 1; }
[ -f "$PROV_DIR/hivra-install-agent.py" ] || fail "shared guest launch entrypoint is missing"
[ -f "$VM_KEY" ] || { echo "VM ssh key $VM_KEY missing" >&2; exit 1; }
command -v timeout >/dev/null 2>&1 || fail "timeout is required for bounded guest boot checks"
command -v python3 >/dev/null 2>&1 || fail "python3 is required for the guest launch document"
[ "$CLOUD_INIT_SNIPPET_STORAGE" = "local" ] || fail "unsupported cloud-init snippet storage"
[ "$CLOUD_INIT_SNIPPET_DIR" = "/var/lib/vz/snippets" ] || fail "unsupported cloud-init snippet directory"
[ -r /proc/uptime ] || fail "Linux monotonic uptime is required for guest boot checks"
launch_stage validation_start

if [ -n "$STANDBY_ACTION" ]; then
  case "$STANDBY_ACTION" in
    stage|claim|retire)
      [ -z "$SECRET_ENV_FILE${HIVRA_MODEL_KEY:-}${HIVRA_TUNNEL_TOKEN:-}${HIVRA_TUNNEL_URL:-}${HIVRA_ACTIVITY_TELEMETRY:-}${HIVRA_COMPUTER_ID:-}" ] \
        || fail "standby maintenance and claim do not accept tenant launch credentials" ;;
    continue)
      [ -n "$SECRET_ENV_FILE" ] || fail "standby continuation requires the standard secret file" ;;
  esac
  source "$PROV_DIR/hivra-hermes-standby.sh"
  standby_init
  standby_lock
fi

if [ -n "$PREPARED_RUNTIME" ]; then
  case "$PROVISION_MODE:$AGENT_KIND:$PREPARED_RUNTIME:${HIVRA_WANT_BROWSER:-0}:$HERMES_IMAGE_SHA256" in
    install:agent-zero:agent-zero:0:|install:claude:bux-dependencies:0:|install:codex:bux-dependencies:0:|install:catalog-app:universal-base:0:|install:openbot:universal-base:0:|install:nuphos:universal-base:0:|install:hermes:universal-base:0:|install:claude:universal-base:0:|install:codex:universal-base:0:|install:openclaw:universal-base:0:|install:agent-zero:universal-base:0:|install:aeon:universal-base:0:) ;;
    *) fail "invalid prepared runtime selection" ;;
  esac
fi
if [ -n "$HERMES_IMAGE_SHA256" ] && [[ "${STANDBY_ACTION:-}" != @(claim|continue|retire) ]]; then
  [ "$PROVISION_MODE" = install ] && [ "$AGENT_KIND" = hermes ] \
    && [ "$PROV_DIR" = /root/hivra-provisioner-canary ] \
    && [[ "$HERMES_IMAGE_SHA256" =~ ^[0-9a-f]{64}$ ]] \
    || fail "invalid baked Hermes image selection"
  IMG="/var/lib/vz/template/iso/hivra-hermes-${HERMES_IMAGE_SHA256}.qcow2"
  [ -f "$IMG" ] && [ ! -L "$IMG" ] \
    && [ "$(stat -c '%u:%g:%a:%h' -- "$IMG")" = "0:0:444:1" ] \
    || fail "baked Hermes image is missing or not a read-only root-owned host file"
  printf '%s  %s\n' "$HERMES_IMAGE_SHA256" "$IMG" | sha256sum --check --status \
    || fail "baked Hermes image digest mismatch"
  qemu-img info --output=json "$IMG" | python3 -I -B -c '
import json, sys
data = json.load(sys.stdin)
sys.exit(0 if data.get("format") == "qcow2"
         and not any(key in data for key in ("backing-filename", "full-backing-filename"))
         and not data.get("format-specific", {}).get("data", {}).get("data-file")
         and 0 < data.get("virtual-size", 0) <= int(sys.argv[1]) * 1024**3 else 1)
' "$DISK_GB" || fail "baked Hermes image is not a standalone qcow2 within the disk envelope"
fi
if [[ "${STANDBY_ACTION:-}" != @(claim|continue|retire) ]]; then
  [ -f "$IMG" ] || { echo "ubuntu image $IMG missing" >&2; exit 1; }
fi
launch_stage image_verified

# Cloud-init authorized keys: the VM-orchestrator pub (host->guest) plus any
# optional operator key configured explicitly for direct access. The guest
# must authorize a key the HOST holds privately so we can drive it below.
CIKEYS="$(mktemp "/run/hivra-ci-keys-${VMID}.XXXXXX.pub")"
CREATED=0
release_allocation_lock() {
  if [ "$ALLOCATION_LOCK_FD" = "8" ]; then
    flock -u 8 2>/dev/null || true
    exec 8>&-
    ALLOCATION_LOCK_FD=""
  fi
}
set_guest_ssh_identity() {
  local host_key="$1"
  if [ -z "$GUEST_SSH_IDENTITY_DIR" ]; then
    GUEST_SSH_IDENTITY_DIR="$(mktemp -d "/run/hivra-guest-ssh-identity.${VMID}.XXXXXXXX")"
  fi
  GUEST_SSH_KNOWN_HOSTS="$GUEST_SSH_IDENTITY_DIR/known_hosts"
  GUEST_SSH_HOST_ALIAS="hivra-vmid-$VMID"
  printf '%s %s\n' "$GUEST_SSH_HOST_ALIAS" "$host_key" > "$GUEST_SSH_KNOWN_HOSTS"
  chmod 0600 "$GUEST_SSH_KNOWN_HOSTS"
}
write_allocation_receipt() {
  local receipt_tmp
  install -d -m 0755 /run/hivra-provision
  receipt_tmp="$(mktemp "${ALLOCATION_RECEIPT_FILE}.XXXXXXXX")"
  printf 'operation_id=%s\nbinding_tag=%s\nvmid=%s\n' "$OPERATION_ID" "$BINDING_TAG" "$VMID" > "$receipt_tmp"
  mv -fT -- "$receipt_tmp" "$ALLOCATION_RECEIPT_FILE"
}
vm_owned_by_operation() {
  local tags
  tags="$(qm config "$VMID" 2>/dev/null | sed -n 's/^tags:[[:space:]]*//p')" || return 1
  printf '%s\n' "$tags" | tr ';' '\n' | grep -Fxq "$OPERATION_TAG" \
    && printf '%s\n' "$tags" | tr ';' '\n' | grep -Fxq "$BINDING_TAG"
}
cleanup() {
  local status=$? cleanup_failed=0 volume_list=""
  rm -f -- "$CIKEYS"
  [ -z "$SECRET_TMP" ] || rm -f -- "$SECRET_TMP"
  if [ -n "$SECRET_ENV_FILE" ] && { [ "$STANDBY_ACTION" != continue ] || [ "$STANDBY_INPUT_OWNED" = 1 ]; }; then
    rm -f -- "$SECRET_ENV_FILE"
  fi
  case "${GUEST_SSH_IDENTITY_DIR:-}" in
    /run/hivra-guest-ssh-identity."${VMID}".*) rm -rf -- "$GUEST_SSH_IDENTITY_DIR" ;;
    "") ;;
    *) cleanup_failed=1; log "cleanup refused unexpected guest SSH identity path" ;;
  esac
  case "${CLOUD_INIT_SNIPPET:-}" in
    /var/lib/vz/snippets/hivra-qga-"${VMID}"-"${OPERATION_ID}".yaml) rm -f -- "$CLOUD_INIT_SNIPPET" ;;
    "") ;;
    *) cleanup_failed=1; log "cleanup refused unexpected cloud-init snippet path" ;;
  esac
  if [[ "${HIVRA_PID_FILE:-}" =~ ^/run/hivra-provision/[0-9]+\.pid$ ]]; then
    rm -f -- "$HIVRA_PID_FILE"
  fi
  if [ "$CREATED" = "1" ]; then
    log "provisioning failed; removing newly-created VM $VMID with verification"
    if qm status "$VMID" >/dev/null 2>&1; then
      if ! vm_owned_by_operation; then
        cleanup_failed=1
        log "cleanup refused: VMID $VMID lacks this operation's ownership tags"
      else
      for _ in 1 2 3; do
        qm status "$VMID" >/dev/null 2>&1 || break
        vm_owned_by_operation || break
        qm stop "$VMID" --timeout 30 >/dev/null 2>&1 || true
        qm destroy "$VMID" --purge 1 --destroy-unreferenced-disks 1 >/dev/null 2>&1 || true
        sleep 1
      done
      fi
    fi
    if qm status "$VMID" >/dev/null 2>&1; then
      cleanup_failed=1
      log "cleanup verification failed: VMID $VMID still exists"
    fi
    if volume_list="$(pvesm list "$STORAGE" 2>/dev/null)"; then
      if printf '%s\n' "$volume_list" | grep -Eq "vm-${VMID}-"; then
        cleanup_failed=1
        log "cleanup verification failed: VMID $VMID still has volumes on $STORAGE"
      fi
    else
      cleanup_failed=1
      log "cleanup verification failed: could not inspect storage $STORAGE"
    fi
  fi
  # Keep FD8 through ownership checks, destroy retries, and absence/storage
  # verification. Releasing it earlier would let a concurrent allocator reuse
  # this VMID while cleanup was still deciding what it owned.
  [ "$STANDBY_ACTION" = claim ] || release_allocation_lock
  if [ "$status" -ne 0 ]; then
    if [ -n "$STANDBY_ACTION" ]; then
      log "standby $STANDBY_ACTION failed; no replacement attempted; inspect the exact slot and claim"
      return
    fi
    rm -f -- "$ALLOCATION_RECEIPT_FILE"
    rm -f -- "$SECRET_RESULT_FILE"
    if [ "$cleanup_failed" = "1" ]; then
      printf '{"vmid":%s,"ip":"%s","agent_kind":"%s","ready":false,"error":"provisioning failed and cleanup could not be verified; inspect the host log"}\n' \
        "$VMID" "$IP" "$AGENT_KIND"
    else
      printf '{"vmid":%s,"ip":"%s","agent_kind":"%s","ready":false,"error":"provisioning failed; cleanup verified; inspect the host log"}\n' \
        "$VMID" "$IP" "$AGENT_KIND"
    fi
    notify_provision_callback "failed"
  fi
}
trap cleanup EXIT
case "$STANDBY_ACTION" in
  retire) standby_retire; exit 0 ;;
  claim) standby_claim; exit 0 ;;
  stage) standby_stage_reserve ;;
  continue) standby_continue; STANDBY_INPUT_OWNED=1; launch_stage standby_guest_attested ;;
esac
if [[ "$STANDBY_ACTION" != stage ]]; then
if [ -n "$SECRET_ENV_FILE" ]; then
  [[ "$SECRET_ENV_FILE" =~ ^/run/hivra-provision/${VMID}\.env$ ]] \
    || fail "invalid secret input path"
  [ -f "$SECRET_ENV_FILE" ] && [ ! -L "$SECRET_ENV_FILE" ] || fail "secret input file is missing or not regular"
  [ "$(stat -c '%a:%U:%G' "$SECRET_ENV_FILE" 2>/dev/null)" = "600:root:root" ] \
    || fail "secret input file has unsafe ownership or mode"
  read_secret_b64() {
    local key="$1" line encoded
    line="$(grep -m1 -E "^${key}=" "$SECRET_ENV_FILE" 2>/dev/null)" \
      || fail "secret input is missing $key"
    encoded="${line#*=}"
    [[ "$encoded" =~ ^[A-Za-z0-9+/]*={0,2}$ ]] || fail "secret input contains invalid base64"
    printf '%s' "$encoded" | base64 -d || fail "secret input could not be decoded"
  }
  # Dashboards that predate agent-run reporting never write this key; its
  # absence means "no credential", not a malformed handoff.
  read_optional_secret_b64() {
    grep -q -m1 -E "^$1=" "$SECRET_ENV_FILE" 2>/dev/null || return 0
    read_secret_b64 "$1"
  }
  # Raw base64 reader (no base64 -d) for binary secrets like the 512-bit LUKS2 DEK
  # so NUL/LF bytes are never stripped by bash command substitution.
  read_optional_raw_b64() {
    local key="$1" line encoded
    line="$(grep -m1 -E "^${key}=" "$SECRET_ENV_FILE" 2>/dev/null)" || return 0
    encoded="${line#*=}"
    [[ "$encoded" =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || fail "secret input $key contains invalid base64"
    printf '%s' "$encoded"
  }
  HIVRA_TUNNEL_TOKEN="$(read_secret_b64 HIVRA_TUNNEL_TOKEN_B64)"
  HIVRA_TUNNEL_URL="$(read_secret_b64 HIVRA_TUNNEL_URL_B64)"
  HIVRA_MODEL_KEY="$(read_secret_b64 HIVRA_MODEL_KEY_B64)"
  HIVRA_MODEL_BASE_URL="$(read_secret_b64 HIVRA_MODEL_BASE_URL_B64)"
  HIVRA_HERMES_MODEL="$(read_secret_b64 HIVRA_HERMES_MODEL_B64)"
  HIVRA_ACTIVITY_TELEMETRY="$(read_optional_secret_b64 HIVRA_ACTIVITY_TELEMETRY_B64)"
  HIVRA_CATALOG_APP="$(read_optional_secret_b64 HIVRA_CATALOG_APP_B64)"
  HIVRA_CALLBACK_URL="$(read_optional_secret_b64 HIVRA_CALLBACK_URL_B64)"
  HIVRA_CALLBACK_TOKEN="$(read_optional_secret_b64 HIVRA_CALLBACK_TOKEN_B64)"
  HIVRA_CALLBACK_AGENT_ID="$(read_optional_secret_b64 HIVRA_CALLBACK_AGENT_ID_B64)"
  HIVRA_WORKSPACE_DEK_B64="$(read_optional_raw_b64 HIVRA_WORKSPACE_DEK_B64)"
  HIVRA_LOCKDOWN_CP_PUBKEY="$(read_optional_secret_b64 HIVRA_LOCKDOWN_CP_PUBKEY_B64)"
  HIVRA_LOCKDOWN_OWNER_PUBKEY="$(read_optional_secret_b64 HIVRA_LOCKDOWN_OWNER_PUBKEY_B64)"
  HIVRA_LOCKDOWN_TENANT_ID="$(read_optional_secret_b64 HIVRA_LOCKDOWN_TENANT_ID_B64)"
  HIVRA_LOCKDOWN_INSTANCE_ID="$(read_optional_secret_b64 HIVRA_LOCKDOWN_INSTANCE_ID_B64)"
  rm -f -- "$SECRET_ENV_FILE"
  SECRET_ENV_FILE=""
else
  HIVRA_TUNNEL_TOKEN="${HIVRA_TUNNEL_TOKEN:-}"
  HIVRA_TUNNEL_URL="${HIVRA_TUNNEL_URL:-}"
  HIVRA_MODEL_KEY="${HIVRA_MODEL_KEY:-}"
  HIVRA_MODEL_BASE_URL="${HIVRA_MODEL_BASE_URL:-}"
  HIVRA_HERMES_MODEL="${HIVRA_HERMES_MODEL:-}"
  HIVRA_ACTIVITY_TELEMETRY="${HIVRA_ACTIVITY_TELEMETRY:-}"
  HIVRA_CATALOG_APP="${HIVRA_CATALOG_APP:-}"
  HIVRA_CALLBACK_URL="${HIVRA_CALLBACK_URL:-}"
  HIVRA_CALLBACK_TOKEN="${HIVRA_CALLBACK_TOKEN:-}"
  HIVRA_CALLBACK_AGENT_ID="${HIVRA_CALLBACK_AGENT_ID:-}"
  HIVRA_WORKSPACE_DEK_B64="${HIVRA_WORKSPACE_DEK_B64:-}"
  HIVRA_LOCKDOWN_CP_PUBKEY="${HIVRA_LOCKDOWN_CP_PUBKEY:-}"
  HIVRA_LOCKDOWN_OWNER_PUBKEY="${HIVRA_LOCKDOWN_OWNER_PUBKEY:-}"
  HIVRA_LOCKDOWN_TENANT_ID="${HIVRA_LOCKDOWN_TENANT_ID:-}"
  HIVRA_LOCKDOWN_INSTANCE_ID="${HIVRA_LOCKDOWN_INSTANCE_ID:-}"
fi
# The reporter credential, catalog app spec, callback token, and workspace DEK
# never leak to child processes of this script.
export -n HIVRA_ACTIVITY_TELEMETRY HIVRA_CATALOG_APP HIVRA_CALLBACK_URL HIVRA_CALLBACK_TOKEN HIVRA_CALLBACK_AGENT_ID HIVRA_WORKSPACE_DEK_B64 HIVRA_LOCKDOWN_CP_PUBKEY HIVRA_LOCKDOWN_OWNER_PUBKEY
if [ "$ENCRYPTED_WORKSPACE" = "1" ] && [ "$PROVISION_MODE" = install ]; then
  HIVRA_LOCKDOWN_INSTANCE_ID="${HIVRA_LOCKDOWN_INSTANCE_ID:-${HIVRA_COMPUTER_ID:-$OPERATION_ID}}"
  [[ "$HIVRA_LOCKDOWN_INSTANCE_ID" =~ $UUID_PATTERN ]] || fail "encrypted workspace requires a lowercase UUID instance id"
  [ -n "${HIVRA_WORKSPACE_DEK_B64:-}" ] || fail "encrypted workspace requires HIVRA_WORKSPACE_DEK_B64"
  [ -n "${HIVRA_LOCKDOWN_CP_PUBKEY:-}" ] || fail "encrypted workspace requires HIVRA_LOCKDOWN_CP_PUBKEY"
  [ -n "${HIVRA_LOCKDOWN_TENANT_ID:-}" ] || fail "encrypted workspace requires HIVRA_LOCKDOWN_TENANT_ID"
  for asset in hivra-accessd.mjs hivra-accessd.service hivra-proxmox-lockdown.py; do
    [ -f "${ACCESSD_DIR}/${asset}" ] && [ ! -L "${ACCESSD_DIR}/${asset}" ] \
      || fail "encrypted workspace asset ${asset} missing in ${ACCESSD_DIR}"
  done
  ACCESSD_SHA256="$(sha256sum "${ACCESSD_DIR}/hivra-accessd.mjs" | awk '{print $1}')"
  ACCESSD_SERVICE_SHA256="$(sha256sum "${ACCESSD_DIR}/hivra-accessd.service" | awk '{print $1}')"
  if [ -n "${HIVRA_EXPECTED_ACCESSD_SHA256:-}" ] && [ "$ACCESSD_SHA256" != "$HIVRA_EXPECTED_ACCESSD_SHA256" ]; then
    fail "hivra-accessd.mjs digest mismatch"
  fi
fi
HIVRA_COMPUTER_ID="${HIVRA_COMPUTER_ID:-}"
HIVRA_CONTROL_ORIGIN="${HIVRA_CONTROL_ORIGIN:-}"
validate_named_tunnel_input() {
  if [ -n "${HIVRA_TUNNEL_TOKEN:-}" ] || [ -n "${HIVRA_TUNNEL_URL:-}" ]; then
    [[ "${HIVRA_TUNNEL_URL:-}" == https://* ]] || fail "named tunnel URL must use HTTPS"
    [[ "${HIVRA_TUNNEL_TOKEN:-}" =~ ^[A-Za-z0-9._=-]+$ ]] || fail "named tunnel token has an invalid format"
  fi
}
validate_named_tunnel_input
validate_linux_desktop_input() {
  # linux-server is the same computer shape without the desktop: it keeps the
  # named tunnel, computer UUID and control origin of the Linux Desktop launch.
  # An empty computer takes no launch input: it is filled from the storage box.
  [ "${PROVISION_MODE:-install}" != empty ] || return 0
  [ "$AGENT_KIND" = "linux-desktop" ] || [ "$AGENT_KIND" = "linux-server" ] || return 0
  [ -n "${HIVRA_TUNNEL_TOKEN:-}" ] && [ -n "${HIVRA_TUNNEL_URL:-}" ] \
    || fail "Linux Desktop requires pre-journaled named HTTPS access"
  [ -z "${HIVRA_WANT_BROWSER:-}" ] \
    || fail "Linux Desktop does not accept the agent browser option"
  [ -z "$HIVRA_MODEL_KEY" ] && [ -z "$HIVRA_MODEL_BASE_URL" ] && [ -z "$HIVRA_HERMES_MODEL" ] \
    || fail "Linux Desktop does not accept agent model settings"
  [[ "$HIVRA_COMPUTER_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] \
    || fail "Linux Desktop requires a lowercase computer UUID"
  if ! printf '%s\0%s\0' "$HIVRA_CONTROL_ORIGIN" "$HIVRA_TUNNEL_URL" | python3 -I -B -c '
import re, sys
values = sys.stdin.buffer.read(1025).decode("ascii").split("\0")
if len(values) != 3 or values[-1] != "": raise SystemExit(1)
for value in values[:2]:
    if len(value) > 261 or not value.startswith("https://"): raise SystemExit(1)
    host = value[8:]
    if "." not in host or not re.fullmatch(r"[a-z0-9.-]+", host): raise SystemExit(1)
    if any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in host.split(".")): raise SystemExit(1)
'; then
    fail "Linux Desktop origins must be canonical HTTPS origins"
  fi
}
validate_linux_desktop_input
if [ "$PROVISION_MODE" != empty ] && [ "$AGENT_KIND" = "deepseek-harness" ] && { [ -z "${HIVRA_TUNNEL_TOKEN:-}" ] || [ -z "${HIVRA_TUNNEL_URL:-}" ]; }; then
  fail "DeepSeek Harness requires pre-journaled named HTTPS access"
fi
if [ "$STANDBY_ACTION" = continue ]; then
  [ -n "$HIVRA_TUNNEL_TOKEN" ] && [ -n "$HIVRA_TUNNEL_URL" ] || fail "standby continuation requires a named tunnel"
fi
fi

if [ "$STANDBY_ACTION" != continue ]; then
install -m 0600 "${VM_KEY}.pub" "$CIKEYS"
if [ "$ENCRYPTED_WORKSPACE" != "1" ] && [ "$STANDBY_ACTION" != stage ] && [ -n "${HIVRA_OPERATOR_PUBLIC_KEY_PATH:-}" ] && [ -f "${HIVRA_OPERATOR_PUBLIC_KEY_PATH}" ]; then
  cat "${HIVRA_OPERATOR_PUBLIC_KEY_PATH}" >> "$CIKEYS"
fi

# Stock Ubuntu uses VMID-owned vendor data for QGA. Use runcmd, not Ubuntu's
# cloud-init package module, which also refreshes unused snaps.
if [ "$PROVISION_MODE" = install ] && [ -z "$HERMES_IMAGE_SHA256" ]; then
install -d -o root -g root -m 0700 "$CLOUD_INIT_SNIPPET_DIR"
CLOUD_INIT_SNIPPET="$CLOUD_INIT_SNIPPET_DIR/hivra-qga-${VMID}-${OPERATION_ID}.yaml"
( set -o noclobber
  cat > "$CLOUD_INIT_SNIPPET" <<'HIVRA_QGA_VENDOR_DATA'
#cloud-config
runcmd:
  - |
    set -eu
    if [ ! -x /usr/sbin/qemu-ga ] || [ "$(dpkg-query -W -f='${db:Status-Status}' qemu-guest-agent 2>/dev/null)" != installed ]; then
      export DEBIAN_FRONTEND=noninteractive
      qga_fetch() {
        update_limit="$1" download_limit="$2"
        shift 2
        timeout -k 5 "$update_limit" apt-get "$@" -o Acquire::Retries=0 \
          -o Acquire::http::Timeout=12 -o Acquire::https::Timeout=12 \
          -o APT::Update::Error-Mode=any -o Acquire::Languages=none \
          -o Acquire::IndexTargets::deb::CNF::DefaultEnabled=false \
          -o Acquire::IndexTargets::deb::DEP-11::DefaultEnabled=false update &&
        timeout -k 5 "$download_limit" apt-get "$@" -o Acquire::Retries=0 \
          -o Acquire::http::Timeout=12 -o Acquire::https::Timeout=12 \
          install --download-only -y --no-install-recommends qemu-guest-agent
      }
      set --
      qga_apt_dir=
      if ! qga_fetch 65 45; then
        . /etc/os-release
        [ "${ID:-}" = ubuntu ] && [ "${VERSION_CODENAME:-}" = jammy ] &&
          [ "$(dpkg --print-architecture)" = amd64 ] || exit 1
        echo 'HIVRA_QGA_BOOTSTRAP source=ubuntu_https_mirror'
        qga_apt_dir="$(mktemp -d /tmp/hivra-qga-apt.XXXXXXXX)"
        trap 'rm -rf -- "$qga_apt_dir"; if [ -n "${qga_new_sources:-}" ]; then rm -f -- "$qga_new_sources"; fi' EXIT
        chmod 0755 "$qga_apt_dir"
        mkdir -m 0755 "$qga_apt_dir/lists"
        for suite in jammy jammy-updates jammy-security; do
          echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://mirrors.mit.edu/ubuntu $suite main universe"
        done > "$qga_apt_dir/sources.list"
        set -- -o "Dir::Etc::sourcelist=$qga_apt_dir/sources.list" -o Dir::Etc::sourceparts=- \
          -o "Dir::State::lists=$qga_apt_dir/lists" -o Acquire::AllowInsecureRepositories=false \
          -o Acquire::AllowDowngradeToInsecureRepositories=false -o APT::Get::AllowUnauthenticated=false
        qga_fetch 120 75 "$@"
      fi
      apt-get "$@" -o DPkg::Lock::Timeout=30 install --no-download -y --no-install-recommends qemu-guest-agent
      qga_sources=/etc/apt/sources.list
      if [ -n "$qga_apt_dir" ] && [ -f "$qga_sources" ] && [ ! -L "$qga_sources" ] &&
        [ "$(stat -c %u -- "$qga_sources")" = "$(id -u)" ]; then
        qga_new_sources="$(mktemp "${qga_sources}.hivra.XXXXXXXX")"
        sed -E 's@^([[:blank:]]*deb(-src)?[[:blank:]]+)https?://(archive|security)\.ubuntu\.com/ubuntu/?([[:blank:]])@\1[signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://mirrors.mit.edu/ubuntu\4@' \
          "$qga_sources" > "$qga_new_sources"
        if ! cmp -s -- "$qga_sources" "$qga_new_sources"; then
          chmod --reference="$qga_sources" "$qga_new_sources"
          chown --reference="$qga_sources" "$qga_new_sources"
          mv -T -- "$qga_new_sources" "$qga_sources"
        fi
      fi
    fi
    systemctl enable --now qemu-guest-agent.service
HIVRA_QGA_VENDOR_DATA
) 2>/dev/null || fail "could not create operation-scoped QEMU Guest Agent vendor data"
chmod 0600 "$CLOUD_INIT_SNIPPET"
fi

log "creating VM $VMID (${CORES} vCPU / ${MEM_MB} MB) at $IP"
TAGS="${BINDING_TAG};${OPERATION_TAG}"
CREATE_OPTIONS=()
if [ "$STANDBY_ACTION" = stage ]; then
  TAGS="$STANDBY_TAG"
  CREATE_OPTIONS=(--description "$STANDBY_DESCRIPTION" --ipconfig0 "ip=${IP}/24,gw=${GW}" --onboot 0 --balloon 0)
fi
# Verified LVM-thin linked-clone fast path: when an operator has registered a
# root-owned base template VMID for this exact image filename on the same
# storage, qm clone --full 0 creates the VM disk in ~1-2s instead of ~20-30s
# raw import-from. Falls back seamlessly to qm create + import-from otherwise.
CLONED_FROM_TEMPLATE=0
BASE_TEMPLATE_FILE="/var/lib/hivra/base-templates/$(basename "$IMG").vmid"
if [ -z "$STANDBY_ACTION" ] && [ "$PROVISION_MODE" = install ]   && [ -f "$BASE_TEMPLATE_FILE" ] && [ ! -L "$BASE_TEMPLATE_FILE" ]   && [ "$(stat -c '%u:%g' -- "$BASE_TEMPLATE_FILE" 2>/dev/null)" = "0:0" ]; then
  BASE_TEMPLATE_VMID="$(tr -d '[:space:]' < "$BASE_TEMPLATE_FILE" 2>/dev/null || true)"
  if [[ "$BASE_TEMPLATE_VMID" =~ ^[0-9]+$ ]] && [ "$BASE_TEMPLATE_VMID" -ge 100 ]; then
    TEMPLATE_CFG="$(qm config "$BASE_TEMPLATE_VMID" 2>/dev/null || true)"
    if printf '%s\n' "$TEMPLATE_CFG" | grep -Eq '^template:[[:space:]]*1$'       && printf '%s\n' "$TEMPLATE_CFG" | grep -Eq "^scsi0:[[:space:]]*${STORAGE}:"; then
      launch_stage disk_clone_start
      if qm clone "$BASE_TEMPLATE_VMID" "$VMID" --name "hivra-cc-${VMID}" --full 0 >/dev/null 2>&1; then
        CLONED_FROM_TEMPLATE=1
      fi
    fi
  fi
fi
if [ "$CLONED_FROM_TEMPLATE" = "1" ]; then
  CICUSTOM_ARGS=()
  if [ -n "$CLOUD_INIT_SNIPPET" ]; then
    CICUSTOM_ARGS=(--cicustom "vendor=${CLOUD_INIT_SNIPPET_STORAGE}:snippets/$(basename "$CLOUD_INIT_SNIPPET")")
  fi
  qm set "$VMID" --tags "$TAGS" --memory "$MEM_MB" --cores "$CORES" --cpu host     --cpulimit "$CPU_LIMIT" --net0 "virtio,bridge=${BRIDGE}"     --ipconfig0 "ip=${IP}/24,gw=${GW}" --ide2 "${STORAGE}:cloudinit"     --boot order=scsi0 --ciuser ubuntu --sshkeys "$CIKEYS"     --nameserver "$NAMESERVERS" --agent enabled=1 ${CICUSTOM_ARGS[@]+"${CICUSTOM_ARGS[@]}"} >/dev/null
  CREATED=1
  write_allocation_receipt
  if [ "$ENCRYPTED_WORKSPACE" = "1" ]; then
    # Keep scsi0 at the fixed template OS size and attach a dedicated scsi1
    # volume for per-instance LUKS2 customer workspace encryption.
    qm set "$VMID" --scsi1 "${STORAGE}:${DISK_GB},discard=on,ssd=1" >/dev/null
    if [ "$AGENT_KIND" != "linux-desktop" ]; then
      qm set "$VMID" --delete serial0 --vga none >/dev/null 2>&1 || qm set "$VMID" --vga none >/dev/null
    fi
  else
    qm disk resize "$VMID" scsi0 "${DISK_GB}G" >/dev/null
  fi
  launch_stage disk_cloned
else
CONSOLE_ARGS=(--serial0 socket --vga serial0)
if [ "$ENCRYPTED_WORKSPACE" = "1" ] && [ "$AGENT_KIND" != "linux-desktop" ]; then
  CONSOLE_ARGS=(--vga none)
fi
qm create "$VMID" --name "hivra-cc-${VMID}" --memory "$MEM_MB" --cores "$CORES" --cpu host \
  --cpulimit "$CPU_LIMIT" \
  --tags "$TAGS" "${CREATE_OPTIONS[@]}" \
  --net0 "virtio,bridge=${BRIDGE}" --scsihw virtio-scsi-single "${CONSOLE_ARGS[@]}" \
  --ostype l26 --agent enabled=1 >/dev/null
# This receipt is emitted only after atomic VM creation stamped both ownership
# tags. The dashboard never persists or rolls back a VMID merely observed in a
# stale inventory snapshot; it waits for this exact operation/binding proof.
if [ "$STANDBY_ACTION" != stage ]; then
  CREATED=1
  write_allocation_receipt
fi
if [ "$PROVISION_MODE" = empty ]; then
  # A blank disk of the asked size; the storage box fills it. The guest already
  # carries its agent and guest agent, so no vendor data is attached.
  if [ "$ENCRYPTED_WORKSPACE" = "1" ]; then
    qm set "$VMID" --scsi0 "${STORAGE}:${OS_DISK_GB},discard=on,ssd=1" >/dev/null
    qm set "$VMID" --scsi1 "${STORAGE}:${DISK_GB},discard=on,ssd=1" >/dev/null
  else
    qm set "$VMID" --scsi0 "${STORAGE}:${DISK_GB},discard=on,ssd=1" >/dev/null
  fi
  qm set "$VMID" --ide2 "${STORAGE}:cloudinit" >/dev/null
  qm set "$VMID" --ciupgrade 0 >/dev/null 2>&1 || true
  qm set "$VMID" --boot order=scsi0 --ciuser ubuntu --sshkeys "$CIKEYS" >/dev/null
  qm set "$VMID" --ipconfig0 "ip=${IP}/24,gw=${GW}" >/dev/null
  qm set "$VMID" --nameserver "$NAMESERVERS" >/dev/null
  # The stored mark goes down before the lock is released: a computer whose disk
  # is blank must never read as bootable. Bringing it back swaps it for the cold mark.
  install -d -m 0755 /var/lib/hivra-sleep
  STORED_MARK_TMP="/var/lib/hivra-sleep/stored-${VMID}.tmp.$$"
  printf '%s\n' "$BINDING_TAG" > "$STORED_MARK_TMP"
  mv "$STORED_MARK_TMP" "/var/lib/hivra-sleep/stored-${VMID}"
  rm -f -- "/var/lib/hivra-sleep/cold-${VMID}"
  release_allocation_lock
  log "done: vmid=$VMID ip=$IP kind=$AGENT_KIND mode=empty"
  if [ "$ENCRYPTED_WORKSPACE" = "1" ]; then
    printf '{"vmid":%s,"ip":"%s","cores":%s,"mem_mb":%s,"agent_kind":"%s","disk_gb":%s,"encrypted_workspace":true,"empty":true,"ready":false}\n' \
      "$VMID" "$IP" "$CORES" "$MEM_MB" "$AGENT_KIND" "$DISK_GB"
  else
    printf '{"vmid":%s,"ip":"%s","cores":%s,"mem_mb":%s,"agent_kind":"%s","disk_gb":%s,"empty":true,"ready":false}\n' \
      "$VMID" "$IP" "$CORES" "$MEM_MB" "$AGENT_KIND" "$DISK_GB"
  fi
  CREATED=0
  exit 0
fi
launch_stage disk_import_start
qm set "$VMID" --scsi0 "${STORAGE}:0,import-from=${IMG},discard=on,ssd=1" >/dev/null
launch_stage disk_imported
if [ "$ENCRYPTED_WORKSPACE" = "1" ]; then
  qm disk resize "$VMID" scsi0 "${OS_DISK_GB}G" >/dev/null
  qm set "$VMID" --scsi1 "${STORAGE}:${DISK_GB},discard=on,ssd=1" >/dev/null
else
  qm disk resize "$VMID" scsi0 "${DISK_GB}G" >/dev/null
fi
CICUSTOM_ARGS=()
if [ -n "$CLOUD_INIT_SNIPPET" ]; then
  CICUSTOM_ARGS=(--cicustom "vendor=${CLOUD_INIT_SNIPPET_STORAGE}:snippets/$(basename "$CLOUD_INIT_SNIPPET")")
fi
# Collapse all cloud-init/network options into one qm set call (~8-12s saved
# over 6 sequential qm invocations); keep --ipconfig0 first for contract checks.
qm set "$VMID" --ipconfig0 "ip=${IP}/24,gw=${GW}" --ide2 "${STORAGE}:cloudinit"   --boot order=scsi0 --ciuser ubuntu --sshkeys "$CIKEYS"   --nameserver "$NAMESERVERS" ${CICUSTOM_ARGS[@]+"${CICUSTOM_ARGS[@]}"} >/dev/null
fi
# Disable the first-boot apt/snap upgrade, not daily unattended security
# updates. Older Proxmox releases don't recognize ciupgrade.
qm set "$VMID" --ciupgrade 0 >/dev/null 2>&1 || true
# qm forks a long-lived kvm child; without 8>&- and 9>&- it would inherit the
# allocation-lock fds and pin the lock open for the whole VM lifetime.
qm start "$VMID" 8>&- 9>&- >/dev/null
launch_stage vm_started
# Keep capacity, VMID, and IP allocation serialized until the new guest is an
# active member of the inventory. Guest setup continues concurrently afterward.
release_allocation_lock
fi

guest_boot_uptime() {
  local uptime
  IFS=' ' read -r uptime _ < /proc/uptime || return 1
  uptime="${uptime%%.*}"
  [[ "$uptime" =~ ^[0-9]{1,12}$ ]] || return 1
  printf '%s\n' "$uptime"
}

guest_probe_pause() {
  local pause=$(($2 - $1)) interval=$4
  [ "$(($1 - $3))" -ge "$5" ] || interval=1
  [ "$pause" -le "$interval" ] || pause=$interval
  sleep "$pause"
}

prepare_guest_ssh_identity() {
  local started now deadline remaining probe_budget qga_document host_key=""
  if [ "$STANDBY_ACTION" = stage ]; then
    standby_verify_config standby
  else
    vm_owned_by_operation || fail "VM ownership changed before guest SSH identity binding"
  fi
  qm config "$VMID" 2>/dev/null | sed -n 's/^ipconfig0:[[:space:]]*//p' | tr ',' '\n' | grep -Fx "ip=${IP}/24" >/dev/null \
    || fail "VM private IP changed before guest SSH identity binding"
  started="$(guest_boot_uptime)" || fail "guest boot clock is unavailable"
  deadline=$((started + 600))
  while :; do
    now="$(guest_boot_uptime)" || fail "guest boot clock is unavailable"
    remaining=$((deadline - now))
    [ "$remaining" -gt 2 ] || break
    probe_budget=$((remaining - 2))
    [ "$probe_budget" -le 8 ] || probe_budget=8
    qga_document="$(timeout --kill-after=2s "${probe_budget}s" qm guest exec "$VMID" -- /bin/cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null || true)"
    now="$(guest_boot_uptime)" || fail "guest boot clock is unavailable"
    [ "$now" -lt "$deadline" ] || break
    if [ -n "$qga_document" ]; then
      host_key="$(printf '%s' "$qga_document" | /usr/bin/python3 -c '
import base64, binascii, json, sys
try:
    document = json.load(sys.stdin)
    fields = document.get("out-data", "").strip().split()
    raw = base64.b64decode(fields[1], validate=True)
    expected = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"
    if (document.get("exited") != 1 or document.get("exitcode") != 0 or
            len(fields) < 2 or fields[0] != "ssh-ed25519" or
            len(raw) != 51 or not raw.startswith(expected)):
        raise ValueError("invalid VMID-bound SSH host key")
except (IndexError, KeyError, TypeError, ValueError, binascii.Error, json.JSONDecodeError):
    raise SystemExit(1)
print("ssh-ed25519 " + fields[1])
' 2>/dev/null || true)"
      [ -z "$host_key" ] || break
    fi
    guest_probe_pause "$now" "$deadline" "$started" 3 45
  done
  [ -n "$host_key" ] || fail "guest SSH host identity could not be attested through QEMU Guest Agent"
  set_guest_ssh_identity "$host_key"
}

log "attesting guest SSH host identity through VMID $VMID"
[ "$STANDBY_ACTION" = continue ] || prepare_guest_ssh_identity
launch_stage ssh_attested
STANDBY_SSH_OPTIONS=()
if [ -n "$STANDBY_ACTION" ]; then STANDBY_SSH_OPTIONS=(-F /dev/null); fi
GSSH=(ssh "${STANDBY_SSH_OPTIONS[@]}" -i "$VM_KEY" -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UpdateHostKeys=no \
  -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile="$GUEST_SSH_KNOWN_HOSTS" \
  -o HostKeyAlias="$GUEST_SSH_HOST_ALIAS" -o ConnectTimeout=10)
GSCP=(scp "${STANDBY_SSH_OPTIONS[@]}" -i "$VM_KEY" -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519 -o UpdateHostKeys=no \
  -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile="$GUEST_SSH_KNOWN_HOSTS" \
  -o HostKeyAlias="$GUEST_SSH_HOST_ALIAS" -o ConnectTimeout=10)

wait_for_guest_cloud_init() {
  local started now deadline remaining probe_budget output exit_code
  local last_state="SSH unavailable"
  rm -f -- "${CLOUD_INIT_KEEP_DIR:-/root}/hivra-prov-${VMID}.cloud-init.txt"
  started="$(guest_boot_uptime)" || fail "guest boot clock is unavailable"
  deadline=$((started + 600))
  while :; do
    now="$(guest_boot_uptime)" || fail "guest boot clock is unavailable"
    remaining=$((deadline - now))
    [ "$remaining" -gt 2 ] || break
    probe_budget=$((remaining - 2))
    [ "$probe_budget" -le 20 ] || probe_budget=20
    exit_code=0
    output="$(timeout --kill-after=2s "${probe_budget}s" "${GSSH[@]}" \
      -o BatchMode=yes -o ConnectionAttempts=1 -o ServerAliveInterval=5 \
      -o ServerAliveCountMax=2 -n "ubuntu@${IP}" \
      'LC_ALL=C sudo -n cloud-init status' 2>/dev/null)" || exit_code=$?
    now="$(guest_boot_uptime)" || fail "guest boot clock is unavailable"
    [ "$now" -lt "$deadline" ] || break
    case "$exit_code" in
      0)
        case "$output" in
          'status: done') log "guest cloud-init completed"; return 0 ;;
          'status: running') last_state="cloud-init running" ;;
          'status: not run') last_state="cloud-init not started" ;;
          'status: disabled') fail "guest cloud-init is disabled; refusing runtime installation" ;;
          *) fail "guest cloud-init returned an unrecognized status; refusing runtime installation" ;;
        esac
        ;;
      255) last_state="SSH unavailable" ;;
      124|137) last_state="SSH probe timed out" ;;
      *) log_guest_cloud_init_failure
         fail "guest cloud-init check failed (exit ${exit_code}); inspect cloud-init status and logs before retrying" ;;
    esac
    guest_probe_pause "$now" "$deadline" "$started" 3 30
  done
  fail "guest boot timed out (${last_state}); runtime installation was not started"
}

# Cloud-init diagnostics may contain user-data; retain them root-only.
log_guest_cloud_init_failure() {
  local keep="${CLOUD_INIT_KEEP_DIR:-/root}/hivra-prov-${VMID}.cloud-init.txt"
  if ( umask 077; timeout --kill-after=2s 20s "${GSSH[@]}" \
      -o BatchMode=yes -o ConnectionAttempts=1 -n "ubuntu@${IP}" \
      'LC_ALL=C sudo -n cloud-init status --long 2>&1 | head -n 40; LC_ALL=C sudo -n tail -n 40 /var/log/cloud-init-output.log 2>&1 || true' \
      2>/dev/null | head -c 16384 > "$keep" ) && [ -s "$keep" ]; then
    log "guest cloud-init details kept in ${keep} (root only) before cleanup"
  else
    rm -f -- "$keep"
    log "guest cloud-init details could not be read before cleanup"
  fi
}

log "waiting for guest ssh + cloud-init"
[ "$STANDBY_ACTION" = continue ] || wait_for_guest_cloud_init
launch_stage cloud_init_ready
if [ "$STANDBY_ACTION" = stage ]; then
  standby_guest_proof
  standby_verify_config standby
  standby_check_expiry
  STANDBY_STATE=ready
  standby_write
  printf '{"generation":"%s","vmid":%s,"ip":"%s","imageSha256":"%s","expiresAtEpoch":%s}\n' \
    "$STANDBY_GENERATION" "$VMID" "$IP" "$HERMES_IMAGE_SHA256" "$STANDBY_EXPIRY"
  exit 0
fi

# The package and generated SSH host key now live on the guest disk. Remove the
# operation-scoped vendor-data reference and host file so no bootstrap material
# survives or can be replayed by a later VMID reuse.
if [ -n "$CLOUD_INIT_SNIPPET" ]; then
  qm set "$VMID" --delete cicustom >/dev/null
  rm -f -- "$CLOUD_INIT_SNIPPET"
  CLOUD_INIT_SNIPPET=""
fi

copy_prepared_desktop_image() {
  [ "$AGENT_KIND" = "linux-desktop" ] || return 0
  # Optional operator-owned sibling cache, never part of the recursive bundle
  # copy or required for self-hosted source builds. Keep these pins aligned with
  # remote-desktop/install-guest.py; the guest independently hashes before load.
  local image_sha=08e5d4f557da6f037ada4630bcd4ba9bf96083cbe11f98c84105bcf08e4b8578
  local cache_dir="${PROV_DIR}.desktop-images"
  local archive="${cache_dir}/${image_sha}.tar"
  [ -e "$archive" ] || [ -L "$archive" ] || return 0
  vm_owned_by_operation || fail "VM ownership changed before desktop image transfer"
  log "copying pinned desktop image candidate"
  python3 -I -B "$PROV_DIR/hivra-copy-desktop-image.py" --cache "$cache_dir" -- \
    "${GSSH[@]}" "ubuntu@${IP}" 'sudo -n /bin/sh -c '\''
set -eu
umask 077
for directory in /var /var/cache /var/cache/hivra /var/cache/hivra/desktop-images; do
  test ! -L "$directory"
  if test ! -e "$directory"; then /usr/bin/install -d -o root -g root -m 0700 "$directory"; fi
  test -d "$directory"
  test "$(stat -Lc %u "$directory")" = 0
  test -z "$(find "$directory" -maxdepth 0 -perm /022 -print -quit)"
done
/bin/dd of=/var/cache/hivra/desktop-images/08e5d4f557da6f037ada4630bcd4ba9bf96083cbe11f98c84105bcf08e4b8578.tar conv=excl status=none
'\''' || fail "prepared desktop image transfer failed"
}
copy_prepared_desktop_image

log "copying provisioner + running it (kind=${AGENT_KIND}, this takes several minutes)"
GUEST_PROVISIONER=/tmp/hivra-provisioner
if [ "$AGENT_KIND" = "deepseek-harness" ] || [ -n "$PREPARED_RUNTIME" ]; then
  # Native and prepared runtimes verify or import assets as root. Stream the
  # reviewed bundle into a root-only directory instead of an ubuntu-owned path.
  command -v tar >/dev/null 2>&1 || fail "tar is required for the root-owned provisioner handoff"
  [ -z "$(find "$PROV_DIR" -xdev ! -user root -print -quit)" ] \
    || fail "native provisioner source is not root-owned"
  [ -z "$(find "$PROV_DIR" -xdev \( -type l -o \( ! -type f ! -type d \) \) -print -quit)" ] \
    || fail "native provisioner source contains an unsupported entry"
  [ -z "$(find "$PROV_DIR" -xdev -perm /022 -print -quit)" ] \
    || fail "native provisioner source is group/other writable"
  GUEST_PROVISIONER=/opt/hivra/provider-bundle
  "${GSSH[@]}" "ubuntu@${IP}" \
    'sudo -n /bin/sh -c '\''set -eu; umask 077; test ! -e /opt/hivra/provider-bundle; /usr/bin/install -d -o root -g root -m 0711 /opt/hivra; /usr/bin/install -d -o root -g root -m 0700 /opt/hivra/provider-bundle'\'''
  tar -C "$PROV_DIR" -cf - . | "${GSSH[@]}" "ubuntu@${IP}" \
    'sudo -n /bin/sh -c '\''set -eu; umask 077; /bin/tar --no-same-owner --no-same-permissions -xf - -C /opt/hivra/provider-bundle'\'''
else
  if command -v tar >/dev/null 2>&1; then
    tar -C "$PROV_DIR" -czf - . | timeout --kill-after=15s 600s "${GSSH[@]}" \
      -o ServerAliveInterval=15 -o ServerAliveCountMax=8 "ubuntu@${IP}" \
      "rm -rf '${GUEST_PROVISIONER}' && mkdir -p '${GUEST_PROVISIONER}' && tar -xzf - -C '${GUEST_PROVISIONER}'" \
      || fail "copying the provisioner into the guest failed or timed out"
  else
    timeout --kill-after=15s 600s "${GSCP[@]}" -o ServerAliveInterval=15 -o ServerAliveCountMax=8 \
      -r "$PROV_DIR" "ubuntu@${IP}:${GUEST_PROVISIONER}" >/dev/null \
      || fail "copying the provisioner into the guest failed or timed out"
  fi
fi
launch_stage guest_bundle_transferred
if [ "$ENCRYPTED_WORKSPACE" = "1" ]; then
  log "ensuring cryptsetup-bin, staging hivra-accessd, and formatting encrypted LUKS2 scsi1 workspace"
  timeout --kill-after=15s 180s "${GSSH[@]}" "ubuntu@${IP}" \
    'sudo -n /bin/sh -c '\''set -eu; command -v cryptsetup >/dev/null 2>&1 || (DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cryptsetup-bin)'\''' \
    || fail "installing cryptsetup-bin in guest failed"
  tar -C "$ACCESSD_DIR" -cf - hivra-accessd.mjs hivra-accessd.service hivra-proxmox-lockdown.py | \
    timeout --kill-after=10s 120s "${GSSH[@]}" "ubuntu@${IP}" \
    'sudo -n /bin/sh -c '\''set -eu; umask 077; /usr/bin/install -d -o root -g root -m 0700 /opt/hivra/accessd; /bin/tar --no-same-owner --no-same-permissions -xf - -C /opt/hivra/accessd'\''' \
    || fail "transferring hivra-accessd lockdown bundle failed"
  LOCKDOWN_FORMAT_OUT="$(printf '%s' "$HIVRA_WORKSPACE_DEK_B64" | python3 -I -B -c '
import json, os, sys
print(json.dumps({
    "device": os.environ.get("HIVRA_SCSI1_DEVICE", "/dev/sdb"),
    "dekBase64": sys.stdin.read().strip(),
    "workspaceMount": "/var/lib/hivra-workspace",
    "mapperName": "hivra-workspace",
    "bindPaths": ["/home/ubuntu"],
    "fsType": "ext4",
}))
' | timeout --kill-after=15s 180s "${GSSH[@]}" "ubuntu@${IP}" \
    'sudo -n /usr/bin/python3 -I -B /opt/hivra/accessd/hivra-proxmox-lockdown.py format-workspace')" \
    || fail "encrypted LUKS2 workspace formatting failed"
  HIVRA_WORKSPACE_DEK_B64=""
  LOCKDOWN_LUKS_UUID="$(printf '%s' "$LOCKDOWN_FORMAT_OUT" | python3 -I -B -c 'import json, sys; d = json.load(sys.stdin); assert d.get("ok") is True and isinstance(d.get("luksUuid"), str); print(d["luksUuid"])')" \
    || fail "encrypted LUKS2 workspace returned an invalid LUKS UUID"
  [[ "$LOCKDOWN_LUKS_UUID" =~ $UUID_PATTERN ]] || fail "encrypted LUKS2 workspace returned a non-UUID luksUuid"
  launch_stage encrypted_workspace_mounted
fi
if [ "$STANDBY_ACTION" = continue ]; then
  standby_check_expiry
  standby_verify_config claimed
  standby_guest_proof
  STANDBY_STATE=consumed
  standby_write
  launch_stage standby_guest_revalidated hermes_only
fi
# Model and tunnel credentials travel only through stdin. The shared guest
# entrypoint owns runtime selection, strict decoding and named-tunnel setup;
# the host retains VM allocation, public reachability and result convergence.
guest_launch_document() {
  printf '%s\0' "$AGENT_KIND" "${HIVRA_WANT_BROWSER:-}" "$HIVRA_MODEL_KEY" \
    "$HIVRA_MODEL_BASE_URL" "$HIVRA_HERMES_MODEL" "${HIVRA_TUNNEL_TOKEN:-}" "${HIVRA_TUNNEL_URL:-}" \
    "$HIVRA_COMPUTER_ID" "$HIVRA_CONTROL_ORIGIN" "${HIVRA_ACTIVITY_TELEMETRY:-}" "${HIVRA_CATALOG_APP:-}" "${HERMES_IMAGE_SHA256:-}" "${PREPARED_RUNTIME:-}" \
    | python3 -I -B -c '
import datetime, json, re, sys
def unique_object(pairs):
    result = {}
    for key, item in pairs:
        if key in result:
            raise ValueError()
        result[key] = item
    return result
def activity_telemetry(raw):
    # Agent-run reporter credential: exactly these four strings, see
    # docs/superpowers/specs/2026-09-22-agent-run-tracing-contract.md.
    value = json.loads(raw, object_pairs_hook=unique_object)
    if not isinstance(value, dict) or set(value) != {"endpoint", "resourceId", "token", "expiresAt"}:
        raise ValueError()
    if not all(isinstance(item, str) for item in value.values()):
        raise ValueError()
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if len(value["endpoint"]) > 300 or not re.fullmatch(
            r"https://(?:" + label + r"\.)*" + label + r"(?::[0-9]{1,5})?/api/activity/ingest", value["endpoint"]):
        raise ValueError()
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", value["resourceId"]):
        raise ValueError()
    if len(value["token"].encode("utf-8")) > 4096 or not re.fullmatch(
            r"hvra_otlp_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", value["token"]):
        raise ValueError()
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3}|\.[0-9]{6})?Z", value["expiresAt"]):
        raise ValueError()
    datetime.datetime.fromisoformat(value["expiresAt"][:-1])
    return value
try:
    raw = sys.stdin.buffer.read(32769)
    if len(raw) > 32768:
        raise ValueError()
    values = raw.decode("utf-8").split("\0")
    if len(values) != 14 or values[-1] != "" or values[1] not in ("", "0", "1"):
        raise ValueError()
    native = values[0] == "deepseek-harness"
    desktop = values[0] in ("linux-desktop", "linux-server")
    catalog_app = values[0] == "catalog-app"
    # DeepSeek Harness takes its model at install time: key, base URL and model
    # together, or none of them. The guest parser owns the typed checks.
    if native and (bool(values[2]) != bool(values[3]) or bool(values[3]) != bool(values[4]) or not values[5] or not values[6]):
        raise ValueError()
    if desktop and (values[1] or values[2] or values[3] or values[4] or not values[5] or not values[6] or not values[7] or not values[8]):
        raise ValueError()
    if catalog_app and not values[10]:
        raise ValueError()
    if not catalog_app and values[10]:
        raise ValueError()
    document = {"version": 5 if catalog_app else 3 if desktop else 2 if native else 1, "agentKind": values[0], "computerSubstrate": "proxmox-kvm",
        "wantBrowser": None if values[1] == "" else values[1] == "1", "modelKey": values[2],
        "modelBaseUrl": values[3], "model": values[4], "tunnelToken": values[5] or None,
        "accessHostname": None}
    if native or desktop or catalog_app:
        document["publicOrigin"] = values[6]
    if desktop:
        document["computerId"] = values[7]
        document["controlOrigin"] = values[8]
    if catalog_app:
        document["catalogApp"] = json.loads(values[10], object_pairs_hook=unique_object)
    if values[11]:
        if values[0] != "hermes" or not re.fullmatch(r"[0-9a-f]{64}", values[11]):
            raise ValueError()
        document["hermesBaked"] = True
    if values[12]:
        universal_kinds = (
            "catalog-app", "openbot", "nuphos", "hermes",
            "claude", "codex", "openclaw", "agent-zero", "aeon",
        )
        valid_prepared = (
            (values[0], values[12]) in (
                ("agent-zero", "agent-zero"),
                ("claude", "bux-dependencies"),
                ("codex", "bux-dependencies"),
            )
            or (values[12] == "universal-base" and values[0] in universal_kinds)
        )
        if values[1] != "0" or not valid_prepared:
            raise ValueError()
        document["preparedRuntime"] = values[12]
    if values[9]:
        # Only Claude Code and Codex write the transcripts the reporter reads.
        if values[0] not in ("claude", "codex"):
            raise ValueError()
        document["version"] = 4
        document["activityTelemetry"] = activity_telemetry(values[9])
    print(json.dumps(document))
except Exception:
    print("invalid guest launch input", file=sys.stderr)
    sys.exit(1)
'
}
# The install runs for minutes (packages, CLIs, images). Keepalives detect a
# dead host-to-guest path, and the outer bound stops a half-open session from
# holding the launch in "provisioning" forever; either way the EXIT trap
# reports ready:false and cleans up instead.
guest_launch_document | timeout --kill-after=30s 2700s "${GSSH[@]}" \
  -o ServerAliveInterval=15 -o ServerAliveCountMax=8 "ubuntu@${IP}" \
  "sudo -n /usr/bin/python3 -I -B ${GUEST_PROVISIONER}/hivra-install-agent.py" >&2 \
  || fail "guest runtime installation failed, lost its connection, or ran past 45 minutes"
launch_stage guest_runtime_installed

TUNNEL=""
# The shared guest entrypoint has configured the reboot-safe named tunnel.
# Observe it from outside the guest before returning a successful launch.
if [ -n "${HIVRA_TUNNEL_TOKEN:-}" ] && [ -n "${HIVRA_TUNNEL_URL:-}" ]; then
  log "checking CloudFlare NAMED tunnel -> ${HIVRA_TUNNEL_URL}"
  NAMED_READY=0
  for named_try in $(seq 1 150); do
    if curl -fsS -m 8 "${HIVRA_TUNNEL_URL%/}/healthz" >/dev/null 2>&1; then NAMED_READY=1; break; fi
    if [ "$named_try" -le 20 ]; then sleep 1; else sleep 2; fi
  done
  if [ "$NAMED_READY" = "1" ]; then
    TUNNEL="${HIVRA_TUNNEL_URL}"
  else
    fail "named tunnel health check timed out"
  fi
fi

if [ -z "$TUNNEL" ]; then
  log "opening cloudflared http2 QUICK tunnel to chat port ${CHAT_PORT}"
  "${GSSH[@]}" "ubuntu@${IP}" "HIVRA_CHAT_PORT=${CHAT_PORT} bash -s" <<'TUN' >&2
set -e
command -v cloudflared >/dev/null 2>&1 || { echo "cloudflared is missing" >&2; exit 1; }
pkill -f "cloudflared tunnel" 2>/dev/null || true
tmux kill-session -t cf 2>/dev/null || true
# http2 is mandatory: default QUIC/UDP does not survive the isolated NAT.
tmux new-session -d -s cf "cloudflared tunnel --url http://localhost:${HIVRA_CHAT_PORT} --no-autoupdate --protocol http2 2>&1 | tee /tmp/cf.log"
TUN
  for quick_try in $(seq 1 120); do
    TUNNEL="$("${GSSH[@]}" "ubuntu@${IP}" 'grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" /tmp/cf.log 2>/dev/null | head -1' 2>/dev/null || true)"
    REG="$("${GSSH[@]}" "ubuntu@${IP}" 'grep -cE "Registered tunnel connection" /tmp/cf.log 2>/dev/null || echo 0' 2>/dev/null || echo 0)"
    if [ -n "$TUNNEL" ] && [ "$REG" -ge 1 ] && curl -fsS -m 8 "${TUNNEL%/}/healthz" >/dev/null 2>&1; then break; fi
    TUNNEL=""
    if [ "$quick_try" -le 20 ]; then sleep 1; else sleep 2; fi
  done
fi

[ -n "$TUNNEL" ] && READY=true || READY=false
if [ "$READY" != true ]; then
  fail "quick tunnel did not become healthy"
fi
launch_stage public_tunnel_ready
APITOKEN="$("${GSSH[@]}" "ubuntu@${IP}" 'sudo cat /home/bux/.hivra/api-token 2>/dev/null' 2>/dev/null | tr -d '[:space:]')"
[ "${#APITOKEN}" -eq 64 ] && [[ "$APITOKEN" =~ ^[0-9a-f]+$ ]] || fail "guest API token is missing or invalid"
install -d -m 0700 /var/lib/hivra /var/lib/hivra/provision-results
SECRET_TMP="${SECRET_RESULT_FILE}.tmp.$$"
install -m 0600 /dev/null "$SECRET_TMP"
printf '%s\n' "$APITOKEN" > "$SECRET_TMP"
mv "$SECRET_TMP" "$SECRET_RESULT_FILE"
if [ "$ENCRYPTED_WORKSPACE" = "1" ]; then
  log "running post-bootstrap zero-standing-access lockdown ceremony"
  ORCHESTRATOR_PUBKEY="$(cat "${VM_KEY}.pub")"
  DISABLE_SERIAL=1
  if [ "$AGENT_KIND" = "linux-desktop" ]; then DISABLE_SERIAL=0; fi
  LOCKDOWN_OUT="$(printf '%s\0%s\0%s\0%s\0%s\0%s\0%s\0%s\0%s\0%s\0%s' \
    "$HIVRA_LOCKDOWN_INSTANCE_ID" "$HIVRA_LOCKDOWN_TENANT_ID" "${HIVRA_ENV:-live}" \
    "$LOCKDOWN_LUKS_UUID" "$ORCHESTRATOR_PUBKEY" "$HIVRA_LOCKDOWN_CP_PUBKEY" \
    "${HIVRA_LOCKDOWN_OWNER_PUBKEY:-}" "${HIVRA_STRICT_OWNER_KEY_MODE:-0}" \
    "$ACCESSD_SHA256" "$ACCESSD_SERVICE_SHA256" "$DISABLE_SERIAL" | python3 -I -B -c '
import json, sys
vals = sys.stdin.read().split("\0")
print(json.dumps({
    "instanceId": vals[0],
    "tenantId": vals[1],
    "environment": vals[2],
    "luksUuid": vals[3],
    "orchestratorPubkey": vals[4],
    "controlPlanePubkeyPem": vals[5],
    "ownerAuthPubkeyPem": vals[6] or None,
    "strictOwnerKeyMode": vals[7] == "1",
    "expectedAccessdSha256": vals[8],
    "expectedAccessdServiceSha256": vals[9],
    "disableSerialConsole": vals[10] == "1",
}))
' | timeout --kill-after=15s 180s "${GSSH[@]}" "ubuntu@${IP}" \
    'sudo -n /usr/bin/python3 -I -B /opt/hivra/accessd/hivra-proxmox-lockdown.py lockdown')" \
    || fail "guest post-bootstrap lockdown ceremony failed"
  # Host-side surface elimination: strip cloud-init sshkeys, eject cloud-init
  # CD-ROM immediately on the running VM, and queue ide2 slot removal.
  qm set "$VMID" --delete sshkeys >/dev/null
  qm set "$VMID" --ide2 none,media=cdrom >/dev/null 2>&1 || true
  qm set "$VMID" --delete ide2 >/dev/null
  if [ "$DISABLE_SERIAL" = "1" ]; then
    qm set "$VMID" --delete serial0 --vga none >/dev/null 2>&1 || qm set "$VMID" --vga none >/dev/null
  fi
  VM_POST_LOCKDOWN_CFG="$(qm config "$VMID")" || fail "could not read VM config after lockdown"
  printf '%s\0%s' "$LOCKDOWN_OUT" "$VM_POST_LOCKDOWN_CFG" | python3 -I -B -c '
import json, sys
raw_lockdown, qm_cfg = sys.stdin.read().split("\0", 1)
lockdown_out = json.loads(raw_lockdown)
print(json.dumps({
    "lockdownReceipt": lockdown_out["lockdownReceipt"],
    "guestPublicKeyPem": lockdown_out["guestPublicKeyPem"],
    "expectedInstanceId": sys.argv[1],
    "expectedLuksUuid": sys.argv[2],
    "expectedAccessdSha256": sys.argv[3],
    "requireSerialConsoleDisabled": sys.argv[4] == "1",
    "qmConfig": qm_cfg,
}))
' "$HIVRA_LOCKDOWN_INSTANCE_ID" "$LOCKDOWN_LUKS_UUID" "$ACCESSD_SHA256" "$DISABLE_SERIAL" \
    | python3 -I -B "${ACCESSD_DIR}/hivra-proxmox-lockdown.py" verify-receipt >/dev/null \
    || fail "post-bootstrap lockdown receipt verification failed"
  launch_stage lockdown_verified
fi
log "done: vmid=$VMID ip=$IP kind=$AGENT_KIND chat_url=${TUNNEL:-<none>} ready=$READY token=${APITOKEN:+set}"
if [ "$ENCRYPTED_WORKSPACE" = "1" ]; then
  printf '%s' "$LOCKDOWN_OUT" | python3 -I -B -c '
import json, sys
out = json.load(sys.stdin)
print(json.dumps({
    "vmid": int(sys.argv[1]),
    "ip": sys.argv[2],
    "cores": int(sys.argv[3]),
    "mem_mb": int(sys.argv[4]),
    "agent_kind": sys.argv[5],
    "chat_url": sys.argv[6],
    "ready": sys.argv[7] == "true",
    "encrypted_workspace": True,
    "luks_uuid": sys.argv[8],
    "guest_pubkey_sha256": out["guestPubkeySha256"],
    "guest_public_key_pem": out["guestPublicKeyPem"],
    "lockdown_receipt": out["lockdownReceipt"],
}, separators=(",", ":")))
' "$VMID" "$IP" "$CORES" "$MEM_MB" "$AGENT_KIND" "$TUNNEL" "$READY" "$LOCKDOWN_LUKS_UUID"
else
  printf '{"vmid":%s,"ip":"%s","cores":%s,"mem_mb":%s,"agent_kind":"%s","chat_url":"%s","ready":%s}\n' \
    "$VMID" "$IP" "$CORES" "$MEM_MB" "$AGENT_KIND" "$TUNNEL" "$READY"
fi
notify_provision_callback "ready"
CREATED=0
