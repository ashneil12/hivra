#!/usr/bin/env bash
# Reproducible dm-verity AMD SEV-SNP / Intel TDX Confidential Compute image seal
# & signed Reference Measurements manifest producer.
#
# Verifies all Tier 2 measured-image invariants before emitting a signed
# ReferenceMeasurementsManifest JSON:
#   - Kernel >= 6.8 config asserts CONFIG_AMD_MEM_ENCRYPT=y, CONFIG_SEV_GUEST=y,
#     CONFIG_INTEL_TDX_GUEST=y, and CONFIG_DM_VERITY=y.
#   - Rootfs tree contains ZERO SSH authorized_keys files/symlinks, ZERO
#     AuthorizedKeysCommand directives, and ZERO qemu-guest-agent binaries/units.
#   - Rootfs carries the exact pinned hivra-accessd.mjs binary (SHA-256 verified).
#   - Computes deterministic dm-verity root hash (with release-derived UUID & salt)
#     and SHA-256 digests.
#   - Requires MRTD + RTMR1 + RTMR2 when declaring Intel TDX measurements.
#   - Signs the canonical ReferenceMeasurementsManifest with Ed25519 under
#     "hivra-confidential-measurements-v1\0" via OpenSSL (zero pip deps).

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: build-confidential-image.sh \
  --release-id <id> \
  --published-at <iso8601> \
  --expires-at <iso8601> \
  --kernel-version <semver >= 6.8> \
  --kernel-config <path> \
  --ovmf <path> \
  --kernel <path> \
  --initrd <path> \
  --rootfs-dir <dir> \
  --accessd <path> \
  --release-signing-key <ed25519-pem> \
  --output-manifest <path> \
  [--accessd-rootfs-rel <relpath, default usr/local/lib/hivra/hivra-accessd.mjs>] \
  [--sev-snp-launch-digest <96-hex>] \
  [--sev-min-tcb <bl,tee,snp,ucode>] \
  [--tdx-mrtd <96-hex> --tdx-rtmr1 <96-hex> --tdx-rtmr2 <96-hex> --tdx-qe-mrsigner <64-hex> --tdx-min-qe-isv-svn <uint16>] \
  [--tdx-qe-isv-prod-id <2>] \
  [--tdx-mrseam <96-hex>] [--tdx-rtmr0 <96-hex>] [--tdx-rtmr3 <96-hex>] \
  [--tdx-min-tcb-svn <32-hex>] \
  [--rootfs-image <path> --verity-hash-image <path> | --dm-verity-root-hash <64-hex>]
EOF
}

RELEASE_ID=""
PUBLISHED_AT=""
EXPIRES_AT=""
KERNEL_VERSION=""
KERNEL_CONFIG=""
OVMF_PATH=""
KERNEL_PATH=""
INITRD_PATH=""
ROOTFS_DIR=""
ACCESSD_PATH=""
ACCESSD_ROOTFS_REL="usr/local/lib/hivra/hivra-accessd.mjs"
ROOTFS_IMAGE=""
VERITY_HASH_IMAGE=""
DM_VERITY_ROOT_HASH=""
SEV_SNP_LAUNCH_DIGEST=""
SEV_MIN_TCB="3,0,14,115"
TDX_MRTD=""
TDX_MRSEAM=""
TDX_RTMR0=""
TDX_RTMR1=""
TDX_RTMR2=""
TDX_RTMR3=""
TDX_MIN_TCB_SVN="04010000000000000000000000000000"
TDX_QE_MRSIGNER=""
TDX_QE_ISV_PROD_ID="2"
TDX_MIN_QE_ISV_SVN=""
RELEASE_SIGNING_KEY=""
OUTPUT_MANIFEST=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-id) RELEASE_ID="$2"; shift 2 ;;
    --published-at) PUBLISHED_AT="$2"; shift 2 ;;
    --expires-at) EXPIRES_AT="$2"; shift 2 ;;
    --kernel-version) KERNEL_VERSION="$2"; shift 2 ;;
    --kernel-config) KERNEL_CONFIG="$2"; shift 2 ;;
    --ovmf) OVMF_PATH="$2"; shift 2 ;;
    --kernel) KERNEL_PATH="$2"; shift 2 ;;
    --initrd) INITRD_PATH="$2"; shift 2 ;;
    --rootfs-dir) ROOTFS_DIR="$2"; shift 2 ;;
    --accessd) ACCESSD_PATH="$2"; shift 2 ;;
    --accessd-rootfs-rel) ACCESSD_ROOTFS_REL="$2"; shift 2 ;;
    --rootfs-image) ROOTFS_IMAGE="$2"; shift 2 ;;
    --verity-hash-image) VERITY_HASH_IMAGE="$2"; shift 2 ;;
    --dm-verity-root-hash) DM_VERITY_ROOT_HASH="$2"; shift 2 ;;
    --sev-snp-launch-digest) SEV_SNP_LAUNCH_DIGEST="$2"; shift 2 ;;
    --sev-min-tcb) SEV_MIN_TCB="$2"; shift 2 ;;
    --tdx-mrtd) TDX_MRTD="$2"; shift 2 ;;
    --tdx-mrseam) TDX_MRSEAM="$2"; shift 2 ;;
    --tdx-rtmr0) TDX_RTMR0="$2"; shift 2 ;;
    --tdx-rtmr1) TDX_RTMR1="$2"; shift 2 ;;
    --tdx-rtmr2) TDX_RTMR2="$2"; shift 2 ;;
    --tdx-rtmr3) TDX_RTMR3="$2"; shift 2 ;;
    --tdx-min-tcb-svn) TDX_MIN_TCB_SVN="$2"; shift 2 ;;
    --tdx-qe-mrsigner) TDX_QE_MRSIGNER="$2"; shift 2 ;;
    --tdx-qe-isv-prod-id) TDX_QE_ISV_PROD_ID="$2"; shift 2 ;;
    --tdx-min-qe-isv-svn) TDX_MIN_QE_ISV_SVN="$2"; shift 2 ;;
    --release-signing-key) RELEASE_SIGNING_KEY="$2"; shift 2 ;;
    --output-manifest) OUTPUT_MANIFEST="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

for req in RELEASE_ID PUBLISHED_AT EXPIRES_AT KERNEL_VERSION KERNEL_CONFIG OVMF_PATH KERNEL_PATH INITRD_PATH ROOTFS_DIR ACCESSD_PATH RELEASE_SIGNING_KEY OUTPUT_MANIFEST; do
  if [[ -z "${!req}" ]]; then
    echo "Missing required option: $req" >&2
    exit 2
  fi
done

if [[ ! -f "$KERNEL_CONFIG" ]]; then
  echo "Kernel config not found: $KERNEL_CONFIG" >&2
  exit 1
fi
if [[ ! -d "$ROOTFS_DIR" ]]; then
  echo "Rootfs directory not found: $ROOTFS_DIR" >&2
  exit 1
fi
if [[ "$ACCESSD_ROOTFS_REL" == /* || "$ACCESSD_ROOTFS_REL" == *".."* ]]; then
  echo "Invalid --accessd-rootfs-rel path: $ACCESSD_ROOTFS_REL" >&2
  exit 2
fi

# 1. Verify mandatory Confidential Compute + dm-verity kernel config flags
for flag in CONFIG_AMD_MEM_ENCRYPT=y CONFIG_SEV_GUEST=y CONFIG_INTEL_TDX_GUEST=y CONFIG_DM_VERITY=y; do
  if ! grep -qx -- "$flag" "$KERNEL_CONFIG"; then
    echo "Kernel config missing mandatory confidential compute flag: $flag" >&2
    exit 1
  fi
done

# 2. Enforce zero SSH authorized_keys (files or symlinks) & zero AuthorizedKeysCommand in measured rootfs
#    Fail closed if find encounters any unreadable directory (never swallow stderr or exit status).
SSH_KEY_FILES="$(find "$ROOTFS_DIR" \( -type f -o -type l \) \( -name 'authorized_keys' -o -name 'authorized_keys2' \))"
if [[ -n "$SSH_KEY_FILES" ]]; then
  echo "Refusing confidential image build: SSH authorized_keys found in rootfs: $SSH_KEY_FILES" >&2
  exit 1
fi
if [[ -d "$ROOTFS_DIR/etc/ssh" ]]; then
  python3 - "$ROOTFS_DIR/etc/ssh" <<'PY'
import os, re, sys
from pathlib import Path

ssh_root = Path(sys.argv[1])
pattern = re.compile(r"^\s*AuthorizedKeysCommand\s+", re.IGNORECASE | re.MULTILINE)
def _walk_err(exc: OSError) -> None:
    raise SystemExit(f"Refusing confidential image build: failed to scan /etc/ssh: {exc}")

for dirpath, dirnames, filenames in os.walk(ssh_root, followlinks=False, onerror=_walk_err):
    for dname in dirnames:
        dp = Path(dirpath) / dname
        if dp.is_symlink():
            raise SystemExit(f"Refusing confidential image build: symlinked dir in /etc/ssh: {dp}")
    for name in filenames:
        fp = Path(dirpath) / name
        if fp.is_symlink():
            raise SystemExit(f"Refusing confidential image build: symlink in /etc/ssh: {fp}")
        text = fp.read_text(encoding="utf-8", errors="replace")
        if pattern.search(text):
            raise SystemExit(f"Refusing confidential image build: AuthorizedKeysCommand found in {fp}")
PY
fi

# 3. Enforce zero qemu-guest-agent binaries or systemd units in measured guest rootfs
QGA_FILES="$(find "$ROOTFS_DIR" \( -type f -o -type l \) \( -name 'qemu-ga' -o -name 'qemu-guest-agent.service' \))"
if [[ -n "$QGA_FILES" ]]; then
  echo "Refusing confidential image build: qemu-guest-agent artifact found in Tier 2 confidential rootfs: $QGA_FILES" >&2
  exit 1
fi

# 4. Verify the pinned hivra-accessd.mjs binary inside rootfs matches --accessd byte-for-byte
ROOTFS_ACCESSD="$ROOTFS_DIR/$ACCESSD_ROOTFS_REL"
if [[ -L "$ROOTFS_ACCESSD" || ! -f "$ROOTFS_ACCESSD" ]]; then
  echo "Refusing confidential image build: pinned accessd not found as regular file at $ROOTFS_ACCESSD" >&2
  exit 1
fi
if ! cmp -s -- "$ACCESSD_PATH" "$ROOTFS_ACCESSD"; then
  echo "Refusing confidential image build: rootfs accessd differs from --accessd" >&2
  exit 1
fi

# 5. Compute deterministic dm-verity root hash (release-derived deterministic UUID & salt)
if [[ -n "$ROOTFS_IMAGE" ]]; then
  if [[ -z "$VERITY_HASH_IMAGE" ]]; then
    echo "--verity-hash-image is required when --rootfs-image is set" >&2
    exit 2
  fi
  if ! command -v veritysetup >/dev/null 2>&1; then
    echo "veritysetup is required to format dm-verity images" >&2
    exit 1
  fi
  DETERMINISTIC_SALT="$(printf 'hivra-verity-salt-v1:%s' "$RELEASE_ID" | sha256sum | awk '{print $1}')"
  DETERMINISTIC_UUID="$(python3 - "$RELEASE_ID" <<'PY'
import sys, uuid
print(uuid.uuid5(uuid.NAMESPACE_URL, f"https://hivra.cloud/cvm/{sys.argv[1]}"))
PY
)"
  VERITY_OUT="$(veritysetup format --hash=sha256 --data-block-size=4096 --hash-block-size=4096 --salt="$DETERMINISTIC_SALT" --uuid="$DETERMINISTIC_UUID" -- "$ROOTFS_IMAGE" "$VERITY_HASH_IMAGE")"
  COMPUTED_VERITY_HASH="$(printf '%s\n' "$VERITY_OUT" | awk '/^Root hash:/ {print tolower($3)}')"
  if [[ -n "$DM_VERITY_ROOT_HASH" && "$DM_VERITY_ROOT_HASH" != "$COMPUTED_VERITY_HASH" ]]; then
    echo "Provided --dm-verity-root-hash does not match veritysetup output" >&2
    exit 1
  fi
  DM_VERITY_ROOT_HASH="$COMPUTED_VERITY_HASH"
fi

if [[ ! "$DM_VERITY_ROOT_HASH" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Invalid or missing dm-verity root hash (expected 64 lowercase hex chars)" >&2
  exit 1
fi

# 6. Validate metadata, compute deterministic SHA-256 digests, and sign ReferenceMeasurementsManifest
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1766966400}"

python3 - "$RELEASE_ID" "$PUBLISHED_AT" "$EXPIRES_AT" "$KERNEL_VERSION" \
  "$OVMF_PATH" "$KERNEL_PATH" "$INITRD_PATH" "$DM_VERITY_ROOT_HASH" \
  "$ACCESSD_PATH" "$SEV_SNP_LAUNCH_DIGEST" "$SEV_MIN_TCB" \
  "$TDX_MRTD" "$TDX_MRSEAM" "$TDX_RTMR0" "$TDX_RTMR1" "$TDX_RTMR2" "$TDX_RTMR3" \
  "$TDX_MIN_TCB_SVN" "$TDX_QE_MRSIGNER" "$TDX_QE_ISV_PROD_ID" "$TDX_MIN_QE_ISV_SVN" \
  "$RELEASE_SIGNING_KEY" "$OUTPUT_MANIFEST" <<'PY'
import base64
import datetime
import hashlib
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

(
    release_id,
    published_at,
    expires_at,
    kernel_version,
    ovmf_path,
    kernel_path,
    initrd_path,
    dm_verity_root_hash,
    accessd_path,
    sev_launch_digest,
    sev_min_tcb_raw,
    tdx_mrtd,
    tdx_mrseam,
    tdx_rtmr0,
    tdx_rtmr1,
    tdx_rtmr2,
    tdx_rtmr3,
    tdx_min_tcb_svn,
    tdx_qe_mrsigner,
    tdx_qe_isv_prod_id_raw,
    tdx_min_qe_isv_svn_raw,
    signing_key_path,
    output_manifest_path,
) = sys.argv[1:]

if not re.fullmatch(r"[A-Za-z0-9._-]{3,80}", release_id):
    raise SystemExit("Invalid --release-id")

def parse_iso(ts: str) -> datetime.datetime:
    try:
        dt = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError as exc:
        raise SystemExit(f"Invalid ISO-8601 timestamp: {ts}") from exc
    if dt.tzinfo is None:
        raise SystemExit(f"Timestamp must include timezone: {ts}")
    return dt

pub_dt = parse_iso(published_at)
exp_dt = parse_iso(expires_at)
if exp_dt <= pub_dt:
    raise SystemExit("--expires-at must be strictly after --published-at")

km = re.fullmatch(r"(\d+)\.(\d+)(?:\.(\d+))?(?:[.-][A-Za-z0-9._-]+)?", kernel_version)
if not km or (int(km.group(1)), int(km.group(2))) < (6, 8):
    raise SystemExit("--kernel-version must be >= 6.8")

def sha256_file(p: str) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

def canonical_json(obj) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

tcb_parts = [int(x.strip()) for x in sev_min_tcb_raw.split(",")]
if len(tcb_parts) != 4 or any(x < 0 or x > 255 for x in tcb_parts):
    raise SystemExit("Invalid --sev-min-tcb (expected 4 uint8 comma-separated values)")

sev_entries = []
if sev_launch_digest:
    if not re.fullmatch(r"[0-9a-f]{96}", sev_launch_digest):
        raise SystemExit("Invalid --sev-snp-launch-digest (expected 96 lowercase hex chars)")
    sev_entries.append({
        "launchDigest": sev_launch_digest,
        "minTcb": {
            "bootLoader": tcb_parts[0],
            "tee": tcb_parts[1],
            "snp": tcb_parts[2],
            "microcode": tcb_parts[3],
        },
    })

tdx_entries = []
if tdx_mrtd:
    if not re.fullmatch(r"[0-9a-f]{96}", tdx_mrtd):
        raise SystemExit("Invalid --tdx-mrtd (expected 96 lowercase hex chars)")
    if not re.fullmatch(r"[0-9a-f]{96}", tdx_rtmr1) or not re.fullmatch(r"[0-9a-f]{96}", tdx_rtmr2):
        raise SystemExit("TDX manifest requires both --tdx-rtmr1 (kernel) and --tdx-rtmr2 (initrd/dm-verity) as 96 lowercase hex chars")
    if not re.fullmatch(r"[0-9a-f]{32}", tdx_min_tcb_svn):
        raise SystemExit("Invalid --tdx-min-tcb-svn (expected 32 lowercase hex chars)")
    if not re.fullmatch(r"[0-9a-f]{64}", tdx_qe_mrsigner):
        raise SystemExit("TDX manifest requires --tdx-qe-mrsigner (expected 64 lowercase hex chars)")
    try:
        tdx_qe_isv_prod_id = int(tdx_qe_isv_prod_id_raw)
    except ValueError as exc:
        raise SystemExit("Invalid --tdx-qe-isv-prod-id (expected integer 2 for Intel TDX QE3)") from exc
    if tdx_qe_isv_prod_id != 2:
        raise SystemExit("Invalid --tdx-qe-isv-prod-id (must be 2 for Intel TDX QE3)")
    try:
        tdx_min_qe_isv_svn = int(tdx_min_qe_isv_svn_raw)
    except ValueError as exc:
        raise SystemExit("TDX manifest requires --tdx-min-qe-isv-svn (expected integer 1..65535)") from exc
    if not (1 <= tdx_min_qe_isv_svn <= 65535):
        raise SystemExit("Invalid --tdx-min-qe-isv-svn (must be in 1..65535)")
    entry = {
        "mrtd": tdx_mrtd,
        "rtmr1": tdx_rtmr1,
        "rtmr2": tdx_rtmr2,
        "minTeeTcbSvnHex": tdx_min_tcb_svn,
        "expectedQeMrSignerHex": tdx_qe_mrsigner,
        "expectedQeIsvProdId": tdx_qe_isv_prod_id,
        "minQeIsvSvn": tdx_min_qe_isv_svn,
    }
    for key, val in (("mrseam", tdx_mrseam), ("rtmr0", tdx_rtmr0), ("rtmr3", tdx_rtmr3)):
        if val:
            if not re.fullmatch(r"[0-9a-f]{96}", val):
                raise SystemExit(f"Invalid --tdx-{key} (expected 96 lowercase hex chars)")
            entry[key] = val
    tdx_entries.append(entry)

if not sev_entries and not tdx_entries:
    raise SystemExit("At least one of --sev-snp-launch-digest or --tdx-mrtd is required")

manifest = {
    "schemaVersion": 1,
    "releaseId": release_id,
    "publishedAt": published_at,
    "expiresAt": expires_at,
    "kernelVersion": kernel_version,
    "ovmfSha256": sha256_file(ovmf_path),
    "kernelSha256": sha256_file(kernel_path),
    "initrdSha256": sha256_file(initrd_path),
    "dmVerityRootHash": dm_verity_root_hash,
    "accessdSha256": sha256_file(accessd_path),
    "sshAuthorizedKeysAbsent": True,
    "qgaExecAbsent": True,
    "sevSnp": sev_entries,
    "tdx": tdx_entries,
}

# Derive Ed25519 SPKI DER and sign using OpenSSL (zero third-party Python packages required)
pub_der_proc = subprocess.run(
    ["openssl", "pkey", "-in", signing_key_path, "-pubout", "-outform", "DER"],
    capture_output=True,
    check=False,
)
if pub_der_proc.returncode != 0 or len(pub_der_proc.stdout) != 44 or pub_der_proc.stdout[:12] != bytes.fromhex("302a300506032b6570032100"):
    raise SystemExit("Release signing key must be a valid Ed25519 PEM private key")
signer_sha256 = hashlib.sha256(pub_der_proc.stdout).hexdigest()

signing_input = ("hivra-confidential-measurements-v1\x00" + canonical_json(manifest)).encode("utf-8")
with tempfile.TemporaryDirectory() as td:
    in_file = Path(td) / "payload.bin"
    sig_file = Path(td) / "payload.sig"
    in_file.write_bytes(signing_input)
    sign_proc = subprocess.run(
        ["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", signing_key_path, "-in", str(in_file), "-out", str(sig_file)],
        capture_output=True,
        check=False,
    )
    if sign_proc.returncode != 0:
        raise SystemExit(f"OpenSSL Ed25519 signing failed: {sign_proc.stderr.decode('utf-8', 'replace')}")
    sig_bytes = sig_file.read_bytes()
    if len(sig_bytes) != 64:
        raise SystemExit("Unexpected Ed25519 signature length")
sig_b64url = base64.urlsafe_b64encode(sig_bytes).decode("ascii").rstrip("=")

signed_manifest = {
    "manifest": manifest,
    "releaseSig": sig_b64url,
    "signerKeySha256": signer_sha256,
}

out_path = Path(output_manifest_path)
out_path.parent.mkdir(parents=True, exist_ok=True)
out_path.write_text(json.dumps(signed_manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
print(json.dumps({"ok": True, "output": str(out_path), "signerKeySha256": signer_sha256}))
PY
