import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SELF_HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_SCRIPT = path.join(SELF_HOST_DIR, "install.sh");
const COMPAT_SQL = path.join(SELF_HOST_DIR, "postgres", "00-supabase-compat.sql");

test("install.sh --dry-run --json emits structured plan without mutating disk", () => {
  const stdout = execFileSync(
    "bash",
    [INSTALL_SCRIPT, "--dry-run", "--json", "--port", "3456", "--dir", "/tmp/hivra-dry-run-test"],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.port, 3456);
  assert.equal(parsed.appUrl, "http://127.0.0.1:3456");
  assert.equal(parsed.domain, null);
  assert.equal(parsed.installDir, "/tmp/hivra-dry-run-test");
});

test("install.sh --dry-run --domain sets https appUrl and rejects invalid ports", () => {
  const stdout = execFileSync(
    "bash",
    [INSTALL_SCRIPT, "--dry-run", "--json", "--domain", "agents.example.com"],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.appUrl, "https://agents.example.com");
  assert.equal(parsed.domain, "agents.example.com");

  assert.throws(
    () => execFileSync("bash", [INSTALL_SCRIPT, "--dry-run", "--port", "99999"], { stdio: "pipe" }),
  );
  assert.throws(
    () => execFileSync("bash", [INSTALL_SCRIPT, "--unknown-flag"], { stdio: "pipe" }),
  );
});

test("00-supabase-compat.sql defines required Supabase compatibility roles and schemas", () => {
  const sql = readFileSync(COMPAT_SQL, "utf8");
  for (const required of [
    'create extension if not exists "pgcrypto"',
    "create role anon",
    "create role authenticated",
    "create role service_role",
    "create role authenticator",
    "create schema if not exists auth",
    "create or replace function auth.jwt()",
    "create or replace function auth.uid()",
    "create or replace function auth.role()",
    "create schema if not exists storage",
    "create table if not exists storage.buckets",
    "create table if not exists storage.objects",
    "create or replace function storage.foldername(",
    "create table if not exists supabase_migrations.schema_migrations",
  ]) {
    assert.ok(sql.includes(required), `Missing expected compat SQL statement: ${required}`);
  }
});

test("docker-compose.yml runs one-shot migrate before postgrest and hivra", () => {
  const compose = readFileSync(path.join(SELF_HOST_DIR, "docker-compose.yml"), "utf8");
  const composeBuild = readFileSync(path.join(SELF_HOST_DIR, "docker-compose.build.yml"), "utf8");
  assert.match(compose, /^  migrate:/m);
  assert.ok(compose.includes('entrypoint: ["/app/self-host/scripts/run-migrations.sh"]'));
  assert.ok(compose.includes("condition: service_completed_successfully"));
  assert.ok(compose.includes('HIVRA_SKIP_MIGRATIONS: "1"'));
  assert.match(composeBuild, /^  migrate:/m);
  assert.match(composeBuild, /^  hivra:/m);
});

test("install.sh passes bash syntax check", () => {
  execFileSync("bash", ["-n", INSTALL_SCRIPT], { stdio: "pipe" });
});
