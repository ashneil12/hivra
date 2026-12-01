/**
 * Universal Layered Cold-State & Startup-Pack Engine.
 *
 * Zero-dependency, client- and server-safe contracts and planners that allow any
 * Hivra runtime (Hermes, Claude Code, Codex, OpenClaw, Agent Zero, or any
 * Universal Catalog app) to wake from cold storage in seconds:
 *
 *   - Base layer (pinned runtime / container image): stays cached on-host and is
 *     NEVER uploaded or downloaded per user.
 *   - Tier 0 (Startup Pack): tiny critical files required to answer turn 1
 *     (config, memory/SQLite DB, active session state, envelope metadata),
 *     bounded by a configurable soft cap (default 50 MiB compressed).
 *   - Tier 1 (Background Hydration): larger workspace files, artifacts,
 *     attachments, and history hydrated asynchronously after the first reply,
 *     sorted by priority (Tier-0 overflows first, then recency + smallest-first).
 *   - Tier 2 (Ephemeral Excludes): regenerated caches and dependency trees
 *     dropped on cold sleep (`node_modules`, `.venv`, `__pycache__`, `.cache`,
 *     `tmp`, `.next`, `dist`, `target`, browser/apt/npm/uv caches).
 *
 * Calibrated from measured fleet telemetry and cross-host QA trials in HIVR-39:
 *   - Owned fleet p50 compressed state: 24–71 MB vs 8.36 GiB full guest disk.
 *   - Measured cross-host restore of 71.4 MB compressed archive (4,294 files):
 *     4.56–4.70 s (median 4.59 s) to verified sandbox command reply.
 *   - Security invariants: relative POSIX paths only, reject `..`, null bytes,
 *     symlinks/hardlinks, block/char device nodes and FIFOs; SHA-256 digests on
 *     packs and entries; monotonic fencing epoch to block stale writers/replays.
 */

export const COLD_STATE_MANIFEST_VERSION = 1 as const;

/** Default Tier-0 Startup Pack soft cap: 50 MiB compressed. */
export const DEFAULT_TIER0_SOFT_CAP_BYTES = 50 * 1024 * 1024;

/** Default interactive wake budget (10 s, matching HIVR-39 Phase 2 p95 gate). */
export const DEFAULT_INTERACTIVE_WAKE_BUDGET_MS = 10_000;

/** Default full-disk baseline from fleet measurements (8.36 GiB). */
export const DEFAULT_FULL_DISK_BYTES = Math.round(8.36 * 1024 * 1024 * 1024);

/**
 * Calibrated transfer and extraction defaults from HIVR-39:
 *   - 100 MB/s effective payload transfer (71 MB -> 0.71 s)
 *   - 1.25 GB/s SHA-256 stream verification (71 MB -> 0.057 s)
 *   - 19.7 MB/s compressed-equivalent zstd stream + file extract (71 MB -> 3.60 s)
 *   - 220 ms sandbox boot + ready handshake
 *   -> 71 MB Tier-0 pack estimates to ~4.59 s (~4.6 s).
 */
export const DEFAULT_TRANSFER_BYTES_PER_SEC = 100_000_000;
export const DEFAULT_SHA256_BYTES_PER_SEC = 1_250_000_000;
export const DEFAULT_ZSTD_EXTRACT_BYTES_PER_SEC = 19_700_000;
export const DEFAULT_SANDBOX_BOOT_OVERHEAD_MS = 220;
export const DEFAULT_FULL_DISK_WRITE_BYTES_PER_SEC = 150_000_000;
export const DEFAULT_FULL_DISK_BOOT_OVERHEAD_MS = 20_000;

/** Default zstd compression ratio when an entry omits `compressedBytes` (HIVR-39: 71.4 MB / 303 MB ≈ 0.24). */
export const DEFAULT_ZSTD_COMPRESSION_RATIO = 0.25;

/** Recency bucket quantum for Tier-1 hydration ordering (1 hour). */
export const DEFAULT_RECENCY_BUCKET_MS = 60 * 60 * 1000;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export type BuiltinRuntimeId =
  | "hermes"
  | "claude-code"
  | "codex"
  | "openclaw"
  | "agent-zero"
  | "catalog-app";

/**
 * Immutable pinned runtime/image identity kept on every eligible compute host.
 * `staysOnHost` is always `true`: base runtimes are never uploaded or downloaded
 * per user.
 */
export interface BaseLayerPin {
  readonly runtimeId: string;
  readonly versionPin: string;
  readonly staysOnHost: true;
}

/**
 * Declarative per-runtime cold-state profile defining how a workspace is split
 * into on-host base layer, Tier-0 startup pack, Tier-1 background hydration,
 * and Tier-2 ephemeral excludes.
 */
export interface RuntimeStateProfile {
  readonly runtimeId: string;
  readonly baseLayer: BaseLayerPin;
  readonly tier0StartupPaths: readonly string[];
  readonly tier0SoftCapBytes: number;
  readonly tier1BackgroundPaths: readonly string[];
  readonly tier2EphemeralExcludes: readonly string[];
}

/**
 * Regenerated caches, package stores, and build outputs dropped on cold sleep
 * across all runtimes.
 */
export const COMMON_TIER2_EPHEMERAL_EXCLUDES: readonly string[] = Object.freeze([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "tmp",
  ".tmp",
  ".next",
  "dist",
  "build",
  "target",
  ".npm",
  ".pnpm-store",
  ".yarn/cache",
  ".uv",
  ".pip",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cargo/registry",
  ".cargo/git",
  "var/cache/apt",
  "var/lib/apt/lists",
  ".config/chromium/Default/Cache",
  ".config/google-chrome/Default/Cache",
  ".cache/ms-playwright",
  ".cache/puppeteer",
  ".Trash",
  ".local/share/Trash",
]);

function makeProfile(
  runtimeId: BuiltinRuntimeId,
  versionPin: string,
  tier0StartupPaths: readonly string[],
  tier1BackgroundPaths: readonly string[],
  extraExcludes: readonly string[] = [],
  tier0SoftCapBytes: number = DEFAULT_TIER0_SOFT_CAP_BYTES,
): RuntimeStateProfile {
  return Object.freeze({
    runtimeId,
    baseLayer: Object.freeze({
      runtimeId,
      versionPin,
      staysOnHost: true as const,
    }),
    tier0StartupPaths: Object.freeze([...tier0StartupPaths]),
    tier0SoftCapBytes,
    tier1BackgroundPaths: Object.freeze([...tier1BackgroundPaths]),
    tier2EphemeralExcludes: Object.freeze([
      ...COMMON_TIER2_EPHEMERAL_EXCLUDES,
      ...extraExcludes,
    ]),
  });
}

/**
 * Built-in declarative state profiles for every first-class Hivra runtime plus
 * the generic `catalog-app` default used for Universal Catalog apps.
 */
export const RUNTIME_STATE_PROFILES: Readonly<Record<BuiltinRuntimeId, RuntimeStateProfile>> =
  Object.freeze({
    hermes: makeProfile(
      "hermes",
      "hivra-runtime/hermes:v1",
      [
        ".hermes/config.yaml",
        ".hermes/.env",
        ".hermes/gateway_state.json",
        ".hermes/cron/jobs.json",
        ".hermes/profiles",
        ".hermes/memory",
        ".hermes/state.db",
        ".hermes/state.db-wal",
        ".hermes/state.db-shm",
        "webui-state/config.json",
        "webui-state/memory",
        "webui-state/sessions/active",
        ".hivra/envelope.json",
        ".hivra/llm-provider.json",
      ],
      [
        "webui-workspace",
        "webui-state/sessions",
        "webui-state/attachments",
        "webui-state/artifacts",
        ".hermes/logs",
        ".hermes/history",
        "workspace",
        "projects",
      ],
    ),

    "claude-code": makeProfile(
      "claude-code",
      "hivra-runtime/claude-code:v1",
      [
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".claude.json",
        ".claude/CLAUDE.md",
        ".claude/projects/*/sessions-index.json",
        ".claude/todos",
        ".hivra/envelope.json",
        ".hivra/llm-provider.json",
      ],
      [
        ".claude/projects",
        ".claude/file-history",
        ".claude/shell-snapshots",
        "workspace",
        "projects",
      ],
      [".claude/debug", ".claude/statsig"],
    ),

    codex: makeProfile(
      "codex",
      "hivra-runtime/codex:v1",
      [
        ".codex/config.toml",
        ".codex/auth.json",
        ".codex/instructions.md",
        ".codex/state.db",
        ".codex/state.db-wal",
        ".codex/state.db-shm",
        ".agents/skills",
        ".hivra/envelope.json",
        ".hivra/llm-provider.json",
      ],
      [
        ".codex/sessions",
        ".codex/history.jsonl",
        ".codex/log",
        "workspace",
        "projects",
      ],
    ),

    openclaw: makeProfile(
      "openclaw",
      "hivra-runtime/openclaw:v1",
      [
        ".openclaw/openclaw.json",
        ".openclaw/.env",
        ".openclaw/cron/jobs.json",
        ".openclaw/cron/jobs-state.json",
        ".openclaw/state.db",
        ".openclaw/state.db-wal",
        ".openclaw/state.db-shm",
        ".openclaw/memory",
        ".hivra/envelope.json",
        ".hivra/llm-provider.json",
      ],
      [
        ".openclaw/agents",
        ".openclaw/media",
        ".openclaw/attachments",
        ".openclaw/logs",
        "workspace",
        "projects",
      ],
    ),

    "agent-zero": makeProfile(
      "agent-zero",
      "hivra-runtime/agent-zero:v1",
      [
        "usr/settings.json",
        "usr/.env",
        "usr/scheduler/tasks.json",
        "usr/memory",
        "usr/knowledge/main",
        "usr/agents",
        ".hivra/envelope.json",
        ".hivra/llm-provider.json",
      ],
      [
        "usr/chats",
        "usr/work_dir",
        "usr/knowledge",
        "usr/logs",
        "usr/uploads",
        "workspace",
      ],
      ["usr/tmp"],
    ),

    "catalog-app": makeProfile(
      "catalog-app",
      "hivra-runtime/catalog-app:v1",
      [
        "config",
        "data/config.json",
        "data/settings.json",
        "data/state.db",
        "data/state.db-wal",
        "data/state.db-shm",
        "data/app.db",
        "data/app.db-wal",
        "data/app.db-shm",
        ".env",
        ".hivra/envelope.json",
        ".hivra/llm-provider.json",
      ],
      [
        "data",
        "workspace",
        "uploads",
        "artifacts",
        "attachments",
        "history",
        "backups",
      ],
    ),
  });

/**
 * Resolve the state profile for any runtime or Universal Catalog app ID.
 * Unknown runtime IDs cleanly inherit the `catalog-app` tier rules while
 * preserving the app's own pinned `runtimeId` in `baseLayer`.
 */
export function resolveRuntimeStateProfile(
  runtimeId: string | null | undefined,
  overrides?: {
    versionPin?: string;
    tier0SoftCapBytes?: number;
  },
): RuntimeStateProfile {
  const trimmed = typeof runtimeId === "string" ? runtimeId.trim() : "";
  const effectiveRuntimeId = trimmed.length > 0 ? trimmed : "catalog-app";
  const isBuiltin = (
    effectiveRuntimeId === "hermes"
    || effectiveRuntimeId === "claude-code"
    || effectiveRuntimeId === "codex"
    || effectiveRuntimeId === "openclaw"
    || effectiveRuntimeId === "agent-zero"
    || effectiveRuntimeId === "catalog-app"
  );
  const base = isBuiltin
    ? RUNTIME_STATE_PROFILES[effectiveRuntimeId]
    : RUNTIME_STATE_PROFILES["catalog-app"];

  const effectiveVersionPin =
    overrides?.versionPin
    ?? (isBuiltin ? base.baseLayer.versionPin : `hivra-runtime/catalog-app/${effectiveRuntimeId}:v1`);
  const effectiveSoftCap =
    overrides?.tier0SoftCapBytes !== undefined
      ? overrides.tier0SoftCapBytes
      : base.tier0SoftCapBytes;

  if (
    isBuiltin
    && effectiveVersionPin === base.baseLayer.versionPin
    && effectiveSoftCap === base.tier0SoftCapBytes
  ) {
    return base;
  }

  return Object.freeze({
    ...base,
    runtimeId: effectiveRuntimeId,
    baseLayer: Object.freeze({
      runtimeId: effectiveRuntimeId,
      versionPin: effectiveVersionPin,
      staysOnHost: true as const,
    }),
    tier0SoftCapBytes: effectiveSoftCap,
  });
}

export type WorkspaceEntryKind =
  | "file"
  | "directory"
  | "symlink"
  | "hardlink"
  | "block-device"
  | "char-device"
  | "fifo"
  | "socket";

export interface WorkspaceEntry {
  /** Relative POSIX path inside the workspace root (e.g. `.hermes/config.yaml`). */
  readonly path: string;
  /** Filesystem entry type. Defaults to `"file"` when omitted. */
  readonly kind?: WorkspaceEntryKind;
  /** Uncompressed apparent byte size (0 for directories). */
  readonly sizeBytes: number;
  /** Optional measured/estimated zstd-compressed byte size. */
  readonly compressedBytes?: number;
  /** Last modified timestamp in ms since Unix epoch (used for Tier-1 recency priority). */
  readonly mtimeMs?: number;
  /** Target path when `kind` is `"symlink"` or `"hardlink"`. */
  readonly linkTarget?: string;
  /** Optional lowercase 64-char hex SHA-256 digest. */
  readonly sha256?: string;
  /** When true, marks a Tier-0 startup file as pinned under soft-cap pressure. */
  readonly pinned?: boolean;
}

export type PathSafetyRejectionReason =
  | "empty-path"
  | "null-byte"
  | "control-char"
  | "backslash"
  | "absolute-path"
  | "path-traversal"
  | "non-canonical-segment"
  | "forbidden-entry-kind"
  | "escaping-symlink"
  | "escaping-hardlink"
  | "symlink-not-allowed"
  | "hardlink-not-allowed"
  | "invalid-size"
  | "duplicate-path";

export interface PathSafetyCheckResult {
  readonly safe: boolean;
  readonly reason?: PathSafetyRejectionReason;
  readonly detail?: string;
}

export interface PartitionedEntry {
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink" | "hardlink";
  readonly sizeBytes: number;
  readonly compressedBytes: number;
  readonly mtimeMs: number;
  readonly sha256?: string;
  readonly pinned?: boolean;
  readonly overflowedFromTier0?: boolean;
  readonly matchedRule?: string;
}

export interface RejectedWorkspaceEntry {
  readonly entry: WorkspaceEntry;
  readonly reason: PathSafetyRejectionReason;
  readonly detail: string;
}

export interface WorkspacePartitionOptions {
  /** Override `profile.tier0SoftCapBytes`. */
  readonly tier0SoftCapBytes?: number;
  /** When true, even `pinned` Tier-0 entries overflow to Tier-1 if they exceed `tier0SoftCapBytes`. */
  readonly strictSoftCap?: boolean;
  /** Compression ratio used when an entry omits `compressedBytes`. Defaults to `0.25`. */
  readonly defaultCompressionRatio?: number;
  /** Recency bucket quantum in ms for Tier-1 priority sorting. Defaults to 1 hour. */
  readonly recencyBucketMs?: number;
  /**
   * When false (default, matching HIVR-39 security invariants), ALL symlinks and
   * hardlinks are rejected. When true, internal non-escaping links are allowed
   * while escaping links are still rejected.
   */
  readonly allowInternalLinks?: boolean;
}

export interface WorkspacePartitionStats {
  readonly totalInputEntries: number;
  readonly tier0Count: number;
  readonly tier0UncompressedBytes: number;
  readonly tier0CompressedBytes: number;
  readonly tier0SoftCapBytes: number;
  readonly tier0OverSoftCap: boolean;
  readonly tier0OverflowCount: number;
  readonly tier0OverflowCompressedBytes: number;
  readonly tier1Count: number;
  readonly tier1UncompressedBytes: number;
  readonly tier1CompressedBytes: number;
  readonly excludedCount: number;
  readonly excludedUncompressedBytes: number;
  readonly excludedCompressedBytes: number;
  readonly rejectedCount: number;
}

export interface WorkspacePartitionPlan {
  readonly runtimeId: string;
  readonly baseLayer: BaseLayerPin;
  readonly tier0: readonly PartitionedEntry[];
  readonly tier1: readonly PartitionedEntry[];
  readonly excluded: readonly PartitionedEntry[];
  readonly rejected: readonly RejectedWorkspaceEntry[];
  readonly stats: WorkspacePartitionStats;
}

/**
 * Strictly validate a workspace-relative POSIX path.
 * Rejects empty paths, null bytes, control chars, backslashes/drive letters,
 * leading `/` absolute paths, `..` traversal, `.` segments, and empty segments.
 */
export function validateSafeRelativePath(rawPath: string): PathSafetyCheckResult {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { safe: false, reason: "empty-path", detail: "Path must be a non-empty string." };
  }
  if (rawPath.includes("\0")) {
    return { safe: false, reason: "null-byte", detail: "Path contains a null byte." };
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        safe: false,
        reason: "control-char",
        detail: `Path contains ASCII control character 0x${code.toString(16)}.`,
      };
    }
  }
  if (rawPath.includes("\\")) {
    return { safe: false, reason: "backslash", detail: "Path must use POSIX '/' separators only." };
  }
  if (rawPath.startsWith("/") || WINDOWS_DRIVE_RE.test(rawPath)) {
    return { safe: false, reason: "absolute-path", detail: `Absolute path is forbidden: ${rawPath}` };
  }

  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      return {
        safe: false,
        reason: "path-traversal",
        detail: `Path traversal segment '..' is forbidden: ${rawPath}`,
      };
    }
    if (segment === "" || segment === ".") {
      return {
        safe: false,
        reason: "non-canonical-segment",
        detail: `Non-canonical path segment ('${segment}') is forbidden: ${rawPath}`,
      };
    }
  }

  return { safe: true };
}

/**
 * Verify whether a symlink/hardlink target escapes the workspace root.
 * Symlinks resolve relative to `entryPath`'s parent directory; tar hardlink
 * targets resolve relative to the archive root.
 */
function doesLinkTargetEscape(
  entryPath: string,
  linkTarget: string | undefined,
  kind: "symlink" | "hardlink",
): boolean {
  if (typeof linkTarget !== "string" || linkTarget.trim().length === 0) {
    return true;
  }
  if (
    linkTarget.includes("\0")
    || linkTarget.includes("\\")
    || linkTarget.startsWith("/")
    || WINDOWS_DRIVE_RE.test(linkTarget)
  ) {
    return true;
  }

  const baseSegments = kind === "hardlink" ? [] : entryPath.split("/").slice(0, -1);
  const stack = [...baseSegments];
  for (const seg of linkTarget.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) {
        return true;
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return false;
}

/**
 * Validate a single workspace entry for path safety, allowed filesystem kind,
 * link escape resistance, and sane byte sizes.
 */
export function validateWorkspaceEntry(
  entry: WorkspaceEntry,
  options?: { allowInternalLinks?: boolean },
): PathSafetyCheckResult {
  const pathCheck = validateSafeRelativePath(entry.path);
  if (!pathCheck.safe) {
    return pathCheck;
  }

  const kind: WorkspaceEntryKind = entry.kind ?? "file";
  if (
    kind === "block-device"
    || kind === "char-device"
    || kind === "fifo"
    || kind === "socket"
  ) {
    return {
      safe: false,
      reason: "forbidden-entry-kind",
      detail: `Special filesystem node '${kind}' is forbidden in cold-state packs: ${entry.path}`,
    };
  }

  if (kind === "symlink" || kind === "hardlink") {
    if (doesLinkTargetEscape(entry.path, entry.linkTarget, kind)) {
      return {
        safe: false,
        reason: kind === "symlink" ? "escaping-symlink" : "escaping-hardlink",
        detail: `${kind} target escapes workspace root or is invalid: ${entry.path} -> ${String(entry.linkTarget ?? "")}`,
      };
    }
    if (!options?.allowInternalLinks) {
      return {
        safe: false,
        reason: kind === "symlink" ? "symlink-not-allowed" : "hardlink-not-allowed",
        detail: `${kind} entries are disallowed by cold-state pack policy: ${entry.path}`,
      };
    }
  }

  if (!Number.isFinite(entry.sizeBytes) || entry.sizeBytes < 0) {
    return {
      safe: false,
      reason: "invalid-size",
      detail: `sizeBytes must be a non-negative finite number: ${entry.path}`,
    };
  }

  if (
    entry.compressedBytes !== undefined
    && (!Number.isFinite(entry.compressedBytes) || entry.compressedBytes < 0)
  ) {
    return {
      safe: false,
      reason: "invalid-size",
      detail: `compressedBytes must be a non-negative finite number: ${entry.path}`,
    };
  }

  return { safe: true };
}

/**
 * Match a normalized relative path against a tier rule.
 * Supports exact file paths, directory prefixes (`dir` matches `dir` and `dir/...`),
 * and single-segment `*` wildcards (e.g. `.claude/projects/*\/sessions-index.json`).
 */
function matchesTierRule(relPath: string, rule: string): boolean {
  const pathSegs = relPath.split("/");
  const ruleSegs = rule.split("/");
  if (pathSegs.length < ruleSegs.length) return false;
  for (let i = 0; i < ruleSegs.length; i += 1) {
    if (ruleSegs[i] !== "*" && ruleSegs[i] !== pathSegs[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Match a normalized relative path against a Tier-2 ephemeral exclude rule.
 * Matches the rule sequence anywhere along the path segment chain so nested
 * caches like `workspace/app/node_modules/pkg/index.js` or
 * `projects/api/.venv/lib/site.py` are dropped deterministically.
 */
function matchesExcludeRule(relPath: string, excludeRule: string): boolean {
  const pathSegs = relPath.split("/");
  const ruleSegs = excludeRule.split("/");
  if (ruleSegs.length === 0 || pathSegs.length < ruleSegs.length) return false;
  for (let start = 0; start <= pathSegs.length - ruleSegs.length; start += 1) {
    let allMatch = true;
    for (let j = 0; j < ruleSegs.length; j += 1) {
      if (ruleSegs[j] !== "*" && pathSegs[start + j] !== ruleSegs[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

function resolveCompressedBytes(entry: WorkspaceEntry, ratio: number): number {
  if (entry.compressedBytes !== undefined) {
    return Math.round(entry.compressedBytes);
  }
  if (entry.sizeBytes === 0) return 0;
  return Math.min(Math.round(entry.sizeBytes), Math.max(1, Math.ceil(entry.sizeBytes * ratio)));
}

/**
 * Deterministically classify workspace entries into `tier0`, `tier1`, `excluded`,
 * or `rejected`.
 *
 * Precedence:
 *   1. Strict path & entry-kind safety check -> `rejected` (never silently excluded).
 *   2. Duplicate path check -> `rejected`.
 *   3. Tier-2 ephemeral excludes -> `excluded`.
 *   4. Tier-0 startup rules -> `tier0` (sorted pinned-first, then smallest-first;
 *      entries exceeding `tier0SoftCapBytes` overflow cleanly to `tier1`).
 *   5. Everything else -> `tier1` (sorted Tier-0 overflows first, then recency
 *      bucket descending, then smallest compressed size first, then path).
 */
export function partitionWorkspaceEntries(
  profile: RuntimeStateProfile,
  entries: readonly WorkspaceEntry[],
  options?: WorkspacePartitionOptions,
): WorkspacePartitionPlan {
  const softCapBytes = options?.tier0SoftCapBytes ?? profile.tier0SoftCapBytes;
  const strictSoftCap = options?.strictSoftCap ?? false;
  const compressionRatio = options?.defaultCompressionRatio ?? DEFAULT_ZSTD_COMPRESSION_RATIO;
  const recencyBucketMs = options?.recencyBucketMs ?? DEFAULT_RECENCY_BUCKET_MS;
  const allowInternalLinks = options?.allowInternalLinks ?? false;

  const rejected: RejectedWorkspaceEntry[] = [];
  const excluded: PartitionedEntry[] = [];
  const tier0Candidates: PartitionedEntry[] = [];
  const tier1Raw: PartitionedEntry[] = [];

  const seenPaths = new Set<string>();

  for (const entry of entries) {
    const check = validateWorkspaceEntry(entry, { allowInternalLinks });
    if (!check.safe) {
      rejected.push({
        entry,
        reason: check.reason!,
        detail: check.detail ?? "Unsafe workspace entry.",
      });
      continue;
    }

    if (seenPaths.has(entry.path)) {
      rejected.push({
        entry,
        reason: "duplicate-path",
        detail: `Duplicate workspace path rejected: ${entry.path}`,
      });
      continue;
    }
    seenPaths.add(entry.path);

    const kind = (entry.kind ?? "file") as "file" | "directory" | "symlink" | "hardlink";
    const compressedBytes = resolveCompressedBytes(entry, compressionRatio);
    const mtimeMs = typeof entry.mtimeMs === "number" && Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : 0;

    const excludeMatch = profile.tier2EphemeralExcludes.find((rule) =>
      matchesExcludeRule(entry.path, rule),
    );
    if (excludeMatch !== undefined) {
      excluded.push({
        path: entry.path,
        kind,
        sizeBytes: Math.round(entry.sizeBytes),
        compressedBytes,
        mtimeMs,
        ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
        matchedRule: excludeMatch,
      });
      continue;
    }

    const tier0Match = profile.tier0StartupPaths.find((rule) =>
      matchesTierRule(entry.path, rule),
    );
    if (tier0Match !== undefined) {
      tier0Candidates.push({
        path: entry.path,
        kind,
        sizeBytes: Math.round(entry.sizeBytes),
        compressedBytes,
        mtimeMs,
        ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
        ...(entry.pinned ? { pinned: true } : {}),
        matchedRule: tier0Match,
      });
      continue;
    }

    const tier1Match = profile.tier1BackgroundPaths.find((rule) =>
      matchesTierRule(entry.path, rule),
    );
    tier1Raw.push({
      path: entry.path,
      kind,
      sizeBytes: Math.round(entry.sizeBytes),
      compressedBytes,
      mtimeMs,
      ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
      ...(tier1Match !== undefined ? { matchedRule: tier1Match } : {}),
    });
  }

  // Deterministic Tier-0 ordering: pinned first, then smallest compressed bytes, then path.
  tier0Candidates.sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    if (a.compressedBytes !== b.compressedBytes) return a.compressedBytes - b.compressedBytes;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const tier0: PartitionedEntry[] = [];
  let tier0CompressedBytes = 0;
  let tier0UncompressedBytes = 0;
  let tier0OverflowCount = 0;
  let tier0OverflowCompressedBytes = 0;

  for (const candidate of tier0Candidates) {
    const fitsSoftCap = tier0CompressedBytes + candidate.compressedBytes <= softCapBytes;
    if (fitsSoftCap || (candidate.pinned && !strictSoftCap)) {
      tier0.push(candidate);
      tier0CompressedBytes += candidate.compressedBytes;
      tier0UncompressedBytes += candidate.sizeBytes;
    } else {
      tier0OverflowCount += 1;
      tier0OverflowCompressedBytes += candidate.compressedBytes;
      tier1Raw.push({
        ...candidate,
        overflowedFromTier0: true,
      });
    }
  }

  // Deterministic Tier-1 hydration ordering:
  // 1. Entries overflowed from Tier-0 first (needed soonest after turn 1)
  // 2. Recency age bucket ascending relative to newest Tier-1 entry
  //    (avoids wall-clock hour-boundary jitter while keeping recent files first)
  // 3. Smallest compressed size first (maximizes file availability quickly)
  // 4. Lexicographical path tie-breaker
  let maxTier1MtimeMs = 0;
  for (const item of tier1Raw) {
    if (item.mtimeMs > maxTier1MtimeMs) {
      maxTier1MtimeMs = item.mtimeMs;
    }
  }
  const ageBucketOf = (mtimeMs: number): number => {
    const ageMs = Math.max(0, maxTier1MtimeMs - mtimeMs);
    return recencyBucketMs > 0 ? Math.floor(ageMs / recencyBucketMs) : ageMs;
  };

  tier1Raw.sort((a, b) => {
    const overflowDiff = (b.overflowedFromTier0 ? 1 : 0) - (a.overflowedFromTier0 ? 1 : 0);
    if (overflowDiff !== 0) return overflowDiff;
    const recencyDiff = ageBucketOf(a.mtimeMs) - ageBucketOf(b.mtimeMs);
    if (recencyDiff !== 0) return recencyDiff;
    if (a.compressedBytes !== b.compressedBytes) return a.compressedBytes - b.compressedBytes;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  // Sort excluded deterministically by path for stable telemetry.
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  let tier1UncompressedBytes = 0;
  let tier1CompressedBytes = 0;
  for (const item of tier1Raw) {
    tier1UncompressedBytes += item.sizeBytes;
    tier1CompressedBytes += item.compressedBytes;
  }

  let excludedUncompressedBytes = 0;
  let excludedCompressedBytes = 0;
  for (const item of excluded) {
    excludedUncompressedBytes += item.sizeBytes;
    excludedCompressedBytes += item.compressedBytes;
  }

  return {
    runtimeId: profile.runtimeId,
    baseLayer: profile.baseLayer,
    tier0,
    tier1: tier1Raw,
    excluded,
    rejected,
    stats: {
      totalInputEntries: entries.length,
      tier0Count: tier0.length,
      tier0UncompressedBytes,
      tier0CompressedBytes,
      tier0SoftCapBytes: softCapBytes,
      tier0OverSoftCap: tier0CompressedBytes > softCapBytes,
      tier0OverflowCount,
      tier0OverflowCompressedBytes,
      tier1Count: tier1Raw.length,
      tier1UncompressedBytes,
      tier1CompressedBytes,
      excludedCount: excluded.length,
      excludedUncompressedBytes,
      excludedCompressedBytes,
      rejectedCount: rejected.length,
    },
  };
}

export interface ColdStateManifestEntry {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly sizeBytes: number;
  readonly compressedBytes: number;
  /** Lowercase 64-char hex SHA-256 digest (required for files). */
  readonly sha256: string;
}

export interface ColdStatePackDescriptor {
  /** Archive/chunk bundle SHA-256 digest (required when entries is non-empty). */
  readonly archiveSha256: string | null;
  readonly totalUncompressedBytes: number;
  readonly totalCompressedBytes: number;
  readonly entries: readonly ColdStateManifestEntry[];
}

export interface ColdStateManifest {
  readonly schemaVersion: typeof COLD_STATE_MANIFEST_VERSION;
  readonly agentId: string;
  readonly runtimeId: string;
  readonly generationId: string;
  readonly createdAt: string;
  readonly fencingEpoch: number;
  readonly baseLayer: BaseLayerPin;
  readonly tier0: ColdStatePackDescriptor;
  readonly tier1: ColdStatePackDescriptor;
}

export type ManifestValidationErrorCode =
  | "invalid-schema"
  | "invalid-base-layer"
  | "base-layer-mismatch"
  | "invalid-fencing-epoch"
  | "stale-fencing-epoch"
  | "invalid-sha256"
  | "unsafe-path"
  | "duplicate-path"
  | "byte-total-mismatch";

export interface ManifestValidationError {
  readonly code: ManifestValidationErrorCode;
  readonly path?: string;
  readonly message: string;
}

export interface ManifestValidationOptions {
  /** Expected on-host base layer pin (or pass `profile` to check against `profile.baseLayer`). */
  readonly expectedBaseLayer?: BaseLayerPin;
  readonly profile?: RuntimeStateProfile;
  /**
   * When true, requires `manifest.fencingEpoch > expectedEpoch` (strict advance,
   * useful for compare-and-swap publish). Defaults to false (`>= expectedEpoch`).
   */
  readonly requireStrictAdvance?: boolean;
}

export interface ManifestValidationResult {
  readonly valid: boolean;
  readonly errors: readonly ManifestValidationError[];
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validatePackDescriptor(
  tierName: "tier0" | "tier1",
  pack: unknown,
  seenPaths: Set<string>,
  errors: ManifestValidationError[],
): void {
  if (typeof pack !== "object" || pack === null) {
    errors.push({
      code: "invalid-schema",
      path: tierName,
      message: `${tierName} pack descriptor must be an object.`,
    });
    return;
  }

  const descriptor = pack as Record<string, unknown>;
  if (!Array.isArray(descriptor.entries)) {
    errors.push({
      code: "invalid-schema",
      path: `${tierName}.entries`,
      message: `${tierName}.entries must be an array.`,
    });
    return;
  }

  if (descriptor.entries.length > 0) {
    if (!isValidSha256Hex(descriptor.archiveSha256)) {
      errors.push({
        code: "invalid-sha256",
        path: `${tierName}.archiveSha256`,
        message: `${tierName}.archiveSha256 must be a 64-char lowercase hex SHA-256 digest.`,
      });
    }
  } else if (descriptor.archiveSha256 !== null && !isValidSha256Hex(descriptor.archiveSha256)) {
    errors.push({
      code: "invalid-sha256",
      path: `${tierName}.archiveSha256`,
      message: `${tierName}.archiveSha256 must be null or a valid SHA-256 hex digest.`,
    });
  }

  if (!isNonNegativeFinite(descriptor.totalUncompressedBytes)) {
    errors.push({
      code: "invalid-schema",
      path: `${tierName}.totalUncompressedBytes`,
      message: `${tierName}.totalUncompressedBytes must be a non-negative number.`,
    });
  }
  if (!isNonNegativeFinite(descriptor.totalCompressedBytes)) {
    errors.push({
      code: "invalid-schema",
      path: `${tierName}.totalCompressedBytes`,
      message: `${tierName}.totalCompressedBytes must be a non-negative number.`,
    });
  }

  let sumUncompressed = 0;
  let sumCompressed = 0;

  for (let i = 0; i < descriptor.entries.length; i += 1) {
    const rawEntry = descriptor.entries[i];
    if (typeof rawEntry !== "object" || rawEntry === null) {
      errors.push({
        code: "invalid-schema",
        path: `${tierName}.entries[${i}]`,
        message: "Manifest entry must be an object.",
      });
      continue;
    }

    const entry = rawEntry as Record<string, unknown>;
    const entryPath = typeof entry.path === "string" ? entry.path : "";
    const entryKind = entry.kind as WorkspaceEntryKind | undefined;

    if (entryKind !== "file" && entryKind !== "directory") {
      errors.push({
        code: "unsafe-path",
        path: entryPath || `${tierName}.entries[${i}]`,
        message: `Manifest entry kind '${String(entryKind)}' is forbidden; only 'file' and 'directory' are permitted.`,
      });
      continue;
    }

    const check = validateWorkspaceEntry({
      path: entryPath,
      kind: entryKind,
      sizeBytes: typeof entry.sizeBytes === "number" ? entry.sizeBytes : -1,
      compressedBytes: typeof entry.compressedBytes === "number" ? entry.compressedBytes : -1,
    });
    if (!check.safe) {
      errors.push({
        code: "unsafe-path",
        path: entryPath || `${tierName}.entries[${i}]`,
        message: check.detail ?? `Unsafe manifest path (${check.reason}).`,
      });
      continue;
    }

    if (seenPaths.has(entryPath)) {
      errors.push({
        code: "duplicate-path",
        path: entryPath,
        message: `Duplicate manifest path across packs: ${entryPath}`,
      });
    } else {
      seenPaths.add(entryPath);
    }

    if (entryKind === "file" && !isValidSha256Hex(entry.sha256)) {
      errors.push({
        code: "invalid-sha256",
        path: entryPath,
        message: `Entry '${entryPath}' must have a valid 64-char lowercase hex SHA-256 digest.`,
      });
    }

    sumUncompressed += entry.sizeBytes as number;
    sumCompressed += entry.compressedBytes as number;
  }

  if (
    isNonNegativeFinite(descriptor.totalUncompressedBytes)
    && descriptor.totalUncompressedBytes !== sumUncompressed
  ) {
    errors.push({
      code: "byte-total-mismatch",
      path: `${tierName}.totalUncompressedBytes`,
      message: `${tierName}.totalUncompressedBytes (${descriptor.totalUncompressedBytes}) does not match entry sum (${sumUncompressed}).`,
    });
  }

  if (
    isNonNegativeFinite(descriptor.totalCompressedBytes)
    && descriptor.totalCompressedBytes !== sumCompressed
  ) {
    errors.push({
      code: "byte-total-mismatch",
      path: `${tierName}.totalCompressedBytes`,
      message: `${tierName}.totalCompressedBytes (${descriptor.totalCompressedBytes}) does not match entry sum (${sumCompressed}).`,
    });
  }
}

/**
 * Validate a cold-state manifest before commit or wake.
 *
 * Verifies:
 *   - Schema structure and required fields
 *   - On-host base-layer pin (`staysOnHost: true`, plus exact pin match when expected)
 *   - Fencing epoch monotonicity (rejects stale writers and replayed manifests)
 *   - SHA-256 digests on archives and every file entry
 *   - Strict path safety and duplicate-path absence across both Tier-0 and Tier-1
 *   - Aggregate byte totals matching the sum of entries
 */
export function validateColdStateManifest(
  manifest: unknown,
  expectedEpoch: number,
  options?: ManifestValidationOptions,
): ManifestValidationResult {
  const errors: ManifestValidationError[] = [];

  if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) {
    errors.push({
      code: "invalid-fencing-epoch",
      message: `expectedEpoch must be a non-negative safe integer (received ${String(expectedEpoch)}).`,
    });
  }

  if (typeof manifest !== "object" || manifest === null) {
    errors.push({
      code: "invalid-schema",
      message: "Manifest must be a non-null object.",
    });
    return { valid: false, errors };
  }

  const m = manifest as Record<string, unknown>;

  if (m.schemaVersion !== COLD_STATE_MANIFEST_VERSION) {
    errors.push({
      code: "invalid-schema",
      path: "schemaVersion",
      message: `Unsupported manifest schemaVersion: ${String(m.schemaVersion)} (expected ${COLD_STATE_MANIFEST_VERSION}).`,
    });
  }

  if (!isNonEmptyString(m.agentId)) {
    errors.push({ code: "invalid-schema", path: "agentId", message: "agentId is required." });
  }
  if (!isNonEmptyString(m.runtimeId)) {
    errors.push({ code: "invalid-schema", path: "runtimeId", message: "runtimeId is required." });
  }
  if (!isNonEmptyString(m.generationId)) {
    errors.push({ code: "invalid-schema", path: "generationId", message: "generationId is required." });
  }
  if (!isNonEmptyString(m.createdAt) || Number.isNaN(Date.parse(m.createdAt))) {
    errors.push({
      code: "invalid-schema",
      path: "createdAt",
      message: "createdAt must be a valid ISO-8601 timestamp.",
    });
  }

  // Fencing epoch monotonicity check.
  if (typeof m.fencingEpoch !== "number" || !Number.isSafeInteger(m.fencingEpoch) || m.fencingEpoch < 1) {
    errors.push({
      code: "invalid-fencing-epoch",
      path: "fencingEpoch",
      message: `fencingEpoch must be a positive safe integer (received ${String(m.fencingEpoch)}).`,
    });
  } else if (Number.isSafeInteger(expectedEpoch) && expectedEpoch >= 0) {
    const stale = options?.requireStrictAdvance
      ? m.fencingEpoch <= expectedEpoch
      : m.fencingEpoch < expectedEpoch;
    if (stale) {
      errors.push({
        code: "stale-fencing-epoch",
        path: "fencingEpoch",
        message: `Stale fencingEpoch ${m.fencingEpoch} rejected (expected ${options?.requireStrictAdvance ? ">" : ">="} ${expectedEpoch}).`,
      });
    }
  }

  // Base-layer pin verification.
  const expectedPin = options?.expectedBaseLayer ?? options?.profile?.baseLayer;
  if (typeof m.baseLayer !== "object" || m.baseLayer === null) {
    errors.push({
      code: "invalid-base-layer",
      path: "baseLayer",
      message: "baseLayer pin is required.",
    });
  } else {
    const bl = m.baseLayer as Record<string, unknown>;
    if (bl.staysOnHost !== true) {
      errors.push({
        code: "invalid-base-layer",
        path: "baseLayer.staysOnHost",
        message: "baseLayer.staysOnHost must be true; base runtimes are never stored per user.",
      });
    }
    if (!isNonEmptyString(bl.runtimeId) || !isNonEmptyString(bl.versionPin)) {
      errors.push({
        code: "invalid-base-layer",
        path: "baseLayer",
        message: "baseLayer.runtimeId and baseLayer.versionPin must be non-empty strings.",
      });
    } else if (isNonEmptyString(m.runtimeId) && bl.runtimeId !== m.runtimeId) {
      errors.push({
        code: "base-layer-mismatch",
        path: "baseLayer.runtimeId",
        message: `baseLayer.runtimeId ('${bl.runtimeId}') does not match manifest.runtimeId ('${m.runtimeId}').`,
      });
    }

    if (expectedPin) {
      if (bl.runtimeId !== expectedPin.runtimeId || bl.versionPin !== expectedPin.versionPin) {
        errors.push({
          code: "base-layer-mismatch",
          path: "baseLayer",
          message: `Base layer mismatch: manifest has ${String(bl.runtimeId)}@${String(bl.versionPin)}, expected ${expectedPin.runtimeId}@${expectedPin.versionPin}.`,
        });
      }
    }
  }

  const seenPaths = new Set<string>();
  validatePackDescriptor("tier0", m.tier0, seenPaths, errors);
  validatePackDescriptor("tier1", m.tier1, seenPaths, errors);

  return {
    valid: errors.length === 0,
    errors,
  };
}

export type ColdWakePlanInput =
  | WorkspacePartitionPlan
  | ColdStateManifest
  | {
      readonly tier0CompressedBytes: number;
      readonly tier1CompressedBytes: number;
      readonly excludedUncompressedBytes?: number;
      readonly excludedCompressedBytes?: number;
    };

export interface ColdWakeEstimateOptions {
  /** Effective cold-store transfer rate in bytes/sec (default 100 MB/s). */
  readonly transferBytesPerSec?: number;
  /** Archive SHA-256 verification rate in bytes/sec (default 1.25 GB/s). */
  readonly sha256BytesPerSec?: number;
  /** Compressed-equivalent zstd stream + file extraction rate in bytes/sec (default 19.7 MB/s). */
  readonly zstdExtractBytesPerSec?: number;
  /** Fixed sandbox boot + ready-reply overhead in ms (default 220 ms). */
  readonly sandboxBootOverheadMs?: number;
  /** Interactive first-reply latency budget in ms (default 10,000 ms). */
  readonly interactiveBudgetMs?: number;
  /** Full-disk size baseline in bytes for comparison (default 8.36 GiB). */
  readonly fullDiskBytes?: number;
  /** Sequential block write rate for full-disk restore comparison (default 150 MB/s). */
  readonly fullDiskWriteBytesPerSec?: number;
  /** Guest boot overhead for full-disk restore comparison (default 20,000 ms). */
  readonly fullDiskBootOverheadMs?: number;
}

export type ColdWakeStatus = "waking-fast" | "waking-slow";

export interface ColdWakeEstimate {
  readonly tier0CompressedBytes: number;
  readonly tier1CompressedBytes: number;
  readonly tier0TransferMs: number;
  readonly tier0VerifyMs: number;
  readonly tier0ExtractMs: number;
  readonly sandboxBootMs: number;
  /** Predicted time-to-first-reply after Tier-0 startup pack restores. */
  readonly tier0EstimatedMs: number;
  /** Predicted background hydration time for Tier-1 files after first reply. */
  readonly tier1BackgroundHydrateMs: number;
  /** Total time until both Tier-0 and Tier-1 are fully hydrated. */
  readonly totalFullHydrateMs: number;
  /** Baseline full-disk restore time for comparison (8.36 GiB default). */
  readonly fullDiskRestoreMs: number;
  /** Speedup factor of Tier-0 wake vs full-disk restore. */
  readonly speedupVsFullDisk: number;
  /** Ephemeral bytes dropped on sleep (uncompressed / compressed). */
  readonly ephemeralSavedUncompressedBytes: number;
  readonly ephemeralSavedCompressedBytes: number;
  readonly interactiveBudgetMs: number;
  /** True when Tier-0 wake exceeds `interactiveBudgetMs` and UI must show honest slower-wake status. */
  readonly exceedsInteractiveBudget: boolean;
  readonly wakeStatus: ColdWakeStatus;
  readonly statusMessage: string;
}

function extractPlanBytes(plan: ColdWakePlanInput): {
  tier0CompressedBytes: number;
  tier1CompressedBytes: number;
  excludedUncompressedBytes: number;
  excludedCompressedBytes: number;
} {
  if ("stats" in plan) {
    return {
      tier0CompressedBytes: plan.stats.tier0CompressedBytes,
      tier1CompressedBytes: plan.stats.tier1CompressedBytes,
      excludedUncompressedBytes: plan.stats.excludedUncompressedBytes,
      excludedCompressedBytes: plan.stats.excludedCompressedBytes,
    };
  }
  if ("schemaVersion" in plan) {
    return {
      tier0CompressedBytes: plan.tier0.totalCompressedBytes,
      tier1CompressedBytes: plan.tier1.totalCompressedBytes,
      excludedUncompressedBytes: 0,
      excludedCompressedBytes: 0,
    };
  }
  return {
    tier0CompressedBytes: plan.tier0CompressedBytes,
    tier1CompressedBytes: plan.tier1CompressedBytes,
    excludedUncompressedBytes: plan.excludedUncompressedBytes ?? 0,
    excludedCompressedBytes: plan.excludedCompressedBytes ?? 0,
  };
}

/**
 * Compute predicted Tier-0 time-to-first-reply, Tier-1 background hydration
 * time, full-disk restore comparison, and honest UI waking status.
 *
 * Calibrated from HIVR-39: at 100 MB/s transfer + zstd stream/extract overhead,
 * a 71 MB compressed Tier-0 pack restores in ~4.6 s (vs ~170 s for an 8.36 GiB
 * full disk).
 */
export function estimateColdWakePlan(
  plan: ColdWakePlanInput,
  options?: ColdWakeEstimateOptions,
): ColdWakeEstimate {
  const bytes = extractPlanBytes(plan);

  const transferRate = Math.max(1, options?.transferBytesPerSec ?? DEFAULT_TRANSFER_BYTES_PER_SEC);
  const sha256Rate = Math.max(1, options?.sha256BytesPerSec ?? DEFAULT_SHA256_BYTES_PER_SEC);
  const extractRate = Math.max(1, options?.zstdExtractBytesPerSec ?? DEFAULT_ZSTD_EXTRACT_BYTES_PER_SEC);
  const bootMs = Math.max(0, options?.sandboxBootOverheadMs ?? DEFAULT_SANDBOX_BOOT_OVERHEAD_MS);
  const budgetMs = Math.max(1, options?.interactiveBudgetMs ?? DEFAULT_INTERACTIVE_WAKE_BUDGET_MS);
  const fullDiskBytes = Math.max(0, options?.fullDiskBytes ?? DEFAULT_FULL_DISK_BYTES);
  const fullDiskWriteRate = Math.max(
    1,
    options?.fullDiskWriteBytesPerSec ?? DEFAULT_FULL_DISK_WRITE_BYTES_PER_SEC,
  );
  const fullDiskBootMs = Math.max(0, options?.fullDiskBootOverheadMs ?? DEFAULT_FULL_DISK_BOOT_OVERHEAD_MS);

  const tier0Bytes = Math.max(0, bytes.tier0CompressedBytes);
  const tier1Bytes = Math.max(0, bytes.tier1CompressedBytes);

  const tier0TransferMs = Math.round((tier0Bytes / transferRate) * 1000);
  const tier0VerifyMs = Math.round((tier0Bytes / sha256Rate) * 1000);
  const tier0ExtractMs = Math.round((tier0Bytes / extractRate) * 1000);
  const tier0EstimatedMs = tier0TransferMs + tier0VerifyMs + tier0ExtractMs + Math.round(bootMs);

  const tier1BackgroundHydrateMs =
    tier1Bytes === 0
      ? 0
      : Math.round(
          (tier1Bytes / transferRate + tier1Bytes / sha256Rate + tier1Bytes / extractRate) * 1000,
        );

  const totalFullHydrateMs = tier0EstimatedMs + tier1BackgroundHydrateMs;

  const fullDiskRestoreMs =
    Math.round((fullDiskBytes / transferRate + fullDiskBytes / fullDiskWriteRate) * 1000)
    + Math.round(fullDiskBootMs);

  const speedupVsFullDisk =
    tier0EstimatedMs > 0
      ? Number((fullDiskRestoreMs / tier0EstimatedMs).toFixed(1))
      : 1;

  const exceedsInteractiveBudget = tier0EstimatedMs > budgetMs;
  const wakeStatus: ColdWakeStatus = exceedsInteractiveBudget ? "waking-slow" : "waking-fast";
  const etaSeconds = (tier0EstimatedMs / 1000).toFixed(1);
  const statusMessage = exceedsInteractiveBudget
    ? `Waking from cold storage (~${etaSeconds}s) — startup state is larger than the ${(budgetMs / 1000).toFixed(0)}s fast-wake budget; remaining files will hydrate in the background.`
    : `Waking from cold storage (~${etaSeconds}s)${tier1Bytes > 0 ? "; workspace files will hydrate in the background." : "."}`;

  return {
    tier0CompressedBytes: tier0Bytes,
    tier1CompressedBytes: tier1Bytes,
    tier0TransferMs,
    tier0VerifyMs,
    tier0ExtractMs,
    sandboxBootMs: Math.round(bootMs),
    tier0EstimatedMs,
    tier1BackgroundHydrateMs,
    totalFullHydrateMs,
    fullDiskRestoreMs,
    speedupVsFullDisk,
    ephemeralSavedUncompressedBytes: Math.max(0, bytes.excludedUncompressedBytes),
    ephemeralSavedCompressedBytes: Math.max(0, bytes.excludedCompressedBytes),
    interactiveBudgetMs: budgetMs,
    exceedsInteractiveBudget,
    wakeStatus,
    statusMessage,
  };
}
