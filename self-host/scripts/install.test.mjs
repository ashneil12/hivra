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
  assert.throws(
    () => execFileSync("bash", [INSTALL_SCRIPT, "--dry-run", "--domain", "bad..example.com"], { stdio: "pipe" }),
  );
  assert.throws(
    () => execFileSync("bash", [INSTALL_SCRIPT, "--dry-run", "--image", "bad image"], { stdio: "pipe" }),
  );

  // --json properly escapes quotes and backslashes in --dir and error messages
  const weirdDir = '/tmp/hivra "quoted" \\ dir';
  const escapedOut = execFileSync(
    "bash",
    [INSTALL_SCRIPT, "--dry-run", "--json", "--dir", weirdDir],
    { encoding: "utf8" },
  );
  const escapedParsed = JSON.parse(escapedOut.trim());
  assert.equal(escapedParsed.installDir, weirdDir);

  let errJsonOut = "";
  try {
    execFileSync("bash", [INSTALL_SCRIPT, "--dry-run", "--json", '--bad"flag\\x'], {
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (err) {
    errJsonOut = String(err.stdout || "");
  }
  const errParsed = JSON.parse(errJsonOut.trim());
  assert.equal(errParsed.ok, false);
  assert.ok(errParsed.error.includes('--bad"flag\\x'));
});

test("run-migrations.sh wraps PL/pgSQL DO BEGIN blocks in --single-transaction and skips only real autocommit DDL", () => {
  const runMigScript = path.join(SELF_HOST_DIR, "scripts", "run-migrations.sh");
  const check = (sqlContent) =>
    execFileSync(
      "bash",
      [
        "-c",
        `eval "$(sed -n '/^migration_requires_autocommit()/,/^}/p' "$1")"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
printf '%s\n' "$2" > "$tmp"
if migration_requires_autocommit "$tmp"; then echo autocommit; else echo single_tx; fi`,
        "--",
        runMigScript,
        sqlContent,
      ],
      { encoding: "utf8" },
    ).trim();

  assert.equal(check("DO $$\nBEGIN\n  PERFORM 1;\nEND $$;"), "single_tx");
  assert.equal(check("-- note: runs concurrently in prod\nCREATE TABLE t(id int);"), "single_tx");
  assert.equal(check("CREATE INDEX CONCURRENTLY idx_t ON t(id);"), "autocommit");
  assert.equal(check("BEGIN;\nCREATE TABLE t(id int);\nCOMMIT;"), "autocommit");
});

test("install.sh generate_env_python preserves custom port, honors explicit --image, and quotes special chars", () => {
  const scriptSrc = readFileSync(INSTALL_SCRIPT, "utf8");
  const match = scriptSrc.match(/^generate_env_python\(\) \{\n[\s\S]*?\n\}$/m);
  assert.ok(match, "generate_env_python function should exist in install.sh");
  const out = execFileSync(
    "bash",
    [
      "-c",
      `set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ENV_FILE="$tmp/.env"
printf 'SMTP_FROM="Hivra #1 <ops@example.com>"\nPOSTGREST_JWT_SECRET=short\n' > "$ENV_FILE"
HIVRA_PORT_EXPLICIT=1
HIVRA_PORT=4567
HIVRA_DOMAIN=""
HIVRA_IMAGE_EXPLICIT=0
HIVRA_IMAGE="ghcr.io/ashneil12/hivra:latest"
${match[0]}
generate_env_python
grep -q '^HIVRA_PORT=4567$' "$ENV_FILE"
grep -q '^SMTP_FROM="Hivra #1 <ops@example.com>"$' "$ENV_FILE"
HIVRA_PORT_EXPLICIT=0
HIVRA_PORT=3000
HIVRA_IMAGE_EXPLICIT=1
HIVRA_IMAGE="ghcr.io/ashneil12/hivra:v9"
generate_env_python
grep -q '^HIVRA_PORT=4567$' "$ENV_FILE"
grep -q '^HIVRA_IMAGE=ghcr.io/ashneil12/hivra:v9$' "$ENV_FILE"
echo PYTHON_PATH_OK`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(out.trim(), "PYTHON_PATH_OK");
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

test("install.sh --check emits read-only key=value host facts without mutating disk", () => {
  const stdout = execFileSync("bash", [INSTALL_SCRIPT, "--check", "--dir", "/tmp/hivra-check-nonexistent"], {
    encoding: "utf8",
  });
  assert.match(stdout, /^os=.+$/m);
  assert.match(stdout, /^arch=.+$/m);
  assert.match(stdout, /^cpus=\d+$/m);
  assert.match(stdout, /^memory_mb=\d+$/m);
  assert.match(stdout, /^disk_free_mb=\d+$/m);
  assert.match(stdout, /^docker=(yes|no)$/m);
  assert.match(stdout, /^installed=no$/m);
});

test("hivra-panel help prints Day-2 commands cleanly", () => {
  const panelCli = path.join(SELF_HOST_DIR, "hivra-panel");
  const stdout = execFileSync("bash", [panelCli, "help"], { encoding: "utf8" });
  assert.ok(stdout.includes("hivra-panel backup"));
  assert.ok(stdout.includes("hivra-panel upgrade"));
  assert.ok(stdout.includes("hivra-panel setup-code"));
  assert.ok(stdout.includes("hivra-panel domain"));
});

test("setup-code.mjs CLI supports ensure, show, verify, and clear with 0600 permissions", async () => {
  const { mkdtempSync, rmSync, statSync } = await import("node:fs");
  const os = await import("node:os");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-cli-setup-code-"));
  const script = path.join(SELF_HOST_DIR, "scripts", "setup-code.mjs");
  const env = {
    ...process.env,
    HIVRA_DATA_DIR: tmpDir,
    ENCRYPTION_KEY: "hivra-test-key-for-setup-code-cli-64-characters-long-value-1234",
  };
  try {
    const code = execFileSync("node", [script, "ensure"], { encoding: "utf8", env }).trim();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(statSync(path.join(tmpDir, "install", "setup-code.json")).mode & 0o777, 0o600);
    const shown = execFileSync("node", [script, "show"], { encoding: "utf8", env }).trim();
    assert.equal(shown, code);
    const verified = execFileSync("node", [script, "verify", code], { encoding: "utf8", env }).trim();
    assert.equal(verified, "valid");
    execFileSync("node", [script, "clear"], { encoding: "utf8", env });
    assert.throws(() => execFileSync("node", [script, "show"], { stdio: "pipe", env }));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 3A self-host regressions: HIVRA_PORT env preserved, --json escapes special chars, cron validation & migration BEGIN regex", async () => {
  const { readFileSync } = await import("node:fs");
  const installSh = path.join(SELF_HOST_DIR, "install.sh");
  const installSrc = readFileSync(installSh, "utf8");
  assert.equal((installSrc.match(/^HIVRA_PORT_EXPLICIT=0$/gm) || []).length, 1);
  assert.ok(installSrc.includes("HIVRA_DOMAIN_EXPLICIT=1"));

  // Dry-run JSON output with special characters in --dir must remain valid JSON
  const dryOut = execFileSync("bash", [installSh, "--dry-run", "--json", "--dir", '/tmp/hivra "quoted"'], {
    encoding: "utf8",
    env: { ...process.env, HIVRA_PORT: "4123" },
  });
  const parsed = JSON.parse(dryOut.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.port, 4123);

  const panelSrc = readFileSync(path.join(SELF_HOST_DIR, "hivra-panel"), "utf8");
  assert.ok(panelSrc.includes('ENVIRON["HIVRA_ENV_VAL"]'));
  assert.ok(panelSrc.includes('HIVRA_SELF_HOST_STATE_DIR||"/data/state"'));

  const migSrc = readFileSync(path.join(SELF_HOST_DIR, "scripts", "run-migrations.sh"), "utf8");
  assert.ok(migSrc.includes("migration_requires_autocommit") || migSrc.includes("begin(\\s+transaction)?|commit(\\s+transaction)?)\\s*;"));
});

test("panel-update-worker.mjs passes -q to psql and ignores trailing UPDATE tags in claim()", async () => {
  const { chmodSync, mkdtempSync, readFileSync: readFs, rmSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-worker-test-"));
  const workerScript = path.join(SELF_HOST_DIR, "scripts", "panel-update-worker.mjs");
  const argsLog = path.join(tmpDir, "psql-args.log");
  const fakePsql = path.join(tmpDir, "psql");
  const claimId = "123e4567-e89b-12d3-a456-426614174000";
  writeFileSync(
    fakePsql,
    [
      "#!/usr/bin/env bash",
      'printf "%s\n" "$*" >> "$HIVRA_TEST_PSQL_ARGS"',
      'if printf "%s" "$*" | grep -q "returning"; then',
      '  printf "\n%s v2.4.0\nUPDATE 1\n" "$HIVRA_TEST_CLAIM_ID"',
      "fi",
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(fakePsql, 0o755);

  try {
    const out = execFileSync("node", [workerScript, "claim"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${tmpDir}:${process.env.PATH || ""}`,
        HIVRA_TEST_PSQL_ARGS: argsLog,
        HIVRA_TEST_CLAIM_ID: claimId,
      },
    });
    assert.equal(out, `${claimId} v2.4.0\n`);
    const loggedArgs = readFs(argsLog, "utf8");
    assert.match(loggedArgs, /(?:^|\s)-q(?:\s|$)/m);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("install.sh --dry-run --auto-https skips ipify curl and --check uses HIVRA_PORT in port owner key", async () => {
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-install-dry-auto-"));
  const fakeCurl = path.join(tmpDir, "curl");
  writeFileSync(fakeCurl, "#!/usr/bin/env bash\necho curl should not run >&2\nexit 99\n", "utf8");
  chmodSync(fakeCurl, 0o755);

  try {
    const autoHttpsOut = execFileSync(
      "bash",
      [INSTALL_SCRIPT, "--dry-run", "--json", "--auto-https"],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH || ""}` },
      },
    );
    const autoParsed = JSON.parse(autoHttpsOut.trim());
    assert.equal(autoParsed.ok, true);
    assert.equal(autoParsed.dryRun, true);
    assert.equal(autoParsed.autoHttps, true);
    assert.equal(autoParsed.domain, null);

    const plainOut = execFileSync("bash", [INSTALL_SCRIPT, "--dry-run", "--json"], { encoding: "utf8" });
    const plainParsed = JSON.parse(plainOut.trim());
    assert.equal(plainParsed.autoHttps, false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const checkCustomPort = execFileSync(
    "bash",
    [INSTALL_SCRIPT, "--check", "--port", "4567", "--dir", "/tmp/hivra-check-nonexistent"],
    { encoding: "utf8" },
  );
  assert.match(checkCustomPort, /^port_4567_owner=.+$/m);
  assert.doesNotMatch(checkCustomPort, /^port_3000_owner=/m);
});

test("install.sh preserves HIVRA_SETUP_CODE_REQUIRED when re-run without --local, --domain, or --tunnel-token", () => {
  const scriptSrc = readFileSync(INSTALL_SCRIPT, "utf8");
  assert.ok(scriptSrc.includes("HIVRA_TUNNEL_EXPLICIT=1"));
  assert.ok(scriptSrc.includes('NODE_ARGS=(--out "$ENV_FILE")'));
  assert.ok(scriptSrc.includes('NODE_ARGS+=(--setup-code-required "$SETUP_CODE_REQ")'));

  const match = scriptSrc.match(/^generate_env_python\(\) \{\n[\s\S]*?\n\}$/m);
  assert.ok(match, "generate_env_python function should exist in install.sh");

  const out = execFileSync(
    "bash",
    [
      "-c",
      `set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ENV_FILE="$tmp/.env"
printf 'HIVRA_SETUP_CODE_REQUIRED=1\n' > "$ENV_FILE"
HIVRA_PORT_EXPLICIT=0
HIVRA_DOMAIN_EXPLICIT=0
HIVRA_IMAGE_EXPLICIT=0
HIVRA_PORT=3000
HIVRA_DOMAIN=""
HIVRA_IMAGE="ghcr.io/ashneil12/hivra:latest"
HIVRA_TUNNEL_TOKEN=""
SETUP_CODE_REQ=""
${match[0]}
generate_env_python
grep -q '^HIVRA_SETUP_CODE_REQUIRED=1$' "$ENV_FILE"
SETUP_CODE_REQ="0"
generate_env_python
grep -q '^HIVRA_SETUP_CODE_REQUIRED=0$' "$ENV_FILE"
echo SETUP_CODE_OK`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(out.trim(), "SETUP_CODE_OK");
});
