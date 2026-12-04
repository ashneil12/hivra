import { shellQuote } from "@/lib/hivra/proxmox-target";

export const HIVRA_PAGE_CACHE_WARM_PREFIX = "HIVRA_PAGE_CACHE_WARM_V1 ";
export const HIVRA_RESTORE_HYGIENE_PREFIX = "HIVRA_RESTORE_HYGIENE_V1 ";

const DEFAULT_MAX_PATHS = 24;
const DEFAULT_MAX_BYTES_PER_FILE = 16 * 1024 * 1024;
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
    "DUR=$((END_MS - START_MS))",
    'if [ "$DUR" -lt 0 ]; then DUR=0; fi',
    `printf '${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":true,"vmid":${vmid},"runtimeId":"${runtimeId}","method":"%s","warmedCount":%d,"missingCount":%d,"durationMs":%d}\n' "$METHOD" "$WARMED" "$MISSING" "$DUR"`,
  ].join("\n");

  const guestCmdB64 = Buffer.from(guestCmd, "utf8").toString("base64");
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `QGA_OUT=$(timeout ${qgaTimeout} qm guest exec ${vmid} -- /bin/bash -lc ${shellQuote(`echo ${guestCmdB64} | base64 -d | /bin/bash`)} 2>&1) || {`,
    `  printf '${HIVRA_PAGE_CACHE_WARM_PREFIX}{"ok":false,"vmid":${vmid},"runtimeId":"${runtimeId}","method":"none","warmedCount":0,"missingCount":0,"durationMs":0,"reason":"qga_exec_failed"}\n'`,
    "  exit 1",
    "}",
    'printf "%s\n" "$QGA_OUT" | python3 -c "import json,sys; d=json.load(sys.stdin); sys.stdout.write(d.get(\'out-data\',\'\'))"',
  ].join("\n");
}

export function buildPostRestoreEntropyAndClockScript(input: PostRestoreEntropyAndClockInput): string {
  const vmid = validateVmid(input.vmid);
  const qgaTimeout = input.qgaTimeoutSeconds ?? 20;
  if (!Number.isInteger(qgaTimeout) || qgaTimeout < 5 || qgaTimeout > 120) {
    throw new Error("qgaTimeoutSeconds must be between 5 and 120");
  }
  const epochExpr =
    typeof input.epochSeconds === "number" && Number.isInteger(input.epochSeconds) && input.epochSeconds > 1_600_000_000
      ? String(input.epochSeconds)
      : "$(date -u +%s)";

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
    "    with open('/dev/urandom', 'wb') as f:",
    "        f.write(seed)",
    "    method = 'urandom_write'",
    "target_epoch = int(sys.argv[1])",
    "clock_synced = False",
    "r = subprocess.run(['date', '-u', '-s', f'@{target_epoch}'], capture_output=True)",
    "if r.returncode == 0:",
    "    clock_synced = True",
    "try:",
    "    subprocess.run(['chronyc', 'makestep'], capture_output=True)",
    "except OSError:",
    "    pass",
    `print('${HIVRA_RESTORE_HYGIENE_PREFIX}' + json.dumps({'ok': True, 'vmid': ${vmid}, 'entropyMethod': method, 'entropyBytes': len(seed), 'clockSynced': clock_synced, 'guestEpochSeconds': int(time.time())}))`,
  ].join("\n");

  const guestPyB64 = Buffer.from(guestPy, "utf8").toString("base64");
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "IFS= read -r SEED_HEX || true",
    'if ! printf "%s" "$SEED_HEX" | grep -Eq "^[0-9a-fA-F]{128}$"; then',
    `  printf '${HIVRA_RESTORE_HYGIENE_PREFIX}{"ok":false,"vmid":${vmid},"entropyMethod":"failed","entropyBytes":0,"clockSynced":false,"guestEpochSeconds":0,"reason":"invalid_stdin_seed"}\n'`,
    "  exit 1",
    "fi",
    `TARGET_EPOCH="${epochExpr}"`,
    `QGA_OUT=$(printf "%s\n" "$SEED_HEX" | timeout ${qgaTimeout} qm guest exec ${vmid} --pass-stdin 1 -- /bin/bash -lc ${shellQuote(`python3 -c "$(echo ${guestPyB64} | base64 -d)" "$1"`)} -- "$TARGET_EPOCH" 2>&1) || {`,
    `  printf '${HIVRA_RESTORE_HYGIENE_PREFIX}{"ok":false,"vmid":${vmid},"entropyMethod":"failed","entropyBytes":0,"clockSynced":false,"guestEpochSeconds":0,"reason":"qga_exec_failed"}\n'`,
    "  exit 1",
    "}",
    'printf "%s\n" "$QGA_OUT" | python3 -c "import json,sys; d=json.load(sys.stdin); sys.stdout.write(d.get(\'out-data\',\'\'))"',
  ].join("\n");
}

function parsePrefixedReceipt<T>(stdout: string, prefix: string): T | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(prefix);
    if (idx === -1) continue;
    const rawJson = lines[i].slice(idx + prefix.length).trim();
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

export function parseStandbyPageCacheWarmReceipt(stdout: string): StandbyPageCacheWarmReceipt | null {
  const r = parsePrefixedReceipt<Record<string, unknown>>(stdout, HIVRA_PAGE_CACHE_WARM_PREFIX);
  if (!r || typeof r.ok !== "boolean" || typeof r.vmid !== "number" || typeof r.runtimeId !== "string") {
    return null;
  }
  const method = r.method === "vmtouch" || r.method === "head" || r.method === "none" ? r.method : "none";
  return {
    ok: r.ok,
    vmid: r.vmid,
    runtimeId: r.runtimeId,
    method,
    warmedCount: typeof r.warmedCount === "number" ? r.warmedCount : 0,
    missingCount: typeof r.missingCount === "number" ? r.missingCount : 0,
    durationMs: typeof r.durationMs === "number" ? r.durationMs : 0,
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}

export function parsePostRestoreHygieneReceipt(stdout: string): PostRestoreHygieneReceipt | null {
  const r = parsePrefixedReceipt<Record<string, unknown>>(stdout, HIVRA_RESTORE_HYGIENE_PREFIX);
  if (!r || typeof r.ok !== "boolean" || typeof r.vmid !== "number") {
    return null;
  }
  const entropyMethod =
    r.entropyMethod === "ioctl_rndaddentropy" || r.entropyMethod === "urandom_write" || r.entropyMethod === "failed"
      ? r.entropyMethod
      : "failed";
  return {
    ok: r.ok,
    vmid: r.vmid,
    entropyMethod,
    entropyBytes: typeof r.entropyBytes === "number" ? r.entropyBytes : 0,
    clockSynced: Boolean(r.clockSynced),
    guestEpochSeconds: typeof r.guestEpochSeconds === "number" ? r.guestEpochSeconds : 0,
    ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
  };
}
