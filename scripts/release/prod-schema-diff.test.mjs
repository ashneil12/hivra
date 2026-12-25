import assert from 'node:assert/strict';
import test from 'node:test';
import {
  QUERIES,
  buildReadOnlyJsonQuery,
  diffSnapshots,
  queryPostgres,
  renderMarkdown,
  resolveDiffTarget,
  sanitizePostgresUrlForPsql,
  snapshotPostgres,
} from './prod-schema-diff.mjs';

const fn = (sig, extra = {}) => ({ sig, h: 'x', secdef: false, config: '', anon_exec: false, auth_exec: false, service_exec: true, is_trigger: false, ...extra });

test('separates table-level drift from objects implied by one-sided tables', () => {
  const canary = {
    tables: [{ name: 'shared', rls: true, force_rls: false }, { name: 'new_table', rls: true, force_rls: false }],
    columns: [{ t: 'shared', c: 'id', type: 'uuid', not_null: true }, { t: 'shared', c: 'added', type: 'text', not_null: false },
      { t: 'new_table', c: 'id', type: 'uuid', not_null: true }],
    functions: [fn('f()', { h: 'new' })],
  };
  const prod = {
    tables: [{ name: 'shared', rls: true, force_rls: false }, { name: 'legacy', rls: false, force_rls: false }],
    columns: [{ t: 'shared', c: 'id', type: 'uuid', not_null: true }, { t: 'legacy', c: 'id', type: 'int', not_null: true }],
    functions: [fn('f()', { h: 'old' }), fn('open(uuid)', { secdef: true, anon_exec: true })],
  };
  const d = diffSnapshots(canary, prod);
  assert.deepEqual(d.tables.onlyA, ['new_table']);
  assert.deepEqual(d.tables.onlyB, ['legacy']);
  assert.deepEqual(d.columns.onlyA, ['shared.added']);
  assert.equal(d.columns.impliedByTableA, 1);
  assert.equal(d.columns.impliedByTableB, 1);
  assert.deepEqual(d.functions.changed.map((c) => c.key), ['f()']);
  assert.deepEqual(d.risks.exposedDefinerB, ['open(uuid)']);
  assert.deepEqual(d.risks.rlsOffB, ['legacy']);
  assert.match(renderMarkdown(d), /\| tables \| 2 \| 2 \| 1 \| 1 \| 0 \|/);
});

test('trigger functions are not reported as callable definers', () => {
  const d = diffSnapshots({ functions: [] }, { functions: [fn('guard()', { secdef: true, anon_exec: true, is_trigger: true })] });
  assert.deepEqual(d.risks.exposedDefinerB, []);
});

test('Wave 11: QUERIES.columns selects c.relname as t so table keys match tables query', () => {
  assert.match(QUERIES.columns, /select\s+c\.relname\s+as\s+t/i);
});

test('buildReadOnlyJsonQuery wraps queries in BEGIN TRANSACTION READ ONLY with statement_timeout', () => {
  const wrapped = buildReadOnlyJsonQuery('select 1 as n -- trailing comment');
  assert.match(wrapped, /^BEGIN TRANSACTION READ ONLY;/);
  assert.match(wrapped, /SET LOCAL statement_timeout = '30000';/);
  assert.match(wrapped, /json_agg\(row_to_json\(_q\)\)/);
  assert.match(wrapped, /FROM \(\nselect 1 as n -- trailing comment\n\) AS _q;/);
  assert.match(wrapped, /COMMIT;$/);
});

test('sanitizePostgresUrlForPsql extracts password out of argv and rejects query passwords or non-postgres URLs', () => {
  const clean = sanitizePostgresUrlForPsql('postgresql://ro_user:s%3Aecret@10.250.0.5:5432/postgres?sslmode=require');
  assert.equal(clean.password, 's:ecret');
  assert.equal(clean.safeDbUrl, 'postgresql://ro_user@10.250.0.5:5432/postgres?sslmode=require');
  assert.ok(!clean.safeDbUrl.includes('ecret'));
  assert.throws(
    () => sanitizePostgresUrlForPsql('postgresql://ro_user@10.250.0.5:5432/postgres?password=leaked'),
    /must not pass password in query parameters/,
  );
  assert.throws(() => sanitizePostgresUrlForPsql('https://supabase.hivra.cloud'), /Unsupported Postgres DB URL protocol/);
  assert.throws(() => sanitizePostgresUrlForPsql('not-a-url'), /Invalid Postgres DB URL/);
});

test('resolveDiffTarget supports direct Postgres, Management API fallback, and mixed-mode diffs', () => {
  const mixedEnv = {
    HIVRA_CANARY_DB_URL: 'postgres://ro:pw@10.250.0.10:5432/postgres',
    HIVRA_PROD_DB_REF: 'prodref123456',
  };
  assert.deepEqual(resolveDiffTarget('canary', mixedEnv), {
    mode: 'postgres',
    dbUrl: 'postgres://ro:pw@10.250.0.10:5432/postgres',
  });
  assert.deepEqual(resolveDiffTarget('prod', mixedEnv), {
    mode: 'management_api',
    ref: 'prodref123456',
  });
  assert.equal(resolveDiffTarget('canary', {}), null);
});

test('queryPostgres and snapshotPostgres pass read-only SQL, redact errors, and fail closed on empty output', async () => {
  const calls = [];
  const runPsql = ({ safeDbUrl, password, sql }) => {
    calls.push({ safeDbUrl, password, sql });
    assert.ok(!safeDbUrl.includes('topsecret'));
    assert.equal(password, 'topsecret');
    assert.match(sql, /^BEGIN TRANSACTION READ ONLY;/);
    return JSON.stringify([{ name: 'example_table', rls: true, force_rls: false }]);
  };
  const rows = await queryPostgres('postgres://ro:topsecret@10.250.0.10:5432/postgres', QUERIES.tables, { runPsql });
  assert.deepEqual(rows, [{ name: 'example_table', rls: true, force_rls: false }]);

  await assert.rejects(
    queryPostgres('postgres://ro:topsecret@10.250.0.10:5432/postgres', QUERIES.tables, {
      runPsql: () => {
        const err = new Error('auth failed for topsecret');
        err.stderr = 'FATAL: password authentication failed for topsecret';
        throw err;
      },
    }),
    (err) => !err.message.includes('topsecret') && err.message.includes('[REDACTED]'),
  );

  await assert.rejects(
    queryPostgres('postgres://ro:topsecret@10.250.0.10:5432/postgres', QUERIES.tables, { runPsql: () => '' }),
    /returned empty output/,
  );

  const snap = await snapshotPostgres('postgres://ro:topsecret@10.250.0.10:5432/postgres', { runPsql });
  assert.equal(calls.length, 1 + Object.keys(QUERIES).length);
  assert.equal(snap.tables[0].name, 'example_table');
  assert.ok(snap.takenAt);
});

