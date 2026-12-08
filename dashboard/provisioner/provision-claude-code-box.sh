#!/usr/bin/env bash
#
# provision-claude-code-box.sh
# -----------------------------
# Reproduces, from scratch on a FRESH Ubuntu 22.04 box, a "coding agent on the
# cloud" box that was first validated on a disposable lab computer.
#
# Supports the catalog agent kinds (HIVRA_AGENT_KIND, default claude):
#   claude — Claude Code CLI + a self-hosted Chrome browser overlay.
#   codex  — OpenAI Codex CLI, with the same optional browser overlay (the bux
#            installer pre-installs codex; the cdp skill is shared via ~/.agents/skills).
#   linux-desktop — the shared Ubuntu/bux base without an agent CLI or persona;
#                   authenticated Files and terminals share ~/Hivra.
#   linux-server  — the same base and workspace as linux-desktop with no desktop:
#                   Files and the two terminals only (no desktop capability and
#                   no Claude app helper).
#
# What it sets up, end to end:
#   1. Stock browser-use/bux (Claude Code + Codex CLIs, Node 24, ttyd, the
#      browser-harness-js skill, a `bux` agent user) via the upstream installer,
#      run with a DUMMY BROWSER_USE_API_KEY and WITH_ZTK=0.
#   2. (browser-enabled boxes) A self-hosted browser OVERLAY that replaces bux's
#      Browser-Use-Cloud keeper: real Google Chrome (.deb) +
#      local-browser-keeper.py + bux-local-browser.service launching headless
#      Chrome on 127.0.0.1:9222 with a NON-default --user-data-dir.
#   3. The Hivra streaming chat surface (Node frontend to the official `claude`
#      OR `codex` CLI, selected by ~/.hivra/agent-kind) at /opt/bux/hivra-chat +
#      bux-hivra-chat.service.
#   4. A Hivra-branded system prompt (~/CLAUDE.md for claude, ~/AGENTS.md for
#      codex — both symlinks the installer makes).
#
# After this script the ONLY remaining manual step is the per-user login:
#   claude:  sudo -iu bux claude auth login            (native OAuth)
#   codex:   sudo -iu bux codex login --device-auth    (ChatGPT device-auth)
# (creds land in /home/bux/.claude or /home/bux/.codex)
#
# The script is IDEMPOTENT and safe to re-run. It NEVER touches box 1099.
#
# Run as root (or via sudo) on the target box:
#       sudo HIVRA_AGENT_KIND=codex ./provision-claude-code-box.sh
#
# It expects the sibling artifacts to live next to it:
#   local-browser-keeper.py  bux-local-browser.service  chrome-pin.json
#   bux-hivra-chat.service   hivra-chat/{server.js,index.html,app.js}
#   system-prompt.md
#
set -euo pipefail

# --- tunables (override via env) -------------------------------------------
AGENT_USER="${AGENT_USER:-bux}"                 # bux's installer hardcodes this user
BUX_DIR="${BUX_DIR:-/opt/bux}"                  # MUST be /opt/bux: unit ExecStart paths are hardcoded
BUX_REF="${BUX_REF:-f17c1b31d6688dd92e745ade650e00d46b4dc4da}" # reviewed upstream commit
CLOUDFLARED_VERSION="${CLOUDFLARED_VERSION:-2026.8.2}"
CLOUDFLARED_LINUX_AMD64_SHA256="${CLOUDFLARED_LINUX_AMD64_SHA256:-fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2}"
CADDY_VERSION="${CADDY_VERSION:-2.11.4}"
CADDY_LINUX_AMD64_SHA256="${CADDY_LINUX_AMD64_SHA256:-527fbf917c39189a1e3b31d34fa955601680b2d5c8055d2a87b8b9588dec7bb9}"
# Google Chrome: the build and its SHA-256 come from chrome-pin.json (read below), the
# one file the runtime updater reads too, unless both are set here.
CHROME_VERSION="${CHROME_VERSION:-}"
CHROME_LINUX_AMD64_SHA256="${CHROME_LINUX_AMD64_SHA256:-}"
GH_VERSION="${GH_VERSION:-2.98.0}"
GH_LINUX_AMD64_SHA256="${GH_LINUX_AMD64_SHA256:-f65a3fa2fa0eb2e97c445ee3f5e087a40aae03b64847f45a8f13805e504535d6}"
NODE_VERSION="${NODE_VERSION:-22.23.2}"
NODE_LINUX_X64_SHA256="${NODE_LINUX_X64_SHA256:-d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307}"
TTYD_VERSION="${TTYD_VERSION:-1.7.7}"
TTYD_LINUX_X64_SHA256="${TTYD_LINUX_X64_SHA256:-8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55}"
AGENT_ZERO_IMAGE_DIGEST="${AGENT_ZERO_IMAGE_DIGEST:-}"  # default: the image's latest tag at launch
AGENT_ZERO_BAKED="${HIVRA_AGENT_ZERO_BAKED:-0}"
CDP_PORT="${CDP_PORT:-9222}"                    # local Chrome remote-debugging port
PROFILE_DIR="${PROFILE_DIR:-/home/${AGENT_USER}/.browser-profile}"  # NON-default Chrome profile (Chrome 136+ gotcha)
HIVRA_CHAT_PORT="${HIVRA_CHAT_PORT:-8080}"      # Hivra chat HTTP port
DUMMY_BU_KEY="${DUMMY_BU_KEY:-local}"           # installer hard-requires a key; we self-host so it's a dummy
AGENT_KIND="${HIVRA_AGENT_KIND:-claude}"        # catalog runtime or Linux computer profile
case "$AGENT_KIND" in
  claude|codex|aeon|openclaw|agent-zero|hermes|openbot|nuphos|catalog-app|linux-desktop|linux-server) ;;
  deepseek-harness)
    [ "${HIVRA_NATIVE_PREPARE_ONLY:-}" = 1 ] || { printf '%s\n' 'DeepSeek requires the shared typed guest installer' >&2; exit 1; }
    ;;
  *) printf '%s\n' 'unsupported HIVRA_AGENT_KIND' >&2; exit 1 ;;
esac
# Both Linux computer kinds share the access base, workspace and terminals;
# only linux-desktop installs the desktop capability and the Claude app helper.
is_linux_computer() {
  [ "${AGENT_KIND:-}" = "linux-desktop" ] || [ "${AGENT_KIND:-}" = "linux-server" ]
}
# Explicit substrate, not a best-effort fallback when required hardware fails.
# The managed/Proxmox default retains its required QEMU guest agent. A provider
# VM is already the isolation boundary and need not expose that guest channel.
COMPUTER_SUBSTRATE="${HIVRA_COMPUTER_SUBSTRATE:-proxmox-kvm}"
ACCESS_HOSTNAME="${HIVRA_ACCESS_HOSTNAME:-}"
case "$COMPUTER_SUBSTRATE" in
  proxmox-kvm|provider-vm) ;;
  *) printf '%s\n' 'unsupported HIVRA_COMPUTER_SUBSTRATE' >&2; exit 1 ;;
esac
HERMES_BAKED="${HIVRA_HERMES_BAKED:-0}"
case "$HERMES_BAKED" in
  0) ;;
  1) [ "$AGENT_KIND:$COMPUTER_SUBSTRATE" = hermes:proxmox-kvm ] || exit 1 ;;
  *) exit 1 ;;
esac
BUX_BAKED="${HIVRA_BUX_DEPENDENCIES_BAKED:-0}"
UNIVERSAL_BASE_BAKED="${HIVRA_UNIVERSAL_BASE_BAKED:-0}"
case "$BUX_BAKED:$AGENT_KIND:$COMPUTER_SUBSTRATE:${HIVRA_WANT_BROWSER:-}" in
  0:*|1:claude:proxmox-kvm:0|1:codex:proxmox-kvm:0) ;;
  *) printf '%s\n' 'unsupported baked bux dependency profile' >&2; exit 1 ;;
esac
uses_standalone_access_base() {
  is_linux_computer || [ "$HERMES_BAKED" = 1 ] || case "${AGENT_KIND:-}" in
    catalog-app|openbot|nuphos|hermes) true ;;
    *) false ;;
  esac
}
# A private provider desktop worker must publish its ownership plan before
# activating chat, Selkies or the broker. This mode only prepares the shared
# base; it never publishes a desktop/runtime receipt or completes a launch.
provider_desktop_prepare_mode() {
  local mode="$1" kind="$2" substrate="$3"
  case "$mode" in
    0) ;;
    1) [ "$kind" = linux-desktop ] && [ "$substrate" = provider-vm ] || return 1 ;;
    *) return 1 ;;
  esac
  printf '%s\n' "$mode"
}
PROVIDER_DESKTOP_PREPARE_ONLY="$(provider_desktop_prepare_mode "${HIVRA_PROVIDER_DESKTOP_PREPARE_ONLY:-0}" "$AGENT_KIND" "$COMPUTER_SUBSTRATE")" \
  || { printf '%s\n' 'invalid provider desktop preparation mode' >&2; exit 1; }
case "$(uname -m)" in
  x86_64) ;;
  *) printf '%s\n' 'this runtime bundle requires Linux amd64 artifacts' >&2; exit 1 ;;
esac
# Browser stack: honor the explicit launch toggle (HIVRA_WANT_BROWSER=0/1, the
# paid opt-in from the dashboard); when unset (legacy / direct runs) default to
# "on for claude boxes".
if [ "${HIVRA_WANT_BROWSER:-}" = "1" ]; then WANT_BROWSER=1
elif [ "${HIVRA_WANT_BROWSER:-}" = "0" ]; then WANT_BROWSER=0
else WANT_BROWSER=0; [ "$AGENT_KIND" = "claude" ] && WANT_BROWSER=1; fi
# Aeon hosts a web dashboard only — never a browser stack.
[ "$AGENT_KIND" = "aeon" ] && WANT_BROWSER=0
# Agent Zero ships its OWN browser inside its container — never the box CDP stack.
[ "$AGENT_KIND" = "agent-zero" ] && WANT_BROWSER=0
# Hermes is installed with --skip-browser; it never gets the box CDP stack.
[ "$AGENT_KIND" = "hermes" ] && WANT_BROWSER=0
# OpenBot ships its OWN browser inside its container — never the box CDP stack.
[ "$AGENT_KIND" = "openbot" ] && WANT_BROWSER=0
# Nuphos runs its agent inside its own runtime container, with no box browser.
[ "$AGENT_KIND" = "nuphos" ] && WANT_BROWSER=0
# Universal catalog apps bring their own runtime (container or CLI) with no box browser.
[ "$AGENT_KIND" = "catalog-app" ] && WANT_BROWSER=0
# Linux Desktop's remote-computer profile owns its desktop/browser stack.
[ "$AGENT_KIND" = "linux-desktop" ] && WANT_BROWSER=0
# The desktop-free Linux server has no browser stack either.
[ "$AGENT_KIND" = "linux-server" ] && WANT_BROWSER=0
# OpenClaw CAN drive the box's CDP Chrome (browser.cdpUrl → :${CDP_PORT}); it just
# honors the launch toggle like the coding agents (default off, opt in for the
# live "log into your accounts" browser). The block below wires cdpUrl when on.

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_HOME="/home/${AGENT_USER}"
HIVRA_COMPUTER_ID="${HIVRA_COMPUTER_ID:-}"
HIVRA_CONTROL_ORIGIN="${HIVRA_CONTROL_ORIGIN:-}"
HIVRA_PUBLIC_ORIGIN="${HIVRA_PUBLIC_ORIGIN:-}"

# --- pretty output ---------------------------------------------------------
c_bold=$'\033[1m'; c_dim=$'\033[2m'; c_green=$'\033[32m'; c_red=$'\033[31m'; c_reset=$'\033[0m'
say()  { printf '%s==>%s %s\n' "$c_bold" "$c_reset" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$c_green" "$c_reset" "$*"; }
warn() { printf '%s  ! %s %s\n' "$c_red" "$c_reset" "$*" >&2; }
HERMES_GUEST_PHASE_START_CS=""
hermes_guest_phase() {
  [ "$HERMES_BAKED" = 1 ] || return 0
  case "$1" in
    start|base_ready|proxy_unit_written|profile_start|swap_ready|model_configured|native_ui_configured|services_start|native_dashboard_started|native_gateway_started|local_ready|receipt_verified) ;;
    *) return 0 ;;
  esac
  local uptime ignored now
  [ -r /proc/uptime ] || return 0
  IFS=' ' read -r uptime ignored < /proc/uptime || return 0
  [[ "$uptime" =~ ^[0-9]+[.][0-9]{2}$ ]] || return 0
  now=$((10#${uptime/./}))
  if [ "$1" = start ]; then
    HERMES_GUEST_PHASE_START_CS="$now"
  fi
  [ -n "$HERMES_GUEST_PHASE_START_CS" ] && [ "$now" -ge "$HERMES_GUEST_PHASE_START_CS" ] || return 0
  printf 'HIVRA_HERMES_GUEST_PHASE %s %d\n' "$1" "$(((now - HERMES_GUEST_PHASE_START_CS) * 10))" >&2 || true
}
hermes_guest_phase start
# die() also leaves its own message (Hivra's fixed text) for hivra-install-agent.py,
# which names it in the host log's "Hivra guest installation failure" line; the
# guest is removed on failure, so this is the only trace of which step stopped.
die()  { warn "$*"; ( umask 077; printf '%s\n' "$*" > /run/hivra-install-failure-reason ) 2>/dev/null || true; exit 1; }

read_hermes_version() {
  local version_text
  version_text="$(timeout 60 sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" HERMES_HOME="${AGENT_HOME}/.hermes" \
    "${AGENT_HOME}/.local/bin/hermes" --version 2>/dev/null)" || return 1
  [[ "${version_text%%$'\n'*}" =~ (^|[^0-9])([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6})([^0-9.]|$) ]] || return 1
  printf '%s\n' "${BASH_REMATCH[2]}"
}

verify_hermes_bake() {
  local pin source_dir="${AGENT_HOME}/.hermes/hermes-agent"
  pin="$(python3 -I -B - /etc/hivra/hermes-bake.json <<'PY'
import json, os, re, stat, sys

def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError()
        result[key] = value
    return result

try:
    with os.fdopen(os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        file = os.fstat(source.fileno())
        if file.st_uid != 0 or file.st_mode & 0o022 or not stat.S_ISREG(file.st_mode) or not 0 < file.st_size <= 2048:
            raise ValueError()
        marker = json.loads(source.read(2049), object_pairs_hook=unique)
    if (set(marker) != {"schema", "kind", "baseImageSha256", "hermesVersion", "hermesCommit", "hermesInstallerSha256"}
            or type(marker["schema"]) is not int or marker["schema"] != 1 or marker["kind"] != "official-hermes"):
        raise ValueError()
    for name, pattern in (("baseImageSha256", "[0-9a-f]{64}"), ("hermesInstallerSha256", "[0-9a-f]{64}"),
                          ("hermesCommit", "[0-9a-f]{40}"), ("hermesVersion", r"[0-9]{1,6}(\.[0-9]{1,6}){2}")):
        if not re.fullmatch(pattern, marker[name]):
            raise ValueError()
    print(marker["hermesVersion"], marker["hermesCommit"])
except (OSError, ValueError, KeyError, TypeError, RecursionError):
    sys.exit(1)
PY
)" || die "baked Hermes image marker is missing or invalid"
  [ "$(sudo -u "${AGENT_USER}" -H git -C "$source_dir" rev-parse --verify HEAD)" = "${pin#* }" ] \
    || die "baked Hermes checkout differs from its marker"
  BAKED_HERMES_VERSION="$(read_hermes_version)" || die "baked Hermes CLI is unavailable"
  [ "$BAKED_HERMES_VERSION" = "${pin% *}" ] || die "baked Hermes version differs from its marker"
  [ -s "$source_dir/apps/desktop/dist-webapp/index.html" ] \
    && [ -s "$source_dir/apps/desktop/dist-webapp/hermes-build.json" ] \
    || die "baked Hermes Webapp is missing"
  [ "$(node --version)" = "v${NODE_VERSION}" ] && command -v npm >/dev/null && [ -x /usr/local/bin/ttyd ] \
    && cloudflared --version | grep -Fq "$CLOUDFLARED_VERSION" && command -v gh >/dev/null \
    || die "baked Hermes access dependencies are missing or stale"
}

# The pinned Google Chrome build ships as data too (chrome-pin.json), so this
# installer and the runtime updater (hivra-guest-runtime-update.sh), which moves
# an existing computer to the pin, read the same file.
read_chrome_pin() {
  python3 -I -c 'import json, re, sys
entry = json.load(open(sys.argv[1]))
version, digest = entry.get("version"), entry.get("sha256")
if not isinstance(version, str) or not re.fullmatch(r"[0-9]+(\.[0-9]+){3}-1", version): sys.exit(1)
if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest): sys.exit(1)
print(version + " " + digest)' "$SRC_DIR/chrome-pin.json" 2>/dev/null
}
if [ "$WANT_BROWSER" = 1 ] && [ -z "$CHROME_VERSION" ] && [ -z "$CHROME_LINUX_AMD64_SHA256" ]; then
  CHROME_PIN="$(read_chrome_pin)" || die "chrome-pin.json has no valid Chrome pin"
  CHROME_VERSION="${CHROME_PIN% *}"
  CHROME_LINUX_AMD64_SHA256="${CHROME_PIN#* }"
fi
# Records the app version this installer put on the computer (root-owned; the
# gateway reports it) and installs the root-only app updater.
record_agent_app() {
  install -d -o root -g root -m 0755 /var/lib/hivra
  printf '{"name":"%s","version":"%s"}\n' "$1" "$2" > /var/lib/hivra/agent-app.json.next
  chmod 0644 /var/lib/hivra/agent-app.json.next
  mv -f -- /var/lib/hivra/agent-app.json.next /var/lib/hivra/agent-app.json
  install -o root -g root -m 0700 "$SRC_DIR/hivra-agent-app-update.sh" /usr/local/sbin/hivra-agent-app-update
  # The catalog-app updater re-renders compose files through the same runner
  # the installer used, so it must exist at a stable root-only path.
  [ ! -f "$SRC_DIR/hivra-catalog-app.py" ] || install -o root -g root -m 0700 "$SRC_DIR/hivra-catalog-app.py" /usr/local/sbin/hivra-catalog-app.py
}

[ "$(id -u)" -eq 0 ] || die 'must run as root (use sudo)'
[ -f /etc/debian_version ] || die 'only debian/ubuntu is supported'

# Guard the two overrides that the upstream bux artifacts hardcode and CANNOT
# follow: the keeper hardcodes /home/bux/.claude + pwd.getpwnam("bux"), and the
# local-browser unit's ExecStart hardcodes /opt/bux/venv/bin/python.
[ "${AGENT_USER}" = "bux" ] || die "AGENT_USER must be 'bux' (bux installer + keeper hardcode it)"
[ "${BUX_DIR}" = "/opt/bux" ] || die "BUX_DIR must be '/opt/bux' (bux unit ExecStart paths hardcode it)"
if [ "$WANT_BROWSER" = 1 ]; then
  [[ "$CHROME_VERSION" =~ ^[0-9]+(\.[0-9]+){3}-1$ ]] || die "invalid Chrome version"
  [[ "$CHROME_LINUX_AMD64_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "invalid Chrome checksum"
fi
[[ "$CADDY_LINUX_AMD64_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "invalid Caddy checksum"
[[ "$GH_LINUX_AMD64_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "invalid GitHub CLI checksum"
[[ "$NODE_LINUX_X64_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "invalid Node.js checksum"
[[ "$TTYD_LINUX_X64_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "invalid ttyd checksum"
[ -z "$AGENT_ZERO_IMAGE_DIGEST" ] || [[ "$AGENT_ZERO_IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "invalid Agent Zero image digest"
case "$AGENT_ZERO_BAKED" in
  0) ;;
  1) [ "$AGENT_KIND:$COMPUTER_SUBSTRATE" = agent-zero:proxmox-kvm ] || die "Agent Zero bake requires an Agent Zero Proxmox guest" ;;
  *) die "invalid Agent Zero baked image flag" ;;
esac
read_agent_zero_bake_digest() {
  python3 -I -B - "$1" <<'PYTHON'
import json
import os
import re
import stat
import sys

def unique(pairs):
    if len({key for key, _ in pairs}) != len(pairs):
        raise ValueError()
    return dict(pairs)

try:
    with os.fdopen(os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or not 0 < info.st_size <= 2048:
            raise ValueError()
        data = json.loads(source.read(2049), object_pairs_hook=unique)
    if (set(data) != {"schema", "kind", "baseImageSha256", "imageDigest", "archiveSha256"}
            or type(data["schema"]) is not int or data["schema"] != 1 or data["kind"] != "agent-zero"):
        raise ValueError()
    for key in ("baseImageSha256", "archiveSha256", "imageDigest"):
        if not re.fullmatch(("sha256:" if key == "imageDigest" else "") + "[0-9a-f]{64}", data[key]):
            raise ValueError()
    print(data["imageDigest"])
except (OSError, ValueError, TypeError, KeyError, RecursionError):
    sys.exit(1)
PYTHON
}

if [ "$AGENT_ZERO_BAKED" = 1 ]; then
  BAKED_A0_DIGEST="$(read_agent_zero_bake_digest /etc/hivra/agent-zero-bake.json)" \
    || die "Agent Zero baked image marker is missing or invalid"
  [ -z "$AGENT_ZERO_IMAGE_DIGEST" ] || [ "$AGENT_ZERO_IMAGE_DIGEST" = "$BAKED_A0_DIGEST" ] \
    || die "Agent Zero digest does not match the selected baked image"
  AGENT_ZERO_IMAGE_DIGEST="$BAKED_A0_DIGEST"
  if [ -e /etc/systemd/system/hivra-agent-zero.service ] \
    && ! grep -Eq "^ExecStart=.* agent0ai/agent-zero@${AGENT_ZERO_IMAGE_DIGEST}$" /etc/systemd/system/hivra-agent-zero.service; then
    die "Agent Zero has already changed version; baked provisioning will not roll it back"
  fi
fi

[[ "$CDP_PORT" =~ ^[0-9]+$ ]] && [ "$CDP_PORT" -ge 1 ] && [ "$CDP_PORT" -le 65535 ] \
  || die "CDP_PORT must be an integer from 1 to 65535"
if [ -n "$ACCESS_HOSTNAME" ]; then
  [[ "$ACCESS_HOSTNAME" =~ ^([0-9]{1,3}-){3}[0-9]{1,3}\.sslip\.io$ ]] \
    || die "HIVRA_ACCESS_HOSTNAME must be an IPv4 sslip.io hostname"
  IFS=- read -r access_a access_b access_c access_tail <<<"${ACCESS_HOSTNAME%.sslip.io}"
  for access_octet in "$access_a" "$access_b" "$access_c" "$access_tail"; do
    [[ "$access_octet" =~ ^(0|[1-9][0-9]{0,2})$ ]] && [ "$((10#$access_octet))" -le 255 ] \
      || die "HIVRA_ACCESS_HOSTNAME contains an invalid IPv4 octet"
  done
  [ "$COMPUTER_SUBSTRATE" = "provider-vm" ] || die "direct HTTPS access requires provider-vm substrate"
fi

say "agent kind: ${c_bold}${AGENT_KIND}${c_reset} (browser overlay: $([ "$WANT_BROWSER" = 1 ] && echo yes || echo no))"

# Chat + prompt artifacts are always required; browser artifacts only for claude.
for f in VERSION bux-hivra-chat.service system-prompt.md hivra-agent-shell hivra-codex-config-pin.py \
         hivra-agent-app-update.sh \
         hivra-surface-watchdog.py hivra-surface-watchdog.service \
         bux-ttyd-base-path.conf bux-box-ttyd.service \
         hivra-runtime-receipt.py \
         hivra-chat/server.js hivra-chat/llm-application.js hivra-chat/guarded-files.cjs hivra-chat/agent-zero-editor.cjs hivra-chat/import-state.cjs hivra-chat/chat-runs.cjs hivra-chat/index.html hivra-chat/app.js; do
  [ -f "$SRC_DIR/$f" ] || die "missing artifact next to script: $f"
done
if [ "$AGENT_KIND" = "linux-desktop" ]; then
  for f in remote-desktop/install-guest.py remote-desktop/broker.cjs remote-desktop/server.cjs \
           hivra-claude-app.py hivra-claude-app.service claude-desktop-pin.json; do
    [ -f "$SRC_DIR/$f" ] || die "missing Linux Desktop artifact next to script: $f"
  done
fi
if [ "$PROVIDER_DESKTOP_PREPARE_ONLY" = 1 ]; then
  for f in workspace-access-policy.cjs workspace-sessions.cjs workspace-control.cjs workspace-router.cjs workspace-handoff.cjs; do
    [ -f "$SRC_DIR/hivra-chat/$f" ] || die "missing provider workspace artifact: $f"
  done
fi
if [ "$WANT_BROWSER" = 1 ]; then
  for f in local-browser-keeper.py bux-local-browser.service chrome-pin.json; do
    [ -f "$SRC_DIR/$f" ] || die "missing browser artifact next to script: $f"
  done
fi

# ===========================================================================
say "1/7  base packages"
# ===========================================================================
export DEBIAN_FRONTEND=noninteractive
# A fresh cloud image runs apt-daily/unattended-upgrades right after first boot
# and holds the dpkg lock. Wait for the lock, and retry a flaky mirror a few
# times, instead of failing the whole launch on the first transient error.
apt_get() {
  local attempt
  for attempt in 1 2 3 4; do
    apt-get -o DPkg::Lock::Timeout=300 -o Acquire::Languages=none "$@" && return 0
    [ "$attempt" -lt 4 ] || break
    warn "apt-get $1 failed (attempt ${attempt}/4); retrying in $((attempt * 10))s"
    sleep $((attempt * 10))
  done
  return 1
}
# Retry a network step (git fetch, npm install) that a brief outage can break.
with_retries() {
  local attempt
  for attempt in 1 2 3; do
    "$@" && return 0
    [ "$attempt" -lt 3 ] || break
    warn "network step failed (attempt ${attempt}/3); retrying in $((attempt * 15))s"
    sleep $((attempt * 15))
  done
  return 1
}
if [ "$HERMES_BAKED" = 1 ]; then
  verify_hermes_bake
elif [ "$BUX_BAKED" = 1 ]; then
  if [ -e "$BUX_DIR" ] || [ -L "$BUX_DIR" ] || [ -e "$AGENT_HOME" ] || [ -L "$AGENT_HOME" ] \
    || id "$AGENT_USER" >/dev/null 2>&1 || command -v claude >/dev/null 2>&1 || command -v codex >/dev/null 2>&1; then
    die "baked bux dependencies require a fresh tenant"
  fi
  python3 -I "$SRC_DIR/hivra-bux-bake.py" verify "$BUX_REF" "$GH_VERSION" \
    || die "baked bux dependency verification failed"
  ok "verified baked bux dependencies"
elif [ "$UNIVERSAL_BASE_BAKED" = 1 ]   && [ -f /etc/hivra/universal-base-bake.json ] && [ ! -L /etc/hivra/universal-base-bake.json ]   && [ "$(stat -c '%u:%g' /etc/hivra/universal-base-bake.json 2>/dev/null)" = "0:0" ]   && command -v curl >/dev/null 2>&1 && command -v git >/dev/null 2>&1   && command -v tmux >/dev/null 2>&1 && command -v qemu-ga >/dev/null 2>&1; then
  ok "verified baked universal base packages"
else
  apt_get update -y || die "apt-get update failed after retries"
  if [ "$COMPUTER_SUBSTRATE" = "proxmox-kvm" ] && ! command -v qemu-ga >/dev/null 2>&1; then
    apt_get install -y --no-install-recommends curl ca-certificates git wget gnupg tmux sudo xz-utils qemu-guest-agent \
      || die "base package installation failed after retries"
  else
    apt_get install -y --no-install-recommends curl ca-certificates git wget gnupg tmux sudo xz-utils \
      || die "base package installation failed after retries"
  fi
fi
if [ "$COMPUTER_SUBSTRATE" = "proxmox-kvm" ]; then
  systemctl enable --now qemu-guest-agent \
    || die "qemu-guest-agent failed to start"
fi
ok "base packages present"
hermes_guest_phase base_ready

# Hivra pins no agent version: each launch installs the newest release its
# upstream publishes at this moment. After launch Hivra never changes it on its
# own; the owner updates it (the Update button, or the agent's own command).
# An operator can still pass an exact version through the environment.
npm_latest_version() {
  curl -fsSL --max-time 30 "https://registry.npmjs.org/$1/latest" 2>/dev/null \
    | python3 -I -c 'import json, re, sys
value = json.load(sys.stdin).get("version")
if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}", value): sys.exit(1)
print(value)'
}
latest_or_die() {
  local value
  value="$(with_retries npm_latest_version "$1")" || die "could not find the newest $1 release on npm"
  printf '%s\n' "$value"
}
if ! uses_standalone_access_base; then
  if [ -z "${CLAUDE_CODE_VERSION:-}" ]; then CLAUDE_CODE_VERSION="$(latest_or_die @anthropic-ai/claude-code)"; fi
  if [ -z "${CODEX_CLI_VERSION:-}" ]; then CODEX_CLI_VERSION="$(latest_or_die @openai/codex)"; fi
  [[ "$CLAUDE_CODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "CLAUDE_CODE_VERSION must be an x.y.z version"
  [[ "$CODEX_CLI_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "CODEX_CLI_VERSION must be an x.y.z version"
  ok "newest releases: Claude Code ${CLAUDE_CODE_VERSION}, Codex ${CODEX_CLI_VERSION}"
fi
case "$AGENT_KIND" in
  openclaw)
    if [ -z "${OPENCLAW_VERSION:-}" ]; then OPENCLAW_VERSION="$(latest_or_die openclaw)"; fi
    ok "newest OpenClaw release: ${OPENCLAW_VERSION}"
    ;;
  aeon)
    if [ -z "${AEON_REF:-}" ]; then
      AEON_REF="$(with_retries git ls-remote "${AEON_REPO_URL:-https://github.com/aaronjmars/aeon.git}" HEAD | awk 'NR == 1 { print $1 }')" \
        || die "could not find Aeon's newest commit"
    fi
    ok "newest Aeon commit: ${AEON_REF}"
    ;;
esac

if ! uses_standalone_access_base && [ -z "$ACCESS_HOSTNAME" ] && { ! command -v cloudflared >/dev/null 2>&1 || ! cloudflared --version 2>/dev/null | grep -Fq "$CLOUDFLARED_VERSION"; }; then
  say "installing verified cloudflared ${CLOUDFLARED_VERSION}"
  CLOUDFLARED_TMP="$(mktemp /tmp/cloudflared.XXXXXX)"
  trap 'rm -f -- "${CLOUDFLARED_TMP:-}"' EXIT
  curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --connect-timeout 15 --max-time 300 \
    "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64" \
    -o "$CLOUDFLARED_TMP"
  printf '%s  %s\n' "$CLOUDFLARED_LINUX_AMD64_SHA256" "$CLOUDFLARED_TMP" | sha256sum -c - >/dev/null \
    || die "cloudflared checksum verification failed"
  install -m 0755 "$CLOUDFLARED_TMP" /usr/local/bin/cloudflared
  rm -f -- "$CLOUDFLARED_TMP"
  trap - EXIT
  ok "installed $(cloudflared --version)"
fi
assert_caddy_destination() {
  local expected="$1" installed="$2"
  if [ -e "$installed" ] || [ -L "$installed" ]; then
    [ -f "$installed" ] && [ ! -L "$installed" ] && cmp -s "$expected" "$installed" \
      || die "existing Caddy binary differs; explicit repair required"
  fi
}

if [ -n "$ACCESS_HOSTNAME" ]; then
    # The printed version is not provenance. Always verify the pinned archive
    # and compare any existing binary before adopting it or publishing notices.
    say "installing verified Caddy ${CADDY_VERSION} for standalone HTTPS"
    CADDY_TMP_DIR="$(mktemp -d /tmp/hivra-caddy.XXXXXX)"
    trap 'rm -rf -- "${CADDY_TMP_DIR:-}"' EXIT
    curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --connect-timeout 15 --max-time 300 \
      "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_linux_amd64.tar.gz" \
      -o "$CADDY_TMP_DIR/caddy.tar.gz"
    printf '%s  %s\n' "$CADDY_LINUX_AMD64_SHA256" "$CADDY_TMP_DIR/caddy.tar.gz" | sha256sum -c - >/dev/null \
      || die "Caddy checksum verification failed"
    mkdir "$CADDY_TMP_DIR/unpacked"
    tar -xzf "$CADDY_TMP_DIR/caddy.tar.gz" -C "$CADDY_TMP_DIR/unpacked"
    [ "$(find "$CADDY_TMP_DIR/unpacked" -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort | tr '\n' ' ')" = "LICENSE README.md caddy " ] \
      || die "Caddy archive contents changed"
    [ -f "$CADDY_TMP_DIR/unpacked/LICENSE" ] && [ -f "$CADDY_TMP_DIR/unpacked/README.md" ] \
      && [ -f "$CADDY_TMP_DIR/unpacked/caddy" ] && [ ! -L "$CADDY_TMP_DIR/unpacked/caddy" ] \
      || die "Caddy archive layout is invalid"
    assert_caddy_destination "$CADDY_TMP_DIR/unpacked/caddy" /usr/local/bin/caddy
    install -m 0755 "$CADDY_TMP_DIR/unpacked/caddy" /usr/local/bin/caddy
    install -d -m 0755 /usr/share/doc/hivra-caddy
    install -m 0644 "$CADDY_TMP_DIR/unpacked/LICENSE" /usr/share/doc/hivra-caddy/LICENSE
    rm -rf -- "$CADDY_TMP_DIR"
    trap - EXIT
  install -d -o root -g root -m 0700 /var/lib/caddy
  ok "verified $(caddy version) for ${ACCESS_HOSTNAME}"
fi

# ===========================================================================
say "2/7  install stock bux into ${BUX_DIR} (dummy BU key, WITH_ZTK=0)"
# ===========================================================================
if uses_standalone_access_base; then
  # A plain computer must not depend on an agent distribution. Install only
  # the small host-side access base used by Files and the two terminals; the
  # contained desktop itself is installed later by remote-desktop/install-guest.py.
  if is_linux_computer; then
    say "installing standalone Linux Desktop access base"
  else
    say "installing standalone baked Hermes access base"
  fi
  if ! id "${AGENT_USER}" >/dev/null 2>&1; then
    useradd --create-home --home-dir "${AGENT_HOME}" --shell /bin/bash "${AGENT_USER}"
  fi
  [ "$(getent passwd "${AGENT_USER}" | cut -d: -f6)" = "${AGENT_HOME}" ] \
    || die "existing desktop user has an unexpected home"

  NODE_ROOT="/opt/hivra/node-v${NODE_VERSION}-linux-x64"
  NEED_CLOUDFLARED=0
  if [ -z "$ACCESS_HOSTNAME" ] && { ! command -v cloudflared >/dev/null 2>&1 || ! cloudflared --version 2>/dev/null | grep -Fq "$CLOUDFLARED_VERSION"; }; then
    NEED_CLOUDFLARED=1
  fi
  NEED_NODE=0
  if [ ! -x "${NODE_ROOT}/bin/node" ] || [ "$("${NODE_ROOT}/bin/node" --version 2>/dev/null || true)" != "v${NODE_VERSION}" ]; then
    [ "$HERMES_BAKED" != 1 ] || die "baked Hermes Node.js is missing or stale"
    [ ! -e "${NODE_ROOT}" ] || die "existing Node.js runtime differs from the pinned desktop runtime"
    NEED_NODE=1
  fi
  NEED_TTYD=0
  if [ ! -x /usr/local/bin/ttyd ] || ! /usr/local/bin/ttyd --version 2>&1 | grep -Fq "$TTYD_VERSION"; then
    [ "$HERMES_BAKED" != 1 ] || die "baked Hermes ttyd is missing or stale"
    NEED_TTYD=1
  fi

  if [ "$NEED_CLOUDFLARED" = 1 ] || [ "$NEED_NODE" = 1 ] || [ "$NEED_TTYD" = 1 ]; then
    STANDALONE_DL_DIR="$(mktemp -d /tmp/hivra-standalone-dl.XXXXXX)"
    trap 'rm -rf -- "${STANDALONE_DL_DIR:-}"' EXIT
    CF_PID="" NODE_PID="" TTYD_PID=""
    if [ "$NEED_CLOUDFLARED" = 1 ]; then
      say "downloading verified cloudflared ${CLOUDFLARED_VERSION}"
      (
        curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --connect-timeout 15 --max-time 300 \
          "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64" \
          -o "${STANDALONE_DL_DIR}/cloudflared" \
        && printf '%s  %s\n' "$CLOUDFLARED_LINUX_AMD64_SHA256" "${STANDALONE_DL_DIR}/cloudflared" | sha256sum -c - >/dev/null
      ) &
      CF_PID=$!
    fi
    if [ "$NEED_NODE" = 1 ]; then
      (
        curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --connect-timeout 15 --max-time 300 \
          "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
          -o "${STANDALONE_DL_DIR}/node.tar.xz" \
        && printf '%s  %s\n' "$NODE_LINUX_X64_SHA256" "${STANDALONE_DL_DIR}/node.tar.xz" | sha256sum -c - >/dev/null
      ) &
      NODE_PID=$!
    fi
    if [ "$NEED_TTYD" = 1 ]; then
      (
        curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 --connect-timeout 15 --max-time 300 \
          "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.x86_64" \
          -o "${STANDALONE_DL_DIR}/ttyd" \
        && printf '%s  %s\n' "$TTYD_LINUX_X64_SHA256" "${STANDALONE_DL_DIR}/ttyd" | sha256sum -c - >/dev/null
      ) &
      TTYD_PID=$!
    fi
    if [ -n "$CF_PID" ]; then
      wait "$CF_PID" || die "cloudflared checksum verification failed"
      install -o root -g root -m 0755 "${STANDALONE_DL_DIR}/cloudflared" /usr/local/bin/cloudflared
      ok "installed $(cloudflared --version)"
    fi
    if [ -n "$TTYD_PID" ]; then
      wait "$TTYD_PID" || die "ttyd binary checksum verification failed"
      install -o root -g root -m 0755 "${STANDALONE_DL_DIR}/ttyd" /usr/local/bin/ttyd
    fi
    if [ -n "$NODE_PID" ]; then
      wait "$NODE_PID" || die "Node.js archive checksum verification failed"
      install -d -m 0755 /opt/hivra
      NODE_TMP_DIR="$STANDALONE_DL_DIR"
      # Vendor archives carry build-machine numeric owners. Do not give a local
      # unprivileged UID ownership of the gateway's executable or its parents.
      # Keep the checksum-pinned archive modes: the private worker uses umask077,
      # but the bux service must still traverse and execute this root-owned tree.
    tar --no-same-owner -xJf "${NODE_TMP_DIR}/node.tar.xz" -C /opt/hivra
    fi
    rm -rf -- "$STANDALONE_DL_DIR"
    trap - EXIT
  fi
  for binary in node npm npx corepack; do
    [ -x "${NODE_ROOT}/bin/${binary}" ] || die "pinned Node.js archive is incomplete"
    ln -sfn "${NODE_ROOT}/bin/${binary}" "/usr/local/bin/${binary}"
  done
  [ "$(node --version)" = "v${NODE_VERSION}" ] || die "pinned Node.js runtime is unavailable"
  install -d -o root -g root -m 0755 "${BUX_DIR}" /var/log/bux
  cat > /etc/systemd/system/bux-ttyd.service <<'UNIT'
[Unit]
Description=Hivra computer terminal
After=network-online.target

[Service]
User=bux
Group=bux
WorkingDirectory=/home/bux
Environment=HOME=/home/bux
Environment=PATH=/usr/local/bin:/usr/bin:/bin
RuntimeDirectory=hivra-terminal
RuntimeDirectoryMode=0700
ExecStart=/usr/local/bin/ttyd -i /run/hivra-terminal/ttyd.sock -W /usr/local/bin/hivra-agent-shell
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
  chmod 0644 /etc/systemd/system/bux-ttyd.service
  ok "standalone desktop base ready (Node.js v${NODE_VERSION}, ttyd ${TTYD_VERSION})"
else
# bux's systemd units hardcode /opt/bux/agent/* in their ExecStart lines, so the
# repo MUST live at /opt/bux. We clone there (not curl|bash) so the installer
# runs from a real checkout and our re-runs are deterministic.
read_bux_checkout_head() {
  local checkout_uid git_uid agent_uid
  [ ! -L "${BUX_DIR}" ] && [ ! -L "${BUX_DIR}/.git" ] \
    || die "bux checkout must not be a symlink"
  checkout_uid="$(stat -c '%u' "${BUX_DIR}")" || return 1
  git_uid="$(stat -c '%u' "${BUX_DIR}/.git")" || return 1
  [ "$checkout_uid" = "$git_uid" ] || die "bux checkout ownership differs from its git directory"
  if [ "$checkout_uid" = 0 ]; then
    git -C "${BUX_DIR}" rev-parse HEAD
  else
    agent_uid="$(id -u "${AGENT_USER}")" || return 1
    [ "$checkout_uid" = "$agent_uid" ] || die "bux checkout has an unexpected owner"
    # The stock installer hands this checkout to bux. Read it as that owner on
    # replay, without disabling Git's ownership checks or changing global trust.
    sudo -H -u "${AGENT_USER}" -- git -C "${BUX_DIR}" rev-parse HEAD
  fi
}
BUX_CHECKOUT_CREATED=0
if [ ! -e "${BUX_DIR}" ] && [ ! -L "${BUX_DIR}" ]; then
  # Only newly created public source gets public modes. Never relax a retained
  # checkout, private worker journal, launch payload or credential directory.
  ( umask 022
    mkdir "${BUX_DIR}"
    git -C "${BUX_DIR}" init -q
    git -C "${BUX_DIR}" remote add origin https://github.com/browser-use/bux
    with_retries git -C "${BUX_DIR}" fetch --depth 1 origin "${BUX_REF}"
    git -C "${BUX_DIR}" checkout -q --detach FETCH_HEAD
  )
  BUX_CHECKOUT_CREATED=1
  ok "checked out browser-use/bux@${BUX_REF} -> ${BUX_DIR}"
else
  [ -d "${BUX_DIR}/.git" ] && [ -f "${BUX_DIR}/install.sh" ] \
    || die "existing ${BUX_DIR} is not a complete verifiable bux checkout"
  BUX_HEAD="$(read_bux_checkout_head)" || die "could not verify the existing bux checkout as its owner"
  [ "$BUX_HEAD" = "$BUX_REF" ] || die "existing bux checkout is ${BUX_HEAD:-unknown}; expected ${BUX_REF}"
  ok "verified existing browser-use/bux@${BUX_REF}"
fi

run_public_bootstrap() (
  # Package keyrings and executables must be readable/executable by their
  # service users. Scope this to fixed public installs, with no inherited keys,
  # Telegram settings or shell hooks. The enclosing worker keeps umask 077.
  umask 022
  exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    HOME=/root LANG=C.UTF-8 "$@"
)

ensure_bux_installed() {
if [ "${BUX_BAKED:-0}" != 1 ] && id "${AGENT_USER}" >/dev/null 2>&1 && [ -x /usr/bin/claude ]; then
  ok "bux already installed (user ${AGENT_USER} + claude present); skipping installer"
else
  # HEAD identifies the checkout, not its mutable working-tree bytes. Never
  # re-execute an existing user-customizable installer as root. A damaged base
  # (or a dashboard runtime which stripped the coding CLIs) needs trusted repair.
  [ "$BUX_CHECKOUT_CREATED" = 1 ] \
    || die "existing bux base is incomplete; trusted base repair is required"
  if [ "${BUX_BAKED:-0}" = 1 ]; then
    python3 -I "$SRC_DIR/hivra-bux-bake.py" patch "${BUX_DIR}/install.sh" \
      || die "could not apply the baked dependency bypass to the reviewed bux installer"
  fi
  # Only the checkout created by this invocation is eligible for root execution.
  # Point its two CLI downloads at the newest releases found above, so the
  # version installed is the one Hivra records.
  sed -i -E \
    "s#npm install -g @anthropic-ai/claude-code(@[^[:space:]\\]+)?#npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}#" \
    "${BUX_DIR}/install.sh"
  sed -i -E \
    "s#npm install -g @openai/codex(@[^[:space:]\\]+)?#npm install -g @openai/codex@${CODEX_CLI_VERSION}#" \
    "${BUX_DIR}/install.sh"
  grep -Fq "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "${BUX_DIR}/install.sh" \
    || die "could not pin Claude Code in the reviewed bux installer"
  grep -Fq "@openai/codex@${CODEX_CLI_VERSION}" "${BUX_DIR}/install.sh" \
    || die "could not pin Codex in the reviewed bux installer"
  # WITH_ZTK=0 skips the optional Zig token-killer build. BROWSER_USE_API_KEY is
  # hard-required by install.sh even though we self-host the browser, so we pass a
  # dummy — the cloud keeper it would feed gets disabled in step 4 anyway. The
  # installer also pre-installs the codex CLI for the bux user.
  say "running bux installer (this builds Node 24, ttyd, the bux user, claude+codex, skills)"
  ( cd "${BUX_DIR}" && run_public_bootstrap env \
      BROWSER_USE_API_KEY=local \
      WITH_ZTK=0 \
      BUX_REF="${BUX_REF}" \
      ./install.sh )
  ok "bux installed"
fi
}
ensure_bux_installed

if ! claude --version 2>/dev/null | grep -Fq "$CLAUDE_CODE_VERSION"; then
  with_retries run_public_bootstrap npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    || die "failed to install Claude Code ${CLAUDE_CODE_VERSION}"
fi

# Sanity: the installer should have produced these. Fail loud if not.
id "${AGENT_USER}" >/dev/null 2>&1 || die "agent user ${AGENT_USER} not created by installer"
[ -x /usr/bin/claude ] || die "claude CLI not found at /usr/bin/claude after installer"
[ -x /usr/bin/node ]   || die "node not found at /usr/bin/node after installer"
fi

prepare_linux_desktop_workspace() {
  is_linux_computer || return 0
  local workspace="${AGENT_HOME}/Hivra" owner expected_owner mode
  expected_owner="$(id -u "${AGENT_USER}"):$(id -g "${AGENT_USER}")"
  if [ ! -e "$workspace" ] && [ ! -L "$workspace" ]; then
    install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "$workspace"
  else
    [ ! -L "$workspace" ] && [ -d "$workspace" ] \
      || die "Linux Desktop workspace must be a real directory"
    owner="$(stat -c '%u:%g' "$workspace")" \
      || die "Linux Desktop workspace ownership is unavailable"
    mode="$(stat -c '%a' "$workspace")" \
      || die "Linux Desktop workspace mode is unavailable"
    [ "$owner" = "$expected_owner" ] \
      || die "Linux Desktop workspace has an unexpected owner"
    [[ "$mode" =~ ^[0-7]{3,4}$ ]] && (( (8#$mode & 0022) == 0 )) \
      || die "Linux Desktop workspace is group/other writable"
  fi
  ok "Linux Desktop workspace ready: ${workspace}"
}
prepare_linux_desktop_workspace
# For codex boxes, make sure the installer's codex pre-install actually landed.
if [ "$AGENT_KIND" = "codex" ]; then
  if [ -x "${AGENT_HOME}/.npm-global/bin/codex" ]; then
    ok "codex CLI present ($(sudo -u "${AGENT_USER}" env HOME="${AGENT_HOME}" "${AGENT_HOME}/.npm-global/bin/codex" --version 2>/dev/null || echo present))"
  else
    say "codex CLI absent — installing @openai/codex for ${AGENT_USER}"
    with_retries sudo -iu "${AGENT_USER}" bash -lc "npm i -g --prefix \"\$HOME/.npm-global\" @openai/codex@${CODEX_CLI_VERSION}" \
      || die "failed to install @openai/codex for ${AGENT_USER}"
    ok "codex CLI installed"
  fi
  # The gateway, terminal shell and CLI updater all run this exact path, so a
  # codex found elsewhere on the login PATH is not good enough.
  CODEX_BIN_PATH="${AGENT_HOME}/.npm-global/bin/codex"
  [ -x "$CODEX_BIN_PATH" ] \
    || die "codex CLI is not at ${CODEX_BIN_PATH}, where chat, terminal and updates expect it"
  sudo -u "${AGENT_USER}" env HOME="${AGENT_HOME}" "$CODEX_BIN_PATH" --version 2>/dev/null | grep -Fq "$CODEX_CLI_VERSION" \
    || die "Codex CLI version does not match ${CODEX_CLI_VERSION}"
  sudo -u "${AGENT_USER}" env HOME="${AGENT_HOME}" python3 -I - < "$SRC_DIR/hivra-codex-config-pin.py" >/dev/null \
    || die "could not turn off the Codex startup update check"
  ok "codex ${CODEX_CLI_VERSION} installed (startup update check off; the owner updates it)"
fi
install -d -o root -g root -m 0755 /var/log/bux

# ===========================================================================
say "3/7  Google Chrome stable (.deb, NOT snap) — browser-enabled boxes"
# ===========================================================================
if [ "$WANT_BROWSER" = 1 ]; then
  # Chrome stays on CHROME_VERSION (chrome-pin.json) until Hivra moves the pin: the .deb's postinst
  # adds Google's apt repository unless /etc/default/google-chrome already says not
  # to (Google's documented switch), and an apt upgrade then replaces the binary
  # under the running browser, which Chrome reports as "Finish update". A hold on an
  # older install would also refuse the pinned .deb below, so lift it first.
  printf '%s\n' 'repo_add_once="false"' 'repo_reenable_on_distupgrade="false"' > /etc/default/google-chrome
  chmod 0644 /etc/default/google-chrome
  apt-mark unhold google-chrome-stable >/dev/null 2>&1 || true
  if dpkg-query -W -f='${Version}' google-chrome-stable 2>/dev/null | grep -Fxq "$CHROME_VERSION"; then
    ok "verified google-chrome-stable ${CHROME_VERSION}"
  else
    CHROME_TMP="$(mktemp /tmp/google-chrome.XXXXXX.deb)"
    trap 'rm -f -- "${CHROME_TMP:-}"' EXIT
    curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 \
      "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${CHROME_VERSION}_amd64.deb" \
      -o "$CHROME_TMP"
    printf '%s  %s\n' "$CHROME_LINUX_AMD64_SHA256" "$CHROME_TMP" | sha256sum -c - >/dev/null \
      || die "Chrome checksum verification failed"
    apt_get install -y "$CHROME_TMP"
    rm -f -- "$CHROME_TMP"
    trap - EXIT
    dpkg-query -W -f='${Version}' google-chrome-stable 2>/dev/null | grep -Fxq "$CHROME_VERSION" \
      || die "Chrome version does not match ${CHROME_VERSION}"
    ok "installed verified google-chrome-stable ${CHROME_VERSION}"
  fi
  rm -f /etc/apt/sources.list.d/google-chrome.sources /etc/apt/sources.list.d/google-chrome.list
  apt-mark hold google-chrome-stable >/dev/null
  # Machine-level Chrome policy for the agent's browser. Any mandatory machine
  # policy makes Chrome treat itself as managed, which turns off its outdated-build
  # detector (the "Can't update Chrome" bubble and "Finish update" chip that a
  # pinned build trips eight weeks after it was built); the policies themselves
  # only silence the default-browser prompt, promotional tabs, browser sign-in and
  # the unsupported-OS warning. Nothing here touches the sandbox or site isolation.
  # The runtime updater (hivra-guest-runtime-update.sh) writes the identical text.
  CHROME_POLICY_JSON='{"DefaultBrowserSettingEnabled":false,"PromotionsEnabled":false,"BrowserSignin":0,"SuppressUnsupportedOSWarning":true}'
  install -d -o root -g root -m 0755 /etc/opt/chrome /etc/opt/chrome/policies /etc/opt/chrome/policies/managed
  printf '%s\n' "$CHROME_POLICY_JSON" > /etc/opt/chrome/policies/managed/hivra-browser.json
  chmod 0644 /etc/opt/chrome/policies/managed/hivra-browser.json
  ok "google-chrome-stable held at ${CHROME_VERSION}; managed browser policy written"
  # Live-view stack: Xvfb (virtual display) + x11vnc + noVNC/websockify so the
  # agent's headful Chrome can be streamed into the dashboard Browser tab.
  apt_get install -y xvfb x11vnc novnc websockify
  ok "installed browser-view stack (xvfb x11vnc novnc websockify)"
else
  ok "browser off — skipping Chrome"
fi

# ===========================================================================
say "4/7  self-hosted browser overlay (replaces the BU Cloud keeper) — browser-enabled boxes"
# ===========================================================================
# Disable + remove the cloud keeper unit the base image enabled regardless of
# WANT_BROWSER: browser-enabled boxes use bux-local-browser.service instead, and
# browserless kinds (agent-zero, codex, aeon, openclaw, hermes, ...) must not
# leave the cloud keeper crash-looping in the background. On a fresh box it is a
# SYMLINK at /etc/systemd/system/bux-browser-keeper.service ->
# /opt/bux/agent/bux-browser-keeper.service; disabling drops the symlink.
if systemctl list-unit-files 2>/dev/null | grep -q '^bux-browser-keeper\.service' \
   || [ -e /etc/systemd/system/bux-browser-keeper.service ]; then
  systemctl disable --now bux-browser-keeper.service >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/bux-browser-keeper.service
  ok "cloud keeper (bux-browser-keeper.service) disabled + unit link removed"
else
  ok "cloud keeper already absent"
fi
# The keeper can already sit in `systemctl --failed` (it exits non-zero at
# boot before this runs); deleting the unit file alone leaves that state
# loaded forever and the surface watchdog reports it every cooldown. Clear
# it whether or not the file was still present this run.
systemctl daemon-reload >/dev/null 2>&1 || true
systemctl reset-failed bux-browser-keeper.service >/dev/null 2>&1 || true

if [ "$WANT_BROWSER" = 1 ]; then

  # Drop in the local keeper script (current working copy from box 1099).
  install -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 \
    "$SRC_DIR/local-browser-keeper.py" "${BUX_DIR}/local-browser-keeper.py"
  ok "installed ${BUX_DIR}/local-browser-keeper.py"

  # Pre-create the NON-default profile dir. Chrome 136+ refuses remote-debugging
  # on the default ~/.config/google-chrome profile, so we always use a custom one.
  install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0700 "${PROFILE_DIR}"
  install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${AGENT_HOME}/.claude"
  ok "profile dir ${PROFILE_DIR} ready"

  # Install the local-browser unit, templated with the chosen profile dir + port.
  sed \
    -e "s#^User=.*#User=${AGENT_USER}#" \
    -e "s#^Group=.*#Group=${AGENT_USER}#" \
    -e "s#^Environment=BUX_LOCAL_PROFILE_DIR=.*#Environment=BUX_LOCAL_PROFILE_DIR=${PROFILE_DIR}#" \
    "$SRC_DIR/bux-local-browser.service" > /etc/systemd/system/bux-local-browser.service
  if [ "${CDP_PORT}" != "9222" ]; then
    sed -i "/^Environment=BUX_LOCAL_PROFILE_DIR=/a Environment=BUX_LOCAL_CDP_PORT=${CDP_PORT}" \
      /etc/systemd/system/bux-local-browser.service
  fi
  chmod 0644 /etc/systemd/system/bux-local-browser.service

  # --- live browser view: Xvfb + x11vnc + noVNC, and run Chrome HEADFUL on it ---
  # The chat server proxies /vnc -> noVNC (:6080). x11vnc + websockify bind to
  # localhost only; the box tunnel is the access boundary (same as the terminals).
  cat > /etc/systemd/system/hivra-xvfb.service <<'UNIT'
[Unit]
Description=Hivra Xvfb virtual display :99 (browser view)
After=network.target
[Service]
ExecStart=/usr/bin/Xvfb :99 -screen 0 1280x720x24 -ac -nolisten tcp
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
  cat > /etc/systemd/system/hivra-x11vnc.service <<'UNIT'
[Unit]
Description=Hivra x11vnc on :99
After=hivra-xvfb.service
Requires=hivra-xvfb.service
[Service]
ExecStartPre=/bin/sleep 1
ExecStart=/usr/bin/x11vnc -display :99 -forever -shared -nopw -rfbport 5900 -localhost -noxdamage -quiet
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
  cat > /etc/systemd/system/hivra-novnc.service <<'UNIT'
[Unit]
Description=Hivra noVNC (websockify) on :6080
After=hivra-x11vnc.service
Requires=hivra-x11vnc.service
[Service]
ExecStart=/usr/bin/websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
  # Drop-in makes the keeper launch Chrome headful on :99 (it reads HIVRA_BROWSER_VIEW).
  install -d -m 0755 /etc/systemd/system/bux-local-browser.service.d
  cat > /etc/systemd/system/bux-local-browser.service.d/hivra-view.conf <<'UNIT'
[Unit]
Requires=hivra-xvfb.service
After=hivra-xvfb.service
[Service]
Environment=HIVRA_BROWSER_VIEW=1
Environment=DISPLAY=:99
UNIT
  ok "installed browser-view units (hivra-xvfb/x11vnc/novnc + keeper headful drop-in)"
else
  ok "browser off — skipping browser overlay"
fi

# ===========================================================================
say "5/7  Hivra authenticated access gateway (${AGENT_KIND})"
# ===========================================================================
if [ "$AGENT_KIND" != "deepseek-harness" ]; then
install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${BUX_DIR}/hivra-chat"
for f in server.js llm-application.js guarded-files.cjs agent-zero-editor.cjs import-state.cjs chat-runs.cjs index.html app.js; do
  install -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0644 \
    "$SRC_DIR/hivra-chat/$f" "${BUX_DIR}/hivra-chat/$f"
done
if [ "$PROVIDER_DESKTOP_PREPARE_ONLY" = 1 ]; then
  # Provider workspace access has a separate owner/session protocol. Install its
  # complete fixed closure only on this once-only desktop preparation path.
  for f in workspace-access-policy.cjs workspace-sessions.cjs workspace-control.cjs workspace-router.cjs workspace-handoff.cjs; do
    install -o root -g root -m 0644 "$SRC_DIR/hivra-chat/$f" "${BUX_DIR}/hivra-chat/$f"
  done
  chown root:root "${BUX_DIR}" "${BUX_DIR}/hivra-chat"
  chmod 0755 "${BUX_DIR}" "${BUX_DIR}/hivra-chat"
  for f in server.js llm-application.js guarded-files.cjs agent-zero-editor.cjs import-state.cjs chat-runs.cjs index.html app.js; do
    chown root:root "${BUX_DIR}/hivra-chat/$f"
  done
fi
ok "deployed ${BUX_DIR}/hivra-chat/{server.js,llm-application.js,chat-runs.cjs,index.html,app.js}"
fi

# Record which CLI the chat server should drive. The server reads
# ~/.hivra/agent-kind (and we ALSO set HIVRA_AGENT_KIND on the unit as a belt).
install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${AGENT_HOME}/.hivra"
printf '%s\n' "${AGENT_KIND}" > "${AGENT_HOME}/.hivra/agent-kind"
chown "${AGENT_USER}:${AGENT_USER}" "${AGENT_HOME}/.hivra/agent-kind"
ok "agent kind recorded: ${AGENT_HOME}/.hivra/agent-kind = ${AGENT_KIND}"

# Claude Code on Hivra credits: point the vanilla CLI at Hivra's Anthropic
# Messages route (which reaches Venice and bills the user's credits) through
# its own documented settings.json env. Every model tier maps to the chosen
# model so side requests never ask for a model the route cannot serve. With
# no managed key the box keeps native `claude auth login` sign-in.
configure_claude_managed_model() {
  [ "$AGENT_KIND" = "claude" ] || return 0
  [ -n "${HIVRA_MODEL_KEY:-}" ] || return 0
  printf '%s' "${HIVRA_MODEL_KEY}" | grep -qE '^[A-Za-z0-9_-]+$' \
    || die "managed model key has an invalid format"
  local base="${HIVRA_MODEL_BASE_URL:-}" model="${HIVRA_HERMES_MODEL:-claude-sonnet-4-6}"
  [[ "$base" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/api/managed-venice/anthropic$ ]] \
    || die "Claude Code managed model base URL is invalid"
  [[ "$model" =~ ^[A-Za-z0-9._:-]{1,120}$ ]] \
    || die "Claude Code managed model name is invalid"
  install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${AGENT_HOME}/.claude"
  local settings="${AGENT_HOME}/.claude/settings.json"
  HIVRA_CC_SETTINGS="$settings" HIVRA_CC_BASE="$base" HIVRA_CC_MODEL="$model" \
    HIVRA_CC_KEY="${HIVRA_MODEL_KEY}" python3 -I -B - <<'PY' || die "could not write Claude Code model settings"
import json, os
path = os.environ["HIVRA_CC_SETTINGS"]
try:
    with open(path) as f:
        data = json.load(f)
    if not isinstance(data, dict):
        data = {}
except (OSError, ValueError):
    data = {}
env = data.get("env") if isinstance(data.get("env"), dict) else {}
model = os.environ["HIVRA_CC_MODEL"]
env.update({
    "ANTHROPIC_BASE_URL": os.environ["HIVRA_CC_BASE"],
    "ANTHROPIC_AUTH_TOKEN": os.environ["HIVRA_CC_KEY"],
    "ANTHROPIC_MODEL": model,
    "ANTHROPIC_DEFAULT_OPUS_MODEL": model,
    "ANTHROPIC_DEFAULT_SONNET_MODEL": model,
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": model,
    "ANTHROPIC_DEFAULT_FABLE_MODEL": model,
    "ANTHROPIC_SMALL_FAST_MODEL": model,
    "CLAUDE_CODE_SUBAGENT_MODEL": model,
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
})
data["env"] = env
tmp = path + ".tmp"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
os.replace(tmp, path)
PY
  chown "${AGENT_USER}:${AGENT_USER}" "$settings"
  chmod 600 "$settings"
  ok "Claude Code set to Hivra credits (model ${model})"
}
configure_claude_managed_model

# Codex discovers skills from ~/.agents/skills (per OpenAI's skills spec); bux
# only installs the cdp (browser-harness-js) skill into ~/.claude/skills. Same
# SKILL.md format — symlink it across so codex can drive the box browser too.
if [ "$AGENT_KIND" = "codex" ] && [ -d "${AGENT_HOME}/.claude/skills/cdp" ]; then
  install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${AGENT_HOME}/.agents" "${AGENT_HOME}/.agents/skills"
  ln -sfn "${AGENT_HOME}/.claude/skills/cdp" "${AGENT_HOME}/.agents/skills/cdp"
  chown -h "${AGENT_USER}:${AGENT_USER}" "${AGENT_HOME}/.agents/skills/cdp"
  ok "cdp skill shared into ${AGENT_HOME}/.agents/skills (codex skill discovery)"
fi

# Box API token gating the introspection endpoints (sessions/files/skills). The
# orchestrator reads it back + the dashboard stores + passes it as a Bearer.
if [ ! -s "${AGENT_HOME}/.hivra/api-token" ]; then
  head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "${AGENT_HOME}/.hivra/api-token"
  chown "${AGENT_USER}:${AGENT_USER}" "${AGENT_HOME}/.hivra/api-token"
  chmod 600 "${AGENT_HOME}/.hivra/api-token"
fi
ok "box API token ready: ${AGENT_HOME}/.hivra/api-token"

# The surface watchdog's shared proof it is the box's own monitor (the gateway
# exempts only a loopback probe carrying it — proxied remote callers can never
# know it). Owner-only like the api-token.
if [ -L "${AGENT_HOME}/.hivra/surface-watchdog-key" ] || [ ! -f "${AGENT_HOME}/.hivra/surface-watchdog-key" ] || [ ! -s "${AGENT_HOME}/.hivra/surface-watchdog-key" ]; then
  # Create the key as the agent user with O_EXCL|O_NOFOLLOW so root never
  # performs directory creation, chown, or rename inside an agent-owned dir.
  runuser -u "${AGENT_USER}" -- python3 -I -B -c '
import os, secrets, sys
target = sys.argv[1]
parent = os.path.dirname(target)
os.makedirs(parent, mode=0o700, exist_ok=True)
token = secrets.token_hex(32).encode("ascii")
for _ in range(16):
    tmp = os.path.join(parent, ".watchdog-key." + secrets.token_hex(8))
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        continue
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, token)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, target)
    break
else:
    raise SystemExit("failed to stage watchdog key")
' "${AGENT_HOME}/.hivra/surface-watchdog-key"
fi

# Install the chat unit, templated with the chosen port + agent user/home/kind.
if [ "$AGENT_KIND" != "deepseek-harness" ] && [ "$PROVIDER_DESKTOP_PREPARE_ONLY" != 1 ]; then
NODE_BIN="$(command -v node)"
[ -x "$NODE_BIN" ] || die "node runtime is unavailable for the Hivra gateway"
sed \
  -e "s#^User=.*#User=${AGENT_USER}#" \
  -e "s#^Group=.*#Group=${AGENT_USER}#" \
  -e "s#^WorkingDirectory=.*#WorkingDirectory=${BUX_DIR}/hivra-chat#" \
  -e "s#^Environment=HOME=.*#Environment=HOME=${AGENT_HOME}#" \
  -e "s#^Environment=HIVRA_CHAT_PORT=.*#Environment=HIVRA_CHAT_PORT=${HIVRA_CHAT_PORT}#" \
  -e "s#^Environment=BUX_LOCAL_CDP_PORT=.*#Environment=BUX_LOCAL_CDP_PORT=${CDP_PORT}#" \
  -e "s#^ExecStart=.*#ExecStart=${NODE_BIN} ${BUX_DIR}/hivra-chat/server.js#" \
  "$SRC_DIR/bux-hivra-chat.service" > /etc/systemd/system/bux-hivra-chat.service
# Ensure HIVRA_AGENT_KIND is present on the unit (add or rewrite).
if grep -q '^Environment=HIVRA_AGENT_KIND=' /etc/systemd/system/bux-hivra-chat.service; then
  sed -i "s#^Environment=HIVRA_AGENT_KIND=.*#Environment=HIVRA_AGENT_KIND=${AGENT_KIND}#" \
    /etc/systemd/system/bux-hivra-chat.service
else
  sed -i "/^Environment=HIVRA_CHAT_PORT=/a Environment=HIVRA_AGENT_KIND=${AGENT_KIND}" \
    /etc/systemd/system/bux-hivra-chat.service
fi
if is_linux_computer; then
  sed -i "/^Environment=HIVRA_AGENT_KIND=/a Environment=HIVRA_WORKSPACE_ROOT=${AGENT_HOME}/Hivra" \
    /etc/systemd/system/bux-hivra-chat.service
fi
chmod 0644 /etc/systemd/system/bux-hivra-chat.service
ok "installed /etc/systemd/system/bux-hivra-chat.service (port ${HIVRA_CHAT_PORT}, kind ${AGENT_KIND})"
fi
hermes_guest_phase proxy_unit_written
# Chat turns run in detached runner processes (hivra-chat/chat-runs.cjs). A
# gateway restart (runtime update, crash) must stop only the gateway itself and
# leave in-flight agent runs working; the restarted gateway adopts them.
case "$AGENT_KIND" in
  claude|codex|generic)
    if [ "$PROVIDER_DESKTOP_PREPARE_ONLY" != 1 ]; then
      install -d -o root -g root -m 0755 /etc/systemd/system/bux-hivra-chat.service.d
      printf '%s\n' '[Service]' 'KillMode=process' > /etc/systemd/system/bux-hivra-chat.service.d/10-hivra-detached-runs.conf
      chmod 0644 /etc/systemd/system/bux-hivra-chat.service.d/10-hivra-detached-runs.conf
      ok "chat runs survive gateway restarts (KillMode=process drop-in)"
    fi
    ;;
esac

# The surface watchdog probes each agent app's real user path through the
# gateway (for Agent Zero: login -> entry -> CSRF contract), restarts the
# owning service when the surface stays down past a bounded window, and records
# crash-looping units. It honours the same managed-update lock the gateway's
# hold page uses, so it never fights a legitimate app update.
install -d -o root -g "${AGENT_USER}" -m 0750 /var/lib/hivra/surface-watchdog
install -o root -g root -m 0755 "$SRC_DIR/hivra-surface-watchdog.py" /var/lib/hivra/hivra-surface-watchdog.py
install -o root -g root -m 0644 "$SRC_DIR/hivra-surface-watchdog.service" /etc/systemd/system/hivra-surface-watchdog.service
ok "surface watchdog installed (probes the real user path, restarts wedged app units)"

# Narrow root helper so the chat server (runs as ${AGENT_USER}, no general sudo)
# can (de)activate the bux Telegram bot via a SCOPED NOPASSWD sudoers rule.
if [ -f "$SRC_DIR/hivra-tg-apply" ]; then
  install -o root -g root -m 0755 "$SRC_DIR/hivra-tg-apply" /usr/local/bin/hivra-tg-apply
  printf '%s ALL=(root) NOPASSWD: /usr/local/bin/hivra-tg-apply\n' "${AGENT_USER}" > /etc/sudoers.d/hivra-tg
  chmod 0440 /etc/sudoers.d/hivra-tg
  if ! visudo -cf /etc/sudoers.d/hivra-tg >/dev/null 2>&1; then warn "hivra-tg sudoers invalid; removing"; rm -f /etc/sudoers.d/hivra-tg; fi
  ok "Telegram connect helper + scoped sudoers installed"
fi

# Narrow root helper so the chat server can turn browser automation (Chrome +
# the live-view stack) on/off — disabling runs the box ~1 CPU / 2 GB leaner.
# Browser-enabled boxes only (claude or codex with the overlay on).
if [ "$WANT_BROWSER" = 1 ] && [ -f "$SRC_DIR/hivra-browser-apply" ]; then
  install -o root -g root -m 0755 "$SRC_DIR/hivra-browser-apply" /usr/local/bin/hivra-browser-apply
  printf '%s ALL=(root) NOPASSWD: /usr/local/bin/hivra-browser-apply\n' "${AGENT_USER}" > /etc/sudoers.d/hivra-browser
  chmod 0440 /etc/sudoers.d/hivra-browser
  if ! visudo -cf /etc/sudoers.d/hivra-browser >/dev/null 2>&1; then warn "hivra-browser sudoers invalid; removing"; rm -f /etc/sudoers.d/hivra-browser; fi
  ok "browser-automation toggle helper + scoped sudoers installed"
fi

# Optional Claude app on an Ubuntu Desktop computer. Nothing here installs or
# starts the app: the root helper, its supervisor unit (inert until the owner
# adds the app) and the vetted package pin are put in place, and the gateway
# reaches the helper only through the four exact commands below. The managed
# Proxmox lane only; provider desktops do not run this gateway.
if [ "$AGENT_KIND" = "linux-desktop" ] && [ "$PROVIDER_DESKTOP_PREPARE_ONLY" != 1 ]; then
  install -o root -g root -m 0755 "$SRC_DIR/hivra-claude-app.py" /usr/local/bin/hivra-claude-app
  install -o root -g root -m 0644 "$SRC_DIR/hivra-claude-app.service" /etc/systemd/system/hivra-claude-app.service
  install -d -o root -g root -m 0755 /usr/local/share/hivra
  install -o root -g root -m 0644 "$SRC_DIR/claude-desktop-pin.json" /usr/local/share/hivra/claude-desktop-pin.json
  printf '%s\n' \
    "${AGENT_USER} ALL=(root) NOPASSWD: /usr/local/bin/hivra-claude-app status, /usr/local/bin/hivra-claude-app install, /usr/local/bin/hivra-claude-app mode app, /usr/local/bin/hivra-claude-app mode desktop, /usr/local/bin/hivra-claude-app remove, /usr/local/bin/hivra-claude-app clipboard on, /usr/local/bin/hivra-claude-app clipboard off, /usr/local/bin/hivra-claude-app clipboard-put, /usr/local/bin/hivra-claude-app clipboard-get" \
    > /etc/sudoers.d/hivra-claude-app
  chmod 0440 /etc/sudoers.d/hivra-claude-app
  if ! visudo -cf /etc/sudoers.d/hivra-claude-app >/dev/null 2>&1; then warn "hivra-claude-app sudoers invalid; removing"; rm -f /etc/sudoers.d/hivra-claude-app; fi
  systemctl daemon-reload
  ok "Claude app helper + scoped sudoers installed (nothing started)"
fi

# ===========================================================================
if [ "$AGENT_KIND" = "aeon" ]; then
say "5b/7  Aeon dashboard (hosted Next.js; tasks run on the user's own GitHub Actions)"
# ===========================================================================
# GitHub CLI — Aeon shells out to `gh` for auth + every GitHub API call.
# The image may already carry a newer gh (installing the pinned .deb over it
# is a downgrade apt refuses under -y). Any installed gh at or above the pin
# is kept as is.
gh_at_least_pin() {
  local installed
  installed="$(dpkg-query -W -f='${Version}' gh 2>/dev/null || true)"
  [ -n "$installed" ] && dpkg --compare-versions "$installed" ge "$GH_VERSION"
}
if ! gh_at_least_pin; then
  GH_TMP="$(mktemp /tmp/github-cli.XXXXXX.deb)"
  trap 'rm -f -- "${GH_TMP:-}"' EXIT
  curl --fail --location --proto '=https' --tlsv1.2 --retry 3 --retry-connrefused --retry-delay 3 \
    "https://cli.github.com/packages/pool/main/g/gh/gh_${GH_VERSION}_amd64.deb" \
    -o "$GH_TMP"
  printf '%s  %s\n' "$GH_LINUX_AMD64_SHA256" "$GH_TMP" | sha256sum -c - >/dev/null \
    || die "GitHub CLI checksum verification failed"
  apt_get install -y "$GH_TMP"
  rm -f -- "$GH_TMP"
  trap - EXIT
fi
gh_at_least_pin || die "GitHub CLI is older than ${GH_VERSION}"
ok "verified gh $(dpkg-query -W -f='${Version}' gh) (at least ${GH_VERSION})"

# The dashboard's RUNTIME footprint is tiny (~200 MB), but a one-time `next build`
# peaks much higher. Ensure a swapfile exists so the build can spill instead of
# OOMing on a small (0.5 CPU / 1 GB) box. Persisted via fstab.
if ! swapon --show=NAME --noheadings 2>/dev/null | grep -q .; then
  fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null 2>&1 || true
  swapon /swapfile 2>/dev/null || true
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "2G swapfile enabled (build headroom for small boxes)"
else
  ok "swap already present"
fi

AEON_DIR="${AGENT_HOME}/aeon"
AEON_DASH="${AEON_DIR}/apps/dashboard"     # the Next.js dashboard lives here
AEON_PORT="${AEON_DASHBOARD_PORT:-5555}"
AEON_REPO_URL="${AEON_REPO_URL:-https://github.com/aaronjmars/aeon.git}"
[[ "$AEON_REF" =~ ^[0-9a-f]{40}$ ]] || die "AEON_REF must be a full 40-character commit SHA"
# Clone the Aeon template. The user repoints it at their own fork (and sets the
# default repo) from inside Aeon's dashboard after connecting GitHub. Idempotent.
if [ ! -d "${AEON_DIR}/.git" ]; then
  install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${AEON_DIR}"
  sudo -u "${AGENT_USER}" git -C "${AEON_DIR}" init -q
  sudo -u "${AGENT_USER}" git -C "${AEON_DIR}" remote add origin "${AEON_REPO_URL}"
  sudo -u "${AGENT_USER}" git -C "${AEON_DIR}" fetch --depth 1 origin "${AEON_REF}" \
    || die "failed to fetch aeon commit ${AEON_REF}"
  sudo -u "${AGENT_USER}" git -C "${AEON_DIR}" checkout -q --detach FETCH_HEAD
else
  # A re-run keeps the checkout it made at launch: only its owner moves it.
  AEON_HEAD="$(sudo -u "${AGENT_USER}" git -C "${AEON_DIR}" rev-parse HEAD 2>/dev/null || true)"
  [[ "$AEON_HEAD" =~ ^[0-9a-f]{40}$ ]] || die "existing aeon checkout has no readable commit"
  AEON_REF="$AEON_HEAD"
fi
ok "verified aeon checkout at ${AEON_REF} -> ${AEON_DIR}"

# Serve under basePath=/aeon so the box's token-proxy can mount the dashboard —
# its absolute asset + /api paths then resolve under /aeon and route back through
# the gate. Aeon's own next.config.ts carries settings its build needs (since
# Nov 2026 a bundler root that reaches the repo's harness-adapter files), so it
# is kept as next.config.hivra-upstream.ts and the new next.config.ts only adds
# the mount (basePath read from AEON_BASE_PATH at build + runtime). A re-run
# leaves an existing wrapper alone. The kept copy stays out of the owner's git.
AEON_NEXT_UPSTREAM="${AEON_DASH}/next.config.hivra-upstream.ts"
if [ ! -e "${AEON_NEXT_UPSTREAM}" ]; then
  if [ -f "${AEON_DASH}/next.config.ts" ] && [ ! -L "${AEON_DASH}/next.config.ts" ]; then
    mv -- "${AEON_DASH}/next.config.ts" "${AEON_NEXT_UPSTREAM}"
  else
    printf '%s\n' "import type { NextConfig } from 'next'" "const nextConfig: NextConfig = {}" "export default nextConfig" > "${AEON_NEXT_UPSTREAM}"
  fi
  chown "${AGENT_USER}:${AGENT_USER}" "${AEON_NEXT_UPSTREAM}"
fi
cat > "${AEON_DASH}/next.config.ts" <<'NEXTCFG'
import type { NextConfig } from 'next'
import upstream from './next.config.hivra-upstream'
// Hivra hosts this dashboard behind a token-proxy mounted at /aeon. Aeon's own
// config (next.config.hivra-upstream.ts) is kept as is; only the mount is added.
const basePath = process.env.AEON_BASE_PATH || undefined
const nextConfig: NextConfig = basePath ? { ...upstream, basePath, assetPrefix: basePath } : upstream
export default nextConfig
NEXTCFG
chown "${AGENT_USER}:${AGENT_USER}" "${AEON_DASH}/next.config.ts"
AEON_EXCLUDE="${AEON_DIR}/.git/info/exclude"
grep -qxF '/apps/dashboard/next.config.hivra-upstream.ts' "${AEON_EXCLUDE}" 2>/dev/null \
  || printf '%s\n' '/apps/dashboard/next.config.hivra-upstream.ts' | sudo -u "${AGENT_USER}" tee -a "${AEON_EXCLUDE}" >/dev/null
ok "aeon dashboard pinned to basePath=/aeon"

# Install deps + a PRODUCTION build (lighter + more stable than `next dev` for a
# hosted dashboard; basePath is baked at build time so AEON_BASE_PATH is set here
# too). LIVE-VALIDATION: confirm the build + runtime fit the box RAM (Next 16).
sudo -iu "${AGENT_USER}" bash -lc "cd '${AEON_DASH}' && npm ci" \
  || die "aeon npm install failed"
sudo -iu "${AGENT_USER}" bash -lc "cd '${AEON_DASH}' && AEON_BASE_PATH=/aeon npm run build" \
  || die "aeon production build failed"
ok "aeon dashboard prepared (${AEON_DASH})"
record_agent_app aeon "$AEON_REF"

# Dashboard service: production Next.js server on :${AEON_PORT}, mounted at /aeon.
# It serves the UI immediately; its /api calls (which shell out to `gh`) start
# working once GitHub is connected via the chat server's connect endpoint. The
# Aeon dashboard has no auth of its own, so ALLOW_ANY_HOST=1 is safe ONLY because
# the box token-proxy authenticates every request.
cat > /etc/systemd/system/bux-aeon.service <<UNIT
[Unit]
Description=Hivra Aeon dashboard (Next.js on :${AEON_PORT}, basePath /aeon)
After=network.target
[Service]
User=${AGENT_USER}
Group=${AGENT_USER}
WorkingDirectory=${AEON_DASH}
Environment=HOME=${AGENT_HOME}
Environment=PATH=/usr/local/bin:/home/${AGENT_USER}/.npm-global/bin:/usr/bin:/bin
Environment=AEON_BASE_PATH=/aeon
Environment=AEON_DASHBOARD_ALLOW_ANY_HOST=1
Environment=HOSTNAME=127.0.0.1
Environment=PORT=${AEON_PORT}
ExecStart=/usr/bin/env npm run start -- -H 127.0.0.1 -p ${AEON_PORT}
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/bux-aeon.service

# Narrow root helper so the chat server (runs as ${AGENT_USER}, no general sudo)
# can restart the dashboard after the GitHub connect step.
cat > /usr/local/bin/hivra-aeon-apply <<'HELPER'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  restart) systemctl restart bux-aeon.service ;;
  stop)    systemctl stop bux-aeon.service ;;
  *) echo "usage: hivra-aeon-apply restart|stop" >&2; exit 2 ;;
esac
HELPER
chmod 0755 /usr/local/bin/hivra-aeon-apply
printf '%s ALL=(root) NOPASSWD: /usr/local/bin/hivra-aeon-apply\n' "${AGENT_USER}" > /etc/sudoers.d/hivra-aeon
chmod 0440 /etc/sudoers.d/hivra-aeon
if ! visudo -cf /etc/sudoers.d/hivra-aeon >/dev/null 2>&1; then warn "hivra-aeon sudoers invalid; removing"; rm -f /etc/sudoers.d/hivra-aeon; fi
ok "Aeon dashboard service + restart helper installed (port ${AEON_PORT})"
fi

# ===========================================================================
if [ "$AGENT_KIND" = "openclaw" ]; then
say "5c/7  OpenClaw gateway (local-first agent daemon + Control UI)"
# ===========================================================================
# OpenClaw (MIT, ex-Moltbot) is a persistent agent daemon wired to messaging apps
# with a heartbeat scheduler. `openclaw gateway` serves everything on ONE port:
# WS control/RPC + HTTP APIs + the Control UI (chat/config/exec-approvals). We bind
# it LOOPBACK-ONLY and front it with the box token-proxy under /openclaw — its own
# auth + any self-tunnel must never be the access boundary, the gate is.
OPENCLAW_PORT="${OPENCLAW_GATEWAY_PORT:-18789}"
OPENCLAW_CFG_DIR="${AGENT_HOME}/.openclaw"
OPENCLAW_BIN="${AGENT_HOME}/.npm-global/bin/openclaw"

# One-time `npm i -g` of a large package can spike RAM; ensure swap on small boxes.
if ! swapon --show=NAME --noheadings 2>/dev/null | grep -q .; then
  fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile; mkswap /swapfile >/dev/null 2>&1 || true; swapon /swapfile 2>/dev/null || true
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "2G swapfile enabled (install headroom for small boxes)"
fi

# OpenClaw needs Node 24 (or >=22.19) — the bux installer already builds Node 24 at
# /usr/bin/node, so the npm global install + gateway shebang resolve the right node.
# The newest OpenClaw release found at launch (resolved above), installed as an
# exact version so the recorded version is the one that runs.
[[ "$OPENCLAW_VERSION" =~ ^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$ ]] || die "OPENCLAW_VERSION must be an x.y.z version"
say "installing openclaw@${OPENCLAW_VERSION} for ${AGENT_USER} (Node $(/usr/bin/node -v 2>/dev/null || echo '?'))"
sudo -iu "${AGENT_USER}" bash -lc "npm i -g openclaw@${OPENCLAW_VERSION}" \
  || die "openclaw npm install failed"
if [ -x "${OPENCLAW_BIN}" ] || sudo -iu "${AGENT_USER}" command -v openclaw >/dev/null 2>&1; then
  ok "openclaw installed ($(sudo -iu "${AGENT_USER}" bash -lc 'openclaw --version' 2>/dev/null | head -1 || echo present))"
else
  die "openclaw binary not found after install"
fi
record_agent_app openclaw "$OPENCLAW_VERSION"

# Gateway auth shared-secret. The Control UI sits behind our token-proxy, but
# OpenClaw rejects non-loopback binds without auth and the Control UI may require
# it even on loopback — seed a known token so the proxy/validation can present it.
# Stored root-readable for the orchestrator to retrieve (like the box api-token).
install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0700 "${OPENCLAW_CFG_DIR}"
if [ ! -s "${AGENT_HOME}/.hivra/openclaw-gateway-token" ]; then
  install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${AGENT_HOME}/.hivra"
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "${AGENT_HOME}/.hivra/openclaw-gateway-token"
  chown "${AGENT_USER}:${AGENT_USER}" "${AGENT_HOME}/.hivra/openclaw-gateway-token"
  chmod 600 "${AGENT_HOME}/.hivra/openclaw-gateway-token"
fi
OC_TOKEN="$(cat "${AGENT_HOME}/.hivra/openclaw-gateway-token")"

# Minimal config — bind loopback on the fixed port with the seeded auth token. Do
# NOT clobber an existing config (the user may have onboarded channels/models in
# the Control UI). Schema is best-effort; verified + refined during live spike.
if [ ! -s "${OPENCLAW_CFG_DIR}/openclaw.json" ]; then
  # Config tuned + validated on a live spike box (2026-06-19):
  #  - gateway.mode=local is REQUIRED or the gateway won't start (exit 78/CONFIG:
  #    "existing config is missing gateway.mode"); undocumented.
  #  - bind=loopback keeps it private; the box token-proxy is the only public path.
  #  - auth.mode=none: the token-proxy already authenticates every user and the
  #    gateway is loopback+firewalled (OpenClaw's documented fronting-proxy
  #    deployment) — so the Control UI must NOT demand a SECOND token from the user.
  #  - controlUi.basePath=/openclaw: OpenClaw's own setting for serving the Control UI
  #    below a reverse-proxy prefix, so its assets and routes stay under the box
  #    gateway's /openclaw mount (2026.11.5 sends no Referer, so the gateway can no
  #    longer re-home root-absolute requests; without it the UI never starts).
  #  - controlUi.dangerouslyAllowHostHeaderOriginFallback: the Control UI WS arrives
  #    with the public tunnel Origin (not loopback); this accepts it. Safe only
  #    because the gate is the real boundary (same model as Aeon's ALLOW_ANY_HOST).
  #  (OC_TOKEN seeded below is unused while auth.mode=none, but kept so switching to
  #   token auth is a one-line change.)
  # When the browser stack is on, point OpenClaw at the box's CDP Chrome (:${CDP_PORT})
  # so it drives the SAME headful Chrome the user logs into in the live VNC tab — the
  # "act in my accounts" surface. profiles.chrome override takes precedence over
  # OpenClaw's built-in relay profile (docs.openclaw.ai/tools/browser).
  if [ "$WANT_BROWSER" = 1 ]; then
    # profiles.chrome.color is REQUIRED by OpenClaw's schema (gateway refuses to
    # start without it: "browser.profiles.chrome.color: expected string").
    OC_BROWSER_JSON=", \"browser\": { \"cdpUrl\": \"http://127.0.0.1:${CDP_PORT}\", \"profiles\": { \"chrome\": { \"cdpUrl\": \"http://127.0.0.1:${CDP_PORT}\", \"color\": \"#ff7a45\" } } }"
  else
    OC_BROWSER_JSON=""
  fi
  # Managed-Venice billing: when the dashboard minted a proxy key for this box, route
  # all inference through a custom OpenAI-compatible provider (models.providers.venice)
  # pointed at our managed-Venice gateway → usage bills the user's wallet. Schema
  # (models.providers.<id>.{baseUrl,api,apiKey,models[]} + agents.defaults.model.primary)
  # ground-truthed via `openclaw onboard` + validated live. Key is inline (0600 file,
  # single-tenant box) — same as OpenClaw's own onboard output.
  # Generic managed-Venice env (same the dashboard sends every managed agent):
  # HIVRA_MODEL_KEY (hven_ proxy key) / HIVRA_MODEL_BASE_URL (gateway /v1) /
  # HIVRA_HERMES_MODEL (model id).
  OC_MODEL="${HIVRA_HERMES_MODEL:-deepseek-v4-1-flash}"
  # Defensive: only embed the key + model if they're safe to interpolate into JSON
  # (no quotes/backslashes/spaces that would corrupt the config). hven_* keys are
  # base64url + the model is dashboard-validated; this guards a future format change
  # rather than silently writing a broken config that crash-loops the gateway.
  if [ -n "${HIVRA_MODEL_KEY:-}" ] \
     && printf '%s' "${HIVRA_MODEL_KEY}" | grep -qE '^[A-Za-z0-9_-]+$' \
     && printf '%s' "${OC_MODEL}" | grep -qE '^[A-Za-z0-9_.-]+$'; then
    OC_BASEURL="${HIVRA_MODEL_BASE_URL:-https://hivra.cloud/api/managed-venice/v1}"
    # compat.thinkingFormat "openai": OpenClaw otherwise adds DeepSeek's native
    # top-level `thinking` field to deepseek-v4 models, and Venice's strict
    # chat schema rejects it ("Invalid request parameters").
    OC_VENICE_JSON=", \"agents\": { \"defaults\": { \"model\": { \"primary\": \"venice/${OC_MODEL}\" }, \"models\": { \"venice/${OC_MODEL}\": {} } } }, \"models\": { \"mode\": \"merge\", \"providers\": { \"venice\": { \"baseUrl\": \"${OC_BASEURL}\", \"api\": \"openai-completions\", \"apiKey\": \"${HIVRA_MODEL_KEY}\", \"models\": [ { \"id\": \"${OC_MODEL}\", \"name\": \"${OC_MODEL} (Venice)\", \"contextWindow\": 128000, \"maxTokens\": 4096, \"input\": [\"text\"], \"cost\": { \"input\": 0, \"output\": 0, \"cacheRead\": 0, \"cacheWrite\": 0 }, \"reasoning\": false, \"compat\": { \"thinkingFormat\": \"openai\" } } ] } } }"
    ok "managed-Venice billing wired into openclaw.json (model venice/${OC_MODEL})"
  elif [ -n "${HIVRA_MODEL_KEY:-}" ]; then
    warn "managed-Venice key/model has unexpected characters — skipping billing wiring (won't write corrupt config)"
    OC_VENICE_JSON=""
  else
    OC_VENICE_JSON=""
  fi
  cat > "${OPENCLAW_CFG_DIR}/openclaw.json" <<JSON
{
  "gateway": {
    "mode": "local",
    "bind": "loopback",
    "port": ${OPENCLAW_PORT},
    "auth": { "mode": "none" },
    "controlUi": { "basePath": "/openclaw", "dangerouslyAllowHostHeaderOriginFallback": true }
  }${OC_BROWSER_JSON}${OC_VENICE_JSON}
}
JSON
  chown "${AGENT_USER}:${AGENT_USER}" "${OPENCLAW_CFG_DIR}/openclaw.json"
  chmod 600 "${OPENCLAW_CFG_DIR}/openclaw.json"
  # Harden the state dir to 0700 (config holds the venice apiKey). `openclaw security
  # audit` flags 0755 as world-listable; the gateway recreates the dir 0755 on first
  # run, so enforce here AFTER the config write.
  chmod 700 "${OPENCLAW_CFG_DIR}" || true
  ok "seeded ${OPENCLAW_CFG_DIR}/openclaw.json (loopback :${OPENCLAW_PORT}, auth=none behind the gate)"
else
  ok "existing ${OPENCLAW_CFG_DIR}/openclaw.json kept (not clobbering onboarded config)"
fi

# Gateway service: the daemon serving the Control UI on loopback :${OPENCLAW_PORT}.
# OPENCLAW_GATEWAY_TOKEN mirrors the config token (env beats some config paths).
cat > /etc/systemd/system/bux-openclaw.service <<UNIT
[Unit]
Description=Hivra OpenClaw gateway (Control UI on loopback :${OPENCLAW_PORT})
After=network-online.target
Wants=network-online.target
[Service]
User=${AGENT_USER}
Group=${AGENT_USER}
WorkingDirectory=${AGENT_HOME}
Environment=HOME=${AGENT_HOME}
Environment=PATH=/usr/local/bin:${AGENT_HOME}/.npm-global/bin:/usr/bin:/bin
Environment=OPENCLAW_GATEWAY_TOKEN=${OC_TOKEN}
ExecStart=${OPENCLAW_BIN} gateway --port ${OPENCLAW_PORT}
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/bux-openclaw.service

# Narrow root helper so the chat server (runs as ${AGENT_USER}, no general sudo)
# can restart/stop the gateway after a config change in the Control UI.
cat > /usr/local/bin/hivra-openclaw-apply <<'HELPER'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  restart) systemctl restart bux-openclaw.service ;;
  stop)    systemctl stop bux-openclaw.service ;;
  *) echo "usage: hivra-openclaw-apply restart|stop" >&2; exit 2 ;;
esac
HELPER
chmod 0755 /usr/local/bin/hivra-openclaw-apply
printf '%s ALL=(root) NOPASSWD: /usr/local/bin/hivra-openclaw-apply\n' "${AGENT_USER}" > /etc/sudoers.d/hivra-openclaw
chmod 0440 /etc/sudoers.d/hivra-openclaw
if ! visudo -cf /etc/sudoers.d/hivra-openclaw >/dev/null 2>&1; then warn "hivra-openclaw sudoers invalid; removing"; rm -f /etc/sudoers.d/hivra-openclaw; fi
ok "OpenClaw gateway service + restart helper installed (port ${OPENCLAW_PORT})"
fi

if [ "$AGENT_KIND" = "agent-zero" ]; then
say "5d/7  Agent Zero (autonomous agent + web dashboard, Dockerized)"
# ===========================================================================
# Agent Zero (agent0ai/agent-zero) is a general autonomous agent whose OWN web UI
# (chat + a browser + a computer canvas) IS the product. It ships as a Docker image
# serving on container :80. We run it bound LOOPBACK-ONLY and front it with the box
# token-proxy under /agent-zero — its own basic-auth login + any self-tunnel are
# never the access boundary, the gate is. It computes locally (agent loop + its own
# in-container browser), so this box carries a real footprint (2 vCPU / 4 GB).
A0_PORT="${AGENT_ZERO_PORT:-50080}"         # container :80 -> loopback host :A0_PORT (8080 is the hivra-chat gate)
A0_ROOT="/opt/a0"                           # persisted state + env live here
# The image runs by digest, never by tag, so it can't move under the unit. The
# digest is whatever upstream's latest tag points at during this launch (set
# below once Docker is up), unless an operator passes AGENT_ZERO_IMAGE_DIGEST.
A0_REPO="agent0ai/agent-zero"

# --- Docker engine (boxes are full VMs — no LXC-nesting problem here) ---
if ! command -v docker >/dev/null 2>&1; then
  [ "$AGENT_ZERO_BAKED" = 0 ] || die "baked Docker engine is missing"
  say "installing Docker from Ubuntu's signed package repository"
  apt_get install -y docker.io || die "docker.io package installation failed"
fi
systemctl enable --now docker >/dev/null 2>&1 || die "Docker service did not start"
systemctl is-active --quiet docker || die "Docker service is not active"
ok "docker present ($(docker --version 2>/dev/null | head -1 || echo '?'))"
if [ -z "$AGENT_ZERO_IMAGE_DIGEST" ]; then
  with_retries docker pull "${A0_REPO}:latest" >/tmp/az-pull.log 2>&1 \
    || die "Agent Zero image pull failed (see /tmp/az-pull.log)"
  AGENT_ZERO_IMAGE_DIGEST="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${A0_REPO}:latest" 2>/dev/null \
    | sed -n "s#^${A0_REPO}@\(sha256:[0-9a-f]\{64\}\)\$#\1#p" | head -n 1)"
  [[ "$AGENT_ZERO_IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "could not read the Agent Zero image digest"
fi
A0_IMAGE="${A0_REPO}@${AGENT_ZERO_IMAGE_DIGEST}"
A0_PULL_POLICY=""
if [ "$AGENT_ZERO_BAKED" = 1 ]; then
  [ "$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$A0_IMAGE")" = "$AGENT_ZERO_IMAGE_DIGEST linux/amd64" ] \
    || die "baked Agent Zero store is missing the pinned linux/amd64 image"
  A0_PULL_POLICY="--pull=never "
fi
ok "Agent Zero image ${A0_IMAGE}"

# --- Persisted state + basic-auth + (optional) managed model -> /opt/a0/.env ---
install -d -m 0755 "${A0_ROOT}"
install -d -m 0777 "${A0_ROOT}/usr"         # the container writes as its own uid; keep it writable
# Basic-auth login gates Agent Zero's OWN web UI (a second layer behind our token
# gate). Seed a known login so an unconfigured prompt never blocks the user; stored
# root-readable for the orchestrator, like the box api-token.
if [ ! -s "${AGENT_HOME}/.hivra/agent-zero-login" ]; then
  install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0755 "${AGENT_HOME}/.hivra"
  A0_LOGIN="hivra"
  A0_PASS="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  printf 'AUTH_LOGIN=%s\nAUTH_PASSWORD=%s\n' "$A0_LOGIN" "$A0_PASS" > "${AGENT_HOME}/.hivra/agent-zero-login"
  chown "${AGENT_USER}:${AGENT_USER}" "${AGENT_HOME}/.hivra/agent-zero-login"
  chmod 600 "${AGENT_HOME}/.hivra/agent-zero-login"
fi
# Build /opt/a0/.env from the seeded login + (optional) managed-Venice model. Venice
# is OpenAI-compatible → point Agent Zero's OpenAI provider at the managed gateway.
# The user can still switch providers inside Agent Zero's own Settings.
# NOTE: this block's stdout IS the .env file — emit ONLY env lines here (no ok/warn,
# whose output would land in the file and make docker --env-file/dotenv choke).
{
  cat "${AGENT_HOME}/.hivra/agent-zero-login"
  if [ -n "${HIVRA_MODEL_KEY:-}" ] && printf '%s' "${HIVRA_MODEL_KEY}" | grep -qE '^[A-Za-z0-9_-]+$'; then
    A0_MODEL="${HIVRA_HERMES_MODEL:-deepseek-v4-pro}"
    A0_BASEURL="${HIVRA_MODEL_BASE_URL:-https://hivra.cloud/api/managed-venice/v1}"
    # These land verbatim in an env file: never let a stray newline or space in
    # either value add or rewrite another setting.
    printf '%s' "$A0_MODEL" | grep -qE '^[A-Za-z0-9_.:/-]+$' || A0_MODEL="deepseek-v4-pro"
    printf '%s' "$A0_BASEURL" | grep -qE '^https://[A-Za-z0-9.:/_-]+$' \
      || A0_BASEURL="https://hivra.cloud/api/managed-venice/v1"
    # Managed Venice is OpenAI-compatible: Agent Zero models it as provider "openai"
    # with a custom api_base. A0_SET_<setting> seeds Agent Zero's settings.json
    # defaults (exact lowercase field names from its model-config schema —
    # chat_model_provider/name/api_base + util_model_*); API_KEY_OPENAI supplies the
    # key. `chat_model_api_base` is the critical one — without it the openai provider
    # would hit real OpenAI, not Venice. The user can still change any of this in
    # Agent Zero's own Settings (settings.json then wins over these defaults).
    printf 'API_KEY_OPENAI=%s\n' "${HIVRA_MODEL_KEY}"
    printf 'A0_SET_chat_model_provider=openai\n'
    printf 'A0_SET_chat_model_name=%s\n' "${A0_MODEL}"
    printf 'A0_SET_chat_model_api_base=%s\n' "${A0_BASEURL}"
    printf 'A0_SET_util_model_provider=openai\n'
    printf 'A0_SET_util_model_name=%s\n' "${A0_MODEL}"
    printf 'A0_SET_util_model_api_base=%s\n' "${A0_BASEURL}"
  fi
} > "${A0_ROOT}/.env"
chmod 600 "${A0_ROOT}/.env"
# Agent Zero reads its settings only from /a0/usr/.env. Older images copied the
# mounted /a0/.env there on first start; current images (v2.15 and later) do
# not, so they started with no login, refused the gateway's CSRF handshake and
# never had the managed model. Merge the managed keys into the persisted file,
# keeping every other line (its runtime id, root password, the owner's own keys).
A0_USR_ENV="${A0_ROOT}/usr/.env"
[ ! -L "$A0_USR_ENV" ] || die "Agent Zero settings file must not be a symlink"
python3 -I -B - "${A0_ROOT}/.env" "$A0_USR_ENV" <<'PY' || die "could not seed Agent Zero's settings file"
import os, re, sys
src, dst = sys.argv[1], sys.argv[2]
managed = {}
with open(src, encoding="utf-8") as f:
    for line in f:
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line.rstrip("\n"))
        if m:
            managed[m.group(1)] = m.group(2)
lines = []
if os.path.exists(dst):
    with open(dst, encoding="utf-8") as f:
        lines = f.read().splitlines()
out, seen = [], set()
for line in lines:
    m = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
    if m and m.group(1) in managed:
        if m.group(1) in seen:
            continue
        seen.add(m.group(1))
        out.append(m.group(1) + "=" + managed[m.group(1)])
    else:
        out.append(line)
out += [k + "=" + v for k, v in managed.items() if k not in seen]
# Stage beside the root-owned source, never in the world-writable usr/ dir,
# where another local account could pre-create the staging file.
tmp = os.path.join(os.path.dirname(src), ".usr-env.hivra-tmp")
if os.path.lexists(tmp):
    os.unlink(tmp)
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
os.replace(tmp, dst)
PY
chmod 600 "$A0_USR_ENV"
# Current Agent Zero picks its models from presets (usr/plugins/_model_config/
# presets.yaml, the file its own Settings writes) and ignores the A0_SET_*
# model defaults above, so a launch with managed Venice still asked for a
# model. Seed its Default preset with the same model, only on a fresh box (an
# existing file is the owner's). Older images ignore this file.
A0_PRESETS="${A0_ROOT}/usr/plugins/_model_config/presets.yaml"
if [ -n "${HIVRA_MODEL_KEY:-}" ] && printf '%s' "${HIVRA_MODEL_KEY}" | grep -qE '^[A-Za-z0-9_-]+$' \
   && [ ! -e "$A0_PRESETS" ] && [ ! -L "$A0_PRESETS" ]; then
  A0_MODEL="${HIVRA_HERMES_MODEL:-deepseek-v4-pro}"
  printf '%s' "$A0_MODEL" | grep -qE '^[A-Za-z0-9_.:/-]+$' || A0_MODEL="deepseek-v4-pro"
  A0_BASEURL="${HIVRA_MODEL_BASE_URL:-https://hivra.cloud/api/managed-venice/v1}"
  printf '%s' "$A0_BASEURL" | grep -qE '^https://[A-Za-z0-9.:/_-]+$' \
    || A0_BASEURL="https://hivra.cloud/api/managed-venice/v1"
  for d in "${A0_ROOT}/usr/plugins" "${A0_ROOT}/usr/plugins/_model_config"; do
    [ ! -L "$d" ] || die "Agent Zero plugin folder must not be a symlink"
    mkdir -p "$d"
  done
  cat > "$A0_PRESETS" <<A0PRESETS
- name: Default
  chat:
    provider: openai
    name: "${A0_MODEL}"
    api_base: "${A0_BASEURL}"
    ctx_length: 128000
    ctx_history: 0.7
    vision: false
  utility:
    provider: openai
    name: "${A0_MODEL}"
    api_base: "${A0_BASEURL}"
    ctx_length: 128000
    ctx_input: 0.7
  embedding:
    provider: huggingface
    name: sentence-transformers/all-MiniLM-L6-v2
    api_base: ""
A0PRESETS
  chmod 600 "$A0_PRESETS"
fi
if [ -n "${HIVRA_MODEL_KEY:-}" ] && printf '%s' "${HIVRA_MODEL_KEY}" | grep -qE '^[A-Za-z0-9_-]+$'; then
  ok "managed-Venice seeded into Agent Zero /opt/a0/.env (model ${HIVRA_HERMES_MODEL:-deepseek-v4-pro})"
else
  warn "no managed-Venice key at launch — Agent Zero starts unconfigured; set a model in its Settings UI"
fi

# Pull the image by digest so the unit's first `docker run` starts fast.
if [ "$AGENT_ZERO_BAKED" = 0 ]; then
  docker pull "${A0_IMAGE}" >/tmp/az-pull.log 2>&1 \
    || die "Agent Zero image pull failed (see /tmp/az-pull.log)"
  docker image inspect "${A0_IMAGE}" >/dev/null 2>&1 \
    || die "Agent Zero image digest is unavailable after pull"
fi
record_agent_app agent-zero "$AGENT_ZERO_IMAGE_DIGEST"

# --- systemd unit: run the pinned image loopback-bound, env + state mounted ---
# Stop grace: `docker stop` defaults to 10 s before SIGKILL; give Agent Zero 25 s
# to finish and save. It is capped so the whole guest shutdown fits inside the
# shortest host budget that stops a Hivra computer (`qm shutdown --timeout 40`
# on restart, resize and idle parking; past it the host hard-stops the VM, which
# is no grace at all). systemd waits 30 s for `docker stop` itself, so it never
# kills it before the grace ends, and the other 10 s are left for the rest of
# the guest to power off. A contract test keeps these numbers together.
cat > /etc/systemd/system/hivra-agent-zero.service <<UNIT
[Unit]
Description=Hivra Agent Zero (agent0ai/agent-zero on 127.0.0.1:${A0_PORT}, mounted at /agent-zero)
After=network-online.target docker.service
Requires=docker.service
[Service]
TimeoutStartSec=0
TimeoutStopSec=30
Restart=always
RestartSec=5
ExecStartPre=-/usr/bin/docker rm -f hivra-agent-zero
ExecStart=/usr/bin/docker run ${A0_PULL_POLICY}--rm --name hivra-agent-zero -v ${A0_ROOT}/.env:/a0/.env -v ${A0_ROOT}/usr:/a0/usr -p 127.0.0.1:${A0_PORT}:80 ${A0_IMAGE}
ExecStop=/usr/bin/docker stop -t 25 hivra-agent-zero
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/hivra-agent-zero.service

# Scoped restart helper (the box user has no general sudo).
cat > /usr/local/bin/hivra-agent-zero-apply <<'HELPER'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  restart) systemctl restart hivra-agent-zero.service ;;
  stop)    systemctl stop hivra-agent-zero.service ;;
  *) echo "usage: hivra-agent-zero-apply restart|stop" >&2; exit 2 ;;
esac
HELPER
chmod 0755 /usr/local/bin/hivra-agent-zero-apply
printf '%s ALL=(root) NOPASSWD: /usr/local/bin/hivra-agent-zero-apply\n' "${AGENT_USER}" > /etc/sudoers.d/hivra-agent-zero
chmod 0440 /etc/sudoers.d/hivra-agent-zero
if ! visudo -cf /etc/sudoers.d/hivra-agent-zero >/dev/null 2>&1; then warn "hivra-agent-zero sudoers invalid; removing"; rm -f /etc/sudoers.d/hivra-agent-zero; fi
ok "Agent Zero service + restart helper installed (container :80 -> 127.0.0.1:${A0_PORT})"
fi

if [ "$AGENT_KIND" = "openbot" ]; then
say "5f/7  OpenBot by CopilotKit (official image, its own web UI)"
# ===========================================================================
# OpenBot (github.com/CopilotKit/openbot, MIT) is a workspace of AI coworkers
# whose OWN web UI is the product. It ships as one official image carrying the
# app, its API, its own Chromium and an embedded PostgreSQL. Hivra installs the
# latest release unmodified and runs it on host networking bound to loopback
# :OB_PORT, in single-user mode (it trusts only loopback callers addressed to
# loopback). The box gateway serves it at the ROOT of the box origin (OpenBot
# has no base path) behind the token gate, presenting OpenBot's own loopback
# Host and Origin. OpenBot refuses to start without a CopilotKit Intelligence
# key, which the owner pastes once on the gateway's /openbot/ setup page; until
# then the service waits for it. Owners update with the Update button (the app
# updater pulls upstream's latest release).
OB_PORT="${OPENBOT_PORT:-3101}"
OB_ROOT="/opt/openbot"
OB_REPO="ghcr.io/copilotkit/openbot"

if ! command -v docker >/dev/null 2>&1; then
  say "installing Docker from Ubuntu's signed package repository"
  apt_get install -y docker.io || die "docker.io package installation failed"
fi
systemctl enable --now docker >/dev/null 2>&1 || die "Docker service did not start"
systemctl is-active --quiet docker || die "Docker service is not active"
ok "docker present ($(docker --version 2>/dev/null | head -1 || echo '?'))"

install -d -o root -g root -m 0700 "${OB_ROOT}"
# OpenBot's credential vault key: made once, kept across re-runs (losing it
# loses every credential OpenBot stored).
if [ ! -s "${OB_ROOT}/encryption-key" ]; then
  (umask 077; head -c 32 /dev/urandom | base64 -w0 > "${OB_ROOT}/encryption-key")
fi
OB_ENC_KEY="$(tr -d '\r\n' < "${OB_ROOT}/encryption-key")"
[[ "$OB_ENC_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]] || die "invalid OpenBot encryption key in ${OB_ROOT}/encryption-key"
# NOTE: this block's stdout IS the env file — emit ONLY env lines here.
{
  printf 'PORT=%s\nSERVER_PORT=%s\n' "$OB_PORT" "$OB_PORT"
  printf 'NODE_ENV=production\nEMBEDDED_POSTGRES=on\nOPENBOT_SINGLE_USER=true\n'
  printf 'TRUSTED_ORIGINS=http://127.0.0.1:%s\n' "$OB_PORT"
  printf 'KEY_ENCRYPTION_KEY=%s\n' "$OB_ENC_KEY"
  printf 'INTELLIGENCE_API_URL=https://api.intelligence.copilotkit.ai\n'
  printf 'INTELLIGENCE_GATEWAY_WS_URL=wss://realtime.intelligence.copilotkit.ai\n'
  printf 'COPILOTKIT_TELEMETRY_DISABLED=true\n'
  if [ -n "${HIVRA_MODEL_KEY:-}" ] && printf '%s' "${HIVRA_MODEL_KEY}" | grep -qE '^[A-Za-z0-9_-]+$'; then
    OB_MODEL="${HIVRA_HERMES_MODEL:-deepseek-v4-pro}"
    OB_BASEURL="${HIVRA_MODEL_BASE_URL:-https://hivra.cloud/api/managed-venice/v1}"
    printf '%s' "$OB_MODEL" | grep -qE '^[A-Za-z0-9_.:/-]+$' || OB_MODEL="deepseek-v4-pro"
    printf '%s' "$OB_BASEURL" | grep -qE '^https://[A-Za-z0-9.:/_-]+$' \
      || OB_BASEURL="https://hivra.cloud/api/managed-venice/v1"
    # Venice speaks OpenAI Chat Completions, not the Responses API.
    printf 'OPENAI_API_KEY=%s\nOPENAI_BASE_URL=%s\n' "${HIVRA_MODEL_KEY}" "$OB_BASEURL"
    printf 'COPILOTKIT_OPENAI_API=chat\nBOT_MODEL=%s\nROUTER_MODEL=%s\n' "$OB_MODEL" "$OB_MODEL"
  fi
} > "${OB_ROOT}/openbot.env"
chmod 600 "${OB_ROOT}/openbot.env"
if grep -q '^OPENAI_API_KEY=' "${OB_ROOT}/openbot.env"; then
  ok "managed Venice set as OpenBot's model provider (model ${HIVRA_HERMES_MODEL:-deepseek-v4-pro})"
else
  warn "no managed model at launch; set a model provider in OpenBot's own settings"
fi

# The latest upstream release, run by its digest so a restart never changes version.
docker pull "${OB_REPO}:latest" >/tmp/openbot-pull.log 2>&1 \
  || die "OpenBot image pull failed (see /tmp/openbot-pull.log)"
OB_IMAGE="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${OB_REPO}:latest" 2>/dev/null \
  | grep -m1 -E "^${OB_REPO}@sha256:[0-9a-f]{64}$" || true)"
[ -n "$OB_IMAGE" ] || die "OpenBot image digest is unavailable after pull"
OB_VERSION="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$OB_IMAGE" 2>/dev/null \
  | sed -n 's/^OPENBOT_BUILD_VERSION=v\{0,1\}\([0-9]\{1,6\}\.[0-9]\{1,6\}\.[0-9]\{1,6\}\)$/\1/p' | head -n 1)"
[ -n "$OB_VERSION" ] || die "OpenBot image names no release version"
printf '%s\n' "$OB_IMAGE" > "${OB_ROOT}/image.next"
chmod 0600 "${OB_ROOT}/image.next"
mv -f -- "${OB_ROOT}/image.next" "${OB_ROOT}/image"
record_agent_app openbot "$OB_VERSION"
ok "OpenBot ${OB_VERSION} pulled (${OB_IMAGE})"

# Starts the pulled image once the owner has given the Intelligence key. The
# key file is the agent's own (the gateway writes it): never follow a link to
# it, and pass it to Docker in a root-only env file, never on a command line.
install -d -o root -g root -m 0755 /usr/local/sbin
cat > /usr/local/sbin/hivra-openbot-run <<'RUNNER'
#!/usr/bin/env bash
set -euo pipefail
umask 077
ROOT=/opt/openbot
KEY_FILE=/home/bux/.hivra/openbot-intelligence-key
read_key() {
  python3 -I -c '
import os, re, stat, sys
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
except OSError:
    sys.exit(1)
try:
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        sys.exit(1)
    raw = os.read(fd, 600)
finally:
    os.close(fd)
key = raw.decode("ascii", "ignore").strip()
if not re.fullmatch(r"[A-Za-z0-9_.-]{8,512}", key):
    sys.exit(1)
print(key)
' "$KEY_FILE"
}
until key="$(read_key)"; do sleep 3; done
printf 'CPK_INTELLIGENCE_API_KEY=%s\n' "$key" > "$ROOT/intelligence.env.next"
mv -f -- "$ROOT/intelligence.env.next" "$ROOT/intelligence.env"
image="$(head -n 1 "$ROOT/image")"
[[ "$image" =~ ^ghcr\.io/copilotkit/openbot@sha256:[0-9a-f]{64}$ ]] || { echo "invalid OpenBot image" >&2; exit 1; }
/usr/bin/docker rm -f hivra-openbot >/dev/null 2>&1 || true
exec /usr/bin/docker run --rm --name hivra-openbot --network host \
  --env-file "$ROOT/openbot.env" --env-file "$ROOT/intelligence.env" \
  -v hivra-openbot-data:/var/lib/postgresql -v hivra-openbot-workspace:/workspace "$image"
RUNNER
chmod 0755 /usr/local/sbin/hivra-openbot-run

# Same stop budget as Agent Zero: 25 s grace inside the 40 s host shutdown.
cat > /etc/systemd/system/hivra-openbot.service <<UNIT
[Unit]
Description=Hivra OpenBot (CopilotKit OpenBot on 127.0.0.1:${OB_PORT}, served at the box root)
After=network-online.target docker.service
Requires=docker.service
[Service]
TimeoutStartSec=0
TimeoutStopSec=30
Restart=always
RestartSec=5
ExecStart=/usr/local/sbin/hivra-openbot-run
ExecStop=-/usr/bin/docker stop -t 25 hivra-openbot
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/hivra-openbot.service

# Scoped restart helper (the box user has no general sudo): the gateway runs it
# after the owner saves a new Intelligence key.
cat > /usr/local/bin/hivra-openbot-apply <<'HELPER'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  restart) systemctl restart hivra-openbot.service ;;
  *) echo "usage: hivra-openbot-apply restart" >&2; exit 2 ;;
esac
HELPER
chmod 0755 /usr/local/bin/hivra-openbot-apply
printf '%s ALL=(root) NOPASSWD: /usr/local/bin/hivra-openbot-apply\n' "${AGENT_USER}" > /etc/sudoers.d/hivra-openbot
chmod 0440 /etc/sudoers.d/hivra-openbot
if ! visudo -cf /etc/sudoers.d/hivra-openbot >/dev/null 2>&1; then warn "hivra-openbot sudoers invalid; removing"; rm -f /etc/sudoers.d/hivra-openbot; fi
ok "OpenBot service + restart helper installed (127.0.0.1:${OB_PORT}, served at the box root)"
fi

if [ "$AGENT_KIND" = "nuphos" ]; then
say "5g/7  Nuphos (official runtime image, its own console)"
# ===========================================================================
# Nuphos (github.com/nuphos/nuphos, Apache-2.0) is a team chat for coding
# agents: people chat from the Nuphos apps with their own Nuphos account, and
# the agent runs on a "runtime" they connect. Nuphos publishes that runtime as
# one official image (Claude Code variant here). Hivra pulls the latest release
# unmodified and runs it on host networking bound to loopback :NU_PORT. The box
# gateway serves the runtime's own console at the ROOT of the box origin behind
# the token gate (the owner sets its password there and presses "Connect to
# Nuphos"), and passes WebSocket upgrades of /acp straight through, because
# Nuphos's servers connect there with a team key the runtime checks itself.
# Owners update with the Update button (the app updater pulls the latest image).
NU_PORT="${NUPHOS_PORT:-3102}"
NU_ROOT="/opt/nuphos"
NU_REPO="ghcr.io/nuphos/runtime"
NU_TAG="latest-claude-code"

if ! command -v docker >/dev/null 2>&1; then
  say "installing Docker from Ubuntu's signed package repository"
  apt_get install -y docker.io || die "docker.io package installation failed"
fi
systemctl enable --now docker >/dev/null 2>&1 || die "Docker service did not start"
systemctl is-active --quiet docker || die "Docker service is not active"
ok "docker present ($(docker --version 2>/dev/null | head -1 || echo '?'))"

install -d -o root -g root -m 0700 "${NU_ROOT}"
# The latest upstream release, run by its digest so a restart never changes version.
docker pull "${NU_REPO}:${NU_TAG}" >/tmp/nuphos-pull.log 2>&1 \
  || die "Nuphos runtime image pull failed (see /tmp/nuphos-pull.log)"
NU_IMAGE="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${NU_REPO}:${NU_TAG}" 2>/dev/null \
  | grep -m1 -E "^${NU_REPO}@sha256:[0-9a-f]{64}$" || true)"
[ -n "$NU_IMAGE" ] || die "Nuphos runtime image digest is unavailable after pull"
NU_VERSION="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$NU_IMAGE" 2>/dev/null \
  | sed -n 's/^OPENAB_RUNTIME_VERSION=v\{0,1\}\([0-9]\{1,6\}\.[0-9]\{1,6\}\.[0-9]\{1,6\}\)$/\1/p' | head -n 1)"
[ -n "$NU_VERSION" ] || die "Nuphos runtime image names no release version"
printf '%s\n' "$NU_IMAGE" > "${NU_ROOT}/image.next"
chmod 0600 "${NU_ROOT}/image.next"
mv -f -- "${NU_ROOT}/image.next" "${NU_ROOT}/image"
record_agent_app nuphos "$NU_VERSION"
ok "Nuphos runtime ${NU_VERSION} pulled (${NU_IMAGE})"

install -d -o root -g root -m 0755 /usr/local/sbin
cat > /usr/local/sbin/hivra-nuphos-run <<'RUNNER'
#!/usr/bin/env bash
set -euo pipefail
ROOT=/opt/nuphos
PORT="${NUPHOS_PORT:-3102}"
[[ "$PORT" =~ ^[0-9]{2,5}$ ]] || { echo "invalid Nuphos port" >&2; exit 1; }
image="$(head -n 1 "$ROOT/image")"
[[ "$image" =~ ^ghcr\.io/nuphos/runtime@sha256:[0-9a-f]{64}$ ]] || { echo "invalid Nuphos image" >&2; exit 1; }
/usr/bin/docker rm -f hivra-nuphos >/dev/null 2>&1 || true
# The runtime keeps its console password, team bindings and the agent's
# sign-in under /home/node, so that volume must persist.
exec /usr/bin/docker run --rm --name hivra-nuphos --network host \
  --cap-drop ALL --security-opt no-new-privileges \
  -e GATEWAY_LISTEN="127.0.0.1:${PORT}" \
  -v hivra-nuphos-home:/home/node -v hivra-nuphos-workspace:/workspace "$image"
RUNNER
chmod 0755 /usr/local/sbin/hivra-nuphos-run

cat > /etc/systemd/system/hivra-nuphos.service <<UNIT
[Unit]
Description=Hivra Nuphos (Nuphos runtime on 127.0.0.1:${NU_PORT}, console at the box root)
After=network-online.target docker.service
Requires=docker.service
[Service]
Environment=NUPHOS_PORT=${NU_PORT}
TimeoutStartSec=0
TimeoutStopSec=30
Restart=always
RestartSec=5
ExecStart=/usr/local/sbin/hivra-nuphos-run
ExecStop=-/usr/bin/docker stop -t 25 hivra-nuphos
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/hivra-nuphos.service
ok "Nuphos service installed (127.0.0.1:${NU_PORT}, console at the box root)"
fi

# ===========================================================================
if [ "$AGENT_KIND" = "hermes" ]; then
say "5e/7  Hermes Agent (official installer + Hermes's own web UI)"
# ===========================================================================
# Hermes Agent uses its own unmodified installer, at launch on the stock path
# or at bake time on the opted-in Proxmox image. Hivra points
# Hermes at managed inference, and fronts its dashboard (loopback :9119) with
# the box token gate under /hermes. The owner updates it with `hermes update`
# (Terminal) or the Update button, which runs exactly that.
HERMES_PORT=9119
HERMES_DIR="${AGENT_HOME}/.hermes"
HERMES_BIN="${AGENT_HOME}/.local/bin/hermes"
HERMES_INSTALL_URL="https://hermes-agent.nousresearch.com/install.sh"
hermes_guest_phase profile_start
HERMES_TMP="$(sudo -u "${AGENT_USER}" -H mktemp -d /tmp/hivra-hermes.XXXXXX)" \
  || die "could not create a Hermes install directory"

# The first install builds a Python environment and a web UI; ensure swap so a
# small box does not run out of memory half way through.
if ! swapon --show=NAME --noheadings 2>/dev/null | grep -q .; then
  fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile; mkswap /swapfile >/dev/null 2>&1 || true; swapon /swapfile 2>/dev/null || true
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "2G swapfile enabled (install headroom for small boxes)"
fi
hermes_guest_phase swap_ready

if [ "$HERMES_BAKED" = 1 ]; then
  HERMES_VERSION="$BAKED_HERMES_VERSION"
  ok "using pre-baked official Hermes ${HERMES_VERSION}"
else

# Hermes's installer downloads the official Node.js build, which links the host's
# libatomic.so.1. The Ubuntu cloud image leaves that library out, and the installer
# can only add it with root (`sudo -n apt-get install -y libatomic1`), which the
# agent user does not have, so without it every Node step fails and the install
# exits non-zero. Add the OS library as root first; Hermes itself is untouched.
apt_get install -y libatomic1 \
  || die "could not install libatomic1, which Hermes's Node.js needs"

# Download the installer to a file over HTTPS only (never piped into a shell,
# never run as root), then run it as the agent user. Its stable channel is the
# latest published release; --non-interactive/--skip-browser keep it unattended
# and leave the browser stack off (this computer has no desktop).
sudo -u "${AGENT_USER}" -H curl --proto '=https' --tlsv1.2 -fsSL --max-time 120 \
  "${HERMES_INSTALL_URL}" -o "${HERMES_TMP}/install.sh" \
  || die "could not download the Hermes installer"
head -c 2 "${HERMES_TMP}/install.sh" | grep -q '^#!' || die "the Hermes installer download is not a script"
say "running the official Hermes installer for ${AGENT_USER} (stable channel)"
sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" HERMES_HOME="${HERMES_DIR}" \
  bash "${HERMES_TMP}/install.sh" --non-interactive --skip-browser --channel stable \
  || die "the Hermes installer failed"
[ -x "${HERMES_BIN}" ] || die "hermes binary not found after install"
HERMES_VERSION="$(timeout 60 sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" "${HERMES_BIN}" --version 2>/dev/null \
  | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
[[ "$HERMES_VERSION" =~ ^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$ ]] \
  || die "could not read the installed Hermes version"
ok "hermes installed (${HERMES_VERSION})"
fi
record_agent_app hermes "$HERMES_VERSION"

# Managed inference: Venice through the Hivra gateway, as a custom
# OpenAI-compatible endpoint. Non-secret model settings go through Hermes's
# own `hermes config set`; the key goes into ~/.hermes/.env (mode 600) over
# stdin so it never appears in a process list. Hermes only uses OPENAI_API_KEY
# for an endpoint whose OPENAI_BASE_URL matches model.base_url, so both are set.
HERMES_MODEL="${HIVRA_HERMES_MODEL:-deepseek-v4-1-flash}"
HERMES_BASEURL="${HIVRA_MODEL_BASE_URL:-https://hivra.cloud/api/managed-venice/v1}"
if [ -n "${HIVRA_MODEL_KEY:-}" ] \
   && printf '%s' "${HIVRA_MODEL_KEY}" | grep -qE '^[A-Za-z0-9_-]+$' \
   && printf '%s' "${HERMES_MODEL}" | grep -qE '^[A-Za-z0-9_.:/-]+$' \
   && printf '%s' "${HERMES_BASEURL}" | grep -qE '^https://[A-Za-z0-9.:/_-]+$'; then
  hermes_cfg() {
    sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" HERMES_HOME="${HERMES_DIR}" \
      "${HERMES_BIN}" config set "$1" "$2" >/dev/null
  }
  hermes_cfg model.provider custom       || die "could not set the Hermes model provider"
  hermes_cfg model.base_url "${HERMES_BASEURL}" || die "could not set the Hermes model endpoint"
  hermes_cfg model.default "${HERMES_MODEL}"   || die "could not set the Hermes model"
  cat > "${HERMES_TMP}/seed-env.py" <<'PY'
import os, sys
base = sys.argv[1]
key = sys.stdin.read().strip()
path = os.path.join(os.environ["HERMES_HOME"], ".env")
keep = []
if os.path.exists(path):
    with open(path) as fh:
        keep = [ln for ln in fh.read().splitlines()
                if not ln.startswith(("OPENAI_API_KEY=", "OPENAI_BASE_URL="))]
keep += ["OPENAI_BASE_URL=" + base, "OPENAI_API_KEY=" + key]
tmp = path + ".next"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as fh:
    fh.write("\n".join(keep) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
  chown "${AGENT_USER}:${AGENT_USER}" "${HERMES_TMP}/seed-env.py"
  printf '%s' "${HIVRA_MODEL_KEY}" \
    | sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" HERMES_HOME="${HERMES_DIR}" \
        python3 -I "${HERMES_TMP}/seed-env.py" "${HERMES_BASEURL}" \
    || die "could not write the Hermes model key"
  chmod 700 "${HERMES_DIR}"
  ok "managed-Venice wired into Hermes (model ${HERMES_MODEL})"
elif [ -n "${HIVRA_MODEL_KEY:-}" ]; then
  warn "managed-Venice key/model has unexpected characters — skipping model wiring (Hermes starts unconfigured)"
else
  warn "no managed-Venice key at launch — Hermes starts unconfigured; set a model in its own settings"
fi
rm -rf -- "${HERMES_TMP}"
hermes_guest_phase model_configured

# What the agent page shows at /hermes is Hermes's Desktop workspace in a
# browser (the Webapp), which Hermes's gateway serves on loopback once
# webapp.enabled is on (127.0.0.1:9120, Hermes's own defaults). The gateway,
# started below, reads the setting when it starts. The bundle is built here
# with Hermes's own command, and `hermes update` rebuilds it from then on.
# Until it is served, /hermes shows Hermes's dashboard, so a failure only warns.
HERMES_WEBAPP_PORT=9120
hermes_webapp_setup() {
  sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" HERMES_HOME="${HERMES_DIR}" \
    PATH="${AGENT_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    "${HERMES_BIN}" config set webapp.enabled true >/dev/null </dev/null || return 1
  [ "$HERMES_BAKED" != 1 ] || return 0
  timeout -k 30 1800 sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" HERMES_HOME="${HERMES_DIR}" \
    PATH="${AGENT_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin" \
    "${HERMES_BIN}" webapp --build-only </dev/null || return 1
}
if hermes_webapp_setup; then
  ok "Hermes Webapp turned on and built (the gateway serves it on 127.0.0.1:${HERMES_WEBAPP_PORT}, mounted at /hermes)"
else
  [ "$HERMES_BAKED" != 1 ] || die "could not enable the baked Hermes Webapp"
  warn "Hermes Webapp could not be turned on or built; /hermes shows Hermes's dashboard until: hermes webapp --build-only"
fi

# Hermes's own web UI on loopback. The box gateway is the only public path.
HERMES_DESKTOP_TOKEN="${AGENT_HOME}/.hivra/hermes-desktop-token"
sudo -u "${AGENT_USER}" -H python3 -I -B - "${HERMES_DESKTOP_TOKEN}" <<'PY' || die "could not prepare the Hermes Desktop token"
import os, secrets, sys
try:
    with os.fdopen(os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
        f.write(secrets.token_hex(32) + "\n")
except FileExistsError:
    pass
PY
cat > /etc/systemd/system/bux-hermes.service <<UNIT
[Unit]
Description=Hivra Hermes Agent dashboard (Hermes web UI on 127.0.0.1:${HERMES_PORT}, mounted at /hermes)
After=network-online.target
Wants=network-online.target
[Service]
User=${AGENT_USER}
Group=${AGENT_USER}
WorkingDirectory=${AGENT_HOME}
Environment=HOME=${AGENT_HOME}
Environment=HERMES_HOME=${HERMES_DIR}
Environment=HERMES_DASHBOARD_SESSION_TOKEN=file:${HERMES_DESKTOP_TOKEN}
Environment=PATH=${AGENT_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=${HERMES_BIN} dashboard --host 127.0.0.1 --port ${HERMES_PORT} --no-open
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/bux-hermes.service
ok "Hermes dashboard service installed (127.0.0.1:${HERMES_PORT})"
hermes_guest_phase native_ui_configured

# Scheduled tasks and chat channels (Telegram, Discord, Slack) run inside
# Hermes's gateway, a separate process from its dashboard. Upstream's advice
# for a headless VM is a USER service plus linger, installed by Hermes's own
# `hermes gateway install`, so `hermes update` can restart it without root.
# We write no gateway unit of our own. Any failure here is a warning: the
# dashboard must still come up.
HERMES_GATEWAY_UNIT="hermes-gateway.service"
HERMES_GATEWAY_NOTE="${AGENT_HOME}/.hivra/hermes-gateway-warning"
hermes_as_agent() {
  local uid; uid="$(id -u "${AGENT_USER}")" || return 1
  timeout -k 10 240 sudo -u "${AGENT_USER}" -H env HOME="${AGENT_HOME}" HERMES_HOME="${HERMES_DIR}" \
    XDG_RUNTIME_DIR="/run/user/${uid}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${uid}/bus" \
    PATH="${AGENT_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin" "$@"
}
hermes_gateway_setup() {
  local uid i; uid="$(id -u "${AGENT_USER}")" || return 1
  loginctl enable-linger "${AGENT_USER}" || return 1
  systemctl start "user@${uid}.service" || return 1
  for i in $(seq 1 30); do [ -S "/run/user/${uid}/bus" ] && break; sleep 1; done
  [ -S "/run/user/${uid}/bus" ] || return 1
  # Explicit flags keep it non-interactive; an installed, current unit is left
  # alone and only enabled.
  # The stable channel can be older than the flags and reject them, so retry
  # once with the bare command. stdin is /dev/null so it can never prompt.
  hermes_as_agent "${HERMES_BIN}" gateway install --start-now --start-on-login </dev/null \
    || hermes_as_agent "${HERMES_BIN}" gateway install </dev/null || return 1
  hermes_as_agent "${HERMES_BIN}" gateway start </dev/null || return 1
}
fi

# ===========================================================================
if [ "$AGENT_KIND" = "deepseek-harness" ]; then
  # Fresh base only (the typed caller rejects pre-existing bases). Do not
  # replace the upstream DeepSeek persona or uninstall other agent packages.
  ok "native DeepSeek profile owns its instructions; leaving base packages intact"
elif [ "$AGENT_KIND" != "aeon" ] && [ "$AGENT_KIND" != "openclaw" ] && [ "$AGENT_KIND" != "agent-zero" ] && [ "$AGENT_KIND" != "hermes" ] && [ "$AGENT_KIND" != "openbot" ] && [ "$AGENT_KIND" != "nuphos" ] && [ "$AGENT_KIND" != "catalog-app" ] && ! is_linux_computer; then
say "6/7  Hivra system prompt (clean assistant persona)"
# ===========================================================================
# bux's installer wrote /home/bux/system-prompt.md (Telegram/agency persona) and
# symlinked ~/CLAUDE.md + ~/AGENTS.md to it. claude reads ~/CLAUDE.md, codex reads
# ~/AGENTS.md (the hivra-chat server runs the CLI with cwd=$HOME), so overwriting
# this one file rebrands BOTH agents. We replace the content but KEEP the symlinks.
# Codex boxes get a codex-flavored persona (no browser section); claude boxes
# get the browser-aware one. Falls back to the claude prompt if the codex
# variant is missing.
PROMPT_SRC="system-prompt.md"
if [ "$AGENT_KIND" = "codex" ] && [ -f "$SRC_DIR/system-prompt-codex.md" ]; then
  PROMPT_SRC="system-prompt-codex.md"
fi
install -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0644 \
  "$SRC_DIR/$PROMPT_SRC" "${AGENT_HOME}/system-prompt.md"
ln -sfn "${AGENT_HOME}/system-prompt.md" "${AGENT_HOME}/CLAUDE.md"
ln -sfn "${AGENT_HOME}/system-prompt.md" "${AGENT_HOME}/AGENTS.md"
chown -h "${AGENT_USER}:${AGENT_USER}" "${AGENT_HOME}/CLAUDE.md" "${AGENT_HOME}/AGENTS.md"
ok "Hivra system prompt installed (${PROMPT_SRC}) + ~/CLAUDE.md, ~/AGENTS.md re-pointed"
else
say "6/7  strip the base installer's coding-agent cruft (${AGENT_KIND} profile)"
# ===========================================================================
# Dashboard agents and Linux Desktop never run the claude/codex CLIs, but the
# shared bux base installer built them and wrote a coding persona
# (system-prompt.md → CLAUDE.md/AGENTS.md symlinks, SOUL.md). Strip it so the
# box is a clean ${AGENT_KIND} profile. Dashboard agents keep ~/.claude/ because
# the browser stack's browser.env contract lives there; Linux Desktop removes
# that agent state below. Keep node, the access gateway and ~/.npm-global
# (OpenClaw lives there).
rm -f "${AGENT_HOME}/system-prompt.md" "${AGENT_HOME}/CLAUDE.md" "${AGENT_HOME}/AGENTS.md" \
      "${AGENT_HOME}/SOUL.md" "${AGENT_HOME}/.claude.json" 2>/dev/null || true
rm -rf "${AGENT_HOME}/.codex" 2>/dev/null || true
if ! uses_standalone_access_base; then
  # Uninstall the coding CLIs: codex = the bux user's npm-global; claude = system npm
  # (/usr/lib/node_modules + /usr/bin/claude). rm-fallback if npm can't resolve them.
  sudo -iu "${AGENT_USER}" bash -lc 'npm uninstall -g @openai/codex >/dev/null 2>&1' || true
  npm uninstall -g @anthropic-ai/claude-code >/dev/null 2>&1 || true
  rm -rf /usr/lib/node_modules/@anthropic-ai/claude-code /usr/bin/claude 2>/dev/null || true
fi
if is_linux_computer; then
  # No browser automation or agent skill contract survives on a plain computer.
  rm -rf "${AGENT_HOME}/.claude" "${AGENT_HOME}/.agents" 2>/dev/null || true
  ok "${AGENT_KIND} box — stripped claude/codex CLIs, agent state and persona docs"
else
  ok "${AGENT_KIND} box — stripped claude/codex CLIs + persona docs (kept .claude/browser.env)"
fi
fi

# Native terminal setup belongs to the guest, not the Proxmox host. Provider
# VMs and direct guest installs need the same CLI, box shell and access paths.
install_native_terminals() {
  [ -x /usr/local/bin/ttyd ] || die "ttyd is missing after the base installation"
  install -o root -g root -m 0755 "$SRC_DIR/hivra-agent-shell" /usr/local/bin/hivra-agent-shell
  install -d -o root -g root -m 0755 /etc/systemd/system/bux-ttyd.service.d
  install -o root -g root -m 0644 "$SRC_DIR/bux-ttyd-base-path.conf" /etc/systemd/system/bux-ttyd.service.d/base-path.conf
  install -o root -g root -m 0644 "$SRC_DIR/bux-box-ttyd.service" /etc/systemd/system/bux-box-ttyd.service
  if [ "${AGENT_KIND:-}" = "linux-desktop" ] || [ "${AGENT_KIND:-}" = "linux-server" ]; then
    sed -i 's#^WorkingDirectory=.*#WorkingDirectory=/home/bux/Hivra#' \
      /etc/systemd/system/bux-ttyd.service.d/base-path.conf \
      /etc/systemd/system/bux-box-ttyd.service
  fi
}
start_native_terminals() {
  systemctl enable bux-ttyd.service bux-box-ttyd.service
  systemctl restart bux-ttyd.service bux-box-ttyd.service
}
install_native_terminals

# Keep Claude Code's per-project approvals out of commits. "Yes, and don't ask
# again" saves the approved command, passwords and tokens included, to
# .claude/settings.local.json. Claude Code adds that path to the global git
# ignore the first time it writes the file, but not for a file created another
# way or one a repository already tracks, and a fresh computer starts with no
# ignore at all. Two layers, both box-wide and both inert for other files:
#  1. the agent user's default git ignore (~/.config/git/ignore, the file
#     Claude Code itself appends to) lists the path, so `git add -A` skips it;
#  2. every repository created or cloned on the computer gets a pre-commit hook
#     (system init.templateDir, a copy of git's stock template plus the hook)
#     that refuses a commit staging that file. Deleting it is still allowed.
# A repository that sets its own core.hooksPath runs its own hooks instead.
install_git_secret_guard() {
  local template=/usr/local/share/hivra/git-template ignore_dir="${AGENT_HOME}/.config/git"
  local ignore="$ignore_dir/ignore" pattern='**/.claude/settings.local.json'
  install -d -o root -g root -m 0755 /usr/local/share/hivra
  rm -rf "$template"
  if [ -d /usr/share/git-core/templates ]; then
    cp -a /usr/share/git-core/templates "$template"
  else
    install -d -o root -g root -m 0755 "$template"
  fi
  install -d -o root -g root -m 0755 "$template/hooks"
  cat >"$template/hooks/pre-commit" <<'HOOK'
#!/bin/sh
# Hivra: refuse to commit Claude Code's local approvals file. "Don't ask again"
# saves approved commands there, passwords and tokens included.
blocked="$(git diff --cached --name-only --diff-filter=ACMR -z \
  | tr '\0' '\n' | grep -E '(^|/)\.claude/settings\.local\.json$')"
[ -z "$blocked" ] && exit 0
{
  echo "Hivra: commit blocked. These files hold Claude Code's saved approvals,"
  echo "which can include passwords and tokens, and must not be committed:"
  printf '%s\n' "$blocked" | sed 's/^/  /'
  echo "Unstage them with: git rm --cached <path>"
  echo "Then add '.claude/settings.local.json' to .gitignore."
} >&2
exit 1
HOOK
  chown root:root "$template/hooks/pre-commit"
  chmod 0755 "$template/hooks/pre-commit"
  git config --system init.templateDir "$template"
  local dir
  for dir in "${AGENT_HOME}/.config" "$ignore_dir"; do
    [ -d "$dir" ] || install -d -o "${AGENT_USER}" -g "${AGENT_USER}" -m 0700 "$dir"
  done
  if ! { [ -f "$ignore" ] && grep -qxF "$pattern" "$ignore"; }; then
    printf '%s\n' "$pattern" >>"$ignore"
  fi
  chown "${AGENT_USER}:${AGENT_USER}" "$ignore"
  chmod 0644 "$ignore"
}
install_git_secret_guard
ok "git guard: .claude/settings.local.json is ignored and refused at commit"

# ===========================================================================
say "7/7  enable + start the services"
hermes_guest_phase services_start
# ===========================================================================
systemctl daemon-reload
start_native_terminals
if [ "$WANT_BROWSER" = 1 ]; then
  systemctl enable --now hivra-xvfb.service hivra-x11vnc.service hivra-novnc.service
  systemctl enable --now bux-local-browser.service
  ok "browser-view stack + bux-local-browser enabled and started"
else
  # Make sure a stray browser keeper isn't running on a codex box.
  systemctl disable --now bux-local-browser.service >/dev/null 2>&1 || true
fi
if [ "$AGENT_KIND" != "deepseek-harness" ] && [ "$PROVIDER_DESKTOP_PREPARE_ONLY" != 1 ]; then
  systemctl enable --now bux-hivra-chat.service
  ok "bux-hivra-chat enabled and started"
fi
if [ "$PROVIDER_DESKTOP_PREPARE_ONLY" != 1 ]; then
  systemctl enable --now hivra-surface-watchdog.service >/dev/null 2>&1 \
    || warn "surface watchdog did not start; surfaces keep their own retries but box-side autoheal is off"
fi
if [ "$AGENT_KIND" = "aeon" ]; then
  systemctl enable --now bux-aeon.service >/dev/null 2>&1 \
    || die "Aeon service did not start"
  ok "bux-aeon enabled + started (dashboard on :${AEON_DASHBOARD_PORT:-5555}, mounted at /aeon)"
fi
if [ "$AGENT_KIND" = "openclaw" ]; then
  systemctl enable --now bux-openclaw.service >/dev/null 2>&1 \
    || die "OpenClaw service did not start"
  ok "bux-openclaw enabled + started (Control UI on :${OPENCLAW_GATEWAY_PORT:-18789}, mounted at /openclaw)"
fi

if [ "$AGENT_KIND" = "agent-zero" ]; then
  systemctl enable --now hivra-agent-zero.service >/dev/null 2>&1 \
    || die "Agent Zero service did not start"
  ok "hivra-agent-zero enabled + started (dashboard on 127.0.0.1:${AGENT_ZERO_PORT:-50080}, mounted at /agent-zero)"
fi

if [ "$AGENT_KIND" = "openbot" ]; then
  systemctl enable --now hivra-openbot.service >/dev/null 2>&1 \
    || die "OpenBot service did not start"
  ok "hivra-openbot enabled + started (waits for the owner's CopilotKit Intelligence key)"
fi

if [ "$AGENT_KIND" = "nuphos" ]; then
  systemctl enable --now hivra-nuphos.service >/dev/null 2>&1 \
    || die "Nuphos service did not start"
  ok "hivra-nuphos enabled + started (console on 127.0.0.1:${NUPHOS_PORT:-3102})"
fi

if [ "$AGENT_KIND" = "hermes" ]; then
  systemctl enable --now bux-hermes.service >/dev/null 2>&1 \
    || die "Hermes service did not start"
  ok "bux-hermes enabled + started (Hermes web UI on 127.0.0.1:${HERMES_PORT}, mounted at /hermes)"
  hermes_guest_phase native_dashboard_started
  if hermes_gateway_setup; then
    rm -f -- "${HERMES_GATEWAY_NOTE}"
    ok "Hermes gateway installed as a user service with linger (scheduled tasks and chat channels)"
    hermes_guest_phase native_gateway_started
  elif [ "$HERMES_BAKED" = 1 ]; then
    die "baked Hermes gateway did not start"
  else
    warn "Hermes gateway could not be installed or started; the dashboard works but scheduled tasks and chat channels will not run until you run: hermes gateway install"
    printf 'hermes gateway install failed at launch\n' > "${HERMES_GATEWAY_NOTE}" 2>/dev/null \
      && chown "${AGENT_USER}:${AGENT_USER}" "${HERMES_GATEWAY_NOTE}" 2>/dev/null || true
  fi
fi

# --- post-flight ------------------------------------------------------------
echo
say "post-flight checks"
wait_for_http() {
  local url="$1" tries="${2:-60}" max_tries code attempt
  max_tries=$((tries * 2))
  for attempt in $(seq 1 "$max_tries"); do
    code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
    case "$code" in 2??|3??|401|403) return 0 ;; esac
    if [ "$attempt" -le 10 ]; then sleep 0.5; else sleep 1; fi
  done
  return 1
}
wait_for_exact_http_200() {
  local url="$1" code attempt
  for attempt in $(seq 1 120); do
    code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
    [ "$code" = 200 ] && return 0
    if [ "$attempt" -le 10 ]; then sleep 0.5; else sleep 1; fi
  done
  return 1
}
wait_for_unix_http_200() {
  local socket="$1" url="$2" code attempt
  for attempt in $(seq 1 120); do
    code="$(curl -sS --max-time 5 --unix-socket "$socket" -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
    [ "$code" = 200 ] && return 0
    if [ "$attempt" -le 10 ]; then sleep 0.5; else sleep 1; fi
  done
  return 1
}
verify_native_terminals() {
  local unit
  for unit in bux-ttyd.service bux-box-ttyd.service; do
    systemctl is-active --quiet "$unit" || die "native terminal service is not active: $unit"
  done
  # Both terminals listen only on bux-owned unix sockets (no loopback port).
  wait_for_unix_http_200 /run/hivra-terminal/ttyd.sock 'http://localhost/terminal/' \
    || die "agent terminal did not pass its socket readiness check"
  wait_for_unix_http_200 /run/hivra-box-terminal/ttyd.sock 'http://localhost/box-terminal/' \
    || die "box terminal did not pass its socket readiness check"
}
# The owner reaches both terminals only through the gateway, so check them the
# same way once it answers: the gateway must report each on its owner-only
# socket (its own owner and mode checks) and answer a proxied request with 200.
# A check made around the gateway would pass while the gateway refused the
# socket, since nothing listens on the old loopback ports.
verify_terminals_through_gateway() {
  local header meta
  header="$(mktemp /run/hivra-terminal-check.XXXXXX)"
  chmod 0600 "$header"
  printf 'Authorization: Bearer %s\n' "$(cat "${AGENT_HOME}/.hivra/api-token")" > "$header"
  for _ in $(seq 1 30); do
    meta="$(curl -fsS --max-time 5 -H @"$header" "http://127.0.0.1:${HIVRA_CHAT_PORT}/api/meta" 2>/dev/null || true)"
    if printf '%s' "$meta" | python3 -I -c 'import json, sys
t = json.load(sys.stdin).get("terminals") or {}
sys.exit(0 if t.get("terminal") == "socket" and t.get("boxTerminal") == "socket" else 1)' 2>/dev/null \
      && [ "$(curl -sS --max-time 5 -H @"$header" -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HIVRA_CHAT_PORT}/terminal/" 2>/dev/null || true)" = 200 ] \
      && [ "$(curl -sS --max-time 5 -H @"$header" -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HIVRA_CHAT_PORT}/box-terminal/" 2>/dev/null || true)" = 200 ]; then
      rm -f -- "$header"
      return 0
    fi
    sleep 2
  done
  rm -f -- "$header"
  return 1
}
# The real user path to Agent Zero runs through the gateway: bearer auth, the
# app's own sign-in, the pinned entry document and the native CSRF contract.
# /healthz alone says nothing about it — a container that has stopped serving
# still leaves healthz green. Gate readiness on the same request the owner
# makes, not on the app's bare port.
wait_for_agent_zero_gateway() {
  local header
  header="$(mktemp /run/hivra-agent-zero-check.XXXXXX)"
  chmod 0600 "$header"
  printf 'Authorization: Bearer %s\n' "$(cat "${AGENT_HOME}/.hivra/api-token")" > "$header"
  local tries="${1:-75}"
  for _ in $(seq 1 "$tries"); do
    curl -fsS --max-time 5 -H @"$header" "http://127.0.0.1:${HIVRA_CHAT_PORT}/agent-zero/api/csrf_token" 2>/dev/null \
      | python3 -I -c 'import json, sys
try:
  d = json.load(sys.stdin)
except Exception:
  sys.exit(1)
sys.exit(0 if d.get("ok") is True and len(str(d.get("token") or "")) == 43 and len(str(d.get("runtime_id") or "")) == 16 else 1)' \
      && { rm -f -- "$header"; return 0; }
    sleep 4
  done
  rm -f -- "$header"
  return 1
}
wait_for_browser_ready() {
  local env_file="$1" cdp_port="$2" cdp_code novnc_code unit units_ready
  for _ in $(seq 1 60); do
    units_ready=1
    for unit in hivra-xvfb.service hivra-x11vnc.service hivra-novnc.service bux-local-browser.service; do
      if ! systemctl is-active --quiet "$unit"; then
        units_ready=0
        break
      fi
    done
    if [ "$units_ready" = 1 ] \
      && [ -s "$env_file" ] \
      && grep -Eq "^BU_CDP_WS=ws://127\\.0\\.0\\.1:${cdp_port}/devtools/browser/[A-Za-z0-9._-]+$" "$env_file"; then
      cdp_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
        "http://127.0.0.1:${cdp_port}/json/version" 2>/dev/null || true)"
      novnc_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' \
        'http://127.0.0.1:6080/vnc.html' 2>/dev/null || true)"
      [ "$cdp_code" = 200 ] && [ "$novnc_code" = 200 ] && return 0
    fi
    sleep 2
  done
  return 1
}
if [ "$HERMES_BAKED" = 1 ]; then
  wait_for_exact_http_200 "http://127.0.0.1:${HERMES_WEBAPP_PORT}/" &
  HERMES_WEBAPP_PID=$!
  trap 'kill "$HERMES_WEBAPP_PID" 2>/dev/null || true; wait "$HERMES_WEBAPP_PID" 2>/dev/null || true' EXIT
fi
verify_native_terminals
if [ "$WANT_BROWSER" = 1 ]; then
  if ! wait_for_browser_ready "${AGENT_HOME}/.claude/browser.env" "${CDP_PORT}"; then
    for unit in hivra-xvfb.service hivra-x11vnc.service hivra-novnc.service bux-local-browser.service; do
      journalctl -u "$unit" -n 50 --no-pager >&2 2>/dev/null || true
    done
    die "browser automation and live view did not become ready"
  fi
  ok "browser automation and live view passed local readiness"
fi
if [ "$AGENT_KIND" = "deepseek-harness" ] || [ "$PROVIDER_DESKTOP_PREPARE_ONLY" = 1 ]; then
  # Return to the same lock-owning Python entrypoint. It publishes the pinned
  # native runtime, immutable gateway, origin and service before readiness and
  # runtime receipt generation. This base pass is not a completed launch.
  ok "native guest base prepared; returning to the shared installer"
  exit 0
fi
systemctl is-active --quiet bux-hivra-chat.service || die "hivra-chat service is not active"
if ! wait_for_exact_http_200 "http://127.0.0.1:${HIVRA_CHAT_PORT}/healthz"; then
  journalctl -u bux-hivra-chat.service -n 50 --no-pager >&2 2>/dev/null || true
  die "hivra-chat health endpoint is not ready"
fi
ok "hivra-chat answering on 127.0.0.1:${HIVRA_CHAT_PORT}/healthz"
if ! verify_terminals_through_gateway; then
  journalctl -u bux-hivra-chat.service -u bux-ttyd.service -u bux-box-ttyd.service -n 50 --no-pager >&2 2>/dev/null || true
  die "terminals did not answer through the gateway on their owner-only sockets"
fi
ok "Terminal and computer terminal answer through the gateway on their owner-only sockets"

if [ "$AGENT_KIND" = "linux-desktop" ]; then
  say "Linux Desktop capability installation"
  REMOTE_DESKTOP_RESULT="$(python3 -I -B "$SRC_DIR/remote-desktop/install-guest.py" \
    --apply \
    --computer-kind hivra-agent \
    --computer-id "$HIVRA_COMPUTER_ID" \
    --control-origin "$HIVRA_CONTROL_ORIGIN" \
    --public-origin "$HIVRA_PUBLIC_ORIGIN" \
    --source-dir "$SRC_DIR/remote-desktop")" \
    || die "Linux Desktop capability installation failed"
  [[ "$REMOTE_DESKTOP_RESULT" != *$'\n'* ]] \
    || die "Linux Desktop capability receipt has unexpected output"
  printf '%s\n' "$REMOTE_DESKTOP_RESULT" \
    | grep -Eq '^HIVRA_REMOTE_DESKTOP_INSTALLED \{"capabilityGeneration":"[0-9a-f-]{36}","computerId":"[0-9a-f-]{36}","computerKind":"hivra-agent","observedRevision":"[0-9a-f]{64}","protocol":"hivra-remote-desktop-installed-v1","transport":"selkies-websocket"\}$' \
    || die "Linux Desktop capability receipt is invalid"
  ok "Linux Desktop capability installed before computer readiness"
fi

if [ "$AGENT_KIND" = "aeon" ]; then
  systemctl is-active --quiet bux-aeon.service || die "Aeon service is not active"
  wait_for_http "http://127.0.0.1:${AEON_PORT}/aeon/" || die "Aeon dashboard did not become ready"
  ok "Aeon dashboard passed runtime-specific readiness"
elif [ "$AGENT_KIND" = "openclaw" ]; then
  systemctl is-active --quiet bux-openclaw.service || die "OpenClaw service is not active"
  # The Control UI answers at its basePath (/openclaw on a launch from 2026.11.17.7);
  # with a basePath set, the gateway's root answers 503.
  OPENCLAW_UI_PATH="/"
  if grep -Eq '"basePath": *"/openclaw"' "${OPENCLAW_CFG_DIR}/openclaw.json" 2>/dev/null; then OPENCLAW_UI_PATH="/openclaw/"; fi
  wait_for_http "http://127.0.0.1:${OPENCLAW_PORT}${OPENCLAW_UI_PATH}" || die "OpenClaw Control UI did not become ready"
  ok "OpenClaw passed runtime-specific readiness"
elif [ "$AGENT_KIND" = "agent-zero" ]; then
  systemctl is-active --quiet hivra-agent-zero.service || die "Agent Zero service is not active"
  # The Agent Zero image is several GB and initialises on first start; allow
  # up to 5 minutes instead of failing a healthy cold start at 2.
  wait_for_http "http://127.0.0.1:${A0_PORT}/" 150 || die "Agent Zero dashboard did not become ready within 5 minutes"
  docker inspect -f '{{.State.Running}}' hivra-agent-zero 2>/dev/null | grep -Fxq true \
    || die "Agent Zero container is not running"
  if ! wait_for_agent_zero_gateway 75; then
    journalctl -u bux-hivra-chat.service -u hivra-agent-zero.service -n 50 --no-pager >&2 2>/dev/null || true
    die "Agent Zero did not pass its gateway path (login + entry + CSRF) within 5 minutes"
  fi
  ok "Agent Zero passed runtime-specific readiness (real path through the gateway)"
elif [ "$AGENT_KIND" = "openbot" ]; then
  systemctl is-active --quiet hivra-openbot.service || die "OpenBot service is not active"
  # OpenBot starts only once the owner gives its Intelligence key, so before
  # then the gateway's setup page is the readiness gate.
  wait_for_http "http://127.0.0.1:${HIVRA_CHAT_PORT}/healthz" || die "Hivra gateway did not become ready"
  ok "OpenBot passed runtime-specific readiness (waiting for its Intelligence key)"
elif [ "$AGENT_KIND" = "nuphos" ]; then
  systemctl is-active --quiet hivra-nuphos.service || die "Nuphos service is not active"
  wait_for_http "http://127.0.0.1:${NUPHOS_PORT:-3102}/" 90 || die "Nuphos runtime console did not become ready within 3 minutes"
  ok "Nuphos passed runtime-specific readiness"
elif [ "$AGENT_KIND" = "hermes" ]; then
  systemctl is-active --quiet bux-hermes.service || die "Hermes service is not active"
  # The first start loads Hermes's Python environment; allow up to 3 minutes.
  wait_for_http "http://127.0.0.1:${HERMES_PORT}/" 90 || die "Hermes web UI did not become ready within 3 minutes"
  ok "Hermes passed runtime-specific readiness"
  if hermes_as_agent systemctl --user is-active --quiet "${HERMES_GATEWAY_UNIT}"; then
    ok "Hermes gateway is active (scheduled tasks and chat channels can run)"
  elif [ "$HERMES_BAKED" = 1 ]; then
    die "baked Hermes gateway is not active"
  else
    warn "Hermes gateway is not active; scheduled tasks and chat channels will not run (dashboard is unaffected)"
  fi
  if [ "$HERMES_BAKED" = 1 ]; then
    wait "$HERMES_WEBAPP_PID" || die "baked Hermes Webapp is not served"
    trap - EXIT
    ok "baked Hermes Webapp passed local readiness"
  elif wait_for_exact_http_200 "http://127.0.0.1:${HERMES_WEBAPP_PORT:-9120}/"; then
    ok "Hermes Webapp is served (the agent page opens it at /hermes)"
  else
    warn "Hermes Webapp is not served; the agent page shows Hermes's dashboard at /hermes until it is"
  fi
fi

# Record the exact installed state after every runtime-specific readiness gate.
# This private receipt deliberately excludes credentials, user files, browser
# profiles, process environments and command lines. It is evidence for a later
# release review, not an automatic release or redistribution approval.
hermes_guest_phase local_ready
BUNDLE_VERSION="$(tr -d '[:space:]' < "$SRC_DIR/VERSION")"
RECEIPT_ARGS=(
  --provisioner-version "$BUNDLE_VERSION"
  --agent-kind "$AGENT_KIND"
  --substrate "$COMPUTER_SUBSTRATE"
  --browser-enabled "$WANT_BROWSER"
)
if [ "$AGENT_KIND" = "agent-zero" ]; then
  RECEIPT_ARGS+=(--agent-zero-image "$A0_IMAGE")
elif [ "$AGENT_KIND" = "openbot" ]; then
  RECEIPT_ARGS+=(--agent-zero-image "$OB_IMAGE")
elif [ "$AGENT_KIND" = "nuphos" ]; then
  RECEIPT_ARGS+=(--agent-zero-image "$NU_IMAGE")
fi
RECEIPT_RESULT="$(python3 "$SRC_DIR/hivra-runtime-receipt.py" "${RECEIPT_ARGS[@]}")" \
  || die "installed runtime receipt generation failed"
printf '%s\n' "$RECEIPT_RESULT" | grep -Eq '^HIVRA_RUNTIME_RECEIPT_V1 sha256=[0-9a-f]{64} packages=[1-9][0-9]* sbomSha256=[0-9a-f]{64} sbomComponents=[1-9][0-9]* noticeSha256=[0-9a-f]{64}$' \
  || die "installed runtime receipt marker is invalid"
(cd /var/lib/hivra && sha256sum -c --status runtime-receipt.sha256 \
  && sha256sum -c --status runtime-sbom.sha256 \
  && sha256sum -c --status runtime-notice-manifest.sha256) \
  || die "installed runtime evidence checksum verification failed"
ok "$RECEIPT_RESULT"
hermes_guest_phase receipt_verified

if [ "$AGENT_KIND" = "aeon" ]; then
  LOGIN_HINT="sudo -iu ${AGENT_USER} gh auth login   (or paste a PAT in the dashboard Connect step)"
  STATUS_HINT="sudo -iu ${AGENT_USER} gh auth status"
elif [ "$AGENT_KIND" = "openclaw" ]; then
  LOGIN_HINT="open the Control UI (/openclaw) and configure model providers + channels there"
  STATUS_HINT="systemctl status bux-openclaw --no-pager; curl -fsS http://127.0.0.1:${OPENCLAW_GATEWAY_PORT:-18789}${OPENCLAW_UI_PATH:-/} -o /dev/null -w '%{http_code}\n'"
elif [ "$AGENT_KIND" = "hermes" ]; then
  LOGIN_HINT="open the Hermes web UI (/hermes); a managed model is pre-seeded. Scheduled tasks and chat channels run in the Hermes gateway (user service). Update with: sudo -iu ${AGENT_USER} hermes update"
  STATUS_HINT="systemctl status bux-hermes --no-pager; sudo -iu ${AGENT_USER} hermes gateway status; curl -fsS http://127.0.0.1:${HERMES_PORT:-9119}/ -o /dev/null -w '%{http_code}\n'"
elif [ "$AGENT_KIND" = "openbot" ]; then
  LOGIN_HINT="open the agent page (/openbot/) and paste a CopilotKit Intelligence key once; a managed model is pre-seeded"
  STATUS_HINT="systemctl status hivra-openbot --no-pager; docker logs --tail 40 hivra-openbot 2>&1 | tail -40; curl -fsS http://127.0.0.1:${OPENBOT_PORT:-3101}/ -o /dev/null -w '%{http_code}\n'"
elif [ "$AGENT_KIND" = "nuphos" ]; then
  LOGIN_HINT="open the agent page (/nuphos/), set the runtime console password, then press Connect to Nuphos and sign in to Claude from the Nuphos app"
  STATUS_HINT="systemctl status hivra-nuphos --no-pager; docker logs --tail 40 hivra-nuphos 2>&1 | tail -40; curl -fsS http://127.0.0.1:${NUPHOS_PORT:-3102}/ -o /dev/null -w '%{http_code}\n'"
elif [ "$AGENT_KIND" = "catalog-app" ]; then
  LOGIN_HINT="open the agent page (/app/) to reach the installed catalog app"
  STATUS_HINT="cat /etc/hivra/catalog-app.json; systemctl status hivra-catalog-app bux-catalog-app --no-pager 2>/dev/null || true"
elif [ "$AGENT_KIND" = "agent-zero" ]; then
  LOGIN_HINT="open the dashboard (/agent-zero) — a managed model is pre-seeded; change it in Agent Zero's Settings if you prefer your own"
  STATUS_HINT="systemctl status hivra-agent-zero --no-pager; docker logs --tail 40 hivra-agent-zero 2>&1 | tail -40; curl -fsS http://127.0.0.1:${AGENT_ZERO_PORT:-50080}/ -o /dev/null -w '%{http_code}\n'"
elif [ "$AGENT_KIND" = "linux-desktop" ]; then
  LOGIN_HINT="none — Linux Desktop has no agent account login"
  STATUS_HINT="systemctl status bux-hivra-chat bux-ttyd bux-box-ttyd --no-pager"
elif [ "$AGENT_KIND" = "linux-server" ]; then
  LOGIN_HINT="none — a Linux computer has no agent account login"
  STATUS_HINT="systemctl status bux-hivra-chat bux-ttyd bux-box-ttyd --no-pager"
elif [ "$AGENT_KIND" = "codex" ]; then
  LOGIN_HINT="sudo -iu ${AGENT_USER} codex login --device-auth"
  STATUS_HINT="sudo -iu ${AGENT_USER} codex login status"
else
  LOGIN_HINT="sudo -iu ${AGENT_USER} claude auth login"
  STATUS_HINT="sudo -iu ${AGENT_USER} claude auth status"
fi

cat <<EOF

${c_green}${c_bold}Provisioning complete (${AGENT_KIND}).${c_reset}

  Account setup:

      ${c_bold}${LOGIN_HINT}${c_reset}

  Then verify with:

      ${STATUS_HINT}

  The Hivra gateway at :${HIVRA_CHAT_PORT} exposes only the authenticated
  surfaces supported by ${AGENT_KIND}.$(is_linux_computer && echo " Agent chat and agent login are disabled." || echo "")

  ${c_dim}Exposure (chat) is intentionally NOT configured here — see README
  for the cloudflared --protocol http2 / named-tunnel / Caddy options.${c_reset}
EOF
