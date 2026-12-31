#!/usr/bin/env bash
set -euo pipefail

HIVRA_RAW_BASE="${HIVRA_RAW_BASE:-https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host}"
HIVRA_DIR="${HIVRA_DIR:-$HOME/.hivra}"
HIVRA_PORT_EXPLICIT=0
HIVRA_DOMAIN_EXPLICIT=0
HIVRA_IMAGE_EXPLICIT=0
HIVRA_TUNNEL_EXPLICIT=0
if [ -n "${HIVRA_PORT:-}" ]; then HIVRA_PORT_EXPLICIT=1; fi
if [ -n "${HIVRA_DOMAIN:-}" ]; then HIVRA_DOMAIN_EXPLICIT=1; fi
if [ -n "${HIVRA_IMAGE:-}" ]; then HIVRA_IMAGE_EXPLICIT=1; fi
if [ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]; then HIVRA_TUNNEL_EXPLICIT=1; fi
HIVRA_PORT="${HIVRA_PORT:-3000}"
HIVRA_DOMAIN="${HIVRA_DOMAIN:-}"
HIVRA_IMAGE="${HIVRA_IMAGE:-ghcr.io/ashneil12/hivra:latest}"
HIVRA_TUNNEL_TOKEN="${CLOUDFLARE_TUNNEL_TOKEN:-}"
HIVRA_AUTO_HTTPS=0
HIVRA_LOCAL=0
HIVRA_CHECK=0
HIVRA_DIR_EXPLICIT=0
HIVRA_FROM_SOURCE=0
HIVRA_DRY_RUN=0
HIVRA_YES=0
HIVRA_JSON=0

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --dir <path>      Installation directory (default: ~/.hivra)
  --port <port>     Local HTTP port when no --domain is set (default: 3000)
  --domain <fqdn>         Public domain for automatic Let's Encrypt HTTPS via Caddy
  --auto-https            Derive a zero-domain <a-b-c-d>.sslip.io HTTPS address from public IPv4
  --tunnel-token <token>  Run behind a Cloudflare Tunnel (keeps host ports 80/443 closed)
  --local                 Install for local loopback preview in ~/.hivra (no root needed)
  --check                 Print read-only key=value host preflight report and exit
  --image <ref>           Container image override (default: ghcr.io/ashneil12/hivra:latest)
  --from-source           Build locally from the current git checkout instead of pulling GHCR
  --dry-run               Validate arguments and prerequisites without changing anything
  --yes                   Non-interactive mode
  --json                  Emit machine-readable JSON status output
  -h, --help        Show this help text
EOF
}

say() {
  if [ "$HIVRA_JSON" -eq 0 ]; then
    printf '%s\n' "$*"
  fi
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

die() {
  if [ "$HIVRA_JSON" -eq 1 ]; then
    printf '{"ok":false,"error":"%s"}\n' "$(json_escape "$*")"
  else
    printf 'Error: %s\n' "$*" >&2
  fi
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [ $# -ge 2 ] || die "Missing value for --dir"
      HIVRA_DIR="$2"
      HIVRA_DIR_EXPLICIT=1
      shift 2
      ;;
    --port)
      [ $# -ge 2 ] || die "Missing value for --port"
      HIVRA_PORT="$2"
      HIVRA_PORT_EXPLICIT=1
      shift 2
      ;;
    --domain)
      [ $# -ge 2 ] || die "Missing value for --domain"
      HIVRA_DOMAIN="$2"
      HIVRA_DOMAIN_EXPLICIT=1
      shift 2
      ;;
    --auto-https)
      HIVRA_AUTO_HTTPS=1
      shift
      ;;
    --tunnel-token)
      [ $# -ge 2 ] || die "Missing value for --tunnel-token"
      HIVRA_TUNNEL_TOKEN="$2"
      HIVRA_TUNNEL_EXPLICIT=1
      shift 2
      ;;
    --local)
      HIVRA_LOCAL=1
      if [ "$HIVRA_DIR_EXPLICIT" -eq 0 ]; then HIVRA_DIR="$HOME/.hivra"; fi
      shift
      ;;
    --check)
      HIVRA_CHECK=1
      shift
      ;;
    --image)
      [ $# -ge 2 ] || die "Missing value for --image"
      HIVRA_IMAGE="$2"
      HIVRA_IMAGE_EXPLICIT=1
      shift 2
      ;;
    --from-source)
      HIVRA_FROM_SOURCE=1
      shift
      ;;
    --dry-run)
      HIVRA_DRY_RUN=1
      shift
      ;;
    --yes)
      HIVRA_YES=1
      shift
      ;;
    --json)
      HIVRA_JSON=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1"
      ;;
  esac
done

if ! [[ "$HIVRA_PORT" =~ ^[0-9]+$ ]] || [ "$HIVRA_PORT" -lt 1 ] || [ "$HIVRA_PORT" -gt 65535 ]; then
  die "Invalid --port: $HIVRA_PORT (must be an integer between 1 and 65535)"
fi

if [ -n "$HIVRA_DOMAIN" ]; then
  if [ "${#HIVRA_DOMAIN}" -gt 253 ] || ! [[ "$HIVRA_DOMAIN" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$ ]]; then
    die "Invalid --domain: $HIVRA_DOMAIN"
  fi
fi

IMAGE_BAD_RE="[[:space:]\"']"
if [ -z "$HIVRA_IMAGE" ] || [[ "$HIVRA_IMAGE" =~ $IMAGE_BAD_RE ]]; then
  die "Invalid --image: $HIVRA_IMAGE"
fi

if [ "$HIVRA_FROM_SOURCE" -eq 1 ]; then
  if [ -z "$SCRIPT_DIR" ] || [ ! -f "$SCRIPT_DIR/docker-compose.build.yml" ]; then
    die "--from-source requires running install.sh directly from a Hivra git checkout."
  fi
fi

APP_URL="http://127.0.0.1:${HIVRA_PORT}"
if [ -n "$HIVRA_DOMAIN" ]; then
  APP_URL="https://${HIVRA_DOMAIN}"
fi

DOCKER_AVAILABLE=0
COMPOSE_AVAILABLE=0
if command -v docker >/dev/null 2>&1; then
  DOCKER_AVAILABLE=1
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_AVAILABLE=1
  fi
fi

SECRET_RUNTIME=""
if command -v node >/dev/null 2>&1; then
  SECRET_RUNTIME="node"
elif command -v python3 >/dev/null 2>&1; then
  SECRET_RUNTIME="python3"
fi

port_owner() {
  if command -v ss >/dev/null 2>&1; then
    local listeners owner
    listeners="$(ss -ltnH "sport = :$1" 2>/dev/null || true)"
    [ -n "$listeners" ] || return 1
    owner="$(ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -n 1 || true)"
    printf '%s' "${owner:-unknown}"
  elif command -v lsof >/dev/null 2>&1; then
    local lsof_out owner
    lsof_out="$(lsof -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null || true)"
    case "$lsof_out" in
      *LISTEN*) ;;
      *) return 1 ;;
    esac
    owner="$(printf '%s\n' "$lsof_out" | awk 'NR==2 {print $1}')"
    printf '%s' "${owner:-unknown}"
  else
    return 1
  fi
}

if [ "$HIVRA_CHECK" -eq 1 ]; then
  OS_NAME="$(uname -s)"
  ARCH_NAME="$(uname -m)"
  DISTRO_NAME="$OS_NAME"
  if [ -r /etc/os-release ]; then
    DISTRO_NAME="$(. /etc/os-release; printf '%s %s' "${ID:-linux}" "${VERSION_ID:-}")"
  fi
  CPU_COUNT="$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 0)"
  if [ -r /proc/meminfo ]; then
    MEM_MB="$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)"
  else
    MEM_MB="$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1048576 ))"
  fi
  CHECK_DIR="$HIVRA_DIR"
  while [ ! -d "$CHECK_DIR" ]; do CHECK_DIR="$(dirname "$CHECK_DIR")"; done
  DISK_FREE_MB="$(df -Pm "$CHECK_DIR" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)"
  P80="$(port_owner 80 || true)"
  P443="$(port_owner 443 || true)"
  P_APP="$(port_owner "$HIVRA_PORT" || true)"
  IS_INSTALLED="no"
  [ -f "$HIVRA_DIR/docker-compose.yml" ] && IS_INSTALLED="yes"
  printf 'os=%s\n' "$OS_NAME"
  printf 'arch=%s\n' "$ARCH_NAME"
  printf 'distro=%s\n' "$DISTRO_NAME"
  printf 'cpus=%s\n' "$CPU_COUNT"
  printf 'memory_mb=%s\n' "$MEM_MB"
  printf 'disk_free_mb=%s\n' "$DISK_FREE_MB"
  printf 'docker=%s\n' "$([ "$DOCKER_AVAILABLE" -eq 1 ] && echo yes || echo no)"
  printf 'docker_compose=%s\n' "$([ "$COMPOSE_AVAILABLE" -eq 1 ] && echo yes || echo no)"
  printf 'port_80_owner=%s\n' "${P80:-none}"
  printf 'port_443_owner=%s\n' "${P443:-none}"
  printf 'port_%s_owner=%s\n' "$HIVRA_PORT" "${P_APP:-none}"
  printf 'installed=%s\n' "$IS_INSTALLED"
  printf 'install_dir=%s\n' "$HIVRA_DIR"
  exit 0
fi

if [ "$HIVRA_DRY_RUN" -eq 1 ]; then
  if [ "$HIVRA_JSON" -eq 1 ]; then
    printf '{"ok":true,"dryRun":true,"installDir":"%s","appUrl":"%s","port":%s,"domain":%s,"autoHttps":%s,"fromSource":%s,"docker":%s,"dockerCompose":%s,"secretRuntime":"%s"}\n' \
      "$(json_escape "$HIVRA_DIR")" \
      "$(json_escape "$APP_URL")" \
      "$HIVRA_PORT" \
      "$([ -n "$HIVRA_DOMAIN" ] && printf '"%s"' "$(json_escape "$HIVRA_DOMAIN")" || printf 'null')" \
      "$([ "$HIVRA_AUTO_HTTPS" -eq 1 ] && printf 'true' || printf 'false')" \
      "$([ "$HIVRA_FROM_SOURCE" -eq 1 ] && printf 'true' || printf 'false')" \
      "$([ "$DOCKER_AVAILABLE" -eq 1 ] && printf 'true' || printf 'false')" \
      "$([ "$COMPOSE_AVAILABLE" -eq 1 ] && printf 'true' || printf 'false')" \
      "$(json_escape "$SECRET_RUNTIME")"
  else
    say "DRY RUN  Hivra self-host installer"
    say "  Install dir : $HIVRA_DIR"
    say "  Target URL  : $APP_URL"
    say "  Auto HTTPS  : $HIVRA_AUTO_HTTPS"
    say "  From source : $HIVRA_FROM_SOURCE"
    say "  Docker      : $DOCKER_AVAILABLE (compose: $COMPOSE_AVAILABLE)"
    say "  Secret gen  : ${SECRET_RUNTIME:-none}"
  fi
  exit 0
fi

if [ "$HIVRA_AUTO_HTTPS" -eq 1 ] && [ -z "$HIVRA_DOMAIN" ] && [ "$HIVRA_LOCAL" -eq 0 ]; then
  DETECTED_IP="$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
  if [[ "$DETECTED_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    HIVRA_DOMAIN="$(printf '%s' "$DETECTED_IP" | tr '.' '-').sslip.io"
    HIVRA_DOMAIN_EXPLICIT=1
    APP_URL="https://${HIVRA_DOMAIN}"
  else
    die "Could not detect public IPv4 for --auto-https. Pass --domain <fqdn> instead."
  fi
fi

[ "$DOCKER_AVAILABLE" -eq 1 ] || die "Docker is required. Install Docker Desktop, OrbStack, or Docker Engine first."
[ "$COMPOSE_AVAILABLE" -eq 1 ] || die "Docker Compose v2 ('docker compose') is required."
[ -n "$SECRET_RUNTIME" ] || die "Either python3 or node is required to generate installation secrets."

if ! docker info >/dev/null 2>&1; then
  die "Docker daemon is not running. Start Docker and re-run this installer."
fi

WORK_DIR="$HIVRA_DIR"
if [ "$HIVRA_FROM_SOURCE" -eq 1 ]; then
  WORK_DIR="$SCRIPT_DIR"
else
  mkdir -p "$WORK_DIR"
  WORK_DIR="$(cd "$WORK_DIR" && pwd)"
  chmod 700 "$WORK_DIR"
  if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/docker-compose.yml" ] && [ -f "$SCRIPT_DIR/Caddyfile" ]; then
    if [ "$(cd "$SCRIPT_DIR" && pwd)" != "$(cd "$WORK_DIR" && pwd)" ]; then
      cp "$SCRIPT_DIR/docker-compose.yml" "$WORK_DIR/docker-compose.yml"
      cp "$SCRIPT_DIR/Caddyfile" "$WORK_DIR/Caddyfile"
      cp "$SCRIPT_DIR/docker-compose.https.yml" "$WORK_DIR/docker-compose.https.yml"
      [ -f "$SCRIPT_DIR/docker-compose.tunnel.yml" ] && cp "$SCRIPT_DIR/docker-compose.tunnel.yml" "$WORK_DIR/docker-compose.tunnel.yml"
      if [ -f "$SCRIPT_DIR/hivra-panel" ]; then
        cp "$SCRIPT_DIR/hivra-panel" "$WORK_DIR/hivra-panel"
      fi
    fi
    [ -f "$WORK_DIR/hivra-panel" ] && chmod 755 "$WORK_DIR/hivra-panel"
  else
    command -v curl >/dev/null 2>&1 || die "curl is required to download self-host compose files."
    say "Downloading Hivra self-host compose configuration into $WORK_DIR..."
    curl -fsSL --connect-timeout 15 --max-time 60 "$HIVRA_RAW_BASE/docker-compose.yml" -o "$WORK_DIR/docker-compose.yml"
    curl -fsSL --connect-timeout 15 --max-time 60 "$HIVRA_RAW_BASE/Caddyfile" -o "$WORK_DIR/Caddyfile"
    curl -fsSL --connect-timeout 15 --max-time 60 "$HIVRA_RAW_BASE/docker-compose.https.yml" -o "$WORK_DIR/docker-compose.https.yml"
    if [ -n "$HIVRA_TUNNEL_TOKEN" ]; then
      curl -fsSL --connect-timeout 15 --max-time 60 "$HIVRA_RAW_BASE/docker-compose.tunnel.yml" -o "$WORK_DIR/docker-compose.tunnel.yml"
    else
      curl -fsSL --connect-timeout 15 --max-time 60 "$HIVRA_RAW_BASE/docker-compose.tunnel.yml" -o "$WORK_DIR/docker-compose.tunnel.yml" || true
    fi
    curl -fsSL --connect-timeout 15 --max-time 60 "$HIVRA_RAW_BASE/hivra-panel" -o "$WORK_DIR/hivra-panel" && chmod 755 "$WORK_DIR/hivra-panel" || true
  fi
  if [ -f "$WORK_DIR/hivra-panel" ]; then
    if [ -w /usr/local/bin ]; then
      ln -sf "$WORK_DIR/hivra-panel" /usr/local/bin/hivra-panel
    else
      mkdir -p "$HOME/.local/bin"
      ln -sf "$WORK_DIR/hivra-panel" "$HOME/.local/bin/hivra-panel"
    fi
  fi
fi

ENV_FILE="$WORK_DIR/.env"

generate_env_python() {
  local py_port=""
  local py_domain=""
  local py_image=""
  if [ "${HIVRA_PORT_EXPLICIT:-0}" -eq 1 ]; then py_port="${HIVRA_PORT:-}"; fi
  if [ "${HIVRA_DOMAIN_EXPLICIT:-0}" -eq 1 ]; then py_domain="${HIVRA_DOMAIN:-}"; fi
  if [ "${HIVRA_IMAGE_EXPLICIT:-0}" -eq 1 ]; then py_image="${HIVRA_IMAGE:-}"; fi
  python3 - "$ENV_FILE" "$py_port" "$py_domain" "$py_image" "${HIVRA_TUNNEL_TOKEN:-}" "${SETUP_CODE_REQ:-}" <<'PYEOF'
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import time

env_path, port_raw, domain, image, tunnel_token, setup_code_req = (
    sys.argv[1],
    sys.argv[2].strip(),
    sys.argv[3].strip(),
    sys.argv[4].strip(),
    sys.argv[5].strip(),
    sys.argv[6].strip(),
)
for label, val in (("domain", domain), ("image", image), ("tunnel_token", tunnel_token)):
    if "\n" in val or "\r" in val:
        raise SystemExit(f"Invalid newline in {label}")
port = int(port_raw) if port_raw else None
public_default = "super-secret-jwt-token-with-at-least-32-characters-long"
default_image = "ghcr.io/ashneil12/hivra:latest"
label_re = re.compile(r"^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$")

def unescape_dq(val: str) -> str:
    return re.sub(
        r"\\([\\\"$nrt])",
        lambda m: {"n": "\n", "r": "\r", "t": "\t"}.get(m.group(1), m.group(1)),
        val,
    )

def format_env_val(val: str) -> str:
    s = str(val)
    if re.search(r"""[\s#"'\\$\r\n\t]""", s):
        escaped = (
            s.replace("\\", "\\\\")
            .replace('"', '\\"')
            .replace("$", "\\$")
            .replace("\n", "\\n")
            .replace("\r", "\\r")
            .replace("\t", "\\t")
        )
        return f'"{escaped}"'
    return s

existing = {}
if os.path.exists(env_path):
    with open(env_path, "r", encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip()
            if len(v) >= 2 and v.startswith('"') and v.endswith('"'):
                v = unescape_dq(v[1:-1])
            elif len(v) >= 2 and v.startswith("'") and v.endswith("'"):
                v = v[1:-1]
            existing[k] = v

generated = set()
def keep_or_gen(key, nbytes=32, min_len=1):
    val = existing.get(key, "").strip()
    if val and val != public_default and len(val) >= min_len:
        return val
    generated.add(key)
    return secrets.token_hex(nbytes)

def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")

def make_service_jwt(secret: str) -> str:
    if len(secret) < 32:
        raise ValueError("POSTGREST_JWT_SECRET must be at least 32 characters.")
    header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = b64url(json.dumps({"role": "service_role", "iss": "hivra-self-host", "iat": int(time.time())}, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header}.{payload}"
    sig = b64url(hmac.new(secret.encode("utf-8"), signing_input.encode("utf-8"), hashlib.sha256).digest())
    return f"{signing_input}.{sig}"

pg_pass = keep_or_gen("POSTGRES_PASSWORD", 24)
pgrst_secret = keep_or_gen("POSTGREST_JWT_SECRET", 32, min_len=32)
if existing.get("SUPABASE_SERVICE_ROLE_KEY", "").strip() and "POSTGREST_JWT_SECRET" not in generated:
    service_key = existing["SUPABASE_SERVICE_ROLE_KEY"].strip()
else:
    service_key = make_service_jwt(pgrst_secret)

local_jwt = keep_or_gen("HIVRA_LOCAL_JWT_SECRET", 32, min_len=32)
if local_jwt == pgrst_secret:
    local_jwt = secrets.token_hex(32)

effective_domain = (domain or existing.get("HIVRA_DOMAIN", "")).strip()
effective_tunnel = (tunnel_token or existing.get("CLOUDFLARE_TUNNEL_TOKEN", "")).strip()
if effective_domain:
    if len(effective_domain) > 253 or any(not label_re.match(lbl) for lbl in effective_domain.split(".")):
        raise ValueError(f"Invalid domain: {effective_domain}")
effective_port = port if port is not None else int(existing.get("HIVRA_PORT", "3000") or "3000")
if effective_port < 1 or effective_port > 65535:
    raise ValueError(f"Invalid port: {effective_port}")
effective_image = (image or existing.get("HIVRA_IMAGE", "") or default_image).strip()
if not effective_image or re.search(r"""[\s"'\r\n]""", effective_image):
    raise ValueError(f"Invalid image reference: {effective_image}")
effective_setup_req = setup_code_req or existing.get("HIVRA_SETUP_CODE_REQUIRED", "").strip() or ("1" if (effective_domain or effective_tunnel) else "0")
app_url = f"https://{effective_domain}" if effective_domain else f"http://127.0.0.1:{effective_port}"
merged = dict(existing)
merged.update({
    "HIVRA_IMAGE": effective_image,
    "HIVRA_PORT": str(effective_port),
    "HIVRA_BIND_HOST": existing.get("HIVRA_BIND_HOST") or "127.0.0.1",
    "HIVRA_DOMAIN": effective_domain,
    "HIVRA_CADDY_ADDRESS": ":80" if effective_tunnel else (effective_domain or ":80"),
    "NEXT_PUBLIC_APP_URL": app_url,
    "NEXT_PUBLIC_SITE_URL": app_url,
    "HIVRA_SETUP_CODE_REQUIRED": effective_setup_req,
    "POSTGRES_USER": existing.get("POSTGRES_USER") or "postgres",
    "POSTGRES_DB": existing.get("POSTGRES_DB") or "hivra",
    "POSTGRES_PASSWORD": pg_pass,
    "POSTGREST_JWT_SECRET": pgrst_secret,
    "SUPABASE_SERVICE_ROLE_KEY": service_key,
    "HIVRA_LOCAL_JWT_SECRET": local_jwt,
    "ENCRYPTION_KEY": keep_or_gen("ENCRYPTION_KEY", 32),
    "CHAT_ENCRYPTION_KEY": keep_or_gen("CHAT_ENCRYPTION_KEY", 32),
    "API_SERVER_KEY": keep_or_gen("API_SERVER_KEY", 32),
    "CRON_SECRET": keep_or_gen("CRON_SECRET", 32),
    "LAUNCH_FINGERPRINT_KEY": keep_or_gen("LAUNCH_FINGERPRINT_KEY", 32),
})
if effective_tunnel:
    merged["CLOUDFLARE_TUNNEL_TOKEN"] = effective_tunnel

os.makedirs(os.path.dirname(os.path.abspath(env_path)), mode=0o700, exist_ok=True)
tmp_path = f"{env_path}.tmp.{os.getpid()}.{secrets.token_hex(4)}"
fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write("# Hivra self-host environment (generated automatically; mode 0600).\n")
        fh.write("# Re-running install.sh preserves existing secret values.\n\n")
        for k, v in merged.items():
            fh.write(f"{k}={format_env_val(v)}\n")
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, env_path)
    os.chmod(env_path, 0o600)
except Exception:
    try:
        os.unlink(tmp_path)
    except OSError:
        pass
    raise
PYEOF
}

say "Ensuring installation secrets in $ENV_FILE (0600)..."
SETUP_CODE_REQ=""
if [ "$HIVRA_LOCAL" -eq 1 ]; then
  SETUP_CODE_REQ="0"
elif [ "$HIVRA_DOMAIN_EXPLICIT" -eq 1 ] || [ "$HIVRA_TUNNEL_EXPLICIT" -eq 1 ]; then
  if [ -n "$HIVRA_DOMAIN" ] || [ -n "$HIVRA_TUNNEL_TOKEN" ]; then
    SETUP_CODE_REQ="1"
  else
    SETUP_CODE_REQ="0"
  fi
fi

GEN_SECRETS_SCRIPT=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/scripts/generate-secrets.mjs" ]; then
  GEN_SECRETS_SCRIPT="$SCRIPT_DIR/scripts/generate-secrets.mjs"
elif [ "$SECRET_RUNTIME" = "node" ] && command -v curl >/dev/null 2>&1; then
  mkdir -p "$WORK_DIR/scripts"
  if curl -fsSL --connect-timeout 15 --max-time 60 "$HIVRA_RAW_BASE/scripts/generate-secrets.mjs" -o "$WORK_DIR/scripts/generate-secrets.mjs"; then
    GEN_SECRETS_SCRIPT="$WORK_DIR/scripts/generate-secrets.mjs"
  fi
fi

if [ "$SECRET_RUNTIME" = "node" ] && [ -n "$GEN_SECRETS_SCRIPT" ]; then
  NODE_ARGS=(--out "$ENV_FILE")
  if [ -n "$SETUP_CODE_REQ" ]; then
    NODE_ARGS+=(--setup-code-required "$SETUP_CODE_REQ")
  fi
  if [ "$HIVRA_PORT_EXPLICIT" -eq 1 ]; then
    NODE_ARGS+=(--port "$HIVRA_PORT")
  fi
  if [ "$HIVRA_IMAGE_EXPLICIT" -eq 1 ]; then
    NODE_ARGS+=(--image "$HIVRA_IMAGE")
  fi
  if [ "$HIVRA_DOMAIN_EXPLICIT" -eq 1 ] && [ -n "$HIVRA_DOMAIN" ]; then
    NODE_ARGS+=(--domain "$HIVRA_DOMAIN")
  fi
  if [ -n "$HIVRA_TUNNEL_TOKEN" ]; then
    NODE_ARGS+=(--tunnel-token "$HIVRA_TUNNEL_TOKEN")
  fi
  node "$GEN_SECRETS_SCRIPT" "${NODE_ARGS[@]}" >/dev/null
elif command -v python3 >/dev/null 2>&1; then
  generate_env_python
else
  die "Could not load generate-secrets.mjs for node and python3 is unavailable."
fi

read_env_value() {
  local key="$1"
  local file="$2"
  local raw=""
  raw="$( (grep -E "^${key}=" "$file" || true) | tail -n 1 | cut -d= -f2- | tr -d '\r' )"
  if [[ "$raw" == \"*\" ]] && [ "${#raw}" -ge 2 ]; then
    raw="${raw:1:${#raw}-2}"
  elif [[ "$raw" == \'*\' ]] && [ "${#raw}" -ge 2 ]; then
    raw="${raw:1:${#raw}-2}"
  fi
  printf '%s' "$raw"
}

EFFECTIVE_DOMAIN="$HIVRA_DOMAIN"
if [ -z "$EFFECTIVE_DOMAIN" ] && [ -f "$ENV_FILE" ]; then
  EFFECTIVE_DOMAIN="$(read_env_value HIVRA_DOMAIN "$ENV_FILE")"
fi
EFFECTIVE_TUNNEL_TOKEN="$HIVRA_TUNNEL_TOKEN"
if [ -z "$EFFECTIVE_TUNNEL_TOKEN" ] && [ -f "$ENV_FILE" ]; then
  EFFECTIVE_TUNNEL_TOKEN="$(read_env_value CLOUDFLARE_TUNNEL_TOKEN "$ENV_FILE")"
fi
EFFECTIVE_PORT="$HIVRA_PORT"
if [ -f "$ENV_FILE" ]; then
  ENV_PORT="$(read_env_value HIVRA_PORT "$ENV_FILE")"
  if [ -n "$ENV_PORT" ]; then
    EFFECTIVE_PORT="$ENV_PORT"
  fi
fi
if [ -n "$EFFECTIVE_DOMAIN" ]; then
  APP_URL="https://${EFFECTIVE_DOMAIN}"
else
  APP_URL="http://127.0.0.1:${EFFECTIVE_PORT}"
fi

COMPOSE_FILES=(-f "$WORK_DIR/docker-compose.yml")
if [ "$HIVRA_FROM_SOURCE" -eq 1 ]; then
  COMPOSE_FILES+=(-f "$WORK_DIR/docker-compose.build.yml")
fi
if [ -n "$EFFECTIVE_TUNNEL_TOKEN" ] && [ -f "$WORK_DIR/docker-compose.tunnel.yml" ]; then
  COMPOSE_FILES+=(-f "$WORK_DIR/docker-compose.tunnel.yml")
elif [ -n "$EFFECTIVE_DOMAIN" ]; then
  COMPOSE_FILES+=(-f "$WORK_DIR/docker-compose.https.yml")
fi

say "Starting Hivra self-host stack..."
if [ "$HIVRA_FROM_SOURCE" -eq 1 ]; then
  docker compose "${COMPOSE_FILES[@]}" --env-file "$ENV_FILE" up -d --build
else
  docker compose "${COMPOSE_FILES[@]}" --env-file "$ENV_FILE" pull
  docker compose "${COMPOSE_FILES[@]}" --env-file "$ENV_FILE" up -d
fi

HEALTH_URL="http://127.0.0.1:${EFFECTIVE_PORT}/api/self-host/health"
if [ -n "$EFFECTIVE_DOMAIN" ]; then
  HEALTH_URL="https://${EFFECTIVE_DOMAIN}/api/self-host/health"
fi

say "Waiting for Hivra health check (${HEALTH_URL})..."
HEALTHY=0
for _ in $(seq 1 60); do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 2
done

if [ "$HEALTHY" -ne 1 ]; then
  die "Hivra containers started, but ${HEALTH_URL} did not report healthy within 120 seconds. Check: docker compose -f ${WORK_DIR}/docker-compose.yml logs hivra"
fi

PENDING_SETUP_CODE="$(docker compose "${COMPOSE_FILES[@]}" --env-file "$ENV_FILE" exec -T hivra node /app/self-host/scripts/setup-code.mjs show 2>/dev/null | tr -d '\r' | tail -n 1 || true)"

if [ "$HIVRA_JSON" -eq 1 ]; then
  printf '{"ok":true,"installDir":"%s","appUrl":"%s","healthUrl":"%s","status":"healthy","setupCode":%s}\n' \
    "$(json_escape "$WORK_DIR")" "$(json_escape "$APP_URL")" "$(json_escape "$HEALTH_URL")" \
    "$([ -n "$PENDING_SETUP_CODE" ] && printf '"%s"' "$(json_escape "$PENDING_SETUP_CODE")" || printf 'null')"
else
  say ""
  say "READY  Hivra is running at ${APP_URL}"
  if [ -n "$PENDING_SETUP_CODE" ]; then
    say "Code:  ${PENDING_SETUP_CODE} (enter this on the first-run setup screen)"
  fi
  say "Next:  Open ${APP_URL} in your browser to create your operator account."
  say "CLI:   hivra-panel status | logs | backup | upgrade | setup-code"
fi
