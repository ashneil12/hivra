import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  SUITE_REPO_NAMES,
  assertSafeStageDir,
  isVerifiedMediaAsset,
  parseCliArgs,
  resolveCliImportClosure,
  scanForbiddenStandaloneContent,
  stageHivraSuiteRepos,
  stageSingleSuiteRepo,
} from "./stage-hivra-suite-repos.mjs";

function makeValidPng(width = 1, height = 1, extraPayload = Buffer.alloc(0)) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const ihdrCrc = Buffer.alloc(4);
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, extraPayload, iend]);
}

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

test("parseCliArgs parses --repo, --out, --check, rejects unknown flags and flag-like values", () => {
  const parsed = parseCliArgs(["--repo", "hivra-vault", "--out", "/tmp/out", "--check"]);
  assert.equal(parsed.repo, "hivra-vault");
  assert.equal(parsed.outDir, "/tmp/out");
  assert.equal(parsed.check, true);
  assert.throws(() => parseCliArgs(["--bogus"]), /Unsupported argument/);
  assert.throws(() => parseCliArgs(["--out", "--check"]), /Missing value for --out/);
  assert.throws(() => parseCliArgs(["--repo", "--list"]), /Missing value for --repo/);
  assert.throws(() => parseCliArgs(["--drive-source", "--verify"]), /Missing value for --drive-source/);
  assert.throws(() => parseCliArgs(["--out"]), /Missing value for --out/);
});

test("stageHivraSuiteRepos stages all in-repo suite tools deterministically, passes hygiene/tests/pack, pins CI SHAs, and enforces PUBLISH HOLD", async () => {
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
      if (entry1.repoName === "hivra-beam") {
        assert.match(ciYml, /GOTOOLCHAIN:\s*auto/);
        const readme = fs.readFileSync(path.join(stagedRepoDir, "README.md"), "utf8");
        assert.match(readme, /Go 1\.24\+/);
      }

      const pkgJson = JSON.parse(fs.readFileSync(path.join(stagedRepoDir, "package.json"), "utf8"));
      assert.ok(Array.isArray(pkgJson.files) && pkgJson.files.length > 0, `Missing files allowlist in ${entry1.repoName}`);

      if (entry1.repoName === "hivra-memory") {
        const readme = fs.readFileSync(path.join(stagedRepoDir, "README.md"), "utf8");
        assert.match(readme, /docs\/assets\/demo\.gif/);
        assert.match(readme, /hivra-mem/);
        assert.match(readme, /hivra-agent-link/);
        assert.match(
          readme,
          /hivra-agent-link init --gateway https:\/\/hivra\.cloud --org <org-id> --principal <principal-id> --nonce/,
        );
        assert.doesNotMatch(readme, /hivra-agent-link init[^\n]*--name/);
        assert.match(readme, /work locally offline out of the box/i);
        const connectSection = readme.slice(readme.indexOf("### Connect Coding Agents"));
        const codeStart = connectSection.indexOf("```bash");
        const codeEnd = connectSection.indexOf("\n```", codeStart);
        const connectCode = connectSection.slice(codeStart, codeEnd);
        const installIdx = connectCode.indexOf("npm install -g .");
        const initIdx = connectCode.indexOf("hivra-agent-link init ");
        const hooksIdx = connectCode.indexOf("hivra-agent-link install-hooks");
        const mcpIdx = connectCode.indexOf("hivra-agent-link mcp");
        assert.ok(installIdx > 0 && initIdx > installIdx && hooksIdx > initIdx && mcpIdx > hooksIdx, "hivra-memory Connect Coding Agents must order global install & gateway init before install-hooks and mcp");
        assert.doesNotMatch(readme, /npx\s+(?:-y\s+)?@hivra\//);
        assert.doesNotMatch(readme, /npm\s+install\s+-g\s+@hivra\//);
        assert.match(readme, /## Self-Host Free vs\. Hivra Cloud/);
        assert.match(readme, /## Hivra Open-Source Suite/);
        assert.equal(
          readme.includes("[`hivra-cloud/hivra-memory`](https://github.com/hivra-cloud/hivra-memory) **(this repo)**"),
          true,
          "README for hivra-memory must mark itself as (this repo) in the suite cross-links table",
        );
        for (const suiteRepo of ["hivra", "hivra-drive", "hivra-memory", "hivra-fleet", "hivra-sandbox", "hivra-vault", "hivra-mesh", "hivra-beam", "hivra-verify"]) {
          assert.ok(
            readme.includes(`[\`hivra-cloud/${suiteRepo}\`](https://github.com/hivra-cloud/${suiteRepo})`),
            `README for hivra-memory must link hivra-cloud/${suiteRepo}`,
          );
        }
        assert.doesNotMatch(readme, /[\u2014\u2013]/);
        assert.match(readme, /docs\/assets\/hero-dark\.png/);
        assert.match(readme, /docs\/assets\/hero-light\.png/);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/demo.gif")), true);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/hero-dark.png")), true);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/hero-light.png")), true);

        const memHelpOut = execFileSync(
          process.execPath,
          [path.join(stagedRepoDir, "services/hivra-agent-link/bin/hivra-mem.mjs"), "--help"],
          { encoding: "utf8" },
        );
        assert.ok(
          memHelpOut.includes("Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud"),
          "hivra-mem --help must include the exact https://hivra.cloud framing line",
        );
        const linkHelpOut = execFileSync(
          process.execPath,
          [path.join(stagedRepoDir, "services/hivra-agent-link/bin/hivra-agent-link.mjs"), "--help"],
          { encoding: "utf8" },
        );
        assert.ok(
          linkHelpOut.includes("Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud"),
          "hivra-agent-link --help must include the exact https://hivra.cloud framing line",
        );

        const nestedReadme = fs.readFileSync(path.join(stagedRepoDir, "services/hivra-agent-link/README.md"), "utf8");
        assert.doesNotMatch(nestedReadme, /canary\.hermesos\.cloud/);
        assert.doesNotMatch(nestedReadme, /npx\s+-y\s+@hivra\/agent-link/);
        assert.doesNotMatch(nestedReadme, /\u2014/);

        const packFiles = JSON.parse(
          execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: stagedRepoDir, encoding: "utf8" }),
        )[0].files.map((f) => f.path);
        assert.equal(packFiles.some((p) => p.startsWith("docs/assets/")), false, "docs/assets/ must stay out of npm tarball");
      }

      if (entry1.repoName === "hivra-fleet") {
        const readme = fs.readFileSync(path.join(stagedRepoDir, "README.md"), "utf8");
        assert.match(readme, /docs\/assets\/demo\.gif/);
        assert.match(readme, /docs\/assets\/hero-dark\.png/);
        assert.match(readme, /docs\/assets\/hero-light\.png/);
        assert.match(readme, /bin\/hivra-fleet\.mjs/);
        assert.match(readme, /hivra_connector\.py/);
        assert.doesNotMatch(readme, /npx\s+(?:-y\s+)?@hivra\//);
        assert.doesNotMatch(readme, /npm\s+install\s+-g\s+@hivra\//);
        assert.match(readme, /## Self-Host Free vs\. Hivra Cloud/);
        assert.match(readme, /## Hivra Open-Source Suite/);
        assert.equal(
          readme.includes("[`hivra-cloud/hivra-fleet`](https://github.com/hivra-cloud/hivra-fleet) **(this repo)**"),
          true,
          "README for hivra-fleet must mark itself as (this repo) in the suite cross-links table",
        );
        for (const suiteRepo of ["hivra", "hivra-drive", "hivra-memory", "hivra-fleet", "hivra-sandbox", "hivra-vault", "hivra-mesh", "hivra-beam", "hivra-verify"]) {
          assert.ok(
            readme.includes(`[\`hivra-cloud/${suiteRepo}\`](https://github.com/hivra-cloud/${suiteRepo})`),
            `README for hivra-fleet must link hivra-cloud/${suiteRepo}`,
          );
        }
        assert.doesNotMatch(readme, /[\u2014\u2013]/);
        const connectorReadme = fs.readFileSync(path.join(stagedRepoDir, "services/host-connector/README.md"), "utf8");
        assert.doesNotMatch(connectorReadme, /\(\.\.\/host-relay-worker\/\)/);
        assert.doesNotMatch(connectorReadme, /`dashboard\/bootstrap\/home-connector\/`/);
        assert.doesNotMatch(connectorReadme, /`dashboard\/bootstrap\/local-bridge\/`/);
        assert.equal(pkgJson.bin?.["hivra-fleet"], "./bin/hivra-fleet.mjs");
        assert.equal(pkgJson.files.includes("bin/"), true);
        const fleetBinPath = path.join(stagedRepoDir, "bin/hivra-fleet.mjs");
        assert.equal(fs.existsSync(fleetBinPath), true);
        assert.notEqual(fs.statSync(fleetBinPath).mode & 0o111, 0, "bin/hivra-fleet.mjs must be executable");
        const fleetHelpOut = execFileSync(process.execPath, [fleetBinPath, "--help"], { encoding: "utf8" });
        assert.ok(
          fleetHelpOut.includes("Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud"),
          "hivra-fleet --help must include the exact https://hivra.cloud framing line",
        );
        const runClosedFleet = (args, { closeStdout = false, closeStderr = false } = {}) =>
          new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ["--no-warnings", fleetBinPath, ...args], {
              stdio: ["ignore", "pipe", "pipe"],
            });
            if (closeStdout) child.stdout.destroy();
            else child.stdout.resume();
            if (closeStderr) child.stderr.destroy();
            else child.stderr.resume();
            child.on("error", reject);
            child.on("close", (code, signal) => resolve({ code, signal }));
          });
        assert.deepEqual(await runClosedFleet(["--help"], { closeStdout: true }), { code: 0, signal: null });
        assert.deepEqual(await runClosedFleet(["bogus-cmd"], { closeStderr: true }), { code: 2, signal: null });
        assert.deepEqual(
          await runClosedFleet(["bogus-cmd"], { closeStdout: true, closeStderr: true }),
          { code: 2, signal: null },
        );
        assert.deepEqual(
          await runClosedFleet(["bogus-cmd", "--json"], { closeStdout: true, closeStderr: true }),
          { code: 2, signal: null },
        );
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/demo.gif")), true);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/hero-dark.png")), true);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/hero-light.png")), true);

        const packFiles = JSON.parse(
          execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: stagedRepoDir, encoding: "utf8" }),
        )[0].files.map((f) => f.path);
        assert.equal(packFiles.includes("bin/hivra-fleet.mjs"), true, "bin/hivra-fleet.mjs must be packed");
        assert.equal(packFiles.some((p) => p.startsWith("docs/assets/")), false, "docs/assets/ must stay out of npm tarball");
      }

      if (["hivra-vault", "hivra-mesh", "hivra-beam", "hivra-verify"].includes(entry1.repoName)) {
        const readme = fs.readFileSync(path.join(stagedRepoDir, "README.md"), "utf8");
        const binRel = `bin/${entry1.repoName}.mjs`;
        assert.match(readme, /docs\/assets\/demo\.gif/);
        assert.match(readme, /docs\/assets\/hero-dark\.png/);
        assert.match(readme, /docs\/assets\/hero-light\.png/);
        assert.match(readme, new RegExp(binRel.replace(".", "\\.")));
        assert.match(readme, /npm install -g \./);
        assert.match(readme, /## Self-Host Free vs\. Hivra Cloud/);
        assert.match(readme, /## Hivra Open-Source Suite/);
        assert.equal(
          readme.includes(`[\`hivra-cloud/${entry1.repoName}\`](https://github.com/hivra-cloud/${entry1.repoName}) **(this repo)**`),
          true,
          `README for ${entry1.repoName} must mark itself as (this repo) in the suite cross-links table`,
        );
        assert.doesNotMatch(readme, /npx\s+(?:-y\s+)?@hivra\//);
        assert.doesNotMatch(readme, /npm\s+install\s+-g\s+@hivra\//);
        assert.doesNotMatch(readme, /\u2014/);
        assert.equal(pkgJson.bin?.[entry1.repoName], `./${binRel}`);
        assert.equal(pkgJson.files.includes("bin/"), true);

        const binPath = path.join(stagedRepoDir, binRel);
        assert.equal(fs.existsSync(binPath), true, `${binRel} must exist in staged ${entry1.repoName}`);
        assert.notEqual(fs.statSync(binPath).mode & 0o111, 0, `${binRel} must be executable`);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/demo.gif")), true, `docs/assets/demo.gif must exist in staged ${entry1.repoName}`);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/hero-dark.png")), true, `docs/assets/hero-dark.png must exist in staged ${entry1.repoName}`);
        assert.equal(fs.existsSync(path.join(stagedRepoDir, "docs/assets/hero-light.png")), true, `docs/assets/hero-light.png must exist in staged ${entry1.repoName}`);

        const helpOut = execFileSync(process.execPath, [binPath, "--help"], { encoding: "utf8" });
        assert.match(helpOut, /https:\/\/hivra\.cloud/);

        const packFiles = JSON.parse(
          execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: stagedRepoDir, encoding: "utf8" }),
        )[0].files.map((f) => f.path);
        assert.equal(packFiles.includes(binRel), true, `${binRel} must be packed in tarball`);
        assert.equal(packFiles.some((p) => p.startsWith("docs/assets/")), false, "docs/assets/ must stay out of npm tarball");

        if (entry1.repoName === "hivra-verify") {
          assert.equal(
            fs.existsSync(path.join(stagedRepoDir, "services/hivra-cli/src/cua")),
            false,
            "hivra-verify must not bundle unrelated services/hivra-cli/src/cua files",
          );
          assert.equal(
            packFiles.some((p) => p.startsWith("services/hivra-cli/src/cua/")),
            false,
            "hivra-verify npm tarball must not include cua/ files",
          );
        }

        if (entry1.repoName === "hivra-mesh") {
          for (const stagedEntry of entry1.files) {
            if (stagedEntry.path.endsWith(".mjs") && (stagedEntry.path.startsWith("bin/") || stagedEntry.path.startsWith("services/"))) {
              const src = fs.readFileSync(path.join(stagedRepoDir, stagedEntry.path), "utf8");
              assert.equal(
                src.includes("hivra mesh "),
                false,
                `Standalone hivra-mesh file ${stagedEntry.path} must not contain monorepo 'hivra mesh ' hints`,
              );
            }
          }
        }

        if (["hivra-mesh", "hivra-beam", "hivra-verify"].includes(entry1.repoName)) {
          assert.equal(
            packFiles.includes("services/hivra-agent-link/src/capture-hook.mjs"),
            true,
            `Transitive runtime dependency capture-hook.mjs must be packed in ${entry1.repoName}`,
          );
        }

        if (entry1.repoName === "hivra-beam") {
          const sessiondReadme = fs.readFileSync(path.join(stagedRepoDir, "services/hivra-sessiond/README.md"), "utf8");
          assert.doesNotMatch(sessiondReadme, /\u2014/);
          assert.doesNotMatch(sessiondReadme, /\(\.\.\/\.\.\/docs\//);
        }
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
          files: ["README.md", "LICENSE"],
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

test("scanForbiddenStandaloneContent blocks leaked private domains, private repo refs, em-dashes, public domain, internal engines, and license-name in root and nested READMEs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-suite-forbid-"));
  try {
    fs.mkdirSync(path.join(tmp, "services/demo"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "README.md"),
      "Public domain gVisor \u2014 Apache-2.0 on hermesos.cloud from ashneil12/hivra-cloud\n",
    );
    fs.writeFileSync(
      path.join(tmp, "services/demo/README.md"),
      "Licensed under the Apache License version 2.\n",
    );
    const violations = scanForbiddenStandaloneContent(tmp, ["README.md", "services/demo/README.md"]);
    const rootRules = violations
      .filter((v) => v.path === "README.md")
      .map((v) => v.rule)
      .sort();
    assert.deepEqual(rootRules, [
      "canary-managed-domain",
      "em-dash-in-copy",
      "internal-sandbox-engine-in-copy",
      "license-name-in-marketing-readme",
      "private-managed-repo-ref",
      "public-domain-in-copy",
    ]);
    const nestedRules = violations.filter((v) => v.path === "services/demo/README.md").map((v) => v.rule);
    assert.deepEqual(nestedRules, ["license-name-in-marketing-readme"]);

    // Verify magic-byte-scoped docs/assets/ media allowlist and NUL-byte smuggling detection
    fs.mkdirSync(path.join(tmp, "docs/assets"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    const validGif = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0x3b])]);
    const truncatedGif = Buffer.from("GIF89a123456\nashneil12/hivra-cloud\n", "ascii");
    const smuggledGif = Buffer.concat([
      Buffer.from("GIF89a", "ascii"),
      Buffer.from([1, 0, 1, 0, 0, 0, 0]),
      Buffer.from("ashneil12/hivra-cloud", "ascii"),
      Buffer.from([0x3b]),
    ]);
    const keyGif = Buffer.concat([
      Buffer.from("GIF89a", "ascii"),
      Buffer.from([1, 0, 1, 0, 0, 0, 0]),
      Buffer.from("-----BEGIN " + "PRIVATE KEY-----", "ascii"),
      Buffer.from([0x3b]),
    ]);
    const lowerKeyGif = Buffer.concat([
      Buffer.from("GIF89a", "ascii"),
      Buffer.from([1, 0, 1, 0, 0, 0, 0]),
      Buffer.from("-----begin " + "rsa private key-----", "ascii"),
      Buffer.from([0x3b]),
    ]);
    fs.writeFileSync(path.join(tmp, "docs/assets/demo.gif"), validGif);
    fs.writeFileSync(path.join(tmp, "docs/assets/hero-dark.png"), makeValidPng(1280, 640));
    fs.writeFileSync(path.join(tmp, "docs/assets/fake.gif"), Buffer.from("NOTGIF\0ashneil12/hivra-cloud"));
    fs.writeFileSync(path.join(tmp, "docs/assets/fake-text.gif"), "ashneil12/hivra-cloud\n");
    fs.writeFileSync(path.join(tmp, "docs/assets/ascii-stub.gif"), "NOT_A_GIF\n");
    fs.writeFileSync(
      path.join(tmp, "docs/assets/lfs-hero.png"),
      "version https://git-lfs.github.com/spec/v1\noid sha256:0000000000000000000000000000000000000000000000000000000000000000\nsize 12345\n",
    );
    const forgedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("ARBITRARY_NON_IHDR_PAYLOAD_TEXT", "ascii"),
      Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
    ]);
    fs.writeFileSync(path.join(tmp, "docs/assets/forged.png"), forgedPng);
    fs.writeFileSync(path.join(tmp, "docs/assets/truncated.gif"), truncatedGif);
    fs.writeFileSync(path.join(tmp, "docs/assets/smuggled.gif"), smuggledGif);
    fs.writeFileSync(path.join(tmp, "docs/assets/key-smuggle.gif"), keyGif);
    fs.writeFileSync(path.join(tmp, "docs/assets/lower-key-smuggle.gif"), lowerKeyGif);
    fs.writeFileSync(path.join(tmp, "src/smuggle.mjs"), Buffer.from("export const repo = 'ashneil12/hivra-cloud';\0"));
    fs.writeFileSync(path.join(tmp, "src/disguised.gif"), validGif);

    assert.equal(isVerifiedMediaAsset("docs/assets/hero-dark.png", makeValidPng(1280, 640)), true);
    assert.equal(isVerifiedMediaAsset("docs/assets/forged.png", forgedPng), false);
    assert.equal(isVerifiedMediaAsset("docs/assets/zero.png", makeValidPng(0, 640)), false);
    assert.equal(
      isVerifiedMediaAsset("docs/assets/oversized.png", makeValidPng(1280, 640, Buffer.alloc(2 * 1024 * 1024))),
      false,
    );

    const mediaViolations = scanForbiddenStandaloneContent(tmp, [
      "docs/assets/demo.gif",
      "docs/assets/hero-dark.png",
      "docs/assets/fake.gif",
      "docs/assets/fake-text.gif",
      "docs/assets/ascii-stub.gif",
      "docs/assets/lfs-hero.png",
      "docs/assets/forged.png",
      "docs/assets/truncated.gif",
      "docs/assets/smuggled.gif",
      "docs/assets/key-smuggle.gif",
      "docs/assets/lower-key-smuggle.gif",
      "docs/assets/../../src/disguised.gif",
      "src/smuggle.mjs",
      "src/disguised.gif",
    ]);
    assert.deepEqual(mediaViolations, [
      { path: "docs/assets/fake.gif", rule: "invalid-media-asset" },
      { path: "docs/assets/fake-text.gif", rule: "invalid-media-asset" },
      { path: "docs/assets/fake-text.gif", rule: "private-managed-repo-ref" },
      { path: "docs/assets/ascii-stub.gif", rule: "invalid-media-asset" },
      { path: "docs/assets/lfs-hero.png", rule: "invalid-media-asset" },
      { path: "docs/assets/forged.png", rule: "invalid-media-asset" },
      { path: "docs/assets/truncated.gif", rule: "invalid-media-asset" },
      { path: "docs/assets/truncated.gif", rule: "private-managed-repo-ref" },
      { path: "docs/assets/smuggled.gif", rule: "private-repo-in-media" },
      { path: "docs/assets/key-smuggle.gif", rule: "private-key-in-media" },
      { path: "docs/assets/lower-key-smuggle.gif", rule: "private-key-in-media" },
      { path: "docs/assets/../../src/disguised.gif", rule: "unexpected-binary-file" },
      { path: "src/smuggle.mjs", rule: "unexpected-binary-file" },
      { path: "src/disguised.gif", rule: "unexpected-binary-file" },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stageHivraSuiteRepos fails closed on explicit nonexistent --drive-source and dangling symlinks (never silent skip) and cleans up --out on failure", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-suite-failclosed-"));
  try {
    const missingOut = path.join(parent, "missing-drive-out");
    assert.throws(
      () =>
        stageHivraSuiteRepos({
          repo: "all",
          outDir: missingOut,
          driveSourceDir: path.join(parent, "does-not-exist"),
          verify: false,
          runGitleaks: false,
        }),
      /hivra-drive source directory not found/,
    );
    assert.equal(fs.existsSync(missingOut), false, "Failed --out directory must be cleaned up");

    const danglingLink = path.join(parent, "dangling-drive");
    fs.symlinkSync("/nonexistent/drive/target", danglingLink);
    const danglingOut = path.join(parent, "dangling-drive-out");
    assert.throws(
      () =>
        stageHivraSuiteRepos({
          repo: "all",
          outDir: danglingOut,
          driveSourceDir: danglingLink,
          verify: false,
          runGitleaks: false,
        }),
      /symlinks refused/,
    );
    assert.equal(fs.existsSync(danglingOut), false, "Failed --out directory must be cleaned up on symlink error");

    // Also verify dangling symlink at default <sourceRoot>/services/hivra-drive fails closed even with skipMissingDrive: true
    const fakeSourceRoot = path.join(parent, "fake-source-root");
    fs.mkdirSync(path.join(fakeSourceRoot, "services"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, "LICENSE"), path.join(fakeSourceRoot, "LICENSE"));
    fs.symlinkSync("/nonexistent/default/drive", path.join(fakeSourceRoot, "services/hivra-drive"));
    assert.throws(
      () =>
        stageSingleSuiteRepo("hivra-drive", {
          sourceRoot: fakeSourceRoot,
          outDir: path.join(parent, "default-dangling-out"),
          skipMissingDrive: true,
          verify: false,
          runGitleaks: false,
        }),
      /symlinks refused/,
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("stageSingleSuiteRepo rejects tarballs leaking CI/test files and cleans up --out on verification failure", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-suite-cleanup-"));
  try {
    // 1. Forbidden content triggers failure and removes --out
    const badDrive = path.join(parent, "bad-drive");
    fs.mkdirSync(badDrive, { recursive: true });
    fs.writeFileSync(
      path.join(badDrive, "package.json"),
      JSON.stringify({ name: "@hivra/drive", version: "0.1.0", files: ["README.md"], scripts: { test: "node -e 'process.exit(0)'" } }),
    );
    fs.writeFileSync(path.join(badDrive, "README.md"), "Leaked canary.hermesos.cloud reference\n");
    const badOut = path.join(parent, "bad-out");
    assert.throws(
      () =>
        stageSingleSuiteRepo("hivra-drive", {
          outDir: badOut,
          driveSourceDir: badDrive,
          verify: false,
          runGitleaks: false,
        }),
      /Forbidden content/,
    );
    assert.equal(fs.existsSync(badOut), false, "Failed stageSingleSuiteRepo must remove --out");

    // 2. Package without files allowlist leaks .github/workflows/ci.yml into npm pack tarball -> rejected & cleaned up
    const leakyPackDrive = path.join(parent, "leaky-pack-drive");
    fs.mkdirSync(path.join(leakyPackDrive, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(leakyPackDrive, "package.json"),
      JSON.stringify({ name: "@hivra/drive", version: "0.1.0", scripts: { test: "node -e 'process.exit(0)'" } }),
    );
    fs.writeFileSync(path.join(leakyPackDrive, "README.md"), "# hivra-drive\n");
    fs.writeFileSync(path.join(leakyPackDrive, "test/smoke.test.mjs"), "export {};\n");
    const leakyOut = path.join(parent, "leaky-out");
    assert.throws(
      () =>
        stageSingleSuiteRepo("hivra-drive", {
          outDir: leakyOut,
          driveSourceDir: leakyPackDrive,
          verify: true,
          runGitleaks: false,
        }),
      /forbidden CI\/test files/,
    );
    assert.equal(fs.existsSync(leakyOut), false, "Failed npm pack verification must remove --out");

    // 3. Package leaking docs/assets/* into npm pack tarball -> rejected & cleaned up
    const mediaPackDrive = path.join(parent, "media-pack-drive");
    fs.mkdirSync(path.join(mediaPackDrive, "docs/assets"), { recursive: true });
    fs.writeFileSync(
      path.join(mediaPackDrive, "package.json"),
      JSON.stringify({
        name: "@hivra/drive",
        version: "0.1.0",
        files: ["README.md", "docs/"],
        scripts: { test: "node -e 'process.exit(0)'" },
      }),
    );
    fs.writeFileSync(path.join(mediaPackDrive, "README.md"), "# hivra-drive\n");
    fs.writeFileSync(
      path.join(mediaPackDrive, "docs/assets/demo.gif"),
      Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0x3b])]),
    );
    const mediaLeakyOut = path.join(parent, "media-leaky-out");
    assert.throws(
      () =>
        stageSingleSuiteRepo("hivra-drive", {
          outDir: mediaLeakyOut,
          driveSourceDir: mediaPackDrive,
          verify: true,
          runGitleaks: false,
        }),
      /forbidden docs\/assets media files/,
    );
    assert.equal(fs.existsSync(mediaLeakyOut), false, "Failed docs/assets pack verification must remove --out");
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("resolveCliImportClosure applies excludePrefixes on strict path-segment boundaries", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-suite-exclude-"));
  try {
    const cliSrc = path.join(parent, "services/hivra-cli/src");
    fs.mkdirSync(path.join(cliSrc, "cua"), { recursive: true });
    fs.writeFileSync(
      path.join(cliSrc, "entry.mjs"),
      'import "./cua/index.mjs";\nimport "./cua-helper.mjs";\n',
    );
    fs.writeFileSync(path.join(cliSrc, "cua/index.mjs"), "export const excluded = true;\n");
    fs.writeFileSync(path.join(cliSrc, "cua-helper.mjs"), "export const kept = true;\n");

    const closure = resolveCliImportClosure(parent, ["entry.mjs"], {
      excludePrefixes: ["services/hivra-cli/src/cua"],
    });
    const rels = closure.map((f) => f.rel);
    assert.deepEqual(rels, ["services/hivra-cli/src/cua-helper.mjs", "services/hivra-cli/src/entry.mjs"]);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
