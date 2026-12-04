import { shellQuote } from "@/lib/hivra/proxmox-target";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

export const HIVRA_S3_MOUNT_RECEIPT_PREFIX = "HIVRA_S3_MOUNT_RECEIPT_V1 ";
export const HIVRA_S3_UNMOUNT_RECEIPT_PREFIX = "HIVRA_S3_UNMOUNT_RECEIPT_V1 ";
export const HIVRA_RCLONE_INSTALL_DIR = "/usr/local/lib/hivra/rclone";

export const RCLONE_PIN = Object.freeze({
  version: "1.68.2",
  amd64Url: "https://github.com/rclone/rclone/releases/download/v1.68.2/rclone-v1.68.2-linux-amd64.zip",
  amd64Sha256: "0e6fa18051e67fc600d803a2dcb10ddedb092247fc6eee61be97f64ec080a13c",
  arm64Url: "https://github.com/rclone/rclone/releases/download/v1.68.2/rclone-v1.68.2-linux-arm64.zip",
  arm64Sha256: "c6e9d4cf9c88b279f6ad80cd5675daebc068e404890fa7e191412c1bc7a4ac5f",
});

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const MOUNT_POINT_RE = /^\/mnt\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const REGION_RE = /^[a-z0-9-]{1,32}$/;
const PREFIX_SEGMENT_RE = /^[a-zA-Z0-9._@+-]{1,128}$/;

export interface S3BucketCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface S3BucketMountInput {
  bucket: string;
  prefix?: string;
  mountPoint: string;
  endpoint: string;
  region?: string;
  readOnly?: boolean;
  allowPrivateEndpoint?: boolean;
  credentials?: S3BucketCredentials;
}

export interface S3BucketMountPayload {
  script: string;
  stdin: string;
  mountPoint: string;
  rclonePin: typeof RCLONE_PIN;
}

export interface S3BucketMountReceipt {
  ok: boolean;
  mountPoint: string;
  bucket: string;
  readOnly: boolean;
  rcloneVersion?: string;
  installedOnDemand?: boolean;
  reason?: string;
}

export interface S3BucketUnmountReceipt {
  ok: boolean;
  mountPoint: string;
  wasMounted: boolean;
  reason?: string;
}

function trimSlashesLinear(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(start, end);
}

function trimTrailingDotsLinear(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46) end -= 1;
  return value.slice(0, end);
}

export function validateS3MountPoint(mountPoint: string): string {
  const trimmed = typeof mountPoint === "string" ? mountPoint.trim() : "";
  if (!MOUNT_POINT_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error("Invalid mountPoint: must match ^/mnt/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");
  }
  return trimmed;
}

export function validateS3BucketName(bucket: string): string {
  const trimmed = typeof bucket === "string" ? bucket.trim() : "";
  if (!BUCKET_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error("Invalid S3 bucket name");
  }
  return trimmed;
}

export function validateS3Prefix(prefix?: string): string {
  if (!prefix) return "";
  const normalized = trimSlashesLinear(prefix.trim());
  if (!normalized) return "";
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === ".." || !PREFIX_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid S3 prefix segment: ${seg}`);
    }
  }
  return segments.join("/");
}

export function validateS3Endpoint(endpoint: string, allowPrivateEndpoint = false): string {
  const trimmed = typeof endpoint === "string" ? endpoint.trim() : "";
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) {
    throw new Error("Invalid S3 endpoint URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid S3 endpoint URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("S3 endpoint must use http or https");
  }
  if (!allowPrivateEndpoint) {
    const normalizedHost = trimTrailingDotsLinear(parsed.hostname.toLowerCase());
    if (normalizedHost === "localhost" || normalizedHost.endsWith(".localhost") || normalizedHost === "ip6-localhost") {
      throw new Error("Unsafe S3 endpoint URL: loopback_alias");
    }
    const safety = checkOutboundUrlSafety(trimmed);
    if (!safety.ok) {
      throw new Error(`Unsafe S3 endpoint URL: ${safety.reason}`);
    }
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
}

function assertNoNulOrControl(value: string | undefined, label: string): string {
  const v = value ?? "";
  if (/[\r\n\0]/.test(v)) {
    throw new Error(`Invalid S3 credential field: ${label}`);
  }
  return v;
}

export function buildS3BucketMountPayload(input: S3BucketMountInput): S3BucketMountPayload {
  const bucket = validateS3BucketName(input.bucket);
  const prefix = validateS3Prefix(input.prefix);
  const mountPoint = validateS3MountPoint(input.mountPoint);
  const endpoint = validateS3Endpoint(input.endpoint, Boolean(input.allowPrivateEndpoint));
  const region = (input.region ?? "auto").trim().toLowerCase();
  if (!REGION_RE.test(region)) {
    throw new Error("Invalid S3 region");
  }
  const readOnly = input.readOnly !== false;
  const remoteTarget = prefix ? `hivras3:${bucket}/${prefix}` : `hivras3:${bucket}`;

  const stdinPayload = JSON.stringify({
    accessKeyId: assertNoNulOrControl(input.credentials?.accessKeyId, "accessKeyId"),
    secretAccessKey: assertNoNulOrControl(input.credentials?.secretAccessKey, "secretAccessKey"),
    sessionToken: assertNoNulOrControl(input.credentials?.sessionToken, "sessionToken"),
  });

  const vfsCacheMode = readOnly ? "minimal" : "writes";
  const runnerPy = [
    "import json, os, shutil, subprocess, sys, tempfile",
    `PREFIX = ${JSON.stringify(HIVRA_S3_MOUNT_RECEIPT_PREFIX)}`,
    `MOUNT_POINT = ${JSON.stringify(mountPoint)}`,
    `BUCKET = ${JSON.stringify(bucket)}`,
    `READ_ONLY = ${readOnly ? "True" : "False"}`,
    `ENDPOINT = ${JSON.stringify(endpoint)}`,
    `REGION = ${JSON.stringify(region)}`,
    "def emit(ok, **extra):",
    "    obj = {'ok': ok, 'mountPoint': MOUNT_POINT, 'bucket': BUCKET, 'readOnly': READ_ONLY}",
    "    obj.update(extra)",
    "    print(PREFIX + json.dumps(obj))",
    "try:",
    "    creds = json.loads(sys.stdin.read() or '{}')",
    "except Exception:",
    "    emit(False, reason='invalid_stdin_credentials')",
    "    raise SystemExit(1)",
    "if os.path.exists('/proc/mounts'):",
    "    with open('/proc/mounts', 'r', encoding='utf-8', errors='replace') as mf:",
    "        for line in mf:",
    "            parts = line.split()",
    "            if len(parts) >= 2 and parts[1] == MOUNT_POINT:",
    "                emit(False, reason='already_mounted')",
    "                raise SystemExit(1)",
    "try:",
    "    os.makedirs(MOUNT_POINT, mode=0o755, exist_ok=True)",
    "except OSError as exc:",
    "    emit(False, reason=f'mkdir_failed:{exc.errno}')",
    "    raise SystemExit(1)",
    "cfg_dir = tempfile.mkdtemp(prefix='hivra-rclone-')",
    "os.chmod(cfg_dir, 0o700)",
    "cfg_path = os.path.join(cfg_dir, 'rclone.conf')",
    "try:",
    "    lines = ['[hivras3]', 'type = s3', 'provider = Other', 'endpoint = ' + ENDPOINT, 'region = ' + REGION]",
    "    if creds.get('accessKeyId'): lines.append('access_key_id = ' + str(creds['accessKeyId']))",
    "    if creds.get('secretAccessKey'): lines.append('secret_access_key = ' + str(creds['secretAccessKey']))",
    "    if creds.get('sessionToken'): lines.append('session_token = ' + str(creds['sessionToken']))",
    "    fd = os.open(cfg_path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW, 0o600)",
    "    with os.fdopen(fd, 'w', encoding='utf-8') as cf:",
    "        cf.write('\\n'.join(lines) + '\\n')",
    "    clean_env = {k: v for k, v in os.environ.items() if not k.startswith('AWS_') and not k.startswith('RCLONE_')}",
    "    cmd = [",
    "        sys.argv[1], 'mount',",
    `        ${JSON.stringify(remoteTarget)},`,
    "        MOUNT_POINT,",
    "        '--config', cfg_path,",
    "        '--daemon',",
    `        '--vfs-cache-mode', ${JSON.stringify(vfsCacheMode)},`,
    "        '--vfs-cache-max-size', '256M',",
    "        '--dir-cache-time', '30s',",
    "        '-o', 'nosuid,nodev',",
    readOnly ? "        '--read-only'," : "",
    "    ]",
    "    res = subprocess.run(cmd, env=clean_env, capture_output=True, text=True, timeout=30)",
    "    if res.returncode != 0:",
    "        emit(False, reason=(res.stderr or 'rclone_mount_failed').strip()[:200])",
    "        raise SystemExit(1)",
    `    emit(True, rcloneVersion=${JSON.stringify(RCLONE_PIN.version)}, installedOnDemand=(sys.argv[2] == '1'))`,
    "finally:",
    "    shutil.rmtree(cfg_dir, ignore_errors=True)",
  ]
    .filter(Boolean)
    .join("\n");

  const runnerPyB64 = Buffer.from(runnerPy, "utf8").toString("base64");
  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "RECEIPT_EMITTED=0",
    "TMP_DIR=\"\"",
    "on_exit() {",
    "  local code=$?",
    '  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi',
    '  if [ "$RECEIPT_EMITTED" = "0" ] && [ "$code" -ne 0 ]; then',
    `    printf '${HIVRA_S3_MOUNT_RECEIPT_PREFIX}{"ok":false,"mountPoint":${JSON.stringify(mountPoint)},"bucket":${JSON.stringify(bucket)},"readOnly":${readOnly ? "true" : "false"},"reason":"mount_script_failed"}\n'`,
    "  fi",
    "}",
    "trap on_exit EXIT",
    `RCLONE_DIR=${shellQuote(HIVRA_RCLONE_INSTALL_DIR)}`,
    'RCLONE_BIN="${RCLONE_DIR}/rclone"',
    "INSTALLED_ON_DEMAND=0",
    'if [ ! -x "$RCLONE_BIN" ]; then',
    '  [ "$(uname -s)" = "Linux" ] || { echo "unsupported_os" >&2; exit 1; }',
    "  ARCH=$(uname -m)",
    '  case "$ARCH" in',
    "    aarch64|arm64)",
    `      ZIP_URL=${shellQuote(RCLONE_PIN.arm64Url)}`,
    `      ZIP_SHA=${shellQuote(RCLONE_PIN.arm64Sha256)}`,
    "      ;;",
    "    x86_64|amd64)",
    `      ZIP_URL=${shellQuote(RCLONE_PIN.amd64Url)}`,
    `      ZIP_SHA=${shellQuote(RCLONE_PIN.amd64Sha256)}`,
    "      ;;",
    "    *)",
    '      echo "unsupported_arch:$ARCH" >&2; exit 1',
    "      ;;",
    "  esac",
    '  mkdir -p "$RCLONE_DIR"',
    "  (",
    "    flock -w 60 9",
    '    if [ ! -x "$RCLONE_BIN" ]; then',
    "      TMP_DIR=$(mktemp -d)",
    '      curl --connect-timeout 15 --max-time 120 -fsSL "$ZIP_URL" -o "$TMP_DIR/rclone.zip"',
    '      echo "${ZIP_SHA}  $TMP_DIR/rclone.zip" | sha256sum -c - >/dev/null',
    '      python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$TMP_DIR/rclone.zip" "$TMP_DIR/out"',
    '      FOUND=$(find "$TMP_DIR/out" -maxdepth 2 -type f -name rclone | head -n 1)',
    '      install -m 0755 "$FOUND" "${RCLONE_BIN}.tmp.$$"',
    '      mv -f "${RCLONE_BIN}.tmp.$$" "$RCLONE_BIN"',
    '      rm -rf "$TMP_DIR"',
    "    fi",
    '  ) 9>"${RCLONE_DIR}/.install.lock"',
    "  INSTALLED_ON_DEMAND=1",
    "fi",
    "RECEIPT_EMITTED=1",
    `python3 -c "$(echo ${runnerPyB64} | base64 -d)" "$RCLONE_BIN" "$INSTALLED_ON_DEMAND"`,
  ].join("\n");

  return {
    script,
    stdin: `${stdinPayload}\n`,
    mountPoint,
    rclonePin: RCLONE_PIN,
  };
}

export function buildS3BucketUnmountScript(mountPoint: string): string {
  const cleanMount = validateS3MountPoint(mountPoint);
  const qMount = shellQuote(cleanMount);
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `MP=${qMount}`,
    "is_mounted() {",
    "  if [ -r /proc/mounts ] && awk -v mp=\"$MP\" '$2 == mp { found=1 } END { exit !found }' /proc/mounts; then return 0; fi",
    '  mountpoint -q "$MP" 2>/dev/null',
    "}",
    "WAS_MOUNTED=false",
    "if is_mounted; then",
    "  WAS_MOUNTED=true",
    '  fusermount3 -u "$MP" 2>/dev/null || fusermount -u "$MP" 2>/dev/null || umount "$MP" 2>/dev/null || fusermount3 -u -z "$MP" 2>/dev/null || true',
    "  if is_mounted; then",
    `    printf '${HIVRA_S3_UNMOUNT_RECEIPT_PREFIX}{"ok":false,"mountPoint":${JSON.stringify(cleanMount)},"wasMounted":true,"reason":"unmount_failed"}\n'`,
    "    exit 1",
    "  fi",
    "fi",
    `printf '${HIVRA_S3_UNMOUNT_RECEIPT_PREFIX}{"ok":true,"mountPoint":${JSON.stringify(cleanMount)},"wasMounted":%s}\n' "$WAS_MOUNTED"`,
  ].join("\n");
}

function parseReceipt<T>(stdout: string, prefix: string): T | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trimStart();
    if (!trimmed.startsWith(prefix)) continue;
    try {
      const parsed = JSON.parse(trimmed.slice(prefix.length).trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as T;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function parseS3BucketMountReceipt(stdout: string): S3BucketMountReceipt | null {
  const r = parseReceipt<Record<string, unknown>>(stdout, HIVRA_S3_MOUNT_RECEIPT_PREFIX);
  if (
    !r ||
    typeof r.ok !== "boolean" ||
    typeof r.mountPoint !== "string" ||
    typeof r.bucket !== "string" ||
    typeof r.readOnly !== "boolean"
  ) {
    return null;
  }
  return {
    ok: r.ok,
    mountPoint: r.mountPoint,
    bucket: r.bucket,
    readOnly: r.readOnly,
    ...(typeof r.rcloneVersion === "string" ? { rcloneVersion: r.rcloneVersion } : {}),
    ...(typeof r.installedOnDemand === "boolean" ? { installedOnDemand: r.installedOnDemand } : {}),
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}

export function parseS3BucketUnmountReceipt(stdout: string): S3BucketUnmountReceipt | null {
  const r = parseReceipt<Record<string, unknown>>(stdout, HIVRA_S3_UNMOUNT_RECEIPT_PREFIX);
  if (!r || typeof r.ok !== "boolean" || typeof r.mountPoint !== "string" || typeof r.wasMounted !== "boolean") {
    return null;
  }
  return {
    ok: r.ok,
    mountPoint: r.mountPoint,
    wasMounted: r.wasMounted,
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}
