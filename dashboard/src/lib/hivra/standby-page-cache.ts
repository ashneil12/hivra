import { shellQuote } from "@/lib/hivra/proxmox-target";

export const HIVRA_PAGE_CACHE_WARM_PREFIX = "HIVRA_PAGE_CACHE_WARM_V1 ";
export const HIVRA_RESTORE_HYGIENE_PREFIX = "HIVRA_RESTORE_HYGIENE_V1 ";

const DEFAULT_MAX_PATHS = 24;
const DEFAULT_MAX_BYTES_PER_FILE = 16 * 1024 * 1024;
const MIN_EPOCH_SECONDS = 1_600_000_000;
const MAX_EPOCH_SECONDS = 4_102_444_800;
const SAFE_ABS_PATH_RE = /^\/[a-zA-Z0-9/_@.+:-]{1,240}$/;

const BASE_PREWARM_PATHS = Object.freeze([
  "/usr/bin/node",
  "/usr/bin/python3",
  "/usr/bin/docker",
  "/usr/sbin/qemu-ga",
  "/bin/bash",
]);

const RUNTIME_PREWARM_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  hermes: ["/usr/local/bin/hermes", "/opt/hivra/hermes/index.js"],
  "claude-code": ["/usr/local/bin/claude", "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"],
  codex: ["/usr/local/bin/codex", "/usr/local/lib/node_modules/@openai/codex/bin/codex.js"],
  openclaw: ["/usr/local/bin/openclaw", "/opt/openclaw/dist/index.js"],
  "agent-zero": ["/opt/agent-zero/run_ui.py", "/opt/agent-zero/.venv/bin/python"],
});

export interface ResolvePrewarmPathsOptions {
  extraPaths?: readonly string[];
  maxPaths?: number;
}

export interface StandbyPageCacheWarmInput {
  vmid: number;
  runtimeId: string;
  extraPaths?: readonly string[];
  maxBytesPerFile?: number;
  qgaTimeoutSeconds?: number;
}

export interface StandbyPageCacheWarmReceipt {
  ok: boolean;
  vmid: number;
  runtimeId: string;
  method: "vmtouch" | "head" | "none";
  warmedCount: number;
  missingCount: number;
  durationMs: number;
  reason?: string;
}

export interface PostRestoreEntropyAndClockInput {
  vmid: number;
  epochSeconds?: number;
  qgaTimeoutSeconds?: number;
}

export interface PostRestoreHygieneReceipt {
  ok: boolean;
  vmid: number;
  entropyMethod: "ioctl_rndaddentropy" | "urandom_write" | "failed";
  entropyBytes: number;
  clockSynced: boolean;
  guestEpochSeconds: number;
  reason?: string;
}

function validateVmid(vmid: number): number {
  if (!Number.isInteger(vmid) || vmid < 100 || vmid > 999_999_999) {
    throw new Error(`Invalid vmid: ${String(vmid)}`);
  }
  return vmid;
}

function validateRuntimeId(runtimeId: string): string {
  const clean = typeof runtimeId === "string" ? runtimeId.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(clean)) {
    throw new Error(`Invalid runtimeId: ${String(runtimeId)}`);
  }
  return clean;
}

function validateSafeGuestPath(rawPath: string): string {
  if (typeof rawPath !== "string" || !SAFE_ABS_PATH_RE.test(rawPath) || rawPath.includes("..")) {
    throw new Error(`Unsafe guest prewarm path: ${String(rawPath)}`);
  }
  return rawPath;
}

export function resolveRuntimePrewarmPaths(
  runtimeId: string,
  options: ResolvePrewarmPathsOptions = {},
): string[] {
  const cleanRuntime = validateRuntimeId(runtimeId);
  const maxPaths = options.maxPaths ?? DEFAULT_MAX_PATHS;
  if (!Number.isInteger(maxPaths) || maxPaths < 1 || maxPaths > 64) {
    throw new Error("maxPaths must be an integer between 1 and 64");
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (p: string) => {
    const valid = validateSafeGuestPath(p);
    if (!seen.has(valid) && ordered.length < maxPaths) {
      seen.add(valid);
      ordered.push(valid);
    }
  };
  for (const p of RUNTIME_PREWARM_PATHS[cleanRuntime] ?? []) push(p);
  for (const p of BASE_PREWARM_PATHS) push(p);
  for (const p of options.extraPaths ?? []) push(p);
  return ordered;
}

function buildQgaJsonUnwrapperPy(prefix: string, fallbackObj: Record<string, unknown>): string {
  const fallbackJson = JSON.stringify(fallbackObj);
  return [
    "import json, sys",
    `PREFIX = ${JSON.stringify(prefix)}`,
    `FALLBACK = json.loads(${JSON.stringify(fallbackJson)})`,
    "raw = sys.stdin.read()",
    "try:",
    "    data = json.loads(raw)",
    "except Exception:",
    "    FALLBACK['reason'] = 'qga_invalid_json'",
    "    print(PREFIX + json.dumps(FALLBACK))",
    "    raise SystemExit(1)",
    "out_data = str(data.get('out-data', ''))",
    "if out_data:",
    "    sys.stdout.write(out_data)",
    "    if not out_data.endswith('\\n'):",
    "        sys.stdout.write('\\n')",
    "exited = bool(data.get('exited', 0))",
    "exitcode = data.get('exitcode', 1)",
    "if not exited or exitcode != 0:",
    "    has_receipt = any(line.lstrip().startswith(PREFIX) for line in out_data.splitlines())",
    "    if not has_receipt:",
    "        FALLBACK['reason'] = 'qga_guest_timeout' if not exited else f'qga_guest_exit_{exitcode}'",
    "        print(PREFIX + json.dumps(FALLBACK))",
    "    raise SystemExit(1)",
  ].join("\n");
}

export function buildStandbyPageCacheWarmScript(input: StandbyPageCacheWarmInput): string {
  const vmid = validateVmid(input.vmid);
  const runtimeId = validateRuntimeId(input.runtimeId);
  const maxBytes = input.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
  if (!Number.isInteger(maxBytes) || maxBytes < 4096 || maxBytes > 128 * 1024 * 1024) {
    throw new Error("maxBytesPerFile must be between 4096 and 128 MiB");
  }
  const qgaTimeout = input.qgaTimeoutSeconds ?? 25;
  if (!Number.isInteger(qgaTimeout) || qgaTimeout < 5 || qgaTimeout > 120) {
    throw new Error("qgaTimeoutSeconds must be between 5 and 120");
  }
  const paths = resolveRuntimePrewarmPaths(runtimeId, { extraPaths: input.extraPaths });
  const quotedPaths = paths.map((p) => shellQuote(p)).join(" ");

  const guestCmd = [
    "set -euo pipefail",
    "START_MS=$(date +%s%3N 2>/dev/null || echo 0)",
    'case "$START_MS" in ""|*[!0-9]*) START_MS=0 ;; esac',
    "WARMED=0",
    "MISSING=0",
    'METHOD="none"',
    "if command -v vmtouch >/dev/null 2>&1; then",
    '  METHOD="vmtouch"',
    `  for p in ${quotedPaths}; do`,
    '    if [ -f "$p" ]; then',
    '      vmtouch -q -t "$p" >/dev/null 2>&1 && WARMED=$((WARMED + 1)) || true',
    "    else",
    "      MISSING=$((MISSING + 1))",
    "    fi",
    "  done",
    "else",
    '  METHOD="head"',
    `  for p in ${quotedPaths}; do`,
    '    if [ -f "$p" ]; then',
    `      head -c ${maxBytes} "$p" >/dev/null 2>&1 && WARMED=$((WARMED + 1)) || true`,
    "    else",
    "      MISSING=$((MISSING + 1))",
    "    fi",
    "  done",
    "fi",
    "END_MS=$(date +%s%3N 2>/dev/null || echo 0)",
    'case "$END_MS" in ""|*[!0-9]*) END_MS=0 ;; esac',
    "DUR=$((END_MS - START_MS))",
    'if [ "$DUR" -lt 0 ]; then DUR=0; fi',
    `printf '${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":${vmid},"runtimeId":"${runtimeId}","method":"%s","warmedCount":%d,"missingCount":%d,"durationMs":%d}\n' "$METHOD" "$WARMED" "$MISSING" "$DUR"`,
  ].join("\n");

  const guestCmdB64 = Buffer.from(guestCmd, "utf8").toString("base64");
  const unwrapB64 = Buffer.from(
    buildQgaJsonUnwrapperPy(HIVRA_PAGE_CACHE_WARM_PREFIX, {
      ok: false,
      vmid,
      runtimeId,
      method: "none",
      warmedCount: 0,
      missingCount: 0,
      durationMs: 0,
      reason: "qga_exec_failed",
    }),
    "utf8",
  ).toString("base64");

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "QGA_ERR=$(mktemp)",
    'trap "rm -f \"$QGA_ERR\"" EXIT',
    `QGA_OUT=$(timeout ${qgaTimeout + 5} qm guest exec ${vmid} --timeout ${qgaTimeout} -- /bin/bash -lc ${shellQuote(`echo ${guestCmdB64} | base64 -d | /bin/bash`)} 2>"$QGA_ERR") || {`,
    `  printf '${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":false,"vmid":${vmid},"runtimeId":"${runtimeId}","method":"none","warmedCount":0,"missingCount":0,"durationMs":0,"reason":"qga_exec_failed"}\n'`,
    "  exit 1",
    "}",
    `printf "%s\n" "$QGA_OUT" | python3 -c "$(echo ${unwrapB64} | base64 -d)"`,
  ].join("\n");
}

export function buildPostRestoreEntropyAndClockScript(input: PostRestoreEntropyAndClockInput): string {
  const vmid = validateVmid(input.vmid);
  const qgaTimeout = input.qgaTimeoutSeconds ?? 20;
  if (!Number.isInteger(qgaTimeout) || qgaTimeout < 5 || qgaTimeout > 120) {
    throw new Error("qgaTimeoutSeconds must be between 5 and 120");
  }
  if (input.epochSeconds !== undefined) {
    if (!Number.isInteger(input.epochSeconds) || input.epochSeconds < MIN_EPOCH_SECONDS || input.epochSeconds > MAX_EPOCH_SECONDS) {
      throw new Error(`Invalid epochSeconds: must be Unix seconds in ${MIN_EPOCH_SECONDS}..${MAX_EPOCH_SECONDS}`);
    }
  }
  const epochExpr = input.epochSeconds !== undefined ? String(input.epochSeconds) : "$(date -u +%s)";

  const guestPy = [
    "import fcntl, json, struct, subprocess, sys, time",
    "RNDADDENTROPY = 0x40085203",
    "seed_hex = sys.stdin.read().strip()",
    "if len(seed_hex) != 128:",
    "    raise SystemExit('invalid_seed_length')",
    "seed = bytes.fromhex(seed_hex)",
    "method = 'failed'",
    "try:",
    "    with open('/dev/urandom', 'wb') as f:",
    "        payload = struct.pack('ii64s', len(seed) * 8, len(seed), seed)",
    "        fcntl.ioctl(f.fileno(), RNDADDENTROPY, payload)",
    "    method = 'ioctl_rndaddentropy'",
    "except OSError:",
    "    try:",
    "        with open('/dev/urandom', 'wb') as f:",
    "            f.write(seed)",
    "        method = 'urandom_write'",
    "    except OSError:",
    "        method = 'failed'",
    "target_epoch = int(sys.argv[1])",
    "clock_synced = False",
    "try:",
    "    r = subprocess.run(['date', '-u', '-s', f'@{target_epoch}'], capture_output=True, timeout=10)",
    "    if r.returncode == 0:",
    "        clock_synced = True",
    "except (OSError, subprocess.TimeoutExpired):",
    "    clock_synced = False",
    "try:",
    "    subprocess.run(['chronyc', 'makestep'], capture_output=True, timeout=10)",
    "except (OSError, subprocess.TimeoutExpired):",
    "    pass",
    "ok = bool(clock_synced and method != 'failed')",
    "receipt = {",
    "    'ok': ok,",
    `    'vmid': ${vmid},`,
    "    'entropyMethod': method,",
    "    'entropyBytes': len(seed) if method != 'failed' else 0,",
    "    'clockSynced': clock_synced,",
    "    'guestEpochSeconds': int(time.time()),",
    "}",
    "if not ok:",
    "    receipt['reason'] = 'entropy_reseed_failed' if method == 'failed' else 'clock_sync_failed'",
    `print('${HIVRA_RESTORE_HYGIENE_PREFIX}' + json.dumps(receipt))`,
    "raise SystemExit(0 if ok else 1)",
  ].join("\n");

  const guestPyB64 = Buffer.from(guestPy, "utf8").toString("base64");
  const unwrapB64 = Buffer.from(
    buildQgaJsonUnwrapperPy(HIVRA_RESTORE_HYGIENE_PREFIX, {
      ok: false,
      vmid,
      entropyMethod: "failed",
      entropyBytes: 0,
      clockSynced: false,
      guestEpochSeconds: 0,
      reason: "qga_exec_failed",
    }),
    "utf8",
  ).toString("base64");

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "QGA_ERR=$(mktemp)",
    'trap "rm -f \"$QGA_ERR\"" EXIT',
    "IFS= read -r SEED_HEX || true",
    'if ! printf "%s" "$SEED_HEX" | grep -Eq "^[0-9a-fA-F]{128}$"; then',
    `  printf '${HIVRA_RESTORE_HYGIENE_PREFIX}{"ok":false,"vmid":${vmid},"entropyMethod":"failed","entropyBytes":0,"clockSynced":false,"guestEpochSeconds":0,"reason":"invalid_stdin_seed"}\n'`,
    "  exit 1",
    "fi",
    `TARGET_EPOCH="${epochExpr}"`,
    `QGA_OUT=$(printf "%s\n" "$SEED_HEX" | timeout ${qgaTimeout + 5} qm guest exec ${vmid} --timeout ${qgaTimeout} --pass-stdin 1 -- /bin/bash -lc ${shellQuote(`python3 -c "$(echo ${guestPyB64} | base64 -d)" "$1"`)} -- "$TARGET_EPOCH" 2>"$QGA_ERR") || {`,
    `  printf '${HIVRA_RESTORE_HYGIENE_PREFIX}{"ok":false,"vmid":${vmid},"entropyMethod":"failed","entropyBytes":0,"clockSynced":false,"guestEpochSeconds":0,"reason":"qga_exec_failed"}\n'`,
    "  exit 1",
    "}",
    `printf "%s\n" "$QGA_OUT" | python3 -c "$(echo ${unwrapB64} | base64 -d)"`,
  ].join("\n");
}

function parsePrefixedReceipt<T>(stdout: string, prefix: string): T | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trimStart();
    if (!trimmed.startsWith(prefix)) continue;
    const rawJson = trimmed.slice(prefix.length).trim();
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as T;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

export function parseStandbyPageCacheWarmReceipt(stdout: string): StandbyPageCacheWarmReceipt | null {
  const r = parsePrefixedReceipt<Record<string, unknown>>(stdout, HIVRA_PAGE_CACHE_WARM_PREFIX);
  if (!r || typeof r.ok !== "boolean" || !isNonNegInt(r.vmid) || typeof r.runtimeId !== "string") {
    return null;
  }
  if (r.method !== "vmtouch" && r.method !== "head" && r.method !== "none") return null;
  if (!isNonNegInt(r.warmedCount) || !isNonNegInt(r.missingCount) || !isNonNegInt(r.durationMs)) {
    return null;
  }
  return {
    ok: r.ok,
    vmid: r.vmid,
    runtimeId: r.runtimeId,
    method: r.method,
    warmedCount: r.warmedCount,
    missingCount: r.missingCount,
    durationMs: r.durationMs,
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}

export function parsePostRestoreHygieneReceipt(stdout: string): PostRestoreHygieneReceipt | null {
  const r = parsePrefixedReceipt<Record<string, unknown>>(stdout, HIVRA_RESTORE_HYGIENE_PREFIX);
  if (!r || typeof r.ok !== "boolean" || !isNonNegInt(r.vmid) || typeof r.clockSynced !== "boolean") {
    return null;
  }
  if (r.entropyMethod !== "ioctl_rndaddentropy" && r.entropyMethod !== "urandom_write" && r.entropyMethod !== "failed") {
    return null;
  }
  if (!isNonNegInt(r.entropyBytes) || !isNonNegInt(r.guestEpochSeconds)) return null;
  return {
    ok: r.ok,
    vmid: r.vmid,
    entropyMethod: r.entropyMethod,
    entropyBytes: r.entropyBytes,
    clockSynced: r.clockSynced,
    guestEpochSeconds: r.guestEpochSeconds,
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}
