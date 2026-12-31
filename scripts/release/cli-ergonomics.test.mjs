import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  createHelpResolver,
  formatActionableError,
  parseIpv4CidrList,
  validateIpv4Cidr,
} from "../../services/hivra-cli/src/cli-ergonomics.mjs";
import { runCli as runUnifiedCli } from "../../services/hivra-cli/src/cli.mjs";
import { runCli as runSandboxCli } from "../../services/hivra-sandbox/src/cli.mjs";
import { stageHivraSuiteRepos } from "./stage-hivra-suite-repos.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("cli-ergonomics helper formats layered subcommand help, actionable errors, and strict IPv4 CIDR lists", () => {
  const resolver = createHelpResolver({
    bin: "demo-cli",
    rootHelp: {
      title: "demo-cli - Test CLI",
      usage: ["demo-cli run [--json]"],
      commands: [["run", "Run a job"]],
      examples: ["demo-cli run --json"],
    },
    subcommands: {
      run: {
        summary: "Run a job",
        usage: ["demo-cli run [--json]"],
        options: [["--json", "Output JSON"]],
        examples: ["demo-cli run --json"],
      },
    },
    aliases: { r: "run" },
  });

  assert.match(resolver.getRootHelp(), /Examples:/);
  assert.match(resolver.getSubcommandHelp("run"), /demo-cli run - Run a job/);
  assert.equal(resolver.getSubcommandHelp("r"), resolver.getSubcommandHelp("run"));
  assert.notEqual(resolver.getSubcommandHelp("run"), resolver.getRootHelp());
  assert.equal(resolver.getSubcommandHelp("unknown"), null);

  assert.match(formatActionableError("Missing --flag", "demo-cli run --json"), /Example: demo-cli run --json/);
  assert.equal(validateIpv4Cidr("192.168.1.0/24"), true);
  assert.equal(validateIpv4Cidr("10.0.0.0/0"), true);
  assert.equal(validateIpv4Cidr("10.0.0.0/32"), true);
  assert.equal(validateIpv4Cidr("256.0.0.0/24"), false);
  assert.equal(validateIpv4Cidr("192.168.1.0/33"), false);
  assert.equal(validateIpv4Cidr("01.0.0.0/24"), false);
  assert.equal(validateIpv4Cidr("not-a-cidr"), false);
  assert.deepEqual(parseIpv4CidrList("192.168.1.0/24, 10.0.0.0/8"), ["192.168.1.0/24", "10.0.0.0/8"]);
  assert.throws(
    () => parseIpv4CidrList("not-a-cidr", { example: "hivra-fleet subnet plan --existing 192.168.1.0/24 --json" }),
    /hivra-fleet subnet plan --existing 192\.168\.1\.0\/24 --json/,
  );
});

test("@hivra/cli layered SCOPED_HELP (+Examples:), strict unknown-flag exit 2, --dry-run/--yes on sandbox rm & computers delete", async () => {
  const requiredScoped = [
    "login", "cli", "uninstall", "doctor", "mcp", "agents", "fleet", "sync", "models", "secrets", "memory",
  ];
  let rootHelp = "";
  const rootRc = await runUnifiedCli(["--help"], { stdout: { write: (s) => { rootHelp += s; } }, stderr: { write: () => {} } });
  assert.equal(rootRc, 0);
  assert.match(rootHelp, /Examples:/);

  for (const sub of requiredScoped) {
    let subHelp = "";
    const rc = await runUnifiedCli([sub, "--help"], {
      stdout: { write: (s) => { subHelp += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(rc, 0, `hivra ${sub} --help should exit 0`);
    assert.notEqual(subHelp.trim(), rootHelp.trim(), `hivra ${sub} --help must not dump root help`);
    assert.match(subHelp, /Examples:/, `hivra ${sub} --help must contain Examples:`);
  }

  // Unknown flags return exit 2 + { ok: false, error } JSON instead of dumping 81-line help
  let unkOut = "";
  const unkRc = await runUnifiedCli(["--bogus-unknown-flag", "--json"], {
    stdout: { write: (s) => { unkOut += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(unkRc, 2);
  assert.equal(JSON.parse(unkOut).ok, false);

  let unkCmdOut = "";
  const unkCmdRc = await runUnifiedCli(["__bogus_cmd__", "--json"], {
    stdout: { write: (s) => { unkCmdOut += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(unkCmdRc, 2);
  assert.equal(JSON.parse(unkCmdOut).ok, false);

  // --dry-run on hivra sandbox rm and hivra computers delete makes zero network calls
  let fetchCalled = false;
  const failFetch = async () => {
    fetchCalled = true;
    throw new Error("should not call fetch on --dry-run");
  };

  let sbxOut = "";
  const sbxRc = await runUnifiedCli(["sandbox", "rm", "11111111-1111-4111-8111-111111111111", "--dry-run", "--yes", "--json"], {
    stdout: { write: (s) => { sbxOut += s; } },
    stderr: { write: () => {} },
    fetchImpl: failFetch,
  });
  assert.equal(sbxRc, 0);
  const sbxParsed = JSON.parse(sbxOut);
  assert.equal(sbxParsed.ok, true);
  assert.equal(sbxParsed.dryRun, true);
  assert.equal(sbxParsed.deleted, false);

  let compOut = "";
  const compRc = await runUnifiedCli(["computers", "delete", "dev-box", "--dry-run", "--yes", "--json"], {
    stdout: { write: (s) => { compOut += s; } },
    stderr: { write: () => {} },
    fetchImpl: failFetch,
  });
  assert.equal(compRc, 0);
  const compParsed = JSON.parse(compOut);
  assert.equal(compParsed.ok, true);
  assert.equal(compParsed.dryRun, true);
  assert.equal(compParsed.deleted, false);
  assert.equal(fetchCalled, false);
});

test("hivra-sandbox supports layered subcommand --help (+Examples:) and destroy --dry-run/--yes", async () => {
  let rootHelp = "";
  assert.equal(await runSandboxCli(["--help"], { io: { stdout: (s) => { rootHelp += s; }, stderr: () => {} } }), 0);
  assert.match(rootHelp, /Examples:/);

  for (const sub of ["providers", "tiers", "create", "access", "audit", "attestation", "stop", "destroy"]) {
    let subHelp = "";
    const rc = await runSandboxCli([sub, "--help"], { io: { stdout: (s) => { subHelp += s; }, stderr: () => {} } });
    assert.equal(rc, 0);
    assert.notEqual(subHelp.trim(), rootHelp.trim());
    assert.match(subHelp, /Examples:/);
  }

  let dryOut = "";
  const dryRc = await runSandboxCli(["destroy", "sb-123", "--dry-run", "--yes", "--json"], {
    io: { stdout: (s) => { dryOut += s; }, stderr: () => {} },
  });
  assert.equal(dryRc, 0);
  const parsed = JSON.parse(dryOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.destroyed, false);
});

test("staged hivra-fleet, hivra-vault, hivra-beam, and hivra-verify enforce P0/P1 ergonomics contracts", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-1620-ergonomics-"));
  const stageDir = path.join(tmpRoot, "staged");
  const workDir = path.join(tmpRoot, "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "hello.txt"), "hello world\n");

  try {
    stageHivraSuiteRepos({ repo: "all", outDir: stageDir, verify: false, runGitleaks: false });
    const env = { ...process.env, HOME: tmpRoot };

    // 1. hivra-fleet: CIDR validation exit 2 + concrete example, daemon --dry-run
    const fleetBin = path.join(stageDir, "hivra-fleet/bin/hivra-fleet.mjs");
    const badCidr = spawnSync(process.execPath, ["--no-warnings", fleetBin, "subnet", "--existing", "not-a-cidr", "--json"], { env, encoding: "utf8" });
    assert.equal(badCidr.status, 2);
    const badCidrJson = JSON.parse(badCidr.stdout);
    assert.equal(badCidrJson.ok, false);
    assert.match(badCidrJson.error, /hivra-fleet subnet plan --existing 192\.168\.1\.0\/24 --json/);

    const dryDaemon = spawnSync(process.execPath, ["--no-warnings", fleetBin, "daemon", "--name", "dry-box", "--no-lan", "--dry-run", "--json"], { env, encoding: "utf8" });
    assert.equal(dryDaemon.status, 0, dryDaemon.stderr);
    const dryDaemonJson = JSON.parse(dryDaemon.stdout);
    assert.equal(dryDaemonJson.ok, true);
    assert.equal(dryDaemonJson.status, "dry-run");
    assert.equal(dryDaemonJson.data.dryRun, true);

    // 2. hivra-vault: clean exit 2 + example on missing --file (no raw ENOENT)
    const vaultBin = path.join(stageDir, "hivra-vault/bin/hivra-vault.mjs");
    const missFile = spawnSync(process.execPath, ["--no-warnings", vaultBin, "redact", "--file", "/nonexistent/does-not-exist.log", "--json"], { env, encoding: "utf8" });
    assert.equal(missFile.status, 2);
    const missFileJson = JSON.parse(missFile.stdout);
    assert.equal(missFileJson.ok, false);
    assert.doesNotMatch(missFileJson.error, /ENOENT: no such file/);
    assert.match(missFileJson.error, /hivra-vault redact --file/);

    // 3. hivra-beam: pack --dry-run, unpack --stdin, bundle import --dry-run/--yes
    const beamBin = path.join(stageDir, "hivra-beam/bin/hivra-beam.mjs");
    const dryOutFile = path.join(tmpRoot, "never-written.b64");
    const packDry = spawnSync(process.execPath, ["--no-warnings", beamBin, "pack", "--cwd", workDir, "--home", tmpRoot, "--out", dryOutFile, "--dry-run", "--json"], { env, encoding: "utf8" });
    assert.equal(packDry.status, 0, packDry.stderr);
    assert.equal(JSON.parse(packDry.stdout).data.dryRun, true);
    assert.equal(fs.existsSync(dryOutFile), false, "pack --dry-run must not write --out file");

    const realPackFile = path.join(tmpRoot, "real-move.b64");
    const packReal = spawnSync(process.execPath, ["--no-warnings", beamBin, "pack", "--cwd", workDir, "--home", tmpRoot, "--out", realPackFile, "--json"], { env, encoding: "utf8" });
    assert.equal(packReal.status, 0, packReal.stderr);
    const unpackStdin = spawnSync(process.execPath, ["--no-warnings", beamBin, "unpack", "--stdin", "--json"], {
      env,
      encoding: "utf8",
      input: fs.readFileSync(realPackFile, "utf8"),
    });
    assert.equal(unpackStdin.status, 0, unpackStdin.stderr);
    assert.equal(JSON.parse(unpackStdin.stdout).data.fromStdin, true);

    const zipPath = path.join(tmpRoot, "ws.zip");
    const exp = spawnSync(process.execPath, ["--no-warnings", beamBin, "bundle", "export", "--workspace", workDir, "--out", zipPath, "--json"], { env, encoding: "utf8" });
    assert.equal(exp.status, 0, exp.stderr);
    const restoreDir = path.join(tmpRoot, "restored");
    const impDry = spawnSync(process.execPath, ["--no-warnings", beamBin, "bundle", "import", "--bundle", zipPath, "--target", restoreDir, "--dry-run", "--json"], { env, encoding: "utf8" });
    assert.equal(impDry.status, 0, impDry.stderr);
    assert.equal(JSON.parse(impDry.stdout).data.dryRun, true);
    assert.equal(fs.existsSync(restoreDir), false, "bundle import --dry-run must not create target dir");

    // 4. hivra-verify: top-level status alias, contract create idempotency + --force, check-command --stdin, diff-audit --stdin
    const verifyBin = path.join(stageDir, "hivra-verify/bin/hivra-verify.mjs");
    const accDir = path.join(tmpRoot, "acc");
    const stEmpty = spawnSync(process.execPath, ["--no-warnings", verifyBin, "status", "--cwd", workDir, "--accountability-dir", accDir, "--json"], { env, encoding: "utf8" });
    assert.equal(stEmpty.status, 0, stEmpty.stderr);
    assert.equal(JSON.parse(stEmpty.stdout).data.exists, false);

    const c1 = spawnSync(process.execPath, ["--no-warnings", verifyBin, "contract", "create", "--goal", "ship clean", "--cwd", workDir, "--accountability-dir", accDir, "--json"], { env, encoding: "utf8" });
    assert.equal(c1.status, 0, c1.stderr);
    const c2 = spawnSync(process.execPath, ["--no-warnings", verifyBin, "contract", "create", "--goal", "ship clean", "--cwd", workDir, "--accountability-dir", accDir, "--json"], { env, encoding: "utf8" });
    assert.equal(c2.status, 0, c2.stderr);
    assert.equal(JSON.parse(c2.stdout).data.alreadyActive, true);

    const c3 = spawnSync(process.execPath, ["--no-warnings", verifyBin, "contract", "create", "--goal", "updated goal", "--force", "--cwd", workDir, "--accountability-dir", accDir, "--json"], { env, encoding: "utf8" });
    assert.equal(c3.status, 0, c3.stderr);
    assert.equal(JSON.parse(c3.stdout).data.goal, "updated goal");

    const ccStdin = spawnSync(process.execPath, ["--no-warnings", verifyBin, "check-command", "--stdin", "--json"], {
      env,
      encoding: "utf8",
      input: "git commit --no-verify\n",
    });
    assert.equal(ccStdin.status, 1);
    assert.equal(JSON.parse(ccStdin.stdout).data.blocked, true);

    const diffStdin = spawnSync(process.execPath, ["--no-warnings", verifyBin, "diff-audit", "--stdin", "--cwd", workDir, "--json"], {
      env,
      encoding: "utf8",
      input: "diff --git a/src/a.test.mjs b/src/a.test.mjs\n--- a/src/a.test.mjs\n+++ b/src/a.test.mjs\n@@ -1,1 +1,2 @@\n+test.skip('bad', () => {});\n",
    });
    assert.equal(diffStdin.status, 1);
    const diffJson = JSON.parse(diffStdin.stdout);
    assert.equal(diffJson.ok, false);
    assert.ok(diffJson.data.violations.some((v) => v.code === "TEST_SKIP_ADDED"));

    // Stage 1 regressions:
    // (a) diff-audit --stdin with 3-line context, CRLF, hunk-spoofed +++ b/ lines, and test rename
    const contextDiff = [
      "diff --git a/src/demo.test.mjs b/src/demo.test.mjs",
      "--- a/src/demo.test.mjs",
      "+++ b/src/demo.test.mjs",
      "@@ -10,3 +10,5 @@",
      " const a = 1;",
      " const b = 2;",
      " const c = 3;",
      "+const fixture = '+++ b/src/fake-prod.mjs';",
      "+test.skip('bad', () => {});",
      "",
    ].join("\r\n");
    const ctxAudit = spawnSync(process.execPath, ["--no-warnings", verifyBin, "diff-audit", "--stdin", "--cwd", workDir, "--json"], {
      env,
      encoding: "utf8",
      input: contextDiff,
    });
    assert.equal(ctxAudit.status, 1);
    const ctxJson = JSON.parse(ctxAudit.stdout);
    const skipViol = ctxJson.data.violations.find((v) => v.code === "TEST_SKIP_ADDED");
    assert.equal(skipViol?.line, 14, "Context lines must advance currentLine accurately");
    assert.equal(ctxJson.data.stats.sourceFiles.includes("src/fake-prod.mjs"), false, "Hunk lines must not spoof file headers");

    const renameDiff = [
      "diff --git a/src/foo.test.mjs b/src/foo.txt",
      "rename from src/foo.test.mjs",
      "rename to src/foo.txt",
      "--- a/src/foo.test.mjs",
      "+++ b/src/foo.txt",
      "@@ -1,1 +1,1 @@",
      "-test('x', () => {});",
      "+note",
      "",
    ].join("\n");
    const renameAudit = spawnSync(process.execPath, ["--no-warnings", verifyBin, "diff-audit", "--stdin", "--cwd", workDir, "--json"], {
      env,
      encoding: "utf8",
      input: renameDiff,
    });
    assert.equal(renameAudit.status, 1);
    assert.ok(JSON.parse(renameAudit.stdout).data.violations.some((v) => v.code === "TEST_FILE_DELETED"));

    // (b) contract create idempotency rejects mismatched --risk without --force
    const mismatchRisk = spawnSync(
      process.execPath,
      ["--no-warnings", verifyBin, "contract", "create", "--goal", "updated goal", "--risk", "high", "--cwd", workDir, "--accountability-dir", accDir, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(mismatchRisk.status, 2);

    // (c) hivra-fleet rejects conflicting --existing and --cidr and empty CIDR segments
    const conflictCidr = spawnSync(process.execPath, ["--no-warnings", fleetBin, "subnet", "--existing", "10.0.0.0/24", "--cidr", "192.168.1.0/24", "--json"], { env, encoding: "utf8" });
    assert.equal(conflictCidr.status, 2);
    const emptySegCidr = spawnSync(process.execPath, ["--no-warnings", fleetBin, "subnet", "--existing", "10.0.0.0/24,,192.168.1.0/24", "--json"], { env, encoding: "utf8" });
    assert.equal(emptySegCidr.status, 2);

    // (d) hivra-beam rejects unpack <file> --stdin and directory on bundle import --dry-run
    const bothUnpack = spawnSync(process.execPath, ["--no-warnings", beamBin, "unpack", realPackFile, "--stdin", "--json"], { env, encoding: "utf8", input: "abc" });
    assert.equal(bothUnpack.status, 2);
    const dirImport = spawnSync(process.execPath, ["--no-warnings", beamBin, "bundle", "import", "--bundle", workDir, "--target", restoreDir, "--dry-run", "--json"], { env, encoding: "utf8" });
    assert.equal(dirImport.status, 2);

    // (e) hivra-mem supports markdown bullet prose and --title with positional content
    const memBin = path.join(stageDir, "hivra-memory/services/hivra-agent-link/bin/hivra-mem.mjs");
    const bulletRes = spawnSync(process.execPath, ["--no-warnings", memBin, "remember", "Changelog", "- Fixed auth race", "--slug", "changelog", "--json"], { env, encoding: "utf8" });
    assert.equal(bulletRes.status, 0, bulletRes.stderr);
    const titleFlagRes = spawnSync(process.execPath, ["--no-warnings", memBin, "remember", "--title", "Flag Title", "Body from positional", "--slug", "flag-title", "--json"], { env, encoding: "utf8" });
    assert.equal(titleFlagRes.status, 0, titleFlagRes.stderr);

    // (f) bounded stdin overflow exits cleanly without hanging on continuous stream
    const overflowRes = spawnSync(
      "sh",
      ["-c", `node -e 'process.stdout.write("A".repeat(300000))' | "${process.execPath}" --no-warnings "${verifyBin}" check-command --stdin --json`],
      { env, encoding: "utf8", timeout: 4000 },
    );
    assert.equal(overflowRes.status, 2);
    assert.equal(JSON.parse(overflowRes.stdout).ok, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Stage 1 regressions: hivra memory alias --verified --json, prototype key safety, and hivra-sandbox destroy --dry-run provider validation", async () => {
  const { parseFlags } = await import("../../services/hivra-cli/src/cli.mjs");
  const parsed = parseFlags(["memory", "list", "--verified", "--json"]);
  assert.equal(parsed.flags.verified, true);
  assert.equal(parsed.flags.json, true);

  let protoOut = "";
  const protoRc = await runUnifiedCli(["toString", "--help"], {
    stdout: { write: (s) => { protoOut += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(protoRc, 0);
  assert.equal(protoOut.includes("function toString"), false);

  let badProvOut = "";
  const badProvRc = await runSandboxCli(["destroy", "sb-123", "--provider", "bogus-cloud", "--dry-run", "--json"], {
    io: { stdout: (s) => { badProvOut += s; }, stderr: () => {} },
  });
  assert.equal(badProvRc, 1);
  const badProvJson = JSON.parse(badProvOut);
  assert.equal(badProvJson.ok, false);
  assert.equal(badProvJson.code, "unknown_provider");
  assert.match(badProvJson.error, /Unknown provider "bogus-cloud"/);
});
