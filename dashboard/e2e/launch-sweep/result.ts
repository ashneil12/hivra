/**
 * One result file per launched target, and a Markdown table across them.
 */
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';

import type { IdleUsage } from './idle';
import type { SweepCatalogEvidence } from './targets';
import type { SweepSoftwareEvidence } from './software';
import type { PrivateOnlyCheck } from './private-only';

export const SWEEP_SCHEMA = 'hivra.launch-sweep.v1';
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

/** Where a launch got to, in the order a customer meets them. */
export const SWEEP_STAGES = ['account', 'choose', 'review', 'launch', 'ready', 'open', 'chat', 'private', 'idle', 'teardown'] as const;
export type SweepStage = (typeof SWEEP_STAGES)[number];

/**
 * product: Hivra or the agent is broken for customers.
 * not_offered: Launch doesn't show this tile on this deployment.
 * harness_environment / harness_bug: the test itself couldn't run fairly.
 */
export type SweepFailureCategory = 'product' | 'not_offered' | 'harness_environment' | 'harness_bug';

export class SweepFailure extends Error {
  constructor(
    readonly stage: SweepStage,
    readonly category: SweepFailureCategory,
    message: string,
  ) {
    super(message);
    this.name = 'SweepFailure';
  }
}

export interface SweepResult {
  schema: typeof SWEEP_SCHEMA;
  runId: string;
  resourceRunId?: string;
  baseUrl: string;
  profileId: string;
  tile: string;
  kind: string;
  knownBroken?: string;
  /** Universal-catalog manifest provenance when this target came from the catalog. */
  catalog?: SweepCatalogEvidence;
  /** Git SHA of the checkout whose test code and manifests ran the sweep. */
  checkoutSha?: string;
  /** Optional operator-supplied SHA verified externally as the served Canary revision. */
  expectedCanarySha?: string;
  /** Provisioner bundle version required by the checkout that ran the sweep. */
  expectedProvisionerVersion?: string;
  /** Live software version/digest evidence read after the customer-visible proof. */
  software?: SweepSoftwareEvidence;
  startedAt: string;
  finishedAt?: string;
  passed: boolean;
  /** The last stage that completed. */
  reached: SweepStage | null;
  stageSeconds: Partial<Record<SweepStage, number>>;
  /** Sub-second stage durations in milliseconds (additive telemetry for ledger accuracy). */
  stageMs?: Partial<Record<SweepStage, number>>;
  failure?: { stage: SweepStage; category: SweepFailureCategory; reason: string };
  agentId?: string | null;
  chat?: { surface: string; replySeconds?: number };
  /** "Private models only" turned on after the agent answered, then asked again. */
  privateOnly?: PrivateOnlyCheck;
  /** What it used while nobody talked to it, after it worked. */
  idle?: IdleUsage;
  teardown?: { agentsLeft: number; instancesLeft: number; accountDeleted: boolean; error?: string };
  screenshots: string[];
  /** On failure: the agent's recent lifecycle events with detail, read before teardown. */
  evidence?: Array<Record<string, unknown>>;
}

export class SweepRecorder {
  readonly result: SweepResult;
  private stageStart = Date.now();

  constructor(init: Pick<SweepResult, 'runId' | 'resourceRunId' | 'baseUrl' | 'profileId' | 'tile' | 'kind' | 'knownBroken' | 'catalog' | 'checkoutSha' | 'expectedCanarySha' | 'expectedProvisionerVersion'>) {
    this.result = {
      schema: SWEEP_SCHEMA,
      ...init,
      startedAt: new Date().toISOString(),
      passed: false,
      reached: null,
      stageSeconds: {},
      screenshots: [],
    };
  }

  /** Mark a stage done and time it from the previous one. */
  done(stage: SweepStage): void {
    const elapsedMs = Math.max(0, Date.now() - this.stageStart);
    this.result.stageSeconds[stage] = Math.round(elapsedMs / 1000);
    this.result.stageMs ??= {};
    this.result.stageMs[stage] = elapsedMs;
    this.result.reached = stage;
    this.stageStart = Date.now();
  }

  fail(err: unknown, fallbackStage: SweepStage): void {
    this.result.passed = false;
    if (this.result.failure) return;
    if (err instanceof SweepFailure) {
      this.result.failure = { stage: err.stage, category: err.category, reason: err.message };
    } else {
      const message = err instanceof Error ? err.message : String(err);
      // A Playwright locator error is the test's own bug, not the product's.
      const harness = /strict mode violation|locator\.|Target page, context or browser has been closed/.test(message);
      this.result.failure = {
        stage: fallbackStage,
        category: harness ? 'harness_bug' : 'product',
        reason: (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 600),
      };
    }
  }

  write(outDir: string): string {
    this.result.finishedAt ??= new Date().toISOString();
    mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `${this.result.runId}-${this.result.profileId}.json`);
    writeFileSync(file, `${JSON.stringify(this.result, null, 2)}\n`);
    return file;
  }
}

export function readResults(outDir: string, runId?: string): SweepResult[] {
  let files: string[] = [];
  try {
    files = readdirSync(outDir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  return files
    .map((name) => {
      try {
        return JSON.parse(readFileSync(path.join(outDir, name), 'utf8')) as SweepResult;
      } catch {
        return null;
      }
    })
    .filter((row): row is SweepResult => row?.schema === SWEEP_SCHEMA && (!runId || row.runId === runId));
}

function minutes(result: SweepResult): string {
  const total = Object.values(result.stageSeconds).reduce((sum, value) => sum + (value ?? 0), 0);
  return total ? `${(total / 60).toFixed(1)} min` : '';
}

/** The verdict for a whole run: did anything customers use break? */
export function sweepVerdict(results: SweepResult[]): {
  ok: boolean;
  broken: SweepResult[];
  leaked: SweepResult[];
  privateOnlyFailed: SweepResult[];
} {
  const broken = results.filter(
    (row) => !row.passed && row.failure?.category === 'product' && !row.knownBroken,
  );
  const leaked = results.filter(
    (row) => row.teardown && (row.teardown.agentsLeft > 0 || row.teardown.instancesLeft > 0 || row.teardown.error),
  );
  const privateOnlyFailed = results.filter((row) => row.privateOnly?.state === 'failed' && !row.knownBroken);
  return { ok: broken.length === 0 && leaked.length === 0 && privateOnlyFailed.length === 0, broken, leaked, privateOnlyFailed };
}

export function sweepMarkdown(results: SweepResult[]): string {
  const rows = [...results].sort((a, b) => a.tile.localeCompare(b.tile));
  const verdict = sweepVerdict(rows);
  const lines = [
    `## Launch sweep: ${verdict.broken.length === 0 ? 'every launch works' : `${verdict.broken.length} broken`}${verdict.leaked.length ? `, ${verdict.leaked.length} left running` : ''}${verdict.privateOnlyFailed.length ? `, private models only failed on ${verdict.privateOnlyFailed.length}` : ''}`,
    '',
    rows[0] ? `Target ${rows[0].baseUrl}, run ${rows[0].runId}.` : 'No results.',
    '',
    '| Launch | Result | Got to | Time | Why |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const row of rows) {
    const result = row.passed
      ? 'Pass'
      : row.failure?.category === 'not_offered'
        ? 'Not offered'
        : row.failure?.category === 'product'
          ? row.knownBroken ? 'Fail (known)' : '**Fail**'
          : 'Test problem';
    const why = (row.failure?.reason ?? (row.chat ? `Replied in ${row.chat.replySeconds ?? '?'}s via ${row.chat.surface}` : ''))
      .replace(/\|/g, '/')
      .replace(/\s+/g, ' ')
      .slice(0, 220);
    lines.push(`| ${row.tile} | ${result} | ${row.reached ?? 'nothing'} | ${minutes(row)} | ${why} |`);
  }
  const privateRows = rows.filter((row) => row.privateOnly);
  if (privateRows.length) {
    lines.push(
      '',
      '### Private models only',
      '',
      'After each agent answered, its owner turned on "private models only" (Manage › Inference) and asked a second question.',
      '',
      '| Launch | Result | Detail |',
      '| --- | --- | --- |',
    );
    for (const row of privateRows) {
      const check = row.privateOnly!;
      const result = check.state === 'passed' ? 'Pass' : check.state === 'not_offered' ? 'Not offered' : row.knownBroken ? 'Fail (known)' : '**Fail**';
      const detail = (check.state === 'passed'
        ? `Still answered in ${check.replySeconds}s on ${check.savedModel}`
        : check.reason)
        .replace(/\|/g, '/')
        .replace(/\s+/g, ' ')
        .slice(0, 220);
      lines.push(`| ${row.tile} | ${result} | ${detail} |`);
    }
  }
  const idleRows = rows.filter((row) => row.idle && row.idle.samples > 0);
  if (idleRows.length) {
    const fmt = (value: number | null | undefined, unit: string) => (value == null ? '?' : `${value}${unit}`);
    lines.push(
      '',
      `### Idle use (${idleRows[0].idle!.minutes} min with nobody using it, as Manage › Overview reads it)`,
      '',
      'RAM includes the computer\'s file cache, so it is an upper bound. The Linux computer row is the bare computer every agent runs on.',
      '',
      '| Launch | RAM (median / peak) | CPU (median / peak) | Disk used | Computer size |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const row of [...idleRows].sort((a, b) => (a.idle!.memoryMbMedian ?? 0) - (b.idle!.memoryMbMedian ?? 0))) {
      const idle = row.idle!;
      lines.push(
        `| ${row.tile} | ${fmt(idle.memoryMbMedian, ' MB')} / ${fmt(idle.memoryMbMax, ' MB')} | ${fmt(idle.cpuPercentMedian, '%')} / ${fmt(idle.cpuPercentMax, '%')} | ${fmt(idle.diskUsedGb, ' GB')} | ${fmt(idle.vcpus, ' vCPU')}, ${fmt(idle.memoryMbSize, ' MB')}, ${fmt(idle.diskAllocatedGb, ' GB')} disk |`,
      );
    }
    const unread = rows.filter((row) => row.idle && row.idle.samples === 0);
    if (unread.length) lines.push('', `No idle reading: ${unread.map((row) => `${row.tile} (${row.idle!.note ?? 'no samples'})`).join(', ')}.`);
  }
  if (verdict.leaked.length) {
    lines.push('', `Cleanup failed or could not be verified: ${verdict.leaked.map((row) =>
      row.resourceRunId ? `${row.tile} (run ${row.resourceRunId})` : row.tile).join(', ')}.`);
  }
  return `${lines.join('\n')}\n`;
}

const MAX_LEDGER_ERROR_SUMMARY_CHARS = 300;
const MAX_LEDGER_FIELD_CHARS = 128;
const LEDGER_LOCK_STALE_MS = 30_000;
const LEDGER_LOCK_WAIT_MS = 5_000;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/;
const URL_USERINFO_RE = /(https?:\/\/)[^/\s@"'<>]+@/gi;
const COOKIE_HEADER_RE =
  /\b(?:Set-)?Cookie\s*:\s*[^;\s\r\n]+(?:;\s*[A-Za-z0-9._-]{1,64}=[^;\s"',\r\n]+)*/gi;
const NAMED_AUTH_COOKIE_RE =
  /(?:__Host-)?(?:hivra\.session_token|(?:__session|__client(?:_uat)?)(?:_[A-Za-z0-9_-]{1,32})?|connect\.sid)=[^;\s"'&<>]+/gi;
const AUTH_HEADER_RE =
  /\b(?:Authorization|x-api-key|apikey)\s*:\s*(?:Bearer\s+|Basic\s+)?[^\s"',;]+/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}(?:@|%40)(?:[A-Za-z0-9-]{1,63}\.){1,16}[A-Za-z]{2,24}/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,})?/g;
const SECRET_PREFIX_RE =
  /(?<![A-Za-z0-9])(?:sk|pk|whsec|ghp|gho|sbp|sb_secret|github_pat|hivra)_[A-Za-z0-9_-]{8,}/g;
const QUERY_SECRET_RE =
  /([?&](?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|code|session|jwt|auth|sig|signature|email|identifier|login_hint|__clerk_db_jwt|__clerk_handshake|__clerk_ticket|__dev_session)=)[^&\s"'<>]+/gi;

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

export function sanitizeSweepLedgerText(
  text: string,
  sensitiveValues: readonly (string | null | undefined)[] = [],
  maxLength = MAX_LEDGER_ERROR_SUMMARY_CHARS,
): string {
  let cleaned = stripAnsiEscapes(text)
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(COOKIE_HEADER_RE, '[REDACTED_COOKIE_HEADER]')
    .replace(NAMED_AUTH_COOKIE_RE, '[REDACTED_COOKIE]')
    .replace(AUTH_HEADER_RE, '[REDACTED_AUTH_HEADER]')
    .replace(BASIC_AUTH_RE, 'Basic [REDACTED]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(SECRET_PREFIX_RE, '[REDACTED_TOKEN]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]');
  for (const raw of sensitiveValues) {
    const secret = raw?.trim();
    if (!secret) continue;
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(escaped, 'gi'), '[REDACTED]');
  }
  return cleaned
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

function assertParentDirNotSymlink(resolvedPath: string): void {
  const parentDir = path.dirname(resolvedPath);
  try {
    if (lstatSync(parentDir).isSymbolicLink()) {
      throw new Error(`Ledger parent directory must not be a symlink: ${parentDir}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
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

function withLedgerLock<T>(resolvedPath: string, fn: () => T): T {
  const lockPath = `${resolvedPath}.lock`;
  const lockFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    (constants.O_NOCTTY ?? 0);
  const deadline = Date.now() + LEDGER_LOCK_WAIT_MS;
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
        if (Date.now() - lockStat.mtimeMs > LEDGER_LOCK_STALE_MS) {
          try {
            unlinkSync(lockPath);
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw unlinkErr;
          }
        }
      }
      if (Date.now() >= deadline) {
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
  assertParentDirNotSymlink(resolvedPath);
  mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  assertParentDirNotSymlink(resolvedPath);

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
    const priorSize = stat.size;
    try {
      let offset = 0;
      while (offset < payload.length) {
        const written = writeSync(fd, payload, offset, payload.length - offset);
        if (written <= 0) {
          throw new Error(`Short write while appending to ledger: ${resolvedPath}`);
        }
        offset += written;
      }
    } catch (writeErr) {
      try {
        ftruncateSync(fd, priorSize);
      } catch {
        // Best-effort rollback of partial line on write failure.
      }
      throw writeErr;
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
  assertParentDirNotSymlink(resolvedPath);
  mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
  return withLedgerLock(resolvedPath, () =>
    appendSweepLedgerEntryUnlocked(resolvedPath, result, options),
  );
}

function readSweepLedgerEntriesUnlocked(resolvedPath: string): SweepLedgerEntry[] {
  assertParentDirNotSymlink(resolvedPath);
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
      if (parsed?.schema === SWEEP_LEDGER_SCHEMA && typeof parsed.run_id === 'string' && typeof parsed.runtime === 'string') {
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
  assertParentDirNotSymlink(resolvedPath);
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
