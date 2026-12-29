import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  SUITE_REPO_NAMES,
  assertSafeStageDir,
  parseCliArgs,
  scanForbiddenStandaloneContent,
  stageHivraSuiteRepos,
  stageSingleSuiteRepo,
} from "./stage-hivra-suite-repos.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HAS_GITLEAKS = spawnSync("gitleaks", ["version"], { stdio: "ignore" }).status === 0;

test("assertSafeStageDir refuses staging inside the source repository, onto existing paths, or onto dangling symlinks", () => {
  assert.throws(() => assertSafeStageDir(REPO_ROOT, path.join(REPO_ROOT, "tmp-suite")), /inside the source/);
  const existing = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-suite-exist-"));
  const danglingLink = path.join(existing, "dangling-out");
  fs.symlinkSync("/nonexistent/target/path", danglingLink);
  try {
    assert.throws(() => assertSafeStageDir(REPO_ROOT, existing), /already exists/);
    assert.throws(() => assertSafeStageDir(REPO_ROOT, danglingLink), /already exists|symlink/);
  } finally {
    fs.rmSync(existing, { recursive: true, force: true });
  }
});

test("parseCliArgs parses --repo, --out, --check, and rejects unknown flags", () => {
  const parsed = parseCliArgs(["--repo", "hivra-vault", "--out", "/tmp/out", "--check"]);
  assert.equal(parsed.repo, "hivra-vault");
  assert.equal(parsed.outDir, "/tmp/out");
  assert.equal(parsed.check, true);
  assert.throws(() => parseCliArgs(["--bogus"]), /Unsupported argument/);
});

test("stageHivraSuiteRepos stages all in-repo suite tools deterministically, passes hygiene/tests/pack, pins CI SHAs, and enforces PUBLISH HOLD", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-suite-stage-"));
  try {
    const out1 = path.join(parent, "run-1");
    const out2 = path.join(parent, "run-2");

    const r1 = stageHivraSuiteRepos({
      repo: "all",
      outDir: out1,
      check: true,
      runGitleaks: true,
      requireGitleaks: HAS_GITLEAKS,
    });
    const r2 = stageHivraSuiteRepos({
      repo: "all",
      outDir: out2,
      verify: false,
      runGitleaks: false,
    });

    assert.equal(r1.manifest.publishHold, true);
    assert.equal(r1.manifest.remotesConfigured, 0);
    assert.equal(r1.manifest.repos.length, SUITE_REPO_NAMES.length);
    assert.equal(r1.manifest.stagedCount, 6);
    assert.equal(r1.manifest.skippedCount, 1);

    const driveEntry = r1.manifest.repos.find((r) => r.repoName === "hivra-drive");
    assert.equal(driveEntry.status, "skipped-publish-hold");

    for (const entry1 of r1.manifest.repos) {
      if (entry1.status !== "staged") continue;
      const entry2 = r2.manifest.repos.find((r) => r.repoName === entry1.repoName);
      assert.equal(entry1.publishHold, true);
      assert.equal(entry1.remotesConfigured, 0);
      assert.equal(entry1.checks.publicTreeHygiene, "pass");
      assert.equal(entry1.checks.forbiddenStrings, "pass");
      if (HAS_GITLEAKS) {
        assert.equal(entry1.checks.gitleaks, "pass");
      }
      assert.equal(entry1.checks.npmTest, "pass");
      assert.equal(entry1.checks.npmPackDryRun, "pass");
      if (entry1.repoName === "hivra-fleet") {
        assert.equal(entry1.checks.pythonTest, "pass");
      }

      // Byte-for-byte deterministic manifest hash across two independent stage runs
      assert.equal(entry1.manifestSha256, entry2.manifestSha256, `Non-deterministic manifest for ${entry1.repoName}`);

      const stagedRepoDir = path.join(out1, entry1.repoName);
      const remotes = execFileSync("git", ["-C", stagedRepoDir, "remote"], { encoding: "utf8" }).trim();
      assert.equal(remotes, "", `Unexpected git remote in ${entry1.repoName}`);

      const ciYml = fs.readFileSync(path.join(stagedRepoDir, ".github/workflows/ci.yml"), "utf8");
      const usesLines = ciYml.split("\n").filter((l) => /^\s*uses:/.test(l));
      assert.ok(usesLines.length >= 2, `Missing pinned actions in ${entry1.repoName}`);
      for (const line of usesLines) {
        assert.match(line, /@[0-9a-f]{40}\b/, `Unpinned GitHub Action in ${entry1.repoName}: ${line}`);
      }
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("stageSingleSuiteRepo stages hivra-drive cleanly when --drive-source is provided", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-drive-adapter-"));
  try {
    const fakeDriveSrc = path.join(parent, "drive-src");
    fs.mkdirSync(path.join(fakeDriveSrc, "test"), { recursive: true });
    fs.mkdirSync(path.join(fakeDriveSrc, ".github/workflows"), { recursive: true });
    fs.writeFileSync(path.join(fakeDriveSrc, ".github/workflows/ci.yml"), "name: Old\n");
    fs.writeFileSync(
      path.join(fakeDriveSrc, "package.json"),
      JSON.stringify(
        {
          name: "@hivra/drive",
          version: "0.1.0",
          license: "Apache-2.0",
          type: "module",
          scripts: { test: "node --test test/smoke.test.mjs" },
        },
        null,
        2,
      ) + "\n",
    );
    fs.writeFileSync(path.join(fakeDriveSrc, "README.md"), "# hivra-drive\n\nMounted agent workspaces.\n");
    fs.writeFileSync(
      path.join(fakeDriveSrc, "test/smoke.test.mjs"),
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("smoke", () => assert.equal(1 + 1, 2));\n',
    );

    const outDir = path.join(parent, "staged-drive");
    const res = stageSingleSuiteRepo("hivra-drive", {
      outDir,
      driveSourceDir: fakeDriveSrc,
      verify: true,
      runGitleaks: true,
      requireGitleaks: HAS_GITLEAKS,
    });
    assert.equal(res.manifest.status, "staged");
    assert.equal(res.manifest.publishHold, true);
    assert.equal(res.manifest.checks.npmTest, "pass");
    assert.equal(res.manifest.checks.npmPackDryRun, "pass");
    assert.equal(
      res.manifest.files.filter((f) => f.path === ".github/workflows/ci.yml").length,
      1,
      "Expected exactly one .github/workflows/ci.yml entry in manifest",
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("scanForbiddenStandaloneContent blocks leaked private domains, private repo refs, em-dashes, public domain, internal engines, and license-name in README", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-suite-forbid-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "README.md"),
      "Public domain gVisor \u2014 Apache-2.0 on hermesos.cloud from ashneil12/hivra-cloud\n",
    );
    const violations = scanForbiddenStandaloneContent(tmp, ["README.md"]);
    const rules = violations.map((v) => v.rule).sort();
    assert.deepEqual(rules, [
      "canary-managed-domain",
      "em-dash-in-copy",
      "internal-sandbox-engine-in-copy",
      "license-name-in-marketing-readme",
      "private-managed-repo-ref",
      "public-domain-in-copy",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
