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

test("run-migrations.sh wraps PL/pgSQL DO BEGIN blocks in --single-transaction and skips only real autocommit DDL", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const runMigSrc = readFileSync(path.join(SELF_HOST_DIR, "scripts", "run-migrations.sh"), "utf8");
  const fnMatch = runMigSrc.match(/^migration_requires_autocommit\(\) \{[\s\S]*?^\}/m);
  assert.ok(fnMatch, "migration_requires_autocommit should exist in run-migrations.sh");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-mig-ac-"));
  const check = (sqlContent) => {
    const sqlFile = path.join(tmpDir, "check.sql");
    writeFileSync(sqlFile, sqlContent + "\n", "utf8");
    return execFileSync("bash", ["-s", sqlFile], {
      input: `${fnMatch[0]}\nif migration_requires_autocommit "$1"; then echo autocommit; else echo single_tx; fi\n`,
      encoding: "utf8",
    }).trim();
  };
  try {

  assert.equal(check("DO $$\nBEGIN\n  PERFORM 1;\nEND $$;"), "single_tx");
  assert.equal(check("-- note: runs concurrently in prod\nCREATE TABLE t(id int);"), "single_tx");
  assert.equal(check("CREATE INDEX CONCURRENTLY idx_t ON t(id);"), "autocommit");
  assert.equal(check("BEGIN;\nCREATE TABLE t(id int);\nCOMMIT;"), "autocommit");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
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

test("Wave 8 self-host regressions: panel-update-worker -q, Caddy trusted_proxies, compat grants, docker-compose PGPASSWORD, multi-line CONCURRENTLY, and hivra-panel hardening", async () => {
  const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");

  // 1. panel-update-worker passes -q and handles multi-line output / invalid version
  const workerPath = path.join(SELF_HOST_DIR, "scripts", "panel-update-worker.mjs");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-wave8-sh-"));
  try {
    const fakeBin = path.join(tmpDir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    const psqlLog = path.join(tmpDir, "psql.log");
    const fakePsql = path.join(fakeBin, "psql");
    writeFileSync(
      fakePsql,
      `#!/usr/bin/env bash
printf '%s\n' "$*" >> "${psqlLog}"
if printf '%s' "$*" | grep -q "returning u.id::text"; then
  printf '11111111-1111-4111-8111-111111111111 v1.2.3\nUPDATE 1\n'
fi
`,
      "utf8",
    );
    chmodSync(fakePsql, 0o755);
    const claimed = execFileSync("node", [workerPath, "claim"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
    }).trim();
    assert.equal(claimed, "11111111-1111-4111-8111-111111111111 v1.2.3");
    assert.ok(readFileSync(psqlLog, "utf8").includes("-q"));

    // 2. Caddyfile trusts private_ranges for Cloudflare Tunnel X-Forwarded-Proto
    const caddy = readFileSync(path.join(SELF_HOST_DIR, "Caddyfile"), "utf8");
    assert.ok(caddy.includes("trusted_proxies static private_ranges"));

    // 3. 00-supabase-compat.sql guards blanket service_role grants and creates role postgres
    const compat = readFileSync(COMPAT_SQL, "utf8");
    assert.ok(compat.includes("create role postgres"));
    assert.ok(compat.includes("if not has_migrations then"));

    // 4. docker-compose.yml passes PGPASSWORD separately from PGRST_DB_URI
    const compose = readFileSync(path.join(SELF_HOST_DIR, "docker-compose.yml"), "utf8");
    assert.ok(compose.includes("PGRST_DB_URI: postgres://authenticator@postgres:5432/"));
    assert.ok(compose.includes("PGPASSWORD:"));

    // 5. run-migrations.sh detects multi-line CREATE INDEX CONCURRENTLY and uses advisory lock
    const migShSrc = readFileSync(path.join(SELF_HOST_DIR, "scripts", "run-migrations.sh"), "utf8");
    const migFn = migShSrc.match(/^migration_requires_autocommit\(\) \{[\s\S]*?^\}/m);
    assert.ok(migFn);
    const multiLineSql = path.join(tmpDir, "concurrent.sql");
    writeFileSync(multiLineSql, "CREATE INDEX\n  CONCURRENTLY idx_x ON t(id);\n", "utf8");
    const migOut = execFileSync("bash", ["-s", multiLineSql], {
      input: `${migFn[0]}\nif migration_requires_autocommit "$1"; then echo autocommit; else echo tx; fi\n`,
      encoding: "utf8",
    }).trim();
    assert.equal(migOut, "autocommit");
    assert.ok(migShSrc.includes("pg_advisory_xact_lock"));

    // 6. hivra-panel resolves custom --dir via symlink and ignores empty quoted HIVRA_DOMAIN=""
    const customDir = path.join(tmpDir, "custom-install");
    const binDir = path.join(tmpDir, "usr-bin");
    mkdirSync(customDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(customDir, "docker-compose.yml"), "services: {}\n");
    writeFileSync(path.join(customDir, "docker-compose.https.yml"), "services: {}\n");
    writeFileSync(path.join(customDir, ".env"), 'HIVRA_DOMAIN=""\n');
    const panelCopy = path.join(customDir, "hivra-panel");
    writeFileSync(panelCopy, readFileSync(path.join(SELF_HOST_DIR, "hivra-panel"), "utf8"));
    chmodSync(panelCopy, 0o755);
    const panelLink = path.join(binDir, "hivra-panel");
    symlinkSync(panelCopy, panelLink);
    const dockerLog = path.join(tmpDir, "docker.log");
    const fakeDocker = path.join(fakeBin, "docker");
    writeFileSync(fakeDocker, `#!/usr/bin/env bash\nprintf '%s\n' "$*" >> "${dockerLog}"\n`, "utf8");
    chmodSync(fakeDocker, 0o755);
    execFileSync(panelLink, ["status"], {
      encoding: "utf8",
      env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: path.join(tmpDir, "empty-home") },
    });
    const dlog = readFileSync(dockerLog, "utf8");
    assert.ok(dlog.includes(path.join(customDir, "docker-compose.yml")));
    assert.ok(!dlog.includes("docker-compose.https.yml"));

    // 7. install.sh --check reports unknown (not none) when ss hides root process name
    const fakeSs = path.join(fakeBin, "ss");
    writeFileSync(
      fakeSs,
      `#!/usr/bin/env bash
if [ "$1" = "-ltnH" ] && [ "$2" = "sport = :80" ]; then
  echo "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*"
fi
`,
      "utf8",
    );
    chmodSync(fakeSs, 0o755);
    const checkOut = execFileSync("bash", [INSTALL_SCRIPT, "--check", "--dir", path.join(tmpDir, "none")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
    });
    assert.match(checkOut, /^port_80_owner=unknown$/m);

    // 8. install.sh piped via stdin detects node even without SCRIPT_DIR
    const nodeOnlyBin = path.join(tmpDir, "node-only-bin");
    mkdirSync(nodeOnlyBin, { recursive: true });
    symlinkSync(process.execPath, path.join(nodeOnlyBin, "node"));
    for (const tool of ["bash", "uname", "dirname", "pwd", "tr", "sed", "awk", "grep", "cut", "head", "tail", "printf"]) {
      for (const base of ["/bin", "/usr/bin"]) {
        try {
          symlinkSync(path.join(base, tool), path.join(nodeOnlyBin, tool));
          break;
        } catch {}
      }
    }
    const pipedOut = execFileSync("bash", ["-s", "--", "--dry-run", "--json"], {
      input: readFileSync(INSTALL_SCRIPT, "utf8"),
      encoding: "utf8",
      env: { PATH: nodeOnlyBin, HOME: tmpDir },
    });
    assert.equal(JSON.parse(pipedOut.trim()).secretRuntime, "node");

    // 9. dashboard/scripts/hivra-self-host.mjs imports link from node:fs/promises
    const selfHostScript = readFileSync(path.join(SELF_HOST_DIR, "..", "dashboard", "scripts", "hivra-self-host.mjs"), "utf8");
    assert.match(selfHostScript, /import\s*\{[^}]*\blink\b[^}]*\}\s*from\s*"node:fs\/promises"/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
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
