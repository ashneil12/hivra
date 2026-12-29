import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertRepoVisibilityAllowed,
  parseCliArgs,
  redactSecrets,
  syncHivraSuiteRepos,
} from "./sync-hivra-suite-repos.mjs";

const WORKFLOW_PATH = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../../.github/workflows/sync-hivra-suite-repos.yml",
);

test("parseCliArgs defaults to dry-run and private visibility and rejects invalid flags", () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.repo, "all");
  assert.equal(defaults.owner, "ashneil12");
  assert.equal(defaults.branch, "main");
  assert.equal(defaults.dryRun, true);
  assert.equal(defaults.expectedVisibility, "private");
  assert.equal(defaults.tokenEnv, "HIVRA_SUITE_SYNC_TOKEN");

  assert.throws(() => parseCliArgs(["--dry-run", "--push"]), /Conflicting flags/);
  assert.throws(() => parseCliArgs(["--owner", "--push"]), /requires a value/);
  assert.throws(() => parseCliArgs(["--branch", "../main"]), /Invalid target branch/);
  assert.throws(() => parseCliArgs(["--expected-visibility", "public"]), /Invalid --expected-visibility/);
  assert.throws(() => parseCliArgs(["--repo", "hivra-unknown"]), /Invalid --repo/);
  assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown argument/);
});

test("assertRepoVisibilityAllowed fails closed on public or archived repos under private guard", () => {
  assert.doesNotThrow(() =>
    assertRepoVisibilityAllowed({ fullName: "ashneil12/hivra-vault", private: true, archived: false }, "private"),
  );
  assert.throws(
    () =>
      assertRepoVisibilityAllowed(
        { fullName: "ashneil12/hivra-vault", private: false, archived: false },
        "private",
      ),
    /Visibility guard blocked sync/,
  );
  assert.throws(
    () =>
      assertRepoVisibilityAllowed(
        { fullName: "ashneil12/hivra-vault", private: true, archived: true },
        "any",
      ),
    /archived repository/,
  );
  assert.doesNotThrow(() =>
    assertRepoVisibilityAllowed({ fullName: "ashneil12/hivra-vault", private: false, archived: false }, "any"),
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
