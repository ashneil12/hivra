import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  assertSafeStageDir,
  isVerifiedMediaAsset,
  parseStageArgs,
  scanForbiddenStandaloneContent,
  stageHivraSandboxRepo,
} from "./stage-hivra-sandbox-repo.mjs";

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
const STAGE_SCRIPT = path.join(REPO_ROOT, "scripts/release/stage-hivra-sandbox-repo.mjs");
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

test("parseStageArgs rejects unknown flags and missing --out values and accepts --out=<dir>", () => {
  assert.throws(() => parseStageArgs(["--bogus"]), /Unsupported argument/);
  assert.throws(() => parseStageArgs(["--out"]), /Missing value/);
  assert.throws(() => parseStageArgs(["--out", "--verify"]), /Missing value/);
  assert.throws(() => parseStageArgs(["--out="]), /Missing value/);
  assert.throws(() => parseStageArgs(["--out=   "]), /Missing value/);
  assert.equal(parseStageArgs(["--out=/tmp/example"]).outDir, "/tmp/example");
  assert.equal(parseStageArgs(["--verify"]).verify, true);
});

test("stageHivraSandboxRepo stages deterministically with demo.gif excluded from npm pack, pins CI SHAs, and keeps PUBLISH HOLD (0 remotes)", () => {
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
    assert.equal(r1.manifest.checks.demoGif, "pass");
    if (HAS_GITLEAKS) {
      assert.equal(r1.manifest.checks.gitleaks, "pass");
    }
    assert.equal(r1.manifest.checks.npmTest, "pass");
    assert.equal(r1.manifest.checks.cliSmoke, "pass");
    assert.equal(r1.manifest.checks.npmPackDryRun, "pass");
    // Byte-for-byte deterministic manifest hash across two independent stage runs
    assert.equal(r1.manifest.manifestSha256, r2.manifest.manifestSha256);

    // Confirm docs/assets/demo.gif and hero-{dark,light}.png are staged and bin/hivra-sandbox.mjs is executable (755)
    const demoEntry = r1.manifest.files.find((f) => f.path === "docs/assets/demo.gif");
    assert.ok(demoEntry, "docs/assets/demo.gif must be staged");
    assert.ok(demoEntry.bytes > 14 && demoEntry.bytes <= 3 * 1024 * 1024);
    assert.ok(r1.manifest.files.find((f) => f.path === "docs/assets/hero-dark.png"), "docs/assets/hero-dark.png must be staged");
    assert.ok(r1.manifest.files.find((f) => f.path === "docs/assets/hero-light.png"), "docs/assets/hero-light.png must be staged");
    const binEntry = r1.manifest.files.find((f) => f.path === "bin/hivra-sandbox.mjs");
    assert.equal(binEntry?.mode, "755");

    // Confirm docs/assets/demo.gif is strictly excluded from npm pack tarball
    const packOut = execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: out1, encoding: "utf8" });
    const packedPaths = JSON.parse(packOut)[0].files.map((f) => f.path);
    assert.equal(
      packedPaths.some((p) => p.startsWith("docs/assets/")),
      false,
      "docs/assets/ must be excluded from npm tarball",
    );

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

    // Confirm CLI --verify without --out runs cleanly via ephemeral temp dir
    const cliArgs = [STAGE_SCRIPT, "--verify"];
    if (!HAS_GITLEAKS) cliArgs.push("--allow-missing-gitleaks");
    const verifyRes = spawnSync(process.execPath, cliArgs, {
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.equal(verifyRes.status, 0, verifyRes.stderr);
    const verifyJson = JSON.parse(verifyRes.stdout);
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.outDir, null);
    assert.equal(verifyJson.checks.demoGif, "pass");
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("scanForbiddenStandaloneContent blocks dead npx @hivra/* commands, leaked domains/repos, em-dashes, internal engines, license names, and smuggled media", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-forbid-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "README.md"),
      "Run npm install -g @hivra/sandbox or npx --yes @hivra/sandbox on gVisor \u2014 MIT / Apache public domain on hermesos.cloud from ashneil12/hivra-cloud\n",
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
      "unpublished-npx-package-in-copy",
    ]);

    fs.mkdirSync(path.join(tmp, "docs/assets"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    const validGif = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0x3b])]);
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
    fs.writeFileSync(path.join(tmp, "docs/assets/demo.gif"), validGif);
    fs.writeFileSync(path.join(tmp, "docs/assets/fake.gif"), Buffer.from("NOTGIF\0ashneil12/hivra-cloud"));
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
    fs.writeFileSync(path.join(tmp, "docs/assets/hero-dark.png"), makeValidPng(1280, 640));
    fs.writeFileSync(path.join(tmp, "docs/assets/smuggled.gif"), smuggledGif);
    fs.writeFileSync(path.join(tmp, "docs/assets/key-smuggle.gif"), keyGif);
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
      "docs/assets/ascii-stub.gif",
      "docs/assets/lfs-hero.png",
      "docs/assets/forged.png",
      "docs/assets/smuggled.gif",
      "docs/assets/key-smuggle.gif",
      "docs/assets/../../src/disguised.gif",
      "src/smuggle.mjs",
      "src/disguised.gif",
    ]);
    assert.deepEqual(mediaViolations, [
      { path: "docs/assets/fake.gif", rule: "invalid-media-asset" },
      { path: "docs/assets/ascii-stub.gif", rule: "invalid-media-asset" },
      { path: "docs/assets/lfs-hero.png", rule: "invalid-media-asset" },
      { path: "docs/assets/forged.png", rule: "invalid-media-asset" },
      { path: "docs/assets/smuggled.gif", rule: "private-repo-in-media" },
      { path: "docs/assets/key-smuggle.gif", rule: "private-key-in-media" },
      { path: "docs/assets/../../src/disguised.gif", rule: "unexpected-binary-file" },
      { path: "src/smuggle.mjs", rule: "unexpected-binary-file" },
      { path: "src/disguised.gif", rule: "unexpected-binary-file" },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stageHivraSandboxRepo fails closed and cleans up --out if docs/assets/demo.gif is missing or tarball leaks docs/assets", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-sbx-failclosed-"));
  try {
    const fakeRoot = path.join(parent, "fake-repo");
    const fakePkg = path.join(fakeRoot, "services/hivra-sandbox");
    fs.mkdirSync(path.join(fakePkg, "bin"), { recursive: true });
    fs.mkdirSync(path.join(fakePkg, "src"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, "LICENSE"), path.join(fakeRoot, "LICENSE"));
    fs.copyFileSync(path.join(REPO_ROOT, ".gitleaks.toml"), path.join(fakeRoot, ".gitleaks.toml"));
    fs.writeFileSync(path.join(fakePkg, "bin/hivra-sandbox.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.writeFileSync(path.join(fakePkg, "src/cli.mjs"), "export {};\n");
    fs.writeFileSync(path.join(fakePkg, "README.md"), "# hivra-sandbox\n");
    fs.writeFileSync(
      path.join(fakePkg, "package.json"),
      JSON.stringify({ name: "@hivra/sandbox", version: "0.1.0", files: ["bin/", "src/", "README.md", "LICENSE"] }),
    );

    const outMissingGif = path.join(parent, "out-missing-gif");
    assert.throws(
      () =>
        stageHivraSandboxRepo({
          sourceRoot: fakeRoot,
          outDir: outMissingGif,
          verify: false,
          runGitleaks: false,
        }),
      /requires docs\/assets\/demo\.gif/,
    );
    assert.equal(fs.existsSync(outMissingGif), false, "Failed --out directory must be cleaned up");

    // Now add a valid GIF without hero PNGs -> fails closed & cleans up --out
    fs.mkdirSync(path.join(fakePkg, "docs/assets"), { recursive: true });
    const validGif = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0x3b])]);
    const validPng = makeValidPng(1280, 640);
    fs.writeFileSync(path.join(fakePkg, "docs/assets/demo.gif"), validGif);
    fs.writeFileSync(path.join(fakePkg, "README.md"), "# hivra-sandbox\n\n![Demo](docs/assets/demo.gif)\n");
    const outMissingHero = path.join(parent, "out-missing-hero");
    assert.throws(
      () =>
        stageHivraSandboxRepo({
          sourceRoot: fakeRoot,
          outDir: outMissingHero,
          verify: false,
          runGitleaks: false,
        }),
      /requires docs\/assets\/hero-dark\.png/,
    );
    assert.equal(fs.existsSync(outMissingHero), false, "Missing hero PNG must remove --out");

    // Corrupt hero PNG magic bytes -> fails closed & cleans up --out
    fs.writeFileSync(path.join(fakePkg, "docs/assets/hero-dark.png"), Buffer.from("NOT_A_PNG"));
    fs.writeFileSync(path.join(fakePkg, "docs/assets/hero-light.png"), validPng);
    fs.writeFileSync(
      path.join(fakePkg, "README.md"),
      "# hivra-sandbox\n\n![Hero Dark](docs/assets/hero-dark.png)\n![Hero Light](docs/assets/hero-light.png)\n![Demo](docs/assets/demo.gif)\n",
    );
    const outBadHero = path.join(parent, "out-bad-hero");
    assert.throws(
      () =>
        stageHivraSandboxRepo({
          sourceRoot: fakeRoot,
          outDir: outBadHero,
          verify: false,
          runGitleaks: false,
        }),
      /failed PNG magic-byte validation/,
    );
    assert.equal(fs.existsSync(outBadHero), false, "Invalid hero PNG must remove --out");

    // Oversized hero PNG (> 2 MB) -> fails closed & cleans up --out
    fs.writeFileSync(
      path.join(fakePkg, "docs/assets/hero-dark.png"),
      makeValidPng(1280, 640, Buffer.alloc(2 * 1024 * 1024)),
    );
    const outOversizedHero = path.join(parent, "out-oversized-hero");
    assert.throws(
      () =>
        stageHivraSandboxRepo({
          sourceRoot: fakeRoot,
          outDir: outOversizedHero,
          verify: false,
          runGitleaks: false,
        }),
      /exceeds 2 MB limit/,
    );
    assert.equal(fs.existsSync(outOversizedHero), false, "Oversized hero PNG must remove --out");

    // Now write valid hero PNGs, but leak docs/assets into package.json files[] -> verify rejects and cleans up --out
    fs.writeFileSync(path.join(fakePkg, "docs/assets/hero-dark.png"), validPng);
    fs.writeFileSync(
      path.join(fakePkg, "bin/hivra-sandbox.mjs"),
      [
        "#!/usr/bin/env node",
        'const a = process.argv[2];',
        'if (a === "--version") console.log(JSON.stringify({ ok: true, version: "0.1.0" }));',
        'else if (a === "providers") console.log(JSON.stringify({ ok: true, providers: [1,2,3,4,5,6] }));',
        'else if (a === "tiers") console.log(JSON.stringify({ ok: true, tiers: [1,2,3] }));',
      ].join("\n"),
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakePkg, "package.json"),
      JSON.stringify({
        name: "@hivra/sandbox",
        version: "0.1.0",
        files: ["bin/", "src/", "docs/", "README.md", "LICENSE"],
        scripts: { test: "node -e 'process.exit(0)'" },
      }),
    );
    const outLeakyPack = path.join(parent, "out-leaky-pack");
    assert.throws(
      () =>
        stageHivraSandboxRepo({
          sourceRoot: fakeRoot,
          outDir: outLeakyPack,
          verify: true,
          runGitleaks: false,
        }),
      /forbidden docs\/assets/,
    );
    assert.equal(fs.existsSync(outLeakyPack), false, "Failed npm pack verification must remove --out");

    // Overlapping root file (SECURITY.md) inside package dir is deduplicated in manifest.files
    fs.writeFileSync(path.join(fakePkg, "SECURITY.md"), "Custom draft\n");
    fs.writeFileSync(
      path.join(fakePkg, "package.json"),
      JSON.stringify({
        name: "@hivra/sandbox",
        version: "0.1.0",
        files: ["bin/", "src/", "README.md", "LICENSE", "SECURITY.md"],
        scripts: { test: "node -e 'process.exit(0)'" },
      }),
    );
    const outDedup = path.join(parent, "out-dedup");
    const dedupRes = stageHivraSandboxRepo({
      sourceRoot: fakeRoot,
      outDir: outDedup,
      verify: false,
      runGitleaks: false,
    });
    const secEntries = dedupRes.manifest.files.filter((f) => f.path === "SECURITY.md");
    assert.equal(secEntries.length, 1, "Overlapping root files must be deduplicated in staged manifest");

    // Caller GIT_DIR / GIT_INDEX_FILE env vars never pollute caller repo when staging runs in a git hook
    const callerRepo = path.join(parent, "caller-repo");
    fs.mkdirSync(callerRepo, { recursive: true });
    execFileSync("git", ["-C", callerRepo, "init", "-b", "main"], { stdio: "pipe" });
    const outHook = path.join(parent, "out-hook");
    const hookRes = spawnSync(
      process.execPath,
      [STAGE_SCRIPT, "--out", outHook, "--no-verify", "--allow-missing-gitleaks"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_NO_WARNINGS: "1",
          GIT_DIR: path.join(callerRepo, ".git"),
          GIT_WORK_TREE: callerRepo,
          GIT_INDEX_FILE: path.join(callerRepo, ".git/index"),
        },
      },
    );
    assert.equal(hookRes.status, 0, hookRes.stderr);
    const callerStatus = execFileSync("git", ["-C", callerRepo, "status", "--porcelain"], { encoding: "utf8" }).trim();
    assert.equal(callerStatus, "", "Staging script must not pollute caller git index when GIT_DIR is set");

    // Regular .git file (e.g. git worktree/submodule pointer) inside package source tree is refused
    fs.writeFileSync(path.join(fakePkg, ".git"), "gitdir: /tmp/nonexistent\n");
    const outDotGitFile = path.join(parent, "out-dotgit-file");
    assert.throws(
      () =>
        stageHivraSandboxRepo({
          sourceRoot: fakeRoot,
          outDir: outDotGitFile,
          verify: false,
          runGitleaks: false,
        }),
      /Refusing unexpected "\.git"/,
    );
    assert.equal(fs.existsSync(outDotGitFile), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
