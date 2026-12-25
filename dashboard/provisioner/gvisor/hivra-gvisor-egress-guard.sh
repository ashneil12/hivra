#!/usr/bin/env bash
# hivra-gvisor-egress-guard.sh: host-enforced private-range and cloud-metadata
# egress boundary for Hivra gVisor sandboxes.
#
# Why on the host: every Hivra gVisor sandbox bridge uses the deterministic
# interface prefix `hgv-` (`hgv-<11 hex>`). Enforcing drop rules at rule #1 of
# the Linux host's netfilter chains prevents compromised guest code from
# reaching cloud metadata services (169.254.169.254, fd00:ec2::254), RFC1918
# LANs, sibling Docker bridges, RFC 6598 CGNAT / Tailscale MagicDNS, or
# host-local services, while preserving public internet egress and legitimate
# upstream DNS.
#
# Usage:
#   hivra-gvisor-egress-guard.sh --apply   install/refresh rules fail-closed
#   hivra-gvisor-egress-guard.sh --check   exit 1 if any rule or order drifted
#
# Environment overrides (tests): IPTABLES_BIN, IP6TABLES_BIN, EGRESS_GUARD_LOCK,
# EGRESS_GUARD_ENABLE_IPV6 (auto|1|0). Bash 3.2 compatible.

set -euo pipefail
export LC_ALL=C

IPTABLES_BIN="${IPTABLES_BIN:-iptables}"
IP6TABLES_BIN="${IP6TABLES_BIN:-ip6tables}"
EGRESS_GUARD_LOCK="${EGRESS_GUARD_LOCK:-/run/lock/hivra-gvisor-egress-guard.lock}"
EGRESS_GUARD_ENABLE_IPV6="${EGRESS_GUARD_ENABLE_IPV6:-auto}"

BRIDGE_PATTERN="hgv-+"
CHAIN_EGRESS_V4="HIVRA-GVISOR-EGRESS"
CHAIN_INPUT_V4="HIVRA-GVISOR-INPUT"
CHAIN_EGRESS_V6="HIVRA-GVISOR-EGRESS6"
CHAIN_INPUT_V6="HIVRA-GVISOR-INPUT6"

TAILNET_MAGIC_DNS_CIDR="$(printf '%d.%d.%d.%d/32' 100 100 100 100)"
CGNAT_CIDR="$(printf '%d.%d.%d.%d/10' 100 64 0 0)"

# Dropped BEFORE port-53 DNS return (cloud IMDS, Tailscale MagicDNS, and
# non-DNS-routable ranges that must never be reached even on port 53).
PRE_DNS_BLOCKED_V4_CIDRS=(
  "169.254.169.254/32"
  "$TAILNET_MAGIC_DNS_CIDR"
  "0.0.0.0/8"
  "127.0.0.0/8"
  "224.0.0.0/4"
  "240.0.0.0/4"
)

# Dropped AFTER port-53 DNS return so legitimate VPC/LAN upstream DNS servers
# (RFC1918 or link-local resolvers) continue resolving while all other traffic
# to private/link-local/CGNAT/reserved ranges is blocked.
POST_DNS_BLOCKED_V4_CIDRS=(
  "10.0.0.0/8"
  "$CGNAT_CIDR"
  "169.254.0.0/16"
  "172.16.0.0/12"
  "192.0.0.0/24"
  "192.168.0.0/16"
  "198.18.0.0/15"
)

PRE_DNS_BLOCKED_V6_CIDRS=(
  "fd00:ec2::254/128"
  "64:ff9b::a9fe:a9fe/128"
  "64:ff9b::6464:6464/128"
  "::/128"
  "::1/128"
  "::/96"
  "::ffff:0:0/96"
  "::ffff:0:0:0/96"
  "100::/64"
  "2001::/32"
  "2002::/16"
  "ff00::/8"
)

POST_DNS_BLOCKED_V6_CIDRS=(
  "64:ff9b::/104"
  "64:ff9b::a00:0/104"
  "64:ff9b::6440:0/106"
  "64:ff9b::7f00:0/104"
  "64:ff9b::a9fe:0/112"
  "64:ff9b::ac10:0/108"
  "64:ff9b::c000:0/120"
  "64:ff9b::c0a8:0/112"
  "64:ff9b::c612:0/111"
  "64:ff9b::e000:0/100"
  "64:ff9b::f000:0/100"
  "64:ff9b:1::/48"
  "fc00::/7"
  "fe80::/10"
  "fec0::/10"
)

MODE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --apply) MODE="apply" ;;
    --check) MODE="check" ;;
    *)
      printf 'hivra-gvisor-egress-guard: unknown argument: %s\n' "$1" >&2
      exit 2
      ;;
  esac
  shift
done
[ -n "$MODE" ] || { printf 'Usage: %s [--apply|--check]\n' "$0" >&2; exit 2; }

ipv6_enabled() {
  case "$EGRESS_GUARD_ENABLE_IPV6" in
    1) return 0 ;;
    0) return 1 ;;
    auto)
      [ -f /proc/net/if_inet6 ] \
        && command -v "$IP6TABLES_BIN" >/dev/null 2>&1 \
        && "$IP6TABLES_BIN" -w -L INPUT >/dev/null 2>&1
      ;;
    *)
      printf 'hivra-gvisor-egress-guard: invalid EGRESS_GUARD_ENABLE_IPV6=%s\n' "$EGRESS_GUARD_ENABLE_IPV6" >&2
      exit 2
      ;;
  esac
}

v6_forward_parent() {
  if "$IP6TABLES_BIN" -w -L DOCKER-USER >/dev/null 2>&1; then
    printf 'DOCKER-USER'
  else
    printf 'FORWARD'
  fi
}

with_lock() {
  local mode="${1:-exclusive}"
  if command -v flock >/dev/null 2>&1; then
    mkdir -p "$(dirname "$EGRESS_GUARD_LOCK")"
    exec 9>>"$EGRESS_GUARD_LOCK"
    if [ "$mode" = "shared" ]; then
      flock -s -w 30 9
    else
      flock -w 30 9
    fi
  fi
}

first_rule_line() {
  awk '/^-A / { if (!seen) { print; seen = 1 } }' <<< "$1"
}

last_rule_line() {
  awk '/^-A / { line = $0; seen = 1 } END { if (seen) print line }' <<< "$1"
}

rule_line_num() {
  local rules="$1" pattern="$2"
  { grep -E '^-A ' <<< "$rules" || true; } | { grep -nE -- "$pattern" || true; } | awk -F: 'NR==1 { print $1 }'
}

matches_rule() {
  grep -E -- "$2" >/dev/null <<< "$1"
}

cidr_match_pattern() {
  local chain="$1" cidr="$2"
  if [ "$cidr" = "::ffff:0:0/96" ]; then
    printf '^-A %s -d ::ffff:(0:0|0\\.0\\.0\\.0)/96 -j DROP$' "$chain"
  else
    local escaped
    escaped="$(printf '%s' "$cidr" | sed 's/[.[\*^$()+?{|]/\\&/g')"
    printf '^-A %s -d %s -j DROP$' "$chain" "$escaped"
  fi
}

check_v4() {
  local docker_user input_rules egress_rules h_input_rules
  local dns_udp_line dns_tcp_line line cidr return_line

  docker_user="$("$IPTABLES_BIN" -w -S DOCKER-USER 2>/dev/null || true)"
  [ "$(first_rule_line "$docker_user")" = "-A DOCKER-USER -i ${BRIDGE_PATTERN} -j ${CHAIN_EGRESS_V4}" ] || return 1

  input_rules="$("$IPTABLES_BIN" -w -S INPUT 2>/dev/null || true)"
  [ "$(first_rule_line "$input_rules")" = "-A INPUT -i ${BRIDGE_PATTERN} -j ${CHAIN_INPUT_V4}" ] || return 1

  egress_rules="$("$IPTABLES_BIN" -w -S "$CHAIN_EGRESS_V4" 2>/dev/null || true)"
  [ -n "$egress_rules" ] || return 1
  matches_rule "$(first_rule_line "$egress_rules")" "^-A ${CHAIN_EGRESS_V4} -m conntrack --ctstate (RELATED,ESTABLISHED|ESTABLISHED,RELATED) -j RETURN\$" || return 1
  [ "$(last_rule_line "$egress_rules")" = "-A ${CHAIN_EGRESS_V4} -j RETURN" ] || return 1
  return_line="$(rule_line_num "$egress_rules" "^-A ${CHAIN_EGRESS_V4} -j RETURN\$")"
  [ -n "$return_line" ] || return 1

  dns_udp_line="$(rule_line_num "$egress_rules" "^-A ${CHAIN_EGRESS_V4} -p udp (-m udp )?--dport 53 -j RETURN\$")"
  dns_tcp_line="$(rule_line_num "$egress_rules" "^-A ${CHAIN_EGRESS_V4} -p tcp (-m tcp )?--dport 53 -j RETURN\$")"
  [ -n "$dns_udp_line" ] && [ -n "$dns_tcp_line" ] || return 1

  for cidr in "${PRE_DNS_BLOCKED_V4_CIDRS[@]}"; do
    line="$(rule_line_num "$egress_rules" "$(cidr_match_pattern "$CHAIN_EGRESS_V4" "$cidr")")"
    [ -n "$line" ] && [ "$line" -lt "$dns_udp_line" ] && [ "$line" -lt "$dns_tcp_line" ] || return 1
  done
  for cidr in "${POST_DNS_BLOCKED_V4_CIDRS[@]}"; do
    line="$(rule_line_num "$egress_rules" "$(cidr_match_pattern "$CHAIN_EGRESS_V4" "$cidr")")"
    [ -n "$line" ] && [ "$line" -lt "$return_line" ] || return 1
  done

  h_input_rules="$("$IPTABLES_BIN" -w -S "$CHAIN_INPUT_V4" 2>/dev/null || true)"
  [ -n "$h_input_rules" ] || return 1
  matches_rule "$(first_rule_line "$h_input_rules")" "^-A ${CHAIN_INPUT_V4} -m conntrack --ctstate (RELATED,ESTABLISHED|ESTABLISHED,RELATED) -j ACCEPT\$" || return 1
  [ "$(last_rule_line "$h_input_rules")" = "-A ${CHAIN_INPUT_V4} -j DROP" ] || return 1
  matches_rule "$h_input_rules" "^-A ${CHAIN_INPUT_V4} -p udp (-m udp )?--dport 53 -j ACCEPT\$" || return 1
  matches_rule "$h_input_rules" "^-A ${CHAIN_INPUT_V4} -p tcp (-m tcp )?--dport 53 -j ACCEPT\$" || return 1
}

check_v6() {
  local parent parent_rules input_rules egress_rules h_input_rules
  local dns_udp_line dns_tcp_line line cidr return_line

  parent="$(v6_forward_parent)"
  parent_rules="$("$IP6TABLES_BIN" -w -S "$parent" 2>/dev/null || true)"
  [ "$(first_rule_line "$parent_rules")" = "-A ${parent} -i ${BRIDGE_PATTERN} -j ${CHAIN_EGRESS_V6}" ] || return 1

  input_rules="$("$IP6TABLES_BIN" -w -S INPUT 2>/dev/null || true)"
  [ "$(first_rule_line "$input_rules")" = "-A INPUT -i ${BRIDGE_PATTERN} -j ${CHAIN_INPUT_V6}" ] || return 1

  egress_rules="$("$IP6TABLES_BIN" -w -S "$CHAIN_EGRESS_V6" 2>/dev/null || true)"
  [ -n "$egress_rules" ] || return 1
  matches_rule "$(first_rule_line "$egress_rules")" "^-A ${CHAIN_EGRESS_V6} -m conntrack --ctstate (RELATED,ESTABLISHED|ESTABLISHED,RELATED) -j RETURN\$" || return 1
  [ "$(last_rule_line "$egress_rules")" = "-A ${CHAIN_EGRESS_V6} -j RETURN" ] || return 1
  return_line="$(rule_line_num "$egress_rules" "^-A ${CHAIN_EGRESS_V6} -j RETURN\$")"
  [ -n "$return_line" ] || return 1

  dns_udp_line="$(rule_line_num "$egress_rules" "^-A ${CHAIN_EGRESS_V6} -p udp (-m udp )?--dport 53 -j RETURN\$")"
  dns_tcp_line="$(rule_line_num "$egress_rules" "^-A ${CHAIN_EGRESS_V6} -p tcp (-m tcp )?--dport 53 -j RETURN\$")"
  [ -n "$dns_udp_line" ] && [ -n "$dns_tcp_line" ] || return 1

  for cidr in "${PRE_DNS_BLOCKED_V6_CIDRS[@]}"; do
    line="$(rule_line_num "$egress_rules" "$(cidr_match_pattern "$CHAIN_EGRESS_V6" "$cidr")")"
    [ -n "$line" ] && [ "$line" -lt "$dns_udp_line" ] && [ "$line" -lt "$dns_tcp_line" ] || return 1
  done
  for cidr in "${POST_DNS_BLOCKED_V6_CIDRS[@]}"; do
    line="$(rule_line_num "$egress_rules" "$(cidr_match_pattern "$CHAIN_EGRESS_V6" "$cidr")")"
    [ -n "$line" ] && [ "$line" -lt "$return_line" ] || return 1
  done

  h_input_rules="$("$IP6TABLES_BIN" -w -S "$CHAIN_INPUT_V6" 2>/dev/null || true)"
  [ -n "$h_input_rules" ] || return 1
  matches_rule "$(first_rule_line "$h_input_rules")" "^-A ${CHAIN_INPUT_V6} -m conntrack --ctstate (RELATED,ESTABLISHED|ESTABLISHED,RELATED) -j ACCEPT\$" || return 1
  [ "$(last_rule_line "$h_input_rules")" = "-A ${CHAIN_INPUT_V6} -j DROP" ] || return 1
  matches_rule "$h_input_rules" "^-A ${CHAIN_INPUT_V6} -p ipv6-icmp (-m icmp6 )?--icmpv6-type (135|neighbour-solicitation) -j ACCEPT\$" || return 1
  matches_rule "$h_input_rules" "^-A ${CHAIN_INPUT_V6} -p ipv6-icmp (-m icmp6 )?--icmpv6-type (136|neighbour-advertisement) -j ACCEPT\$" || return 1
  matches_rule "$h_input_rules" "^-A ${CHAIN_INPUT_V6} -p ipv6-icmp (-m icmp6 )?--icmpv6-type (133|router-solicitation) -j ACCEPT\$" || return 1
  matches_rule "$h_input_rules" "^-A ${CHAIN_INPUT_V6} -p udp (-m udp )?--dport 53 -j ACCEPT\$" || return 1
  matches_rule "$h_input_rules" "^-A ${CHAIN_INPUT_V6} -p tcp (-m tcp )?--dport 53 -j ACCEPT\$" || return 1
}

check_all() {
  check_v4 || return 1
  if ipv6_enabled; then
    check_v6 || return 1
  fi
  return 0
}

# Pin the jump at rule #1 without any fail-open gap, then prune any stale
# lower duplicate jumps by rule number from bottom to top.
ensure_jump_top() {
  local bin="$1" parent="$2" chain="$3"
  local rules expected line_nums num
  expected="-A ${parent} -i ${BRIDGE_PATTERN} -j ${chain}"
  rules="$("$bin" -w -S "$parent" 2>/dev/null || true)"
  if [ "$(first_rule_line "$rules")" != "$expected" ]; then
    "$bin" -w -I "$parent" 1 -i "$BRIDGE_PATTERN" -j "$chain"
    rules="$("$bin" -w -S "$parent" 2>/dev/null || true)"
  fi
  line_nums="$({ grep -E '^-A ' <<< "$rules" || true; } | { grep -nFx -- "$expected" || true; } | cut -d: -f1 | awk 'NR>1' | sort -rn)"
  for num in $line_nums; do
    "$bin" -w -D "$parent" "$num"
  done
}

# Begin rebuilding a user chain fail-closed: insert a temporary DROP barrier at
# rule #1 and clear rules 2..N so live traffic never sees an empty chain.
begin_fail_closed_rebuild() {
  local bin="$1" chain="$2"
  local count n
  "$bin" -w -N "$chain" 2>/dev/null || true
  "$bin" -w -I "$chain" 1 -j DROP
  count="$("$bin" -w -S "$chain" | grep -cE '^-A ' || true)"
  n="$count"
  while [ "$n" -gt 1 ]; do
    "$bin" -w -D "$chain" "$n"
    n=$((n - 1))
  done
}

finish_fail_closed_rebuild() {
  local bin="$1" chain="$2"
  "$bin" -w -D "$chain" 1
}

apply_v4() {
  "$IPTABLES_BIN" -w -L DOCKER-USER >/dev/null 2>&1

  begin_fail_closed_rebuild "$IPTABLES_BIN" "$CHAIN_EGRESS_V4"
  "$IPTABLES_BIN" -w -A "$CHAIN_EGRESS_V4" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
  local cidr
  for cidr in "${PRE_DNS_BLOCKED_V4_CIDRS[@]}"; do
    "$IPTABLES_BIN" -w -A "$CHAIN_EGRESS_V4" -d "$cidr" -j DROP
  done
  "$IPTABLES_BIN" -w -A "$CHAIN_EGRESS_V4" -p udp --dport 53 -j RETURN
  "$IPTABLES_BIN" -w -A "$CHAIN_EGRESS_V4" -p tcp --dport 53 -j RETURN
  for cidr in "${POST_DNS_BLOCKED_V4_CIDRS[@]}"; do
    "$IPTABLES_BIN" -w -A "$CHAIN_EGRESS_V4" -d "$cidr" -j DROP
  done
  "$IPTABLES_BIN" -w -A "$CHAIN_EGRESS_V4" -j RETURN
  finish_fail_closed_rebuild "$IPTABLES_BIN" "$CHAIN_EGRESS_V4"
  ensure_jump_top "$IPTABLES_BIN" "DOCKER-USER" "$CHAIN_EGRESS_V4"

  begin_fail_closed_rebuild "$IPTABLES_BIN" "$CHAIN_INPUT_V4"
  "$IPTABLES_BIN" -w -A "$CHAIN_INPUT_V4" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  "$IPTABLES_BIN" -w -A "$CHAIN_INPUT_V4" -p udp --dport 53 -j ACCEPT
  "$IPTABLES_BIN" -w -A "$CHAIN_INPUT_V4" -p tcp --dport 53 -j ACCEPT
  "$IPTABLES_BIN" -w -A "$CHAIN_INPUT_V4" -j DROP
  finish_fail_closed_rebuild "$IPTABLES_BIN" "$CHAIN_INPUT_V4"
  ensure_jump_top "$IPTABLES_BIN" "INPUT" "$CHAIN_INPUT_V4"
}

apply_v6() {
  local parent cidr
  parent="$(v6_forward_parent)"

  begin_fail_closed_rebuild "$IP6TABLES_BIN" "$CHAIN_EGRESS_V6"
  "$IP6TABLES_BIN" -w -A "$CHAIN_EGRESS_V6" -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
  for cidr in "${PRE_DNS_BLOCKED_V6_CIDRS[@]}"; do
    "$IP6TABLES_BIN" -w -A "$CHAIN_EGRESS_V6" -d "$cidr" -j DROP
  done
  "$IP6TABLES_BIN" -w -A "$CHAIN_EGRESS_V6" -p udp --dport 53 -j RETURN
  "$IP6TABLES_BIN" -w -A "$CHAIN_EGRESS_V6" -p tcp --dport 53 -j RETURN
  for cidr in "${POST_DNS_BLOCKED_V6_CIDRS[@]}"; do
    "$IP6TABLES_BIN" -w -A "$CHAIN_EGRESS_V6" -d "$cidr" -j DROP
  done
  "$IP6TABLES_BIN" -w -A "$CHAIN_EGRESS_V6" -j RETURN
  finish_fail_closed_rebuild "$IP6TABLES_BIN" "$CHAIN_EGRESS_V6"
  ensure_jump_top "$IP6TABLES_BIN" "$parent" "$CHAIN_EGRESS_V6"

  begin_fail_closed_rebuild "$IP6TABLES_BIN" "$CHAIN_INPUT_V6"
  "$IP6TABLES_BIN" -w -A "$CHAIN_INPUT_V6" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  "$IP6TABLES_BIN" -w -A "$CHAIN_INPUT_V6" -p ipv6-icmp --icmpv6-type 135 -j ACCEPT
  "$IP6TABLES_BIN" -w -A "$CHAIN_INPUT_V6" -p ipv6-icmp --icmpv6-type 136 -j ACCEPT
  "$IP6TABLES_BIN" -w -A "$CHAIN_INPUT_V6" -p ipv6-icmp --icmpv6-type 133 -j ACCEPT
  "$IP6TABLES_BIN" -w -A "$CHAIN_INPUT_V6" -p udp --dport 53 -j ACCEPT
  "$IP6TABLES_BIN" -w -A "$CHAIN_INPUT_V6" -p tcp --dport 53 -j ACCEPT
  "$IP6TABLES_BIN" -w -A "$CHAIN_INPUT_V6" -j DROP
  finish_fail_closed_rebuild "$IP6TABLES_BIN" "$CHAIN_INPUT_V6"
  ensure_jump_top "$IP6TABLES_BIN" "INPUT" "$CHAIN_INPUT_V6"
}

case "$MODE" in
  check)
    with_lock shared
    check_all
    ;;
  apply)
    with_lock exclusive
    if ! check_all; then
      apply_v4
      if ipv6_enabled; then
        apply_v6
      fi
      check_all
    fi
    ;;
esac
