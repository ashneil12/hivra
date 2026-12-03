export interface ProxmoxProvisionLockOptions {
  lockDir?: string;
  deadlineSeconds?: number;
  missingPidGraceSeconds?: number;
  staleTtlSeconds?: number;
  pollIntervalSeconds?: number;
}

function shQuote(value: string | number): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function buildProxmoxProvisionLockPrelude(
  options: ProxmoxProvisionLockOptions = {}
): string {
  const lockDir = options.lockDir ?? "/run/lock/hermes-proxmox-provision.lock.d";
  const deadlineSeconds = options.deadlineSeconds ?? 600;
  const missingPidGraceSeconds = options.missingPidGraceSeconds ?? 30;
  const pollIntervalSeconds = options.pollIntervalSeconds ?? 1;
  const lockDirLiteral = options.lockDir ? shQuote(lockDir) : lockDir;
  return `HERMES_PROXMOX_LOCK_DIR=${lockDirLiteral}
HERMES_PROXMOX_LOCK_REAP_GUARD="$HERMES_PROXMOX_LOCK_DIR.reaping"
HERMES_PROXMOX_LOCK_DEADLINE=$((SECONDS + ${deadlineSeconds}))
HERMES_PROXMOX_LOCK_MISSING_PID_GRACE=${missingPidGraceSeconds}
HERMES_PROXMOX_LOCK_OWNER="$$-$(date +%s)-\${RANDOM:-0}"
hermes_lock_mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || printf ''
}
hermes_lock_is_stale() {
  [ -d "$HERMES_PROXMOX_LOCK_DIR" ] || return 1
  local holder_pid now_epoch dir_mtime dir_age
  holder_pid="$(cat "$HERMES_PROXMOX_LOCK_DIR/pid" 2>/dev/null || true)"
  now_epoch="$(date +%s)"
  dir_mtime="$(hermes_lock_mtime "$HERMES_PROXMOX_LOCK_DIR")"
  dir_age=-1
  case "$dir_mtime" in
    ''|*[!0-9]*) ;;
    *) dir_age=$((now_epoch - dir_mtime)) ;;
  esac
  case "$holder_pid" in
    ''|*[!0-9]*)
      [ "$dir_age" -ge "$HERMES_PROXMOX_LOCK_MISSING_PID_GRACE" ]
      return $?
      ;;
  esac
  if ! kill -0 "$holder_pid" 2>/dev/null; then
    return 0
  fi
  return 1
}
hermes_lock_release() {
  local current_pid current_owner reap_pid
  current_pid="$(cat "$HERMES_PROXMOX_LOCK_DIR/pid" 2>/dev/null || true)"
  current_owner="$(cat "$HERMES_PROXMOX_LOCK_DIR/owner" 2>/dev/null || true)"
  if [ "$current_pid" = "$$" ] && [ "$current_owner" = "$HERMES_PROXMOX_LOCK_OWNER" ]; then
    rm -rf "$HERMES_PROXMOX_LOCK_DIR"
  fi
  reap_pid="$(cat "$HERMES_PROXMOX_LOCK_REAP_GUARD/pid" 2>/dev/null || true)"
  if [ "$reap_pid" = "$$" ]; then
    rm -rf "$HERMES_PROXMOX_LOCK_REAP_GUARD"
  fi
}
trap 'hermes_lock_release' EXIT
trap 'hermes_lock_release; exit 143' TERM
trap 'hermes_lock_release; exit 130' INT
trap 'hermes_lock_release; exit 129' HUP
while ! mkdir "$HERMES_PROXMOX_LOCK_DIR" 2>/dev/null; do
  if hermes_lock_is_stale; then
    if mkdir "$HERMES_PROXMOX_LOCK_REAP_GUARD" 2>/dev/null; then
      printf '%s\n' "$$" > "$HERMES_PROXMOX_LOCK_REAP_GUARD/pid" 2>/dev/null || true
      if hermes_lock_is_stale; then
        if mv "$HERMES_PROXMOX_LOCK_DIR" "$HERMES_PROXMOX_LOCK_DIR.reap.$$" 2>/dev/null; then
          rm -rf "$HERMES_PROXMOX_LOCK_DIR.reap.$$"
        fi
      fi
      rm -rf "$HERMES_PROXMOX_LOCK_REAP_GUARD"
      continue
    else
      reap_pid="$(cat "$HERMES_PROXMOX_LOCK_REAP_GUARD/pid" 2>/dev/null || true)"
      reap_mtime="$(hermes_lock_mtime "$HERMES_PROXMOX_LOCK_REAP_GUARD")"
      case "$reap_pid" in
        ''|*[!0-9]*)
          case "$reap_mtime" in
            ''|*[!0-9]*) ;;
            *)
              if [ $(( $(date +%s) - reap_mtime )) -ge "$HERMES_PROXMOX_LOCK_MISSING_PID_GRACE" ]; then
                if mv "$HERMES_PROXMOX_LOCK_REAP_GUARD" "$HERMES_PROXMOX_LOCK_REAP_GUARD.old.$$" 2>/dev/null; then
                  rm -rf "$HERMES_PROXMOX_LOCK_REAP_GUARD.old.$$"
                fi
              fi
              ;;
          esac
          ;;
        *)
          if ! kill -0 "$reap_pid" 2>/dev/null; then
            if mv "$HERMES_PROXMOX_LOCK_REAP_GUARD" "$HERMES_PROXMOX_LOCK_REAP_GUARD.old.$$" 2>/dev/null; then
              rm -rf "$HERMES_PROXMOX_LOCK_REAP_GUARD.old.$$"
            fi
          fi
          ;;
      esac
    fi
  fi
  if [ "$SECONDS" -ge "$HERMES_PROXMOX_LOCK_DEADLINE" ]; then
    echo "Timed out waiting for hermes-proxmox provision lock" >&2
    exit 1
  fi
  sleep ${pollIntervalSeconds}
done
printf '%s\n' "$HERMES_PROXMOX_LOCK_OWNER" > "$HERMES_PROXMOX_LOCK_DIR/owner"
printf '%s\n' "$$" > "$HERMES_PROXMOX_LOCK_DIR/pid"`;
}
