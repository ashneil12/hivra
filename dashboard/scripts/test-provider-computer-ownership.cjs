// Actual, in-memory PostgreSQL migrations. No application credentials or cloud
// resources. Historical enrollment fixtures do not bypass/disable any trigger.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
require("./register-server-only-noop.cjs");
require("ts-node").register({
  transpileOnly: true,
  compilerOptions: { module: "commonjs", moduleResolution: "node", jsx: "react-jsx" },
});
require("tsconfig-paths/register");
const { parseProviderGuestDiscoveryOutput } = require("../src/lib/infrastructure/host-discovery.ts");
const { guestDiscoveryOutput } = require("../src/lib/infrastructure/__tests__/provider-guest-discovery.fixtures.ts");

async function main() {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      -- Match the deployed Supabase table defaults: GRANT is additive, so
      -- private journals must explicitly revoke excessive service privileges.
      alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
      create function public.update_updated_at() returns trigger language plpgsql as $$
        begin new.updated_at=now(); return new; end; $$;
      create function public.requesting_user_id() returns text language sql as $$ select 'owner'::text; $$;
      create function public.digest(text,text) returns bytea language sql as $$ select sha256(convert_to($1,'UTF8')); $$;
      create table public.managed_venice_proxy_keys(id uuid primary key,user_id text,status text);
    `);
    const dir = path.resolve(__dirname, "../supabase/migrations");
    const migration = name => fs.readFileSync(path.join(dir, name), "utf8");
    await db.exec(migration("20260605120000_hivra_agents.sql"));
    await db.exec("alter table public.hivra_agents add column llm_config jsonb, add column llm_api_key_encrypted text");
    for (const file of fs.readdirSync(dir).filter(name =>
      /^202608(?:2[56789]|3[01])/.test(name) || [
        "20260901020000_hivra_remote_desktop_sessions.sql",
        "20260906070000_provider_workspace_sessions.sql",
        "20260906080000_provider_workspace_release.sql",
        "20260906090000_provider_node_ownership_release.sql",
        "20260906110000_agent_zero_editor_release.sql",
        "20260906120000_desktop_prepared_image_release.sql",
        "20260906130000_desktop_image_transfer_release.sql",
        "20260906140000_desktop_image_inventory_release.sql",
        "20260907153000_desktop_96_dpi_release.sql",
        "20260901031000_provider_native_remote_desktop_release.sql",
        "20260901032000_provider_bounded_remote_desktop_release.sql",
        "20260901033000_provider_immutable_remote_desktop_release.sql",
        "20260901034000_provider_remote_desktop_readiness_release.sql",
        "20260901035000_provider_remote_desktop_auth_release.sql",
        "20260901036000_provider_remote_desktop_container_readiness_release.sql",
        "20260901037000_provider_deepseek_proxmox_release.sql",
        "20260901211000_provider_desktop_renewal_release.sql",
        "20260901235500_provider_desktop_timing_release.sql",
        "20260902030000_provider_native_proxmox_handoff_release.sql",
        "20260902060000_provider_native_vmid_ssh_release.sql",
        "20260902070000_provider_native_lifecycle_ssh_release.sql",
        "20260902080000_provider_native_qga_bootstrap_release.sql",
        "20260902120000_provider_public_source_release.sql",
        "20260902170000_provider_public_source_hygiene_release.sql",
        "20260902180000_provider_public_export_review_release.sql",
        "20260902190000_provider_linux_desktop_release.sql",
        "20260903010000_hivra_computer_profiles.sql",
        "20260904130000_hivra_provider_resize_operations.sql",
        "20260904140000_provider_current_bundle_release.sql",
        "20260905070000_hivra_provider_resize_action_command.sql",
        "20260905071000_hivra_provider_resize_shutdown.sql",
        "20260905072000_hivra_provider_resize_absence.sql",
        "20260905073000_hivra_provider_resize_dispatch_version.sql",
        "20260905090000_hivra_provider_resize_readiness.sql",
        "20260905091000_hivra_provider_resize_readiness_dispatch.sql",
        "20260905110000_provider_desktop_workspace_identity_release.sql",
        "20260905130000_provider_desktop_special_modes_release.sql",
        "20260905190000_provider_resize_setup_handoff.sql",
        "20260905200000_provider_desktop_worker_release.sql",
        "20260905210000_provider_desktop_cleanup_contract.sql",
        "20260905220000_provider_desktop_lifecycle.sql",
        "20260905230000_provider_desktop_framing_release.sql",
        "20260906000000_provider_desktop_capability_refresh.sql",
        "20260906010000_provider_desktop_power_completion.sql",
        "20260906020000_provider_desktop_resize_floor.sql",
        "20260906030000_provider_usd_capacity_ceiling.sql",
        "20260906040000_provider_desktop_absent_handoff.sql",
        "20260906050000_provider_desktop_teardown_authority.sql",
        "20260906060000_provider_desktop_cold_start_release.sql",
        "20260908023000_hq_streaming_profiles_release.sql",
        "20260908080000_first_frame_streaming_profile_release.sql",
        "20260908090000_desktop_handoff_latency_release.sql",
        "20260922201510_provider_release_admission_2026_09_22.sql",
        "20260924180000_provider_release_admission_2026_09_24.sql",
        // 2026.09.24.2's admission (#124) is applied below, in both orders with 2026.09.24.3's.
        // Legacy (2026.08.27.1) computers must keep every check after arm-at-start.
        "20260924190000_hetzner_first_boot_arm_at_start.sql",
      ].includes(name)).sort()) {
      await db.exec(migration(file));
    }
    const ADMISSION = "20260925100100_provider_release_admission_2026_09_24_3.sql";
    const admissionFunctions = ["public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)",
      "public.hivra_provider_native_identity_valid(jsonb,uuid,uuid)", "public.hivra_provider_desktop_identity_valid(jsonb,uuid,uuid)"];
    const admissionDefinitions = async () => Promise.all(admissionFunctions.map(async (fn) =>
      (await db.query("select pg_get_functiondef($1::regprocedure) as result", [fn])).rows[0].result));
    // 2026.09.24.2 is the persistent-sessions release (#124), merged first;
    // 2026.09.24.3 is sealed on top of it. Both admissions anchor on the
    // 2026.09.24.1 entry: whichever of the two real files applies first, both
    // releases must end up admitted exactly once.
    const SIBLING = "20260924220000_provider_release_admission_2026_09_24_2.sql";
    const siblingAdmission = migration(SIBLING);
    const occurrences = (text, needle) => text.split(needle).length - 1;
    const beforeAdmission = await admissionDefinitions();
    for (const [order, steps] of [["2026.09.24.2 first", [siblingAdmission, migration(ADMISSION)]],
      ["2026.09.24.3 first", [migration(ADMISSION), siblingAdmission]]]) {
      for (const step of steps) await db.exec(step);
      const admitted = await admissionDefinitions();
      admitted.forEach((definition, index) => {
        for (const version of ["2026.09.24.1", "2026.09.24.2", "2026.09.24.3"]) {
          assert.equal(occurrences(definition, `'${version}'`), 1, `${order}: ${admissionFunctions[index]} admits ${version} once`);
        }
      });
      await db.exec(migration(ADMISSION));
      assert.deepEqual(await admissionDefinitions(), admitted, `${order}: re-applying the 2026.09.24.3 admission changes nothing`);
      for (const definition of beforeAdmission) await db.exec(definition);
    }
    assert.deepEqual(await admissionDefinitions(), beforeAdmission, "the admission functions are restored");
    // The tree's own order (2026.09.24.2, then 2026.09.24.3), and idempotent:
    // applied again, nothing grows.
    await db.exec(siblingAdmission);
    await db.exec(migration(ADMISSION));
    const admittedOnce = await admissionDefinitions();
    admittedOnce.forEach((definition, index) =>
      assert.equal(occurrences(definition, "'2026.09.24.3'"), 1, `${admissionFunctions[index]} admits 2026.09.24.3`));
    await db.exec(migration(ADMISSION));
    assert.deepEqual(await admissionDefinitions(), admittedOnce, "re-applying the 2026.09.24.3 admission changes nothing");
    // 2026.09.24.4 anchors on the 2026.09.24.3 entry, which the two releases
    // above leave in place exactly once in either order; idempotent too.
    const NEXT_ADMISSION = migration("20260925110000_provider_release_admission_2026_09_24_4.sql");
    await db.exec(NEXT_ADMISSION);
    const admittedNext = await admissionDefinitions();
    admittedNext.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(NEXT_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedNext, "re-applying the 2026.09.24.4 admission changes nothing");
    // 2026.10.07.1 anchors on the 2026.09.24.4 entry, which appears exactly once
    // in each function after the releases above; idempotent too.
    const LATEST_ADMISSION = migration("20261007130000_provider_release_admission_2026_10_07_1.sql");
    await db.exec(LATEST_ADMISSION);
    const admittedLatest = await admissionDefinitions();
    admittedLatest.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(LATEST_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedLatest, "re-applying the 2026.10.07.1 admission changes nothing");
    // 2026.10.20.1 anchors on the 2026.10.07.1 entry, which appears exactly once
    // in each function after the releases above; idempotent too.
    const OWNED_UPDATE_ADMISSION = migration("20261020110000_provider_release_admission_2026_10_20_1.sql");
    await db.exec(OWNED_UPDATE_ADMISSION);
    const admittedOwnedUpdate = await admissionDefinitions();
    admittedOwnedUpdate.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(OWNED_UPDATE_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedOwnedUpdate, "re-applying the 2026.10.20.1 admission changes nothing");
    // 2026.10.20.2 anchors on the 2026.10.20.1 entry; idempotent too.
    const APP_UPDATE_ADMISSION = migration("20261020130000_provider_release_admission_2026_10_20_2.sql");
    await db.exec(APP_UPDATE_ADMISSION);
    const admittedAppUpdate = await admissionDefinitions();
    admittedAppUpdate.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(APP_UPDATE_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedAppUpdate, "re-applying the 2026.10.20.2 admission changes nothing");
    // 2026.11.03.1 anchors on the 2026.10.20.2 entry; idempotent too.
    const CLIPBOARD_ADMISSION = migration("20261103120000_provider_release_admission_2026_11_03_1.sql");
    await db.exec(CLIPBOARD_ADMISSION);
    const admittedClipboard = await admissionDefinitions();
    admittedClipboard.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(CLIPBOARD_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedClipboard, "re-applying the 2026.11.03.1 admission changes nothing");
    // 2026.11.10.1 anchors on the 2026.11.03.1 entry; idempotent too.
    const HARDENING_ADMISSION = migration("20261110120000_provider_release_admission_2026_11_10_1.sql");
    await db.exec(HARDENING_ADMISSION);
    const admittedHardening = await admissionDefinitions();
    admittedHardening.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(HARDENING_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedHardening, "re-applying the 2026.11.10.1 admission changes nothing");
    // 2026.11.10.2 anchors on the 2026.11.10.1 entry; idempotent too.
    const CREDITS_ADMISSION = migration("20261110180000_provider_release_admission_2026_11_10_2.sql");
    await db.exec(CREDITS_ADMISSION);
    const admittedCredits = await admissionDefinitions();
    admittedCredits.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(CREDITS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedCredits, "re-applying the 2026.11.10.2 admission changes nothing");
    // 2026.11.10.3 anchors on the 2026.11.10.2 entry; idempotent too.
    const CODEX_FRESHNESS_ADMISSION = migration("20261110200000_provider_release_admission_2026_11_10_3.sql");
    await db.exec(CODEX_FRESHNESS_ADMISSION);
    const admittedFreshness = await admissionDefinitions();
    admittedFreshness.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(CODEX_FRESHNESS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedFreshness, "re-applying the 2026.11.10.3 admission changes nothing");
    // 2026.11.10.4 anchors on the 2026.11.10.3 entry; idempotent too.
    const LINUX_SERVER_ADMISSION = migration("20261110220000_provider_release_admission_2026_11_10_4.sql");
    await db.exec(LINUX_SERVER_ADMISSION);
    const admittedLinuxServer = await admissionDefinitions();
    admittedLinuxServer.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(LINUX_SERVER_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedLinuxServer, "re-applying the 2026.11.10.4 admission changes nothing");
    // 2026.11.10.5 anchors on the 2026.11.10.4 entry; idempotent too.
    const DEEPSEEK_MODEL_ADMISSION = migration("20261111160000_provider_release_admission_2026_11_10_5.sql");
    await db.exec(DEEPSEEK_MODEL_ADMISSION);
    const admittedDeepSeekModel = await admissionDefinitions();
    admittedDeepSeekModel.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(DEEPSEEK_MODEL_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedDeepSeekModel, "re-applying the 2026.11.10.5 admission changes nothing");
    // 2026.11.11.1 anchors on the 2026.11.10.5 entry; idempotent too.
    const BROWSER_VIEW_ADMISSION = migration("20261111180000_provider_release_admission_2026_11_11_1.sql");
    await db.exec(BROWSER_VIEW_ADMISSION);
    const admittedBrowserView = await admissionDefinitions();
    admittedBrowserView.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(BROWSER_VIEW_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedBrowserView, "re-applying the 2026.11.11.1 admission changes nothing");
    // 2026.11.11.2 anchors on the 2026.11.11.1 entry; idempotent too.
    const CHROME_PIN_ADMISSION = migration("20261111200000_provider_release_admission_2026_11_11_2.sql");
    await db.exec(CHROME_PIN_ADMISSION);
    const admittedChromePin = await admissionDefinitions();
    admittedChromePin.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(CHROME_PIN_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedChromePin, "re-applying the 2026.11.11.2 admission changes nothing");
    // 2026.11.11.3 anchors on the 2026.11.11.2 entry; idempotent too.
    const CHAT_EFFORT_ADMISSION = migration("20261111220000_provider_release_admission_2026_11_11_3.sql");
    await db.exec(CHAT_EFFORT_ADMISSION);
    const admittedChatEffort = await admissionDefinitions();
    admittedChatEffort.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(CHAT_EFFORT_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedChatEffort, "re-applying the 2026.11.11.3 admission changes nothing");
    // 2026.11.11.4 anchors on the 2026.11.11.3 entry; idempotent too.
    const HERMES_ADMISSION = migration("20261111233000_provider_release_admission_2026_11_11_4.sql");
    await db.exec(HERMES_ADMISSION);
    const admittedHermes = await admissionDefinitions();
    admittedHermes.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(HERMES_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedHermes, "re-applying the 2026.11.11.4 admission changes nothing");
    // 2026.11.11.5 anchors on the 2026.11.11.4 entry; idempotent too.
    const GATEWAY_ADMISSION = migration("20261112100000_provider_release_admission_2026_11_11_5.sql");
    await db.exec(GATEWAY_ADMISSION);
    const admittedGateway = await admissionDefinitions();
    admittedGateway.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(GATEWAY_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedGateway, "re-applying the 2026.11.11.5 admission changes nothing");
    // 2026.11.11.6 anchors on the 2026.11.11.5 entry; idempotent too.
    const LIBATOMIC_ADMISSION = migration("20261112120000_provider_release_admission_2026_11_11_6.sql");
    await db.exec(LIBATOMIC_ADMISSION);
    const admittedLibatomic = await admissionDefinitions();
    admittedLibatomic.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(LIBATOMIC_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedLibatomic, "re-applying the 2026.11.11.6 admission changes nothing");
    // 2026.11.11.7 anchors on the 2026.11.11.6 entry; idempotent too.
    const WEBAPP_ADMISSION = migration("20261112160000_provider_release_admission_2026_11_11_7.sql");
    await db.exec(WEBAPP_ADMISSION);
    const admittedWebapp = await admissionDefinitions();
    admittedWebapp.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(WEBAPP_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedWebapp, "re-applying the 2026.11.11.7 admission changes nothing");
    // 2026.11.12.1 anchors on the 2026.11.11.7 entry; idempotent too.
    const HERMES_MODEL_ADMISSION = migration("20261112170000_provider_release_admission_2026_11_12_1.sql");
    await db.exec(HERMES_MODEL_ADMISSION);
    const admittedHermesModel = await admissionDefinitions();
    admittedHermesModel.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(HERMES_MODEL_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedHermesModel, "re-applying the 2026.11.12.1 admission changes nothing");
    // 2026.11.12.2 anchors on the 2026.11.12.1 entry; idempotent too.
    const GIT_GUARD_ADMISSION = migration("20261112180000_provider_release_admission_2026_11_12_2.sql");
    await db.exec(GIT_GUARD_ADMISSION);
    const admittedGitGuard = await admissionDefinitions();
    admittedGitGuard.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(GIT_GUARD_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedGitGuard, "re-applying the 2026.11.12.2 admission changes nothing");
    // 2026.11.12.3 anchors on the 2026.11.12.2 entry; idempotent too.
    const RESTORE_POINTS_ADMISSION = migration("20261112190000_provider_release_admission_2026_11_12_3.sql");
    await db.exec(RESTORE_POINTS_ADMISSION);
    const admittedRestorePoints = await admissionDefinitions();
    admittedRestorePoints.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(RESTORE_POINTS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedRestorePoints, "re-applying the 2026.11.12.3 admission changes nothing");
    // 2026.11.12.4 anchors on the 2026.11.12.3 entry; idempotent too.
    const OPENBOT_ADMISSION = migration("20261112210000_provider_release_admission_2026_11_12_4.sql");
    await db.exec(OPENBOT_ADMISSION);
    const admittedOpenBot = await admissionDefinitions();
    admittedOpenBot.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(OPENBOT_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedOpenBot, "re-applying the 2026.11.12.4 admission changes nothing");
    // 2026.11.12.5 anchors on the 2026.11.12.4 entry; idempotent too.
    const NUPHOS_ADMISSION = migration("20261113091000_provider_release_admission_2026_11_12_5.sql");
    await db.exec(NUPHOS_ADMISSION);
    const admittedNuphos = await admissionDefinitions();
    admittedNuphos.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(NUPHOS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedNuphos, "re-applying the 2026.11.12.5 admission changes nothing");
    // 2026.11.13.1 anchors on the 2026.11.12.5 entry; idempotent too.
    const WAKE_PROXY_ADMISSION = migration("20261113103000_provider_release_admission_2026_11_13_1.sql");
    await db.exec(WAKE_PROXY_ADMISSION);
    const admittedWakeProxy = await admissionDefinitions();
    admittedWakeProxy.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(WAKE_PROXY_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedWakeProxy, "re-applying the 2026.11.13.1 admission changes nothing");
    // 2026.11.13.2 anchors on the 2026.11.13.1 entry; idempotent too.
    const HOST_INGRESS_START_ADMISSION = migration("20261113111000_provider_release_admission_2026_11_13_2.sql");
    await db.exec(HOST_INGRESS_START_ADMISSION);
    const admittedHostIngressStart = await admissionDefinitions();
    admittedHostIngressStart.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(HOST_INGRESS_START_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedHostIngressStart, "re-applying the 2026.11.13.2 admission changes nothing");
    // 2026.11.13.3 anchors on the 2026.11.13.2 entry; idempotent too.
    const HOST_CREDENTIAL_ADMISSION = migration("20261113121000_provider_release_admission_2026_11_13_3.sql");
    await db.exec(HOST_CREDENTIAL_ADMISSION);
    const admittedHostCredential = await admissionDefinitions();
    admittedHostCredential.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(HOST_CREDENTIAL_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedHostCredential, "re-applying the 2026.11.13.3 admission changes nothing");
    // 2026.11.13.4 anchors on the 2026.11.13.3 entry; idempotent too.
    const CLIENT_WAKE_ADMISSION = migration("20261113130000_provider_release_admission_2026_11_13_4.sql");
    await db.exec(CLIENT_WAKE_ADMISSION);
    const admittedClientWake = await admissionDefinitions();
    admittedClientWake.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(CLIENT_WAKE_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedClientWake, "re-applying the 2026.11.13.4 admission changes nothing");
    // 2026.11.13.5 anchors on the 2026.11.13.4 entry; idempotent too.
    const DISCORD_DOORBELL_ADMISSION = migration("20261113140000_provider_release_admission_2026_11_13_5.sql");
    await db.exec(DISCORD_DOORBELL_ADMISSION);
    const admittedDiscordDoorbell = await admissionDefinitions();
    admittedDiscordDoorbell.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(DISCORD_DOORBELL_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedDiscordDoorbell, "re-applying the 2026.11.13.5 admission changes nothing");
    // 2026.11.13.6 anchors on the 2026.11.13.5 entry; idempotent too.
    const INGRESS_REVIEW_ADMISSION = migration("20261113150000_provider_release_admission_2026_11_13_6.sql");
    await db.exec(INGRESS_REVIEW_ADMISSION);
    const admittedIngressReview = await admissionDefinitions();
    admittedIngressReview.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(INGRESS_REVIEW_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedIngressReview, "re-applying the 2026.11.13.6 admission changes nothing");
    // 2026.11.14.1 anchors on the 2026.11.13.6 entry; idempotent too.
    const CONNECT_GRANTS_ADMISSION = migration("20261114120000_provider_release_admission_2026_11_14_1.sql");
    await db.exec(CONNECT_GRANTS_ADMISSION);
    const admittedConnectGrants = await admissionDefinitions();
    admittedConnectGrants.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(CONNECT_GRANTS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedConnectGrants, "re-applying the 2026.11.14.1 admission changes nothing");
    // 2026.11.15.1 anchors on the 2026.11.14.1 entry; idempotent too.
    const A0_ENTRY_ADMISSION = migration("20261115120000_provider_release_admission_2026_11_15_1.sql");
    await db.exec(A0_ENTRY_ADMISSION);
    const admittedA0Entry = await admissionDefinitions();
    admittedA0Entry.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(A0_ENTRY_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedA0Entry, "re-applying the 2026.11.15.1 admission changes nothing");
    // 2026.11.15.2 anchors on the 2026.11.15.1 entry; idempotent too.
    const STATE_IMPORT_ADMISSION = migration("20261115130000_provider_release_admission_2026_11_15_2.sql");
    await db.exec(STATE_IMPORT_ADMISSION);
    const admittedStateImport = await admissionDefinitions();
    admittedStateImport.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(STATE_IMPORT_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedStateImport, "re-applying the 2026.11.15.2 admission changes nothing");
    // 2026.11.15.3 anchors on the 2026.11.15.2 entry; idempotent too.
    const RESILIENCE_ADMISSION = migration("20261115140000_provider_release_admission_2026_11_15_3.sql");
    await db.exec(RESILIENCE_ADMISSION);
    const admittedResilience = await admissionDefinitions();
    admittedResilience.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(RESILIENCE_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedResilience, "re-applying the 2026.11.15.3 admission changes nothing");
    // 2026.11.15.5 anchors on the 2026.11.15.3 entry; idempotent too.
    const LOCKFD_ADMISSION = migration("20261115150000_provider_release_admission_2026_11_15_5.sql");
    await db.exec(LOCKFD_ADMISSION);
    const admittedLockFd = await admissionDefinitions();
    admittedLockFd.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(LOCKFD_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedLockFd, "re-applying the 2026.11.15.5 admission changes nothing");
    // 2026.11.15.6 anchors on the 2026.11.15.5 entry; idempotent too.
    const WATCHDOG_ADMISSION = migration("20261116010000_provider_release_admission_2026_11_15_6.sql");
    await db.exec(WATCHDOG_ADMISSION);
    const admittedWatchdog = await admissionDefinitions();
    admittedWatchdog.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(WATCHDOG_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedWatchdog, "re-applying the 2026.11.15.6 admission changes nothing");
    // 2026.11.15.7 anchors on the 2026.11.15.6 entry; idempotent too.
    const USR_PLUGINS_ADMISSION = migration("20261116020000_provider_release_admission_2026_11_15_7.sql");
    await db.exec(USR_PLUGINS_ADMISSION);
    const admittedUsrPlugins = await admissionDefinitions();
    admittedUsrPlugins.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
    });
    await db.exec(USR_PLUGINS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedUsrPlugins, "re-applying the 2026.11.15.7 admission changes nothing");
    // The resealed 2026.11.15.7 admission rewrites the .7 clause digest in
    // place; the version list is unchanged. Idempotent too.
    const RESEALED_ADMISSION = migration("20261116030000_provider_release_admission_2026_11_15_7_resealed.sql");
    await db.exec(RESEALED_ADMISSION);
    const admittedResealed = await admissionDefinitions();
    admittedResealed.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "7531d349e21783765e52b6d33c507a35568b0c8830f23faab1245f26bed48869"), 1,
          `${admissionFunctions[index]} admits the resealed .7 digest once`);
        assert.equal(occurrences(definition, "874c0d9df653f12acb2a0d765333f0c0aa95943e73ff437f8c6fe8df86a8d4d3"), 0,
          `${admissionFunctions[index]} drops the superseded .7 digest`);
      }
    });
    await db.exec(RESEALED_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedResealed, "re-applying the resealed 2026.11.15.7 admission changes nothing");
    // The second reseal rewrites the .7 clause digest again for the watchdog
    // hardening review fixes; the version list is unchanged. Idempotent too.
    const RESEALED_2_ADMISSION = migration("20261116040000_provider_release_admission_2026_11_15_7_resealed_2.sql");
    await db.exec(RESEALED_2_ADMISSION);
    const admittedResealed2 = await admissionDefinitions();
    admittedResealed2.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "28ae48475970fd17617292ae3a3b9823769ed3c9c8fc9d9a6774d32199a510ff"), 1,
          `${admissionFunctions[index]} admits the final .7 digest once`);
        for (const superseded of ["874c0d9df653f12acb2a0d765333f0c0aa95943e73ff437f8c6fe8df86a8d4d3",
          "7531d349e21783765e52b6d33c507a35568b0c8830f23faab1245f26bed48869"]) {
          assert.equal(occurrences(definition, superseded), 0,
            `${admissionFunctions[index]} drops the superseded .7 digest`);
        }
      }
    });
    await db.exec(RESEALED_2_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedResealed2, "re-applying the second resealed 2026.11.15.7 admission changes nothing");
    // Production applied the 2026.11.15.8 Agent Zero hotfix (cut from 2026.11.15.7)
    // before any 2026.11.17.x admission, so replay that order: every later
    // admission must still find its anchor once and keep 2026.11.15.8 admitted.
    const PRODUCTION_HOTFIX_ADMISSION = migration("20261116050000_provider_release_admission_2026_11_15_8.sql");
    await db.exec(PRODUCTION_HOTFIX_ADMISSION);
    const PRODUCTION_HOTFIX_DIGEST = "697c6313094ef71186f966402e32524d8ae9f49c0f1b86d4d9d918dac8e0d499";
    const assertProductionHotfixAdmitted = async (stage) => {
      (await admissionDefinitions()).forEach((definition, index) => {
        assert.equal(occurrences(definition, "'2026.11.15.8'"), 1, `${admissionFunctions[index]} admits 2026.11.15.8 once ${stage}`);
        if (admissionFunctions[index].includes("identity_valid")) {
          assert.equal(occurrences(definition, PRODUCTION_HOTFIX_DIGEST), 1, `${admissionFunctions[index]} admits the 2026.11.15.8 digest once ${stage}`);
        }
      });
    };
    await assertProductionHotfixAdmitted("after its admission");
    // 2026.11.17.1 anchors on the final 2026.11.15.7 entry; idempotent too.
    const LATEST_AGENTS_ADMISSION = migration("20261117120000_provider_release_admission_2026_11_17_1.sql");
    await db.exec(LATEST_AGENTS_ADMISSION);
    const admittedLatestAgents = await admissionDefinitions();
    admittedLatestAgents.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "992ed8cd0bbfda5a5d2774394000339c0a7245f1ce15775c74f6d9424238493e"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.1 digest once`);
        assert.equal(occurrences(definition, "28ae48475970fd17617292ae3a3b9823769ed3c9c8fc9d9a6774d32199a510ff"), 1,
          `${admissionFunctions[index]} keeps the final .7 digest`);
      }
    });
    await db.exec(LATEST_AGENTS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedLatestAgents, "re-applying the 2026.11.17.1 admission changes nothing");
    // 2026.11.17.2 anchors on the 2026.11.17.1 entry; idempotent too.
    const BACKGROUND_READS_ADMISSION = migration("20261117130000_provider_release_admission_2026_11_17_2.sql");
    await db.exec(BACKGROUND_READS_ADMISSION);
    const admittedBackgroundReads = await admissionDefinitions();
    admittedBackgroundReads.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "9010b4c2b0abf9863fc70b3e8482fc500ecb4cfa8ced51f3776006e2066ebb02"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.2 digest once`);
        assert.equal(occurrences(definition, "992ed8cd0bbfda5a5d2774394000339c0a7245f1ce15775c74f6d9424238493e"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.1 digest`);
      }
    });
    await db.exec(BACKGROUND_READS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedBackgroundReads, "re-applying the 2026.11.17.2 admission changes nothing");
    // 2026.11.17.3 anchors on the 2026.11.17.2 entry; idempotent too.
    const AGENT_ZERO_SETTINGS_ADMISSION = migration("20261117140000_provider_release_admission_2026_11_17_3.sql");
    await db.exec(AGENT_ZERO_SETTINGS_ADMISSION);
    const admittedAgentZeroSettings = await admissionDefinitions();
    admittedAgentZeroSettings.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "1346e7abf511d196a889b87231c098b7c6c9694690177db57a28ae2e8c368485"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.3 digest once`);
        assert.equal(occurrences(definition, "9010b4c2b0abf9863fc70b3e8482fc500ecb4cfa8ced51f3776006e2066ebb02"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.2 digest`);
      }
    });
    await db.exec(AGENT_ZERO_SETTINGS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedAgentZeroSettings, "re-applying the 2026.11.17.3 admission changes nothing");
    // 2026.11.17.4 anchors on the 2026.11.17.3 entry; idempotent too.
    const OPENCLAW_AEON_ADMISSION = migration("20261117160000_provider_release_admission_2026_11_17_4.sql");
    await db.exec(OPENCLAW_AEON_ADMISSION);
    const admittedOpenclawAeon = await admissionDefinitions();
    admittedOpenclawAeon.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "001acfd88189bb756f0fee77209ade989f990d1eaae7b5bc992604cea514cbdf"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.4 digest once`);
        assert.equal(occurrences(definition, "1346e7abf511d196a889b87231c098b7c6c9694690177db57a28ae2e8c368485"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.3 digest`);
      }
    });
    await db.exec(OPENCLAW_AEON_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedOpenclawAeon, "re-applying the 2026.11.17.4 admission changes nothing");
    // 2026.11.17.5 anchors on the 2026.11.17.4 entry; idempotent too.
    const TG_APPLY_HARDENING_ADMISSION = migration("20261117200000_provider_release_admission_2026_11_17_5.sql");
    await db.exec(TG_APPLY_HARDENING_ADMISSION);
    const admittedTgApplyHardening = await admissionDefinitions();
    admittedTgApplyHardening.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "8c726d7c0c3959256bc42c935cedf9f6223e56941afb5caca16e1a8a2a13259c"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.5 digest once`);
        assert.equal(occurrences(definition, "001acfd88189bb756f0fee77209ade989f990d1eaae7b5bc992604cea514cbdf"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.4 digest`);
      }
    });
    await db.exec(TG_APPLY_HARDENING_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedTgApplyHardening, "re-applying the 2026.11.17.5 admission changes nothing");
    // 2026.11.17.6 anchors on the 2026.11.17.5 entry; idempotent too.
    const AGENT_ZERO_PRESET_ADMISSION = migration("20261117230000_provider_release_admission_2026_11_17_6.sql");
    await db.exec(AGENT_ZERO_PRESET_ADMISSION);
    const admittedAgentZeroPreset = await admissionDefinitions();
    admittedAgentZeroPreset.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "32f390c60478608464840c4471a10de28ddb8538cad795c63604df97b47c00f7"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.6 digest once`);
        assert.equal(occurrences(definition, "8c726d7c0c3959256bc42c935cedf9f6223e56941afb5caca16e1a8a2a13259c"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.5 digest`);
      }
    });
    await db.exec(AGENT_ZERO_PRESET_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedAgentZeroPreset, "re-applying the 2026.11.17.6 admission changes nothing");
    // 2026.11.17.7 anchors on the 2026.11.17.6 entry; idempotent too.
    const OPENCLAW_BASEPATH_ADMISSION = migration("20261118060000_provider_release_admission_2026_11_17_7.sql");
    await db.exec(OPENCLAW_BASEPATH_ADMISSION);
    const admittedOpenclawBasePath = await admissionDefinitions();
    admittedOpenclawBasePath.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "2a7bcbfa2c1f5ee25763ee24c9da67d2adb9b7d7d8f6e8ed67fb4af631a1bda8"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.7 digest once`);
        assert.equal(occurrences(definition, "32f390c60478608464840c4471a10de28ddb8538cad795c63604df97b47c00f7"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.6 digest`);
      }
    });
    await db.exec(OPENCLAW_BASEPATH_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedOpenclawBasePath, "re-applying the 2026.11.17.7 admission changes nothing");
    // 2026.11.17.8 anchors on the 2026.11.17.7 entry; idempotent too.
    const OPENCLAW_READINESS_ADMISSION = migration("20261118070000_provider_release_admission_2026_11_17_8.sql");
    await db.exec(OPENCLAW_READINESS_ADMISSION);
    const admittedOpenclawReadiness = await admissionDefinitions();
    admittedOpenclawReadiness.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "35e68e27defa35a87bc1534c2ac8892bf1bbcdb4247486bc6bd098ee71261790"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.8 digest once`);
        assert.equal(occurrences(definition, "2a7bcbfa2c1f5ee25763ee24c9da67d2adb9b7d7d8f6e8ed67fb4af631a1bda8"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.7 digest`);
      }
    });
    await db.exec(OPENCLAW_READINESS_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedOpenclawReadiness, "re-applying the 2026.11.17.8 admission changes nothing");
    // 2026.11.17.9 anchors on the 2026.11.17.8 entry; idempotent too.
    const INSTALL_REASON_ADMISSION = migration("20261118080000_provider_release_admission_2026_11_17_9.sql");
    await db.exec(INSTALL_REASON_ADMISSION);
    const admittedInstallReason = await admissionDefinitions();
    admittedInstallReason.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "1b4ba16a649580df24e25cd4c8c24e999756286a29bd117e24c0addc4f099d8f"), 1,
          `${admissionFunctions[index]} admits the 2026.11.17.9 digest once`);
        assert.equal(occurrences(definition, "35e68e27defa35a87bc1534c2ac8892bf1bbcdb4247486bc6bd098ee71261790"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.8 digest`);
      }
    });
    await db.exec(INSTALL_REASON_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedInstallReason, "re-applying the 2026.11.17.9 admission changes nothing");
    // 2026.11.18.1 anchors on the 2026.11.17.9 entry; idempotent too.
    const VENICE_CHAT_ADMISSION = migration("20261118090000_provider_release_admission_2026_11_18_1.sql");
    await db.exec(VENICE_CHAT_ADMISSION);
    const admittedVeniceChat = await admissionDefinitions();
    admittedVeniceChat.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "18a96a99165a0266ac83b5807ce14b83aa04b4b6701b19de8314559196dca132"), 1,
          `${admissionFunctions[index]} admits the 2026.11.18.1 digest once`);
        assert.equal(occurrences(definition, "1b4ba16a649580df24e25cd4c8c24e999756286a29bd117e24c0addc4f099d8f"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.17.9 digest`);
      }
    });
    await db.exec(VENICE_CHAT_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedVeniceChat, "re-applying the 2026.11.18.1 admission changes nothing");
    // 2026.11.18.2 anchors on the 2026.11.18.1 entry; idempotent too.
    const EMPTY_MODE_ADMISSION = migration("20261118150000_provider_release_admission_2026_11_18_2.sql");
    await db.exec(EMPTY_MODE_ADMISSION);
    const admittedEmptyMode = await admissionDefinitions();
    admittedEmptyMode.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "fa76708ee68f6e0626eb98dd1909fae215d4fb2e76373df0427287e35cbeabc8"), 1,
          `${admissionFunctions[index]} admits the 2026.11.18.2 digest once`);
        assert.equal(occurrences(definition, "18a96a99165a0266ac83b5807ce14b83aa04b4b6701b19de8314559196dca132"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.18.1 digest`);
      }
    });
    await db.exec(EMPTY_MODE_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedEmptyMode, "re-applying the 2026.11.18.2 admission changes nothing");
    // 2026.11.18.3 anchors on the 2026.11.18.2 entry; idempotent too.
    const SNAP_FREE_BOOT_ADMISSION = migration("20261118160000_provider_release_admission_2026_11_18_3.sql");
    await db.exec(SNAP_FREE_BOOT_ADMISSION);
    const admittedSnapFreeBoot = await admissionDefinitions();
    admittedSnapFreeBoot.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "87177637f262036044be9d3c72fbbe339b80d19061a45d06d766b2531a701a75"), 1,
          `${admissionFunctions[index]} admits the 2026.11.18.3 digest once`);
        assert.equal(occurrences(definition, "fa76708ee68f6e0626eb98dd1909fae215d4fb2e76373df0427287e35cbeabc8"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.18.2 digest`);
      }
    });
    await db.exec(SNAP_FREE_BOOT_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedSnapFreeBoot, "re-applying the 2026.11.18.3 admission changes nothing");
    // 2026.11.18.4 anchors on the 2026.11.18.3 entry; idempotent too.
    const NO_BOOT_UPGRADE_ADMISSION = migration("20261118170000_provider_release_admission_2026_11_18_4.sql");
    await db.exec(NO_BOOT_UPGRADE_ADMISSION);
    const admittedNoBootUpgrade = await admissionDefinitions();
    admittedNoBootUpgrade.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "4eff220ba9a6b103e0a7892204aeccced297674749d0a269916f71736810b6d3"), 1,
          `${admissionFunctions[index]} admits the 2026.11.18.4 digest once`);
        assert.equal(occurrences(definition, "87177637f262036044be9d3c72fbbe339b80d19061a45d06d766b2531a701a75"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.18.3 digest`);
      }
    });
    await db.exec(NO_BOOT_UPGRADE_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedNoBootUpgrade, "re-applying the 2026.11.18.4 admission changes nothing");
    // 2026.11.18.5 anchors on the 2026.11.18.4 entry; idempotent too.
    const CLI_CONNECTOR_ADMISSION = migration("20261118230000_provider_release_admission_2026_11_18_5.sql");
    await db.exec(CLI_CONNECTOR_ADMISSION);
    const admittedCliConnector = await admissionDefinitions();
    admittedCliConnector.forEach((definition, index) => {
      for (const version of ["2026.09.24.2", "2026.09.24.3", "2026.09.24.4", "2026.10.07.1", "2026.10.20.1", "2026.10.20.2", "2026.11.03.1", "2026.11.10.1", "2026.11.10.2", "2026.11.10.3", "2026.11.10.4", "2026.11.10.5", "2026.11.11.1", "2026.11.11.2", "2026.11.11.3", "2026.11.11.4", "2026.11.11.5", "2026.11.11.6", "2026.11.11.7", "2026.11.12.1", "2026.11.12.2", "2026.11.12.3", "2026.11.12.4", "2026.11.12.5", "2026.11.13.1", "2026.11.13.2", "2026.11.13.3", "2026.11.13.4", "2026.11.13.5", "2026.11.13.6", "2026.11.14.1", "2026.11.15.1", "2026.11.15.2", "2026.11.15.3", "2026.11.15.5", "2026.11.15.6", "2026.11.15.7", "2026.11.17.1", "2026.11.17.2", "2026.11.17.3", "2026.11.17.4", "2026.11.17.5", "2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5"]) {
        assert.equal(occurrences(definition, `'${version}'`), 1, `${admissionFunctions[index]} admits ${version} once`);
      }
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "7728d82d75d26e95ab4b9ed61ae5f267bed89825618d252b6699701f0819de6c"), 1,
          `${admissionFunctions[index]} admits the 2026.11.18.5 digest once`);
        assert.equal(occurrences(definition, "4eff220ba9a6b103e0a7892204aeccced297674749d0a269916f71736810b6d3"), 1,
          `${admissionFunctions[index]} keeps the 2026.11.18.4 digest`);
      }
    });
    await db.exec(CLI_CONNECTOR_ADMISSION);
    assert.deepEqual(await admissionDefinitions(), admittedCliConnector, "re-applying the 2026.11.18.5 admission changes nothing");
    const xpraBrowserAdmission = migration("20261119151000_provider_release_admission_2026_11_19_1.sql");
    await db.exec(xpraBrowserAdmission);
    const admittedXpraBrowser = await admissionDefinitions();
    admittedXpraBrowser.forEach((definition, index) => {
      for (const version of ["2026.11.18.5", "2026.11.19.1"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["7728d82d75d26e95ab4b9ed61ae5f267bed89825618d252b6699701f0819de6c", "c8e4bbf72a7e39b1d8c5ddd4f42ee9390fded2925e6c7c1ebb9f61ecde00ba03"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(xpraBrowserAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedXpraBrowser, "re-applying the Xpra browser admission changes nothing");
    const cliTransportAdmission = migration("20261120140000_provider_release_admission_2026_11_20_1.sql");
    await db.exec(cliTransportAdmission);
    const admittedCliTransport = await admissionDefinitions();
    admittedCliTransport.forEach((definition, index) => {
      for (const version of ["2026.11.19.1", "2026.11.20.1"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["c8e4bbf72a7e39b1d8c5ddd4f42ee9390fded2925e6c7c1ebb9f61ecde00ba03", "4f88c13c76732bc5779afda1d8199e012200fcd653567f7f700f8c3611e8e21a"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(cliTransportAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedCliTransport, "re-applying the CLI transport admission changes nothing");
    const universalCatalogAdmission = migration("20261120161000_provider_release_admission_2026_11_20_2.sql");
    await db.exec(universalCatalogAdmission);
    const admittedUniversalCatalog = await admissionDefinitions();
    admittedUniversalCatalog.forEach((definition, index) => {
      for (const version of ["2026.11.20.1", "2026.11.20.2"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["4f88c13c76732bc5779afda1d8199e012200fcd653567f7f700f8c3611e8e21a", "8ca2ea94e1f70fa13a10da570b087528818386e23486a9b2692780f899f3d007"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(universalCatalogAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedUniversalCatalog, "re-applying the universal catalog admission changes nothing");
    const universalCatalogHardenedAdmission = migration("20261120162000_provider_release_admission_2026_11_20_3.sql");
    await db.exec(universalCatalogHardenedAdmission);
    const admittedUniversalCatalogHardened = await admissionDefinitions();
    admittedUniversalCatalogHardened.forEach((definition, index) => {
      for (const version of ["2026.11.20.2", "2026.11.20.3"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["8ca2ea94e1f70fa13a10da570b087528818386e23486a9b2692780f899f3d007", "83c49cb13db2d3356cb37d802349ed745df64a01a86795945ace8dbc50d61f3c"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(universalCatalogHardenedAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedUniversalCatalogHardened, "re-applying the hardened universal catalog admission changes nothing");
    const cliSetupAdmission = migration("20261120163000_provider_release_admission_2026_11_20_4.sql");
    await db.exec(cliSetupAdmission);
    const admittedCliSetup = await admissionDefinitions();
    admittedCliSetup.forEach((definition, index) => {
      for (const version of ["2026.11.20.3", "2026.11.20.4"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["83c49cb13db2d3356cb37d802349ed745df64a01a86795945ace8dbc50d61f3c", "06d38a6e4baedfe8ae7ce029f39c6cdaf30fa842c186d6f430d06db5a08f3d4a"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(cliSetupAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedCliSetup, "re-applying the cli-web setup admission changes nothing");
    const catalogStackAdmission = migration("20261121100000_provider_release_admission_2026_11_20_5.sql");
    await db.exec(catalogStackAdmission);
    const admittedCatalogStack = await admissionDefinitions();
    admittedCatalogStack.forEach((definition, index) => {
      for (const version of ["2026.11.20.4", "2026.11.20.5"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["06d38a6e4baedfe8ae7ce029f39c6cdaf30fa842c186d6f430d06db5a08f3d4a", "4a567238a31067773d0e74d3184c97b983044c330a4b075f7c484bfd06b7100f"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(catalogStackAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedCatalogStack, "re-applying the docker-stack admission changes nothing");
    const signinAdmission = migration("20261121170000_provider_release_admission_2026_11_21_1.sql");
    await db.exec(signinAdmission);
    const admittedSignin = await admissionDefinitions();
    admittedSignin.forEach((definition, index) => {
      for (const version of ["2026.11.20.5", "2026.11.21.1"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["4a567238a31067773d0e74d3184c97b983044c330a4b075f7c484bfd06b7100f", "0ca520a62c0f85664cbb1577c3125eef6371f03e9715eab714fc4118f6c018bf"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(signinAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedSignin, "re-applying the direct sign-in admission changes nothing");

    const desktopConnectAdmission = migration("20261122004000_provider_release_admission_2026_11_22_1.sql");
    await db.exec(desktopConnectAdmission);
    const admittedDesktopConnect = await admissionDefinitions();
    admittedDesktopConnect.forEach((definition, index) => {
      for (const version of ["2026.11.21.1", "2026.11.22.1"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["0ca520a62c0f85664cbb1577c3125eef6371f03e9715eab714fc4118f6c018bf", "d7f6f75bc3c79435c4b4c72158cd57b9cafcd1e5809f0f1d858f01d12d262f4d"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(desktopConnectAdmission);
    assert.deepEqual(await admissionDefinitions(), admittedDesktopConnect, "re-applying Hermes Desktop admission changes nothing");

    const credentialSync = migration("20261122162000_provider_release_admission_2026_11_22_2.sql");
    await db.exec(credentialSync);
    const admittedCredentialSync = await admissionDefinitions();
    admittedCredentialSync.forEach((definition, index) => {
      for (const version of ["2026.11.22.1", "2026.11.22.2"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["d7f6f75bc3c79435c4b4c72158cd57b9cafcd1e5809f0f1d858f01d12d262f4d", "75e7434c68839e0bc362d8cf5f52408dfc0c31301c5f8389e96656bac1cda39d"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(credentialSync);
    assert.deepEqual(await admissionDefinitions(), admittedCredentialSync, "re-applying Agent Zero credential sync admission changes nothing");

    const staleFailedUnits = migration("20261123000000_provider_release_admission_2026_11_22_3.sql");
    await db.exec(staleFailedUnits);
    const admittedStaleFailedUnits = await admissionDefinitions();
    admittedStaleFailedUnits.forEach((definition, index) => {
      for (const version of ["2026.11.22.2", "2026.11.22.3"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["75e7434c68839e0bc362d8cf5f52408dfc0c31301c5f8389e96656bac1cda39d", "9263f24c362351b874a52bb727700e6361495da4b75ad7a467aecd6c1c96f2d7"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(staleFailedUnits);
    assert.deepEqual(await admissionDefinitions(), admittedStaleFailedUnits, "re-applying the stale failed-unit admission changes nothing");

    const appSubpaths = migration("20261123120000_provider_release_admission_2026_11_23_1.sql");
    await db.exec(appSubpaths);
    const admittedAppSubpaths = await admissionDefinitions();
    admittedAppSubpaths.forEach((definition, index) => {
      for (const version of ["2026.11.22.3", "2026.11.23.1"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["9263f24c362351b874a52bb727700e6361495da4b75ad7a467aecd6c1c96f2d7", "f61c0c827e6c4b628c10b13fa904935a8e419fe1e5909aa1326bcb0fd7611821"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(appSubpaths);
    assert.deepEqual(await admissionDefinitions(), admittedAppSubpaths, "re-applying the catalog-app subpath admission changes nothing");

    const allocationLock = migration("20261125120000_provider_release_admission_2026_11_25_1.sql");
    await db.exec(allocationLock);
    const admittedAllocationLock = await admissionDefinitions();
    admittedAllocationLock.forEach((definition, index) => {
      for (const version of ["2026.11.23.1", "2026.11.25.1"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["f61c0c827e6c4b628c10b13fa904935a8e419fe1e5909aa1326bcb0fd7611821", "e31772cddbca5f2c0480ced6247792366e0ec4ba438dd2735979dabf75fc379a"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(allocationLock);
    assert.deepEqual(await admissionDefinitions(), admittedAllocationLock, "re-applying the allocation-lock admission changes nothing");
    const settledWake = migration("20261125204500_provider_release_admission_2026_11_25_2.sql");
    await db.exec(settledWake);
    const admittedSettledWake = await admissionDefinitions();
    admittedSettledWake.forEach((definition, index) => {
      for (const version of ["2026.11.25.1", "2026.11.25.2"]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["e31772cddbca5f2c0480ced6247792366e0ec4ba438dd2735979dabf75fc379a", "666c410c373d21a1f36cf96c2776cb8e31495703cb96f8e1bd5446bc4d566587"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(settledWake);
    assert.deepEqual(await admissionDefinitions(), admittedSettledWake, "re-applying the settled wake admission changes nothing");
    const catalogDigest = migration("20261126180500_provider_release_admission_2026_11_26_1.sql");
    await db.exec(catalogDigest);
    const admittedCatalogDigest = await admissionDefinitions();
    admittedCatalogDigest.forEach((definition, index) => {
      for (const version of ["2026.11.25.2", "2026.11.26.1"]) assert.equal(occurrences(definition, "'"+version+"'"), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        for (const digest of ["666c410c373d21a1f36cf96c2776cb8e31495703cb96f8e1bd5446bc4d566587", "85070186634722fcf9e346a1ae6630cc30b6fb8809fe3458a47f51055c282a17"]) assert.equal(occurrences(definition, digest), 1);
      }
    });
    await db.exec(catalogDigest);
    assert.deepEqual(await admissionDefinitions(), admittedCatalogDigest, "re-applying the catalog digest admission changes nothing");
    const hermesGuest503 = migration("20261127171000_provider_release_admission_2026_11_27_1.sql");
    const hermesRelease = require("../provisioner-releases/2026.11.27.1.json");
    const releaseRows = hermesRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const releaseDigest = createHash("sha256").update(JSON.stringify(releaseRows)).digest("hex");
    await db.exec(hermesGuest503);
    const admittedHermesGuest503 = await admissionDefinitions();
    admittedHermesGuest503.forEach((definition, index) => {
      for (const version of ["2026.11.26.1", hermesRelease.version]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, "85070186634722fcf9e346a1ae6630cc30b6fb8809fe3458a47f51055c282a17"), 1);
        assert.equal(occurrences(definition, `'bundleSha256'='${releaseDigest}' and p_identity->'bundle'->>'provisionerVersion'='${hermesRelease.version}'`), 1);
      }
    });
    await db.exec(hermesGuest503);
    assert.deepEqual(await admissionDefinitions(), admittedHermesGuest503, "re-applying the Hermes guest 503 admission changes nothing");
    const hermesBake = migration("20261127173200_provider_release_admission_2026_11_27_2.sql");
    const bakedRelease = require("../provisioner-releases/2026.11.27.2.json");
    const bakedRows = bakedRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const bakedDigest = createHash("sha256").update(JSON.stringify(bakedRows)).digest("hex");
    await db.exec(hermesBake);
    const admittedHermesBake = await admissionDefinitions();
    admittedHermesBake.forEach((definition, index) => {
      for (const version of [hermesRelease.version, bakedRelease.version]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, `'bundleSha256'='${releaseDigest}' and p_identity->'bundle'->>'provisionerVersion'='${hermesRelease.version}'`), 1);
        assert.equal(occurrences(definition, `'bundleSha256'='${bakedDigest}' and p_identity->'bundle'->>'provisionerVersion'='${bakedRelease.version}'`), 1);
      }
    });
    await db.exec(hermesBake);
    assert.deepEqual(await admissionDefinitions(), admittedHermesBake, "re-applying the Hermes bake admission changes nothing");
    const admissionReader = migration("20261127181800_provider_release_admission_2026_11_27_3.sql");
    const admissionReaderRelease = require("../provisioner-releases/2026.11.27.3.json");
    const admissionReaderRows = admissionReaderRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const admissionReaderDigest = createHash("sha256").update(JSON.stringify(admissionReaderRows)).digest("hex");
    await db.exec(admissionReader);
    const admittedAdmissionReader = await admissionDefinitions();
    admittedAdmissionReader.forEach((definition, index) => {
      for (const version of [bakedRelease.version, admissionReaderRelease.version]) assert.equal(occurrences(definition, `'${version}'`), 1);
      if (admissionFunctions[index].includes("identity_valid")) {
        assert.equal(occurrences(definition, `'bundleSha256'='${bakedDigest}' and p_identity->'bundle'->>'provisionerVersion'='${bakedRelease.version}'`), 1);
        assert.equal(occurrences(definition, `'bundleSha256'='${admissionReaderDigest}' and p_identity->'bundle'->>'provisionerVersion'='${admissionReaderRelease.version}'`), 1);
      }
    });
    await db.exec(admissionReader);
    assert.deepEqual(await admissionDefinitions(), admittedAdmissionReader, "re-applying the capacity reader admission changes nothing");
    const guestBoot = migration("20261127194000_provider_release_admission_2026_11_27_4.sql");
    const guestBootRelease = require("../provisioner-releases/2026.11.27.4.json");
    const guestBootRows = guestBootRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const guestBootDigest = createHash("sha256").update(JSON.stringify(guestBootRows)).digest("hex");
    await db.exec(guestBoot);
    const admittedGuestBoot = await admissionDefinitions();
    admittedGuestBoot.forEach((definition, index) => {
      for (const [version, digest] of [[admissionReaderRelease.version, admissionReaderDigest], [guestBootRelease.version, guestBootDigest]]) {
        assert.equal(occurrences(definition, `'${version}'`), 1);
        if (admissionFunctions[index].includes("identity_valid")) {
          assert.equal(occurrences(definition, `'bundleSha256'='${digest}' and p_identity->'bundle'->>'provisionerVersion'='${version}'`), 1);
        }
      }
    });
    await db.exec(guestBoot);
    assert.deepEqual(await admissionDefinitions(), admittedGuestBoot, "re-applying the guest boot admission changes nothing");
    const hermesStandby = migration("20261127211500_provider_release_admission_2026_11_27_5.sql");
    const hermesStandbyRelease = require("../provisioner-releases/2026.11.27.5.json");
    const hermesStandbyRows = hermesStandbyRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const hermesStandbyDigest = createHash("sha256").update(JSON.stringify(hermesStandbyRows)).digest("hex");
    await db.exec(hermesStandby);
    const preparedRuntime = migration("20261127220800_provider_release_admission_2026_11_27_6.sql");
    const preparedRuntimeRelease = require("../provisioner-releases/2026.11.27.6.json");
    const preparedRuntimeRows = preparedRuntimeRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const preparedRuntimeDigest = createHash("sha256").update(JSON.stringify(preparedRuntimeRows)).digest("hex");
    await db.exec(preparedRuntime);
    const standbyDescription = migration("20261127222300_provider_release_admission_2026_11_27_7.sql");
    const standbyDescriptionRelease = require("../provisioner-releases/2026.11.27.7.json");
    const standbyDescriptionRows = standbyDescriptionRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const standbyDescriptionDigest = createHash("sha256").update(JSON.stringify(standbyDescriptionRows)).digest("hex");
    await db.exec(standbyDescription);
    const elapsedPhases = migration("20261128005100_provider_release_admission_2026_11_28_1.sql");
    const elapsedPhasesRelease = require("../provisioner-releases/2026.11.28.1.json");
    const elapsedPhasesRows = elapsedPhasesRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const elapsedPhasesDigest = createHash("sha256").update(JSON.stringify(elapsedPhasesRows)).digest("hex");
    await db.exec(elapsedPhases);
    const memoryOvercommit = migration("20261128162500_provider_release_admission_2026_11_28_2.sql");
    const memoryOvercommitRelease = require("../provisioner-releases/2026.11.28.2.json");
    const memoryOvercommitRows = memoryOvercommitRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const memoryOvercommitDigest = createHash("sha256").update(JSON.stringify(memoryOvercommitRows)).digest("hex");
    await db.exec(memoryOvercommit);
    const memoryQaClone = migration("20261128175300_provider_release_admission_2026_11_28_3.sql");
    const memoryQaCloneRelease = require("../provisioner-releases/2026.11.28.3.json");
    const memoryQaCloneRows = memoryQaCloneRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const memoryQaCloneDigest = createHash("sha256").update(JSON.stringify(memoryQaCloneRows)).digest("hex");
    await db.exec(memoryQaClone);
    const singleRequestIngress = migration("20261129053800_provider_release_admission_2026_11_29_1.sql");
    const singleRequestIngressRelease = require("../provisioner-releases/2026.11.29.1.json");
    const singleRequestIngressRows = singleRequestIngressRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const singleRequestIngressDigest = createHash("sha256").update(JSON.stringify(singleRequestIngressRows)).digest("hex");
    await db.exec(singleRequestIngress);
    const hermesReconnect = migration("20261129075300_provider_release_admission_2026_11_29_2.sql");
    const hermesReconnectRelease = require("../provisioner-releases/2026.11.29.2.json");
    const hermesReconnectRows = hermesReconnectRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const hermesReconnectDigest = createHash("sha256").update(JSON.stringify(hermesReconnectRows)).digest("hex");
    await db.exec(hermesReconnect);
    const stockQga = migration("20261129083700_provider_release_admission_2026_11_29_3.sql");
    const stockQgaRelease = require("../provisioner-releases/2026.11.29.3.json");
    const stockQgaRows = stockQgaRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const stockQgaDigest = createHash("sha256").update(JSON.stringify(stockQgaRows)).digest("hex");
    await db.exec(stockQga);
    const perfRuntime = migration("20261130230000_provider_release_admission_2026_11_30_1.sql");
    const perfRuntimeRelease = require("../provisioner-releases/2026.11.30.1.json");
    const perfRuntimeRows = perfRuntimeRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const perfRuntimeDigest = createHash("sha256").update(JSON.stringify(perfRuntimeRows)).digest("hex");
    await db.exec(perfRuntime);
    const launchSpeed = migration("20261201193500_provider_release_admission_2026_12_01_1.sql");
    const launchSpeedRelease = require("../provisioner-releases/2026.12.01.1.json");
    const launchSpeedRows = launchSpeedRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const launchSpeedDigest = createHash("sha256").update(JSON.stringify(launchSpeedRows)).digest("hex");
    await db.exec(launchSpeed);
    const harnessCveFix = migration("20261201202500_provider_release_admission_2026_12_01_2.sql");
    const harnessCveFixRelease = require("../provisioner-releases/2026.12.01.2.json");
    const harnessCveFixRows = harnessCveFixRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const harnessCveFixDigest = createHash("sha256").update(JSON.stringify(harnessCveFixRows)).digest("hex");
    await db.exec(harnessCveFix);
    const provisionerTurbo = migration("20261201230500_provider_release_admission_2026_12_02_1.sql");
    const provisionerTurboRelease = require("../provisioner-releases/2026.12.02.1.json");
    const provisionerTurboRows = provisionerTurboRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const provisionerTurboDigest = createHash("sha256").update(JSON.stringify(provisionerTurboRows)).digest("hex");
    await db.exec(provisionerTurbo);
    const callbackHeader = migration("20261202003000_provider_release_admission_2026_12_02_2.sql");
    const callbackHeaderRelease = require("../provisioner-releases/2026.12.02.2.json");
    const callbackHeaderRows = callbackHeaderRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const callbackHeaderDigest = createHash("sha256").update(JSON.stringify(callbackHeaderRows)).digest("hex");
    await db.exec(callbackHeader);
    const catalogPortRange = migration("20261202181500_provider_release_admission_2026_12_02_3.sql");
    const catalogPortRangeRelease = require("../provisioner-releases/2026.12.02.3.json");
    const catalogPortRangeRows = catalogPortRangeRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const catalogPortRangeDigest = createHash("sha256").update(JSON.stringify(catalogPortRangeRows)).digest("hex");
    await db.exec(catalogPortRange);
    const authHardening = migration("20261202224500_provider_release_admission_2026_12_02_4.sql");
    const authHardeningRelease = require("../provisioner-releases/2026.12.02.4.json");
    const authHardeningRows = authHardeningRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const authHardeningDigest = createHash("sha256").update(JSON.stringify(authHardeningRows)).digest("hex");
    await db.exec(authHardening);
    const auditHardening = migration("20261203030000_provider_release_admission_2026_12_03_1.sql");
    const auditHardeningRelease = require("../provisioner-releases/2026.12.03.1.json");
    const auditHardeningRows = auditHardeningRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const auditHardeningDigest = createHash("sha256").update(JSON.stringify(auditHardeningRows)).digest("hex");
    await db.exec(auditHardening);
    const containerSandbox = migration("20261203072000_provider_release_admission_2026_12_03_2.sql");
    const containerSandboxRelease = require("../provisioner-releases/2026.12.03.2.json");
    const containerSandboxRows = containerSandboxRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const containerSandboxDigest = createHash("sha256").update(JSON.stringify(containerSandboxRows)).digest("hex");
    await db.exec(containerSandbox);
    const crossSpawnFix = migration("20261207001500_provider_release_admission_2026_12_07_1.sql");
    const crossSpawnFixRelease = require("../provisioner-releases/2026.12.07.1.json");
    const crossSpawnFixRows = crossSpawnFixRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const crossSpawnFixDigest = createHash("sha256").update(JSON.stringify(crossSpawnFixRows)).digest("hex");
    await db.exec(crossSpawnFix);
    const hermesProxyKeepalive = migration("20261213001000_provider_release_admission_2026_12_12_1.sql");
    const hermesProxyKeepaliveRelease = require("../provisioner-releases/2026.12.12.1.json");
    const hermesProxyKeepaliveRows = hermesProxyKeepaliveRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const hermesProxyKeepaliveDigest = createHash("sha256").update(JSON.stringify(hermesProxyKeepaliveRows)).digest("hex");
    const desktopCookie = migration("20261213072000_provider_release_admission_2026_12_13_1.sql");
    const desktopCookieRelease = require("../provisioner-releases/2026.12.13.1.json");
    const desktopCookieRows = desktopCookieRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const desktopCookieDigest = createHash("sha256").update(JSON.stringify(desktopCookieRows)).digest("hex");
    const agentZeroDesktop = migration("20261216194000_provider_release_admission_2026_12_16_1.sql");
    const agentZeroDesktopRelease = require("../provisioner-releases/2026.12.16.1.json");
    const agentZeroDesktopRows = agentZeroDesktopRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const agentZeroDesktopDigest = createHash("sha256").update(JSON.stringify(agentZeroDesktopRows)).digest("hex");
    await db.exec(hermesProxyKeepalive);
    const agentZeroResilience = migration("20261216235900_provider_release_admission_2026_12_16_2.sql");
    const agentZeroResilienceRelease = require("../provisioner-releases/2026.12.16.2.json");
    const agentZeroResilienceRows = agentZeroResilienceRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const agentZeroResilienceDigest = createHash("sha256").update(JSON.stringify(agentZeroResilienceRows)).digest("hex");
    await db.exec(desktopCookie);
    await db.exec(agentZeroDesktop);
    const crossRuntimeGateway = migration("20261217020000_provider_release_admission_2026_12_17_1.sql");
    const crossRuntimeGatewayRelease = require("../provisioner-releases/2026.12.17.1.json");
    const crossRuntimeGatewayRows = crossRuntimeGatewayRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const crossRuntimeGatewayDigest = createHash("sha256").update(JSON.stringify(crossRuntimeGatewayRows)).digest("hex");
    await db.exec(agentZeroResilience);
    const wave1Hardening = migration("20261217170000_provider_release_admission_2026_12_17_2.sql");
    const wave1HardeningRelease = require("../provisioner-releases/2026.12.17.2.json");
    const wave1HardeningRows = wave1HardeningRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const wave1HardeningDigest = createHash("sha256").update(JSON.stringify(wave1HardeningRows)).digest("hex");
    const encryptedLockdown = migration("20261229080000_provider_release_admission_2026_12_29_1.sql");
    const encryptedLockdownRelease = require("../provisioner-releases/2026.12.29.1.json");
    const encryptedLockdownRows = encryptedLockdownRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const encryptedLockdownDigest = createHash("sha256").update(JSON.stringify(encryptedLockdownRows)).digest("hex");
    await db.exec(crossRuntimeGateway);
    await db.exec(wave1Hardening);
    const zswapAdmission = migration("20261229100000_provider_release_admission_2026_12_29_2.sql");
    const zswapAdmissionRelease = require("../provisioner-releases/2026.12.29.2.json");
    const zswapAdmissionRows = zswapAdmissionRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const zswapAdmissionDigest = createHash("sha256").update(JSON.stringify(zswapAdmissionRows)).digest("hex");
    const hermesRestartRecovery = migration("20270102003000_provider_release_admission_2027_01_02_1.sql");
    const hermesRestartRecoveryRelease = require("../provisioner-releases/2027.01.02.1.json");
    const hermesRestartRecoveryRows = hermesRestartRecoveryRelease.files.map(({ path, sha256, bytes }) => [path, sha256, bytes,
      path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(path) ? 0o700 : 0o600])
      .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const hermesRestartRecoveryDigest = createHash("sha256").update(JSON.stringify(hermesRestartRecoveryRows)).digest("hex");
    await db.exec(encryptedLockdown);
    await db.exec(zswapAdmission);
    await db.exec(hermesRestartRecovery);
    const admittedPreparedRuntime = await admissionDefinitions();
    admittedPreparedRuntime.forEach((definition, index) => {
      for (const [version, digest] of [[guestBootRelease.version, guestBootDigest], [hermesStandbyRelease.version, hermesStandbyDigest], [preparedRuntimeRelease.version, preparedRuntimeDigest], [standbyDescriptionRelease.version, standbyDescriptionDigest], [elapsedPhasesRelease.version, elapsedPhasesDigest], [memoryOvercommitRelease.version, memoryOvercommitDigest], [memoryQaCloneRelease.version, memoryQaCloneDigest], [singleRequestIngressRelease.version, singleRequestIngressDigest], [hermesReconnectRelease.version, hermesReconnectDigest], [stockQgaRelease.version, stockQgaDigest], [perfRuntimeRelease.version, perfRuntimeDigest], [launchSpeedRelease.version, launchSpeedDigest], [harnessCveFixRelease.version, harnessCveFixDigest], [provisionerTurboRelease.version, provisionerTurboDigest], [callbackHeaderRelease.version, callbackHeaderDigest], [catalogPortRangeRelease.version, catalogPortRangeDigest], [authHardeningRelease.version, authHardeningDigest], [auditHardeningRelease.version, auditHardeningDigest], [containerSandboxRelease.version, containerSandboxDigest], [crossSpawnFixRelease.version, crossSpawnFixDigest], [hermesProxyKeepaliveRelease.version, hermesProxyKeepaliveDigest], [desktopCookieRelease.version, desktopCookieDigest], [agentZeroDesktopRelease.version, agentZeroDesktopDigest], [agentZeroResilienceRelease.version, agentZeroResilienceDigest], [crossRuntimeGatewayRelease.version, crossRuntimeGatewayDigest], [wave1HardeningRelease.version, wave1HardeningDigest], [encryptedLockdownRelease.version, encryptedLockdownDigest], [zswapAdmissionRelease.version, zswapAdmissionDigest], [hermesRestartRecoveryRelease.version, hermesRestartRecoveryDigest]]) {
        assert.equal(occurrences(definition, `'${version}'`), 1);
        if (admissionFunctions[index].includes("identity_valid")) {
          assert.equal(occurrences(definition, `'bundleSha256'='${digest}' and p_identity->'bundle'->>'provisionerVersion'='${version}'`), 1);
        }
      }
    });
    await db.exec(hermesStandby);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the Hermes standby admission changes nothing");
    await db.exec(preparedRuntime);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the prepared runtime admission changes nothing");
    await db.exec(standbyDescription);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the standby description admission changes nothing");
    await db.exec(elapsedPhases);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the elapsed-phase admission changes nothing");
    await db.exec(memoryOvercommit);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the memory-overcommit admission changes nothing");
    await db.exec(memoryQaClone);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the memory QA clone admission changes nothing");
    await db.exec(singleRequestIngress);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the one-request ingress admission changes nothing");
    await db.exec(hermesReconnect);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the Hermes reconnect admission changes nothing");
    await db.exec(stockQga);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the stock guest-agent admission changes nothing");
    await db.exec(perfRuntime);
    assert.deepEqual(await admissionDefinitions(), admittedPreparedRuntime, "re-applying the perf runtime admission changes nothing");
    await assertProductionHotfixAdmitted("after the perf runtime admission");
    const connection = "11111111-1111-4111-8111-111111111111";
    const order = "22222222-2222-4222-8222-222222222222";
    const attempt = "33333333-3333-4333-8333-333333333333";
    const capacityKey = "44444444-4444-4444-8444-444444444444";
    const target = "55555555-5555-4555-8555-555555555555";
    const agent = "66666666-6666-4666-8666-666666666666";
    const op = "77777777-7777-4777-8777-777777777777";
    const other = "88888888-8888-4888-8888-888888888888";
    const quote = "a".repeat(64), serverName = "hivra-22222222222242228222";
    const receipt = { version: 1, serverId: "42", primaryIpv4: { id: "88", ip: "203.0.113.10" },
      primaryIpv6: { id: "89", ip: "2001:db8::/64" },
      action: { id: "500", command: "create_server", status: "success", resources: [{ id: "42", type: "server" }] }, nextActions: [] };
    const firewall = { version: 1, scope: { orderId: order, attemptId: attempt, quoteFingerprint: quote, serverId: 42 },
      firewallId: 91, createdAt: new Date().toISOString(), setRulesActionId: 601, applyActionId: 602 };
    const power = { id: 603, command: "start_server", status: "success", resources: [{ id: 42, type: "server" }] };
    const blob = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 1)]);
    const publicKey = "ssh-ed25519 " + blob.toString("base64");
    const fingerprint = "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
    const caps = { kind: "provider-vm", provider: "hetzner-cloud", capacityOrderId: order,
      enrollmentAttemptId: attempt, allocation: "exclusive-computer", launchReady: true,
      hostIdentityDigest: createHash("sha256").update(blob).digest("hex"),
      provisioner: { configured: true, ready: true, version: "2026.08.28.1", bundleSha256: "b".repeat(64), scopeSha256: "c".repeat(64) } };
    const value = async (sql, args = []) => (await db.query(sql, args)).rows[0].result;
    const readAgent = () => value("select to_jsonb(a) as result from public.hivra_agents a where id=$1", [agent]);
    const rejected = fn => assert.rejects(fn, error => ["55006", "55000", "23505", "23514", "23503"].includes(error.code));
    async function reset({ publish = true } = {}) {
      await db.exec("truncate public.hivra_agents,public.infrastructure_connections,public.infrastructure_connection_secrets,public.deployment_targets,public.infrastructure_capacity_inventory,public.infrastructure_capacity_orders,public.infrastructure_first_boot_enrollments,public.infrastructure_first_boot_operations,public.infrastructure_host_discovery_snapshots cascade");
      await db.query("insert into public.infrastructure_connections(id,user_id,name,provider,operating_mode,setup_mode,status,revision,ssh_host,ssh_port,ssh_user,ssh_host_fingerprint_sha256,config) values($1,'owner','Project','hetzner-cloud','self-managed','simple','ready',7,null,null,null,null,'{}')", [connection]);
      await db.query("insert into public.infrastructure_connection_secrets(connection_id,user_id,encrypted_bundle,key_version) values($1,'owner','sealed-project-fixture',2)", [connection]);
      await db.query("insert into public.infrastructure_capacity_orders(id,user_id,connection_id,active_connection_id,connection_revision,status,server_name,provider_labels,quote_snapshot,quote_fingerprint_sha256,quote_expires_at,idempotency_key,encrypted_bootstrap_bundle,bootstrap_key_version,bootstrap_public_key,bootstrap_public_key_fingerprint,ssh_key_post_attempted_at,provider_ssh_key_status,provider_ssh_key_id) values($1,'owner',$2,$2,7,'creating',$3,'{}','{}',$4,now()+interval '5 minutes',$5,'sealed-bootstrap-fixture',2,$6,$7,now(),'accepted','77')",
        [order, connection, serverName, quote, capacityKey, publicKey, fingerprint]);
      await db.query("insert into public.infrastructure_first_boot_enrollments(order_id,attempt_id,user_id,connection_id,connection_revision,quote_fingerprint_sha256,capacity_idempotency_key,recipe_version,phase,issued_at,expires_at,verifier_sha256,encrypted_token) values($1,$2,'owner',$3,7,$4,$5,'2026.08.27.1','staged',now()-interval '16 minutes',now()-interval '1 minute',repeat('b',64),repeat('sealed-fixture-',10))",
        [order, attempt, connection, quote, capacityKey]);
      await db.query("update public.infrastructure_capacity_orders set status='created_off',server_post_attempted_at=now(),provider_server_status='accepted',provider_resource_id='42',provider_action_id='500',provider_action_command='create_server',provider_action_status='success',provider_next_actions='[]',observed_server_status='off',provider_observed_at=now(),provider_creation_receipt=$1 where id=$2", [receipt, order]);
      await db.exec("update public.infrastructure_first_boot_enrollments set phase='awaiting_identity',provider_server_id='42'");
      await db.query("update public.infrastructure_first_boot_enrollments set phase='enrolled',encrypted_token=null,host_public_key=$1,host_fingerprint_sha256=$2,provider_observed_at=issued_at+interval '1 minute',enrolled_at=issued_at+interval '1 minute'", [publicKey, fingerprint]);
      await db.query("insert into public.infrastructure_first_boot_operations(order_id,attempt_id,user_id,connection_id,connection_revision,quote_fingerprint_sha256,provider_server_id,firewall_post_attempted_at,firewall_receipt,firewall_verified_at,power_on_post_attempted_at,power_on_action) values($1,$2,'owner',$3,7,$4,'42',now()-interval '15 minutes',$5,now()-interval '15 minutes',now()-interval '15 minutes',$6)", [order, attempt, connection, quote, firewall, power]);
      if (publish) await publishTarget();
    }
    async function publishTarget(changes = {}) {
      const a = { id: target, user: "owner", connection, revision: 7, order, server: "42", caps, ...changes };
      return db.query("insert into public.deployment_targets(id,user_id,connection_id,evidence_connection_revision,external_id,display_name,status,capacity,capabilities,supported_isolation_drivers,isolation_class,provider_capacity_order_id) values($1,$2,$3,$4,$5,'Computer','ready','{}',$6,array['provider-vm'],'provider-vm',$7)",
        [a.id, a.user, a.connection, a.revision, a.server, a.caps, a.order]);
    }
    async function reserve(changes = {}) {
      const a = { id: agent, user: "owner", connection, revision: 7, target, order, attempt, server: "42", op, type:"codex",profile:null, ...changes };
      return db.query(`insert into public.hivra_agents(id,user_id,type,name,cpu,ram,status,deployment_mode,proxmox_host,
        desired_state,operation_id,operation_kind,operation_started_at,allocation_operation_id,
        infrastructure_connection_id,deployment_target_id,infrastructure_connection_revision,
        infrastructure_binding_token_hash,infrastructure_binding_token_enforced,
        computer_substrate,provider_capacity_order_id,provider_enrollment_attempt_id,provider_server_id,computer_profile)
        values($1,$2,$10,'Test computer',2,4,'provisioning','self-managed','__hivra_self_managed_no_ambient_authority__',
        'running',$3,'provision',clock_timestamp(),$3,$4,$5,$6,repeat('d',64),true,'provider-vm',$7,$8,$9,$11)`,
      [a.id, a.user, a.op, a.connection, a.target, a.revision, a.order, a.attempt, a.server,a.type,a.profile]);
    }
    const retire = (changes = {}) => {
      const a = { user: "owner", connection, revision: 7, target, order, server: "42", agent: null, op: null, ...changes };
      return value("select public.retire_hivra_provider_target($1,$2,$3,$4,$5,$6,$7,$8) as result",
        [a.user, a.connection, a.revision, a.target, a.order, a.server, a.agent, a.op]);
    };
    const cleanup = () => value("select public.claim_hetzner_cleanup_with_firewall('owner',$1,7,$2,$3,$4,$5,$6,$7) as result", [connection, order, capacityKey, other, "e".repeat(64), serverName, firewall]);
    const finish = (operation = op) => value("select public.complete_hivra_agent_delete('owner',$1,$2) as result", [agent, operation]);
    const boot = () => value("select public.claim_hetzner_enrolled_guest_operation('owner',$1,7,$2,$3,$4,'42') as result", [connection, order, attempt, quote]);
    const deleteRequest = (operation = other) => value("select public.request_hivra_agent_delete('owner',$1,$2) as result", [agent, operation]);
    const release = () => value("select public.release_hivra_agent_operation('owner',$1,$2,null,false) as result", [agent, op]);
    const observe = absent => value("select public.record_hetzner_cleanup_observation('owner',$1,7,$2,$3,$4,null) as result", [connection, order, other, absent]);
    const allAbsent = { server: true, ipv4: true, ipv6: true, sshKey: true, firewall: true };
    if (process.argv.includes("--desktop-only")) {
      await require("./provider-desktop-lifecycle-sql-fixture.cjs")({db,reset,publishTarget,reserve,caps,
        agent,op,other,connection,order,attempt,quote,value,readAgent,rejected});
      return;
    }

    // Preparation publishes under the same setup lease, never from a later
    // unleased callback. Its target is visible but cannot reserve an agent.
    power.status = "running"; // Original POST accepted; enrollment beat the poll.
    await reset({ publish: false });
    power.status = "success"; // Fresh provider GET, not a replacement power POST.
    const preparationLease = (await boot()).record.lease_id;
    const observed = new Date();
    // Feed the actual discovery parser into the actual SQL publication gate.
    // A handwritten digest here concealed the incompatible identity contracts.
    const preparationSnapshot = parseProviderGuestDiscoveryOutput({
      discoveryId: preparationLease, connectionId: connection, connectionRevision: 7,
      capacityOrderId: order, enrollmentAttemptId: attempt, providerServerId: "42",
      normalizedHostFingerprint: fingerprint, observedAt: observed,
      output: guestDiscoveryOutput(),
    });
    const preparationReceipt = { version: 1, state: "bundle_installed", provisionerVersion: "2026.08.28.1",
      bundleSha256: "b".repeat(64), scopeSha256: createHash("sha256").update(JSON.stringify([
        "hivra/provider-bundle/v1", "owner", connection, 7, order, attempt, quote, "2026.08.27.1", "42",
      ])).digest("hex") };
    const prepare = (changes = {}) => {
      const a = { user: "owner", connection, revision: 7, order, attempt, quote, server: "42", lease: preparationLease,
        snapshot: preparationSnapshot, receipt: preparationReceipt, power, ...changes };
      return value("select public.publish_prepared_provider_computer($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as result",
        [a.user,a.connection,a.revision,a.order,a.attempt,a.quote,a.server,a.lease,a.snapshot,a.receipt,a.power]);
    };
    for (const changes of [{ user: "foreign" }, { revision: 8 }, { order: other }, { attempt: other }, { quote: "f".repeat(64) },
      { server: "43" }, { lease: other }, { lease: null }, { power: { ...power, id: 999 } },
      { power: { ...power, status: "running" } }, { power: { ...power, resources: [{ id: 43, type: "server" }] } },
      { snapshot: { ...preparationSnapshot, hostIdentityDigest: "f".repeat(64) } },
      { snapshot: { ...preparationSnapshot, discoveryId: other } },
      { snapshot: { ...preparationSnapshot, observedAt: new Date(observed.getTime()-31000).toISOString() } },
      { receipt: { ...preparationReceipt, scopeSha256: "f".repeat(64) } },
      { receipt: { ...preparationReceipt, state: "running" } },
      { receipt: { ...preparationReceipt, credential: "must-not-store" } }]) assert.equal(await prepare(changes), null);
    for (const invalid of [null, "2", 0, -1, 1.5, 9007199254740992]) {
      const snapshot = structuredClone(preparationSnapshot);
      snapshot.host.capacity.cpu.logicalCores = invalid;
      assert.equal(await prepare({ snapshot }), null);
    }
    for (const change of ["container", "architecture", "os", "missing_capacity", "impossible_capacity"]) {
      const snapshot = structuredClone(preparationSnapshot);
      if (change === "container") snapshot.host.environment.virtualization = "container";
      if (change === "architecture") snapshot.host.kernel.architecture = "arm64";
      if (change === "os") snapshot.host.os.versionId = "24.04";
      if (change === "missing_capacity") delete snapshot.host.capacity.memoryBytes;
      if (change === "impossible_capacity") snapshot.host.capacity.memoryBytes.available = 5000000000;
      assert.equal(await prepare({ snapshot }), null);
    }
    const prepared = await prepare();
    assert.ok(prepared, "actual provider discovery must satisfy the enrolled-key publication fence");
    assert.deepEqual(await value("select power_on_action as result from public.infrastructure_first_boot_operations where order_id=$1", [order]), power);
    assert.equal(prepared.status, "unavailable");
    assert.equal(prepared.capabilities.launchReady, false);
    assert.equal(prepared.capabilities.provisioner.ready, true);
    assert.equal(prepared.capabilities.runtimeCompatibility, null);
    assert.equal(prepared.lastErrorCode, "PROVIDER_ADAPTER_UNAVAILABLE");
    assert.equal((await prepare()).id, prepared.id);
    assert.equal(await value("select count(*)::int as result from public.deployment_targets"), 1);
    await rejected(() => reserve({ target: prepared.id }));
    const admit = (changes = {}) => {
      const a = { user: "owner", connection, revision: 7, order, attempt, server: "42", lease: preparationLease,
        target: prepared.id, receipt: preparationReceipt, ...changes };
      return value("select public.admit_prepared_provider_computer($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
        [a.user,a.connection,a.revision,a.order,a.attempt,a.server,a.lease,a.target,a.receipt]);
    };
    for (const changes of [{ user: "foreign" }, { connection: other }, { revision: 8 }, { order: other },
      { attempt: other }, { server: "43" }, { lease: other }, { lease: null }, { target: other },
      { receipt: { ...preparationReceipt, bundleSha256: "f".repeat(64) } },
      { receipt: { ...preparationReceipt, extra: true } }]) assert.equal(await admit(changes), false);
    assert.equal(await admit(), true);
    assert.equal(await admit(), true);
    assert.equal(await value("select status as result from public.deployment_targets where id=$1", [prepared.id]), "ready");
    assert.equal(await value("select capabilities->'launchReady' as result from public.deployment_targets where id=$1", [prepared.id]), true);
    await rejected(() => reserve({ target: prepared.id })); // Setup lease still owns it.
    assert.equal(await value("select public.release_hetzner_first_boot_operation('owner',$1,7,$2,$3,$4,'42',$5) as result", [connection,order,attempt,quote,preparationLease]), true);
    assert.equal(await prepare(), null); // The delayed publisher cannot renew authority.
    assert.equal(await admit(), false);
    await reserve({ target: prepared.id });
    assert.equal((await readAgent()).deployment_target_id, prepared.id);
    const bindDirect = (user,address,operation=op) => value(
      "select public.bind_hivra_provider_direct_access($1,$2,$3,$4) as result", [user,agent,operation,address]);
    for (const address of [null, "203.0.113.11", " 203.0.113.10 "]) {
      assert.equal(await bindDirect("owner",address), false);
    }
    assert.equal(await bindDirect("foreign","203.0.113.10"), false);
    assert.equal(await bindDirect("owner","127.0.0.1"), false);
    assert.equal(await bindDirect("owner","203.0.113.10"), true);
    assert.equal(await bindDirect("owner","203.0.113.10"), true);
    assert.equal(await bindDirect("owner","203.0.113.11"), false);
    assert.deepEqual((await db.query("select chat_url,ip,cf_tunnel_id,cf_hostname from public.hivra_agents where id=$1", [agent])).rows[0], {
      chat_url: "https://203-0-113-10.sslip.io", ip: "203.0.113.10", cf_tunnel_id: null, cf_hostname: null,
    });
    assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result",
      ["public.publish_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,text,uuid,jsonb,jsonb,jsonb)"]), { anon: false, auth: false, service: true });
    assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result",
      ["public.admit_prepared_provider_computer(text,uuid,bigint,uuid,uuid,text,uuid,uuid,jsonb)"]), { anon: false, auth: false, service: true });
    assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result",
      ["public.bind_hivra_provider_direct_access(text,uuid,uuid,text)"]), { anon: false, auth: false, service: true });
    console.log("PASS provider preparation SQL: same-lease publication and separate admission, exact scope, fresh capacity, replay identity, setup/launch exclusion and private grants");

    const { PORTABLE_HIVRA_PROVISIONER_VERSION } = require("../src/lib/infrastructure/portable-provisioner-contract.ts");
    const recentReleases = ["2026.09.03.1", "2026.09.03.2", "2026.09.04.1", "2026.09.04.2", "2026.09.04.3", "2026.09.04.4", "2026.09.05.1", PORTABLE_HIVRA_PROVISIONER_VERSION];
    // New fixtures must pass the real publication path. Never rewrite a
    // published target's immutable bundle identity to simulate an upgrade.
    for (const version of [...recentReleases, null, "2099.01.01.1", "2026.09.02.8", "2026.09.02.7", "2026.09.02.6", "2026.09.02.5", "2026.09.02.4", "2026.09.02.3", "2026.09.02.2", "2026.09.02.1", "2026.09.01.9", "2026.09.01.8", "2026.09.01.7", "2026.09.01.6", "2026.09.01.5", "2026.09.01.4", "2026.09.01.3", "2026.09.01.2", "2026.09.01.1", "2026.08.31.4", "2026.08.31.3", "2026.08.31.2", "2026.08.31.1", "2026.08.30.2", "2026.08.30.1", "2026.08.29.5", "2026.08.29.4", "2026.08.29.3", "2026.08.29.2", "2026.08.29.1", "2026.08.28.4", "2026.08.28.3", "2026.08.28.2", "2026.08.28.1"]) {
      await reset({ publish: false });
      const lease = (await boot()).record.lease_id;
      const checkedAt = Date.now();
      const exactReceipt = { ...preparationReceipt, provisionerVersion: version };
      const snapshot = { ...preparationSnapshot, discoveryId: lease,
        observedAt: new Date(checkedAt).toISOString(), expiresAt: new Date(checkedAt + 900000).toISOString() };
      const published = await prepare({ lease, snapshot, receipt: exactReceipt });
      if (version === null) { assert.equal(published, null); continue; }
      assert.ok(published);
      const current = { lease, target: published.id, receipt: exactReceipt };
      const shouldAdmit = [...recentReleases, "2026.09.02.8", "2026.08.28.1", "2026.08.28.2", "2026.08.28.3", "2026.08.28.4", "2026.08.29.1", "2026.08.29.2", "2026.08.29.3", "2026.08.29.4", "2026.08.29.5", "2026.08.30.1", "2026.08.30.2", "2026.08.31.1", "2026.08.31.4", "2026.08.31.3", "2026.08.31.2", "2026.09.01.1", "2026.09.01.2", "2026.09.01.3", "2026.09.01.4", "2026.09.01.5", "2026.09.01.6", "2026.09.01.7", "2026.09.01.8", "2026.09.01.9", "2026.09.02.1", "2026.09.02.2", "2026.09.02.3", "2026.09.02.4", "2026.09.02.7", "2026.09.02.6", "2026.09.02.5"].includes(version);
      assert.equal(await admit(current), shouldAdmit, `provider admission mismatch for ${String(version)}`);
      if ([...recentReleases, "2026.09.02.8", "2026.08.31.2", "2026.08.31.3", "2026.08.31.4", "2026.09.01.1", "2026.09.01.2", "2026.09.01.3", "2026.09.01.4", "2026.09.01.5", "2026.09.01.6", "2026.09.01.7", "2026.09.01.8", "2026.09.01.9", "2026.09.02.1", "2026.09.02.2", "2026.09.02.3", "2026.09.02.4", "2026.09.02.7", "2026.09.02.6", "2026.09.02.5"].includes(version)) {
        assert.equal(await admit({ ...current, receipt: preparationReceipt }), false);
        assert.equal(await admit({ ...current, user: "foreign" }), false);
        assert.equal(await admit({ ...current, lease: other }), false);
      }
    }
    console.log(`PASS provider version SQL: .28.1 through ${PORTABLE_HIVRA_PROVISIONER_VERSION} exact admission, unknown/null rejection, receipt and owner/lease fences`);

    const expireUnstarted = (user = "owner", operation = op) => value(
      "select public.expire_unstarted_provider_agent($1,$2,$3) as result", [user,agent,operation]);
    await reset(); await reserve();
    assert.equal(await expireUnstarted(), false);
    await rejected(() => db.exec("update public.hivra_agents set llm_config='{\"provider\":\"venice\"}'"));
    await rejected(() => db.exec("update public.hivra_agents set llm_api_key_encrypted='fixture-key'"));
    const installExpiresIn = Number(await value("select extract(epoch from (provider_install_not_after-clock_timestamp()))*1000 as result from public.hivra_agents where id=$1", [agent]));
    assert.ok(installExpiresIn > 0 && installExpiresIn <= 45000);
    await new Promise(resolve => setTimeout(resolve, Math.ceil(installExpiresIn)+50));
    assert.equal(await expireUnstarted("foreign"), false);
    assert.equal(await expireUnstarted("owner", other), false);
    assert.equal(await expireUnstarted(), true);
    const expiredAgent = await readAgent();
    assert.equal(expiredAgent.status, "error"); assert.equal(expiredAgent.operation_id, null);
    assert.equal(expiredAgent.provider_capacity_order_id, order);
    assert.equal(expiredAgent.provider_install_identity, null);
    assert.equal(await expireUnstarted(), false);
    assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result",
      ["public.expire_unstarted_provider_agent(text,uuid,uuid)"]), { anon: false, auth: false, service: true });

    // Guest execution uses this existing operation, never a new first-boot
    // lease. SQL fences premature release even from older application writers.
    const installIdentity = { version: 1, agentId: agent, operationId: op, bundle: {
      version: 1, state: "bundle_installed", provisionerVersion: caps.provisioner.version,
      bundleSha256: caps.provisioner.bundleSha256, scopeSha256: caps.provisioner.scopeSha256,
    } };
    const beginInstall = (identity = installIdentity, user = "owner", operation = op) => value(
      "select public.begin_hivra_provider_install($1,$2,$3,$4) as result", [user, agent, operation, identity]);
    const stoppedReceipt = { version: 1, identity: installIdentity, state: "cancelled", stopped: true };
    const recordStopped = (receipt = stoppedReceipt, user = "owner", operation = op) => value(
      "select public.record_hivra_provider_install_stopped($1,$2,$3,$4) as result", [user, agent, operation, receipt]);
    await reset(); await reserve();
    await db.exec("update public.deployment_targets set capabilities=jsonb_set(capabilities,'{launchReady}','false')");
    assert.deepEqual(await beginInstall(), { outcome: "rejected" });
    await reset(); await reserve();
    assert.deepEqual(await beginInstall(installIdentity, "foreign"), { outcome: "rejected" });
    assert.deepEqual(await beginInstall(installIdentity, "owner", other), { outcome: "rejected" });
    for (const identity of [null, {}, { ...installIdentity, extra: true }, { ...installIdentity, agentId: other },
      { ...installIdentity, version: 2, nativeCleanup: { profile: "deepseek-owned-service-v1", closureSha256: "f".repeat(64) } },
      { ...installIdentity, bundle: { ...installIdentity.bundle, scopeSha256: "f".repeat(64) } },
      { ...installIdentity, bundle: { ...installIdentity.bundle, provisionerVersion: "2026.08.27.4" } },
      { ...installIdentity, bundle: { ...installIdentity.bundle, unexpected: true } }]) {
      assert.deepEqual(await beginInstall(identity), { outcome: "rejected" });
    }
    assert.deepEqual(await beginInstall(), { outcome: "dispatch", dispatchBudgetMs: 30000 });
    assert.equal(await expireUnstarted(), false);
    const originalInstall = await readAgent();
    assert.deepEqual(originalInstall.provider_install_identity, installIdentity);
    assert.deepEqual(await beginInstall(), { outcome: "observe" }); // Lost reply cannot dispatch again.
    for (const sql of ["update public.hivra_agents set provider_install_identity=null,provider_install_dispatched_at=null",
      "update public.hivra_agents set provider_install_not_after=clock_timestamp()+interval '1 hour'",
      "update public.hivra_agents set provider_install_dispatched_at=clock_timestamp()",
      "update public.hivra_agents set operation_id=null,operation_kind=null,operation_started_at=null,operation_payload=null",
      "update public.hivra_agents set status='error'",
      "update public.hivra_agents set status='running'"]) await rejected(() => db.exec(sql));
    await rejected(() => release());
    assert.equal(await deleteRequest(), "pending");
    assert.deepEqual(await beginInstall(), { outcome: "observe" }); // Cancellation is observation-only.
    assert.equal(await retire({ agent, op }), false);
    assert.equal((await cleanup()).outcome, "target_in_use");
    for (const receipt of [null, {}, { ...stoppedReceipt, state: "running" }, { ...stoppedReceipt, stopped: false },
      { ...stoppedReceipt, stopped: "true" }, { ...stoppedReceipt, extra: true },
      { ...stoppedReceipt, identity: { ...installIdentity, operationId: other } }]) assert.equal(await recordStopped(receipt), false);
    assert.equal(await recordStopped(stoppedReceipt, "foreign"), false);
    assert.equal(await recordStopped(stoppedReceipt, "owner", other), false);
    assert.equal(await recordStopped(), true);
    const stopTime = (await readAgent()).provider_install_stopped_at;
    assert.equal(await recordStopped(), true);
    assert.deepEqual((await readAgent()).provider_install_stopped_at, stopTime);
    assert.equal(await recordStopped({ ...stoppedReceipt, state: "succeeded" }), false);
    await rejected(() => db.exec("update public.hivra_agents set provider_install_stopped_at=null,provider_install_outcome=null"));
    await rejected(() => db.exec("update public.hivra_agents set provider_install_outcome='succeeded'"));
    assert.equal(await release(), true); // Receipt does not release the operation itself.
    assert.equal(await deleteRequest(), "claimed");
    assert.equal(await retire({ agent, op: other }), true);
    assert.equal((await cleanup()).outcome, "claimed");
    assert.equal((await observe(allAbsent)).status, "deleted");
    assert.equal(await finish(other), true);
    assert.deepEqual((await readAgent()).provider_install_identity, installIdentity);
    assert.deepEqual((await readAgent()).provider_install_stopped_at, stopTime);

    // A recovered operation's timestamp is not a new installer start grant.
    await reset(); await reserve();
    const admissionDeadline = (await readAgent()).provider_install_not_after;
    await db.exec("update public.hivra_agents set operation_started_at=clock_timestamp()-interval '11 minutes'");
    const staleStartedAt = (await readAgent()).operation_started_at;
    assert.equal(await value("select public.claim_hivra_agent_operation_recovery('owner',$1,$2,$3,clock_timestamp()) as result", [agent, op, staleStartedAt]), true);
    assert.deepEqual((await readAgent()).provider_install_not_after, admissionDeadline);
    assert.deepEqual(await beginInstall(), { outcome: "rejected" });
    await reset(); await reserve();
    assert.deepEqual(await beginInstall(), { outcome: "dispatch", dispatchBudgetMs: 30000 });
    await db.exec("update public.hivra_agents set operation_started_at=clock_timestamp()-interval '11 minutes'");
    assert.equal(await value("select public.claim_hivra_agent_operation_recovery('owner',$1,$2,$3,clock_timestamp()) as result", [agent, op, (await readAgent()).operation_started_at]), true);
    assert.deepEqual(await beginInstall(), { outcome: "observe" });
    await rejected(() => release());
    assert.equal(await recordStopped({ ...stoppedReceipt, state: "succeeded" }), true);
    assert.equal((await readAgent()).status, "provisioning"); // Worker result is not readiness.
    assert.equal((await readAgent()).operation_id, op);

    for (const outcome of [null, "failed", "cancelled", "succeeded"]) {
      await reset(); await reserve();
      if (outcome !== null) {
        assert.equal((await beginInstall()).outcome, "dispatch");
        assert.equal(await recordStopped({ ...stoppedReceipt, state: outcome }), true);
      }
      assert.equal(await release(), true);
      if (outcome === "succeeded") {
        await db.exec("update public.hivra_agents set status='running'");
        assert.equal((await readAgent()).status, "running");
      } else {
        await rejected(() => db.exec("update public.hivra_agents set status='running'"));
      }
    }

    for (const name of ["begin_hivra_provider_install", "record_hivra_provider_install_stopped"]) {
      assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result", ["public." + name + "(text,uuid,uuid,jsonb)"]), { anon: false, auth: false, service: true });
    }
    console.log("PASS provider installer SQL: original-operation dispatch window, single grant, exact bundle, recovery fence, cancellation retention, stopped proof, immutable tombstone and private RPC grants");

    // Staged native identity comes from the actual typed server builder and
    // immutable release, not a second handwritten digest/profile contract.
    const { buildProviderNativeWorkerPlan } = require("../src/lib/infrastructure/provider-native-worker.ts");
    const { PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES } = require("../src/lib/infrastructure/portable-provisioner-contract.ts");
    const nativeIdentity = buildProviderNativeWorkerPlan({
      scope: { binding: { userId: "owner", connectionId: connection, connectionRevision: 7,
        orderId: order, attemptId: attempt, quoteFingerprint: quote, recipeVersion: "2026.08.27.1" }, providerServerId: "42" },
      agentId: agent, operationId: op, action: "start", journaledHostname: "native.example.test",
      assets: PORTABLE_HIVRA_PROVISIONER_BUNDLE_FILES.map(relativePath => ({ relativePath,
        content: fs.readFileSync(path.join(__dirname, "../provisioner", relativePath)) })),
      launch: { version: 2, agentKind: "deepseek-harness", computerSubstrate: "provider-vm", wantBrowser: false,
        modelKey: "", model: "", modelBaseUrl: "", publicOrigin: "https://native.example.test",
        tunnelToken: "fixture-native-tunnel", accessHostname: null },
    }, { bootId: other, boottimeMs: 0 }).identity;
    const historicalNativeIdentity = { ...nativeIdentity, bundle: { ...nativeIdentity.bundle,
      provisionerVersion: "2026.08.31.3",
      bundleSha256: "8f74ff4ce921d21c84784fdff6885f2ff60b1e83b9c1f3609a95422982bc16ec" },
      nativeCleanup: { ...nativeIdentity.nativeCleanup,
        closureSha256: "ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91" } };
    const nativeIdentityValid = identity => value(
      "select public.hivra_provider_native_identity_valid($1,$2,$3) as result", [identity, agent, op]);
    assert.equal(await nativeIdentityValid(nativeIdentity), true);
    assert.equal(await nativeIdentityValid(historicalNativeIdentity), true);
    for (const [provisionerVersion, bundleSha256] of [[memoryOvercommitRelease.version, memoryOvercommitDigest],
      [hermesReconnectRelease.version, hermesReconnectDigest]]) {
      assert.equal(await nativeIdentityValid({ ...historicalNativeIdentity, bundle: { ...nativeIdentity.bundle,
        provisionerVersion, bundleSha256 } }), true);
      assert.equal(await nativeIdentityValid({ ...nativeIdentity, bundle: { ...nativeIdentity.bundle,
        bundleSha256 } }), false);
    }
    assert.equal(await nativeIdentityValid({ ...historicalNativeIdentity, bundle: { ...historicalNativeIdentity.bundle,
      bundleSha256: nativeIdentity.bundle.bundleSha256 } }), false);
    assert.equal(await nativeIdentityValid({ ...nativeIdentity, bundle: { ...nativeIdentity.bundle,
      bundleSha256: historicalNativeIdentity.bundle.bundleSha256 } }), false);
    const nativeAccess = { mode: "cloudflare-named", hostname: "native.example.test", tunnelId: other };
    const beginNative = (identity = nativeIdentity, access = nativeAccess) => value(
      "select public.begin_hivra_provider_native_install('owner',$1,$2,$3,$4) as result", [agent, op, identity, access]);
    async function nativeFixture(dispatch = true) {
      await reset({ publish: false });
      const provisioner = { configured: true, ready: true, version: nativeIdentity.bundle.provisionerVersion,
        bundleSha256: nativeIdentity.bundle.bundleSha256, scopeSha256: nativeIdentity.bundle.scopeSha256 };
      await publishTarget({ caps: { ...caps, provisioner } });
      await reserve();
      await db.query("update public.hivra_agents set type='deepseek-harness',cf_hostname=$1,cf_tunnel_id=$2", [nativeAccess.hostname, nativeAccess.tunnelId]);
      if (dispatch) assert.equal((await beginNative()).outcome, "dispatch");
    }
    const nativeReceipt = (outcome = "failed", state = "verified_stopped", bootId = other) => ({
      version: 2, identity: nativeIdentity, state: outcome, stopped: true,
      nativeCleanup: state === "pending" ? { state } : { state, bootId },
    });
    const nativeGrant = (identity = nativeIdentity, user = "owner", operation = op) => value(
      "select public.begin_hivra_provider_native_cleanup($1,$2,$3,$4) as result", [user, agent, operation, identity]);
    const nativeRecord = (grant, receipt = nativeReceipt(), user = "owner", operation = op) => value(
      "select public.record_hivra_provider_native_cleanup($1,$2,$3,$4,$5) as result", [user, agent, operation, grant.observationId, receipt]);
    const nativeJournal = () => value("select to_jsonb(j) as result from public.hivra_provider_native_cleanup j where agent_id=$1", [agent]);
    const completeNative = (ip = "203.0.113.10", chatUrl = "https://native.example.test") => value(
      "select public.complete_hivra_provider_native_running('owner',$1,$2,$3,$4,clock_timestamp()) as result", [agent, op, chatUrl, ip]);
    async function expireNativeGrant() {
      // Administrative fixture aging only, preserving table constraints. The
      // actual service role is explicitly denied these writes below. This
      // tests PostgreSQL clock_timestamp() expiry, not a substituted clock.
      await db.exec("update public.hivra_provider_native_cleanup set issued_at=issued_at-interval '31 seconds',expires_at=expires_at-interval '31 seconds',observed_at=observed_at-interval '31 seconds'");
    }

    await nativeFixture(false);
    assert.equal(await nativeGrant(), null); // Identity must be journaled first.
    await rejected(() => db.query("update public.hivra_agents set provider_install_identity=$1,provider_install_dispatched_at=clock_timestamp()", [
      { version: 1, agentId: agent, operationId: op, bundle: nativeIdentity.bundle },
    ]));
    await db.exec("update public.hivra_agents set type='codex'");
    assert.equal((await beginNative()).outcome, "rejected"); // v2 cannot dispatch on another runtime.
    await rejected(() => db.query("update public.hivra_agents set type='deepseek-harness',provider_install_identity=$1,provider_install_dispatched_at=clock_timestamp()", [nativeIdentity]));
    await nativeFixture(false);
    for (const changed of [{ ...nativeIdentity, nativeCleanup: { ...nativeIdentity.nativeCleanup, closureSha256: "f".repeat(64) } },
      { ...nativeIdentity, nativeCleanup: { ...nativeIdentity.nativeCleanup, profile: "unowned" } },
      { ...nativeIdentity, bundle: { ...nativeIdentity.bundle, provisionerVersion: "2026.08.31.2" } },
      { ...nativeIdentity, bundle: { ...nativeIdentity.bundle, bundleSha256: "f".repeat(64) } }]) {
      assert.equal((await beginNative(changed)).outcome, "rejected");
    }
    assert.equal((await beginInstall(nativeIdentity)).outcome, "rejected"); // Old RPC cannot bypass access admission.
    for (const access of [null, {}, { ...nativeAccess, hostname: "other.example.test" },
      { ...nativeAccess, tunnelId: connection }, { ...nativeAccess, mode: "direct-https", tunnelId: null }]) {
      assert.equal((await beginNative(nativeIdentity, access)).outcome, "rejected");
    }
    assert.equal((await beginNative()).outcome, "dispatch");
    assert.deepEqual((await readAgent()).provider_install_native_access, nativeAccess);
    assert.equal((await beginNative()).outcome, "observe");
    for (const sql of ["update public.hivra_agents set cf_hostname='changed.example.test'",
      `update public.hivra_agents set cf_tunnel_id='${connection}'`, "update public.hivra_agents set cf_tunnel_id=null,cf_hostname=null",
      "update public.hivra_agents set chat_url='https://changed.example.test'",
      "update public.hivra_agents set ip='203.0.113.11'",
      "update public.hivra_agents set chat_url='https://native.example.test',ip='203.0.113.10'",
      "update public.hivra_agents set provider_install_native_access=null",
      "update public.hivra_agents set provider_install_native_access=provider_install_native_access||'{\"hostname\":\"changed.example.test\"}'::jsonb"]) {
      await rejected(() => db.exec(sql));
    }
    // Only the atomic canonical readiness handoff may fill its URL and
    // provider-verified IP, not an arbitrary write during the held operation.
    assert.equal(await recordStopped(nativeReceipt("succeeded", "pending")), true);
    assert.equal(await value("select public.complete_hivra_agent_running('owner',$1,$2,'provision',null,null,null,clock_timestamp()) as result", [agent, op]), false);
    assert.equal(await value("select public.complete_hivra_agent_running('owner',$1,$2,'provision','https://native.example.test','203.0.113.10',null,clock_timestamp()) as result", [agent, op]), false);
    await rejected(() => db.exec("update public.hivra_agents set status='running',operation_id=null,operation_kind=null,operation_started_at=null,operation_payload=null"));
    await db.exec("update public.hivra_agents set api_token='native-sentinel'");
    assert.equal(await completeNative(null, null), false);
    assert.equal(await completeNative("203.0.113.10", "https://other.example.test"), false);
    assert.equal(await completeNative("203.0.113.11"), false);
    assert.equal(await completeNative(), true);
    assert.equal((await readAgent()).api_token, null);
    await nativeFixture(false);
    await db.exec("update public.hivra_agents set cf_hostname=null,cf_tunnel_id=null");
    assert.equal(await value("select public.bind_hivra_provider_direct_access('owner',$1,$2,'203.0.113.10') as result", [agent, op]), true);
    const directNative = { mode: "direct-https", hostname: "203-0-113-10.sslip.io", tunnelId: null };
    assert.equal((await beginNative(nativeIdentity, { ...directNative, hostname: "203-0-113-11.sslip.io" })).outcome, "rejected");
    assert.equal((await beginNative(nativeIdentity, directNative)).outcome, "dispatch");
    await rejected(() => db.exec("update public.hivra_agents set ip='203.0.113.11',chat_url='https://203-0-113-11.sslip.io'"));
    await rejected(() => db.query("update public.hivra_agents set cf_hostname='native.example.test',cf_tunnel_id=$1", [other]));
    for (const outcome of ["failed", "cancelled", "succeeded"]) {
      await nativeFixture();
      assert.equal(await nativeGrant(nativeIdentity, "foreign"), null);
      assert.equal(await nativeGrant(nativeIdentity, "owner", other), null);
      assert.equal(await nativeGrant({ ...nativeIdentity, operationId: other }), null);
      await rejected(() => db.exec("update public.hivra_agents set provider_install_stopped_at=clock_timestamp(),provider_install_outcome='succeeded',status='running',operation_id=null,operation_kind=null,operation_started_at=null,operation_payload=null"));
      assert.equal(await recordStopped(nativeReceipt(outcome, "pending")), true);
      const original = await readAgent();
      await rejected(() => release()); // Stopped installer alone never releases native authority.
      const grant = await nativeGrant();
      assert.equal(grant.budgetMs, 30000);
      await rejected(() => release()); // A cleanup grant is not a proof.
      const receipt = nativeReceipt(outcome);
      for (const invalid of [null, {}, nativeReceipt(outcome, "pending"), { ...receipt, nativeCleanup: { state: "verified_stopped" } },
        { ...receipt, nativeCleanup: { state: "verified_stopped", bootId: "not-a-uuid" } }, { ...receipt, stopped: false },
        { ...receipt, state: "running" }, { ...receipt, identity: { ...nativeIdentity, operationId: other } },
        { ...receipt, identity: { ...nativeIdentity, nativeCleanup: { ...nativeIdentity.nativeCleanup, profile: "unowned" } } }]) {
        assert.equal(await nativeRecord(grant, invalid), false);
      }
      assert.equal(await nativeRecord(grant, receipt, "foreign"), false);
      assert.equal(await nativeRecord(grant, receipt, "owner", other), false);
      assert.equal(await nativeRecord({ observationId: other }, receipt), false);
      assert.equal(await nativeRecord(grant, receipt), true);
      const observed = await nativeJournal();
      for (const state of ["error", "stopped"]) {
        await rejected(() => db.query("update public.hivra_agents set status=$1", [state]));
      }
      assert.equal((await readAgent()).status, "provisioning"); // Renewal remains reachable.
      assert.equal(await nativeRecord(grant, receipt), true);
      assert.deepEqual(await nativeJournal(), observed); // No timestamp/expiry refresh on lost ack.
      assert.equal(await nativeRecord(grant, nativeReceipt(outcome, "verified_stopped", connection)), false);
      assert.equal((await readAgent()).provider_install_outcome, outcome);
      assert.deepEqual((await readAgent()).provider_install_stopped_at, original.provider_install_stopped_at);
      assert.equal(await release(), true);
      await rejected(() => db.exec("update public.hivra_agents set type='codex'"));
      await rejected(() => db.exec("update public.hivra_agents set status='running'")); // No cached success after cancellation.
      assert.equal(await nativeRecord(grant, receipt), false); // Original operation was released.
    }

    await nativeFixture();
    assert.equal(await recordStopped(nativeReceipt("cancelled", "pending")), true);
    assert.equal(await nativeRecord(await nativeGrant(), nativeReceipt("cancelled", "not_started")), true);
    assert.equal(await release(), true);

    // Both serialization orders: readiness may win before a grant, but once
    // a grant exists (even expired/lost) readiness must never race a stop.
    await nativeFixture();
    assert.equal(await recordStopped(nativeReceipt("succeeded", "pending")), true);
    assert.equal(await completeNative(), true);
    assert.equal(await nativeGrant(), null);
    assert.equal((await readAgent()).status, "running");
    await nativeFixture();
    assert.equal(await recordStopped(nativeReceipt("succeeded", "pending")), true);
    const lostGrant = await nativeGrant();
    assert.equal(await completeNative(), false);
    await expireNativeGrant();
    assert.equal(await completeNative(), false);
    assert.equal(await nativeRecord(lostGrant, nativeReceipt("succeeded")), false);
    assert.equal(await deleteRequest(), "pending");
    await rejected(() => db.exec("update public.hivra_agents set desired_state='running',status='running',operation_id=null,operation_kind=null,operation_started_at=null,operation_payload=null"));
    await rejected(() => release());
    const replacementGrant = await nativeGrant();
    assert.notEqual(replacementGrant.observationId, lostGrant.observationId);
    assert.equal(await nativeRecord(lostGrant, nativeReceipt("succeeded")), false);
    assert.equal(await nativeRecord(replacementGrant, nativeReceipt("succeeded")), true);
    const supersedingGrant = await nativeGrant(); // Invalidates even a previously valid proof.
    await rejected(() => release());
    assert.equal(await nativeRecord(replacementGrant, nativeReceipt("succeeded")), false);
    assert.equal(await nativeRecord(supersedingGrant, nativeReceipt("succeeded")), true);
    await expireNativeGrant();
    await rejected(() => release());
    assert.equal(await nativeRecord(supersedingGrant, nativeReceipt("succeeded")), false);
    const finalGrant = await nativeGrant();
    assert.equal(await nativeRecord(finalGrant, nativeReceipt("succeeded")), true);
    assert.equal(await release(), true);
    assert.equal(await deleteRequest(), "claimed");
    assert.equal(await retire({ agent, op: other }), true);
    assert.equal((await cleanup()).outcome, "claimed");
    assert.equal((await observe(allAbsent)).status, "deleted");
    assert.equal(await finish(other), true); // Later whole-VM delete uses its own five-resource proof.

    for (const signature of ["begin_hivra_provider_native_install(text,uuid,uuid,jsonb,jsonb)",
      "begin_hivra_provider_install_bound(text,uuid,uuid,jsonb,jsonb)", "begin_hivra_provider_native_cleanup(text,uuid,uuid,jsonb)",
      "record_hivra_provider_native_cleanup(text,uuid,uuid,uuid,jsonb)",
      "complete_hivra_provider_native_running(text,uuid,uuid,text,text,timestamp with time zone)"]) {
      assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result", ["public." + signature]), { anon: false, auth: false, service: true });
    }
    await nativeFixture();
    assert.equal(await recordStopped(nativeReceipt("failed", "pending")), true);
    await db.exec("set role service_role");
    try {
      const serviceGrant = await nativeGrant();
      assert.equal(serviceGrant.budgetMs, 30000);
      assert.equal(await nativeRecord(serviceGrant), true);
      assert.equal(await release(), true);
      for (const sql of ["delete from public.hivra_provider_native_cleanup", "truncate public.hivra_provider_native_cleanup",
        "update public.hivra_provider_native_cleanup set receipt=null", "insert into public.hivra_provider_native_cleanup select * from public.hivra_provider_native_cleanup"]) {
        await assert.rejects(() => db.exec(sql), error => error.code === "42501");
      }
    } finally { await db.exec("reset role"); }
    console.log("PASS provider native SQL: exact v2 identity, bidirectional runtime binding, stopped-versus-cleaned fencing, expiring one-observation grants, immutable outcome, cancellation/readiness exclusion, direct writer denial and later selected-computer teardown");

    await require("./provider-native-store-sql-fixture.cjs")({ db, nativeFixture, nativeIdentity, nativeReceipt,
      nativeGrant, nativeJournal, recordStopped, readAgent, release });

    // Provider power shares the original agent lease and its immutable computer
    // binding. A provider ACPI acknowledgement alone is never actual readiness.
    const powerOp = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const bootBefore = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const bootAfter = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const powerAction = (kind, status = "running") => ({ id: 701,
      command: { start: "start_server", stop: "shutdown_server", restart: "reboot_server" }[kind],
      status, resources: [{ id: 42, type: "server" }] });
    async function powerFixture(status = "running") {
      await reset(); await reserve();
      assert.equal((await beginInstall()).outcome, "dispatch");
      assert.equal(await recordStopped({ ...stoppedReceipt, state: "succeeded" }), true);
      assert.equal(await value("select public.complete_hivra_agent_running('owner',$1,$2,'provision','https://fixture.example',null,null,clock_timestamp()) as result", [agent,op]), true);
      if (status === "stopped") await db.exec("update public.hivra_agents set status='stopped',desired_state='stopped'");
    }
    const claimPower = (kind = "restart", user = "owner", operation = powerOp) => value(
      "select public.claim_hivra_provider_power_operation($1,$2,$3,$4) as result", [user,agent,operation,kind]);
    const dispatchPower = (bootId = null, user = "owner", operation = powerOp) => value(
      "select public.begin_hivra_provider_power_dispatch($1,$2,$3,$4) as result", [user,agent,operation,bootId]);
    const recordPower = (action, user = "owner", operation = powerOp) => value(
      "select public.record_hivra_provider_power_action($1,$2,$3,$4) as result", [user,agent,operation,action]);
    const verifyPower = (changes = {}) => {
      const a = { user: "owner", operation: powerOp, at: new Date().toISOString(), status: "running", bootId: bootAfter, runtime: true, public: true, ...changes };
      return value("select public.verify_hivra_provider_power_result($1,$2,$3,$4,$5,$6,$7,$8) as result",
        [a.user,agent,a.operation,a.at,a.status,a.bootId,a.runtime,a.public]);
    };
    const completePower = (desired = "running", status = desired) => value(
      "select public.complete_hivra_agent_operation('owner',$1,$2,$3,$4,null,null) as result", [agent,powerOp,desired,status]);
    const releasePower = (markError = false) => value(
      "select public.release_hivra_agent_operation('owner',$1,$2,'fixture failure',$3) as result", [agent,powerOp,markError]);
    const cancelPower = (user = "owner", operation = powerOp) => value(
      "select public.cancel_hivra_provider_power_before_dispatch($1,$2,$3) as result", [user,agent,operation]);
    const readPower = () => value("select to_jsonb(p) as result from public.hivra_provider_power_operations p where agent_id=$1 and operation_id=$2", [agent,powerOp]);

    await reset(); await reserve();
    assert.equal(await claimPower(), false); // Original installation still owns it.
    await powerFixture();
    for (const kind of [null,"reset","poweroff","resize","delete"]) assert.equal(await claimPower(kind), false);
    assert.equal(await claimPower("start"), false);
    assert.equal(await claimPower("restart", "foreign"), false);
    assert.equal(await claimPower("restart", "owner", null), false);
    assert.equal(await value("select public.claim_hivra_agent_operation('owner',$1,$2,'restart','running',null) as result", [agent,powerOp]), false);
    assert.equal(await claimPower(), true);
    const powerOriginal = await readPower();
    assert.equal(await claimPower(), true); // Idempotent claim cannot renew grant.
    assert.deepEqual(await readPower(), powerOriginal);
    assert.equal(await claimPower("stop"), false);
    assert.equal(await claimPower("restart", "owner", other), false);
    assert.equal((await readAgent()).status, "provisioning");
    assert.equal((await readAgent()).operation_kind, "restart");
    for (const sql of ["delete from public.hivra_provider_power_operations",
      "update public.hivra_provider_power_operations set provider_server_id='43'",
      "update public.hivra_provider_power_operations set user_id='foreign'",
      "update public.hivra_provider_power_operations set operation_kind='stop'",
      "update public.hivra_provider_power_operations set dispatch_not_after=dispatch_not_after+interval '1 hour'",
      "update public.hivra_provider_power_operations set original_status='stopped'",
      "update public.hivra_agents set operation_started_at=clock_timestamp()",
      "update public.hivra_agents set cpu=4",
      "update public.hivra_agents set status='running'",
      "update public.hivra_agents set operation_id=null,operation_kind=null,operation_started_at=null,operation_payload=null"]) await rejected(() => db.exec(sql));
    await rejected(() => releasePower());
    await rejected(() => completePower());
    assert.equal(await recordPower(powerAction("restart")), false);
    assert.equal(await verifyPower(), false);
    assert.equal(await dispatchPower(), "rejected"); // Reboot needs prior boot identity.
    assert.equal(await dispatchPower(bootBefore, "foreign"), "rejected");
    assert.equal(await dispatchPower(bootBefore, "owner", other), "rejected");
    assert.equal(await dispatchPower(bootBefore), "dispatch");
    const intent = await readPower();
    assert.equal(await dispatchPower(bootAfter), "observe");
    assert.deepEqual(await readPower(), intent); // Lost reply never redispatches.
    assert.equal(await cancelPower(), false);
    for (const sql of ["update public.hivra_provider_power_operations set before_boot_id=null",
      "update public.hivra_provider_power_operations set dispatch_intent_at=null,before_boot_id=null",
      "update public.hivra_provider_power_operations set dispatch_intent_at=clock_timestamp()",
      "update public.hivra_provider_power_operations set cancelled_at=clock_timestamp()"]) await rejected(() => db.exec(sql));
    for (const action of [null, {}, { ...powerAction("restart"), id: "701" }, { ...powerAction("restart"), id: 1.5 },
      { ...powerAction("restart"), id: 9007199254740992 }, { ...powerAction("restart"), command: "reset_server" },
      { ...powerAction("restart"), resources: [] }, { ...powerAction("restart"), resources: [{ id: 43, type: "server" }] },
      { ...powerAction("restart"), resources: [{ id: 42, type: "server", extra: true }] },
      { ...powerAction("restart"), status: "unknown" }, { ...powerAction("restart"), progress: 100 }]) assert.equal(await recordPower(action), false);
    assert.equal(await recordPower(powerAction("restart"), "foreign"), false);
    assert.equal(await recordPower(powerAction("restart"), "owner", other), false);
    assert.equal(await recordPower(powerAction("restart")), true);
    assert.equal(await verifyPower(), false); // Still only a running request.
    await rejected(() => completePower());
    assert.equal(await recordPower({ ...powerAction("restart", "success"), id: 702 }), false);
    assert.equal(await recordPower(powerAction("restart", "success")), true);
    assert.equal(await recordPower(powerAction("restart", "success")), true);
    assert.equal(await recordPower(powerAction("restart")), false);
    assert.equal(await recordPower(powerAction("restart", "error")), false);
    await rejected(() => completePower()); // ACPI acknowledgement is not a reboot.
    for (const changes of [{ user: "foreign" }, { operation: other }, { at: null }, { at: new Date(Date.now()-31000).toISOString() },
      { at: new Date(Date.now()+10000).toISOString() }, { status: null }, { status: "off" }, { bootId: null },
      { bootId: bootBefore }, { runtime: false }, { runtime: null }, { public: false }, { public: null }]) assert.equal(await verifyPower(changes), false);
    assert.equal(await verifyPower(), true);
    assert.equal(await completePower(), true);
    assert.equal((await readAgent()).status, "running");
    assert.equal((await readAgent()).operation_id, null);
    assert.equal((await readPower()).verified_boot_id, bootAfter);
    assert.equal(await claimPower(), false); // Historical operation IDs cannot be reused.
    await rejected(() => db.exec("delete from public.hivra_provider_power_operations"));

    for (const kind of ["start", "stop"]) {
      await powerFixture(kind === "start" ? "stopped" : "running");
      assert.equal(await claimPower(kind), true);
      assert.equal(await dispatchPower(bootBefore), "rejected");
      assert.equal(await dispatchPower(), "dispatch");
      assert.equal(await recordPower(powerAction(kind, "success")), true);
      const desired = kind === "stop" ? "stopped" : "running";
      await rejected(() => completePower(desired));
      if (kind === "stop") {
        assert.equal(await verifyPower(), false); // Actual server must be off.
        assert.equal(await verifyPower({ status: "off", bootId: null }), false);
        assert.equal(await verifyPower({ status: "off", bootId: null, runtime: false, public: false }), true);
      } else {
        assert.equal(await verifyPower({ runtime: false }), false);
        assert.equal(await verifyPower(), true);
      }
      assert.equal(await completePower(desired), true);
      assert.equal((await readAgent()).status, desired);
    }

    for (const deleted of [false, true]) {
      await powerFixture(); assert.equal(await claimPower(), true);
      if (deleted) assert.equal(await deleteRequest(), "pending");
      assert.equal(await cancelPower("foreign"), false);
      assert.equal(await cancelPower("owner", other), false);
      assert.equal(await cancelPower(), true);
      assert.equal((await readAgent()).status, "running");
      assert.equal((await readAgent()).desired_state, deleted ? "deleted" : "running");
      assert.equal((await readAgent()).operation_id, null);
      assert.ok((await readPower()).cancelled_at);
      assert.equal(await dispatchPower(bootBefore), "rejected");
      assert.equal(await claimPower(), false);
    }
    for (const terminal of ["success", "error"]) {
      await powerFixture(); assert.equal(await claimPower(), true);
      assert.equal(await dispatchPower(bootBefore), "dispatch");
      assert.equal(await deleteRequest(), "pending");
      assert.equal((await cleanup()).outcome, "target_in_use");
      assert.equal(await dispatchPower(bootBefore), "observe");
      assert.equal(await cancelPower(), false);
      await rejected(() => releasePower());
      assert.equal(await recordPower(powerAction("restart")), true);
      await rejected(() => releasePower());
      assert.equal(await recordPower(powerAction("restart", terminal)), true);
      assert.equal(await verifyPower(), false); // Deletion wins over readiness.
      assert.equal(await completePower(), false);
      assert.equal(await releasePower(), true);
      assert.equal((await readAgent()).desired_state, "deleted");
      assert.equal(await deleteRequest(), "claimed");
      assert.equal(await retire({ agent, op: other }), true);
      assert.equal((await cleanup()).outcome, "claimed");
      assert.equal((await observe(allAbsent)).status, "deleted");
      assert.equal(await finish(other), true);
      assert.equal((await readPower()).action_receipt.status, terminal);
    }
    await powerFixture(); assert.equal(await claimPower(), true);
    assert.equal(await dispatchPower(bootBefore), "dispatch");
    assert.equal(await recordPower(powerAction("restart", "error")), true);
    assert.equal(await verifyPower(), false);
    assert.equal(await releasePower(true), true);
    assert.equal((await readAgent()).status, "error"); // No false restoration.
    assert.equal((await readAgent()).provider_server_id, "42");

    for (const signature of ["hivra_provider_power_action_valid(jsonb,text,text)", "guard_hivra_provider_power_journal()",
      "guard_hivra_provider_power_lifecycle()", "claim_hivra_provider_power_operation(text,uuid,uuid,text)",
      "begin_hivra_provider_power_dispatch(text,uuid,uuid,uuid)", "record_hivra_provider_power_action(text,uuid,uuid,jsonb)",
      "verify_hivra_provider_power_result(text,uuid,uuid,timestamptz,text,uuid,boolean,boolean)",
      "cancel_hivra_provider_power_before_dispatch(text,uuid,uuid)"]) {
      assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result",
        ["public."+signature]), { anon: false, auth: false, service: true });
    }
    assert.deepEqual(await value("select jsonb_build_object('anon',has_table_privilege('anon',$1,'select'),'auth',has_table_privilege('authenticated',$1,'select'),'service',has_table_privilege('service_role',$1,'select'),'delete',has_table_privilege('service_role',$1,'delete')) as result",
      ["public.hivra_provider_power_operations"]), { anon: false, auth: false, service: true, delete: false });
    const tablePrivileges = ["SELECT","INSERT","UPDATE","DELETE","TRUNCATE","REFERENCES","TRIGGER"];
    if (Number(await value("select current_setting('server_version_num')::int as result")) >= 170000) tablePrivileges.push("MAINTAIN");
    for (const privilege of tablePrivileges) {
      for (const role of ["anon","authenticated","service_role"]) {
        assert.equal(await value("select has_table_privilege($1,'public.hivra_provider_power_operations',$2) as result", [role,privilege]),
          role === "service_role" && ["SELECT","INSERT","UPDATE"].includes(privilege));
      }
    }
    // TRUNCATE bypasses row-delete triggers: test the actual service role, not
    // only the existence of a trigger or its apparent intended grant list.
    await db.exec("set role service_role");
    try {
      assert.equal(await value("select count(*)::int as result from public.hivra_provider_power_operations"),1);
      await assert.rejects(() => db.exec("delete from public.hivra_provider_power_operations"), error => error.code === "42501");
      await assert.rejects(() => db.exec("truncate public.hivra_provider_power_operations"), error => error.code === "42501");
    } finally { await db.exec("reset role"); }
    // Real clock, real guard: do not disable a trigger or rewrite the protected
    // deadline merely to simulate expiry. This one bounded wait is <46 seconds.
    await powerFixture(); assert.equal(await claimPower(), true);
    const expiresIn = Number(await value("select extract(epoch from (dispatch_not_after-clock_timestamp()))*1000 as result from public.hivra_provider_power_operations where agent_id=$1 and operation_id=$2", [agent,powerOp]));
    assert.ok(expiresIn > 0 && expiresIn <= 45000);
    await new Promise(resolve => setTimeout(resolve, Math.ceil(expiresIn)+50));
    assert.equal(await dispatchPower(bootBefore), "rejected");
    assert.equal(await claimPower(), true); // Replay does not reset its deadline.
    assert.equal(await dispatchPower(bootBefore), "rejected");
    assert.equal((await readPower()).dispatch_intent_at, null);
    assert.equal(await cancelPower(), true);
    console.log("PASS provider power SQL: atomic exclusive claim, single dispatch, exact terminal action, actual state and reboot proof, delete races, retained evidence and private grants");

    // A My cloud runtime update holds the same computer under its own kind,
    // from the owner's request until the poll observes the guest's outcome.
    await db.exec(migration("20261020120000_provider_runtime_update.sql"));
    const updateOp = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const claimUpdate = (user = "owner", operation = updateOp) => value(
      "select public.claim_hivra_provider_runtime_update($1,$2,$3) as result", [user, agent, operation]);
    const finishUpdate = (outcome, error = null, operation = updateOp, user = "owner") => value(
      "select public.finish_hivra_provider_runtime_update($1,$2,$3,$4,$5) as result", [user, agent, operation, outcome, error]);
    await reset(); await reserve();
    assert.equal(await claimUpdate(), false); // The installation still owns it.
    await powerFixture();
    assert.equal(await claimUpdate("foreign"), false);
    assert.equal(await claimUpdate("owner", null), false);
    assert.equal(await claimUpdate(), true);
    let updating = await readAgent();
    assert.deepEqual([updating.status, updating.operation_kind, updating.operation_id, updating.desired_state],
      ["provisioning", "runtime_update", updateOp, "running"]);
    assert.equal(await claimUpdate(), true); // A replay of the same update is not a new grant.
    assert.equal((await readAgent()).operation_started_at, updating.operation_started_at);
    assert.equal(await claimUpdate("owner", other), false); // One update at a time.
    assert.equal(await claimPower("restart"), false); // Power waits for it.
    for (const [outcome, error] of [["succeeded", "x"], ["failed", null], ["failed", ""], ["failed", "x".repeat(501)], ["done", null]]) {
      assert.equal(await finishUpdate(outcome, error), false);
    }
    assert.equal(await finishUpdate("succeeded", null, other), false);
    assert.equal(await finishUpdate("succeeded", null, updateOp, "foreign"), false);
    assert.equal(await finishUpdate("failed", "The connection service update didn't finish, so the previous version was put back. Try again."), true);
    updating = await readAgent();
    assert.deepEqual([updating.status, updating.operation_id, updating.operation_kind, updating.error],
      ["running", null, null, "The connection service update didn't finish, so the previous version was put back. Try again."]);
    assert.equal(await finishUpdate("succeeded"), false); // Settled once.
    assert.equal(await claimUpdate(), true);
    assert.equal(await finishUpdate("succeeded"), true);
    assert.deepEqual([(await readAgent()).status, (await readAgent()).error], ["running", null]);
    // Only installed agents whose runtime probe is not bound to their install
    // release (a desktop or DeepSeek row cannot change type to test it here).
    assert.ok((await value("select pg_get_functiondef('public.claim_hivra_provider_runtime_update(text,uuid,uuid)'::regprocedure) as result"))
      .includes("a.type not in ('claude-code','codex','aeon','openclaw','agent-zero')"));
    await powerFixture("stopped");
    assert.equal(await claimUpdate("owner", other), false); // Not while stopped.
    for (const signature of ["claim_hivra_provider_runtime_update(text,uuid,uuid)", "finish_hivra_provider_runtime_update(text,uuid,uuid,text,text)"]) {
      assert.deepEqual(await value("select jsonb_build_object('anon',has_function_privilege('anon',$1,'execute'),'auth',has_function_privilege('authenticated',$1,'execute'),'service',has_function_privilege('service_role',$1,'execute')) as result",
        ["public."+signature]), { anon: false, auth: false, service: true });
    }
    console.log("PASS provider runtime update SQL: installed-agent claim on the bound computer, replay without a new grant, one lease with power, exact settlement once, eligible types only and private grants");

    await reset();
    for (const change of [{ user: "foreign" }, { revision: 8 }, { connection: other }, { target: other }, { order: other }, { attempt: other }, { server: "43" }]) await rejected(() => reserve(change));
    await reserve();
    assert.equal((await readAgent()).provider_server_id, "42");
    assert.equal((await readAgent()).vmid, null);
    assert.equal(await value("select public.record_hetzner_cloud_inventory_failure('owner',$1,7,clock_timestamp(),'provider_unavailable') as result", [connection]), true);
    assert.equal(await value("select status as result from public.infrastructure_connections where id=$1", [connection]), "error");
    assert.equal(await value("select last_error_code as result from public.infrastructure_connections where id=$1", [connection]), "provider_unavailable");
    await rejected(() => db.exec("update public.infrastructure_connections set status='pending'"));
    await db.exec("update public.infrastructure_connections set status='ready',last_error_code=null");
    await rejected(() => reserve({ id: other }));
    for (const sql of ["delete from public.hivra_agents", "update public.hivra_agents set computer_substrate='proxmox-kvm',provider_capacity_order_id=null,provider_enrollment_attempt_id=null,provider_server_id=null",
      "update public.hivra_agents set provider_server_id='43'", "update public.hivra_agents set allocation_operation_id=null",
      "update public.hivra_agents set infrastructure_connection_id=null,deployment_target_id=null,infrastructure_connection_revision=null",
      "update public.hivra_agents set vmid=42", "update public.hivra_agents set status='deleted'",
      "update public.infrastructure_connections set revision=8", "delete from public.infrastructure_connections",
      "update public.infrastructure_connection_secrets set encrypted_bundle='rotated'",
      "update public.infrastructure_first_boot_enrollments set phase='revoked'",
      "delete from public.deployment_targets", "update public.deployment_targets set external_id='43'"]) await rejected(() => db.exec(sql));
    await rejected(() => boot());
    assert.equal((await cleanup()).outcome, "target_in_use");
    assert.equal(await retire(), false);
    assert.equal(await deleteRequest(), "pending");
    assert.equal((await readAgent()).operation_id, op); // Delete never steals installer ownership.
    assert.equal(await retire({ agent, op }), false); // Still an install operation.
    await rejected(() => finish()); // Null VMID is not absence of a provider computer.
    assert.equal((await readAgent()).status, "provisioning");
    assert.equal(await release(), true); // Models worker already stopped, not force-killed.
    assert.equal(await deleteRequest(), "claimed");
    for (const change of [{ user: "foreign" }, { revision: 8 }, { order: other }, { target: other }, { server: "43" }, { agent: other }, { op }]) {
      assert.equal(await retire({ agent, op: other, ...change }), false);
    }
    assert.equal(await retire({ agent, op: other }), true);
    const retired = await value("select provider_retired_at as result from public.deployment_targets where id=$1", [target]);
    assert.equal(await retire({ agent, op: other }), true);
    assert.deepEqual(await value("select provider_retired_at as result from public.deployment_targets where id=$1", [target]), retired);
    await rejected(() => db.exec("update public.deployment_targets set provider_retired_at=null,status='ready',capabilities=jsonb_set(capabilities,'{launchReady}','true')"));
    assert.equal((await cleanup()).outcome, "claimed");
    assert.equal((await cleanup()).outcome, "busy");
    await rejected(() => finish(other));
    assert.equal((await observe({ ...allAbsent, firewall: false })).status, "cleaning");
    await rejected(() => finish(other));
    assert.equal((await readAgent()).provider_capacity_order_id, order);
    assert.equal((await cleanup()).outcome, "claimed");
    assert.equal((await observe(allAbsent)).status, "deleted");
    assert.equal(await finish(other), true);
    const terminal = await readAgent();
    assert.equal(terminal.status, "deleted");
    for (const key of ["infrastructure_connection_id", "deployment_target_id", "infrastructure_connection_revision", "operation_id"]) assert.equal(terminal[key], null);
    assert.equal(terminal.provider_capacity_order_id, order); // Audit identity survives release.
    assert.equal(terminal.provider_server_id, "42");
    await rejected(() => db.exec("update public.hivra_agents set status='running'"));
    await rejected(() => reserve({ id: other }));
    await db.exec("delete from public.deployment_targets");
    assert.equal(await value("select public.delete_infrastructure_connection('owner',$1) as result", [connection]), "deleted");
    assert.equal((await readAgent()).provider_capacity_order_id, order);
    assert.equal(await value("select active_connection_id as result from public.infrastructure_capacity_orders where id=$1", [order]), null);

    // An unused prepared computer retires and cleans up through the same five-
    // resource lifecycle, without inventing an agent row merely to delete it.
    await reset();
    assert.equal(await retire(), true);
    await rejected(() => boot()); // Retirement wins even before an agent exists.
    await rejected(() => reserve());
    assert.equal((await cleanup()).outcome, "claimed");
    assert.equal((await observe(allAbsent)).status, "deleted");
    await db.exec("delete from public.deployment_targets");

    // Preparation wins the other serialization order: reservation must wait.
    await reset();
    assert.equal((await boot()).outcome, "claimed");
    await rejected(() => reserve());
    assert.equal(await retire(), false);

    await reset({ publish: false });
    for (const change of [{ server: "43" }, { user: "foreign" }, { revision: 8 }, { order: null },
      { caps: { ...caps, enrollmentAttemptId: other } }, { caps: { ...caps, hostIdentityDigest: "f".repeat(64) } }]) await rejected(() => publishTarget(change));
    assert.equal((await cleanup()).outcome, "claimed");
    await rejected(() => publishTarget());

    // Existing managed inserts remain compatible, including N-1 operation
    // normalization. Provider reservations cannot adopt their old rows.
    await db.query("insert into public.hivra_agents(id,user_id,type,name) values($1,'owner','codex','Managed')", [other]);
    assert.equal(await value("select computer_substrate as result from public.hivra_agents where id=$1", [other]), "proxmox-kvm");
    assert.equal(await value("select operation_kind as result from public.hivra_agents where id=$1", [other]), "provision");
    await rejected(() => db.query("update public.hivra_agents set computer_substrate='provider-vm',provider_capacity_order_id=$1,provider_enrollment_attempt_id=$2,provider_server_id='42' where id=$3", [order, attempt, other]));

    // Keep the existing bounded rollout's one-capacity-per-owner purchase
    // guard. Multi-computer purchase admission is a separate release gate.
    await reset();
    const secondOrder = "99999999-9999-4999-8999-999999999999";
    await assert.rejects(() => db.query("insert into public.infrastructure_capacity_orders select (jsonb_populate_record(null::public.infrastructure_capacity_orders,to_jsonb(o)||$1::jsonb)).* from public.infrastructure_capacity_orders o where id=$2",
      [{ id: secondOrder, server_name: "hivra-99999999999949998999", idempotency_key: other }, order]),
      error => error.code === "23505" && error.constraint === "infrastructure_capacity_orders_one_capacity_idx");

    // Original owner-host Proxmox lifecycle is still accepted by its unchanged
    // authority guard. Same VM number and provider server number are unrelated.
    await db.query("insert into public.infrastructure_connections(id,user_id,name,provider,operating_mode,setup_mode,status,revision,ssh_host,ssh_port,ssh_user,ssh_host_fingerprint_sha256,config) values($1,'owner','Home','proxmox','self-managed','advanced','ready',1,'203.0.113.20',22,'root',repeat('f',64),'{}')", [other]);
    await db.query("insert into public.deployment_targets(id,user_id,connection_id,evidence_connection_revision,external_id,display_name,status,capacity,capabilities,supported_isolation_drivers,isolation_class) values($1,'owner',$2,1,'pve-home','Home','ready','{}','{\"launchReady\":true}',array['proxmox-kvm'],'hardware-vm')", [op, other]);
    await db.query("insert into public.hivra_agents(id,user_id,type,name,status,deployment_mode,proxmox_host,vmid,infrastructure_connection_id,deployment_target_id,infrastructure_connection_revision,infrastructure_binding_token_enforced) values($1,'owner','codex','Home agent','running','self-managed','__hivra_self_managed_no_ambient_authority__',42,$2,$3,1,true)", [agent, other, op]);
    assert.equal(await value("select public.claim_hivra_agent_operation('owner',$1,$2,'restart','running',null) as result", [agent, capacityKey]), true);
    assert.equal(await value("select public.complete_hivra_agent_operation('owner',$1,$2,'running','running',null,null) as result", [agent, capacityKey]), true);
    const permissions = await value("select jsonb_build_object('anon',has_function_privilege('anon','public.retire_hivra_provider_target(text,uuid,bigint,uuid,uuid,text,uuid,uuid)','execute'),'auth',has_function_privilege('authenticated','public.retire_hivra_provider_target(text,uuid,bigint,uuid,uuid,text,uuid,uuid)','execute'),'service',has_function_privilege('service_role','public.retire_hivra_provider_target(text,uuid,bigint,uuid,uuid,text,uuid,uuid)','execute')) as result");
    assert.deepEqual(permissions, { anon: false, auth: false, service: true });
    console.log("PASS provider computer ownership SQL: exclusive reservation, immutable identity, shared preparation exclusion, delete intent, one-way retirement, five-resource absence, retained tombstones, and managed compatibility");
    await require("./provider-desktop-lifecycle-sql-fixture.cjs")({db,reset,publishTarget,reserve,caps,
      agent,op,other,connection,order,attempt,quote,value,readAgent,rejected});
  } finally { await db.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
