/**
 * Hardened append-only JSONL ledger persistence and secret/PII scrubbing
 * for launch-sweep runs.
 */
import crypto from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';

import type { PrivateOnlyCheck } from './private-only';
import type { SweepResult, SweepStage } from './result';
import { SWEEP_STAGES } from './result';

export const SWEEP_LEDGER_SCHEMA = 'hivra.launch-sweep-ledger.v1';

export type SweepLedgerStatus = 'pass' | 'fail' | 'known_broken' | 'not_offered';

export interface SweepLedgerEntry {
  schema: typeof SWEEP_LEDGER_SCHEMA;
  suite: 'launch-sweep';
  timestamp: string;
  run_id: string;
  resource_run_id: string | null;
  commit_sha: string | null;
  checkout_sha: string | null;
  expected_canary_sha: string | null;
  target_origin: string;
  runtime: string;
  tile: string;
  kind: string;
  passed: boolean;
  status: SweepLedgerStatus;
  reached: SweepStage | null;
  boot_ms: number | null;
  ready_ms: number | null;
  open_ms: number | null;
  reply_ms: number | null;
  total_ms: number | null;
  stage_seconds: Partial<Record<SweepStage, number>>;
  chat_surface: string | null;
  private_only_state: PrivateOnlyCheck['state'] | null;
  error_class: string | null;
  error_summary: string | null;
  teardown: {
    agents_left: number;
    instances_left: number;
    account_deleted: boolean;
    error: string | null;
  } | null;
}

export interface SweepLedgerWriteOptions {
  sensitiveValues?: readonly (string | null | undefined)[];
}

const MAX_LEDGER_ERROR_SUMMARY_CHARS = 300;
const MAX_LEDGER_FIELD_CHARS = 128;
const LEDGER_LOCK_STALE_MS = 30_000;
const LEDGER_LOCK_WAIT_MS = 5_000;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/;

const URL_USERINFO_RE = /([a-z][a-z0-9+.-]{0,15}:\/\/)[^/\s@"'<>]+@/gi;
const JSON_AUTH_HEADER_RE =
  /"(?:authorization|x-api-key|apikey|cookie|set-cookie|x-hivra-canary-qa-secret|x-supabase-api-key)"\s*:\s*"[^"\r\n]*"/gi;
const COOKIE_HEADER_RE =
  /\b(?:Set-)?Cookie\s*:\s*[A-Za-z0-9._-]{1,64}=(?:"[^"\r\n]*"|[^;\s"',\r\n]+)(?:;\s*[A-Za-z0-9._-]{1,64}=(?:"[^"\r\n]*"|[^;\s"',\r\n]+))*/gi;
const NAMED_AUTH_COOKIE_RE =
  /(?:__(?:Host|Secure)-)?(?:hivra\.session_(?:token|data)|(?:__session|__client(?:_uat)?|__clerk_db_jwt|__refresh)(?:_[A-Za-z0-9_-]{1,32})?|connect\.sid)=(?:"[^"\r\n]*"|[^;\s"'&<>]+)/gi;
const AUTH_HEADER_RE =
  /\b(?:Authorization|x-api-key|apikey|x-hivra-canary-qa-secret)\s*:\s*(?:Bearer\s+|Basic\s+)?(?:"[^"\r\n]*"|[^\s"',;]+)/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=[\]-]{8,}/gi;
const EMAIL_RE =
  /[A-Za-z0-9._%+-]{1,64}(?:@|%40|%2540)(?:[A-Za-z0-9-]{1,63}\.){1,16}[A-Za-z]{2,24}/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=[\]-]{8,}/gi;
const JWT_RE =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,})?/g;
const SECRET_PREFIX_RE =
  /(?<![A-Za-z0-9])(?:(?:sk|pk|whsec|ghp|gho|sbp|sb_secret|github_pat|hivra|hven_live|hbg_live|hbg_canary|hwo|hse1|bk)_[A-Za-z0-9_-]{8,}|hvra_otlp_v1\.[A-Za-z0-9._-]{8,})/g;
const QUERY_SECRET_RE =
  /([?&](?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|code|session|jwt|auth|sig|signature|email|identifier|login_hint|__clerk_db_jwt|__clerk_handshake|__clerk_ticket|__dev_session)=)[^&\s"'<>]+/gi;
const ENCODED_QUERY_SECRET_RE =
  /((?:%3[fF]|%26|%253[fF]|%2526)(?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|code|session|jwt|auth|sig|signature|email|identifier|login_hint|__clerk_db_jwt|__clerk_handshake|__clerk_ticket|__dev_session)(?:%3[dD]|%253[dD]))[^&\s"'<>]+/gi;

function normalizeHexSha(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  return HEX_SHA_RE.test(trimmed) ? trimmed : null;
}

function stripAnsiEscapes(text: string): string {
  let cleaned = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 27 && text[i + 1] === '[') {
      let j = i + 2;
      while (j < text.length) {
        const code = text.charCodeAt(j);
        if (code >= 0x40 && code <= 0x7e) {
          i = j;
          break;
        }
        if (code < 0x20 || code > 0x3f) {
          break;
        }
        j += 1;
      }
      if (i === j) continue;
    }
    cleaned += text[i];
  }
  return cleaned;
}

function redactLiteralCaseInsensitive(
  text: string,
  sensitiveValues: readonly (string | null | undefined)[],
): string {
  const uniqueSecrets = Array.from(
    new Set(
      sensitiveValues
        .map((raw) => raw?.trim() ?? '')
        .filter((secret) => secret.length > 0),
    ),
  ).sort((a, b) => b.length - a.length);

  let cleaned = text;
  for (const secret of uniqueSecrets) {
    const lowerSecret = secret.toLowerCase();
    let lowerCleaned = cleaned.toLowerCase();
    let start = 0;
    let matchIdx = lowerCleaned.indexOf(lowerSecret, start);
    if (matchIdx === -1) continue;
    let out = '';
    while (matchIdx !== -1) {
      out += cleaned.slice(start, matchIdx) + '[REDACTED]';
      start = matchIdx + secret.length;
      matchIdx = lowerCleaned.indexOf(lowerSecret, start);
    }
    out += cleaned.slice(start);
    cleaned = out;
    lowerCleaned = cleaned.toLowerCase();
  }
  return cleaned;
}

export function sanitizeSweepLedgerText(
  text: string,
  sensitiveValues: readonly (string | null | undefined)[] = [],
  maxLength = MAX_LEDGER_ERROR_SUMMARY_CHARS,
): string {
  const literalScrubbed = redactLiteralCaseInsensitive(stripAnsiEscapes(text), sensitiveValues);
  return literalScrubbed
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(JSON_AUTH_HEADER_RE, '"[REDACTED_HEADER]"')
    .replace(COOKIE_HEADER_RE, '[REDACTED_COOKIE_HEADER]')
    .replace(NAMED_AUTH_COOKIE_RE, '[REDACTED_COOKIE]')
    .replace(AUTH_HEADER_RE, '[REDACTED_AUTH_HEADER]')
    .replace(BASIC_AUTH_RE, 'Basic [REDACTED]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(ENCODED_QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(SECRET_PREFIX_RE, '[REDACTED_TOKEN]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function normalizeTargetOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Fail closed rather than echoing malformed URLs that may contain credentials.
  }
  return 'unknown';
}

function stageDurationMs(result: SweepResult, stage: SweepStage): number | null {
  const ms = result.stageMs?.[stage];
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
    return Math.round(ms);
  }
  const sec = result.stageSeconds[stage];
  if (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0) {
    return Math.round(sec * 1000);
  }
  return null;
}

function computeTotalMs(result: SweepResult): number | null {
  if (result.startedAt && result.finishedAt) {
    const startMs = Date.parse(result.startedAt);
    const endMs = Date.parse(result.finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return Math.round(endMs - startMs);
    }
  }
  let sum = 0;
  let count = 0;
  for (const stage of SWEEP_STAGES) {
    const duration = stageDurationMs(result, stage);
    if (duration !== null) {
      sum += duration;
      count += 1;
    }
  }
  return count > 0 ? sum : null;
}

export function buildSweepLedgerEntry(
  result: SweepResult,
  options: SweepLedgerWriteOptions = {},
): SweepLedgerEntry {
  const sensitiveValues = options.sensitiveValues ?? [];
  const sanitizedTeardownError = result.teardown?.error
    ? sanitizeSweepLedgerText(result.teardown.error, sensitiveValues) || null
    : null;
  const teardown = result.teardown
    ? {
        agents_left: result.teardown.agentsLeft,
        instances_left: result.teardown.instancesLeft,
        account_deleted: result.teardown.accountDeleted,
        error: sanitizedTeardownError,
      }
    : null;
  const teardownError = Boolean(sanitizedTeardownError);
  const teardownLeak = Boolean(
    result.teardown && (result.teardown.agentsLeft > 0 || result.teardown.instancesLeft > 0),
  );
  const teardownFailed = teardownError || teardownLeak;
  const teardownSummary = teardownError
    ? sanitizedTeardownError!
    : teardownLeak
      ? `Teardown left ${result.teardown!.agentsLeft} agent(s) and ${result.teardown!.instancesLeft} instance(s)`
      : null;

  let status: SweepLedgerStatus;
  let errorClass: string | null = null;
  let errorSummary: string | null = null;

  if (result.failure?.category === 'not_offered' && !teardownFailed) {
    status = 'not_offered';
    errorClass = 'not_offered';
    errorSummary = sanitizeSweepLedgerText(result.failure.reason, sensitiveValues) || null;
  } else if (!result.passed || result.failure) {
    const isKnownBrokenProductFailure =
      !teardownFailed && Boolean(result.knownBroken) && result.failure?.category === 'product';
    status = isKnownBrokenProductFailure ? 'known_broken' : 'fail';
    errorClass = result.failure
      ? `${result.failure.category}:${result.failure.stage}`
      : teardownFailed
        ? teardownError
          ? 'teardown_error'
          : 'teardown_leak'
        : 'unknown_failure';
    const primaryReason = result.failure?.reason
      ? sanitizeSweepLedgerText(result.failure.reason, sensitiveValues) || null
      : null;
    if (primaryReason && teardownSummary) {
      errorSummary = sanitizeSweepLedgerText(`${primaryReason}; ${teardownSummary}`, sensitiveValues) || null;
    } else {
      errorSummary = primaryReason ?? teardownSummary;
    }
  } else if (teardownFailed) {
    status = 'fail';
    errorClass = teardownError ? 'teardown_error' : 'teardown_leak';
    errorSummary = teardownSummary;
  } else if (result.privateOnly?.state === 'failed') {
    status = result.knownBroken ? 'known_broken' : 'fail';
    errorClass = 'private_only_failed';
    errorSummary = sanitizeSweepLedgerText(result.privateOnly.reason, sensitiveValues) || null;
  } else {
    status = 'pass';
  }

  const readyMs = stageDurationMs(result, 'ready');
  const launchMs = stageDurationMs(result, 'launch');
  const bootMs = readyMs !== null ? (launchMs ?? 0) + readyMs : null;
  const openMs = stageDurationMs(result, 'open');
  const replyMs =
    typeof result.chat?.replySeconds === 'number' &&
    Number.isFinite(result.chat.replySeconds) &&
    result.chat.replySeconds >= 0
      ? Math.round(result.chat.replySeconds * 1000)
      : null;

  const checkoutSha = normalizeHexSha(result.checkoutSha);
  const expectedCanarySha = normalizeHexSha(result.expectedCanarySha);
  const commitSha = expectedCanarySha ?? checkoutSha ?? null;

  return {
    schema: SWEEP_LEDGER_SCHEMA,
    suite: 'launch-sweep',
    timestamp: result.finishedAt || result.startedAt || new Date().toISOString(),
    run_id: sanitizeSweepLedgerText(result.runId, sensitiveValues, MAX_LEDGER_FIELD_CHARS),
    resource_run_id: result.resourceRunId
      ? sanitizeSweepLedgerText(result.resourceRunId, sensitiveValues, MAX_LEDGER_FIELD_CHARS) || null
      : null,
    commit_sha: commitSha,
    checkout_sha: checkoutSha,
    expected_canary_sha: expectedCanarySha,
    target_origin: normalizeTargetOrigin(result.baseUrl),
    runtime: sanitizeSweepLedgerText(result.profileId, sensitiveValues, MAX_LEDGER_FIELD_CHARS),
    tile: sanitizeSweepLedgerText(result.tile, sensitiveValues, MAX_LEDGER_FIELD_CHARS),
    kind: sanitizeSweepLedgerText(result.kind, sensitiveValues, MAX_LEDGER_FIELD_CHARS),
    passed: status === 'pass',
    status,
    reached: result.reached,
    boot_ms: bootMs,
    ready_ms: readyMs,
    open_ms: openMs,
    reply_ms: replyMs,
    total_ms: computeTotalMs(result),
    stage_seconds: { ...result.stageSeconds },
    chat_surface: result.chat?.surface
      ? sanitizeSweepLedgerText(result.chat.surface, sensitiveValues, MAX_LEDGER_FIELD_CHARS) || null
      : null,
    private_only_state: result.privateOnly?.state ?? null,
    error_class: errorClass,
    error_summary: errorSummary,
    teardown,
  };
}

export function sweepLedgerDedupeKey(
  entry: Pick<SweepLedgerEntry, 'run_id' | 'runtime' | 'resource_run_id'>,
): string {
  return `${entry.run_id}\0${entry.runtime}\0${entry.resource_run_id ?? ''}`;
}

function assertAncestorDirsNotSymlink(resolvedPath: string): void {
  const parentDir = path.dirname(resolvedPath);
  const parsed = path.parse(parentDir);
  const rel = path.relative(parsed.root, parentDir);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = parsed.root;
  for (const part of parts) {
    current = path.join(current, part);
    let st: Stats;
    try {
      st = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (
        process.platform === 'darwin' &&
        (current === '/var' || current === '/tmp' || current === '/etc')
      ) {
        continue;
      }
      throw new Error(`Ledger parent directory must not be a symlink: ${current}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Ledger ancestor path is not a directory: ${current}`);
    }
  }
}

function assertRegularOwnedFile(fd: number, resolvedPath: string): Stats {
  const stat = fstatSync(fd);
  if (!stat.isFile()) {
    throw new Error(`Ledger path is not a regular file: ${resolvedPath}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`Ledger file is not owned by current user: ${resolvedPath}`);
  }
  return stat;
}

function sleepSyncMs(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

function readLockPid(lockPath: string): number | null {
  const readFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOCTTY ?? 0);
  let fd: number;
  try {
    fd = openSync(lockPath, readFlags);
  } catch {
    return null;
  }
  try {
    assertRegularOwnedFile(fd, lockPath);
    const content = readFileSync(fd, 'utf8').trim();
    const match = /^(\d+)$/.exec(content);
    if (!match) return null;
    const pid = Number.parseInt(match[1], 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function isLockStale(lockPath: string, lockStat: Stats): boolean {
  const pid = readLockPid(lockPath);
  if (pid !== null) {
    return !isProcessAlive(pid);
  }
  return Date.now() - lockStat.mtimeMs > LEDGER_LOCK_STALE_MS;
}

function tryReapStaleLock(
  lockPath: string,
  expectedDev: number,
  expectedIno: number,
  lockFlags: number,
): boolean {
  const reapPath = `${lockPath}.reap`;
  let reapFd: number;
  try {
    reapFd = openSync(reapPath, lockFlags, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    try {
      const reapStat = lstatSync(reapPath);
      if (!reapStat.isFile()) {
        throw new Error(`Ledger reap lock path is not a regular file: ${reapPath}`);
      }
      if (typeof process.getuid === 'function' && reapStat.uid !== process.getuid()) {
        throw new Error(`Ledger reap lock file is not owned by current user: ${reapPath}`);
      }
      if (isLockStale(reapPath, reapStat)) {
        const staleReap = `${reapPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        try {
          renameSync(reapPath, staleReap);
          unlinkSync(staleReap);
        } catch {
          // Another contender won the stale-reap race.
        }
      }
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw statErr;
    }
    return false;
  }

  let reapDev: number | null = null;
  let reapIno: number | null = null;
  try {
    const reapStat = fstatSync(reapFd);
    reapDev = reapStat.dev;
    reapIno = reapStat.ino;
    writeSync(reapFd, `${process.pid}\n`);
  } catch {
    // Non-fatal reap lock metadata write.
  } finally {
    closeSync(reapFd);
  }

  try {
    let curStat: Stats;
    try {
      curStat = lstatSync(lockPath);
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
      throw statErr;
    }
    if (!curStat.isFile()) {
      throw new Error(`Ledger lock path is not a regular file: ${lockPath}`);
    }
    if (typeof process.getuid === 'function' && curStat.uid !== process.getuid()) {
      throw new Error(`Ledger lock file is not owned by current user: ${lockPath}`);
    }
    if (curStat.dev !== expectedDev || curStat.ino !== expectedIno) {
      return false;
    }
    if (!isLockStale(lockPath, curStat)) {
      return false;
    }
    const staleTarget = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      renameSync(lockPath, staleTarget);
    } catch (renameErr) {
      if ((renameErr as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
      throw renameErr;
    }
    try {
      unlinkSync(staleTarget);
    } catch {
      // Best-effort cleanup of renamed stale lock.
    }
    return true;
  } finally {
    try {
      const currentReap = lstatSync(reapPath);
      if (
        currentReap.isFile() &&
        reapDev !== null &&
        reapIno !== null &&
        currentReap.dev === reapDev &&
        currentReap.ino === reapIno
      ) {
        unlinkSync(reapPath);
      }
    } catch {
      // Best-effort reap lock unlock.
    }
  }
}

function withLedgerLock<T>(resolvedPath: string, fn: () => T): T {
  const lockPath = `${resolvedPath}.lock`;
  const lockFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOCTTY ?? 0);
  const deadline = performance.now() + LEDGER_LOCK_WAIT_MS;
  let lockFd: number | null = null;

  while (lockFd === null) {
    try {
      lockFd = openSync(lockPath, lockFlags, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      let lockStat: Stats | null = null;
      try {
        lockStat = lstatSync(lockPath);
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw statErr;
      }
      if (lockStat) {
        if (!lockStat.isFile()) {
          throw new Error(`Ledger lock path is not a regular file: ${lockPath}`);
        }
        if (typeof process.getuid === 'function' && lockStat.uid !== process.getuid()) {
          throw new Error(`Ledger lock file is not owned by current user: ${lockPath}`);
        }
        if (isLockStale(lockPath, lockStat)) {
          if (tryReapStaleLock(lockPath, lockStat.dev, lockStat.ino, lockFlags)) {
            continue;
          }
        }
      }
      if (performance.now() >= deadline) {
        throw new Error(`Timed out waiting for ledger lock: ${lockPath}`);
      }
      sleepSyncMs(15);
    }
  }

  let lockDev: number | null = null;
  let lockIno: number | null = null;
  try {
    const acquiredStat = fstatSync(lockFd);
    lockDev = acquiredStat.dev;
    lockIno = acquiredStat.ino;
    writeSync(lockFd, `${process.pid}\n`);
  } catch {
    // Non-fatal lock metadata write.
  } finally {
    closeSync(lockFd);
  }

  try {
    return fn();
  } finally {
    try {
      const currentStat = lstatSync(lockPath);
      if (
        currentStat.isFile() &&
        lockDev !== null &&
        lockIno !== null &&
        currentStat.dev === lockDev &&
        currentStat.ino === lockIno
      ) {
        unlinkSync(lockPath);
      }
    } catch {
      // Best-effort unlock cleanup.
    }
  }
}

function appendSweepLedgerEntryUnlocked(
  resolvedPath: string,
  result: SweepResult,
  options: SweepLedgerWriteOptions = {},
): SweepLedgerEntry {
  assertAncestorDirsNotSymlink(resolvedPath);
  mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  assertAncestorDirsNotSymlink(resolvedPath);

  const entry = buildSweepLedgerEntry(result, options);
  const payload = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
  const openFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_APPEND |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOCTTY ?? 0);

  const fd = openSync(resolvedPath, openFlags, 0o600);
  try {
    const stat = assertRegularOwnedFile(fd, resolvedPath);
    if ((stat.mode & 0o777) !== 0o600) {
      fchmodSync(fd, 0o600);
    }
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(fd, payload, offset, payload.length - offset);
      if (written <= 0) {
        throw new Error(`Short write while appending to ledger: ${resolvedPath}`);
      }
      offset += written;
    }
  } finally {
    closeSync(fd);
  }
  return entry;
}

export function appendSweepLedgerEntry(
  ledgerPath: string,
  result: SweepResult,
  options: SweepLedgerWriteOptions = {},
): SweepLedgerEntry {
  const trimmedPath = ledgerPath.trim();
  if (!trimmedPath) {
    throw new Error('LAUNCH_SWEEP_LEDGER_PATH must be a non-empty file path.');
  }
  const resolvedPath = path.resolve(trimmedPath);
  assertAncestorDirsNotSymlink(resolvedPath);
  mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  return withLedgerLock(resolvedPath, () =>
    appendSweepLedgerEntryUnlocked(resolvedPath, result, options),
  );
}

function readSweepLedgerEntriesUnlocked(resolvedPath: string): SweepLedgerEntry[] {
  assertAncestorDirsNotSymlink(resolvedPath);
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOCTTY ?? 0);
  let fd: number;
  try {
    fd = openSync(resolvedPath, openFlags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
  let raw = '';
  try {
    assertRegularOwnedFile(fd, resolvedPath);
    raw = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  const entries: SweepLedgerEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<SweepLedgerEntry>;
      if (
        parsed?.schema === SWEEP_LEDGER_SCHEMA &&
        typeof parsed.run_id === 'string' &&
        typeof parsed.runtime === 'string'
      ) {
        entries.push(parsed as SweepLedgerEntry);
      }
    } catch {
      // Skip malformed historical lines without aborting ledger reads.
    }
  }
  return entries;
}

export function readSweepLedgerEntries(ledgerPath: string): SweepLedgerEntry[] {
  const trimmedPath = ledgerPath.trim();
  if (!trimmedPath) return [];
  const resolvedPath = path.resolve(trimmedPath);
  return readSweepLedgerEntriesUnlocked(resolvedPath);
}

export function appendMissingSweepLedgerEntries(
  ledgerPath: string,
  results: readonly SweepResult[],
  options: SweepLedgerWriteOptions = {},
): SweepLedgerEntry[] {
  const trimmedPath = ledgerPath.trim();
  if (!trimmedPath) {
    throw new Error('LAUNCH_SWEEP_LEDGER_PATH must be a non-empty file path.');
  }
  const resolvedPath = path.resolve(trimmedPath);
  assertAncestorDirsNotSymlink(resolvedPath);
  mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  return withLedgerLock(resolvedPath, () => {
    const existingKeys = new Set(readSweepLedgerEntriesUnlocked(resolvedPath).map(sweepLedgerDedupeKey));
    const appended: SweepLedgerEntry[] = [];
    for (const result of results) {
      const key = sweepLedgerDedupeKey({
        run_id: sanitizeSweepLedgerText(result.runId, options.sensitiveValues, MAX_LEDGER_FIELD_CHARS),
        runtime: sanitizeSweepLedgerText(result.profileId, options.sensitiveValues, MAX_LEDGER_FIELD_CHARS),
        resource_run_id: result.resourceRunId
          ? sanitizeSweepLedgerText(result.resourceRunId, options.sensitiveValues, MAX_LEDGER_FIELD_CHARS) || null
          : null,
      });
      if (existingKeys.has(key)) continue;
      const entry = appendSweepLedgerEntryUnlocked(resolvedPath, result, options);
      existingKeys.add(key);
      appended.push(entry);
    }
    return appended;
  });
}
