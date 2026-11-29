import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

it("keeps the existing route private and unpermitted on repeated migration application", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table public.hivra_agents(id uuid primary key);
      create table public.proxmox_hosts(id text primary key);
    `);
    const old = readFileSync("supabase/migrations/20261113102000_hivra_wake_foundation.sql", "utf8");
    await db.exec(old.slice(old.indexOf("create table if not exists public.hivra_agent_ingress"), old.indexOf("-- 2. hivra_agent_channel_wake ---")));
    await db.exec(`
      insert into public.hivra_agents values ('11111111-1111-4111-8111-111111111111');
      insert into public.proxmox_hosts values ('pve-test');
      insert into public.hivra_agent_ingress(agent_id,vmid,host_id,mode,phase)
        values ('11111111-1111-4111-8111-111111111111',9301,'pve-test','host','cutover');
    `);
    const migration = readFileSync(
      "supabase/migrations/20261129070900_ingress_scoped_wake_ssh_session.sql", "utf8",
    );
    await db.exec(migration);
    await db.exec(migration);
    const slotReleaseMigration = readFileSync(
      "supabase/migrations/20261129074200_ingress_scoped_host_slot_release.sql", "utf8",
    );
    await db.exec(slotReleaseMigration);
    await db.exec(slotReleaseMigration);
    const query = "select wake_ssh_session_until, wake_ssh_session_generation from public.hivra_agent_ingress";
    const slotReleaseQuery = "select wake_host_slot_release_until, wake_host_slot_release_generation from public.hivra_agent_ingress";
    expect((await db.query(query)).rows).toEqual([{ wake_ssh_session_until: null, wake_ssh_session_generation: null }]);
    expect((await db.query(slotReleaseQuery)).rows).toEqual([{ wake_host_slot_release_until: null, wake_host_slot_release_generation: null }]);
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await expect(db.query(query)).rejects.toMatchObject({ code: "42501" });
      await expect(db.query(slotReleaseQuery)).rejects.toMatchObject({ code: "42501" });
      await db.exec("reset role");
    }
  } finally {
    await db.close();
  }
}, 30_000);
