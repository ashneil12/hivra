import { shellQuote } from "@/lib/hivra/proxmox-target";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

export const HIVRA_S3_MOUNT_RECEIPT_PREFIX = "HIVRA_S3_MOUNT_RECEIPT_V1 ";
export const HIVRA_S3_UNMOUNT_RECEIPT_PREFIX = "HIVRA_S3_UNMOUNT_RECEIPT_V1 ";
export const HIVRA_RCLONE_INSTALL_DIR = "/usr/local/lib/hivra/rclone";

export const RCLONE_PIN = Object.freeze({
  version: "1.68.2",
  amd64Url: "https://github.com/rclone/rclone/releases/download/v1.68.2/rclone-v1.68.2-linux-amd64.zip",
  amd64Sha256: "20b5d69492f4183c8d4930227494a4484d3054f301b924984487236f901a3217",
  arm64Url: "https://github.com/rclone/rclone/releases/download/v1.68.2/rclone-v1.68.2-linux-arm64.zip",
  arm64Sha256: "b68f40488e2524f384086f99b7c65a5328d76e9a0f124468416254a4d4c25e1b",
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
  if (allowPrivateEndpoint) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Invalid S3 endpoint URL");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("S3 endpoint must use http or https");
    }
    return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
  }
  const safety = checkOutboundUrlSafety(trimmed);
  if (!safety.ok) {
    throw new Error(`Unsafe S3 endpoint URL: ${safety.reason}`);
  }
  const parsed = new URL(trimmed);
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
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
    accessKeyId: input.credentials?.accessKeyId ?? "",
    secretAccessKey: input.credentials?.secretAccessKey ?? "",
    sessionToken: input.credentials?.sessionToken ?? "",
  });

  const runnerPy = [
    "import json, os, subprocess, sys, time",
    "creds = json.loads(sys.stdin.read() or '{}')",
    "env = dict(os.environ)",
    "env['RCLONE_CONFIG_HIVRAS3_TYPE'] = 's3'",
    "env['RCLONE_CONFIG_HIVRAS3_PROVIDER'] = 'Other'",
    `env['RCLONE_CONFIG_HIVRAS3_ENDPOINT'] = ${JSON.stringify(endpoint)}`,
    `env['RCLONE_CONFIG_HIVRAS3_REGION'] = ${JSON.stringify(region)}`,
    "if creds.get('accessKeyId'):",
    "    env['RCLONE_CONFIG_HIVRAS3_ACCESS_KEY_ID'] = str(creds['accessKeyId'])",
    "if creds.get('secretAccessKey'):",
    "    env['RCLONE_CONFIG_HIVRAS3_SECRET_ACCESS_KEY'] = str(creds['secretAccessKey'])",
    "if creds.get('sessionToken'):",
    "    env['RCLONE_CONFIG_HIVRAS3_SESSION_TOKEN'] = str(creds['sessionToken'])",
    "rclone_bin = sys.argv[1]",
    `mount_point = ${JSON.stringify(mountPoint)}`,
    "os.makedirs(mount_point, mode=0o755, exist_ok=True)",
    "cmd = [",
    "    rclone_bin, 'mount',",
    `    ${JSON.stringify(remoteTarget)},`,
    "    mount_point,",
    "    '--config', '/dev/null',",
    "    '--daemon',",
    "    '--vfs-cache-mode', 'writes',",
    "    '--dir-cache-time', '30s',",
    "    '-o', 'nosuid,nodev',",
    readOnly ? "    '--read-only'," : "",
    "]",
    "res = subprocess.run(cmd, env=env, capture_output=True, text=True)",
    "if res.returncode != 0:",
    `    print(${JSON.stringify(HIVRA_S3_MOUNT_RECEIPT_PREFIX)} + json.dumps({'ok': False, 'mountPoint': mount_point, 'bucket': ${JSON.stringify(bucket)}, 'readOnly': ${readOnly ? "True" : "False"}, 'reason': (res.stderr or 'rclone_mount_failed')[:200]}))`,
    "    raise SystemExit(1)",
    `print(${JSON.stringify(HIVRA_S3_MOUNT_RECEIPT_PREFIX)} + json.dumps({'ok': True, 'mountPoint': mount_point, 'bucket': ${JSON.stringify(bucket)}, 'readOnly': ${readOnly ? "True" : "False"}, 'rcloneVersion': ${JSON.stringify(RCLONE_PIN.version)}, 'installedOnDemand': sys.argv[2] == '1'}))`,
  ]
    .filter(Boolean)
    .join("\n");

  const runnerPyB64 = Buffer.from(runnerPy, "utf8").toString("base64");
  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `RCLONE_DIR=${shellQuote(HIVRA_RCLONE_INSTALL_DIR)}`,
    'RCLONE_BIN="${RCLONE_DIR}/rclone"',
    "INSTALLED_ON_DEMAND=0",
    'if [ ! -x "$RCLONE_BIN" ]; then',
    "  ARCH=$(uname -m)",
    '  if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then',
    `    ZIP_URL=${shellQuote(RCLONE_PIN.arm64Url)}`,
    `    ZIP_SHA=${shellQuote(RCLONE_PIN.arm64Sha256)}`,
    "  else",
    `    ZIP_URL=${shellQuote(RCLONE_PIN.amd64Url)}`,
    `    ZIP_SHA=${shellQuote(RCLONE_PIN.amd64Sha256)}`,
    "  fi",
    "  TMP_DIR=$(mktemp -d)",
    '  trap "rm -rf \"$TMP_DIR\"" EXIT',
    '  curl -fsSL "$ZIP_URL" -o "$TMP_DIR/rclone.zip"',
    '  echo "${ZIP_SHA}  $TMP_DIR/rclone.zip" | sha256sum -c - >/dev/null',
    '  python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$TMP_DIR/rclone.zip" "$TMP_DIR/out"',
    '  mkdir -p "$RCLONE_DIR"',
    '  FOUND=$(find "$TMP_DIR/out" -maxdepth 2 -type f -name rclone | head -n 1)',
    '  install -m 0755 "$FOUND" "$RCLONE_BIN"',
    "  INSTALLED_ON_DEMAND=1",
    "fi",
    `python3 -c "$(echo '${runnerPyB64}' | base64 -d)" "$RCLONE_BIN" "$INSTALLED_ON_DEMAND"`,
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
    "WAS_MOUNTED=false",
    'if mountpoint -q "$MP" 2>/dev/null; then',
    "  WAS_MOUNTED=true",
    '  fusermount3 -u "$MP" 2>/dev/null || fusermount -u "$MP" 2>/dev/null || umount -l "$MP"',
    "fi",
    `printf '${HIVRA_S3_UNMOUNT_RECEIPT_PREFIX}{"ok":true,"mountPoint":${JSON.stringify(cleanMount)},"wasMounted":%s}\n' "$WAS_MOUNTED"`,
  ].join("\n");
}

function parseReceipt<T>(stdout: string, prefix: string): T | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(prefix);
    if (idx === -1) continue;
    try {
      const parsed = JSON.parse(lines[i].slice(idx + prefix.length).trim());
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
  if (!r || typeof r.ok !== "boolean" || typeof r.mountPoint !== "string" || typeof r.bucket !== "string") {
    return null;
  }
  return {
    ok: r.ok,
    mountPoint: r.mountPoint,
    bucket: r.bucket,
    readOnly: Boolean(r.readOnly),
    ...(typeof r.rcloneVersion === "string" ? { rcloneVersion: r.rcloneVersion } : {}),
    ...(typeof r.installedOnDemand === "boolean" ? { installedOnDemand: r.installedOnDemand } : {}),
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}

export function parseS3BucketUnmountReceipt(stdout: string): S3BucketUnmountReceipt | null {
  const r = parseReceipt<Record<string, unknown>>(stdout, HIVRA_S3_UNMOUNT_RECEIPT_PREFIX);
  if (!r || typeof r.ok !== "boolean" || typeof r.mountPoint !== "string") {
    return null;
  }
  return {
    ok: r.ok,
    mountPoint: r.mountPoint,
    wasMounted: Boolean(r.wasMounted),
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}
