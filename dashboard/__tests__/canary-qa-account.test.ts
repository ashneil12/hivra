import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ensureCanaryQaAccount } from '../scripts/lib/repair-canary-qa-account';
import {
  assertCanaryQaBaseUrl,
  assertCanaryQaClerkKey,
  assertCanaryQaSupabaseUrl,
  CANARY_SELF_HOSTED_SUPABASE_HOST_SHA256,
  CANARY_SUPABASE_HOST_SHA256,
  CANARY_SUPABASE_HOST_SHA256_ALLOWLIST,
  canaryQaCreditMicroUsd,
  hasCanaryQaEmail,
  readCanaryQaEmail,
} from '../e2e/canary-qa/config';

const email = 'qa-fixture+clerk_test@example.com';
const fixtureHost = 'fixture-project.supabase.co';
const fixtureHash = createHash('sha256').update(fixtureHost).digest('hex');

describe('standing Canary QA account guards', () => {
  it('reads the address only from env and requires a Clerk test address on a reserved domain', () => {
    expect(() => readCanaryQaEmail({})).toThrow(/CANARY_QA_EMAIL is not set/);
    expect(hasCanaryQaEmail({})).toBe(false);
    expect(() => readCanaryQaEmail({ CANARY_QA_EMAIL: 'qa@example.com' })).toThrow(/not a Clerk test address/);
    expect(() => readCanaryQaEmail({ CANARY_QA_EMAIL: 'qa+clerk_test@hivra.cloud' })).toThrow(/reserved example domain/);
    expect(readCanaryQaEmail({ CANARY_QA_EMAIL: ' QA-Fixture+clerk_test@Example.com ' })).toBe(email);
    expect(hasCanaryQaEmail({ CANARY_QA_EMAIL: ' QA-Fixture+clerk_test@Example.com ' })).toBe(true);
  });

  it('supports a 0600 local QA email file and refuses loose permissions or symlinks', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hivra-qa-email-test-'));
    try {
      const emailFile = path.join(dir, 'qa-account-email');
      writeFileSync(emailFile, 'QA-Fixture+clerk_test@Example.com\n', { mode: 0o600 });
      chmodSync(emailFile, 0o600);
      expect(readCanaryQaEmail({ CANARY_QA_EMAIL_FILE: emailFile })).toBe(email);
      expect(hasCanaryQaEmail({ CANARY_QA_EMAIL_FILE: emailFile })).toBe(true);

      // Explicit env var overrides file.
      const envEmail = 'override+clerk_test@example.com';
      expect(readCanaryQaEmail({ CANARY_QA_EMAIL: envEmail, CANARY_QA_EMAIL_FILE: emailFile })).toBe(envEmail);

      // Loose permissions are rejected fail-closed.
      chmodSync(emailFile, 0o644);
      expect(() => readCanaryQaEmail({ CANARY_QA_EMAIL_FILE: emailFile })).toThrow(/permissions are too open/);
      chmodSync(emailFile, 0o600);

      // Symlinks are rejected fail-closed.
      const linkPath = path.join(dir, 'qa-link');
      symlinkSync(emailFile, linkPath);
      expect(() => readCanaryQaEmail({ CANARY_QA_EMAIL_FILE: linkPath })).toThrow(/non-regular QA email file/);

      // Missing file returns false for hasCanaryQaEmail and throws for readCanaryQaEmail.
      const missingPath = path.join(dir, 'does-not-exist');
      expect(hasCanaryQaEmail({ CANARY_QA_EMAIL_FILE: missingPath })).toBe(false);
      expect(() => readCanaryQaEmail({ CANARY_QA_EMAIL_FILE: missingPath })).toThrow(/CANARY_QA_EMAIL is not set/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses live and unrecognised Clerk keys', () => {
    expect(() => assertCanaryQaClerkKey('sk_live_abc')).toThrow(/live Clerk secret key/);
    expect(() => assertCanaryQaClerkKey('')).toThrow(/sk_test_/);
    expect(() => assertCanaryQaClerkKey('pk_test_abc')).toThrow(/sk_test_/);
    expect(() => assertCanaryQaClerkKey('sk_test_abc')).not.toThrow();
  });

  it('refuses every Supabase project but Canary (hosted and self-hosted allowlist)', () => {
    expect(CANARY_SUPABASE_HOST_SHA256_ALLOWLIST).toEqual([
      CANARY_SUPABASE_HOST_SHA256,
      CANARY_SELF_HOSTED_SUPABASE_HOST_SHA256,
    ]);
    expect(assertCanaryQaSupabaseUrl('https://supabase-canary.hermesos.cloud/')).toBe(
      'https://supabase-canary.hermesos.cloud',
    );
    expect(() => assertCanaryQaSupabaseUrl('https://supabase.canary.hermesos.cloud')).toThrow(/only the Canary project/);
    expect(() => assertCanaryQaSupabaseUrl('https://supabase.hivra.cloud')).toThrow(/only the Canary project/);
    expect(() => assertCanaryQaSupabaseUrl('https://supabase.familyapp.life')).toThrow(/only the Canary project/);
    expect(() => assertCanaryQaSupabaseUrl('http://supabase-canary.hermesos.cloud')).toThrow(/only the Canary project/);
    expect(() => assertCanaryQaSupabaseUrl('https://supabase-canary.hermesos.cloud:8443')).toThrow(
      /credentials or non-default port/,
    );
    expect(() => assertCanaryQaSupabaseUrl('https://user:pass@supabase-canary.hermesos.cloud')).toThrow(
      /credentials or non-default port/,
    );
    expect(() => assertCanaryQaSupabaseUrl('https://supabase-canary.hermesos.cloud/evil?a=1#b')).toThrow(
      /path, query, or fragment/,
    );
    expect(() => assertCanaryQaSupabaseUrl('https://some-other-project.supabase.co')).toThrow(/only the Canary project/);
    expect(() => assertCanaryQaSupabaseUrl(`https://${fixtureHost}`)).toThrow(/only the Canary project/);
    expect(() => assertCanaryQaSupabaseUrl(`http://${fixtureHost}`, fixtureHash)).toThrow(/only the Canary project/);
    expect(() => assertCanaryQaSupabaseUrl(undefined)).toThrow(/missing or invalid/);
    expect(assertCanaryQaSupabaseUrl(`https://${fixtureHost}/`, fixtureHash)).toBe(`https://${fixtureHost}`);
    expect(assertCanaryQaSupabaseUrl(`https://${fixtureHost}/`, [fixtureHash])).toBe(`https://${fixtureHost}`);
  });

  it('refuses production and look-alike app hosts', () => {
    expect(() => assertCanaryQaBaseUrl('https://hivra.cloud')).toThrow(/refusing to target/);
    expect(() => assertCanaryQaBaseUrl('https://canary.hermesos.cloud.evil.test')).toThrow(/refusing to target/);
    expect(() => assertCanaryQaBaseUrl('http://canary.hermesos.cloud')).toThrow(/HTTPS Canary origin/);
    expect(() => assertCanaryQaBaseUrl('https://canary.hermesos.cloud:8443')).toThrow(/HTTPS Canary origin/);
    expect(() => assertCanaryQaBaseUrl('https://canary.hermesos.cloud/sign-up')).toThrow(/HTTPS Canary origin/);
    expect(assertCanaryQaBaseUrl('https://canary.hermesos.cloud/')).toBe('https://canary.hermesos.cloud');
    expect(assertCanaryQaBaseUrl('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
  });

  it('caps the credit reset', () => {
    expect(canaryQaCreditMicroUsd({})).toBe(2_000_000);
    expect(canaryQaCreditMicroUsd({ CANARY_QA_CREDIT_USD: '0' })).toBe(0);
    expect(() => canaryQaCreditMicroUsd({ CANARY_QA_CREDIT_USD: '50' })).toThrow(/capped/);
    expect(() => canaryQaCreditMicroUsd({ CANARY_QA_CREDIT_USD: '-1' })).toThrow(/from 0/);
  });

  it('makes no request with a live key or a non-Canary database', async () => {
    const fetchImpl = jest.fn();
    const base = { email, serviceRoleKey: 'service', creditMicroUsd: 0, fetchImpl: fetchImpl as unknown as typeof fetch };
    await expect(
      ensureCanaryQaAccount({ ...base, clerkSecretKey: 'sk_live_abc', supabaseUrl: `https://${fixtureHost}` }),
    ).rejects.toThrow(/live Clerk secret key/);
    await expect(
      ensureCanaryQaAccount({ ...base, clerkSecretKey: 'sk_test_abc', supabaseUrl: 'https://prod-like.supabase.co' }),
    ).rejects.toThrow(/only the Canary project/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
