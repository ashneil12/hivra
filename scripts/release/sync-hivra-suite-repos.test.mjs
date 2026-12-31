import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertRepoVisibilityAllowed,
  buildGitAuthEnv,
  fetchGitHubRepoVisibility,
  parseCliArgs,
  redactSecrets,
  sanitizeToken,
  syncHivraSuiteRepos,
} from "./sync-hivra-suite-repos.mjs";

const WORKFLOW_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.github/workflows/sync-hivra-suite-repos.yml",
);

test("parseCliArgs defaults to dry-run and private visibility and rejects invalid flags", () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.repo, "all");
  assert.equal(defaults.owner, "hivra-cloud");
  assert.equal(defaults.branch, "main");
  assert.equal(defaults.dryRun, true);
  assert.equal(defaults.expectedVisibility, "private");
  assert.equal(defaults.tokenEnv, "HIVRA_SUITE_SYNC_TOKEN");

  assert.equal(parseCliArgs(["--apply"]).dryRun, false);
  assert.throws(() => parseCliArgs(["--dry-run", "--push"]), /Conflicting flags/);
  assert.throws(() => parseCliArgs(["--dry-run", "--apply"]), /Conflicting flags/);
  assert.throws(() => parseCliArgs(["--owner", "--push"]), /requires a value/);
  assert.throws(() => parseCliArgs(["--branch", "../main"]), /Invalid target branch/);
  assert.throws(() => parseCliArgs(["--expected-visibility", "public"]), /Invalid --expected-visibility/);
  assert.throws(() => parseCliArgs(["--repo", "hivra-unknown"]), /Invalid --repo/);
  assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown argument/);
});

test("assertRepoVisibilityAllowed fails closed on public or archived repos under private guard", () => {
  assert.doesNotThrow(() =>
    assertRepoVisibilityAllowed({ fullName: "hivra-cloud/hivra-vault", private: true, archived: false }, "private"),
  );
  assert.throws(
    () =>
      assertRepoVisibilityAllowed(
        { fullName: "hivra-cloud/hivra-vault", private: false, archived: false },
        "private",
      ),
    /Visibility guard blocked sync/,
  );
  assert.throws(
    () =>
      assertRepoVisibilityAllowed(
        { fullName: "hivra-cloud/hivra-vault", private: true, archived: true },
        "any",
      ),
    /archived repository/,
  );
  assert.doesNotThrow(() =>
    assertRepoVisibilityAllowed({ fullName: "hivra-cloud/hivra-vault", private: false, archived: false }, "any"),
  );
});

test("redactSecrets scrubs raw tokens and encoded auth headers", () => {
  const scrubbed = redactSecrets("fatal: auth failed for ghp_secret123 and YmFzZTY0", [
    "ghp_secret123",
    "YmFzZTY0",
  ]);
  assert.equal(scrubbed, "fatal: auth failed for [REDACTED] and [REDACTED]");
});

test("syncHivraSuiteRepos dry-run without token stages and verifies without touching remotes", async () => {
  const res = await syncHivraSuiteRepos({
    repo: "hivra-vault",
    dryRun: true,
    token: "",
    runGitleaks: false,
    requireGitleaks: false,
  });
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.visibilityMutationSupported, false);
  assert.equal(res.repos.length, 1);
  assert.equal(res.repos[0].status, "dry-run-staged-only");
  assert.equal(res.repos[0].pushed, false);
  assert.ok(res.repos[0].fileCount > 0);
});

test("syncHivraSuiteRepos fails closed on --push without token and on public repo under private guard", async () => {
  await assert.rejects(
    () =>
      syncHivraSuiteRepos({
        repo: "hivra-vault",
        dryRun: false,
        token: "",
        runGitleaks: false,
        requireGitleaks: false,
      }),
    /--push requires a GitHub token/,
  );

  await assert.rejects(
    () =>
      syncHivraSuiteRepos({
        repo: "hivra-vault",
        dryRun: false,
        token: "test-token",
        expectedVisibility: "private",
        runGitleaks: false,
        requireGitleaks: false,
        fetchRepoVisibility: async ({ owner, repoName }) => ({
          fullName: `${owner}/${repoName}`,
          private: false,
          archived: false,
          defaultBranch: "main",
        }),
      }),
    /Visibility guard blocked sync/,
  );
});

test("syncHivraSuiteRepos pushes verified tree to local bare remote and is idempotent on repeat run", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-suite-sync-test-"));
  const bareDir = path.join(tmpDir, "hivra-vault.git");
  try {
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bareDir], { stdio: "pipe" });

    const fakeMeta = async ({ owner, repoName }) => ({
      fullName: `${owner}/${repoName}`,
      private: true,
      archived: false,
      defaultBranch: "main",
    });

    // 1. Dry-run with remote reports dry-run-ready and does not push
    const dryRes = await syncHivraSuiteRepos({
      repo: "hivra-vault",
      dryRun: true,
      token: "test-token",
      runGitleaks: false,
      requireGitleaks: false,
      fetchRepoVisibility: fakeMeta,
      resolveRemoteUrl: () => bareDir,
    });
    assert.equal(dryRes.repos[0].status, "dry-run-ready");
    assert.equal(dryRes.repos[0].pushed, false);
    const refsAfterDry = execFileSync("git", ["--git-dir", bareDir, "for-each-ref"], {
      encoding: "utf8",
    }).trim();
    assert.equal(refsAfterDry, "");

    // 2. Push populates main branch cleanly
    const pushRes = await syncHivraSuiteRepos({
      repo: "hivra-vault",
      dryRun: false,
      token: "test-token",
      runGitleaks: false,
      requireGitleaks: false,
      fetchRepoVisibility: fakeMeta,
      resolveRemoteUrl: () => bareDir,
    });
    assert.equal(pushRes.repos[0].status, "pushed");
    assert.equal(pushRes.repos[0].pushed, true);
    assert.equal(pushRes.repos[0].private, true);
    assert.ok(pushRes.repos[0].commitSha);

    // Verify tracked files in bare repo include LICENSE and package.json, no .git
    const treeFiles = execFileSync(
      "git",
      ["--git-dir", bareDir, "ls-tree", "-r", "--name-only", "main"],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n");
    assert.ok(treeFiles.includes("LICENSE"));
    assert.ok(treeFiles.includes("package.json"));
    assert.ok(treeFiles.includes("README.md"));

    // 3. Repeat push is idempotent (up-to-date, zero new commit)
    const repeatRes = await syncHivraSuiteRepos({
      repo: "hivra-vault",
      dryRun: false,
      token: "test-token",
      runGitleaks: false,
      requireGitleaks: false,
      fetchRepoVisibility: fakeMeta,
      resolveRemoteUrl: () => bareDir,
    });
    assert.equal(repeatRes.repos[0].status, "up-to-date");
    assert.equal(repeatRes.repos[0].pushed, false);
    assert.equal(repeatRes.repos[0].commitSha, pushRes.repos[0].commitSha);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sync-hivra-suite-repos.yml pins all Actions to 40-char SHAs and defaults to dry-run private guard", () => {
  const yaml = readFileSync(WORKFLOW_PATH, "utf8");
  const usesMatches = [...yaml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesMatches.length >= 2, "Expected checkout and setup-node actions");
  for (const ref of usesMatches) {
    assert.match(ref, /@[0-9a-f]{40}$/, `Action must be pinned to 40-char SHA: ${ref}`);
  }
  assert.match(yaml, /persist-credentials:\s*false/);
  assert.match(yaml, /default:\s*false/);
  assert.match(yaml, /default:\s*private/);
  assert.match(yaml, /sha256sum --check --strict/);
  assert.doesNotMatch(yaml, /--force|\bgh\s+repo\s+edit\b|--visibility\s+public|"private"\s*:\s*false/i);
});

test("syncHivraSuiteRepos preserves 100755 executable bits, deletes stale files, and handles hivra-drive fail-closed + --drive-source", async () => {
  await assert.rejects(
    () =>
      syncHivraSuiteRepos({
        repo: "hivra-drive",
        dryRun: true,
        token: "",
        runGitleaks: false,
        requireGitleaks: false,
      }),
    /hivra-drive source directory not found/,
  );

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-drive-sync-exec-"));
  try {
    const fakeDrive = path.join(tmpDir, "drive-src");
    mkdirSync(path.join(fakeDrive, "bin"), { recursive: true });
    mkdirSync(path.join(fakeDrive, "test"), { recursive: true });
    writeFileSync(
      path.join(fakeDrive, "package.json"),
      JSON.stringify(
        {
          name: "@hivra/drive",
          version: "0.1.0",
          license: "Apache-2.0",
          type: "module",
          files: ["README.md", "LICENSE", "bin/"],
          scripts: { test: "node --test test/smoke.test.mjs" },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(path.join(fakeDrive, "README.md"), "# hivra-drive\n\nMounted agent workspaces.\n");
    writeFileSync(path.join(fakeDrive, "bin/hivra-drive.mjs"), "#!/usr/bin/env node\nconsole.log('ok');\n");
    chmodSync(path.join(fakeDrive, "bin/hivra-drive.mjs"), 0o755);
    writeFileSync(
      path.join(fakeDrive, "test/smoke.test.mjs"),
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("smoke", () => assert.equal(1 + 1, 2));\n',
    );

    const bareDir = path.join(tmpDir, "hivra-drive.git");
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bareDir], { stdio: "pipe" });

    // Seed stale file on remote main
    const seedDir = path.join(tmpDir, "seed");
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    execFileSync("git", ["clone", bareDir, seedDir], { stdio: "pipe", env: gitEnv });
    execFileSync("git", ["-C", seedDir, "checkout", "-b", "main"], { stdio: "pipe", env: gitEnv });
    writeFileSync(path.join(seedDir, "STALE_FILE.txt"), "stale\n");
    writeFileSync(path.join(seedDir, "README.md"), "# old executable readme\n");
    execFileSync("git", ["-C", seedDir, "add", "STALE_FILE.txt", "README.md"], { stdio: "pipe", env: gitEnv });
    execFileSync("git", ["-C", seedDir, "update-index", "--chmod=+x", "--", "README.md"], { stdio: "pipe", env: gitEnv });
    execFileSync("git", ["-C", seedDir, "commit", "-m", "seed"], { stdio: "pipe", env: gitEnv });
    execFileSync("git", ["-C", seedDir, "push", "origin", "main"], { stdio: "pipe", env: gitEnv });

    const pushRes = await syncHivraSuiteRepos({
      repo: "hivra-drive",
      driveSourceDir: fakeDrive,
      dryRun: false,
      token: "test-token",
      runGitleaks: false,
      requireGitleaks: false,
      fetchRepoVisibility: async ({ owner, repoName }) => ({
        fullName: `${owner}/${repoName}`,
        private: true,
        archived: false,
        defaultBranch: "main",
      }),
      resolveRemoteUrl: () => bareDir,
    });
    assert.equal(pushRes.repos[0].status, "pushed");

    const lsTree = execFileSync("git", ["--git-dir", bareDir, "ls-tree", "-r", "main"], {
      encoding: "utf8",
    });
    assert.equal(lsTree.includes("STALE_FILE.txt"), false, "Stale file must be removed");
    assert.match(lsTree, /^100755 blob [0-9a-f]{40}\tbin\/hivra-drive\.mjs$/m);
    assert.match(lsTree, /^100644 blob [0-9a-f]{40}\tREADME\.md$/m);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fetchGitHubRepoVisibility disables redirects, enforces timeout and exact full_name, and rejects newline tokens", async () => {
  assert.equal(sanitizeToken("  ghp_trimmed_token\n"), "ghp_trimmed_token");
  assert.throws(() => sanitizeToken("ghp_part1\nghp_part2"), /newline or control characters/);
  assert.throws(() => sanitizeToken("ghp_part1\r\nX-Injected: 1"), /newline or control characters/);

  const noTokenEnv = buildGitAuthEnv("");
  assert.equal(noTokenEnv.env.GIT_CONFIG_COUNT, "1");
  assert.equal(noTokenEnv.env.GIT_CONFIG_KEY_0, "http.followRedirects");
  assert.equal(noTokenEnv.env.GIT_CONFIG_VALUE_0, "false");

  const withTokenEnv = buildGitAuthEnv("  ghp_clean_token  ");
  assert.equal(withTokenEnv.env.GIT_CONFIG_COUNT, "2");
  assert.equal(withTokenEnv.env.GIT_CONFIG_KEY_0, "http.followRedirects");
  assert.equal(withTokenEnv.env.GIT_CONFIG_VALUE_0, "false");
  assert.equal(withTokenEnv.env.GIT_CONFIG_KEY_1, "http.https://github.com/.extraheader");
  assert.throws(() => buildGitAuthEnv("ghp_bad\ntoken"), /newline or control characters/);

  let capturedInit;
  await assert.rejects(
    () =>
      fetchGitHubRepoVisibility({
        owner: "hivra-cloud",
        repoName: "hivra-vault",
        token: "test-token",
        fetchImpl: async (_url, init) => {
          capturedInit = init;
          throw new TypeError("redirect mode is set to error");
        },
      }),
    /redirect mode is set to error/,
  );
  assert.equal(capturedInit.redirect, "error");
  assert.ok(capturedInit.signal instanceof AbortSignal);

  await assert.rejects(
    () =>
      fetchGitHubRepoVisibility({
        owner: "hivra-cloud",
        repoName: "hivra-vault",
        token: "test-token",
        fetchImpl: async () => ({
          status: 301,
          ok: false,
          json: async () => ({}),
        }),
      }),
    /failed with HTTP 301/,
  );

  await assert.rejects(
    () =>
      fetchGitHubRepoVisibility({
        owner: "hivra-cloud",
        repoName: "hivra-vault",
        token: "test-token",
        fetchImpl: async () => ({
          status: 200,
          ok: true,
          json: async () => ({
            full_name: "other-org/hivra-vault-renamed",
            private: true,
            archived: false,
            default_branch: "main",
          }),
        }),
      }),
    /identity mismatch/,
  );

  const okMeta = await fetchGitHubRepoVisibility({
    owner: "hivra-cloud",
    repoName: "hivra-vault",
    token: "test-token",
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        full_name: "hivra-cloud/hivra-vault",
        private: true,
        archived: false,
        default_branch: "main",
      }),
    }),
  });
  assert.equal(okMeta.fullName, "hivra-cloud/hivra-vault");
  assert.equal(okMeta.private, true);
});

test("syncHivraSuiteRepos --repo all --push runs two-phase preflight so zero commits land on earlier remotes if a later repo fails visibility guard", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hivra-suite-sync-twophase-"));
  const bareDirs = new Map();
  try {
    const resolveRemoteUrl = ({ repoName }) => {
      if (!bareDirs.has(repoName)) {
        const bareDir = path.join(tmpDir, `${repoName}.git`);
        execFileSync("git", ["init", "--bare", "--initial-branch=main", bareDir], { stdio: "pipe" });
        bareDirs.set(repoName, bareDir);
      }
      return bareDirs.get(repoName);
    };

    // Pre-create bare remotes for earlier repos so we can assert zero commits landed.
    for (const name of ["hivra-memory", "hivra-fleet", "hivra-vault", "hivra-mesh", "hivra-beam", "hivra-verify"]) {
      resolveRemoteUrl({ repoName: name });
    }

    const visibilityChecks = [];
    await assert.rejects(
      () =>
        syncHivraSuiteRepos({
          repo: "all",
          dryRun: false,
          token: "test-token",
          expectedVisibility: "private",
          runGitleaks: false,
          requireGitleaks: false,
          fetchRepoVisibility: async ({ owner, repoName }) => {
            visibilityChecks.push(repoName);
            return {
              fullName: `${owner}/${repoName}`,
              private: repoName !== "hivra-verify",
              archived: false,
              defaultBranch: "main",
            };
          },
          resolveRemoteUrl,
        }),
      /Visibility guard blocked sync for hivra-cloud\/hivra-verify/,
    );

    assert.ok(visibilityChecks.includes("hivra-memory"), "Expected earlier repo visibility check");
    assert.ok(visibilityChecks.includes("hivra-verify"), "Expected failing repo visibility check");

    for (const [repoName, bareDir] of bareDirs.entries()) {
      const refs = execFileSync("git", ["--git-dir", bareDir, "for-each-ref"], {
        encoding: "utf8",
      }).trim();
      assert.equal(refs, "", `Expected zero commits pushed to ${repoName} when a later repo failed preflight`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
