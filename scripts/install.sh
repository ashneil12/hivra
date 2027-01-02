#!/bin/sh
# Hivra CLI cert-verified POSIX installer (clean-room).
#
# Usage:
#   curl -fsSL https://hivra.cloud | sh
#   curl -fsSL https://hivra.cloud/install.sh | sh -s -- --version 0.1.0
#   curl -fsSL https://hivra.cloud/install.sh | sh -s -- --uninstall
#
# Security & trust boundary:
#   - Every release manifest (release.signed) is verified with ECDSA P-256 +
#     SHA-256 against pinned public keys embedded in release_keys() BEFORE a
#     single byte of the manifest payload is parsed.
#   - This protects against compromised GitHub Releases, mirrors, or download
#     MITM given an authentic install.sh. If you prefer not to pipe directly
#     into sh, inspect first (curl -fsSL https://hivra.cloud/install.sh | less),
#     verify the published SHA-256 at https://hivra.cloud/install.sh.sha256, or
#     install via npm install -g @hivra/cli with npm provenance.
#   - Never reads FD 0 (stdin), never launches interactive login, and never
#     modifies ~/.zshrc, ~/.bashrc, or ~/.profile.

set -eu

HIVRA_RELEASE_REPO="https://github.com/hivra-cloud/hivra"
HIVRA_RELEASE_MIN_VERSION="0.1.0"
HIVRA_MANIFEST_MAX_BYTES=65536
HIVRA_TARBALL_MAX_BYTES=26214400
HIVRA_STAGE_DIR=""
HIVRA_PREV_DIR=""
HIVRA_SWAP_IN_PROGRESS=0
HIVRA_BIN_TMP=""
HIVRA_CREATED_HIVRA_DIR=0
HIVRA_INSTALL_SUCCEEDED=0

# ---------------------------------------------------------------------------
# Pinned ECDSA P-256 (prime256v1) SPKI public keys for release.signed.
# Dual-key rotation: keep both kid-current and kid-next here during rotation
# (see docs/release/CLI-INSTALLER-SIGNING.md). Zero .pem files are tracked in
# the repository; keys live inline in this function only.
#
# Format:
#   # kid:<key-id>
#   -----BEGIN PUBLIC KEY-----
#   ...
#   -----END PUBLIC KEY-----
# ---------------------------------------------------------------------------
release_keys() {
  cat <<'EOF_HIVRA_RELEASE_KEYS'
# No release signing public key provisioned yet.
# Populate with >=1 pinned ECDSA P-256 SPKI block (# kid:<id>) before enabling
# HIVRA_ROOT_INSTALLER_ENABLED=true.
EOF_HIVRA_RELEASE_KEYS
}

cleanup_stage() {
  sig_rc="${1:-}"
  trap - EXIT INT TERM
  if [ "$HIVRA_SWAP_IN_PROGRESS" -eq 1 ] && [ -n "${HIVRA_PREV_DIR:-}" ] && [ -e "$HIVRA_PREV_DIR" ] && [ ! -e "$HOME/.hivra/cli" ]; then
    mv -- "$HIVRA_PREV_DIR" "$HOME/.hivra/cli" 2>/dev/null || true
  fi
  if [ -n "${HIVRA_BIN_TMP:-}" ] && [ -L "$HIVRA_BIN_TMP" ]; then
    rm -f -- "$HIVRA_BIN_TMP" 2>/dev/null || true
  fi
  if [ -n "${HIVRA_STAGE_DIR:-}" ] && [ -d "$HIVRA_STAGE_DIR" ]; then
    rm -rf -- "$HIVRA_STAGE_DIR" 2>/dev/null || true
  fi
  if [ "$HIVRA_INSTALL_SUCCEEDED" -eq 0 ] && [ "$HIVRA_CREATED_HIVRA_DIR" -eq 1 ] && [ -d "$HOME/.hivra" ]; then
    rmdir "$HOME/.hivra" 2>/dev/null || true
  fi
  if [ -n "$sig_rc" ]; then
    exit "$sig_rc"
  fi
}

fail_unchanged() {
  printf 'hivra install: %s Nothing was changed.\n' "$1" >&2
  exit 1
}

fail_usage() {
  printf 'hivra install: %s Nothing was changed.\n' "$1" >&2
  exit 2
}

print_help() {
  cat <<'EOF_HELP'
Hivra CLI cert-verified installer

Usage:
  curl -fsSL https://hivra.cloud | sh
  curl -fsSL https://hivra.cloud/install.sh | sh -s -- [options]

Options:
  --version <x.y.z>  Install a specific signed CLI release version
  --no-init          Explicit non-interactive mode (default; never prompts)
  --uninstall        Remove ~/.hivra/cli and managed ~/.local/bin/hivra symlink
                     (preserves ~/.hivra self-host, config, and memory state)
  --desktop          Show desktop app download link (https://hivra.cloud/download)
  -h, --help         Show this help message

Safer alternatives:
  Inspect first:     curl -fsSL https://hivra.cloud/install.sh | less
  Verify checksum:   curl -fsSL https://hivra.cloud/install.sh.sha256
  Install via npm:   npm install -g @hivra/cli
EOF_HELP
}

validate_semver() {
  printf '%s\n' "$1" | awk 'NR == 1 && /^[0-9]+\.[0-9]+\.[0-9]+$/ { ok = 1 } NR > 1 { ok = 0 } END { exit(ok ? 0 : 1) }'
}

# Returns 0 if $1 >= $2 using integer (major, minor, patch) comparison.
semver_ge() {
  HIVRA_VER_A="$1" HIVRA_VER_B="$2" awk '
    BEGIN {
      na = split(ENVIRON["HIVRA_VER_A"], av, ".")
      nb = split(ENVIRON["HIVRA_VER_B"], bv, ".")
      if (na != 3 || nb != 3) exit 1
      for (i = 1; i <= 3; i++) {
        if ((av[i] + 0) > (bv[i] + 0)) exit 0
        if ((av[i] + 0) < (bv[i] + 0)) exit 1
      }
      exit 0
    }
  '
}

validate_sha256_hex() {
  printf '%s\n' "$1" | awk 'NR == 1 && /^[0-9a-f]+$/ && length($0) == 64 { ok = 1 } NR > 1 { ok = 0 } END { exit(ok ? 0 : 1) }'
}

compute_sha256() {
  target_file="$1"
  case "$target_file" in
    /*) ;;
    *) return 1 ;;
  esac
  digest=""
  if command -v sha256sum >/dev/null 2>&1; then
    digest="$(sha256sum "$target_file" </dev/null | awk '{print $1}' | LC_ALL=C tr 'A-F' 'a-f')"
  elif command -v shasum >/dev/null 2>&1; then
    digest="$(shasum -a 256 "$target_file" </dev/null | awk '{print $1}' | LC_ALL=C tr 'A-F' 'a-f')"
  elif command -v openssl >/dev/null 2>&1; then
    digest="$(openssl dgst -sha256 < "$target_file" | awk '{print $NF}' | LC_ALL=C tr 'A-F' 'a-f')"
  else
    return 1
  fi
  if ! validate_sha256_hex "$digest"; then
    return 1
  fi
  printf '%s\n' "$digest"
}

check_file_size_cap() {
  file_path="$1"
  max_bytes="$2"
  label="$3"
  actual_bytes="$(wc -c < "$file_path" | LC_ALL=C tr -d '[:space:]')"
  case "$actual_bytes" in
    ''|*[!0-9]*) fail_unchanged "Could not measure downloaded $label size." ;;
  esac
  if [ "$actual_bytes" -le 0 ] || [ "$actual_bytes" -gt "$max_bytes" ]; then
    fail_unchanged "Downloaded $label size ($actual_bytes bytes) exceeds safety limit ($max_bytes bytes)."
  fi
}

check_environment_guards() {
  os_name="$(uname -s 2>/dev/null || printf 'unknown')"
  case "$os_name" in
    MINGW*|MSYS*|CYGWIN*)
      fail_unchanged "Windows shells (MSYS/Git Bash/Cygwin) are not supported by install.sh. Download the Windows app at https://hivra.cloud/download or run npm install -g @hivra/cli."
      ;;
  esac

  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
    fail_unchanged "Do not run this installer with sudo (it would write root-owned files into your home directory). Re-run without sudo."
  fi

  if [ -z "${HOME:-}" ]; then
    fail_unchanged "HOME is not set."
  fi
  case "$HOME" in
    /*) ;;
    *) fail_unchanged "HOME must be an absolute path." ;;
  esac
  if [ ! -d "$HOME" ] || [ ! -w "$HOME" ]; then
    fail_unchanged "HOME ($HOME) must be an existing writable directory."
  fi
  if [ ! -O "$HOME" ]; then
    fail_unchanged "HOME ($HOME) is not owned by the current user (uid $(id -u))."
  fi

  # Canonicalize HOME (strips trailing slashes, resolves /., rejects /).
  HOME="$(cd "$HOME" && pwd -P)"
  if [ -z "$HOME" ] || [ "$HOME" = "/" ]; then
    fail_unchanged "Refusing to install with HOME=/."
  fi

  if [ -L "$HOME/.hivra" ]; then
    fail_unchanged "Refusing to follow symlink at $HOME/.hivra."
  fi
  if [ -e "$HOME/.hivra" ] && [ ! -d "$HOME/.hivra" ]; then
    fail_unchanged "Existing $HOME/.hivra is not a directory."
  fi
  if [ -L "$HOME/.hivra/cli" ]; then
    fail_unchanged "Refusing to follow symlink at $HOME/.hivra/cli."
  fi
  if [ -e "$HOME/.hivra/cli" ] && [ ! -d "$HOME/.hivra/cli" ]; then
    fail_unchanged "Existing $HOME/.hivra/cli is not a directory."
  fi
  if [ -L "$HOME/.local" ]; then
    fail_unchanged "Refusing to follow symlink at $HOME/.local."
  fi
  if [ -e "$HOME/.local" ] && [ ! -d "$HOME/.local" ]; then
    fail_unchanged "Existing $HOME/.local is not a directory."
  fi
  if [ -L "$HOME/.local/bin" ]; then
    fail_unchanged "Refusing to follow symlink at $HOME/.local/bin."
  fi
  if [ -e "$HOME/.local/bin" ] && [ ! -d "$HOME/.local/bin" ]; then
    fail_unchanged "Existing $HOME/.local/bin is not a directory."
  fi
  if [ -d "$HOME/.local/bin" ] && [ ! -w "$HOME/.local/bin" ]; then
    fail_unchanged "Directory $HOME/.local/bin is not writable."
  fi
}

check_bin_target_safe() {
  bin_link="$HOME/.local/bin/hivra"
  expected_target="$HOME/.hivra/cli/bin/hivra.mjs"
  if [ -L "$bin_link" ]; then
    existing_target="$(readlink "$bin_link" 2>/dev/null || printf '')"
    if [ "$existing_target" != "$expected_target" ]; then
      fail_unchanged "Refusing to overwrite symlink $bin_link pointing to unexpected target ($existing_target)."
    fi
  elif [ -e "$bin_link" ]; then
    fail_unchanged "Refusing to overwrite existing unmanaged file at $bin_link. Remove or rename it first."
  fi
}

check_required_tools() {
  for tool in curl openssl tar awk sed head tail tr wc mktemp mkdir rmdir mv rm ln chmod find readlink basename cat id; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      fail_unchanged "Required tool '$tool' is not installed on PATH."
    fi
  done

  if ! command -v node >/dev/null 2>&1; then
    fail_unchanged "Node.js 20+ is required for @hivra/cli. Install Node (macOS: brew install node, or https://nodejs.org) or use the zero-Node desktop app at https://hivra.cloud/download."
  fi

  node_major="$(node -p "process.versions.node.split('.')[0]" </dev/null 2>/dev/null || printf '0')"
  case "$node_major" in
    ''|*[!0-9]*)
      fail_unchanged "Could not determine Node.js version. Install Node 20+ LTS (https://nodejs.org) or use https://hivra.cloud/download."
      ;;
  esac
  if [ "$node_major" -lt 20 ]; then
    fail_unchanged "Node.js 20+ is required (found v${node_major}). Upgrade Node (macOS: brew install node, or https://nodejs.org) or use https://hivra.cloud/download."
  fi
}

extract_pinned_keys() {
  keys_dir="$1"
  mkdir -p -- "$keys_dir"
  chmod 0700 "$keys_dir"
  release_keys | HIVRA_KEYS_DIR="$keys_dir" awk '
    BEGIN { out_dir = ENVIRON["HIVRA_KEYS_DIR"]; kid = ""; active = 0; count = 0 }
    /^# kid:[A-Za-z0-9._-]+$/ {
      kid = substr($0, 7)
      next
    }
    /^-----BEGIN PUBLIC KEY-----$/ {
      if (kid == "") exit 2
      file = out_dir "/" kid ".pub"
      print $0 > file
      active = 1
      next
    }
    /^-----END PUBLIC KEY-----$/ {
      if (!active) exit 3
      print $0 > file
      close(file)
      active = 0
      kid = ""
      count++
      next
    }
    {
      if (active) {
        print $0 > file
      }
    }
    END {
      if (active) exit 4
      if (count < 1) exit 5
    }
  '
}

verify_manifest_signature() {
  manifest_file="$1"
  keys_dir="$2"
  sig_bin="$3"
  signed_body="$4"

  # Reject CR bytes anywhere in release.signed (strict LF-only format).
  raw_bytes="$(wc -c < "$manifest_file" | LC_ALL=C tr -d '[:space:]')"
  lf_bytes="$(LC_ALL=C tr -d '\r' < "$manifest_file" | wc -c | LC_ALL=C tr -d '[:space:]')"
  if [ "$raw_bytes" != "$lf_bytes" ]; then
    fail_unchanged "Release manifest contains carriage returns (CR); refusing to parse."
  fi

  line1="$(head -n 1 < "$manifest_file")"
  if [ "$line1" != "hivra release v1" ]; then
    fail_unchanged "Release manifest header mismatch (expected 'hivra release v1')."
  fi

  sig_line="$(sed -n '2p' < "$manifest_file")"
  case "$sig_line" in
    sig=*) ;;
    *) fail_unchanged "Release manifest missing 'sig=' on line 2." ;;
  esac

  sig_b64="${sig_line#sig=}"
  if ! printf '%s\n' "$sig_b64" | awk 'NR == 1 && /^[A-Za-z0-9+\/=]+$/ && length($0) >= 16 && length($0) <= 512 { ok = 1 } NR > 1 { ok = 0 } END { exit(ok ? 0 : 1) }'; then
    fail_unchanged "Release manifest signature is not valid base64."
  fi

  if ! printf '%s' "$sig_b64" | LC_ALL=C tr -d '\r\n' | openssl base64 -d -A > "$sig_bin" 2>/dev/null; then
    fail_unchanged "Failed to base64-decode release signature."
  fi
  if [ ! -s "$sig_bin" ]; then
    fail_unchanged "Decoded release signature is empty."
  fi

  # Slice Line 1 + Lines 3..N directly to disk (never via command substitution).
  { head -n 1 < "$manifest_file"; tail -n +3 < "$manifest_file"; } > "$signed_body"

  VERIFIED_KID=""
  for key_file in "$keys_dir"/*.pub; do
    [ -f "$key_file" ] || continue
    if openssl dgst -sha256 -verify "$key_file" -signature "$sig_bin" "$signed_body" >/dev/null 2>&1 </dev/null; then
      base_key="$(basename -- "$key_file")"
      VERIFIED_KID="${base_key%.pub}"
      break
    fi
  done

  if [ -z "$VERIFIED_KID" ]; then
    fail_unchanged "Release manifest signature verification failed against all pinned keys."
  fi
}

parse_verified_manifest() {
  manifest_file="$1"
  parsed_file="$2"

  # Strict POSIX awk parser: rejects duplicate keys, unknown keys, blank lines,
  # or malformed lines. Writes normalized key<TAB>value lines directly.
  if ! tail -n +3 < "$manifest_file" | awk '
    BEGIN {
      allowed["format"] = 1
      allowed["kid"] = 1
      allowed["version"] = 1
      allowed["cli_url"] = 1
      allowed["cli_sha256"] = 1
      allowed["published_at"] = 1
    }
    {
      idx = index($0, "=")
      if (idx < 2) exit 10
      k = substr($0, 1, idx - 1)
      v = substr($0, idx + 1)
      if (!(k in allowed)) exit 11
      if (k in seen) exit 12
      if (v == "" || index(v, "\t") > 0) exit 13
      seen[k] = v
      printf "%s\t%s\n", k, v
    }
    END {
      for (k in allowed) {
        if (!(k in seen)) exit 14
      }
    }
  ' > "$parsed_file"; then
    fail_unchanged "Verified release manifest failed strict field validation."
  fi
}

manifest_field() {
  HIVRA_FIELD_KEY="$2" awk -F '\t' '$1 == ENVIRON["HIVRA_FIELD_KEY"] { print $2; exit }' "$1"
}

validate_tarball_entries() {
  tgz_file="$1"
  # 1. Strict path-only check (fails if tar itself exits non-zero)
  if ! tar_names="$(tar -tzf "$tgz_file" </dev/null 2>/dev/null)"; then
    fail_unchanged "Downloaded archive is unreadable."
  fi
  if [ -z "$tar_names" ]; then
    fail_unchanged "Downloaded archive is empty."
  fi
  if ! printf '%s\n' "$tar_names" | awk '
    NF == 0 { next }
    /^\// { exit 20 }
    /(^|\/)\.\.(\/|$)/ { exit 21 }
    !/^package(\/|$)/ { exit 22 }
    { count++ }
    END { if (count < 1) exit 23 }
  '; then
    fail_unchanged "Downloaded archive contains disallowed paths outside package/."
  fi

  # 2. Verbose listing check BEFORE extraction: reject symlinks, hardlinks,
  #    devices, FIFOs, and setuid/setgid/sticky mode bits.
  if ! tar_verbose="$(tar -tvzf "$tgz_file" </dev/null 2>/dev/null)"; then
    fail_unchanged "Downloaded archive failed verbose entry inspection."
  fi
  if ! printf '%s\n' "$tar_verbose" | awk '
    NF == 0 { next }
    {
      mode = $1
      first = substr(mode, 1, 1)
      if (first != "-" && first != "d") exit 30
      if (mode ~ /[sStT]/) exit 31
      if (index($0, " -> ") > 0 || index($0, " link to ") > 0) exit 32
      count++
    }
    END { if (count < 1) exit 33 }
  '; then
    fail_unchanged "Downloaded archive contains disallowed symlink, hardlink, device, or special-mode entries."
  fi
}

do_uninstall() {
  check_environment_guards
  removed_any=0
  bin_link="$HOME/.local/bin/hivra"
  expected_target="$HOME/.hivra/cli/bin/hivra.mjs"

  if [ -L "$bin_link" ]; then
    existing_target="$(readlink "$bin_link" 2>/dev/null || printf '')"
    if [ "$existing_target" = "$expected_target" ]; then
      rm -f -- "$bin_link"
      removed_any=1
    else
      fail_unchanged "Refusing to remove symlink $bin_link pointing outside $HOME/.hivra/cli ($existing_target)."
    fi
  elif [ -e "$bin_link" ]; then
    fail_unchanged "Refusing to remove unmanaged file at $bin_link."
  fi

  if [ -d "$HOME/.hivra/cli" ]; then
    rm -rf -- "$HOME/.hivra/cli"
    removed_any=1
  fi

  if [ "$removed_any" -eq 1 ]; then
    printf 'Removed Hivra CLI (%s and %s). Preserved %s config/self-host/memory data.\n' "$HOME/.hivra/cli" "$bin_link" "$HOME/.hivra"
  else
    printf 'Hivra CLI is not installed in %s.\n' "$HOME/.hivra/cli"
  fi
  exit 0
}

main() {
  umask 077

  req_version=""
  do_uninstall_flag=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        shift
        if [ "$#" -lt 1 ] || [ -z "$1" ]; then
          fail_usage "--version requires a semantic version (e.g. 0.1.0)."
        fi
        req_version="$1"
        if ! validate_semver "$req_version"; then
          fail_usage "Invalid --version '$req_version' (expected major.minor.patch, e.g. 0.1.0)."
        fi
        ;;
      --version=*)
        req_version="${1#--version=}"
        if ! validate_semver "$req_version"; then
          fail_usage "Invalid --version '$req_version' (expected major.minor.patch, e.g. 0.1.0)."
        fi
        ;;
      --no-init)
        ;;
      --uninstall)
        do_uninstall_flag=1
        ;;
      --desktop)
        printf 'Download the Hivra desktop app for macOS, Windows, or Linux:\n  https://hivra.cloud/download\n'
        exit 0
        ;;
      -h|--help)
        print_help
        exit 0
        ;;
      *)
        fail_usage "Unknown option: $1."
        ;;
    esac
    shift
  done

  if [ "$do_uninstall_flag" -eq 1 ]; then
    do_uninstall
  fi

  check_environment_guards
  check_bin_target_safe
  check_required_tools

  if [ ! -d "$HOME/.hivra" ]; then
    mkdir -m 0700 -- "$HOME/.hivra"
    HIVRA_CREATED_HIVRA_DIR=1
  fi

  HIVRA_STAGE_DIR="$(mktemp -d "$HOME/.hivra/.cli-stage.XXXXXX")"
  chmod 0700 "$HIVRA_STAGE_DIR"
  trap 'cleanup_stage' EXIT
  trap 'cleanup_stage 130' INT
  trap 'cleanup_stage 143' TERM

  keys_dir="$HIVRA_STAGE_DIR/keys"
  if ! extract_pinned_keys "$keys_dir"; then
    fail_unchanged "No pinned release signing keys are configured in install.sh yet. Use npm install -g @hivra/cli or https://hivra.cloud/download."
  fi

  if [ -n "$req_version" ]; then
    manifest_url="${HIVRA_RELEASE_REPO}/releases/download/hivra-cli-v${req_version}/release.signed"
  else
    manifest_url="${HIVRA_RELEASE_REPO}/releases/download/cli-latest/release.signed"
  fi

  manifest_file="$HIVRA_STAGE_DIR/release.signed"
  if ! curl -fsSL \
    --proto '=https' \
    --proto-redir '=https' \
    --tlsv1.2 \
    --max-redirs 5 \
    --connect-timeout 20 \
    --speed-limit 1024 \
    --speed-time 30 \
    --retry 3 \
    --max-filesize "$HIVRA_MANIFEST_MAX_BYTES" \
    -o "$manifest_file" \
    "$manifest_url" </dev/null; then
    fail_unchanged "Failed to download signed release manifest from $manifest_url."
  fi
  check_file_size_cap "$manifest_file" "$HIVRA_MANIFEST_MAX_BYTES" "release manifest"

  verify_manifest_signature \
    "$manifest_file" \
    "$keys_dir" \
    "$HIVRA_STAGE_DIR/sig.bin" \
    "$HIVRA_STAGE_DIR/signed_body"

  parsed_file="$HIVRA_STAGE_DIR/manifest.tsv"
  parse_verified_manifest "$manifest_file" "$parsed_file"

  manifest_format="$(manifest_field "$parsed_file" "format")"
  manifest_kid="$(manifest_field "$parsed_file" "kid")"
  manifest_version="$(manifest_field "$parsed_file" "version")"
  manifest_cli_url="$(manifest_field "$parsed_file" "cli_url")"
  manifest_cli_sha256="$(manifest_field "$parsed_file" "cli_sha256")"

  if [ "$manifest_format" != "hivra-release-v1" ]; then
    fail_unchanged "Unsupported release manifest format '$manifest_format'."
  fi
  if [ "$manifest_kid" != "$VERIFIED_KID" ]; then
    fail_unchanged "Release manifest kid '$manifest_kid' does not match verifying key '$VERIFIED_KID'."
  fi
  if ! validate_semver "$manifest_version"; then
    fail_unchanged "Release manifest version '$manifest_version' is not valid major.minor.patch."
  fi
  if [ -n "$req_version" ] && [ "$manifest_version" != "$req_version" ]; then
    fail_unchanged "Requested version $req_version does not match signed manifest version $manifest_version."
  fi
  if ! semver_ge "$manifest_version" "$HIVRA_RELEASE_MIN_VERSION"; then
    fail_unchanged "Refusing downgrade: release version $manifest_version is below minimum allowed $HIVRA_RELEASE_MIN_VERSION."
  fi
  if ! validate_sha256_hex "$manifest_cli_sha256"; then
    fail_unchanged "Release manifest cli_sha256 is not a valid 64-character lowercase hex digest."
  fi

  expected_cli_url="${HIVRA_RELEASE_REPO}/releases/download/hivra-cli-v${manifest_version}/hivra-cli-${manifest_version}.tgz"
  if [ "$manifest_cli_url" != "$expected_cli_url" ]; then
    fail_unchanged "Release manifest cli_url '$manifest_cli_url' does not match expected release URL '$expected_cli_url'."
  fi

  tarball_file="$HIVRA_STAGE_DIR/hivra-cli-${manifest_version}.tgz"
  if ! curl -fsSL \
    --proto '=https' \
    --proto-redir '=https' \
    --tlsv1.2 \
    --max-redirs 5 \
    --connect-timeout 20 \
    --speed-limit 1024 \
    --speed-time 30 \
    --retry 3 \
    --max-filesize "$HIVRA_TARBALL_MAX_BYTES" \
    -o "$tarball_file" \
    "$manifest_cli_url" </dev/null; then
    fail_unchanged "Failed to download Hivra CLI tarball from $manifest_cli_url."
  fi
  check_file_size_cap "$tarball_file" "$HIVRA_TARBALL_MAX_BYTES" "CLI archive"

  actual_sha256="$(compute_sha256 "$tarball_file" || printf '')"
  if [ -z "$actual_sha256" ] || [ "$actual_sha256" != "$manifest_cli_sha256" ]; then
    fail_unchanged "Tarball SHA-256 mismatch (expected $manifest_cli_sha256, got ${actual_sha256:-unavailable})."
  fi

  validate_tarball_entries "$tarball_file"

  extract_dir="$HIVRA_STAGE_DIR/extract"
  mkdir -m 0700 -- "$extract_dir"
  if ! tar -xzof "$tarball_file" -C "$extract_dir" </dev/null; then
    fail_unchanged "Failed to extract Hivra CLI archive."
  fi

  if [ ! -d "$extract_dir/package" ] || [ -L "$extract_dir/package" ]; then
    fail_unchanged "Extracted archive is missing a valid package/ directory."
  fi

  # Defense-in-depth post-extract scan: reject symlinks, devices, FIFOs, and hardlinks.
  if [ -n "$(find "$extract_dir/package" \( ! -type f ! -type d \) -o \( -type f -links +1 \) 2>/dev/null)" ]; then
    fail_unchanged "Extracted archive contains disallowed non-regular or hardlinked entries."
  fi

  chmod -R go-w "$extract_dir/package"

  staged_cli="$HIVRA_STAGE_DIR/cli"
  mv -- "$extract_dir/package" "$staged_cli"

  if [ ! -f "$staged_cli/bin/hivra.mjs" ] || [ -L "$staged_cli/bin/hivra.mjs" ]; then
    fail_unchanged "Extracted archive is missing regular executable bin/hivra.mjs."
  fi
  chmod 0755 "$staged_cli/bin/hivra.mjs"

  # Same-filesystem atomic swap with rollback into ~/.hivra/cli (prev lives inside unique stage dir).
  HIVRA_PREV_DIR="$HIVRA_STAGE_DIR/prev"
  had_prev=0
  if [ -d "$HOME/.hivra/cli" ]; then
    if ! mv -- "$HOME/.hivra/cli" "$HIVRA_PREV_DIR"; then
      fail_unchanged "Failed to stage backup of existing $HOME/.hivra/cli."
    fi
    had_prev=1
    HIVRA_SWAP_IN_PROGRESS=1
  fi

  if ! mv -- "$staged_cli" "$HOME/.hivra/cli"; then
    if [ "$had_prev" -eq 1 ] && [ -e "$HIVRA_PREV_DIR" ]; then
      mv -- "$HIVRA_PREV_DIR" "$HOME/.hivra/cli" 2>/dev/null || true
    fi
    HIVRA_SWAP_IN_PROGRESS=0
    fail_unchanged "Failed to install staged CLI into $HOME/.hivra/cli."
  fi
  HIVRA_SWAP_IN_PROGRESS=0

  if [ ! -d "$HOME/.local/bin" ]; then
    mkdir -p -- "$HOME/.local/bin"
  fi
  HIVRA_BIN_TMP="$(mktemp "$HOME/.local/bin/.hivra.tmp.XXXXXX")"
  rm -f -- "$HIVRA_BIN_TMP"
  ln -s -- "$HOME/.hivra/cli/bin/hivra.mjs" "$HIVRA_BIN_TMP"
  mv -f -- "$HIVRA_BIN_TMP" "$HOME/.local/bin/hivra"
  HIVRA_BIN_TMP=""
  HIVRA_INSTALL_SUCCEEDED=1

  printf 'Installed Hivra CLI v%s (verified key %s, sha256 %s)\n' "$manifest_version" "$VERIFIED_KID" "$actual_sha256"
  printf '  Install dir: %s\n' "$HOME/.hivra/cli"
  printf '  Command:     %s\n' "$HOME/.local/bin/hivra"

  case ":${PATH:-}:" in
    *":$HOME/.local/bin:"*)
      resolved_hivra="$(command -v hivra 2>/dev/null || printf '')"
      if [ -n "$resolved_hivra" ] && [ "$resolved_hivra" != "$HOME/.local/bin/hivra" ]; then
        printf '\nNote: another hivra binary appears earlier on PATH (%s).\n' "$resolved_hivra"
        printf '  Put $HOME/.local/bin first on PATH or remove the older install to use v%s.\n' "$manifest_version"
      fi
      ;;
    *)
      printf '\nAdd %s to your PATH (this installer never edits your shell rc files):\n' "$HOME/.local/bin"
      printf '  export PATH="$HOME/.local/bin:$PATH"\n'
      printf '  # To persist across terminals, add that line to ~/.zshrc or ~/.bashrc.\n'
      ;;
  esac

  printf '\nNext steps:\n'
  printf '  hivra --version\n'
  printf '  hivra login\n'
  printf '  hivra setup\n'
  printf '  hivra doctor\n'
}

main "$@"
