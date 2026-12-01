/** @jest-environment node */
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const migration = readFileSync(path.join(__dirname, "../../supabase/migrations/20261201202000_provider_release_admission_2026_12_01_2.sql"), "utf8");
const previousVersion = "2026.12.01.1";
const previousDigest = "d6fb4109ae9fcf8698045355de61c979caf3eac969a5a801ce47ee6c061a995d";
const candidateVersion = "2026.12.01.2";
const candidateDigest = "6af734b2931710ade5b123ae69fa93fb3e161fb732821770159cdbd03d174c9a";
const priorClosure = "ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91";
const candidateClosure = "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe";
const olderVersion = "2026.11.15.8";
const olderDigest = "697c6313094ef71186f966402e32524d8ae9f49c0f1b86d4d9d918dac8e0d499";
const prepared = "public.admit_prepared_provider_computer";
const preparedSignature = `${prepared}(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)`;
const native = "public.hivra_provider_native_identity_valid";
const desktop = "public.hivra_provider_desktop_identity_valid";
const identitySignature = (fn: string) => `${fn}(jsonb,uuid,uuid)`;
const pair = (version: string, digest: string) =>
  `(p_identity->'bundle'->>'bundleSha256'='${digest}' and p_identity->'bundle'->>'provisionerVersion'='${version}')`;
const guard = (fn: string, predicate: string, extra = "") => `
  create or replace function ${fn}(p_identity jsonb, p_agent_id uuid, p_operation_id uuid)
  returns boolean language sql immutable set search_path=public,pg_temp as $$
    select (p_identity->>'agentId'=p_agent_id::text and p_identity->>'operationId'=p_operation_id::text
      and (${predicate})${extra}) is true;
  $$;
`;
const nativeClosureClause = `
      and p_identity->'nativeCleanup'->>'closureSha256'='${priorClosure}'`;

let db: PGlite;

beforeEach(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create function ${preparedSignature} returns boolean language sql security definer set search_path=public,pg_temp as $$
      select $1 in ('2026.11.29.5','${previousVersion}','${olderVersion}');
    $$;
    ${guard(native, `${pair(previousVersion, previousDigest)} or ${pair(olderVersion, olderDigest)}`, nativeClosureClause)}
    ${guard(desktop, `${pair(previousVersion, previousDigest)} or ${pair(olderVersion, olderDigest)}`)}
    revoke all on function ${preparedSignature}, ${identitySignature(native)}, ${identitySignature(desktop)}
      from public,anon,authenticated;
    grant execute on function ${preparedSignature}, ${identitySignature(native)}, ${identitySignature(desktop)} to service_role;
  `);
}, 30_000);

afterEach(async () => {
  await db.close();
});

const definitions = async () => (await db.query<{ oid: number; proowner: number; proacl: string; body: string }>(`
  select p.oid, p.proowner, p.proacl::text, pg_get_functiondef(p.oid) as body
  from pg_proc p
  where p.oid in ('${preparedSignature}'::regprocedure,
                  '${identitySignature(native)}'::regprocedure, '${identitySignature(desktop)}'::regprocedure)
  order by p.proname;
`)).rows;

it("adds one prepared version and two sealed identity admissions without rewriting predecessors or privileges", async () => {
  const before = await definitions();
  await db.exec(migration);
  const after = await definitions();
  expect(after).toEqual(before.map((fn) => ({
    ...fn,
    body: fn.body
      .replace(`'${previousVersion}','${olderVersion}'`, `'${previousVersion}','${candidateVersion}','${olderVersion}'`)
      .replace(pair(previousVersion, previousDigest), `${pair(previousVersion, previousDigest)} or ${pair(candidateVersion, candidateDigest)}`)
      .replace(
        `and p_identity->'nativeCleanup'->>'closureSha256'='${priorClosure}'`,
        `and p_identity->'nativeCleanup'->>'closureSha256'=case when p_identity->'bundle'->>'bundleSha256'='${candidateDigest}' then '${candidateClosure}' else '${priorClosure}' end`,
      ),
  })));
  await db.exec(migration);
  expect(await definitions()).toEqual(after);

  const agentId = "00000000-0000-0000-0000-000000000001";
  const operationId = "00000000-0000-0000-0000-000000000002";
  await db.exec("set role service_role");
  for (const [version, digest, closure, preparedOk, nativeOk, desktopOk] of [
    [previousVersion, previousDigest, priorClosure, true, true, true],
    [previousVersion, previousDigest, candidateClosure, true, false, true],
    [olderVersion, olderDigest, priorClosure, true, true, true],
    [candidateVersion, candidateDigest, candidateClosure, true, true, true],
    [candidateVersion, candidateDigest, priorClosure, true, false, true],
    [candidateVersion, previousDigest, candidateClosure, true, false, false],
    [candidateVersion, "0".repeat(64), candidateClosure, true, false, false],
    [previousVersion, candidateDigest, priorClosure, true, false, false],
    ["2026.11.29.3", candidateDigest, candidateClosure, false, false, false],
    ["2026.11.29.4", "e2a6ec8e56dac79dd49a55eb39da2b9671b5cbdecb8de1d050eb704d3145188d", priorClosure, false, false, false],
  ] as const) {
    const identity = { agentId, operationId, bundle: { bundleSha256: digest, provisionerVersion: version }, nativeCleanup: { closureSha256: closure } };
    const { rows } = await db.query(`
      select ${prepared}($1,null,null,null,null,null,null,null,null) as prepared,
             ${native}($2,$3,$4) as native, ${desktop}($2,$3,$4) as desktop
    `, [version, identity, agentId, operationId]);
    expect(rows).toEqual([{ prepared: preparedOk, native: nativeOk, desktop: desktopOk }]);
  }
}, 30_000);

it.each([
  ["missing predecessor", pair(olderVersion, olderDigest), "anchor mismatch"],
  ["duplicate predecessor", `${pair(previousVersion, previousDigest)} or ${pair(previousVersion, previousDigest)}`, "anchor mismatch"],
  ["candidate with the wrong digest", `${pair(previousVersion, previousDigest)} or ${pair(candidateVersion, previousDigest)}`, "candidate mismatch"],
])("fails atomically for a %s", async (_case, predicate, message) => {
  await db.exec(guard(desktop, predicate));
  const before = await definitions();
  await expect(db.exec(migration)).rejects.toThrow(`Provider release admission ${message}: ${identitySignature(desktop)}`);
  expect(await definitions()).toEqual(before);
}, 30_000);
