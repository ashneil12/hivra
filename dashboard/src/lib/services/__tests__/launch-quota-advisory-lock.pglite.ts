/**
 * @jest-environment node
 */
import fs from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";

const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");
const LOCK_MIGRATION = "20261204081500_launch_quota_advisory_lock.sql";

let pg: PGlite;
jest.setTimeout(60_000);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;

    create table public.hermes_instances (
      id uuid primary key default gen_random_uuid(),
      user_id text not null,
      name text not null default 'agent',
      status text not null default 'provisioning',
      lifecycle_state text not null default 'provisioning',
      product_surface text not null default 'hermesos',
      deleted_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create table public.hermes_subscriptions (
      id uuid primary key default gen_random_uuid(),
      user_id text not null unique,
      plan text not null default 'operator',
      status text not null default 'active',
      instance_limit integer not null default 2,
      grace_period_ends_at timestamptz
    );

    create table public.workspace_cloud_subscriptions (
      user_id text primary key,
      plan text not null default 'ws_cloud_pro',
      status text not null default 'active',
      instance_limit integer not null default 1
    );

    create table public.hivra_agents (
      id uuid primary key default gen_random_uuid(),
      user_id text not null,
      deployment_mode text not null default 'hivra-managed',
      status text not null default 'running'
    );

    create table public.token_tier_qualifications (
      id uuid primary key default gen_random_uuid(),
      user_id text not null,
      tier text not null,
      currently_eligible boolean not null default false
    );
  `);

  const migrationSql = fs.readFileSync(path.join(MIGRATIONS, LOCK_MIGRATION), "utf8");
  await pg.exec(migrationSql);
  // Applying the migration a second time must be idempotent.
  await pg.exec(migrationSql);
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`
    delete from public.hermes_instances;
    delete from public.hermes_subscriptions;
    delete from public.workspace_cloud_subscriptions;
    delete from public.hivra_agents;
    delete from public.token_tier_qualifications;
  `);
});

describe("20261204081500_launch_quota_advisory_lock", () => {
  it("enforces hermes_subscriptions.instance_limit and excludes error/failed/deleted/archived rows", async () => {
    await pg.query(
      `insert into public.hermes_subscriptions (user_id, plan, status, instance_limit)
       values ('user_quota', 'operator', 'active', 2)`
    );

    // Non-active rows must not count against the active quota.
    await pg.exec(`
      insert into public.hermes_instances (user_id, name, status, lifecycle_state) values
        ('user_quota', 'errored', 'error', 'failed'),
        ('user_quota', 'failed-box', 'failed', 'failed'),
        ('user_quota', 'deleted-box', 'deleted', 'deleted'),
        ('user_quota', 'teardown-box', 'scheduled_for_deletion', 'active'),
        ('user_quota', 'archived-box', 'stopped', 'cold_archived'),
        ('user_quota', 'pending-del-box', 'stopped', 'pending_deletion');
      insert into public.hermes_instances (user_id, name, status, lifecycle_state, deleted_at)
      values ('user_quota', 'soft-deleted', 'running', 'active', now());
    `);

    // First two active inserts succeed.
    await pg.query(
      `insert into public.hermes_instances (user_id, name, status, lifecycle_state)
       values ('user_quota', 'box-1', 'provisioning', 'provisioning')`
    );
    await pg.query(
      `insert into public.hermes_instances (user_id, name, status, lifecycle_state)
       values ('user_quota', 'box-2', 'running', 'active')`
    );

    // Third active insert exceeds instance_limit = 2 and must be rejected.
    await expect(
      pg.query(
        `insert into public.hermes_instances (user_id, name, status, lifecycle_state)
         values ('user_quota', 'box-3', 'provisioning', 'provisioning')`
      )
    ).rejects.toThrow(/launch_quota_exceeded/i);
  });

  it("counts active hivra-managed hivra_agents toward hermesos quota", async () => {
    await pg.query(
      `insert into public.hermes_subscriptions (user_id, plan, status, instance_limit)
       values ('user_cross_lane', 'operator', 'active', 2)`
    );
    await pg.query(
      `insert into public.hivra_agents (user_id, deployment_mode, status)
       values ('user_cross_lane', 'hivra-managed', 'running'),
              ('user_cross_lane', 'hivra-managed', 'provisioning')`
    );

    await expect(
      pg.query(
        `insert into public.hermes_instances (user_id, name, status, lifecycle_state)
         values ('user_cross_lane', 'box-over', 'provisioning', 'provisioning')`
      )
    ).rejects.toThrow(/launch_quota_exceeded/i);
  });

  it("isolates workspace_cloud quota from hermesos quota", async () => {
    await pg.query(
      `insert into public.hermes_subscriptions (user_id, plan, status, instance_limit)
       values ('user_dual', 'free', 'active', 1)`
    );
    await pg.query(
      `insert into public.workspace_cloud_subscriptions (user_id, plan, status, instance_limit)
       values ('user_dual', 'ws_cloud_pro', 'active', 1)`
    );

    await pg.query(
      `insert into public.hermes_instances (user_id, name, product_surface, status, lifecycle_state)
       values ('user_dual', 'hermes-1', 'hermesos', 'running', 'active')`
    );
    await pg.query(
      `insert into public.hermes_instances (user_id, name, product_surface, status, lifecycle_state)
       values ('user_dual', 'ws-1', 'workspace_cloud', 'running', 'active')`
    );

    await expect(
      pg.query(
        `insert into public.hermes_instances (user_id, name, product_surface, status, lifecycle_state)
         values ('user_dual', 'ws-2', 'workspace_cloud', 'provisioning', 'provisioning')`
      )
    ).rejects.toThrow(/launch_quota_exceeded/i);
  });

  it("does not block users without a subscription row or free fallback rows with token-tier entitlement", async () => {
    // Admin/seed user with no subscription row is allowed.
    await pg.query(
      `insert into public.hermes_instances (user_id, name, status, lifecycle_state)
       values ('user_unsubscribed', 'seed-1', 'running', 'active'),
              ('user_unsubscribed', 'seed-2', 'running', 'active')`
    );

    // Free fallback row + active pro token-tier qualification allows > 1 instance.
    await pg.query(
      `insert into public.hermes_subscriptions (user_id, plan, status, instance_limit)
       values ('user_token_pro', 'free', 'active', 1)`
    );
    await pg.query(
      `insert into public.token_tier_qualifications (user_id, tier, currently_eligible)
       values ('user_token_pro', 'pro', true)`
    );
    await pg.query(
      `insert into public.hermes_instances (user_id, name, status, lifecycle_state)
       values ('user_token_pro', 'tok-1', 'running', 'active'),
              ('user_token_pro', 'tok-2', 'running', 'active')`
    );
  });

  it("revokes direct EXECUTE on the trigger function from public, anon, authenticated, and service_role", async () => {
    const acl = await pg.query<{
      anon_exec: boolean;
      auth_exec: boolean;
      service_exec: boolean;
      public_exec: boolean;
    }>(`
      select
        has_function_privilege('anon', 'public.enforce_hermes_instance_launch_quota()', 'EXECUTE') as anon_exec,
        has_function_privilege('authenticated', 'public.enforce_hermes_instance_launch_quota()', 'EXECUTE') as auth_exec,
        has_function_privilege('service_role', 'public.enforce_hermes_instance_launch_quota()', 'EXECUTE') as service_exec,
        has_function_privilege('public', 'public.enforce_hermes_instance_launch_quota()', 'EXECUTE') as public_exec
    `);

    expect(acl.rows[0]).toEqual({
      anon_exec: false,
      auth_exec: false,
      service_exec: false,
      public_exec: false,
    });
  });
});
