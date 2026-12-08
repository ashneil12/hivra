#!/usr/bin/env bash
# Hivra guest agent hooks: emit vendor-neutral OSC 7501 Program Status and
# HMAC-signed OSC 7577 Program Resume sequences directly to the active PTY.
# Works inside hivra-sessiond, Hivra Web TerminalPanel, and any OSC 7501/7577 terminal.
set -euo pipefail

mode="${1:-}"
shift || true

emit_to_pty() {
  local seq="$1"
  if [ -t 1 ]; then
    printf '%s' "$seq"
  else
    ( printf '%s' "$seq" >/dev/tty ) 2>/dev/null || printf '%s' "$seq"
  fi
}

emit_osc7501() {
  local state="${1:?state required}"
  local app="${2:-agent}"
  local kind="${3:-}"
  local msg="${4:-}"
  case "$state" in
    idle|working|done|blocked|error|clear) ;;
    *) printf 'invalid OSC 7501 state: %s\n' "$state" >&2; exit 64 ;;
  esac
  app="${app//:/}"
  kind="${kind//:/}"
  local body="state=${state}:app=${app}"
  if [ -n "$kind" ]; then
    body="${body}:kind=${kind}"
  fi
  if [ -n "$msg" ]; then
    local b64
    b64="$(printf '%s' "$msg" | base64 | tr -d '\r\n')"
    body="${body}:msg=${b64}"
  fi
  emit_to_pty "$(printf '\033]7501;%s\033\\' "$body")"
}

emit_osc7577() {
  if [ -z "${HIVRA_RESUME_TOKEN:-}" ]; then
    return 0
  fi
  if command -v hivra >/dev/null 2>&1; then
    hivra hook osc7577 --pid "$PPID" -- "$@"
    return 0
  fi
  # Read HIVRA_RESUME_TOKEN strictly from env (never argv/cmdline).
  python3 -I - "$PPID" "$PWD" "$@" <<'PY'
import base64, hashlib, hmac, os, sys, time
token = os.environ.get("HIVRA_RESUME_TOKEN", "").encode()
if not token:
    sys.exit(0)
pid = sys.argv[1]
cwd = sys.argv[2]
argv = sys.argv[3:]
if not argv:
    sys.exit(0)
ts = str(int(time.time()))
b64_args = ",".join(base64.b64encode(a.encode()).decode() for a in argv)
b64_cwd = base64.b64encode(cwd.encode()).decode()
body = f"pid={pid}:time={ts}:argv={b64_args}:cwd={b64_cwd}"
mac = hmac.new(token, body.encode(), hashlib.sha256).hexdigest()
seq = f"\x1b]7577;{body}:mac={mac}\x1b\\"
try:
    with open("/dev/tty", "w", encoding="utf-8") as tty:
        tty.write(seq)
except OSError:
    sys.stdout.write(seq)
PY
}

case "$mode" in
  status)
    emit_osc7501 "$@"
    ;;
  resume)
    emit_osc7577 "$@"
    ;;
  *)
    printf 'usage: hivra-agent-hooks.sh status <state> [app] [kind] [msg] | resume <argv...>\n' >&2
    exit 64
    ;;
esac
