#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

prepare_stage="host-eligibility"
tmp_bundle=""
tmp_adapter=""
tmp_xfs_workspace=""
tmp_storage_probe=""
tmp_egress_guard=""
tmp_dir=""
sidecar_stage=""
sidecar_previous=""
cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ -n "$sidecar_previous" ] && [ -d "$sidecar_previous" ] && [ ! -e /usr/local/bin/gvisor-bin ]; then
    mv "$sidecar_previous" /usr/local/bin/gvisor-bin || true
  fi
  if [ -n "$tmp_bundle" ]; then rm -f -- "$tmp_bundle"; fi
  if [ -n "$tmp_adapter" ]; then rm -f -- "$tmp_adapter"; fi
  if [ -n "$tmp_xfs_workspace" ]; then rm -f -- "$tmp_xfs_workspace"; fi
  if [ -n "$tmp_storage_probe" ]; then rm -f -- "$tmp_storage_probe"; fi
  if [ -n "$tmp_egress_guard" ]; then rm -f -- "$tmp_egress_guard"; fi
  if [ -n "$tmp_dir" ]; then rm -rf -- "$tmp_dir"; fi
  if [ -n "$sidecar_stage" ] && [ -d "$sidecar_stage" ]; then rm -rf -- "$sidecar_stage"; fi
  if [ "$status" -ne 0 ]; then
    printf 'HIVRA_GVISOR_PREPARE_FAILED_V1 %s\n' "$prepare_stage" >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

[ "$(id -u)" -eq 0 ]
[ "$(uname -s)" = Linux ]
[ "$(uname -m)" = x86_64 ]
[ -r /etc/os-release ]
grep -Eq '^ID=ubuntu$' /etc/os-release
grep -Eq '^VERSION_ID="?(22\.04|24\.04)"?$' /etc/os-release

BUNDLE_URL="${HIVRA_GVISOR_BUNDLE_URL:?Pinned gVisor bundle URL is required}"
BUNDLE_SHA256="${HIVRA_GVISOR_BUNDLE_SHA256:?Pinned gVisor bundle SHA-256 is required}"
ADAPTER_SOURCE="${HIVRA_GVISOR_ADAPTER_SOURCE:?Adapter source is required}"
ADAPTER_SHA256="${HIVRA_GVISOR_ADAPTER_SHA256:?Adapter SHA-256 is required}"
XFS_WORKSPACE_SOURCE="${HIVRA_GVISOR_XFS_WORKSPACE_SOURCE:?XFS workspace source is required}"
XFS_WORKSPACE_SHA256="${HIVRA_GVISOR_XFS_WORKSPACE_SHA256:?XFS workspace SHA-256 is required}"
STORAGE_PROBE_SOURCE="${HIVRA_GVISOR_STORAGE_PROBE_SOURCE:?Storage probe source is required}"
STORAGE_PROBE_SHA256="${HIVRA_GVISOR_STORAGE_PROBE_SHA256:?Storage probe SHA-256 is required}"
EGRESS_GUARD_SOURCE="${HIVRA_GVISOR_EGRESS_GUARD_SOURCE:?Egress guard source is required}"
EGRESS_GUARD_SHA256="${HIVRA_GVISOR_EGRESS_GUARD_SHA256:?Egress guard SHA-256 is required}"
# Hivra's own earlier adapter releases this one may replace (space-separated
# SHA-256 digests); their sandboxes move to this adapter through Update.
PREVIOUS_ADAPTER_SHA256S="${HIVRA_GVISOR_PREVIOUS_ADAPTER_SHA256S:-}"
[ "$BUNDLE_URL" = 'https://github.com/google/gvisor/releases/download/release-20260907.0/gvisor-x86_64.tar.bz2' ]
[ "$BUNDLE_SHA256" = '81416511897ab8abd4e723d66823c5b0461a2ee3311cfa70d152404ef9b860cf' ]
[[ "$BUNDLE_SHA256:$ADAPTER_SHA256:$XFS_WORKSPACE_SHA256:$STORAGE_PROBE_SHA256:$EGRESS_GUARD_SHA256" =~ ^[0-9a-f]{64}(:[0-9a-f]{64}){4}$ ]]

prepare_stage="prerequisites"
if ! command -v docker >/dev/null 2>&1; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends docker.io python3 ca-certificates curl bzip2 iptables cryptsetup
elif ! command -v python3 >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 \
  || ! command -v bzip2 >/dev/null 2>&1 || ! command -v iptables >/dev/null 2>&1 \
  || ! command -v cryptsetup >/dev/null 2>&1 \
  || [ ! -r /etc/ssl/certs/ca-certificates.crt ]; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 ca-certificates curl bzip2 iptables cryptsetup
fi
if [ -d /etc/modules-load.d ]; then
  printf 'dm_crypt\n' > /etc/modules-load.d/hivra-sandbox.conf
  chmod 0644 /etc/modules-load.d/hivra-sandbox.conf
fi
modprobe dm_crypt >/dev/null 2>&1 || true
systemctl enable --now docker

tmp_bundle="$(mktemp /tmp/hivra-gvisor.XXXXXXXX.tar.bz2)"
tmp_adapter="$(mktemp /tmp/hivra-gvisor-adapter.XXXXXXXX)"
tmp_xfs_workspace="$(mktemp /tmp/hivra-gvisor-xfs-workspace.XXXXXXXX)"
tmp_storage_probe="$(mktemp /tmp/hivra-gvisor-storage-probe.XXXXXXXX)"
tmp_egress_guard="$(mktemp /tmp/hivra-gvisor-egress-guard.XXXXXXXX)"
tmp_dir="$(mktemp -d /tmp/hivra-gvisor-bin.XXXXXXXX)"
prepare_stage="bundle-download"
curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location "$BUNDLE_URL" -o "$tmp_bundle"
prepare_stage="bundle-checksum"
printf '%s  %s\n' "$BUNDLE_SHA256" "$tmp_bundle" | sha256sum -c -
prepare_stage="bundle-validation"
if tar -tjf "$tmp_bundle" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then exit 1; fi
tar -xjf "$tmp_bundle" -C "$tmp_dir"
[ -x "$tmp_dir/runsc" ]
[ -x "$tmp_dir/containerd-shim-runsc-v1" ]
[ -d "$tmp_dir/gvisor-bin" ]
if find "$tmp_dir" -type l -o -type b -o -type c -o -type p -o -type s | grep -q .; then exit 1; fi
for sidecar in checkpointgofer gvisor-sentry-prewarmer gvisor_sentry runsc-metric-server; do
  [ -x "$tmp_dir/gvisor-bin/$sidecar" ]
done
[ "$(find "$tmp_dir/gvisor-bin" -mindepth 1 -maxdepth 1 -type f | wc -l)" -eq 4 ]

# Preparation may fill in a missing pinned bundle, but it never replaces a
# different installed runtime identity behind existing sandbox bindings.
# The adapter is checked first and reported as its own stage: Hivra's own
# adapter from an admitted earlier release is replaced (it manages the same
# sandboxes, and each one's owner moves it over with Update); any other
# adapter is left in place, and the owner is told so.
prepare_stage="installed-adapter-check"
for digest in $PREVIOUS_ADAPTER_SHA256S; do [[ "$digest" =~ ^[0-9a-f]{64}$ ]]; done
if [ -e /opt/hivra/gvisor-adapter/hivra-gvisor-adapter ]; then
  installed_adapter="$(sha256sum /opt/hivra/gvisor-adapter/hivra-gvisor-adapter | awk '{print $1}')"
  [ "$installed_adapter" = "$ADAPTER_SHA256" ] || [[ " $PREVIOUS_ADAPTER_SHA256S " == *" $installed_adapter "* ]]
fi
prepare_stage="installed-identity-check"
if command -v runsc >/dev/null 2>&1; then
  [ "$(readlink -f "$(command -v runsc)")" = /usr/local/bin/runsc ]
  [ "$(sha256sum /usr/local/bin/runsc | awk '{print $1}')" = "$(sha256sum "$tmp_dir/runsc" | awk '{print $1}')" ]
fi
configured_runsc="$(docker info --format '{{with (index .Runtimes "runsc")}}{{.Path}}{{end}}' 2>/dev/null || true)"
if [ -n "$configured_runsc" ]; then
  [ "$(readlink -f "$configured_runsc")" = /usr/local/bin/runsc ]
fi
if [ -e /usr/local/bin/gvisor-bin ]; then
  [ -d /usr/local/bin/gvisor-bin ] && [ ! -L /usr/local/bin/gvisor-bin ]
  [ "$(find /usr/local/bin/gvisor-bin -mindepth 1 -maxdepth 1 -type f | wc -l)" -eq 4 ]
  for sidecar in checkpointgofer gvisor-sentry-prewarmer gvisor_sentry runsc-metric-server; do
    [ "$(sha256sum "/usr/local/bin/gvisor-bin/$sidecar" | awk '{print $1}')" = "$(sha256sum "$tmp_dir/gvisor-bin/$sidecar" | awk '{print $1}')" ]
  done
fi
prepare_stage="asset-installation"
printf '%s' "$ADAPTER_SOURCE" | base64 --decode > "$tmp_adapter"
printf '%s  %s\n' "$ADAPTER_SHA256" "$tmp_adapter" | sha256sum -c -
printf '%s' "$XFS_WORKSPACE_SOURCE" | base64 --decode > "$tmp_xfs_workspace"
printf '%s  %s\n' "$XFS_WORKSPACE_SHA256" "$tmp_xfs_workspace" | sha256sum -c -
grep -Fxq "XFS_WORKSPACE_SHA256 = \"$XFS_WORKSPACE_SHA256\"" "$tmp_adapter"
printf '%s' "$STORAGE_PROBE_SOURCE" | base64 --decode > "$tmp_storage_probe"
printf '%s  %s\n' "$STORAGE_PROBE_SHA256" "$tmp_storage_probe" | sha256sum -c -
printf '%s' "$EGRESS_GUARD_SOURCE" | base64 --decode > "$tmp_egress_guard"
printf '%s  %s\n' "$EGRESS_GUARD_SHA256" "$tmp_egress_guard" | sha256sum -c -

while IFS= read -r -d '' binary; do
  name="$(basename "$binary")"
  [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]]
  install -o root -g root -m 0755 "$binary" "/usr/local/bin/$name"
done < <(find "$tmp_dir" -maxdepth 1 -type f -perm /111 -print0)

sidecar_stage="$(mktemp -d /usr/local/bin/.hivra-gvisor-bin.XXXXXXXX)"
sidecar_previous="/usr/local/bin/.hivra-gvisor-bin.previous.$$"
for sidecar in checkpointgofer gvisor-sentry-prewarmer gvisor_sentry runsc-metric-server; do
  install -o root -g root -m 0755 "$tmp_dir/gvisor-bin/$sidecar" "$sidecar_stage/$sidecar"
done
chown root:root "$sidecar_stage"
chmod 0755 "$sidecar_stage"
if [ -e /usr/local/bin/gvisor-bin ]; then
  [ -d /usr/local/bin/gvisor-bin ] && [ ! -L /usr/local/bin/gvisor-bin ]
  mv /usr/local/bin/gvisor-bin "$sidecar_previous"
fi
if ! mv "$sidecar_stage" /usr/local/bin/gvisor-bin; then
  if [ -d "$sidecar_previous" ]; then mv "$sidecar_previous" /usr/local/bin/gvisor-bin; fi
  exit 1
fi
sidecar_stage=""
if [ -d "$sidecar_previous" ]; then rm -rf -- "$sidecar_previous"; fi
sidecar_previous=""
install -d -o root -g root -m 0700 /opt/hivra/gvisor-adapter
install -o root -g root -m 0600 "$tmp_xfs_workspace" /opt/hivra/gvisor-adapter/hivra-gvisor-xfs-workspace.py
install -o root -g root -m 0700 "$tmp_storage_probe" /opt/hivra/gvisor-adapter/storage-admission-probe
install -o root -g root -m 0700 "$tmp_egress_guard" /opt/hivra/gvisor-adapter/hivra-gvisor-egress-guard
install -o root -g root -m 0700 "$tmp_adapter" /opt/hivra/gvisor-adapter/hivra-gvisor-adapter
runsc_sha256="$(sha256sum /usr/local/bin/runsc | awk '{print $1}')"
printf '%s\n' "$BUNDLE_SHA256" > /opt/hivra/gvisor-adapter/bundle.sha256
printf '%s\n' "$runsc_sha256" > /opt/hivra/gvisor-adapter/runsc.sha256
printf '%s\n' "$EGRESS_GUARD_SHA256" > /opt/hivra/gvisor-adapter/egress-guard.sha256
for sidecar in checkpointgofer gvisor-sentry-prewarmer gvisor_sentry runsc-metric-server; do
  sha256sum "/usr/local/bin/gvisor-bin/$sidecar"
done > /opt/hivra/gvisor-adapter/gvisor-bin.sha256
chmod 0600 /opt/hivra/gvisor-adapter/bundle.sha256 /opt/hivra/gvisor-adapter/runsc.sha256 \
  /opt/hivra/gvisor-adapter/egress-guard.sha256 /opt/hivra/gvisor-adapter/gvisor-bin.sha256

prepare_stage="runtime-registration"
/usr/local/bin/runsc install
systemctl reload docker
registered_runsc=""
for _attempt in {1..30}; do
  registered_runsc="$(docker info --format '{{with (index .Runtimes "runsc")}}{{.Path}}{{end}}' 2>/dev/null || true)"
  if [ -n "$registered_runsc" ] && [ "$(readlink -f "$registered_runsc")" = /usr/local/bin/runsc ]; then
    break
  fi
  sleep 1
done
[ -n "$registered_runsc" ]
[ "$(readlink -f "$registered_runsc")" = /usr/local/bin/runsc ]
[ "$(sha256sum /usr/local/bin/runsc | awk '{print $1}')" = "$runsc_sha256" ]
prepare_stage="sidecar-validation"
[ "$(stat -c '%U:%G:%a' /usr/local/bin/gvisor-bin)" = 'root:root:755' ]
for sidecar in checkpointgofer gvisor-sentry-prewarmer gvisor_sentry runsc-metric-server; do
  [ "$(stat -c '%U:%G:%a' "/usr/local/bin/gvisor-bin/$sidecar")" = 'root:root:755' ]
done
(cd / && sha256sum -c /opt/hivra/gvisor-adapter/gvisor-bin.sha256)
prepare_stage="network-egress-guard"
cat > /etc/systemd/system/hivra-gvisor-egress-guard.service <<'EOF'
[Unit]
Description=Hivra gVisor sandbox private-range egress guard
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
ExecStart=/opt/hivra/gvisor-adapter/hivra-gvisor-egress-guard --apply
RemainAfterExit=yes

[Install]
WantedBy=docker.service multi-user.target
EOF
chown root:root /etc/systemd/system/hivra-gvisor-egress-guard.service
chmod 0644 /etc/systemd/system/hivra-gvisor-egress-guard.service
systemctl daemon-reload
systemctl enable hivra-gvisor-egress-guard.service
systemctl restart hivra-gvisor-egress-guard.service
/opt/hivra/gvisor-adapter/hivra-gvisor-egress-guard --check
prepare_stage="image-pull"
docker pull --platform linux/amd64 'python:3.13-slim@sha256:9d2e5553305c7c7b0097999bb17187c69b921ccd6bc9d40e4bb5ebe652c00285'
prepare_stage="sandbox-smoke-test"
smoke_name="hivra-gvisor-prepare-$(date +%s)-$$"
docker run --rm --name "$smoke_name" --runtime=runsc --network=none --read-only \
  --user 65534:65534 --cap-drop=ALL --security-opt=no-new-privileges --pids-limit 32 \
  'python:3.13-slim@sha256:9d2e5553305c7c7b0097999bb17187c69b921ccd6bc9d40e4bb5ebe652c00285' \
  /usr/bin/printf 'HIVRA_GVISOR_SMOKE_V1\n' | grep -qx 'HIVRA_GVISOR_SMOKE_V1'
prepare_stage="complete"
printf 'HIVRA_GVISOR_PREPARED_V1 %s %s %s\n' "$BUNDLE_SHA256" "$runsc_sha256" "$ADAPTER_SHA256"
