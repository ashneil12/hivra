// Host-side scripts and parsers for agent sleep and wake. Pure (no server
// imports) so the tests can run the scripts themselves against stub binaries.
//
// Every script is inline and goes through runProxmoxHostScript, so nothing here
// needs a provisioner release. They follow the lifecycle scripts: the exact
// binding tag is checked (a missing tag refuses), `set -euo pipefail`, every
// interpolated value is validated and shell quoted, and every `qm` call is
// wrapped in `timeout`.
//
// Fail toward awake. A VM in any state these scripts do not expect (a
// qmpstatus other than running or paused, a lock other than suspended) is
// refused and never resumed or suspended. Every script prints exactly one
// receipt line, and a reader that cannot parse it counts the run as failed.
//
// The fast path does not go through the qm CLI (about 0.6 s of start-up per
// call). A nap is QMP `stop` and its wake is QMP `cont`, and the guest fixups
// after any wake go straight to the guest agent socket, all through one small
// python3 helper (sleep/host-vm-control-program.ts). `qm` stays for the state
// read, hibernate, restore and the fallbacks.
//
// Receipts always exit 0 when they carry an answer, so the caller reads the
// receipt rather than the exit code. An unexpected shell failure still prints a
// receipt (reason script_error, state unknown) and keeps its non-zero exit.

import { allocationLockAcquired } from "@/lib/hivra/allocation-lock-audit";
import { operationWakeSlotKey, WAKE_SLOT_DIR } from "@/lib/proxmox/wake-slot-path";
import { isIPv4 } from "node:net";
import { buildProxmoxVmOwnedByInstanceCheck } from "@/lib/services/proxmox/script-builders";
import { isSafeGatewayHostname } from "@/lib/services/proxmox-gateway-caddy-site";
import { buildClassicHolderIdleProbe } from "@/lib/services/classic-holder-idle-probe";
import { hibernationDiscardBody } from "./agent-power-scripts";
import { buildVmidBoundGuestExecPrelude } from "@/lib/hivra/vmid-bound-guest-exec";
import { shellQuote } from "@/lib/hivra/proxmox-target";
import {
  CANARY_MEMORY_OVERCOMMIT_PROVISIONER_VERSIONS,
  canaryMemoryOvercommitShell,
  type CanaryMemoryOvercommit,
} from "@/lib/infrastructure/host-capacity-policy";
import {
  FAST_WAKE_ADMISSION_FALLBACK_EXIT,
  FAST_WAKE_ADMISSION_PROGRAM,
} from "@/lib/hivra/sleep/fast-wake-admission-program";
import {
  HOST_VM_CONTROL_INGRESS_PROGRAM,
  HOST_VM_CONTROL_PREFIX,
  HOST_VM_CONTROL_PROGRAM,
  HOST_VM_CONTROL_SOCKETS_PROGRAM,
} from "@/lib/hivra/sleep/host-vm-control-program";
import { INGRESS_PROXY_CLI, INGRESS_STATE_DIR, ingressStatsShell } from "@/lib/hivra/ingress/proxy-stats";
import {
  IDLE_PROBE_PREFIX,
  IDLE_PROBE_PROGRAM,
  IDLE_PROBE_TELEGRAM_PROGRAM,
  IDLE_PROBE_VERSION,
  TELEGRAM_ENV_VALUE_PY,
} from "@/lib/hivra/sleep/idle-probe-program";
import { type TelegramProbeFacts } from "@/lib/hivra/telegram-wake/coverage";
import { parseChannelProbeFacts, type ChannelProbeFacts } from "@/lib/hivra/sleep/idle-probe-program";
import { CHANNEL_WAKE_CHANNEL_NAMES, type ChannelWakeChannel } from "@/lib/hivra/channel-wake/config";
import {
  GENERIC_CHANNEL_SPECS,
  TELEGRAM_CHANNEL_SPEC,
  allowedCoveredChannels,
  channelFpsEnv,
  channelFpsPython,
  channelGatePerl,
  coverableProbeTags,
  genericChannelSpec,
} from "@/lib/hivra/channel-wake/registry";
import type { ChannelWakeSpec } from "@/lib/hivra/channel-wake/types";
import { probeProfileJson, type ChannelWakeSource, type ProbeProfile } from "@/lib/hivra/agent-profiles";
import { buildProfileProbeProgram } from "@/lib/hivra/sleep/profile-probe-program";

export const SLEEP_RESULT_PREFIX = "HIVRA_SLEEP_RESULT ";
export const WAKE_RESULT_PREFIX = "HIVRA_WAKE_RESULT ";
export const IDLE_REFUSED_PREFIX = "HIVRA_IDLE_REFUSED ";

export type SleepScriptTier = "nap" | "hibernate";
/** What the script saw the computer as: awake, paused, saved to disk, off, or none of those. */
export type ObservedSleepState = "awake" | "napping" | "hibernated" | "cold" | "unknown";

/** The thin pool gate for a hibernate: refuse above this fill, and below this much free space per VM memory. */
export const HIBERNATE_POOL_MAX_PERCENT = 85;
export const HIBERNATE_POOL_HEADROOM_FACTOR = 1.25;
/** `qm suspend --todisk` is cut off after this long. */
export const HIBERNATE_TIMEOUT_SECONDS = 240;
/** How long the guest agent gets to answer after a wake. A restore from disk needs longer than a resume. */
export const WAKE_AGENT_WAIT_SECONDS = 8;
export const RESTORE_AGENT_WAIT_SECONDS = 30;
/** A computer whose saved memory was dropped boots from its disk, so its guest agent answers later still. */
export const COLD_START_AGENT_WAIT_SECONDS = 90;
/** What the wake script waits for a sleep script that holds the computer. */
export const WAKE_LOCK_WAIT_SECONDS = 15;
/** The guest agent socket lock, shared by every script that talks to one guest agent. */
const QGA_LOCK_WAIT_SECONDS = 30;

/** The host's mark for a computer whose saved memory was dropped. Next to the autostart mark. */
const COLD_MARK_SHELL = "$ONBOOT_MARK_DIR/cold-$VMID";

const MIN_VMID = 100;
const MAX_VMID = 999_999_999;

function assertTarget(vmid: number, bindingTag: string | null): string {
  if (!Number.isSafeInteger(vmid) || vmid < MIN_VMID || vmid > MAX_VMID) {
    throw new Error("Invalid sleep script VMID.");
  }
  // Sleep never acts on a legacy row without an enforced binding tag.
  if (typeof bindingTag !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(bindingTag)) {
    throw new Error("Sleep scripts need the computer's exact binding tag.");
  }
  return bindingTag;
}

// ---------------------------------------------------------------------------
// Shell building blocks
// ---------------------------------------------------------------------------

function receiptShell(kind: "sleep" | "wake", inlineSlot = false): string {
  const prefix = kind === "sleep" ? SLEEP_RESULT_PREFIX.trim() : WAKE_RESULT_PREFIX.trim();
  const format = kind === "sleep"
    ? `'%s {"ok":%s,"vmid":%s,"tier":"%s","from":"%s","to":"%s","reason":"%s","ms":%s,"steps":{%s},"probe":%s}\\n' "$RECEIPT_PREFIX" "$OK" "$VMID" "$TIER" "$FROM" "$TO" "$REASON" "$(since_ms "$T0")" "$STEPS" "$PROBE_JSON"`
    : `'%s {"ok":%s,"vmid":%s,"from":"%s","to":"%s","reason":"%s","ms":%s,"steps":{%s},"via":"%s","tries":%s}\\n' "$RECEIPT_PREFIX" "$OK" "$VMID" "$FROM" "$TO" "$REASON" "$(since_ms "$T0")" "$STEPS" "$VIA" "$TRIES"`;
  return `RECEIPT_PREFIX=${prefix}
# Durations come from the monotonic uptime clock (10 ms steps), never the wall clock, which can step
# backwards under NTP. A reading that still goes backwards is reported as 0.
now_ms() { local up; read -r up _ </proc/uptime || { echo 0; return; }; echo $(( 10#\${up/./} * 10 )); }
since_ms() { local d=$(( $(now_ms) - $1 )); [ "$d" -ge 0 ] || d=0; echo "$d"; }
# A hibernate that turned autostart off leaves this mark, so the wake turns it back on and nothing else.
ONBOOT_MARK_DIR=/var/lib/hivra-sleep
ONBOOT_MARK="$ONBOOT_MARK_DIR/onboot-$VMID"
START_ERR="/run/lock/hivra-start-$VMID.err"
T0="$(now_ms)"
STEPS=""
OK=false
FROM=unknown
TO=unknown
REASON=script_error
PROBE_JSON=null
EMITTED=0
VIA=none
TRIES=0
ST=""
QMP=""
LOCK=none
CONFIG=""
CONFIG_FRESH=0
OBS=unknown
mark() { STEPS="\${STEPS:+$STEPS,}\\"$1\\":$(since_ms "$2")"; }
${kind === "wake" ? `phase_clock() { local up; read -r up _ </proc/uptime || up=0.00; printf -v "$1" '%s' "$(( 10#\${up/./} * 10 ))"; }
phase_mark() { local end; phase_clock end; STEPS="\${STEPS:+$STEPS,}\\"$1\\":$(( end >= $2 ? end - $2 : 0 ))"; }
` : ""}emit() {
  [ "$EMITTED" = 0 ] || return 0
  EMITTED=1
  printf ${format}
}
finish() {
  OK="$1"
  REASON="$2"
  if [ -n "\${3:-}" ]; then TO="$3"; fi
  emit
  exit 0
}
on_exit() {
  local code=$?
  if declare -F cleanup_hivra_qga_result >/dev/null; then cleanup_hivra_qga_result >/dev/null 2>&1 || true; fi
  # A hibernate cut off before it settled must not leave autostart off on a computer that is still up.
  if [ "\${ONBOOT_PENDING:-0}" = 1 ]; then
    observe >/dev/null 2>&1 || true
    case "$OBS" in
      awake|napping) if [ "\${ONBOOT_WAS:-}" = 1 ]; then qm set "$VMID" --onboot 1 >/dev/null 2>&1 && rm -f "$ONBOOT_MARK" || true; fi ;;
    esac
  fi
${inlineSlot ? `  if [ "\${INLINE_SLOT_HELD:-0}" = 1 ] && { [ "\${START_DISPATCHED:-0}" = 0 ] || [ "\${OBS:-}" = awake ]; } && [ -n "\${WAKE_SLOT:-}" ]; then
    rm -f -- "$WAKE_SLOT" 2>/dev/null || true
    INLINE_SLOT_HELD=0
  fi
` : ""}  if [ "$EMITTED" = 0 ]; then OK=false; emit; fi
  # No lock descriptor outlives the script, whichever way it ends.
  exec 7>&- 8>&- 9>&-
  exit "$code"
}
trap on_exit EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM`;
}

/**
 * Runs the host helper (QMP and guest agent sockets) and reads its one receipt
 * line into CTL_* variables with perl, never trusting its shape: anything that
 * is not exactly one valid line reads as a failed helper. With killStaleSockets
 * the helper's fixup also drops stale outbound :443 connections in the guest;
 * without it this is the plain helper every script carried before.
 */
function ctlShell(killStaleSockets = false, hostIngress = false): string {
  const program = hostIngress
    ? HOST_VM_CONTROL_INGRESS_PROGRAM
    : killStaleSockets ? HOST_VM_CONTROL_SOCKETS_PROGRAM : HOST_VM_CONTROL_PROGRAM;
  return `HOST_CTL_PROGRAM=${shellQuote(program)}
CTL_OK=false
CTL_REASON=helper_failed
CTL_STATUS=""
CTL_VIA=none
CTL_TRIES=0
CTL_STEPS=""
# ctl <time limit s> <op> <vmid> [args]: the limit also kills a helper that hangs.
ctl() {
  local limit="$1" out parsed
  shift
  CTL_OK=false; CTL_REASON=helper_failed; CTL_STATUS=""; CTL_VIA=none; CTL_TRIES=0; CTL_STEPS=""
  out="$(command timeout -k 2 "$limit" python3 -I -B -c "$HOST_CTL_PROGRAM" "$@" 2>/dev/null </dev/null)" || true
  parsed="$(HIVRA_CTL_OUT="$out" /usr/bin/perl -MJSON::PP - <<'HIVRA_CTL_PARSE'
${String.raw`use strict;
use warnings;
use JSON::PP;
my $bad = "false\nhelper_failed\n\nnone\n0\n\n";
my @lines = grep { index($_, "${HOST_VM_CONTROL_PREFIX}") == 0 } split /\n/, ($ENV{HIVRA_CTL_OUT} // "");
unless (@lines == 1) { print $bad; exit 0; }
my $d = eval { JSON::PP::decode_json(substr($lines[0], ${HOST_VM_CONTROL_PREFIX.length})) };
unless (ref($d) eq "HASH" && JSON::PP::is_bool($d->{ok}) && defined($d->{reason}) && !ref($d->{reason}) && $d->{reason} =~ /\A[a-z_]{1,40}\z/) { print $bad; exit 0; }
my $status = $d->{status};
$status = "" unless defined($status) && !ref($status) && $status =~ /\A[a-z_-]{1,24}\z/;
my $via = $d->{via};
$via = "none" unless defined($via) && !ref($via) && $via =~ /\A(?:socket|qm|none)\z/;
my $tries = $d->{tries};
$tries = 0 unless defined($tries) && !ref($tries) && $tries =~ /\A[0-9]{1,6}\z/;
my @steps;
if (ref($d->{steps}) eq "HASH") {
    for my $k (sort keys %{$d->{steps}}) {
        my $v = $d->{steps}{$k};
        next unless $k =~ /\A[a-z_]{1,24}\z/ && defined($v) && !ref($v) && $v =~ /\A[0-9]{1,8}\z/;
        push @steps, "\"$k\":$v";
    }
}
print(($d->{ok} ? "true" : "false"), "\n", $d->{reason}, "\n", $status, "\n", $via, "\n", $tries, "\n", join(",", @steps), "\n");`}
HIVRA_CTL_PARSE
)" || return 1
  { read -r CTL_OK; read -r CTL_REASON; read -r CTL_STATUS; read -r CTL_VIA; read -r CTL_TRIES; read -r CTL_STEPS; } <<<"$parsed" || true
}
# The fast read of a running computer: QMP answers in milliseconds. No answer (stopped, or anything odd) leaves the CLI to say.
qmp_fast() {
  ctl 8 qmp "$VMID" status 3
  [ "$CTL_OK" = true ] && [ -n "$CTL_STATUS" ] || return 1
  ST=running
  QMP="$CTL_STATUS"
}
# Every script that talks to one computer's guest agent takes this lock first, so two of them never share the socket.
qga_lock() {
  exec 7>"/run/lock/hivra-qga-$VMID.lock" || return 1
  flock -x -w ${QGA_LOCK_WAIT_SECONDS} 7 || { exec 7>&-; return 1; }
}
qga_unlock() {
  flock -u 7 >/dev/null 2>&1 || true
  exec 7>&-
}`;
}

/** How long the nap gives the proxy to finish the requests it is serving before the computer stops. */
export const INGRESS_DRAIN_MS = 2000;

/**
 * Host ingress: the computer's public connector runs on the host, in front of
 * the wake proxy. Only scripts for such a computer carry this. The proxy only
 * ever resumes a VM whose nap marker holds the running QEMU's pid, so the nap
 * writes the marker after the stop, and every wake and hibernate removes it.
 */
function ingressShell(): string {
  return `INGRESS_CLI=${INGRESS_PROXY_CLI}
INGRESS_MARKER="${INGRESS_STATE_DIR}/napped-$VMID"
INGRESS_OUT=""
INGRESS_ERR=""
# ingress_ctl <limit s> <cmd> [ms]: one request to the proxy's root helper. Exit 0 ok, 1 refused, anything else unreachable.
ingress_ctl() {
  local limit="$1" cmd="$2" rc=0
  shift 2
  INGRESS_OUT="$(command timeout -k 2 "$limit" python3 -I -B "$INGRESS_CLI" ctl "$cmd" "$VMID" "$@" 2>/dev/null </dev/null)" || rc=$?
  return "$rc"
}
# New requests wait at the proxy, and the ones in flight finish. Open websockets or streams mean busy.
ingress_drain() {
  local rc=0
  ingress_ctl 12 drain ${INGRESS_DRAIN_MS} || rc=$?
  [ "$rc" = 0 ] && return 0
  INGRESS_ERR=ingress_down
  if [ "$rc" = 1 ]; then
    case "$INGRESS_OUT" in *'"error":"busy"'*) INGRESS_ERR=ingress_busy ;; esac
  fi
  return 1
}
ingress_undrain() { ingress_ctl 8 undrain >/dev/null 2>&1 || true; }
# The marker holds the running QEMU's pid, so the proxy never trusts one an earlier QEMU left.
ingress_mark() {
  local pid tmp
  [ -d "${INGRESS_STATE_DIR}" ] || return 1
  pid="$(head -c 32 "/var/run/qemu-server/$VMID.pid" 2>/dev/null | tr -dc 0-9)"
  [ -n "$pid" ] && [ -d "/proc/$pid" ] || return 1
  tmp="$INGRESS_MARKER.tmp.$$"
  if printf '%s\\n' "$pid" >"$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$INGRESS_MARKER"; then return 0; fi
  rm -f "$tmp"
  return 1
}
ingress_unmark() { rm -f "$INGRESS_MARKER" "$INGRESS_MARKER".tmp.* 2>/dev/null || true; }
# A computer the proxy could not wake is never left paused: resume it here.
ingress_resume() {
  ctl 10 qmp "$VMID" cont 5
  [ "$CTL_OK" = true ] || qm resume "$VMID" >/dev/null 2>&1 || true
}`;
}

/**
 * Fast answers to `qm config <vmid>` and `qm status <vmid>` from the files the
 * CLI itself reads, for the binding check (when switched on) and the admission
 * helper. Anything they cannot answer exactly goes to the real CLI.
 */
const FAST_QM_FUNCTIONS = `PVE_QEMU_CONF_DIR=/etc/pve/qemu-server
QEMU_RUN_DIR=/var/run/qemu-server
hivra_fast_qm() {
  local f pid
  if [ "$#" = 2 ] && [[ "$2" =~ ^[0-9]+$ ]]; then
    case "$1" in
      config)
        f="$PVE_QEMU_CONF_DIR/$2.conf"
        # Pending changes are applied in the CLI's answer, so a file with any goes to the CLI.
        # Snapshot sections are not part of the current config.
        if [ -r "$f" ] && ! grep -q '^\\[PENDING\\]' "$f"; then
          awk '/^\\[/ {exit} /^#/ {next} NF {print}' "$f"
          return 0
        fi
        ;;
      status)
        f="$QEMU_RUN_DIR/$2.pid"
        if [ ! -e "$f" ]; then echo "status: stopped"; return 0; fi
        pid="$(head -c 32 "$f" 2>/dev/null | tr -dc 0-9)"
        if [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] \
            && tr '\\0' '\\n' <"/proc/$pid/cmdline" 2>/dev/null | grep -Fxq -- "$2" \
            && tr '\\0' '\\n' <"/proc/$pid/cmdline" 2>/dev/null | grep -Fxq -- "-id"; then
          echo "status: running"
          return 0
        fi
        ;;
    esac
  fi
  command timeout -k 5 30 qm "$@" </dev/null
}`;

/** With fast_qm on: the functions ahead of the binding check, which uses the config reader too. */
const FAST_QM_SHELL = `# The admission helper reads every VM with qm config and qm status. The CLI costs
# about 0.6 s a call, so on a host with 20 VMs that walk alone took 26 s of a wake.
# These two answer from the files the CLI itself reads, and hand anything they
# cannot answer exactly back to the real CLI. The binding check may use the config
# reader too: a missing file goes to the CLI, which then fails as before.
${FAST_QM_FUNCTIONS}`;

/** With fast_qm off: the functions inside the admission shell, for the helper only, as before. */
const ADMISSION_FAST_QM_SHELL = `# The admission helper reads every VM with qm config and qm status. The CLI costs
# about 0.6 s a call, so on a host with 20 VMs that walk alone took 26 s of a wake.
# For the helper only, these two answer from the files the CLI itself reads, and
# hand anything they cannot answer exactly back to the real CLI.
${FAST_QM_FUNCTIONS}`;

/**
 * Recovers a computer whose save to disk did not end cleanly and left Proxmox's "suspending" lock
 * on it. Every later state read then sees a state it does not know: the computer could not sleep,
 * wake or be deleted until someone unlocked it by hand. Two cases, both seen in Proxmox's own code
 * and one of them on Canary under load:
 *
 *  - The save finished and only the last step failed (the QEMU "quit" timed out while many saves
 *    wrote at once). The computer is off and its saved state is complete and recorded. Proof is the
 *    save's own "State saved, quitting" line in the journal since this save began. It is then marked
 *    as saved, exactly as Proxmox would have, and wakes later like any deep sleeper.
 *  - The save failed. Proxmox removed the partial state and kept the lock on purpose. The lock is
 *    taken off, and a computer the save left paused runs again; one whose QEMU died is left off.
 *
 * Saved state that is recorded without that proof may be partial and is never touched. Nothing is
 * done while a save is still running. The caller holds the per-computer lock and reads the state
 * afterwards. $1 is the second (epoch) this save began, or empty when unknown. Uses the caller's qm.
 */
export const INTERRUPTED_SAVE_SHELL = String.raw`recover_interrupted_save() {
  local conf since="\${1:-}"
  if systemctl is-active --quiet "hivra-sleep-$VMID" 2>/dev/null; then return 1; fi
  conf="$(qm config "$VMID" 2>/dev/null)" || return 1
  [ "$(printf '%s
' "$conf" | awk '$1=="lock:" {print $2; exit}')" = suspending ] || return 1
  if printf '%s
' "$conf" | grep '^vmstate:' >/dev/null; then
    case "$since" in ''|*[!0-9]*) return 1 ;; esac
    [ "$(qm status "$VMID" 2>/dev/null | awk '$1=="status:" {print $2; exit}')" = stopped ] || return 1
    journalctl -u "hivra-sleep-$VMID.service" --since "@$since" -o cat --no-pager 2>/dev/null       | grep -Fx 'State saved, quitting' >/dev/null || return 1
    qm set "$VMID" --skiplock 1 --lock suspended >/dev/null 2>&1 || return 1
    return 0
  fi
  qm unlock "$VMID" >/dev/null 2>&1 || return 1
  if [ "$(qm status "$VMID" --verbose 2>/dev/null | awk '$1=="qmpstatus:" {print $2; exit}')" = paused ]; then
    qm resume "$VMID" >/dev/null 2>&1 || true
  fi
  return 0
}`.replaceAll("\\${", "${");

function stateShell(fastConfig: boolean, classic = false, wake = false): string {
  const config = fastConfig ? "hivra_fast_qm" : "qm";
  return `# One config read serves the binding check and the first state read.
read_state() {
  local out
  ST=""; QMP=""; LOCK=none
  if [ "$CONFIG_FRESH" = 1 ]; then
    CONFIG_FRESH=0
  else
    CONFIG="$(${config} config "$VMID" 2>/dev/null)" || { CONFIG=""; return 1; }
  fi
  LOCK="$(printf '%s\\n' "$CONFIG" | awk '$1=="lock:" {print $2; exit}')"
${fastConfig && wake ? `  if [ "$LOCK" = suspended ] && grep -Eq '^vmstate:[[:space:]]+[^[:space:]]+' <<<"$CONFIG" \\
    && [ -d "$QEMU_RUN_DIR" ] && [ -r "$QEMU_RUN_DIR" ] && [ -x "$QEMU_RUN_DIR" ] \\
    && [ ! -e "$QEMU_RUN_DIR/$VMID.pid" ] && [ ! -L "$QEMU_RUN_DIR/$VMID.pid" ] \\
    && [ ! -e "$QEMU_RUN_DIR/$VMID.qmp" ] && [ ! -L "$QEMU_RUN_DIR/$VMID.qmp" ] \\
    && [ ! -e "$QEMU_RUN_DIR/$VMID.qga" ] && [ ! -L "$QEMU_RUN_DIR/$VMID.qga" ]; then
    ST=stopped
    QMP=none
    return 0
  fi
` : ""}  if ! qmp_fast; then
    out="$(qm status "$VMID" --verbose 2>/dev/null)" || return 1
    ST="$(printf '%s\\n' "$out" | awk '$1=="status:" {print $2; exit}')"
    QMP="$(printf '%s\\n' "$out" | awk '$1=="qmpstatus:" {print $2; exit}')"
  fi
  [ -n "$LOCK" ] || LOCK=none
  [ -n "$QMP" ] || QMP=none
  [ -n "$ST" ]
}
tier_of() {
  case "$ST/$QMP/$LOCK" in
    running/running/none) echo awake ;;
    running/paused/none) echo napping ;;
    stopped/*/suspended) echo hibernated ;;
    stopped/*/none) echo cold ;;
    *) echo unknown ;;
  esac
}
observe() { if read_state; then OBS="$(tier_of)"; else OBS=unknown; fi; }
# The exact binding tag, checked once per script, from the same config read the state read then reuses.
${classic ? "" : `require_binding() {
  [ -n "$EXPECTED_BINDING_TAG" ] || finish false binding_missing
  local tags
  CONFIG="$(${config} config "$VMID" 2>/dev/null)" || finish false unreachable
  tags="$(printf '%s\\n' "$CONFIG" | sed -n 's/^tags:[[:space:]]*//p')"
  printf '%s\\n' "$tags" | tr ';' '\\n' | grep -Fx -- "$EXPECTED_BINDING_TAG" >/dev/null \\
    || finish false binding_mismatch
  CONFIG_FRESH=1
}`}`;
}

/** Checks the instantaneous signals of a probe. Prints ok, active or invalid. */
const PROBE_CHECK_PERL_BASE = String.raw`use strict;
use warnings;
use JSON::PP;
use B;
my $manual = (defined $ARGV[0] && $ARGV[0] eq "1") ? 1 : 0;
my $d = eval { JSON::PP::decode_json($ENV{HIVRA_PROBE} // "") };
unless (ref($d) eq "HASH") { print "invalid\n"; exit 0; }
# A count is a JSON number, never a string that looks like one.
sub as_count {
    my ($v) = @_;
    return undef if !defined($v) || ref($v);
    my $flags = B::svref_2object(\$v)->FLAGS;
    return undef unless ($flags & (B::SVp_IOK | B::SVp_NOK)) && !($flags & B::SVp_POK);
    return ($v >= 0 && $v == int($v)) ? $v + 0 : undef;
}
sub as_flag {
    my ($v) = @_;
    return JSON::PP::is_bool($v) ? ($v ? 1 : 0) : undef;
}
my $busy = 0;
for my $key (qw(activeRuns cliProcesses)) {
    my $n = as_count($d->{$key});
    unless (defined $n) { print "invalid\n"; exit 0; }
    $busy = 1 if $n > 0;
}
my $channels = $d->{liveChannels};
unless (ref($channels) eq "ARRAY") { print "invalid\n"; exit 0; }
__CHANNEL_CHECK__
# The only error that does not make the answer unknown is a failed timer count.
my $errs = $d->{errors};
unless (ref($errs) eq "ARRAY") { print "invalid\n"; exit 0; }
for my $e (@$errs) {
    unless (defined($e) && !ref($e) && $e eq "timers") { print "invalid\n"; exit 0; }
}
unless ($manual) {
    for my $key (qw(openConnections sshSessions)) {
        my $n = as_count($d->{$key});
        unless (defined $n) { print "invalid\n"; exit 0; }
        $busy = 1 if $n > 0;
    }
    for my $key (qw(terminalAttached desktopAttached)) {
        my $f = as_flag($d->{$key});
        unless (defined $f) { print "invalid\n"; exit 0; }
        $busy = 1 if $f;
    }
}
print $busy ? "active\n" : "ok\n";`;

const PLAIN_CHANNEL_CHECK = "$busy = 1 if @$channels;";

/**
 * The channel rule when a Telegram wake covers the agent: a live channel keeps
 * it awake unless it is on the allowlist, named in HIVRA_COVERED_CHANNELS, and
 * the probe's Telegram facts match what the server checked: the token is in
 * .env with the fingerprint in HIVRA_TG_FP, Hermes polls, and config.yaml has
 * no token of its own. The same rules as telegramWakeCoverage().
 */
const coveredChannelCheck = (telegramTag: string) => String.raw`my %allowed = map { $_ => 1 } (${[telegramTag].map((c) => JSON.stringify(c)).join(", ")});
my %covered = map { $_ => 1 } grep { $allowed{$_} } split /,/, ($ENV{HIVRA_COVERED_CHANNELS} // "");
my $fp = $ENV{HIVRA_TG_FP} // "";
my $tg = $d->{telegram};
my $tg_ok = $fp =~ /\A[0-9a-f]{16}\z/ && ref($tg) eq "HASH"
    && defined($tg->{hermesFp}) && !ref($tg->{hermesFp}) && $tg->{hermesFp} eq $fp
    && JSON::PP::is_bool($tg->{hermesTokenInEnv}) && $tg->{hermesTokenInEnv}
    && JSON::PP::is_bool($tg->{hermesWebhookMode}) && !$tg->{hermesWebhookMode}
    && JSON::PP::is_bool($tg->{hermesConfigToken}) && !$tg->{hermesConfigToken};
for my $c (@$channels) {
    $busy = 1 unless $tg_ok && defined($c) && !ref($c) && $covered{$c};
}`;

/**
 * The probe check. With nothing covered it is exactly the check every sleep used before.
 * `telegramTag` is the live channel Telegram covers: Hermes's unless the agent's wake profile declares another.
 */
export function probeCheckPerl(covered: boolean, telegramTag: string = TELEGRAM_CHANNEL_SPEC.probeTag): string {
  return PROBE_CHECK_PERL_BASE.replace("__CHANNEL_CHECK__", () => (covered ? coveredChannelCheck(telegramTag) : PLAIN_CHANNEL_CHECK));
}

/** Where the channel fingerprint lines go in the probe: just before the OpenClaw read, as the Telegram facts do. */
const CHANNEL_FPS_ANCHOR = `oc = rjson(HOME + "/.openclaw/openclaw.json", 262144)\n`;

/**
 * The probe a sleep runs: Telegram facts when Telegram is covered, and fingerprints for the generic channels asked about.
 * With an agent wake profile (HIVRA_AGENT_PROFILES on) it is the profile probe, which reads both from where the profile says.
 */
export function idleProbeProgramFor(
  options: { telegram?: boolean; channels?: readonly ChannelWakeChannel[]; profile?: ProbeProfile | null } = {},
  specs: readonly ChannelWakeSpec[] = GENERIC_CHANNEL_SPECS,
): string {
  if (options.profile) {
    for (const channel of options.channels ?? []) if (!genericChannelSpec(channel, specs)) throw new Error("No generic channel wake spec.");
    return buildProfileProbeProgram(probeProfileJson(options.profile, { telegram: options.telegram === true, channels: options.channels ?? [] }));
  }
  const base = options.telegram === true ? IDLE_PROBE_TELEGRAM_PROGRAM : IDLE_PROBE_PROGRAM;
  const channels = options.channels ?? [];
  if (channels.length === 0) return base;
  if (!base.includes(CHANNEL_FPS_ANCHOR)) throw new Error("idle probe: channel anchor missing");
  return base.replace(CHANNEL_FPS_ANCHOR, () => channelFpsPython(channels, specs) + CHANNEL_FPS_ANCHOR);
}

/** The coverage a sleep script carries: the legacy Telegram-only form, the general form, or none. */
type ScriptCoverage =
  | { kind: "telegram"; coverage: TelegramSleepCoverage }
  | { kind: "channels"; coverage: ChannelSleepCoverage; specs: readonly ChannelWakeSpec[] };

function probeShell(manual: boolean, scriptCoverage: ScriptCoverage | null = null, profile: ProbeProfile | null = null, expectedNextJobAt?: string | null): string {
  if (scriptCoverage?.kind === "channels") return channelProbeShell(manual, scriptCoverage.coverage, scriptCoverage.specs, profile, expectedNextJobAt);
  const coverage = scriptCoverage?.coverage ?? null;
  const program = profile
    ? idleProbeProgramFor({ telegram: coverage !== null, profile })
    : coverage ? IDLE_PROBE_TELEGRAM_PROGRAM : IDLE_PROBE_PROGRAM;
  return `PROBE_PROGRAM=${shellQuote(program)}
MANUAL=${manual ? 1 : 0}${coverage ? `
HIVRA_COVERED_CHANNELS=${shellQuote(coverage.channels.join(","))}
HIVRA_TG_FP=${shellQuote(coverage.fingerprint)}` : ""}
${probeFunctionsShell(coverage ? ' HIVRA_COVERED_CHANNELS="$HIVRA_COVERED_CHANNELS" HIVRA_TG_FP="$HIVRA_TG_FP"' : "", probeCheckPerl(coverage !== null, coverage?.tag), expectedNextJobAt)}`;
}

/** The general form: every covered channel is checked by its own predicate (see channelGatePerl). */
function channelProbeShell(manual: boolean, coverage: ChannelSleepCoverage, specs: readonly ChannelWakeSpec[], profile: ProbeProfile | null = null, expectedNextJobAt?: string | null): string {
  const generic = coverage.channels
    .map((tag) => specs.find((spec) => spec.probeTag === tag)?.channel)
    .filter((channel): channel is ChannelWakeChannel => Boolean(channel));
  const telegramTag = coverage.telegramTag ?? TELEGRAM_CHANNEL_SPEC.probeTag;
  const program = idleProbeProgramFor({ telegram: coverage.channels.includes(telegramTag), channels: generic, profile }, specs);
  return `PROBE_PROGRAM=${shellQuote(program)}
MANUAL=${manual ? 1 : 0}
HIVRA_COVERED_CHANNELS=${shellQuote(coverage.channels.join(","))}
HIVRA_CHANNEL_FPS=${shellQuote(channelFpsEnv(coverage.fingerprints))}
${probeFunctionsShell(' HIVRA_COVERED_CHANNELS="$HIVRA_COVERED_CHANNELS" HIVRA_CHANNEL_FPS="$HIVRA_CHANNEL_FPS"', PROBE_CHECK_PERL_BASE.replace("__CHANNEL_CHECK__", () => channelGatePerl(specs, coverage.telegramTag)), expectedNextJobAt)}`;
}

function probeFunctionsShell(checkEnv: string, checkPerl: string, expectedNextJobAt?: string | null): string {
  if (expectedNextJobAt !== undefined) {
    checkEnv += ` HIVRA_EXPECTED_NEXT_JOB=${shellQuote(expectedNextJobAt ?? "")}`;
    checkPerl = checkPerl.replace("my $busy = 0;", () => String.raw`my $scheduled = $d->{nextJobAt};
my $expected = $ENV{HIVRA_EXPECTED_NEXT_JOB};
unless (exists($d->{nextJobAt}) && ($expected eq "" ? !defined($scheduled) :
    defined($scheduled) && !ref($scheduled) && $scheduled eq $expected)) {
    print "schedule_changed\n"; exit 0;
}
my $busy = 0;`);
  }
  return `run_probe() {
  local out lines line
  PROBE_JSON=null
  qga_lock || return 1
  out="$(run_vmid_bound_guest_exec_stdin /usr/bin/python3 -I -B -c "$PROBE_PROGRAM" 2>/dev/null)" || { qga_unlock; return 1; }
  qga_unlock
  lines="$(printf '%s\\n' "$out" | awk 'index($0, "${IDLE_PROBE_PREFIX}") == 1 { n++ } END { print n + 0 }')"
  [ "$lines" = 1 ] || return 1
  line="$(printf '%s\\n' "$out" | sed -n 's/^${IDLE_PROBE_PREFIX}//p')"
  # Re-encoded, so a guest cannot put anything but one JSON object into the receipt.
  PROBE_JSON="$(HIVRA_PROBE="$line" /usr/bin/perl -MJSON::PP -e 'my $d = JSON::PP::decode_json($ENV{HIVRA_PROBE}); die "shape" unless ref($d) eq "HASH"; print JSON::PP->new->canonical->encode($d);')" \\
    || { PROBE_JSON=null; return 1; }
}
probe_blocker() {
  HIVRA_PROBE="$PROBE_JSON"${checkEnv} /usr/bin/perl -MJSON::PP - "$MANUAL" <<'HIVRA_PROBE_CHECK'
${checkPerl}
HIVRA_PROBE_CHECK
}
# Runs the probe once and finishes the script, leaving the computer as it is, unless it is idle.
probe_or_finish() {
  local blocker
  run_probe || finish false probe_failed "$FROM"
  blocker="$(probe_blocker)" || finish false probe_failed "$FROM"
  case "$blocker" in
    ok) ;;
    invalid) finish false probe_invalid "$FROM" ;;${expectedNextJobAt !== undefined ? '\n    schedule_changed) finish false schedule_changed "$FROM" ;;' : ""}
    *) finish false active "$FROM" ;;
  esac
}`;
}

// ---------------------------------------------------------------------------
// Idle probe host script
// ---------------------------------------------------------------------------

/**
 * Run the idle probe in the VM and print its one HIVRA_IDLE line. A VM that is
 * not plainly running (paused, saved to disk, stopped, or any odd state) is
 * refused with one HIVRA_IDLE_REFUSED line instead, because its guest agent
 * cannot answer.
 */
export function buildIdleProbeHostScript(
  target: { vmid: number; bindingTag: string | null },
  options: { telegram?: boolean; channels?: readonly ChannelWakeChannel[]; ingressStats?: boolean; profile?: ProbeProfile | null } = {},
  specs: readonly ChannelWakeSpec[] = GENERIC_CHANNEL_SPECS,
): string {
  const script = buildGuestReadHostScript(target, idleProbeProgramFor(options, specs));
  // Host ingress: the wake proxy's own view of the computer (requests in flight, open streams, last
  // verified use) rides in the same SSH call, as one HIVRA_INGRESS_STATS line after the probe's.
  return options.ingressStats === true ? `${script}${ingressStatsShell(String(target.vmid))}
` : script;
}

/**
 * The shared body of a host script that runs one python program inside a VM
 * that is plainly running, behind the binding check and the guest agent lock.
 * Refusals print one HIVRA_IDLE_REFUSED line.
 */
function buildGuestReadHostScript(target: { vmid: number; bindingTag: string | null }, program: string): string {
  return `${guestReadHead(target)}run_vmid_bound_guest_exec_stdin /usr/bin/python3 -I -B -c ${shellQuote(program)} || refuse guest_unreachable
`;
}

/**
 * Everything a guest read does before it runs its program: the binding check,
 * the plain-running check, the vmid-bound exec helpers and the guest agent
 * lock (fd 7). Shared by the reads that print their answer and the credential
 * handoff that never does.
 */
function guestReadHead(target: { vmid: number; bindingTag: string | null }): string {
  const tag = assertTarget(target.vmid, target.bindingTag);
  return `set -euo pipefail
VMID=${target.vmid}
EXPECTED_BINDING_TAG=${shellQuote(tag)}
# The host script itself arrives on stdin, so no command may read it.
qm() { command timeout -k 5 25 qm "$@" </dev/null; }
refuse() { printf '${IDLE_REFUSED_PREFIX}%s\\n' "$1"; exit 0; }
[ -n "$EXPECTED_BINDING_TAG" ] || refuse binding_missing
CONFIG="$(qm config "$VMID" 2>/dev/null)" || refuse unreachable
printf '%s\\n' "$CONFIG" | sed -n 's/^tags:[[:space:]]*//p' | tr ';' '\\n' | grep -Fx -- "$EXPECTED_BINDING_TAG" >/dev/null \\
  || refuse binding_mismatch
# One call gives both the status and the qmpstatus.
VERBOSE="$(qm status "$VMID" --verbose 2>/dev/null)" || refuse unreachable
STATUS="$(printf '%s\\n' "$VERBOSE" | awk '$1=="status:" {print $2; exit}')"
QMPSTATUS="$(printf '%s\\n' "$VERBOSE" | awk '$1=="qmpstatus:" {print $2; exit}')"
LOCK="$(printf '%s\\n' "$CONFIG" | awk '$1=="lock:" {print $2; exit}')"
case "$STATUS/\${QMPSTATUS:-none}/\${LOCK:-none}" in
  running/running/none) ;;
  running/paused/none|stopped/*/suspended) refuse asleep ;;
  stopped/*/none) refuse not_running ;;
  *) refuse unexpected_state ;;
esac
${buildVmidBoundGuestExecPrelude()}
qm() { command timeout -k 5 25 qm "$@" </dev/null; }
install -d -m 0755 /run/lock
# Taken only now, so a refusal never waits on it. No other script reads this computer's guest agent meanwhile.
exec 7>/run/lock/hivra-qga-${target.vmid}.lock
flock -x -w ${QGA_LOCK_WAIT_SECONDS} 7 || refuse guest_busy
`;
}

// ---------------------------------------------------------------------------
// Telegram token read (wake-on-message opt-in)
// ---------------------------------------------------------------------------

export const TELEGRAM_TOKEN_PREFIX = "HIVRA_TG_TOKEN ";
export const TELEGRAM_TOKEN_NONE_PREFIX = "HIVRA_TG_TOKEN_NONE ";

/**
 * Reads TELEGRAM_BOT_TOKEN from ~/.hermes/.env inside the guest, with the same
 * parser the idle probe fingerprints, and prints it on one line only when it
 * has a bot token's shape. Anything else prints a reason and no token.
 */
export const TELEGRAM_TOKEN_READ_PROGRAM = String.raw`import os, re, sys
# hivra-tg-token-read v1. Runs as root via the guest agent. Prints the token line and nothing else.
${TELEGRAM_ENV_VALUE_PY}
def none(why):
    sys.stdout.write("${TELEGRAM_TOKEN_NONE_PREFIX}" + why + "\n")
    sys.exit(0)
try:
    fd = os.open("/home/bux/.hermes/.env", os.O_RDONLY | os.O_NOFOLLOW)
    try: text = os.read(fd, 65536).decode("utf-8", "replace")
    finally: os.close(fd)
except OSError:
    none("no_env")
tok = env_value(text, "TELEGRAM_BOT_TOKEN")
if not tok: none("no_token")
if env_value(text, "TELEGRAM_WEBHOOK_URL"): none("webhook_mode")
if not re.match(r"^\d{6,}:[A-Za-z0-9_-]{30,}$", tok): none("bad_shape")
sys.stdout.write("${TELEGRAM_TOKEN_PREFIX}" + tok + "\n")
`;

/**
 * The token read for a Telegram source an agent wake profile declares: the
 * same answer lines, read from the profile's credential location (an .env key
 * or a string in a JSON file) with the parser the profile probe fingerprints.
 * A set webhook location refuses with webhook_mode, as Hermes's does.
 */
export function buildTelegramTokenReadProgram(source: Pick<ChannelWakeSource, "credential" | "webhook">): string {
  if (source.credential.length !== 1 || source.credential[0].kind === "regex") throw new Error("Invalid Telegram token source.");
  const input = JSON.stringify({ credential: source.credential[0], webhook: source.webhook ?? null });
  if (!/^[\x20-\x7e]*$/.test(input)) throw new Error("Invalid Telegram token source.");
  return String.raw`import json, os, re, sys
# hivra-tg-token-read v1 (profile). Runs as root via the guest agent. Prints the token line and nothing else.
${TELEGRAM_ENV_VALUE_PY}
SRC = json.loads(${JSON.stringify(input)})
HOME = "/home/bux"
def none(why):
    sys.stdout.write("${TELEGRAM_TOKEN_NONE_PREFIX}" + why + "\n")
    sys.exit(0)
def text_of(p, n):
    try: fd = os.open(HOME + p[1:] if p.startswith("~/") else p, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError: return None
    try: return os.read(fd, n).decode("utf-8", "replace")
    finally: os.close(fd)
def value(l):
    if l is None: return None
    t = text_of(l["path"], 262144)
    if t is None: return None
    if l["kind"] == "env": return env_value(t, l["key"])
    if l["kind"] == "json":
        try: o = json.loads(t)
        except ValueError: return None
        for a in l["at"]: o = o.get(a) if isinstance(o, dict) else None
        return o if isinstance(o, str) and o else ("set" if o not in (None, False, "", [], {}) else None)
    return "set" if re.search(l["pattern"], t, re.M) else None
if text_of(SRC["credential"]["path"], 1) is None: none("no_env")
tok = value(SRC["credential"])
if not tok: none("no_token")
if value(SRC["webhook"]): none("webhook_mode")
if not re.match(r"^\d{6,}:[A-Za-z0-9_-]{30,}$", tok): none("bad_shape")
sys.stdout.write("${TELEGRAM_TOKEN_PREFIX}" + tok + "\n")
`;
}

/**
 * Runs the token read in the VM. Refusals print one HIVRA_IDLE_REFUSED line, as the probe's do.
 * With a profile's source (HIVRA_AGENT_PROFILES on) it reads from there; otherwise from Hermes's .env, as always.
 */
export function buildTelegramTokenReadHostScript(
  target: { vmid: number; bindingTag: string | null },
  source: Pick<ChannelWakeSource, "credential" | "webhook"> | null = null,
): string {
  return buildGuestReadHostScript(target, source ? buildTelegramTokenReadProgram(source) : TELEGRAM_TOKEN_READ_PROGRAM);
}

export type TelegramTokenRead = { ok: true; token: string } | { ok: false; reason: string };

/** Strict read of the token script's answer. The token itself is never part of a failure. */
export function parseTelegramTokenRead(stdout: string): TelegramTokenRead {
  if (typeof stdout !== "string") return { ok: false, reason: "no_answer" };
  const lines = stdout.split("\n").map((line) => line.replace(/\r$/, ""));
  const tokens = lines.filter((line) => line.startsWith(TELEGRAM_TOKEN_PREFIX));
  const nones = lines.filter((line) => line.startsWith(TELEGRAM_TOKEN_NONE_PREFIX));
  if (tokens.length === 1 && nones.length === 0) {
    const token = tokens[0].slice(TELEGRAM_TOKEN_PREFIX.length);
    if (/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(token)) return { ok: true, token };
    return { ok: false, reason: "bad_shape" };
  }
  if (tokens.length === 0 && nones.length === 1) {
    const reason = nones[0].slice(TELEGRAM_TOKEN_NONE_PREFIX.length).trim();
    return { ok: false, reason: /^[a-z_]{1,40}$/.test(reason) ? reason : "no_answer" };
  }
  const refused = parseIdleProbeRefusal(stdout);
  return { ok: false, reason: refused ?? "no_answer" };
}

// ---------------------------------------------------------------------------
// Channel credential read and handoff (host doorbells)
// ---------------------------------------------------------------------------

const CRED_ENV_KEY = /^[A-Z][A-Z0-9_]{1,63}$/;
const CRED_PREFIX = /^HIVRA_[A-Z_]{1,40} $/;

export interface ChannelCredReadSpec {
  /** The keys whose values make the credential fingerprint, in the probe's order (the spec's credKeys). */
  fpKeys: readonly string[];
  /** Every ~/.hermes/.env key the host side needs; a missing one is left out. */
  keys: readonly string[];
  /** The answer line's prefix, e.g. "HIVRA_EMAIL_CRED ". */
  prefix: string;
  /** The refusal line's prefix, e.g. "HIVRA_EMAIL_CRED_NONE ". */
  nonePrefix: string;
  /**
   * Optional Python run after the values are read, before the line is
   * printed; it may add entries to `values` (lower-case keys starting with
   * "_", never secrets of its own). Absent, the program is unchanged.
   */
  extraPython?: string;
}

/**
 * A guest program that reads a channel's settings from ~/.hermes/.env, with
 * the parser the idle probe fingerprints, and prints one line:
 * prefix + {"fp": <the probe's fingerprint of fpKeys>, "values": {key: value}}.
 * Without every fpKey it prints the refusal line instead. Its output is a
 * credential: a host script must hand it to a host service and never print
 * it (buildGuestCredHandoffHostScript).
 */
export function buildChannelCredReadProgram(spec: ChannelCredReadSpec): string {
  const keys = [...spec.keys];
  if (spec.fpKeys.length === 0 || ![...spec.fpKeys, ...keys].every((key) => CRED_ENV_KEY.test(key))
    || !spec.fpKeys.every((key) => keys.includes(key))) {
    throw new Error("Invalid channel credential read.");
  }
  if (!CRED_PREFIX.test(spec.prefix) || !CRED_PREFIX.test(spec.nonePrefix) || spec.prefix === spec.nonePrefix) {
    throw new Error("Invalid channel credential read.");
  }
  if (spec.extraPython !== undefined && (spec.extraPython.trim() === "" || spec.extraPython.includes("\0") || /HIVRA_/.test(spec.extraPython))) {
    throw new Error("Invalid channel credential read.");
  }
  return String.raw`import hashlib, json, os, re, sys
# hivra-channel-cred-read v1. Runs as root via the guest agent. Prints one line for the host, which never shows it.
${TELEGRAM_ENV_VALUE_PY}
def none(why):
    sys.stdout.write("${spec.nonePrefix}" + why + "\n")
    sys.exit(0)
try:
    fd = os.open("/home/bux/.hermes/.env", os.O_RDONLY | os.O_NOFOLLOW)
    try: text = os.read(fd, 65536).decode("utf-8", "replace")
    finally: os.close(fd)
except OSError:
    none("no_env")
fp_vals = [env_value(text, k) or "" for k in ${JSON.stringify(spec.fpKeys)}]
if not all(fp_vals): none("missing")
fp = hashlib.sha256("\n".join(fp_vals).encode("utf-8")).hexdigest()[:16]
values = {}
for k in ${JSON.stringify(keys)}:
    v = env_value(text, k)
    if v: values[k] = v
${spec.extraPython === undefined ? "" : `${(() => { let e = spec.extraPython.length; while (e > 0 && spec.extraPython.charCodeAt(e - 1) === 10) e -= 1; return spec.extraPython.slice(0, e); })()}\n`}sys.stdout.write("${spec.prefix}" + json.dumps({"fp": fp, "values": values}, separators=(",", ":")) + "\n")
`;
}

/**
 * Runs a credential read program in the exact, plainly running VM (the same
 * checks and lock as every guest read) and pipes its answer straight into
 * `handoff`, a host command that reads it on stdin. The answer is held in a
 * shell variable only, never printed, written to a file or put in argv; the
 * script prints only what the handoff prints. Refusals print one
 * HIVRA_IDLE_REFUSED line, as the probe's do.
 */
export function buildGuestCredHandoffHostScript(
  target: { vmid: number; bindingTag: string | null },
  program: string,
  handoff: { preflight: string; command: string },
): string {
  return `${guestReadHead(target)}${handoff.preflight}
HIVRA_CRED_OUT="$(run_vmid_bound_guest_exec_stdin /usr/bin/python3 -I -B -c ${shellQuote(program)} 2>/dev/null)" || refuse guest_unreachable
exec 7>&-
printf '%s\\n' "$HIVRA_CRED_OUT" | ${handoff.command} || true
HIVRA_CRED_OUT=""
`;
}

// ---------------------------------------------------------------------------
// Probe parser and verdict
// ---------------------------------------------------------------------------

export interface IdleProbe {
  v: number;
  errors: string[];
  activeRuns: number;
  cliProcesses: number;
  openConnections: number;
  gatewayConnections: number;
  terminalAttached: boolean;
  terminalClients: number;
  sshSessions: number;
  desktopAttached: boolean;
  /** ISO time on the guest's clock, or null when it has never been used. */
  lastUsedAt: string | null;
  /** ISO time on the guest's clock, or null when nothing is scheduled. */
  nextJobAt: string | null;
  liveChannels: string[];
  loadavg: [number, number, number];
  cpus: number;
  uptimeS: number;
  /** The guest's clock when it ran. Every other time in the probe is compared with this. */
  now: string;
  ms: number;
  sysTimers?: number;
  /** Only when the probe was asked for Telegram wake facts. */
  telegram?: TelegramProbeFacts;
  /** Only when the probe was asked for channel wake fingerprints: per channel, the credential fingerprint or null. */
  channelFps?: Partial<Record<ChannelWakeChannel, string | null>>;
  /** The probe's per-channel facts, kept only alongside channelFps (a channel wake probe). */
  channelFacts?: ChannelProbeFacts;
}

function validateChannelFps(value: unknown): Partial<Record<ChannelWakeChannel, string | null>> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Partial<Record<ChannelWakeChannel, string | null>> = {};
  for (const [key, fp] of Object.entries(value as Record<string, unknown>)) {
    if (!(CHANNEL_WAKE_CHANNEL_NAMES as readonly string[]).includes(key)) return null;
    if (fp !== null && (typeof fp !== "string" || !PROBE_FINGERPRINT.test(fp))) return null;
    out[key as ChannelWakeChannel] = fp;
  }
  return out;
}

const PROBE_FINGERPRINT = /^[0-9a-f]{16}$/;

function validateTelegramFacts(value: unknown): TelegramProbeFacts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if ((row.hermesFp !== null && (typeof row.hermesFp !== "string" || !PROBE_FINGERPRINT.test(row.hermesFp)))
      || typeof row.hermesTokenInEnv !== "boolean" || typeof row.hermesWebhookMode !== "boolean"
      || typeof row.hermesConfigToken !== "boolean") return null;
  return {
    hermesFp: row.hermesFp,
    hermesTokenInEnv: row.hermesTokenInEnv,
    hermesWebhookMode: row.hermesWebhookMode,
    hermesConfigToken: row.hermesConfigToken,
  };
}

const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const COUNT_MAX = 1_000_000;

function isCount(value: unknown, max = COUNT_MAX): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}
function isoOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && ISO_UTC.test(value) && Number.isFinite(Date.parse(value)));
}

/** Checks one probe object field by field. Anything unexpected is null. */
export function validateIdleProbe(value: unknown): IdleProbe | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const channels = row.liveChannels;
  const errors = row.errors;
  const load = row.loadavg;
  if (row.v !== IDLE_PROBE_VERSION
      || !Array.isArray(errors) || errors.length > 20 || !errors.every((e) => typeof e === "string" && /^[a-z_]{1,40}$/.test(e))
      || !isCount(row.activeRuns) || !isCount(row.cliProcesses) || !isCount(row.openConnections)
      || !isCount(row.gatewayConnections) || !isCount(row.terminalClients) || !isCount(row.sshSessions)
      || typeof row.terminalAttached !== "boolean" || typeof row.desktopAttached !== "boolean"
      || !isoOrNull(row.lastUsedAt) || !isoOrNull(row.nextJobAt)
      || typeof row.now !== "string" || !ISO_UTC.test(row.now) || !Number.isFinite(Date.parse(row.now))
      || !Array.isArray(channels) || channels.length > 50
      || !channels.every((c) => typeof c === "string" && /^[A-Za-z0-9:_.-]{1,64}$/.test(c))
      || !Array.isArray(load) || load.length !== 3 || !load.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= COUNT_MAX)
      || !isCount(row.cpus) || !isCount(row.uptimeS, 10 ** 10) || !isCount(row.ms, 10 ** 7)
      || (row.sysTimers !== undefined && !isCount(row.sysTimers))) return null;
  const telegram = row.telegram === undefined ? undefined : validateTelegramFacts(row.telegram);
  if (telegram === null) return null;
  const channelFps = row.channelFps === undefined ? undefined : validateChannelFps(row.channelFps);
  if (channelFps === null) return null;
  // Facts are read only for a channel wake probe. Malformed facts are dropped, and an adapter that needs them stays uncovered.
  const channelFacts = channelFps ? parseChannelProbeFacts(row.channelFacts) ?? undefined : undefined;
  return {
    v: row.v,
    errors: errors as string[],
    activeRuns: row.activeRuns,
    cliProcesses: row.cliProcesses,
    openConnections: row.openConnections,
    gatewayConnections: row.gatewayConnections,
    terminalAttached: row.terminalAttached,
    terminalClients: row.terminalClients,
    sshSessions: row.sshSessions,
    desktopAttached: row.desktopAttached,
    lastUsedAt: row.lastUsedAt,
    nextJobAt: row.nextJobAt,
    liveChannels: channels as string[],
    loadavg: [load[0] as number, load[1] as number, load[2] as number],
    cpus: row.cpus,
    uptimeS: row.uptimeS,
    now: row.now,
    ms: row.ms,
    ...(row.sysTimers === undefined ? {} : { sysTimers: row.sysTimers }),
    ...(telegram ? { telegram } : {}),
    ...(channelFps ? { channelFps } : {}),
    ...(channelFacts ? { channelFacts } : {}),
  };
}

/** Strict read of the probe's answer: exactly one prefixed line holding one valid object, else null. */
export function parseIdleProbeOutput(stdout: string): IdleProbe | null {
  if (typeof stdout !== "string") return null;
  const lines = stdout.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line.startsWith(IDLE_PROBE_PREFIX));
  if (lines.length !== 1) return null;
  let value: unknown;
  try { value = JSON.parse(lines[0].slice(IDLE_PROBE_PREFIX.length)); } catch { return null; }
  return validateIdleProbe(value);
}

/** Why the host script would not run the probe, when it printed a refusal instead. */
export function parseIdleProbeRefusal(stdout: string): string | null {
  if (typeof stdout !== "string") return null;
  const lines = stdout.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line.startsWith(IDLE_REFUSED_PREFIX));
  if (lines.length !== 1) return null;
  const reason = lines[0].slice(IDLE_REFUSED_PREFIX.length).trim();
  return /^[a-z_]{1,40}$/.test(reason) ? reason : null;
}

export interface IdleVerdictOptions {
  /** A manual test sleep ignores the open page's own connections and recent use. */
  manual: boolean;
  /** The server's clock now, used only to turn the next job time into server time. */
  nowMs: number;
  idleWindowS: number;
  horizonS: number;
  /** The VM's CPU cores. */
  cores: number;
  /** Live channels a wake covers (see channel-wake/registry.ts). Only allowlisted names count. */
  coveredChannels?: readonly string[];
  /** The generic channel specs the allowlist is built from. The registry's own by default (tests pass others). */
  channelSpecs?: readonly ChannelWakeSpec[];
  /** The live channel Telegram covers when the agent's wake profile declares one (see TelegramSleepCoverage.tag). */
  telegramTag?: string;
}

export interface IdleVerdict {
  idle: boolean;
  reasons: string[];
  /** When the next scheduled job runs, on the server's clock, or null. */
  nextJobAt: string | null;
}

/** Load above this share of the cores counts as busy. */
export const IDLE_LOAD_PER_CORE = 0.5;

/**
 * Whether the agent can sleep, from one probe. Pure.
 *
 * Never idle, ever: a run in progress, a coding CLI process, a connected chat
 * channel, or a job due inside the horizon. Not idle unless this is a manual
 * sleep: an open connection, a terminal, an ssh session, a desktop, use inside
 * the idle window, or high load. Unknown or missing fields are not idle.
 *
 * Times inside the probe are compared with the probe's own clock, so a guest
 * clock that has drifted from the server's does not change the answer.
 */
export function idleVerdict(probeInput: unknown, options: IdleVerdictOptions): IdleVerdict {
  const probe = validateIdleProbe(probeInput);
  const reasons: string[] = [];
  const { manual, nowMs, idleWindowS, horizonS, cores } = options;
  if (!probe) return { idle: false, reasons: ["probe_invalid"], nextJobAt: null };
  if (![nowMs, idleWindowS, horizonS].every((n) => Number.isFinite(n) && n >= 0)) {
    return { idle: false, reasons: ["options_invalid"], nextJobAt: null };
  }

  // Anything the probe could not read is unknown, and unknown is not idle.
  if (probe.errors.some((name) => name !== "timers")) reasons.push("probe_error");

  if (probe.activeRuns > 0) reasons.push("active_runs");
  if (probe.cliProcesses > 0) reasons.push("cli_process");
  const covered = allowedCoveredChannels(options.coveredChannels, options.channelSpecs, options.telegramTag);
  if (probe.liveChannels.some((channel) => !covered.includes(channel))) reasons.push("live_channels");

  const probeNowMs = Date.parse(probe.now);
  let nextJobAt: string | null = null;
  if (probe.nextJobAt) {
    const untilJobMs = Date.parse(probe.nextJobAt) - probeNowMs;
    nextJobAt = new Date(nowMs + untilJobMs).toISOString();
    if (untilJobMs <= horizonS * 1000) reasons.push("job_soon");
  }

  if (!manual) {
    if (probe.openConnections > 0) reasons.push("open_connections");
    if (probe.terminalAttached) reasons.push("terminal_attached");
    if (probe.sshSessions > 0) reasons.push("ssh_sessions");
    if (probe.desktopAttached) reasons.push("desktop_attached");
    if (probe.lastUsedAt) {
      if (probeNowMs - Date.parse(probe.lastUsedAt) < idleWindowS * 1000) reasons.push("recent_use");
    } else if (probe.uptimeS < idleWindowS) {
      // Never used, but only just started: give it the window before it sleeps.
      reasons.push("recently_started");
    }
    if (!Number.isFinite(cores) || cores <= 0) reasons.push("load_unknown");
    else if (probe.loadavg[0] >= IDLE_LOAD_PER_CORE * cores) reasons.push("high_load");
  }

  return { idle: reasons.length === 0, reasons, nextJobAt };
}

// ---------------------------------------------------------------------------
// Sleep host script
// ---------------------------------------------------------------------------

/** What the server checked before a sleep with a Telegram wake: the covered channels and the token fingerprint. */
export interface TelegramSleepCoverage {
  channels: string[];
  fingerprint: string;
  /**
   * The live channel Telegram covers, when the agent's wake profile declares
   * one other than Hermes's (e.g. "openclaw:telegram"). Absent: "hermes:telegram".
   */
  tag?: string;
}

const TELEGRAM_TAG = /^[a-z][a-z0-9_-]{0,19}:telegram$/;

function telegramTagOf(tag: unknown): string {
  if (tag === undefined) return TELEGRAM_CHANNEL_SPEC.probeTag;
  if (typeof tag !== "string" || !TELEGRAM_TAG.test(tag)) throw new Error("Invalid Telegram wake coverage.");
  return tag;
}

function assertCoverage(coverage: TelegramSleepCoverage | null | undefined): TelegramSleepCoverage | null {
  if (!coverage) return null;
  const channels = coverage.channels;
  const tag = telegramTagOf(coverage.tag);
  if (!Array.isArray(channels) || channels.length === 0
      || channels.some((c) => c !== tag)
      || new Set(channels).size !== channels.length
      || typeof coverage.fingerprint !== "string" || !PROBE_FINGERPRINT.test(coverage.fingerprint)) {
    throw new Error("Invalid Telegram wake coverage.");
  }
  return { channels: [...channels], fingerprint: coverage.fingerprint, ...(coverage.tag === undefined ? {} : { tag }) };
}

/**
 * What the server checked before a sleep that covers channels beyond
 * Telegram: the covered probe tags, and per covered channel the credential
 * fingerprint the host must see again (Telegram's token fingerprint too).
 */
export interface ChannelSleepCoverage {
  channels: string[];
  fingerprints: Partial<Record<ChannelWakeChannel, string>>;
  /** As TelegramSleepCoverage.tag. */
  telegramTag?: string;
}

function assertChannelCoverage(
  coverage: ChannelSleepCoverage | null | undefined,
  specs: readonly ChannelWakeSpec[],
): ChannelSleepCoverage | null {
  if (!coverage) return null;
  const channels = coverage.channels;
  const telegramTag = telegramTagOf(coverage.telegramTag);
  const allowed = coverableProbeTags(specs, telegramTag);
  const fps = coverage.fingerprints;
  const fail = () => { throw new Error("Invalid channel wake coverage."); };
  if (!Array.isArray(channels) || channels.length === 0 || new Set(channels).size !== channels.length
      || channels.some((c) => !allowed.includes(c)) || !fps || typeof fps !== "object") fail();
  const out: Partial<Record<ChannelWakeChannel, string>> = {};
  for (const tag of channels) {
    const channel = tag === telegramTag ? "telegram" : specs.find((spec) => spec.probeTag === tag)?.channel;
    const fp = channel ? fps[channel] : undefined;
    if (!channel || typeof fp !== "string" || !PROBE_FINGERPRINT.test(fp)) fail();
    out[channel as ChannelWakeChannel] = fp as string;
  }
  // A fingerprint for a channel that is not covered would be checked for nothing: refuse it.
  if (Object.keys(fps).length !== Object.keys(out).length) fail();
  if (!channels.some((tag) => tag !== telegramTag && genericChannelSpec(specs.find((s) => s.probeTag === tag)?.channel, specs))) fail();
  return { channels: [...channels], fingerprints: out, ...(coverage.telegramTag === undefined ? {} : { telegramTag }) };
}

export interface SleepHostScriptInput {
  vmid: number;
  bindingTag: string | null;
  tier: SleepScriptTier;
  /** A manual test sleep ignores the open page's own connections. */
  manual: boolean;
  expectedNextJobAt?: string | null;
  fromNap?: boolean;
  /** Live channels a Telegram wake covers. Off (null) by default: every live channel keeps the agent awake. */
  telegramCoverage?: TelegramSleepCoverage | null;
  /**
   * Live channels covered when at least one channel other than Telegram is
   * covered. Never together with telegramCoverage; a sleep that covers only
   * Telegram uses telegramCoverage, so its script is exactly as before.
   */
  channelCoverage?: ChannelSleepCoverage | null;
  /** The binding check reads the VM's config file instead of starting the qm CLI. Off by default. */
  fastConfigRead?: boolean;
  /**
   * The computer's public connector runs on the host (host ingress). A nap
   * drains the wake proxy first and leaves its nap marker; a hibernate removes
   * the marker. Off by default.
   */
  hostIngress?: boolean;
  /**
   * The agent's wake profile (HIVRA_AGENT_PROFILES on): the probe this script
   * runs before the stop is the profile probe. Absent: the probe as before.
   */
  profile?: ProbeProfile | null;
  /**
   * Before the computer stops, the guest writes out and drops its file cache,
   * so the host gets that memory back during a nap and a hibernate saves less.
   * Never fails a sleep. Off by default.
   */
  trimMemory?: boolean;
}

function coversTelegram(coverage: ScriptCoverage | null): boolean {
  if (!coverage) return false;
  return coverage.kind === "telegram" || Object.prototype.hasOwnProperty.call(coverage.coverage.fingerprints, "telegram");
}

/**
 * After the guest drops its file cache, the host waits this long for the freed
 * pages to come back to it. Measured: the host sees them about 4 s after each
 * guest step, and compaction can briefly raise the figure first.
 */
export const TRIM_SETTLE_SECONDS = 6;
/**
 * What the guest runs before a sleep with trimMemory: write dirty pages out,
 * drop the clean file cache (pages a running program maps are kept) and pack
 * free memory together, so free page reporting can hand whole blocks back.
 */
export const TRIM_GUEST_COMMAND = "sync; echo 1 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory 2>/dev/null; exit 0";
/** Before a hibernate (vmstate saved to disk), also drop clean slab dentries/inodes safely after sync. */
export const TRIM_HIBERNATE_GUEST_COMMAND = "sync; echo 3 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory 2>/dev/null; exit 0";

/** A failed trim never fails the sleep: the computer just sleeps with its cache. */
function trimShell(enabled: boolean, tier: SleepScriptTier): string {
  if (!enabled) return "";
  const command = tier === "hibernate" ? TRIM_HIBERNATE_GUEST_COMMAND : TRIM_GUEST_COMMAND;
  return `trim_memory() {
  local start
  start="$(now_ms)"
  if qga_lock; then
    if run_vmid_bound_guest_exec /bin/sh -c ${shellQuote(command)} >/dev/null 2>&1; then
      qga_unlock
      sleep ${TRIM_SETTLE_SECONDS}
      mark trim "$start"
      return 0
    fi
    qga_unlock
  fi
  mark trim_failed "$start"
}
`;
}

function napBody(hostIngress = false, serverDisarm = false, trimMemory = false): string {
  // Telegram covered: the sweep arms its webhook during the nap, and only Hivra can take it down, so the
  // proxy is told to send a client wake to Hivra instead of resuming the computer itself.
  const napped = serverDisarm ? "napped server-disarm" : "napped";
  return `STEP="$(now_ms)"
read_state || finish false state_unreadable
mark read_state "$STEP"
FROM="$(tier_of)"
if [ "$FROM" != awake ]; then finish false not_sleepable "$FROM"; fi
STEP="$(now_ms)"
probe_or_finish
mark probe "$STEP"
${trimMemory ? "trim_memory\n" : ""}${hostIngress ? `# The host connector must be serving, and the proxy holds new requests back before the computer stops.
STEP="$(now_ms)"
systemctl is-active --quiet "hivra-cf@$VMID.service" </dev/null || finish false ingress_down "$FROM"
ingress_drain || finish false "$INGRESS_ERR" "$FROM"
mark drain "$STEP"
` : ""}# QMP stop, then query-status in the same session: the helper says ok only when the computer reports paused.
STEP="$(now_ms)"
ctl 10 qmp "$VMID" stop 5
mark suspend "$STEP"
if [ "$CTL_OK" != true ]; then
  STOP_REASON="$CTL_REASON"
  observe
${hostIngress ? `  # Paused after all: the proxy gets its marker, so it can still wake it. Otherwise requests flow again.
  if [ "$OBS" = napping ] && ingress_mark && ingress_ctl 8 ${napped} >/dev/null 2>&1; then :; else
    ingress_unmark
    # Paused with no marker the proxy would never wake it: resume it here.
    if [ "$OBS" = napping ]; then ingress_resume; observe; fi
    ingress_undrain
  fi
` : ""}  # Whatever else the computer now reports, it is never resumed from here.
  if [ "$STOP_REASON" = unconfirmed ]; then finish false suspend_unconfirmed "$OBS"; fi
  finish false suspend_failed "$OBS"
fi
${hostIngress ? `# The marker, then napped (which also ends the drain). A proxy that cannot wake it gets it back running.
STEP="$(now_ms)"
if ! ingress_mark; then
  ingress_unmark
  ingress_resume
  ingress_undrain
  observe
  finish false ingress_marker_failed "$OBS"
fi
if ! ingress_ctl 8 ${napped}; then
  ingress_unmark
  ingress_resume
  ingress_undrain
  observe
  finish false ingress_down "$OBS"
fi
mark marker "$STEP"
` : ""}finish true napped napping`;
}

function hibernateBody(hostIngress = false, trimMemory = false, nappingOnly = false, fromNap = false): string {
  return `STEP="$(now_ms)"
read_state || finish false state_unreadable
mark read_state "$STEP"
FROM="$(tier_of)"
case "$FROM" in ${nappingOnly || fromNap ? "napping" : "awake|napping"}) ;; *) finish false not_sleepable "$FROM" ;; esac
if [ "$FROM" = awake ]; then
  STEP="$(now_ms)"
  probe_or_finish
  mark probe "$STEP"
${trimMemory ? "  trim_memory\n" : ""}fi
VM_CONFIG="$CONFIG"
POOL_REASON=pool_unknown
pool_gate() {
  local mem disk_line storage volume state_storage found vg pool sizes size pct
  mem="$(printf '%s\\n' "$VM_CONFIG" | awk '$1=="memory:" {print $2; exit}')"
  [[ "$mem" =~ ^[0-9]+$ ]] && [ "$mem" -gt 0 ] || return 1
  disk_line="$(printf '%s\\n' "$VM_CONFIG" | awk '$1 ~ /^(scsi|virtio|sata|ide)[0-9]+:$/ && $2 !~ /media=cdrom/ && $2 ~ /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+/ {print $2; exit}')"
  [ -n "$disk_line" ] || return 1
  storage="\${disk_line%%:*}"
  volume="\${disk_line#*:}"
  volume="\${volume%%,*}"
  [[ "$volume" =~ ^[A-Za-z0-9_.-]+$ ]] || return 1
  # The saved memory goes to the disk's storage unless the config says otherwise. Another storage cannot be checked here.
  state_storage="$(printf '%s\\n' "$VM_CONFIG" | awk '$1=="vmstatestorage:" {print $2; exit}')"
  if [ -n "$state_storage" ] && [ "$state_storage" != "$storage" ]; then return 1; fi
  found="$(command timeout 20 lvs --noheadings --separator '|' -o vg_name,pool_lv,lv_name </dev/null 2>/dev/null \\
    | awk -F'|' -v want="$volume" '{ for (i = 1; i <= 3; i++) gsub(/[[:space:]]/, "", $i) } $3 == want && $2 != "" { print $1 "|" $2; exit }')" || return 1
  [ -n "$found" ] || return 1
  vg="\${found%%|*}"
  pool="\${found#*|}"
  sizes="$(command timeout 20 lvs --noheadings --nosuffix --units m --separator '|' -o lv_size,data_percent "$vg/$pool" </dev/null 2>/dev/null \\
    | awk -F'|' '{ for (i = 1; i <= 2; i++) gsub(/[[:space:]]/, "", $i) } NF >= 2 { print $1 "|" $2; exit }')" || return 1
  size="\${sizes%%|*}"
  pct="\${sizes#*|}"
  [[ "$size" =~ ^[0-9]+([.][0-9]+)?$ ]] && [[ "$pct" =~ ^[0-9]+([.][0-9]+)?$ ]] || return 1
  if awk -v p="$pct" 'BEGIN { exit !(p + 0 > ${HIBERNATE_POOL_MAX_PERCENT}) }'; then POOL_REASON=pool_full; return 1; fi
  if ! awk -v s="$size" -v p="$pct" -v m="$mem" 'BEGIN { exit !(s * (100 - p) / 100 >= m * ${HIBERNATE_POOL_HEADROOM_FACTOR}) }'; then POOL_REASON=pool_headroom; return 1; fi
  return 0
}
STEP="$(now_ms)"
pool_gate || finish false "$POOL_REASON" "$FROM"
mark pool "$STEP"
ONBOOT_WAS="$(printf '%s\\n' "$VM_CONFIG" | awk '$1=="onboot:" {print $2; exit}')"
# A host that restarts must not resume a saved computer by itself, and the lock blocks this change afterwards.
# Only an autostart that is on is turned off, and a mark on the host says so, so the wake gives back exactly that.
if [ "$ONBOOT_WAS" = 1 ]; then
  install -d -m 0700 "$ONBOOT_MARK_DIR" || finish false onboot_failed "$FROM"
  : >"$ONBOOT_MARK" || finish false onboot_failed "$FROM"
  if ! qm set "$VMID" --onboot 0 >/dev/null; then rm -f "$ONBOOT_MARK"; finish false onboot_failed "$FROM"; fi
  ONBOOT_PENDING=1
fi
${hostIngress ? `# A running computer: the proxy holds new requests back first, and open streams or requests mean busy.
# (Autostart, if turned off above, comes back on the way out: the computer is still up.)
if [ "$FROM" = awake ]; then
  ingress_drain || finish false "$INGRESS_ERR" "$FROM"
fi
` : ""}STEP="$(now_ms)"
RC=0
SAVE_SINCE="$(( $(date +%s) - 1 ))"
${nappingOnly ? `printf '%s' "$SAVE_SINCE" > "$CLASSIC_SAVE_STAMP" || finish false fence_failed "$FROM"
` : ""}command timeout -k 10 ${HIBERNATE_TIMEOUT_SECONDS} systemd-run --unit="hivra-sleep-$VMID" --collect --wait --quiet qm suspend "$VMID" --todisk 1 </dev/null >/dev/null 2>&1 || RC=$?
observe
# A save that did not end cleanly leaves the computer locked, in a state nothing reads: settle it here.
if [ "$RC" != 0 ] && [ "$OBS" = unknown ] && recover_interrupted_save "$SAVE_SINCE"; then CONFIG_FRESH=0; observe; fi
mark hibernate "$STEP"
${hostIngress ? `# Only a computer that is still paused keeps its nap marker; the proxy never resumes any other.
[ "$OBS" = napping ] || ingress_unmark
# Still running: requests flow again.
if [ "$FROM" = awake ] && [ "$OBS" = awake ]; then ingress_undrain; fi
` : ""}HAS_VMSTATE=0
if printf '%s\\n' "$CONFIG" | grep ${nappingOnly ? "-E '^vmstate:[[:space:]]+[^[:space:]]+'" : "'^vmstate:'"} >/dev/null; then HAS_VMSTATE=1; fi
if [ "$OBS" = hibernated ] && [ "$HAS_VMSTATE" = 1 ]; then
  ONBOOT_PENDING=0
  finish true hibernated hibernated
fi
# Not saved. A computer that is still up gets its autostart back.
case "$OBS" in
  awake|napping) if [ "$ONBOOT_WAS" = 1 ]; then qm set "$VMID" --onboot 1 >/dev/null 2>&1 && rm -f "$ONBOOT_MARK" || true; fi ;;
esac
if [ "$RC" = 124 ] || [ "$RC" = 137 ]; then finish false hibernate_timeout "$OBS"; fi
if [ "$RC" != 0 ]; then finish false hibernate_failed "$OBS"; fi
finish false hibernate_unconfirmed "$OBS"`;
}

/**
 * Put one computer to sleep. A nap pauses it with QMP `stop` straight on the
 * VM's monitor socket (milliseconds, RAM stays); a hibernate saves its RAM to
 * disk and stops it (`qm suspend --todisk 1`, run as a systemd unit so a
 * dropped connection cannot interrupt it).
 *
 * Steps: an exclusive non-blocking per-VM lock (busy aborts), the binding tag
 * check and one state read, check the guest is idle (the probe JSON goes in the
 * receipt), act, confirm.
 * Prints one HIVRA_SLEEP_RESULT line.
 */
export function buildSleepHostScript(
  input: SleepHostScriptInput,
  specs: readonly ChannelWakeSpec[] = GENERIC_CHANNEL_SPECS,
): string {
  const tag = assertTarget(input.vmid, input.bindingTag);
  if (input.tier !== "nap" && input.tier !== "hibernate") throw new Error("Invalid sleep tier.");
  const nap = input.tier === "nap";
  const telegramCoverage = assertCoverage(input.telegramCoverage);
  const channelCoverage = assertChannelCoverage(input.channelCoverage, specs);
  if (telegramCoverage && channelCoverage) throw new Error("Invalid channel wake coverage.");
  const hostIngress = input.hostIngress === true;
  const trimMemory = input.trimMemory === true;
  const coverage: ScriptCoverage | null = channelCoverage
    ? { kind: "channels", coverage: channelCoverage, specs }
    : telegramCoverage ? { kind: "telegram", coverage: telegramCoverage } : null;
  return `set -euo pipefail
VMID=${input.vmid}
EXPECTED_BINDING_TAG=${shellQuote(tag)}
TIER=${input.tier}
# The host script itself arrives on stdin, so no command may read it.
qm() { command timeout -k 5 30 qm "$@" </dev/null; }
${buildVmidBoundGuestExecPrelude()}
${receiptShell("sleep")}
${ctlShell()}
${input.fastConfigRead === true ? `${FAST_QM_SHELL}
` : ""}${stateShell(input.fastConfigRead === true)}
${nap ? "" : `${INTERRUPTED_SAVE_SHELL}
`}${probeShell(input.manual === true, coverage, input.profile ?? null, input.expectedNextJobAt)}
${hostIngress ? `${ingressShell()}
` : ""}${trimShell(trimMemory, input.tier)}install -d -m 0755 /run/lock
exec 9>/run/lock/hivra-vm-${input.vmid}.lock
# Another script holds the computer. Whatever it does next, this one changes nothing: say what the host shows now.
flock -x -n 9 || { require_binding; observe; finish false busy "$OBS"; }
require_binding
${nap ? napBody(hostIngress, hostIngress && coversTelegram(coverage), trimMemory) : hibernateBody(hostIngress, trimMemory, false, input.fromNap === true)}
`;
}

// ---------------------------------------------------------------------------
// Wake host script
// ---------------------------------------------------------------------------

/** The capacity policy a wake from hibernate is admitted under: the same inputs the start action uses. */
export interface WakeAdmission {
  /** Where `hivra-host-capacity-admission` lives on the host. */
  provisionerDirectory: string;
  hostReserveMb: number;
  enforceCeilings: boolean;
  cpuDensityMilli: number;
  memoryDensityMilli: number;
  overcommit?: { grant: CanaryMemoryOvercommit; helperSha256: string; helperSha256ByVersion?: Record<string, string> };
}

export interface InlineWakeSlotAdmission {
  operationId: string;
  neededRamMb: number;
  cap: number;
  waitForConcurrencySeconds: number;
}

export interface WakeHostScriptInput {
  vmid: number;
  bindingTag: string | null;
  admission: WakeAdmission;
  slotOperationId?: string;
  /** Claim and release the wake slot inside the same wake SSH script (mutually exclusive with slotOperationId). */
  inlineSlotAdmission?: InlineWakeSlotAdmission;
  /** The binding check reads the VM's config file instead of starting the qm CLI. Off by default. */
  fastConfigRead?: boolean;
  batchQemuAdmission?: boolean;
  /** Single-pass Python capacity admission with automatic exit-75 fallback to hivra-host-capacity-admission. */
  fastAdmission?: boolean;
  /** Restore --onboot 1 asynchronously via systemd-run after the VM is up and undrained. */
  asyncOnboot?: boolean;
  /** The guest fixup also drops stale outbound :443 connections (frozen long polls). Off by default. */
  killStaleSockets?: boolean;
  /**
   * The computer's public connector runs on the host (host ingress): the wake
   * removes the proxy's nap marker once the computer runs, and the fixup sets
   * the clock and drops dead sockets but never touches the guest's tunnel.
   * Off by default.
   */
  hostIngress?: boolean;
  /**
   * A long sleeper whose saved memory was dropped (the host holds a mark that
   * says so) is admitted and booted from its disk like a restore. Without the
   * mark a stopped computer is still left alone. Off by default.
   */
  coldStart?: boolean;
}

function assertAdmission(admission: WakeAdmission): void {
  const ok = admission && typeof admission === "object"
    && typeof admission.provisionerDirectory === "string"
    && /^\/[A-Za-z0-9._/-]{1,200}$/.test(admission.provisionerDirectory) && !admission.provisionerDirectory.includes("..")
    && Number.isInteger(admission.hostReserveMb) && admission.hostReserveMb >= 512 && admission.hostReserveMb <= 10_000_000
    && typeof admission.enforceCeilings === "boolean"
    && Number.isInteger(admission.cpuDensityMilli) && admission.cpuDensityMilli >= 1000 && admission.cpuDensityMilli <= 4000
    && Number.isInteger(admission.memoryDensityMilli) && admission.memoryDensityMilli >= 1000 && admission.memoryDensityMilli <= 4000;
  if (!ok) throw new Error("Invalid wake admission policy.");
}

const EMPTY_LOCAL_LXC_PROGRAM = String.raw`import json, os, socket, sys

node = socket.gethostname().split(".")[0]
root = "/etc/pve"
if os.path.realpath(root + "/lxc") != root + "/nodes/" + node + "/lxc":
    sys.exit(1)
with os.scandir(root + "/lxc") as entries:
    if next(entries, None) is not None:
        sys.exit(1)
with open(root + "/.vmlist", "rb") as f:
    raw = f.read(1048577)
if len(raw) > 1048576:
    sys.exit(1)
index = json.loads(raw)
ids = index.get("ids")
if type(index.get("version")) is not int or index["version"] < 0 or not isinstance(ids, dict):
    sys.exit(1)
for entry in ids.values():
    if not isinstance(entry, dict) or not isinstance(entry.get("node"), str) or entry.get("type") not in ("lxc", "qemu"):
        sys.exit(1)
    if entry["node"] == node and entry["type"] == "lxc":
        sys.exit(1)
target = ids.get(sys.argv[1], {})
sys.exit(not (target.get("node") == node and target.get("type") == "qemu"))`;

function assertInlineSlotAdmission(slot: InlineWakeSlotAdmission): { slotPath: string; slotKey: string; needMb: number; cap: number; waitSeconds: number } {
  const slotKey = operationWakeSlotKey(slot.operationId);
  const needMb = Math.floor(slot.neededRamMb);
  const cap = Math.floor(slot.cap);
  const waitSeconds = Math.floor(slot.waitForConcurrencySeconds);
  if (!Number.isFinite(needMb) || needMb < 0 || !Number.isInteger(cap) || cap < 1 || cap > 32
    || !Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 120) {
    throw new Error("Invalid inline wake slot admission.");
  }
  return { slotPath: `${WAKE_SLOT_DIR}/${slotKey}.slot`, slotKey, needMb, cap, waitSeconds };
}

function inlineSlotShell(slot: InlineWakeSlotAdmission): string {
  const { slotPath, slotKey, needMb, cap, waitSeconds } = assertInlineSlotAdmission(slot);
  return `WAKE_SLOT=${shellQuote(slotPath)}
INLINE_SLOT_DIR=${shellQuote(WAKE_SLOT_DIR)}
INLINE_SLOT_KEY=${shellQuote(slotKey)}
INLINE_SLOT_NEED_MB=${needMb}
INLINE_SLOT_CAP=${cap}
INLINE_SLOT_WAIT=${waitSeconds}
INLINE_SLOT_HELD=0
INLINE_SLOT_WAITED=0
START_DISPATCHED=0
acquire_inline_slot() {
  local deadline=$((SECONDS + INLINE_SLOT_WAIT)) rc=0 attempt=0
  mkdir -p "$INLINE_SLOT_DIR" || { INLINE_SLOT_REASON=unavailable; return 1; }
  while true; do
    attempt=$((attempt + 1))
    rc=0
    (
      set +e
      local lock_dir="$INLINE_SLOT_DIR/.lock.d" have_lock=0 free_mb slot_list active=0
      cleanup_slot_lock() { if [ "$have_lock" = "1" ]; then rmdir "$lock_dir" 2>/dev/null || true; fi; }
      trap cleanup_slot_lock EXIT
      find "$INLINE_SLOT_DIR" -maxdepth 1 -name '.lock.d' -mmin +1 -exec rm -rf {} + 2>/dev/null || true
      for _ in $(seq 1 50); do
        if [ "$attempt" -gt 1 ] && [ "$INLINE_SLOT_WAIT" -gt 0 ] && [ "$SECONDS" -ge "$deadline" ]; then exit 75; fi
        if mkdir "$lock_dir" 2>/dev/null; then have_lock=1; break; fi
        sleep 0.1
      done
      [ "$have_lock" = "1" ] || exit 73
      find "$INLINE_SLOT_DIR" -maxdepth 1 -name '*.slot' -mmin +2 -delete 2>/dev/null || true
      free_mb="$(free -m 2>/dev/null | awk '/^Mem:/ {print $7}')"
      slot_list="$(find "$INLINE_SLOT_DIR" -maxdepth 1 -name '*.slot' ! -name "$INLINE_SLOT_KEY.slot" 2>/dev/null)" || exit 73
      if [ -n "$slot_list" ]; then
        active="$(printf '%s\n' "$slot_list" | wc -l | tr -d ' ')"
      fi
      [[ "$free_mb" =~ ^[0-9]+$ && "$active" =~ ^[0-9]+$ ]] || exit 73
      if [ "$free_mb" -lt "$((INLINE_SLOT_NEED_MB + 512))" ]; then exit 74; fi
      if [ "$active" -ge "$INLINE_SLOT_CAP" ]; then exit 75; fi
      touch "$WAKE_SLOT" || exit 73
      exit 0
    ) || rc=$?
    if [ "$rc" -eq 0 ]; then
      INLINE_SLOT_HELD=1
      return 0
    fi
    if [ "$rc" -eq 74 ]; then INLINE_SLOT_REASON=host_ram; return 1; fi
    if [ "$rc" -eq 73 ]; then INLINE_SLOT_REASON=unavailable; return 1; fi
    if [ "$rc" -eq 75 ] && [ "$INLINE_SLOT_WAIT" -gt 0 ] && [ "$((SECONDS + 2))" -lt "$deadline" ]; then
      INLINE_SLOT_WAITED=1
      sleep "1.$((RANDOM % 5))"
      [ "$SECONDS" -lt "$deadline" ] && continue
    fi
    INLINE_SLOT_REASON=concurrency
    return 1
  done
}
`;
}

/** fastQmDefined: FAST_QM_SHELL already came earlier in the script, so it is not repeated here. */
function wakeAdmissionShell(admission: WakeAdmission, fastQmDefined: boolean, batchQemuAdmission = false, fastAdmission = false): string {
  const overcommit = admission.overcommit;
  if (overcommit && !/^[0-9a-f]{64}$/.test(overcommit.helperSha256)) throw new Error("Invalid Canary admission helper digest.");
  const overcommitHelperByVersionEntries = Object.entries(overcommit?.helperSha256ByVersion ?? {});
  for (const [, digest] of overcommitHelperByVersionEntries) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid Canary admission helper digest.");
  }
  const overcommitHelperByVersionCase = overcommitHelperByVersionEntries.length > 0
    ? `    case "$CANARY_PROVISIONER_VERSION" in\n${overcommitHelperByVersionEntries.map(([ver, sha]) => `      ${shellQuote(ver)}) EXPECTED_HELPER_SHA=${shellQuote(sha)} ;;`).join("\n")}\n    esac\n`
    : "";
  return `PROVISIONER_DIR=${shellQuote(admission.provisionerDirectory)}
HOST_RESERVE_MB=${admission.hostReserveMb}
ENFORCE_CEILINGS=${admission.enforceCeilings ? 1 : 0}
CPU_DENSITY_MILLI=${admission.cpuDensityMilli}
MEMORY_DENSITY_MILLI=${admission.memoryDensityMilli}
${fastAdmission && !overcommit ? `FAST_ADMISSION_PROGRAM=${shellQuote(FAST_WAKE_ADMISSION_PROGRAM)}
` : ""}${fastQmDefined ? "" : `${ADMISSION_FAST_QM_SHELL}
`}run_admission() {
  (
${fastAdmission && !overcommit ? `    local fast_rc=0
    command python3 -I -B -c "$FAST_ADMISSION_PROGRAM" "$@" </dev/null >&2 || fast_rc=$?
    if [ "$fast_rc" -eq 0 ]; then return 0; fi
    if [ "$fast_rc" -ne ${FAST_WAKE_ADMISSION_FALLBACK_EXIT} ]; then return "$fast_rc"; fi
` : ""}    qm() { hivra_fast_qm "$@"; }
    export -f qm hivra_fast_qm
    export PVE_QEMU_CONF_DIR QEMU_RUN_DIR
${batchQemuAdmission && !overcommit ? `    if type -P pct >/dev/null; then
      pct() {
        if [ "$#" = 1 ] && [ "$1" = list ] && command python3 -I -B -c ${shellQuote(EMPTY_LOCAL_LXC_PROGRAM)} "$VMID" </dev/null 2>/dev/null; then
          printf 'VMID\\n'
        else
          command pct "$@"
        fi
      }
      export VMID
      export -f pct
    fi
` : ""}${overcommit ? `    CANARY_PROVISIONER_VERSION="$(tr -d '[:space:]' < "$PROVISIONER_DIR/VERSION")"
    case "$CANARY_PROVISIONER_VERSION" in
      ${CANARY_MEMORY_OVERCOMMIT_PROVISIONER_VERSIONS.map(shellQuote).join("|")}) ;;
      *) return 1 ;;
    esac
    EXPECTED_HELPER_SHA=${shellQuote(overcommit.helperSha256)}
${overcommitHelperByVersionCase}    [ "$(sha256sum "$PROVISIONER_DIR/hivra-host-capacity-admission" | cut -d ' ' -f1)" = "$EXPECTED_HELPER_SHA" ] || return 1
` : ""}    ${canaryMemoryOvercommitShell(overcommit?.grant)}${batchQemuAdmission && !overcommit ? "HIVRA_CAPACITY_BATCH_QEMU=1 " : ""}bash "$PROVISIONER_DIR/hivra-host-capacity-admission" "$@"
  )
}
# The same reading of the VM's own config as the start helper.
capacity_inputs() {
  TARGET_FLOOR_MB="$(printf '%s\\n' "$CONFIG" | awk '$1=="balloon:" {print $2; exit}')"
  [[ "$TARGET_FLOOR_MB" =~ ^[0-9]+$ ]] && [ "$TARGET_FLOOR_MB" -gt 0 ] \\
    || TARGET_FLOOR_MB="$(printf '%s\\n' "$CONFIG" | awk '$1=="memory:" {print $2; exit}')"
  TARGET_MAX_MB="$(printf '%s\\n' "$CONFIG" | awk '$1=="memory:" {print $2; exit}')"
  TARGET_MAX_CPU="$(printf '%s\\n' "$CONFIG" | awk '$1=="cpulimit:" {print $2; exit}')"
  if ! [[ "$TARGET_MAX_CPU" =~ ^[0-9]+([.][0-9]+)?$ ]] || [ "$TARGET_MAX_CPU" = "0" ]; then
    local cores sockets
    cores="$(printf '%s\\n' "$CONFIG" | awk '$1=="cores:" {print $2; exit}')"
    sockets="$(printf '%s\\n' "$CONFIG" | awk '$1=="sockets:" {print $2; exit}')"
    [ -n "$sockets" ] || sockets=1
    [[ "$cores" =~ ^[0-9]+$ ]] && [ "$cores" -gt 0 ] && [[ "$sockets" =~ ^[0-9]+$ ]] && [ "$sockets" -gt 0 ] || return 1
    TARGET_MAX_CPU="$((cores * sockets))"
  fi
  [[ "$TARGET_FLOOR_MB" =~ ^[0-9]+$ ]] && [[ "$TARGET_MAX_MB" =~ ^[0-9]+$ ]]
}`;
}

function wakeBody(hostIngress = false, coldStart = false, classic = false, overcommit = false, scopedSlot = false, inlineSlot = false, asyncOnboot = false): string {
  // What the restore branch expects to find: saved memory, or (cold start) whichever of the two it saw first.
  const expect = coldStart ? '"$EXPECT"' : "hibernated";
  const readCapacity = `    capacity_inputs || finish false capacity_inputs ${expect}
${coldStart ? `    # A disk boot needs startup memory before the balloon can reclaim it.
    if [ "$EXPECT" = cold ]; then TARGET_FLOOR_MB="$TARGET_MAX_MB"; fi
` : ""}`;
  return `STEP="$(now_ms)"
read_state || finish false state_unreadable
mark read_state "$STEP"
${classic ? `if [ "$LOCK" = suspending ] && [ -f "$CLASSIC_SLEEP_MARK" ] && [ -f "$CLASSIC_SAVE_STAMP" ]; then
  recover_interrupted_save "$(cat "$CLASSIC_SAVE_STAMP")" || finish false save_unsettled unknown
  read_state || finish false state_unreadable
fi
` : ""}FROM="$(tier_of)"
${classic ? `if [ "$FROM" != awake ] && [ ! -f "$CLASSIC_SLEEP_MARK" ]; then finish false sleep_not_owned "$FROM"; fi
` : ""}WOKE_REASON=resumed
${scopedSlot ? "HAS_SAVED_STATE=false\n" : ""}AGENT_WAIT=${WAKE_AGENT_WAIT_SECONDS}
STEP="$(now_ms)"
case "$ST/$QMP/$LOCK" in
  running/paused/none)
    # QMP cont, confirmed by query-status. If the socket path fails, the CLI gets one try before the wake is called failed.
    ctl 10 qmp "$VMID" cont 5
    if [ "$CTL_OK" != true ]; then
      if ! qm resume "$VMID" >/dev/null; then observe; finish false resume_failed "$OBS"; fi
      observe
      [ "$OBS" = awake ] || finish false resume_unconfirmed "$OBS"
    fi
    ;;
  stopped/*/suspended${coldStart ? "|stopped/*/none" : ""})
    WOKE_REASON=restored
    AGENT_WAIT=${RESTORE_AGENT_WAIT_SECONDS}
${coldStart ? `    EXPECT=hibernated
    if [ "$LOCK" = none ]; then
      # Off with nothing saved. Only a computer whose saved memory this system dropped is booted here.
      # Packed into the storage box: its disks here are empty. It is never started; the caller brings it back first.
      [ "$(cat "$ONBOOT_MARK_DIR/stored-$VMID" 2>/dev/null || true)" != "$EXPECTED_BINDING_TAG" ] || { TO=cold; finish false stored cold; }
      # The mark names the computer it was written for, so a reused number never inherits one.
      [ "$(cat "${COLD_MARK_SHELL}" 2>/dev/null || true)" = "$EXPECTED_BINDING_TAG" ] || { TO=cold; finish false cold cold; }
      WOKE_REASON=cold_started
      AGENT_WAIT=${COLD_START_AGENT_WAIT_SECONDS}
      EXPECT=cold
    fi
` : ""}${overcommit ? "" : readCapacity}    install -d -m 0755 /run/lock
    exec 8>/run/lock/hivra-allocation.lock
    phase_clock PHASE
    flock -w 60 8 || { phase_mark allocation_lock "$PHASE"; finish false lock_timeout ${expect}; }
    phase_mark allocation_lock "$PHASE"
    ${allocationLockAcquired("agent-disk-wake")}
    # The state may have changed while this waited for the lock.
    phase_clock PHASE
${overcommit ? "    require_binding\n" : ""}    read_state || { phase_mark locked_recheck "$PHASE"; finish false state_unreadable; }
    [ "$(tier_of)" = ${expect} ] || { phase_mark locked_recheck "$PHASE"; finish false state_changed "$(tier_of)"; }
${overcommit ? readCapacity : ""}${classic ? `    grep -Eq '^vmstate:[[:space:]]+[^[:space:]]+' <<<"$CONFIG" || { phase_mark locked_recheck "$PHASE"; finish false memory_missing unknown; }
` : ""}${scopedSlot ? `    if [ "$WOKE_REASON" = restored ] && grep -Eq '^vmstate:[[:space:]]+[^[:space:]]+' <<<"$CONFIG"; then
      HAS_SAVED_STATE=true
    fi
` : ""}    phase_mark locked_recheck "$PHASE"
    ADMIT="$(now_ms)"
    if ! run_admission "$VMID" "$TARGET_FLOOR_MB" "$TARGET_MAX_MB" "$TARGET_MAX_CPU" \\
        "$HOST_RESERVE_MB" "$ENFORCE_CEILINGS" "$CPU_DENSITY_MILLI" "$MEMORY_DENSITY_MILLI" 0 </dev/null >&2; then
      phase_mark hard_admission "$ADMIT"
      finish false ${overcommit ? "capacity_pilot" : "capacity"} ${expect}
    fi
    phase_mark hard_admission "$ADMIT"
    mark admission "$ADMIT"
${scopedSlot ? `    [ -n "$(find "$WAKE_SLOT" -maxdepth 0 -type f -mmin -2 -print -quit 2>/dev/null)" ] \\
      && touch -c -d '+3 minutes' -- "$WAKE_SLOT" && [ -f "$WAKE_SLOT" ] \\
      || finish false wake_slot_lost ${expect}
` : ""}${overcommit ? `    WAKE_INTENT_DIR=/var/lib/hivra/provision-operations
    WAKE_INTENT="$WAKE_INTENT_DIR/wake-$VMID.selected"
    [[ "$EXPECTED_BINDING_TAG" =~ ^hivra-bind-[a-f0-9]{32}$ ]] && [ -d "$WAKE_INTENT_DIR" ] && [ ! -L "$WAKE_INTENT_DIR" ] \\
      || finish false capacity_pilot ${expect}
    WAKE_INTENT_TMP="$(mktemp "$WAKE_INTENT_DIR/.wake-$VMID.XXXXXX")" || finish false capacity_pilot ${expect}
    if ! printf 'v1 %s %s %s\\n' "$VMID" "$EXPECTED_BINDING_TAG" "$TARGET_MAX_MB" >"$WAKE_INTENT_TMP" \\
      || ! ln -T -- "$WAKE_INTENT_TMP" "$WAKE_INTENT"; then
      rm -f -- "$WAKE_INTENT_TMP"
      finish false capacity_pilot ${expect}
    fi
    rm -f -- "$WAKE_INTENT_TMP"
` : ""}    # The VM process outlives this script, so it must not inherit the lock descriptors.
    START="$(now_ms)"
${inlineSlot ? "    START_DISPATCHED=1\n" : ""}    # Nor its stderr: the start leaves processes behind that held it, and with it
    # the SSH session, open for about 25 s after the computer was already up.
    if ! command timeout -k 10 ${HIBERNATE_TIMEOUT_SECONDS} qm start "$VMID" 7>&- 8>&- 9>&- >/dev/null 2>"$START_ERR" </dev/null; then
      phase_mark start_running "$START"
      observe
      finish false ${overcommit ? "pilot_start_unconfirmed" : "start_failed"} "$OBS"
    fi
    mark start "$START"
    # The lock stays held until the computer is counted as running.
    for _ in $(seq 1 25); do
      if qmp_fast && [ "$QMP" = running ]; then OBS=awake; break; fi
      sleep 0.2
    done
    if [ "$OBS" != awake ]; then
      for _ in $(seq 1 25); do
        if qmp_fast && [ "$QMP" = running ]; then OBS=awake; break; fi
        observe
        [ "$OBS" = awake ] && break
        sleep 1
      done
    fi
    phase_mark start_running "$START"
    [ "$OBS" = awake ] || finish false ${overcommit ? "pilot_start_unconfirmed" : "start_unconfirmed"} "$OBS"
${overcommit ? `    require_binding
    read_state && [ "$(tier_of)" = awake ] || finish false pilot_start_unconfirmed "$OBS"
    PID_FILE="$QEMU_RUN_DIR/$VMID.pid"
    [ -f "$PID_FILE" ] && [ ! -L "$PID_FILE" ] || finish false pilot_start_unconfirmed "$OBS"
    WAKE_PID="$(cat "$PID_FILE")" || finish false pilot_start_unconfirmed "$OBS"
    [[ "$WAKE_PID" =~ ^[1-9][0-9]*$ ]] \\
      && tr '\\0' '\\n' <"/proc/$WAKE_PID/cmdline" | awk -v vmid="$VMID" '
        ($0 "x") == (vmid "x") && previous == "-id" {matches++}
        {previous=$0}
        END {exit !(matches == 1)}
      ' && [ "$(cat "$PID_FILE")" = "$WAKE_PID" ] || finish false pilot_start_unconfirmed "$OBS"
    rm -- "$WAKE_INTENT" || finish false pilot_start_unconfirmed "$OBS"
` : ""}    flock -u 8
    exec 8>&-
${asyncOnboot ? `    # Autostart comes back asynchronously once running; fall back to sync if systemd-run fails.
    if [ -e "$ONBOOT_MARK" ]; then
      if ! command -v systemd-run >/dev/null 2>&1 || ! systemd-run --unit="hivra-onboot-$VMID-$$" --collect --no-block --quiet /bin/bash -c 'exec 9>"/run/lock/hivra-vm-$1.lock"; flock -x -w 30 9 || exit 0; [ -e "$2" ] || exit 0; command timeout -k 5 30 qm set "$1" --onboot 1 </dev/null >/dev/null 2>&1 && rm -f "$2" || true' _ "$VMID" "$ONBOOT_MARK" 7>&- 8>&- 9>&- </dev/null >/dev/null 2>&1; then
        qm set "$VMID" --onboot 1 >/dev/null 2>&1 && rm -f "$ONBOOT_MARK" || true
      fi
    fi
` : `    # Autostart comes back only if the hibernate turned it off.
    if [ -e "$ONBOOT_MARK" ]; then
      qm set "$VMID" --onboot 1 >/dev/null 2>&1 && rm -f "$ONBOOT_MARK" || true
    fi
`}${coldStart ? `    rm -f "${COLD_MARK_SHELL}" 2>/dev/null || true
` : ""}    ;;
  running/running/none)
    WOKE_REASON=already
    ;;
  stopped/*/none)
    TO=cold
    finish false cold cold
    ;;
  *)
    finish false unexpected_state unknown
    ;;
esac
mark resume "$STEP"
${hostIngress ? `# Running now: the proxy stops answering for it as asleep and forwards again.
ingress_unmark
` : ""}# From here the computer is running. A failed fixup leaves it running and says what failed.
# One guest exec over the guest agent socket: set the clock from this host, kill the tunnel hard, restart it.
# After a restore the agent may need a few seconds to answer; the helper retries until AGENT_WAIT runs out.
STEP="$(now_ms)"
${classic ? `# Classic uses a host Caddy route, so only correct the frozen guest clock.
for _ in $(seq 1 "$AGENT_WAIT"); do
  if run_vmid_bound_guest_exec /bin/date -u -s "@$(date +%s)" </dev/null >/dev/null 2>&1; then
    phase_mark guest_fixup "$STEP"
    if [ -e "$ONBOOT_MARK" ]; then
      qm set "$VMID" --onboot 1 >/dev/null && rm -f "$ONBOOT_MARK" || finish false onboot_failed awake
    fi
    rm -f "$CLASSIC_SLEEP_MARK" "$CLASSIC_SAVE_STAMP"
    VIA=qm; finish true "$WOKE_REASON" awake
  fi
  sleep 1
done
phase_mark guest_fixup "$STEP"
finish false guest_clock awake` : `ctl $((AGENT_WAIT + 45)) fixup "$VMID" "$AGENT_WAIT"
if [ "$WOKE_REASON" = restored ]; then phase_mark guest_fixup "$STEP"; fi
VIA="$CTL_VIA"
TRIES="$CTL_TRIES"
if [ -n "$CTL_STEPS" ]; then STEPS="\${STEPS:+$STEPS,}$CTL_STEPS"; fi
mark fixup "$STEP"
[ "$CTL_OK" = true ] || finish false "$CTL_REASON" awake
${hostIngress ? `ingress_undrain\n` : ""}${scopedSlot ? `phase_clock PHASE
if [ "$HAS_SAVED_STATE" = true ] && rm -- "$WAKE_SLOT" 2>/dev/null; then ${inlineSlot ? "INLINE_SLOT_HELD=0; " : ""}phase_mark slot_release "$PHASE"; fi
` : ""}finish true "$WOKE_REASON" awake`}`;
}

/**
 * Wake one computer. A paused one is resumed. A hibernated one is admitted
 * against host capacity exactly as the start action does, holding the host
 * lock across `qm start` until the computer is running, then started and given
 * back its autostart. An already running one only gets the fixups. A stopped
 * one with no saved state prints `to=cold, ok=false` so the caller falls back
 * to the normal start action.
 *
 * A nap is resumed with QMP `cont` (the CLI `qm resume` is the fallback). After
 * any wake ONE guest exec runs through the guest agent socket: set the clock
 * from this host (a guest cannot reach NTP and its clock froze), hard-kill the
 * tunnel and restart it. The caller then polls the public health check.
 * Prints one HIVRA_WAKE_RESULT line.
 */
export function buildWakeHostScript(input: WakeHostScriptInput): string {
  const tag = assertTarget(input.vmid, input.bindingTag);
  assertAdmission(input.admission);
  if (input.slotOperationId !== undefined && input.inlineSlotAdmission !== undefined) {
    throw new Error("Wake script cannot use both external and inline wake slot admission.");
  }
  const slot = input.slotOperationId === undefined ? null : `${WAKE_SLOT_DIR}/${operationWakeSlotKey(input.slotOperationId)}.slot`;
  const inlineSlot = input.inlineSlotAdmission !== undefined;
  const scopedSlot = slot !== null || inlineSlot;
  return `set -euo pipefail
VMID=${input.vmid}
EXPECTED_BINDING_TAG=${shellQuote(tag)}
# The host script itself arrives on stdin, so no command may read it.
qm() { command timeout -k 5 30 qm "$@" </dev/null; }
${receiptShell("wake", inlineSlot)}
${ctlShell(input.killStaleSockets === true, input.hostIngress === true)}
${input.fastConfigRead === true ? `${FAST_QM_SHELL}
` : ""}${stateShell(input.fastConfigRead === true, false, true)}
${wakeAdmissionShell(input.admission, input.fastConfigRead === true, input.batchQemuAdmission === true, input.fastAdmission === true)}
${input.hostIngress === true ? `${ingressShell()}
` : ""}${inlineSlot ? inlineSlotShell(input.inlineSlotAdmission!) : ""}install -d -m 0755 /run/lock
${inlineSlot ? `phase_clock PHASE
if ! acquire_inline_slot; then
  if [ "$INLINE_SLOT_WAITED" = 1 ]; then STEPS="\${STEPS:+$STEPS,}\"slot_waited\":1"; fi
  phase_mark slot_admission "$PHASE"
  finish false "capacity_\${INLINE_SLOT_REASON:-unavailable}" hibernated
fi
if [ "$INLINE_SLOT_WAITED" = 1 ]; then STEPS="\${STEPS:+$STEPS,}\"slot_waited\":1"; fi
phase_mark slot_admission "$PHASE"
` : ""}# The sleep script holds this lock while it works. A wake never runs beside it:
# it would see a computer that is about to be paused and report it awake. It
# waits a little, then says busy with what the host shows, and changes nothing.
exec 9>/run/lock/hivra-vm-${input.vmid}.lock
flock -x -w ${WAKE_LOCK_WAIT_SECONDS} 9 || { require_binding; observe; finish false busy "$OBS"; }
phase_clock PHASE
require_binding
phase_mark binding "$PHASE"
${slot ? `WAKE_SLOT=${shellQuote(slot)}
[ -f "$WAKE_SLOT" ] && [ ! -L "$WAKE_SLOT" ] || finish false wake_slot_lost
` : ""}${wakeBody(input.hostIngress === true, input.coldStart === true, false, Boolean(input.admission.overcommit), scopedSlot, inlineSlot, input.asyncOnboot === true)}
`;
}

// ---------------------------------------------------------------------------
// Drop the saved memory of a long sleeper
// ---------------------------------------------------------------------------

export const MEMORY_DROP_RESULT_PREFIX = "HIVRA_MEMORY_DROP_RESULT ";

/**
 * Drops the saved memory of one hibernated computer and keeps its disk. It acts
 * only on a computer that is off with saved memory, under the same per-computer
 * lock as sleep and wake, and it leaves a mark on the host first: the wake
 * script (cold start) boots a marked computer from its disk, and never an
 * unmarked one. A drop that changed nothing takes its mark away again.
 * Prints one HIVRA_MEMORY_DROP_RESULT line.
 */
export function buildMemoryDropHostScript(input: { vmid: number; bindingTag: string | null }): string {
  const tag = assertTarget(input.vmid, input.bindingTag);
  return `set -euo pipefail
VMID=${input.vmid}
EXPECTED_BINDING_TAG=${shellQuote(tag)}
# The host script itself arrives on stdin, so no command may read it.
qm() { command timeout -k 5 60 qm "$@" </dev/null; }
pvesm() { command timeout -k 5 60 pvesm "$@" </dev/null; }
ONBOOT_MARK_DIR=/var/lib/hivra-sleep
COLD_MARK="${COLD_MARK_SHELL}"
EMITTED=0
emit() {
  [ "$EMITTED" = 0 ] || return 0
  EMITTED=1
  printf '%s {"ok":%s,"vmid":%s,"reason":"%s"}\\n' ${MEMORY_DROP_RESULT_PREFIX.trim()} "$1" "$VMID" "$2"
}
finish() { emit "$1" "$2"; exit 0; }
trap 'emit false script_error' EXIT
read_saved() {
  CONFIG="$(qm config "$VMID" 2>/dev/null)" || return 1
  STATUS="$(qm status "$VMID" 2>/dev/null | awk '$1=="status:" {print $2; exit}')" || return 1
  LOCK="$(printf '%s\\n' "$CONFIG" | awk '$1=="lock:" {print $2; exit}')"
  VMSTATE="$(printf '%s\\n' "$CONFIG" | awk '$1=="vmstate:" {print $2; exit}')"
  [ -n "$STATUS" ]
}
install -d -m 0755 /run/lock
exec 9>/run/lock/hivra-vm-${input.vmid}.lock
flock -x -n 9 || finish false busy
read_saved || finish false unreachable
printf '%s\\n' "$CONFIG" | sed -n 's/^tags:[[:space:]]*//p' | tr ';' '\\n' | grep -Fx -- "$EXPECTED_BINDING_TAG" >/dev/null \\
  || finish false binding_mismatch
# Only a computer that is off with its memory saved. Anything else is left exactly as it is.
[ "$STATUS" = stopped ] && [ "$LOCK" = suspended ] && [ -n "$VMSTATE" ] || finish false not_hibernated
install -d -m 0700 "$ONBOOT_MARK_DIR" || finish false mark_failed
printf '%s\\n' "$EXPECTED_BINDING_TAG" >"$COLD_MARK" || finish false mark_failed
( ${hibernationDiscardBody().split("\n").join("\n  ")} ) >/dev/null 2>&1 || true
if ! read_saved; then finish false unreachable_after; fi
if [ "$LOCK" = suspended ] && [ -n "$VMSTATE" ]; then
  # Nothing changed: it still resumes from its saved memory, so it is not marked.
  rm -f "$COLD_MARK"
  finish false drop_failed
fi
# The lock or the saved memory is gone, so the next wake boots it from disk. The mark stays either way.
if [ -n "$VMSTATE" ] || [ "$LOCK" = suspended ]; then finish false drop_partial; fi
finish true dropped
`;
}

export interface MemoryDropReceipt {
  ok: boolean;
  vmid: number;
  reason: string;
}

/** Strict read of the drop script's one receipt line. Anything else is null, and null counts as a failure. */
export function parseMemoryDropReceipt(stdout: string, expectedVmid?: number): MemoryDropReceipt | null {
  const row = readReceiptLine(stdout, MEMORY_DROP_RESULT_PREFIX);
  if (!row) return null;
  if (typeof row.ok !== "boolean" || !Number.isSafeInteger(row.vmid)
      || (expectedVmid !== undefined && row.vmid !== expectedVmid)
      || typeof row.reason !== "string" || !REASON.test(row.reason)) return null;
  if (row.ok && row.reason !== "dropped") return null;
  return { ok: row.ok, vmid: row.vmid as number, reason: row.reason };
}

// ---------------------------------------------------------------------------
// Receipt parsers
// ---------------------------------------------------------------------------

const OBSERVED_STATES: readonly string[] = ["awake", "napping", "hibernated", "cold", "unknown"];
const REASON = /^[a-z_]{1,40}$/;
const STEP_NAME = /^[a-z_]{1,24}$/;
const MS_MAX = 24 * 60 * 60 * 1000;

interface ReceiptBase {
  ok: boolean;
  vmid: number;
  from: ObservedSleepState;
  to: ObservedSleepState;
  reason: string;
  ms: number;
  /** Step timings in milliseconds. */
  steps: Record<string, number>;
}

export interface SleepReceipt extends ReceiptBase {
  tier: SleepScriptTier;
  /** The idle probe's answer from inside the script, or null when it did not run. */
  probe: IdleProbe | null;
}

export interface WakeReceipt extends ReceiptBase {
  /** How the guest fixup ran: over the guest agent socket, through `qm guest exec`, or not at all. */
  via: "socket" | "qm" | "none";
  /** How many times the guest agent socket was tried. */
  tries: number;
}

function readReceiptLine(stdout: string, prefix: string): Record<string, unknown> | null {
  if (typeof stdout !== "string") return null;
  const lines = stdout.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) return null;
  let value: unknown;
  try { value = JSON.parse(lines[0].slice(prefix.length)); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readReceiptBase(row: Record<string, unknown>, expectedVmid?: number): ReceiptBase | null {
  const steps = row.steps;
  if (typeof row.ok !== "boolean"
      || !Number.isSafeInteger(row.vmid) || (row.vmid as number) < MIN_VMID
      || (expectedVmid !== undefined && row.vmid !== expectedVmid)
      || typeof row.from !== "string" || !OBSERVED_STATES.includes(row.from)
      || typeof row.to !== "string" || !OBSERVED_STATES.includes(row.to)
      || typeof row.reason !== "string" || !REASON.test(row.reason)
      || !Number.isInteger(row.ms) || (row.ms as number) < 0 || (row.ms as number) > MS_MAX
      || !steps || typeof steps !== "object" || Array.isArray(steps)) return null;
  const entries = Object.entries(steps as Record<string, unknown>);
  if (entries.length > 24) return null;
  const timings: Record<string, number> = {};
  for (const [name, value] of entries) {
    if (!STEP_NAME.test(name) || !Number.isInteger(value) || (value as number) < 0 || (value as number) > MS_MAX) return null;
    timings[name] = value as number;
  }
  return {
    ok: row.ok,
    vmid: row.vmid as number,
    from: row.from as ObservedSleepState,
    to: row.to as ObservedSleepState,
    reason: row.reason,
    ms: row.ms as number,
    steps: timings,
  };
}

/** Strict read of the sleep script's one receipt line. Anything else is null, and null counts as a failure. */
export function parseSleepReceipt(stdout: string, expectedVmid?: number): SleepReceipt | null {
  const row = readReceiptLine(stdout, SLEEP_RESULT_PREFIX);
  if (!row) return null;
  const base = readReceiptBase(row, expectedVmid);
  if (!base || (row.tier !== "nap" && row.tier !== "hibernate")) return null;
  let probe: IdleProbe | null = null;
  if (row.probe !== null) {
    // A failed run keeps its receipt even when the guest's probe was malformed; a success needs a valid one.
    probe = validateIdleProbe(row.probe);
    if (!probe && base.ok) return null;
  }
  // A nap is only a success with the probe that justified it in hand.
  if (base.ok && row.tier === "nap" && !probe) return null;
  // A success must end where its tier says.
  if (base.ok && base.to !== (row.tier === "nap" ? "napping" : "hibernated")) return null;
  return { ...base, tier: row.tier, probe };
}

/** Strict read of the wake script's one receipt line. Anything else is null, and null counts as a failure. */
export function parseWakeReceipt(stdout: string, expectedVmid?: number): WakeReceipt | null {
  const row = readReceiptLine(stdout, WAKE_RESULT_PREFIX);
  if (!row) return null;
  const base = readReceiptBase(row, expectedVmid);
  if (!base) return null;
  // A success is an awake computer.
  if (base.ok && base.to !== "awake") return null;
  // Older receipts carry neither field.
  const via = row.via === undefined ? "none" : row.via;
  if (via !== "socket" && via !== "qm" && via !== "none") return null;
  const tries = row.tries === undefined ? 0 : row.tries;
  if (!Number.isInteger(tries) || (tries as number) < 0 || (tries as number) > 100_000) return null;
  // A success went through a fixup, so it says how.
  if (base.ok && base.reason !== "cold" && via === "none" && row.via !== undefined) return null;
  return { ...base, via, tries: tries as number };
}

// Classic VMs predate Hivra binding tags. Bind the same shared power bodies
// to Classic's existing VM name, IP, public wake route and Docker runtime.
export function buildClassicHolderPowerScript(input: {
  id: string; vmid: number; privateIpv4: string; gatewayHost: string;
  sitesDirectory: string; generation: number; action: "nap" | "hibernate" | "wake"; admission: WakeAdmission;
}): string {
  const ownerCheck = buildProxmoxVmOwnedByInstanceCheck(input.vmid, input.id);
  if (!isSafeGatewayHostname(input.gatewayHost) || !isIPv4(input.privateIpv4)
    || !Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error("Invalid Classic VM target");
  assertAdmission(input.admission);
  if (!["nap", "hibernate", "wake"].includes(input.action)) throw new Error("Invalid Classic VM action");
  const wake = input.action === "wake";
  const site = input.sitesDirectory + "/" + input.gatewayHost + ".caddy";
  return `set -euo pipefail
VMID=${input.vmid}
TIER=${input.action}
qm() { command timeout -k 5 30 qm "$@" </dev/null; }
${buildVmidBoundGuestExecPrelude()}
${receiptShell(wake ? "wake" : "sleep")}
${ctlShell()}
${stateShell(false, true)}
${ownerCheck}
${INTERRUPTED_SAVE_SHELL}
${wake ? wakeAdmissionShell(input.admission, false) : ""}
install -d -m 0755 /run/lock
exec 9>/run/lock/hivra-vm-$VMID.lock
flock -x -w 15 9 || finish false busy
hermes_vm_owned_by_instance || finish false binding_mismatch
CONFIG="$(qm config "$VMID")" || finish false unreachable
if grep -Eq '^tags:.*hivra-bind-' <<<"$CONFIG"; then finish false binding_mismatch; fi
ip="$(sed -nE '/^ipconfig0:/s#.*[ ,]ip=([0-9.]+)/.*#\\1#p' <<<"$CONFIG")"
[ "$ip" = ${shellQuote(input.privateIpv4)} ] || finish false binding_mismatch
CONFIG_FRESH=1
# Reject delayed deliveries from an earlier DB claim under the same VM lock.
install -d -m 0700 "$ONBOOT_MARK_DIR" || finish false fence_failed
fence="$ONBOOT_MARK_DIR/classic-${input.id}.generation"
if [ -e "$fence" ]; then
  prior="$(cat "$fence")"
  [[ "$prior" =~ ^[0-9]+$ ]] && (( prior < ${input.generation} )) || finish false superseded
fi
printf '%s' ${input.generation} > "$fence.tmp" && mv "$fence.tmp" "$fence" || finish false fence_failed
ONBOOT_MARK="$ONBOOT_MARK_DIR/classic-onboot-${input.id}"
CLASSIC_SLEEP_MARK="$ONBOOT_MARK_DIR/classic-own-${input.id}"
CLASSIC_SAVE_STAMP="$ONBOOT_MARK_DIR/classic-save-${input.id}"
${wake ? wakeBody(false, false, true) : `# A grandfathered VM without the browser door back in must stay awake.
read_state || finish false state_unreadable
FROM="$(tier_of)"
[ "$FROM" = ${input.action === "nap" ? "awake" : "napping"} ] || finish false state_changed "$FROM"
${input.action === "hibernate" ? 'test -f "$CLASSIC_SLEEP_MARK" || finish false sleep_not_owned "$FROM"' : ""}
site=${shellQuote(site)}
awk -v id=${shellQuote(input.id)} '$1=="redir" && $3=="302" {
  n=split($2,parts,"/"); if (n==5 && parts[1]=="https:" && parts[3]!="" && parts[4]=="wake" && parts[5]==id) found=1
} END {exit !found}' "$site" && systemctl is-active --quiet caddy && test -r ${shellQuote(input.admission.provisionerDirectory + "/hivra-host-capacity-admission")} || finish false wake_unavailable "$FROM"
probe_or_finish() {
  qga_lock || finish false probe_failed "$FROM"
  answer="$(run_vmid_bound_guest_exec /bin/bash -c ${shellQuote(buildClassicHolderIdleProbe(input.id))} </dev/null)" || finish false activity_unconfirmed "$FROM"
  qga_unlock
  [ "$answer" = CLASSIC_IDLE ] || finish false activity_unconfirmed "$FROM"
  : > "$CLASSIC_SLEEP_MARK" || finish false fence_failed awake
  PROBE_JSON='{"classic_idle":true}'
}
${input.action === "nap" ? napBody() : hibernateBody(false, false, true)}`}
`;
}

export function parseClassicHolderSleep(stdout: string, vmid: number, tier: SleepScriptTier) {
  const row = readReceiptLine(stdout, SLEEP_RESULT_PREFIX);
  if (!row || row.tier !== tier) return null;
  const receipt = readReceiptBase(row, vmid);
  if (!receipt || !receipt.ok) return receipt;
  const idle = row.probe as { classic_idle?: unknown } | null;
  if (tier === "nap" && (receipt.reason !== "napped" || idle?.classic_idle !== true || receipt.from !== "awake" || receipt.to !== "napping")) return null;
  if (tier === "hibernate" && (receipt.reason !== "hibernated" || receipt.from !== "napping" || receipt.to !== "hibernated")) return null;
  return receipt;
}
