import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  assertSafeStageDir,
  scanForbiddenStandaloneContent,
  stageHivraSandboxRepo,
} from "./stage-hivra-sandbox-repo.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HAS_GITLEAKS = spawnSync("gitleaks", ["version"], { stdio: "ignore" }).status === 0;

test("assertSafeStageDir refuses staging inside the source repository, onto existing paths, or onto dangling symlinks", () => {
  assert.throws(() => assertSafeStageDir(REPO_ROOT, path.join(REPO_ROOT, "tmp-stage")), /inside the source/);
  const existing = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-exist-"));
  const danglingLink = path.join(existing, "dangling-out");
  fs.symlinkSync("/nonexistent/target/path", danglingLink);
  try {
    assert.throws(() => assertSafeStageDir(REPO_ROOT, existing), /already exists/);
    assert.throws(() => assertSafeStageDir(REPO_ROOT, danglingLink), /already exists|symlink/);
  } finally {
    fs.rmSync(existing, { recursive: true, force: true });
  }
});

test("stageHivraSandboxRepo stages deterministically, passes hygiene + tests + npm pack, pins CI SHAs, and keeps PUBLISH HOLD (0 remotes)", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-stage-"));
  try {
    const out1 = path.join(parent, "stage-1");
    const out2 = path.join(parent, "stage-2");

    const r1 = stageHivraSandboxRepo({
      outDir: out1,
      verify: true,
      runGitleaks: true,
      requireGitleaks: HAS_GITLEAKS,
    });
    const r2 = stageHivraSandboxRepo({ outDir: out2, verify: false, runGitleaks: false });

    assert.equal(r1.manifest.publishHold, true);
    assert.equal(r1.manifest.remotesConfigured, 0);
    assert.equal(r1.manifest.checks.publicTreeHygiene, "pass");
    assert.equal(r1.manifest.checks.forbiddenStrings, "pass");
    if (HAS_GITLEAKS) {
      assert.equal(r1.manifest.checks.gitleaks, "pass");
    }
    assert.equal(r1.manifest.checks.npmTest, "pass");
    assert.equal(r1.manifest.checks.cliSmoke, "pass");
    assert.equal(r1.manifest.checks.npmPackDryRun, "pass");
    // Byte-for-byte deterministic manifest hash across two independent stage runs
    assert.equal(r1.manifest.manifestSha256, r2.manifest.manifestSha256);

    // Confirm zero git remotes configured (strict Publish Hold)
    const remotes = execFileSync("git", ["-C", out1, "remote"], { encoding: "utf8" }).trim();
    assert.equal(remotes, "");

    // Confirm generated CI workflow pins every action to a 40-char commit SHA
    const ciYml = fs.readFileSync(path.join(out1, ".github/workflows/ci.yml"), "utf8");
    const usesLines = ciYml.split("\n").filter((l) => /^\s*uses:/.test(l));
    assert.ok(usesLines.length >= 2);
    for (const line of usesLines) {
      assert.match(line, /@[0-9a-f]{40}\b/, `Unpinned GitHub Action in standalone CI: ${line}`);
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("scanForbiddenStandaloneContent blocks leaked private domains, private repo refs, em-dashes, internal sandbox engine names, and commercial routes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-forbid-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "README.md"),
      "Powered by gVisor \u2014 Apache-2.0 on hermesos.cloud from ashneil12/hivra-cloud\n",
    );
    const violations = scanForbiddenStandaloneContent(tmp, ["README.md"]);
    const rules = violations.map((v) => v.rule).sort();
    assert.deepEqual(rules, [
      "canary-managed-domain",
      "em-dash-in-copy",
      "internal-sandbox-engine-in-copy",
      "license-name-in-marketing-readme",
      "private-managed-repo-ref",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
