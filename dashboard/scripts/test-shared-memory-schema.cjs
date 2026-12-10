// Shared Memory System (Tier A hivra_pg): apply the B1 migration and the
// Tier A migration twice in PostgreSQL/WASM (PGlite) and prove:
//   - Double-apply idempotency
//   - Service-role-only lockdown (RLS, table & function privileges, pinned search_path)
//   - Personal opt-in, pause, opt-out, and consent receipt + audit + responsibility
//   - Personal auto-grant for org write (and refusal on team orgs)
//   - Put page (replace + append), max_pages enforcement, digest-only audit
//   - Search ranking (FTS + ILIKE fallback + pinned boost), brief, list
//   - Soft-delete (forget), immutable revision log (UPDATE/DELETE/TRUNCATE refused), restore
//   - Single-use nonce issuance, consumption, replay rejection, and expiry
//   - Cross-org isolation across get, search, brief, list, and restore
//   - Backend routing config and agent enrollment tracking
//   - Full erasure via hivra_brain_erase_all_pages and hivra_net_erase_personal_org cascade
// Entirely in memory: no credentials or live database.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const B1_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261008100000_agent_network_identity_policy.sql"
);
const TIER_A_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261201100000_shared_memory_tier_a.sql"
);
const WORKFLOWS_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261201110000_shared_memory_workflows_and_apps.sql"
);
const WAVE4_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261201170000_shared_memory_episodes_hybrid_review.sql"
);
const FIX_EXTERNAL_CLIENT_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261201180000_fix_external_client_event_id_bigint.sql"
);
const SUMMARIZER_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261202000000_shared_memory_summarizer_config.sql"
);
const LOCAL_CLI_SUMMARIZER_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261202020000_shared_memory_local_cli_summarizer.sql"
);
const LOCAL_CLI_DEFAULT_EMBEDDINGS_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261202030000_shared_memory_local_cli_default_and_embeddings.sql"
);
const PROJECT_SCOPING_MIGRATION = path.resolve(
  __dirname,
  "../supabase/migrations/20261210140000_brain_project_scoping_and_hygiene.sql"
);

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const KEY = (n) => String(n).padStart(43, "B");
const OWNER = "user_alice";
const OTHER = "user_bob";

async function main() {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create table public.hivra_canonical_agent_identities(
        id uuid primary key, user_id text not null, unique (id, user_id));
    `);

    const b1Sql = fs.readFileSync(B1_MIGRATION, "utf8");
    const tierASql = fs.readFileSync(TIER_A_MIGRATION, "utf8");
    const workflowsSql = fs.readFileSync(WORKFLOWS_MIGRATION, "utf8");
    const wave4Sql = fs.readFileSync(WAVE4_MIGRATION, "utf8");
    const fixExternalClientSql = fs.readFileSync(FIX_EXTERNAL_CLIENT_MIGRATION, "utf8");
    const summarizerSql = fs.readFileSync(SUMMARIZER_MIGRATION, "utf8");
    const localCliSummarizerSql = fs.readFileSync(LOCAL_CLI_SUMMARIZER_MIGRATION, "utf8");
    const localCliDefaultEmbSql = fs.readFileSync(LOCAL_CLI_DEFAULT_EMBEDDINGS_MIGRATION, "utf8");
    const projectScopingSql = fs.readFileSync(PROJECT_SCOPING_MIGRATION, "utf8");

    await db.exec(b1Sql);
    await db.exec(tierASql);
    await db.exec(tierASql); // 100% idempotent on re-run
    await db.exec(workflowsSql);
    await db.exec(workflowsSql); // 100% idempotent on re-run
    await db.exec(wave4Sql);
    await db.exec(wave4Sql); // 100% idempotent on re-run
    await db.exec(fixExternalClientSql);
    await db.exec(fixExternalClientSql); // 100% idempotent on re-run
    await db.exec(summarizerSql);
    await db.exec(summarizerSql); // 100% idempotent on re-run
    await db.exec(localCliSummarizerSql);
    await db.exec(localCliSummarizerSql); // 100% idempotent on re-run
    await db.exec(localCliDefaultEmbSql);
    await db.exec(localCliDefaultEmbSql); // 100% idempotent on re-run
    await db.exec(projectScopingSql);
    await db.exec(projectScopingSql); // 100% idempotent on re-run

    const one = async (q, args = []) => (await db.query(q, args)).rows[0];
    const rows = async (q, args = []) => (await db.query(q, args)).rows;
    const asRole = async (role, fn) => {
      await db.exec(`set role ${role}`);
      try {
        return await fn();
      } finally {
        await db.exec("reset role");
      }
    };
    const svc = (fn) => asRole("service_role", fn);
    const call = (fnSql, args = []) => svc(() => one(`select ${fnSql} as r`, args).then((row) => row.r));
    const callRow = (fnSql, args = []) => svc(() => one(`select * from ${fnSql}`, args));
    const callRows = (fnSql, args = []) => svc(() => rows(`select * from ${fnSql}`, args));
    const rejects = async (promise, pattern, label) => {
      try {
        await promise;
      } catch (error) {
        assert.match(`${error.code || ""} ${error.message}`, pattern, `${label}: wrong error: ${error.message}`);
        return error;
      }
      assert.fail(`${label}: expected a rejection`);
    };

    let nIdentity = 200;
    const identity = async (user) => {
      const id = uuid(++nIdentity);
      await db.query("insert into public.hivra_canonical_agent_identities(id,user_id) values($1,$2)", [id, user]);
      return id;
    };
    let nKey = 10;
    const joinedPrincipal = async (org, user) => {
      const id = await call("public.hivra_net_begin_join($1,$2,$3,$4)", [org, await identity(user), user, user]);
      await call("public.hivra_net_set_principal_key($1,$2,$3,$4)", [org, id, KEY(++nKey), user]);
      await call("public.hivra_net_transition_principal($1,$2,'joined',$3)", [org, id, user]);
      return id;
    };
    const verifyAudit = (org) =>
      call("(select to_jsonb(v) from public.hivra_net_verify_audit_chain($1) v)", [org]);

    // ---- 1. Role lockdown & privilege checks ------------------------------
    const brainTables = [
      "hivra_org_brain_config",
      "hivra_brain_pages",
      "hivra_brain_page_revisions",
      "hivra_brain_join_nonces",
      "hivra_brain_enrollments",
      "hivra_brain_external_clients",
      "hivra_brain_episodes",
      "hivra_brain_page_embeddings",
      "hivra_brain_review_proposals",
    ];
    for (const table of brainTables) {
      const rls = await one("select relrowsecurity r from pg_class where oid=('public.'||$1)::regclass", [table]);
      assert.equal(rls.r, true, `${table}: RLS enabled`);
      for (const role of ["anon", "authenticated"]) {
        for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
          const { ok } = await one("select has_table_privilege($1, ('public.'||$2)::regclass, $3) ok", [role, table, priv]);
          assert.equal(ok, false, `${role} has no ${priv} on ${table}`);
        }
      }
      for (const priv of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        const { ok } = await one("select has_table_privilege('service_role', ('public.'||$1)::regclass, $2) ok", [table, priv]);
        assert.equal(ok, false, `service_role has no ${priv} on ${table}`);
      }
      assert.equal(
        (await one("select has_table_privilege('service_role', ('public.'||$1)::regclass, 'SELECT') ok", [table])).ok,
        true,
        `service_role has SELECT on ${table}`
      );
      const publicGrant = await one(
        "select exists(select 1 from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where c.oid=('public.'||$1)::regclass and a.grantee=0) g",
        [table]
      );
      assert.equal(publicGrant.g, false, `PUBLIC has no privilege on ${table}`);
    }

    const brainFns = await rows(
      "select p.oid::regprocedure::text fn, p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'hivra\\_brain\\_%'"
    );
    const exposedFns = new Set([
      "hivra_brain_opt_in_personal",
      "hivra_brain_opt_out_personal",
      "hivra_brain_grant_personal_agent_org_write",
      "hivra_brain_issue_nonce",
      "hivra_brain_consume_nonce",
      "hivra_brain_put_page",
      "hivra_brain_get_page",
      "hivra_brain_search_pages",
      "hivra_brain_brief",
      "hivra_brain_list_pages",
      "hivra_brain_forget_page",
      "hivra_brain_restore_revision",
      "hivra_brain_erase_all_pages",
      "hivra_brain_set_backend",
      "hivra_brain_record_enrollment",
      "hivra_brain_claim_handoff",
      "hivra_brain_register_external_client",
      "hivra_brain_append_episode",
      "hivra_brain_get_episode_view",
      "hivra_brain_zoom_episode",
      "hivra_brain_cosine_similarity",
      "hivra_brain_upsert_page_embedding",
      "hivra_brain_search_hybrid",
      "hivra_brain_create_proposal",
      "hivra_brain_list_proposals",
      "hivra_brain_resolve_proposal",
      "hivra_brain_set_summarizer_config",
      "hivra_brain_update_episode_summary",
      "hivra_brain_set_embedding_config",
      "hivra_brain_normalize_project_slug",
    ]);
    assert.equal(exposedFns.size, 30);
    assert.ok(brainFns.length >= 30, `expected >=30 hivra_brain_* functions, got ${brainFns.length}`);
    // Ensure there is only ONE hivra_brain_put_page overload (no ambiguous 12-arg leftover)
    const putOverloads = brainFns.filter((f) => f.proname === "hivra_brain_put_page");
    assert.equal(putOverloads.length, 1, "exactly one hivra_brain_put_page overload");
    for (const { fn, proname } of brainFns) {
      for (const role of ["anon", "authenticated"]) {
        assert.equal(
          (await one("select has_function_privilege($1, $2, 'EXECUTE') ok", [role, fn])).ok,
          false,
          `${role} cannot execute ${fn}`
        );
      }
      const publicGrant = await one(
        "select exists(select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid=$1::regprocedure and a.grantee=0) g",
        [fn]
      );
      assert.equal(publicGrant.g, false, `PUBLIC cannot execute ${fn}`);
      assert.equal(
        (await one("select has_function_privilege('service_role', $1, 'EXECUTE') ok", [fn])).ok,
        exposedFns.has(proname),
        `service_role execute on ${fn}`
      );
    }
    const unpinned = await rows(
      "select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'hivra\\_brain\\_%' and p.prosecdef and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) c where c like 'search_path=%')"
    );
    assert.deepEqual(unpinned, [], "every SECURITY DEFINER function pins search_path");

    // ---- 2. Personal opt-in, pause, opt-out -------------------------------
    assert.equal(
      await call("public.hivra_brain_opt_out_personal($1, false)", ["user_never_existed"]),
      null,
      "opt-out with no personal org returns null"
    );
    const orgA = await call("public.hivra_brain_opt_in_personal($1, $2, true)", [OWNER, "2026-12-01-v1"]);
    assert.ok(orgA, "opt-in returns personal org id");

    const cfgA = await svc(() => one("select * from public.hivra_org_brain_config where org_id=$1", [orgA]));
    assert.equal(cfgA.backend, "hivra_pg");
    assert.equal(cfgA.migration_state, "idle");
    assert.equal(cfgA.shared_memory_consent_version, "2026-12-01-v1");
    assert.ok(cfgA.shared_memory_opted_in_at, "opted_in_at recorded");
    assert.equal(cfgA.shared_memory_opted_out_at, null);
    assert.equal(cfgA.auto_join_personal_default, true);

    const revAfterOptIn = Number((await one("select current_revision from public.hivra_orgs where id=$1", [orgA])).current_revision);
    const snapAfterOptIn = await call("public.hivra_net_policy_snapshot($1, $2)", [orgA, revAfterOptIn]);
    assert.equal(snapAfterOptIn.settings.networkEnabled, true);
    assert.equal(snapAfterOptIn.settings.paused, false);

    const resp = await one("select * from public.hivra_network_responsibilities where org_id=$1 and service='brain'", [orgA]);
    assert.ok(resp, "brain responsibility recorded");

    // Pause only
    assert.equal(await call("public.hivra_brain_opt_out_personal($1, true)", [OWNER]), orgA);
    const snapPaused = await call(
      "public.hivra_net_policy_snapshot($1, (select current_revision from public.hivra_orgs where id=$1))",
      [orgA]
    );
    assert.equal(snapPaused.settings.networkEnabled, true, "pause keeps networkEnabled true");
    assert.equal(snapPaused.settings.paused, true, "pause sets paused true");

    // Full opt-out
    assert.equal(await call("public.hivra_brain_opt_out_personal($1, false)", [OWNER]), orgA);
    const snapOut = await call(
      "public.hivra_net_policy_snapshot($1, (select current_revision from public.hivra_orgs where id=$1))",
      [orgA]
    );
    assert.equal(snapOut.settings.networkEnabled, false, "opt-out disables network");
    const cfgOut = await svc(() => one("select * from public.hivra_org_brain_config where org_id=$1", [orgA]));
    assert.ok(cfgOut.shared_memory_opted_out_at, "opted_out_at recorded");

    // Re-opt-in clears opted_out_at and unpauses
    assert.equal(await call("public.hivra_brain_opt_in_personal($1, $2, true)", [OWNER, "2026-12-01-v1"]), orgA);
    const cfgReIn = await svc(() => one("select * from public.hivra_org_brain_config where org_id=$1", [orgA]));
    assert.equal(cfgReIn.shared_memory_opted_out_at, null);

    // ---- 3. Personal auto-grant org write ---------------------------------
    const agentA = await joinedPrincipal(orgA, OWNER);
    const revBeforeGrant = Number((await one("select current_revision from public.hivra_orgs where id=$1", [orgA])).current_revision);
    const revAfterGrant = Number(await call("public.hivra_brain_grant_personal_agent_org_write($1,$2,$3)", [orgA, agentA, OWNER]));
    assert.equal(revAfterGrant, revBeforeGrant + 1, "grant publishes a new revision");
    const revIdempotent = Number(await call("public.hivra_brain_grant_personal_agent_org_write($1,$2,$3)", [orgA, agentA, OWNER]));
    assert.equal(revIdempotent, revAfterGrant, "second call is idempotent");

    const snapGrant = await call("public.hivra_net_policy_snapshot($1,$2)", [orgA, revAfterGrant]);
    assert.ok(
      snapGrant.grants.some((g) => g.layer === "ceiling" && g.principalId === agentA && g.source === "org" && g.mode === "write"),
      "ceiling org write grant exists"
    );

    // Team orgs refuse personal auto-grant
    const teamOrg = await call("public.hivra_net_create_org('team',$1,'Team One')", [OWNER]);
    const teamAgent = await joinedPrincipal(teamOrg, OWNER);
    await rejects(
      call("public.hivra_brain_grant_personal_agent_org_write($1,$2,$3)", [teamOrg, teamAgent, OWNER]),
      /HN403/,
      "team org refuses personal auto-grant"
    );

    // ---- 4. Nonces: single-use, replay rejection, expiry ------------------
    const issued = await callRow("public.hivra_brain_issue_nonce($1,$2,'join',300)", [orgA, agentA]);
    assert.equal(issued.nonce.length, 64, "64-char hex nonce");
    // Wrong purpose fails
    assert.equal(await call("public.hivra_brain_consume_nonce($1,$2,'token',$3)", [orgA, agentA, issued.nonce]), false);
    // First valid consume succeeds
    assert.equal(await call("public.hivra_brain_consume_nonce($1,$2,'join',$3)", [orgA, agentA, issued.nonce]), true);
    // Replay rejected
    assert.equal(await call("public.hivra_brain_consume_nonce($1,$2,'join',$3)", [orgA, agentA, issued.nonce]), false);
    // Expired nonce rejected
    const expiring = await callRow("public.hivra_brain_issue_nonce($1,$2,'token',1)", [orgA, agentA]);
    await db.query("update public.hivra_brain_join_nonces set expires_at = clock_timestamp() - interval '5 seconds' where nonce=$1", [expiring.nonce]);
    assert.equal(await call("public.hivra_brain_consume_nonce($1,$2,'token',$3)", [orgA, agentA, expiring.nonce]), false);

    // ---- 5. Put page (replace + append), get, search, brief, list ---------
    const p1 = await callRow(
      "public.hivra_brain_put_page($1,'org','prefs/editor','Editor Preferences','Use Neovim and TypeScript.','preference',$2::text[],true,'replace','initial',$3,$4)",
      [orgA, ["tooling", "ide"], agentA, OWNER]
    );
    assert.equal(p1.revision, 1);
    assert.equal(p1.pinned, true);
    assert.equal(p1.status, "active");

    // Append mode
    const p1Appended = await callRow(
      "public.hivra_brain_put_page($1,'org','prefs/editor','Editor Preferences','Also prefer pnpm over yarn.','preference',$2::text[],true,'append','added pnpm',$3,$4)",
      [orgA, ["tooling", "ide", "pnpm"], agentA, OWNER]
    );
    assert.equal(p1Appended.revision, 2);
    assert.equal(p1Appended.body_md, "Use Neovim and TypeScript.\n\nAlso prefer pnpm over yarn.");

    // Replace mode
    const p1Replaced = await callRow(
      "public.hivra_brain_put_page($1,'org','prefs/editor','Editor Preferences','Neovim + TypeScript + pnpm.','preference',$2::text[],true,'replace','cleaned up',$3,$4)",
      [orgA, ["tooling"], agentA, OWNER]
    );
    assert.equal(p1Replaced.revision, 3);
    assert.equal(p1Replaced.body_md, "Neovim + TypeScript + pnpm.");

    // Second unpinned page
    const p2 = await callRow(
      "public.hivra_brain_put_page($1,'org','notes/deploy-runbook','Deploy Runbook','Canary deploys automatically on merge to canary branch.','runbook',$2::text[],false,'replace','created',$3,$4)",
      [orgA, ["ops", "canary"], agentA, OWNER]
    );
    // Agent-private page
    const pPrivate = await callRow(
      "public.hivra_brain_put_page($1,$2,'scratch/todo','Private Todo','Check pnpm workspace config.','note',$3::text[],false,'replace','private',$4,$5)",
      [orgA, `agent/${agentA}`, ["private"], agentA, OWNER]
    );
    assert.ok(pPrivate.id);

    // Get page
    const got = await callRow("public.hivra_brain_get_page($1,'org','prefs/editor')", [orgA]);
    assert.equal(got.id, p1.id);
    assert.equal(got.revision, 3);
    const missing = await callRow("public.hivra_brain_get_page($1,'org','does/not-exist')", [orgA]);
    assert.equal(missing.id, null);

    // Search ranking: pinned page matching 'pnpm' ranks above unpinned agent page
    const hits = await callRows("public.hivra_brain_search_pages($1,$2::text[],$3,10)", [orgA, ["org", `agent/${agentA}`], "pnpm"]);
    assert.equal(hits.length, 2);
    assert.equal(hits[0].slug, "prefs/editor", "pinned + title/body match ranks first");
    assert.ok(Number(hits[0].rank) > Number(hits[1].rank));

    // Substring ILIKE fallback (short substring inside word 'Neovim')
    const subHits = await callRows("public.hivra_brain_search_pages($1,$2::text[],$3,10)", [orgA, ["org"], "eovi"]);
    assert.equal(subHits.length, 1);
    assert.equal(subHits[0].slug, "prefs/editor");

    // Brief separates pinned and recent
    const brief = await call("public.hivra_brain_brief($1,$2::text[],15)", [orgA, ["org"]]);
    assert.equal(brief.pinned.length, 1);
    assert.equal(brief.pinned[0].slug, "prefs/editor");
    assert.equal(brief.recent.length, 1);
    assert.equal(brief.recent[0].slug, "notes/deploy-runbook");

    // List filters
    const byTag = await callRows("public.hivra_brain_list_pages($1,$2::text[],'canary',false,false,50)", [orgA, ["org"]]);
    assert.equal(byTag.length, 1);
    assert.equal(byTag[0].id, p2.id);
    const pinnedOnly = await callRows("public.hivra_brain_list_pages($1,$2::text[],null,true,false,50)", [orgA, ["org"]]);
    assert.equal(pinnedOnly.length, 1);
    assert.equal(pinnedOnly[0].id, p1.id);

    // ---- 6. Soft-delete (forget), immutable revisions, restore ------------
    const forgotten = await callRow(
      "public.hivra_brain_forget_page($1,'org','prefs/editor','outdated',$2,$3)",
      [orgA, agentA, OWNER]
    );
    assert.equal(forgotten.status, "archived");
    assert.equal(forgotten.revision, 4);

    // Archived page excluded from search, brief, and default list
    assert.equal(
      (await callRows("public.hivra_brain_search_pages($1,$2::text[],'Neovim',10)", [orgA, ["org"]])).length,
      0,
      "archived page excluded from search"
    );
    assert.equal(
      (await call("public.hivra_brain_brief($1,$2::text[],15)", [orgA, ["org"]])).pinned.length,
      0,
      "archived page excluded from brief"
    );
    assert.equal(
      (await callRows("public.hivra_brain_list_pages($1,$2::text[],null,false,true,50)", [orgA, ["org"]])).length,
      2,
      "include_archived returns archived page"
    );

    // Revision immutability (even as superuser)
    await rejects(
      db.query("update public.hivra_brain_page_revisions set body_md='tampered' where page_id=$1", [p1.id]),
      /HN405|append-only/,
      "revision UPDATE blocked"
    );
    await rejects(
      db.query("delete from public.hivra_brain_page_revisions where page_id=$1", [p1.id]),
      /HN405|append-only/,
      "revision DELETE blocked"
    );
    await rejects(
      db.exec("truncate public.hivra_brain_page_revisions cascade"),
      /HN405|truncated/,
      "revision TRUNCATE blocked"
    );

    // Restore revision 2 (creates revision 5, sets status active)
    const restored = await callRow("public.hivra_brain_restore_revision($1,$2,2,$3)", [orgA, p1.id, OWNER]);
    assert.equal(restored.revision, 5);
    assert.equal(restored.status, "active");
    assert.equal(restored.body_md, "Use Neovim and TypeScript.\n\nAlso prefer pnpm over yarn.");
    const revRows = await svc(() =>
      rows("select revision, status from public.hivra_brain_page_revisions where page_id=$1 order by revision", [p1.id])
    );
    assert.deepEqual(
      revRows.map((r) => [r.revision, r.status]),
      [
        [1, "active"],
        [2, "active"],
        [3, "active"],
        [4, "archived"],
        [5, "active"],
      ]
    );

    // ---- 7. max_pages enforcement -----------------------------------------
    await db.query("update public.hivra_org_brain_config set max_pages = 3 where org_id = $1", [orgA]);
    await rejects(
      callRow(
        "public.hivra_brain_put_page($1,'org','notes/fourth','Fourth Page','Over the cap.','note',$2::text[],false,'replace',null,$3,$4)",
        [orgA, [], agentA, OWNER]
      ),
      /HN422|page limit/,
      "max_pages cap enforced on insert"
    );
    await db.query("update public.hivra_org_brain_config set max_pages = 2000 where org_id = $1", [orgA]);

    // ---- 8. Cross-org isolation -------------------------------------------
    const orgB = await call("public.hivra_brain_opt_in_personal($1,$2,true)", [OTHER, "2026-12-01-v1"]);
    const agentB = await joinedPrincipal(orgB, OTHER);
    await callRow(
      "public.hivra_brain_put_page($1,'org','prefs/editor','Bob Editor','VSCode only.','preference',$2::text[],true,'replace',null,$3,$4)",
      [orgB, ["ide"], agentB, OTHER]
    );
    const hitsB = await callRows("public.hivra_brain_search_pages($1,$2::text[],'Neovim',10)", [orgB, ["org"]]);
    assert.equal(hitsB.length, 0, "org B cannot search org A pages");
    await rejects(
      callRow("public.hivra_brain_restore_revision($1,$2,1,$3)", [orgB, p1.id, OTHER]),
      /HN404/,
      "org B cannot restore org A page"
    );

    // ---- 9. Backend config & enrollment tracking --------------------------
    const cfgB = await callRow(
      "public.hivra_brain_set_backend($1,'gbrain','migrating_to_gbrain','https://gbrain.internal',$2,$3::jsonb,$4)",
      [orgA, uuid(8001), JSON.stringify({ reservedCpu: 0.25, reservedRamMb: 512 }), OWNER]
    );
    assert.equal(cfgB.backend, "gbrain");
    assert.equal(cfgB.migration_state, "migrating_to_gbrain");
    assert.equal(cfgB.gbrain_endpoint, "https://gbrain.internal");

    const enrollId = uuid(9100);
    const enr1 = await callRow(
      "public.hivra_brain_record_enrollment($1,$2,$3,$4,false,'enrolled',true)",
      [enrollId, orgA, OWNER, agentA]
    );
    assert.equal(enr1.status, "enrolled");
    assert.ok(enr1.link_seeded_at, "link_seeded_at set");

    // ---- 10. Multi-agent workflows: expected_revision, claim_handoff, 4-section brief, external clients ----
    // Optimistic concurrency on create: expected_revision != 0 fails with HN409
    await rejects(
      callRow(
        "public.hivra_brain_put_page($1,'org','workflows/release-check','Release Check','Initial steps.','handoff',$2::text[],false,'replace','create',$3,$4,1,$5::jsonb,'Planner')",
        [orgA, ["workflow"], agentA, OWNER, JSON.stringify({ workflowStatus: "open", assignedTo: "worker-1" })]
      ),
      /HN409|revision conflict/,
      "put_page rejects non-zero expected_revision on missing page"
    );

    // Create with expected_revision = 0 succeeds and persists metadata + actor_label
    const handoff1 = await callRow(
      "public.hivra_brain_put_page($1,'org','workflows/release-check','Release Check','Verify canary SHA and smoke checks.','handoff',$2::text[],false,'replace','create',$3,$4,0,$5::jsonb,'Planner')",
      [orgA, ["workflow"], agentA, OWNER, JSON.stringify({ workflowStatus: "open", assignedTo: "worker-1" })]
    );
    assert.equal(handoff1.revision, 1);
    assert.deepEqual(handoff1.metadata, { workflowStatus: "open", assignedTo: "worker-1" });
    assert.equal(handoff1.actor_label, "Planner");

    // Stale expected_revision on update fails with HN409
    await rejects(
      callRow(
        "public.hivra_brain_put_page($1,'org','workflows/release-check','Release Check','Overwrite','handoff',$2::text[],false,'replace','stale',$3,$4,99,null,'Worker')",
        [orgA, ["workflow"], agentA, OWNER]
      ),
      /HN409|revision conflict/,
      "put_page rejects stale expected_revision"
    );

    // Update without p_metadata preserves existing metadata
    const handoff2 = await callRow(
      "public.hivra_brain_put_page($1,'org','workflows/release-check','Release Check','Added checklist item.','handoff',$2::text[],false,'append','add item',$3,$4,1,null,'Planner')",
      [orgA, ["workflow"], agentA, OWNER]
    );
    assert.equal(handoff2.revision, 2);
    assert.deepEqual(handoff2.metadata, { workflowStatus: "open", assignedTo: "worker-1" });

    // Atomic claim_handoff: invalid status -> HN422, stale revision -> HN409, valid -> succeeds
    await rejects(
      callRow("public.hivra_brain_claim_handoff($1,'org','workflows/release-check',2,'invalid','note',$2,$3,'Runner')", [orgA, agentA, OWNER]),
      /HN422/,
      "claim_handoff rejects invalid status"
    );
    await rejects(
      callRow("public.hivra_brain_claim_handoff($1,'org','workflows/release-check',1,'in_progress','note',$2,$3,'Runner')", [orgA, agentA, OWNER]),
      /HN409|revision conflict/,
      "claim_handoff rejects stale revision"
    );
    const claimed = await callRow(
      "public.hivra_brain_claim_handoff($1,'org','workflows/release-check',2,'in_progress','Starting verification now',$2,$3,'Runner')",
      [orgA, agentA, OWNER]
    );
    assert.equal(claimed.revision, 3);
    assert.equal(claimed.metadata.workflowStatus, "in_progress");
    assert.equal(claimed.metadata.claimedByPrincipalId, agentA);
    assert.equal(claimed.metadata.claimedByLabel, "Runner");
    assert.ok(claimed.metadata.claimedAt, "claimedAt recorded");
    assert.match(claimed.body_md, /Runner, status: in_progress\): Starting verification now/);

    // Connected app context page
    await callRow(
      "public.hivra_brain_put_page($1,'org','apps/github','GitHub Conventions','Always open PRs against canary.','app_context',$2::text[],false,'replace','app setup',$3,$4,null,$5::jsonb,'Planner')",
      [orgA, ["github"], agentA, OWNER, JSON.stringify({ app: "github" })]
    );

    // 4-section brief includes pinned, handoffs, apps, recent
    const fullBrief = await call("public.hivra_brain_brief($1,$2::text[],15)", [orgA, ["org"]]);
    assert.equal(fullBrief.handoffs.length, 1);
    assert.equal(fullBrief.handoffs[0].slug, "workflows/release-check");
    assert.equal(fullBrief.handoffs[0].metadata.workflowStatus, "in_progress");
    assert.equal(fullBrief.handoffs[0].actor_label, "Runner");
    assert.equal(fullBrief.apps.length, 1);
    assert.equal(fullBrief.apps[0].slug, "apps/github");

    // Marking handoff 'done' removes it from active handoffs in brief
    const doneHandoff = await callRow(
      "public.hivra_brain_claim_handoff($1,'org','workflows/release-check',3,'done','All checks passed',$2,$3,'Runner')",
      [orgA, agentA, OWNER]
    );
    assert.equal(doneHandoff.revision, 4);
    const briefAfterDone = await call("public.hivra_brain_brief($1,$2::text[],15)", [orgA, ["org"]]);
    assert.equal(briefAfterDone.handoffs.length, 0, "done handoff excluded from brief.handoffs");

    // Register external MCP client
    const extClient = await callRow(
      "public.hivra_brain_register_external_client($1,$2,'My Cursor IDE','cursor')",
      [orgA, OWNER]
    );
    assert.ok(extClient.client_id, "client_id returned");
    assert.ok(extClient.principal_id, "principal_id returned");
    assert.equal(extClient.nonce.length, 64, "join nonce issued");
    assert.ok(extClient.expires_at, "expires_at returned");

    // Non-member cannot register external client
    await rejects(
      callRow("public.hivra_brain_register_external_client($1,$2,'Intruder','cursor')", [orgA, OTHER]),
      /HN403/,
      "non-member cannot register external client"
    );
    // Invalid client_kind rejected
    await rejects(
      callRow("public.hivra_brain_register_external_client($1,$2,'Bad Kind','unknown_app')", [orgA, OWNER]),
      /HN422/,
      "invalid client_kind rejected"
    );

    // Also register an external client on orgB to verify cascade on personal org erase
    await callRow("public.hivra_brain_register_external_client($1,$2,'Bob Desktop','claude_desktop')", [orgB, OTHER]);

    // ---- 10b. Wave 4: Episodic zoom tree, hybrid RRF, review proposals ----
    // Empty raw_content rejected with HN422
    await rejects(
      callRow("public.hivra_brain_append_episode($1,$2,'   ',null,$3::text[],'{}'::jsonb)", [orgA, agentA, []]),
      /HN422/,
      "append_episode rejects empty raw_content"
    );

    // Append 6 episodes -> L0 #1..#4 merge into L1 #1 & L1 #2 -> merge into L2 #1; L0 #5 & #6 stay verbatim
    const epLeaves = [];
    for (let i = 1; i <= 6; i += 1) {
      const leaf = await callRow(
        "public.hivra_brain_append_episode($1,$2,$3,$4,$5::text[],'{}'::jsonb)",
        [orgA, agentA, `Raw episode content number ${i}`, `Step ${i}`, ["wave4", `step-${i}`]]
      );
      assert.equal(leaf.level, 0);
      assert.equal(Number(leaf.seq), i);
      epLeaves.push(leaf);
    }

    const epView = await callRows("public.hivra_brain_get_episode_view($1,$2,24)", [orgA, agentA]);
    assert.equal(epView.length, 3, "6 leaves compress to 1 L2 root + 2 verbatim L0 leaves");
    assert.equal(epView[0].level, 2, "highest level summary comes first");
    assert.equal(epView[1].level, 0);
    assert.equal(Number(epView[1].seq), 5);
    assert.equal(epView[2].level, 0);
    assert.equal(Number(epView[2].seq), 6);

    // Zoom into L2 root -> 2 L1 children -> zoom into L1 #1 -> 2 L0 leaves (#1, #2)
    const zoomL2 = await callRow("public.hivra_brain_zoom_episode($1,$2)", [orgA, epView[0].id]);
    assert.equal(zoomL2.node.id, epView[0].id);
    assert.equal(zoomL2.children.length, 2);
    assert.equal(zoomL2.children[0].level, 1);
    const zoomL1 = await callRow("public.hivra_brain_zoom_episode($1,$2)", [orgA, zoomL2.children[0].id]);
    assert.equal(zoomL1.children.length, 2);
    assert.equal(zoomL1.children[0].raw_content, "Raw episode content number 1");
    assert.equal(zoomL1.children[1].raw_content, "Raw episode content number 2");

    // Summarizer config RPC: save -> preserve encrypted key -> clear key
    const sumSave = await callRow(
      "public.hivra_brain_set_summarizer_config($1,'openrouter','google/gemini-2.5-flash-lite',null,'enc:k1',false,$2)",
      [orgA, OWNER]
    );
    assert.equal(sumSave.summarizer_provider, "openrouter");
    assert.equal(sumSave.summarizer_api_key_encrypted, "enc:k1");
    const sumPreserve = await callRow(
      "public.hivra_brain_set_summarizer_config($1,'openrouter','openai/gpt-4o-mini',null,null,false,$2)",
      [orgA, OWNER]
    );
    assert.equal(sumPreserve.summarizer_api_key_encrypted, "enc:k1");
    assert.equal(sumPreserve.summarizer_model, "openai/gpt-4o-mini");
    const sumClear = await callRow(
      "public.hivra_brain_set_summarizer_config($1,'off',null,null,null,true,$2)",
      [orgA, OWNER]
    );
    assert.equal(sumClear.summarizer_provider, "off");
    assert.equal(sumClear.summarizer_api_key_encrypted, null);

    // Local CLI subscription mode saves cleanly with zero API key
    const sumLocalCli = await callRow(
      "public.hivra_brain_set_summarizer_config($1,'local_cli','claude:haiku',null,null,true,$2)",
      [orgA, OWNER]
    );
    assert.equal(sumLocalCli.summarizer_provider, "local_cli");
    assert.equal(sumLocalCli.summarizer_model, "claude:haiku");

    // Embedding config RPC: save -> preserve encrypted key -> clear key
    const embSave = await callRow(
      "public.hivra_brain_set_embedding_config($1,'openrouter','openai/text-embedding-3-small',null,'enc:e1',false,$2)",
      [orgA, OWNER]
    );
    assert.equal(embSave.embedding_provider, "openrouter");
    assert.equal(embSave.embedding_api_key_encrypted, "enc:e1");
    const embPreserve = await callRow(
      "public.hivra_brain_set_embedding_config($1,'openrouter','qwen/qwen3-embedding-8b',null,null,false,$2)",
      [orgA, OWNER]
    );
    assert.equal(embPreserve.embedding_api_key_encrypted, "enc:e1");
    const embClear = await callRow(
      "public.hivra_brain_set_embedding_config($1,'local',null,null,null,true,$2)",
      [orgA, OWNER]
    );
    assert.equal(embClear.embedding_provider, "local");
    assert.equal(embClear.embedding_api_key_encrypted, null);

    // Update parent episode summary + merge semantic concept tags (level >= 1 succeeds; level = 0 raw leaf rejected with HN404)
    const updatedParent = await callRow(
      "public.hivra_brain_update_episode_summary($1,$2,'Concise LLM parent summary',$3::jsonb,$4::text[])",
      [orgA, epView[0].id, JSON.stringify({ summarizedBy: "claude:haiku" }), ["auth", "jwt", "middleware"]]
    );
    assert.equal(updatedParent.summary_line, "Concise LLM parent summary");
    assert.equal(updatedParent.metadata.summarizedBy, "claude:haiku");
    assert.ok(updatedParent.tags.includes("auth"), "semantic concept tags merged onto parent node");
    assert.ok(updatedParent.tags.includes("jwt"));
    await rejects(
      callRow("public.hivra_brain_update_episode_summary($1,$2,'Mutate raw leaf','{}'::jsonb,null)", [orgA, epLeaves[5].id]),
      /HN404/,
      "raw level=0 leaf remains strictly immutable"
    );

    // Cross-org zoom denied with HN404
    await rejects(
      callRow("public.hivra_brain_zoom_episode($1,$2)", [orgB, epView[0].id]),
      /HN404/,
      "org B cannot zoom org A episode"
    );

    // Pure-SQL cosine similarity & hybrid RRF search
    assert.ok(
      Math.abs(Number(await call("public.hivra_brain_cosine_similarity(array[1,0,0]::real[], array[1,0,0]::real[])")) - 1.0) < 1e-6,
      "identical unit vectors have cosine 1.0"
    );
    assert.equal(
      Number(await call("public.hivra_brain_cosine_similarity(array[1,0]::real[], array[0,1]::real[])")),
      0,
      "orthogonal vectors have cosine 0"
    );
    assert.equal(
      Number(await call("public.hivra_brain_cosine_similarity(null::real[], array[1,0]::real[])")),
      0,
      "null vector returns 0 safely"
    );

    // Upsert embeddings on p1 (prefs/editor) and p2 (notes/deploy-runbook)
    await call("public.hivra_brain_upsert_page_embedding($1,$2,'local-trigram-v1',array[1,0,0,0]::real[])", [orgA, p1.id]);
    await call("public.hivra_brain_upsert_page_embedding($1,$2,'local-trigram-v1',array[0,1,0,0]::real[])", [orgA, p2.id]);

    // Pure semantic query (zero keyword match) finds p2 via vector cosine
    const vecOnlyHits = await callRows(
      "public.hivra_brain_search_hybrid($1,$2::text[],'zzzznonexistenttoken',array[0,1,0,0]::real[],10)",
      [orgA, ["org"]]
    );
    assert.equal(vecOnlyHits.length, 1);
    assert.equal(vecOnlyHits[0].id, p2.id, "pure vector query finds matching page");

    // Hybrid query matching p2 by both FTS ('canary') and vector ranks p2 first
    const hybridHits = await callRows(
      "public.hivra_brain_search_hybrid($1,$2::text[],'canary',array[0,1,0,0]::real[],10)",
      [orgA, ["org"]]
    );
    assert.ok(hybridHits.length >= 1);
    assert.equal(hybridHits[0].id, p2.id, "FTS + vector RRF ranks p2 first");

    // Review proposals: lesson_from_mistake approve -> creates page -> undo -> archives page
    const lessonProp = await callRow(
      "public.hivra_brain_create_proposal($1,'lesson_from_mistake','Verify Double Apply','Avoid non-idempotent DDL','{}'::uuid[],$2::jsonb,$3::uuid[],true,$4)",
      [
        orgA,
        JSON.stringify({
          source: "org",
          slug: "lessons/double-apply",
          title: "Verify Double Apply",
          bodyMd: "Always apply migrations twice in PGlite.",
          pageType: "lesson",
          tags: ["sql", "lesson"],
        }),
        [epLeaves[0].id],
        agentA,
      ]
    );
    assert.equal(lessonProp.status, "pending");

    const listedPending = await callRows("public.hivra_brain_list_proposals($1,'pending',50)", [orgA]);
    assert.equal(listedPending.length, 1);

    const approvedLesson = await callRow(
      "public.hivra_brain_resolve_proposal($1,$2,'approve',$3)",
      [orgA, lessonProp.id, OWNER]
    );
    assert.equal(approvedLesson.status, "approved");
    assert.equal(approvedLesson.undo_snapshot.createdNew, true);

    const createdLessonPage = await callRow("public.hivra_brain_get_page($1,'org','lessons/double-apply')", [orgA]);
    assert.equal(createdLessonPage.status, "active");

    // Double approve fails with HN409
    await rejects(
      callRow("public.hivra_brain_resolve_proposal($1,$2,'approve',$3)", [orgA, lessonProp.id, OWNER]),
      /HN409/,
      "cannot approve already-approved proposal"
    );

    // Undo archives the newly created lesson page
    const undoneLesson = await callRow(
      "public.hivra_brain_resolve_proposal($1,$2,'undo',$3)",
      [orgA, lessonProp.id, OWNER]
    );
    assert.equal(undoneLesson.status, "undone");
    const afterUndoLessonPage = await callRow("public.hivra_brain_get_page($1,'org','lessons/double-apply')", [orgA]);
    assert.equal(afterUndoLessonPage.status, "archived", "undo archives newly created page");

    // Archive_stale approve -> archives p2 -> undo -> restores p2 to active
    const staleProp = await callRow(
      "public.hivra_brain_create_proposal($1,'archive_stale','Archive stale runbook','Old page',$2::uuid[],'{}'::jsonb,'{}'::uuid[],true,null)",
      [orgA, [p2.id]]
    );
    await callRow("public.hivra_brain_resolve_proposal($1,$2,'approve',$3)", [orgA, staleProp.id, OWNER]);
    assert.equal((await callRow("public.hivra_brain_get_page($1,'org','notes/deploy-runbook')", [orgA])).status, "archived");
    await callRow("public.hivra_brain_resolve_proposal($1,$2,'undo',$3)", [orgA, staleProp.id, OWNER]);
    assert.equal((await callRow("public.hivra_brain_get_page($1,'org','notes/deploy-runbook')", [orgA])).status, "active");

    // Reject a proposal
    const rejProp = await callRow(
      "public.hivra_brain_create_proposal($1,'promote_shared','Reject me','Not needed','{}'::uuid[],'{}'::jsonb,'{}'::uuid[],false,null)",
      [orgA]
    );
    const rejected = await callRow("public.hivra_brain_resolve_proposal($1,$2,'reject',$3)", [orgA, rejProp.id, OWNER]);
    assert.equal(rejected.status, "rejected");

    // Seed orgB episode + proposal to verify cascade on hivra_net_erase_personal_org
    await callRow("public.hivra_brain_append_episode($1,$2,'Bob episode','Bob ep','{}'::text[],'{}'::jsonb)", [orgB, agentB]);
    await callRow(
      "public.hivra_brain_create_proposal($1,'archive_stale','Bob stale','Old','{}'::uuid[],'{}'::jsonb,'{}'::uuid[],false,null)",
      [orgB]
    );

    // Audit chain intact across all operations
    assert.equal((await verifyAudit(orgA)).ok, true, "org A audit chain valid");
    assert.equal((await verifyAudit(orgB)).ok, true, "org B audit chain valid");

    // ---- 11. hivra_brain_erase_all_pages ----------------------------------
    const deletedCount = Number(await call("public.hivra_brain_erase_all_pages($1,$2)", [orgA, OWNER]));
    assert.equal(deletedCount, 6, "deleted all 6 pages in org A");
    assert.equal((await one("select count(*)::int n from public.hivra_brain_pages where org_id=$1", [orgA])).n, 0);
    assert.equal((await one("select count(*)::int n from public.hivra_brain_page_revisions where org_id=$1", [orgA])).n, 0);
    assert.equal((await one("select count(*)::int n from public.hivra_brain_episodes where org_id=$1", [orgA])).n, 0);
    assert.equal((await one("select count(*)::int n from public.hivra_brain_page_embeddings where org_id=$1", [orgA])).n, 0);
    assert.equal((await one("select count(*)::int n from public.hivra_brain_review_proposals where org_id=$1", [orgA])).n, 0);
    const cfgReset = await svc(() => one("select * from public.hivra_org_brain_config where org_id=$1", [orgA]));
    assert.equal(cfgReset.backend, "hivra_pg", "backend reset on erase_all");
    assert.equal(cfgReset.gbrain_endpoint, null);
    // Org B untouched and erase flag cleared
    assert.equal((await one("select count(*)::int n from public.hivra_brain_pages where org_id=$1", [orgB])).n, 1);
    await rejects(
      db.query("delete from public.hivra_brain_page_revisions where org_id=$1", [orgB]),
      /HN405/,
      "brain_erase_org flag cleared after erase_all"
    );
    assert.equal((await verifyAudit(orgA)).ok, true, "org A audit chain still valid after erase_all");

    // ---- 11. hivra_net_erase_personal_org cascades cleanly ----------------
    await callRow(
      "public.hivra_brain_record_enrollment($1,$2,$3,$4,false,'enrolled',true)",
      [uuid(9200), orgB, OTHER, agentB]
    );
    await callRow("public.hivra_brain_issue_nonce($1,$2,'token',300)", [orgB, agentB]);
    const erasedRows = Number(await call("public.hivra_net_erase_personal_org($1)", [OTHER]));
    assert.ok(erasedRows > 1, "personal org erased");
    for (const table of brainTables) {
      assert.equal(
        (await one(`select count(*)::int n from public.${table} where org_id=$1`, [orgB])).n,
        0,
        `${table} cascaded cleanly on personal org erase`
      );
    }

    // ---- 12. Regression: hivra_brain_register_external_client with real bigint source_event_id ----
    const dbRealCanonical = new PGlite();
    try {
      await dbRealCanonical.exec(`
        create role anon; create role authenticated; create role service_role bypassrls;
        create table public.hivra_canonical_source_events(
          event_id bigint generated always as identity primary key,
          source_kind text not null,
          source_id uuid not null,
          source_operation text not null,
          payload jsonb not null,
          processed_at timestamptz
        );
        create table public.hivra_canonical_agent_identities(
          id uuid primary key,
          user_id text not null,
          name text not null,
          status text not null,
          source_event_id bigint not null references public.hivra_canonical_source_events(event_id),
          unique (id, user_id)
        );
      `);
      await dbRealCanonical.exec(b1Sql);
      await dbRealCanonical.exec(tierASql);
      await dbRealCanonical.exec(workflowsSql);
      await dbRealCanonical.exec(wave4Sql);
      await dbRealCanonical.exec(fixExternalClientSql);
      await dbRealCanonical.exec("set role service_role");
      const orgReg = (
        await dbRealCanonical.query("select public.hivra_net_ensure_personal_org($1) as id", [OWNER])
      ).rows[0].id;
      const extReg = (
        await dbRealCanonical.query(
          "select * from public.hivra_brain_register_external_client($1, $2, $3, $4)",
          [orgReg, OWNER, "Cursor IDE", "cursor"]
        )
      ).rows[0];
      assert.ok(extReg.client_id && extReg.principal_id && extReg.nonce, "bigint source_event_id registration succeeds");
    } finally {
      await dbRealCanonical.close();
    }

    console.log("PASS shared memory Tier A schema");
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
