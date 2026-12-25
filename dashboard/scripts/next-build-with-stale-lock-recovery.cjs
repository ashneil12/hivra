#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const DEFAULT_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB = 6144;
const MIN_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB = 1024;
const MAX_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB = 32768;
const NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB = DEFAULT_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB;

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
function resolveNextBuildMaxOldSpaceSizeMb(env = process.env) {
  const raw = env && env.NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB;
  }

  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(
      `NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB must be an integer between ${MIN_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB} and ${MAX_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB} (received ${JSON.stringify(trimmed)})`,
    );
  }

  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB ||
    parsed > MAX_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB
  ) {
    throw new RangeError(
      `NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB must be an integer between ${MIN_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB} and ${MAX_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB} (received ${parsed})`,
    );
  }

  return parsed;
}

function buildLockPath(cwd) {
  return path.join(cwd, ".next", "dev", "lock");
}

function readLockMetadata(lockPath) {
  const raw = fs.readFileSync(lockPath, "utf8");
  const parsed = JSON.parse(raw);
  const pid = Number(parsed?.pid);

  return {
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    port: parsed?.port ?? null,
    hostname: parsed?.hostname ?? null,
    appUrl: parsed?.appUrl ?? null,
    startedAt: parsed?.startedAt ?? null,
  };
}

function isProcessActive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    return true;
  }
}

function inspectNextDevLock(options = {}) {
  const cwd = options.cwd || process.cwd();
  const lockPath = options.lockPath || buildLockPath(cwd);
  const pidActive = options.isPidActive || isProcessActive;

  if (!fs.existsSync(lockPath)) {
    return { status: "missing", lockPath, removed: false };
  }

  let metadata;
  try {
    metadata = readLockMetadata(lockPath);
  } catch (error) {
    return {
      status: "unknown",
      lockPath,
      removed: false,
      reason: "unreadable-lock",
      errorName: error instanceof Error ? error.name : typeof error,
    };
  }

  if (!metadata.pid) {
    return {
      status: "unknown",
      lockPath,
      removed: false,
      reason: "missing-pid",
      ...metadata,
    };
  }

  if (pidActive(metadata.pid)) {
    return {
      status: "active",
      lockPath,
      removed: false,
      ...metadata,
    };
  }

  return {
    status: "stale",
    lockPath,
    removed: false,
    reason: "pid-not-running",
    ...metadata,
  };
}

function prepareNextBuildLock(options = {}) {
  const logger = options.logger || console;
  const result = inspectNextDevLock(options);

  if (result.status === "stale") {
    fs.unlinkSync(result.lockPath);
    const removed = { ...result, removed: true };
    logger.warn("[next-build-lock-recovery] removed stale Next dev lock", removed);
    return removed;
  }

  if (result.status === "active") {
    logger.warn("[next-build-lock-recovery] active Next dev lock still exists", result);
  } else if (result.status === "unknown") {
    logger.warn("[next-build-lock-recovery] Next dev lock exists but could not prove stale", result);
  }

  return result;
}

/**
 * @param {string} [nextBin]
 * @param {string[]} [extraArgs]
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
function nextBuildCommand(
  nextBin = require.resolve("next/dist/bin/next"),
  extraArgs = [],
  env = process.env,
) {
  const maxOldSpaceSizeMb = resolveNextBuildMaxOldSpaceSizeMb(env);
  return [
    process.execPath,
    `--max-old-space-size=${maxOldSpaceSizeMb}`,
    nextBin,
    "build",
    ...extraArgs,
  ];
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
function nextBuildEnvironment(env = process.env) {
  const maxOldSpaceSizeMb = resolveNextBuildMaxOldSpaceSizeMb(env);
  const inheritedNodeOptions = String(env.NODE_OPTIONS || "").trim();
  const heapOption = `--max-old-space-size=${maxOldSpaceSizeMb}`;

  return {
    ...env,
    // Next starts a separate Node process for build-time type checking. A flag
    // on the parent Node command does not propagate to that child, but
    // NODE_OPTIONS does. Append the reviewed limit so it wins over a smaller
    // inherited heap while preserving unrelated runtime options.
    NODE_OPTIONS: [inheritedNodeOptions, heapOption].filter(Boolean).join(" "),
  };
}

function runNextBuild(options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  prepareNextBuildLock({ ...options, cwd });

  const [nodeBin, ...args] = nextBuildCommand(options.nextBin, options.args || [], env);
  const result = spawnSync(nodeBin, args, {
    cwd,
    env: nextBuildEnvironment(env),
    stdio: options.stdio || "inherit",
  });

  if (result.error) {
    throw result.error;
  }

  return result.status ?? 1;
}

if (require.main === module) {
  process.exitCode = runNextBuild({ args: process.argv.slice(2) });
}

module.exports = {
  DEFAULT_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB,
  MAX_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB,
  MIN_NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB,
  NEXT_BUILD_MAX_OLD_SPACE_SIZE_MB,
  buildLockPath,
  inspectNextDevLock,
  nextBuildCommand,
  nextBuildEnvironment,
  prepareNextBuildLock,
  resolveNextBuildMaxOldSpaceSizeMb,
  runNextBuild,
};
