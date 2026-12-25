/**
 * The standing Canary QA account: one passwordless +clerk_test user on the
 * Canary Clerk development instance that any person or agent can sign into
 * with Clerk's fixed test code. Its address lives only in CANARY_QA_EMAIL and
 * in private notes, never in this public repository: the code is public, so
 * the address is the credential.
 *
 * These guards keep every write on Canary. They are pure so they can be unit
 * tested without network access.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { assertClerkTestAuditEmail, assertNotProduction } from '../first-run-audit/config';

export const CANARY_QA_EMAIL_ENV = 'CANARY_QA_EMAIL';
export const CANARY_QA_EMAIL_FILE_ENV = 'CANARY_QA_EMAIL_FILE';
export const CANARY_QA_PLAN = 'operator';
/** Pro ("operator") as src/lib/subscription/plans.ts and agent-slots.ts define it. */
export const CANARY_QA_PLAN_SIZE = Object.freeze({
  instance_limit: 3,
  total_cpu_budget: 2,
  total_ram_budget: 4096,
  pool_priority: 1,
});
/** manual_ ids are never reset by the subscription-state reconciler. */
export const CANARY_QA_SUBSCRIPTION_ID = 'manual_operator_canary_qa_account';
export const CANARY_QA_DEFAULT_CREDIT_USD = 2;
export const CANARY_QA_MAX_CREDIT_USD = 5;
/** Ledger actor on every credit reset, so the resets are easy to find. */
export const CANARY_QA_LEDGER_ACTOR = 'canary_qa_account';

/**
 * SHA-256 of the hosted Canary Supabase hostname. Hashed so the project ref
 * stays out of the public tree while any other project (production included)
 * is refused.
 */
export const CANARY_SUPABASE_HOST_SHA256 = '26724a739d6c5e448cb300d534c4071ee86aecf81463ff55f3238ff038ef3735';

/**
 * SHA-256 of the canonical self-hosted Canary Supabase hostname
 * (`supabase-canary.hermesos.cloud`, 1-level subdomain covered by Cloudflare
 * Universal SSL `*.hermesos.cloud`). Kept in the pinned allowlist alongside
 * the legacy hosted hash so Canary QA stays green before and after cutover.
 */
export const CANARY_SELF_HOSTED_SUPABASE_HOST_SHA256 =
  '3868400583c1ba6dde6d55915aaa28687cd9d1e830ab07a91a5123e76d6d58fc';

/** Pinned SHA-256 allowlist of accepted Canary Supabase hostnames. */
export const CANARY_SUPABASE_HOST_SHA256_ALLOWLIST: readonly string[] = Object.freeze([
  CANARY_SUPABASE_HOST_SHA256,
  CANARY_SELF_HOSTED_SUPABASE_HOST_SHA256,
]);

/** Default owner-only local file holding the standing Canary QA address,
 * outside any git checkout (mirrors the certification runner's state layout). */
export function defaultCanaryQaEmailPath(env: Record<string, string | undefined> = process.env): string {
  const stateRoot = env.XDG_STATE_HOME?.trim() || path.join(homedir(), '.local', 'state');
  return path.join(stateRoot, 'hivra-canary-qa', 'qa-account-email');
}

/** Read and validate a standing Canary QA address from an owner-only (0600)
 * regular file. Returns null when the file does not exist or is empty; refuses
 * symlinks, wrong ownership, or group/world-readable permissions. */
export function readCanaryQaEmailFromFile(filePath: string): string | null {
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`[canary-qa] refusing non-regular QA email file: ${filePath}`);
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new Error(`[canary-qa] QA email file must be owned by the current user: ${filePath}`);
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(`[canary-qa] QA email file permissions are too open (${(stats.mode & 0o777).toString(8)}); run chmod 600 ${filePath}`);
  }
  const email = readFileSync(filePath, 'utf8').trim().toLowerCase();
  if (!email) return null;
  assertClerkTestAuditEmail(email);
  return email;
}

/** Resolve the standing Canary QA address from CANARY_QA_EMAIL, or from
 * CANARY_QA_EMAIL_FILE, or (when reading process.env) from the default 0600
 * local state file. Passing an explicit env object without CANARY_QA_EMAIL_FILE
 * stays pure and never touches the filesystem. */
export function resolveCanaryQaEmail(env: Record<string, string | undefined> = process.env): string | null {
  const fromEnv = env[CANARY_QA_EMAIL_ENV]?.trim().toLowerCase();
  if (fromEnv) {
    assertClerkTestAuditEmail(fromEnv);
    return fromEnv;
  }
  const explicitFile = env[CANARY_QA_EMAIL_FILE_ENV]?.trim();
  if (explicitFile) {
    return readCanaryQaEmailFromFile(explicitFile);
  }
  if (env === process.env) {
    return readCanaryQaEmailFromFile(defaultCanaryQaEmailPath(env));
  }
  return null;
}

export function hasCanaryQaEmail(env: Record<string, string | undefined> = process.env): boolean {
  return resolveCanaryQaEmail(env) !== null;
}

export function readCanaryQaEmail(env: Record<string, string | undefined> = process.env): string {
  const email = resolveCanaryQaEmail(env);
  if (!email) {
    throw new Error(
      `[canary-qa] ${CANARY_QA_EMAIL_ENV} is not set (and no 0600 file at ${defaultCanaryQaEmailPath()}). The address is kept in private notes or the local state file, not in the repository.`,
    );
  }
  return email;
}

export function assertCanaryQaClerkKey(secretKey: string | null | undefined): asserts secretKey is string {
  if (secretKey?.startsWith('sk_live_')) {
    throw new Error('[canary-qa] refusing a live Clerk secret key (sk_live_…). The QA account exists only on the Canary Clerk development instance.');
  }
  if (!secretKey?.startsWith('sk_test_')) {
    throw new Error('[canary-qa] CLERK_SECRET_KEY must be the Canary Clerk development key (sk_test_…).');
  }
}

export function assertCanaryQaSupabaseUrl(
  url: string | null | undefined,
  expectedHostSha256: string | readonly string[] = CANARY_SUPABASE_HOST_SHA256_ALLOWLIST,
): string {
  let parsed: URL;
  try {
    parsed = new URL(url ?? '');
  } catch {
    throw new Error('[canary-qa] the Supabase URL is missing or invalid.');
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new Error('[canary-qa] refusing Supabase URL with credentials or non-default port.');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('[canary-qa] refusing Supabase URL with path, query, or fragment.');
  }
  const host = parsed.hostname.toLowerCase();
  const digest = createHash('sha256').update(host).digest('hex');
  const allowed = typeof expectedHostSha256 === 'string' ? [expectedHostSha256] : expectedHostSha256;
  if (parsed.protocol !== 'https:' || allowed.length === 0 || !allowed.includes(digest)) {
    throw new Error(`[canary-qa] refusing Supabase host "${host}": only the Canary project is allowed.`);
  }
  return parsed.origin;
}

export function assertCanaryQaBaseUrl(baseUrl: string): string {
  assertNotProduction(baseUrl);
  const parsed = new URL(baseUrl);
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if ((parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) ||
      (!local && parsed.port) || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('[canary-qa] use the HTTPS Canary origin or a local fixture origin.');
  }
  return parsed.origin;
}

/** Target credit in micro-USD: default $2, never above $5. */
export function canaryQaCreditMicroUsd(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CANARY_QA_CREDIT_USD?.trim();
  let usd = CANARY_QA_DEFAULT_CREDIT_USD;
  if (raw) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`[canary-qa] CANARY_QA_CREDIT_USD must be a number from 0 to ${CANARY_QA_MAX_CREDIT_USD}.`);
    }
    usd = parsed;
  }
  if (usd > CANARY_QA_MAX_CREDIT_USD) {
    throw new Error(`[canary-qa] CANARY_QA_CREDIT_USD is capped at $${CANARY_QA_MAX_CREDIT_USD}.`);
  }
  return Math.round(usd * 1_000_000);
}
