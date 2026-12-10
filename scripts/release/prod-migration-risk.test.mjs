import assert from 'node:assert/strict';
import test from 'node:test';
import { analyseMigration, stripBodies } from './prod-migration-risk.mjs';

const prod = {
  tables: [{ name: 'agents' }, { name: 'users' }],
  row_estimates: [{ name: 'agents', rows: 107 }],
  functions: [{ sig: 'touch()' }],
  prodOnlyTables: ['users'],
};

test('a new table with its own policies is additive', () => {
  const r = analyseMigration('m', 'create table if not exists public.fresh (id uuid primary key);\nalter table public.fresh enable row level security;', prod);
  assert.equal(r.verdict, 'ADDITIVE');
});

test('NOT NULL and validated constraints on a populated prod table are not safe as-is', () => {
  const r = analyseMigration('m', "alter table public.agents alter column mode set not null;\nalter table public.agents add constraint agents_mode_check check (mode in ('a'));", prod);
  assert.equal(r.verdict, 'NOT-AS-IS');
  assert.deepEqual(r.flags.map((f) => f.code), ['NOT_NULL_ON_PROD_TABLE', 'CONSTRAINT_ON_PROD_TABLE']);
});

test('NOT VALID constraints and function-body text do not trip top-level checks', () => {
  const sql = "alter table public.agents add constraint c check (x > 0) not valid;\ncreate or replace function public.f() returns void language plpgsql as $$ begin delete from agents; end $$;";
  const r = analyseMigration('m', sql, prod);
  assert.equal(r.flags.some((f) => f.code === 'CONSTRAINT_ON_PROD_TABLE' || f.code === 'DATA'), false);
});

test('flags prod-only table references, replaced prod functions and existing tables', () => {
  const sql = "create table if not exists public.agents (id uuid);\ncreate or replace function public.touch() returns trigger language plpgsql as $f$ begin return new; end $f$;\ninsert into public.users (id) values (1);";
  const codes = analyseMigration('m', sql, prod).flags.map((f) => f.code);
  assert.ok(codes.includes('CREATE_EXISTING_TABLE'));
  assert.ok(codes.includes('REPLACES_PROD_FUNCTION'));
  assert.ok(codes.includes('REFERENCES_PROD_ONLY_TABLE'));
  assert.ok(codes.includes('DATA'));
});

test('auth.users is not the prod-only public.users table', () => {
  const r = analyseMigration('m', 'create table public.x (user_id uuid references auth.users(id));', prod);
  assert.equal(r.flags.some((f) => f.code === 'REFERENCES_PROD_ONLY_TABLE'), false);
});

test('stripBodies hides dollar-quoted bodies', () => {
  assert.doesNotMatch(stripBodies('do $$ begin update t set a = 1; end $$;').text, /update/);
});

test('Wave 11: catches multi-line ALTER TABLE, mixed NOT VALID + validated constraints, and commented SECDEF revokes', () => {
  const prod = { tables: [{ name: 'users' }], row_estimates: [{ name: 'users', rows: 100 }], functions: [] };
  const multiLine = 'ALTER TABLE\n  public.users\n  DROP COLUMN legacy;';
  const r1 = analyseMigration('m1', multiLine, prod);
  assert.ok(r1.flags.some((f) => f.code === 'DESTRUCTIVE_ALTER'));

  const mixed = 'ALTER TABLE public.users ADD CONSTRAINT c1 CHECK (x > 0) NOT VALID; ALTER TABLE public.users ADD CONSTRAINT c2 CHECK (y > 0);';
  const r2 = analyseMigration('m2', mixed, prod);
  assert.ok(r2.flags.some((f) => f.code === 'CONSTRAINT_ON_PROD_TABLE'));

  const secdef = 'CREATE FUNCTION public.f1() RETURNS void LANGUAGE sql SECURITY DEFINER AS $fn1$ SELECT 1; $fn1$;\n-- revoke execute on function public.f1() from anon, authenticated;';
  const r3 = analyseMigration('m3', secdef, prod);
  assert.ok(r3.flags.some((f) => f.code === 'SECDEF_NO_REVOKE'));
});

