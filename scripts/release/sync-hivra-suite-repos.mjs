#!/usr/bin/env node
/**
 * Fail-closed monorepo-to-standalone repository sync for the 7 Hivra Suite
 * repositories (hivra-cloud/hivra-{memory,drive,fleet,vault,mesh,beam,verify}).
 *
 * Security & Governance Guarantees:
 *   - Monorepo (`hivra-cloud/hivra`) remains the single source of truth.
 *   - Defaults to `--dry-run` (stages & verifies locally without pushing).
 *   - Runs the full fail-closed `stageHivraSuiteRepos` gate (public-tree hygiene,
 *     forbidden string scan, authoritative Apache-2.0 LICENSE SHA-256 check,
 *     gitleaks secret scan, standalone unit tests, and npm pack allowlist)
 *     before touching any target repository.
 *   - NEVER flips any repository public (contains zero visibility-mutating API
 *     calls) and fails closed if a target repo is not private when
 *     `--expected-visibility private` (the default) is active.
 *   - Passes git credentials exclusively via ephemeral process environment
 *     (`GIT_CONFIG_COUNT`), never in remote URLs, CLI arguments, or disk files.
 *   - Never force-pushes; skips committing/pushing when the tree is unchanged.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SUITE_REPO_NAMES,
  stageHivraSuiteRepos,
} from "./stage-hivra-suite-repos.mjs";

const REPO_ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const EXPECTED_VISIBILITIES = new Set(["private", "any"]);

export function validateOwner(owner) {
  if (typeof owner !== "string" || !OWNER_RE.test(owner)) {
    throw new Error(`Invalid GitHub owner "${owner}".`);
  }
  return owner;
}

export function validateBranch(branch) {
  if (
    typeof branch !== "string" ||
    !BRANCH_RE.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("..") ||
    branch.includes("//")
  ) {
    throw new Error(`Invalid target branch "${branch}".`);
  }
  return branch;
}

export function validateRepoSelection(repo) {
  if (repo === "all") return repo;
  if (typeof repo !== "string" || !SUITE_REPO_NAMES.includes(repo)) {
    throw new Error(
      `Invalid --repo "${repo}". Expected "all" or one of: ${SUITE_REPO_NAMES.join(", ")}`,
    );
  }
  return repo;
}

export function validateExpectedVisibility(visibility) {
  if (typeof visibility !== "string" || !EXPECTED_VISIBILITIES.has(visibility)) {
    throw new Error(
      `Invalid --expected-visibility "${visibility}". Expected "private" or "any".`,
    );
  }
  return visibility;
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export function sanitizeToken(rawToken) {
  if (rawToken === undefined || rawToken === null) return "";
  if (typeof rawToken !== "string") {
    throw new Error("GitHub token must be a string.");
  }
  const trimmed = rawToken.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("Invalid GitHub token: newline or control characters are not allowed.");
  }
  return trimmed;
}

export function buildGitAuthEnv(token) {
  const cleanToken = sanitizeToken(token);
  const baseEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
  };
  if (!cleanToken) {
    return {
      env: {
        ...baseEnv,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.followRedirects",
        GIT_CONFIG_VALUE_0: "false",
      },
      secrets: [],
    };
  }
  const encoded = Buffer.from(`x-access-token:${cleanToken}`, "utf8").toString("base64");
  const headerValue = `AUTHORIZATION: basic ${encoded}`;
  return {
    env: {
      ...baseEnv,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.followRedirects",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_1: headerValue,
    },
    secrets: [cleanToken, encoded],
  };
}

function runGit(args, { cwd, env, secrets = [] } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    env: env || {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: os.devNull,
    },
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: redactSecrets(result.stdout || "", secrets),
    stderr: redactSecrets(result.stderr || "", secrets),
    error: result.error ? new Error(redactSecrets(result.error.message, secrets)) : null,
  };
}

function assertGitOk(args, opts) {
  const res = runGit(args, opts);
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `git ${args[0]} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`,
    );
  }
  return res.stdout.trim();
}

export async function fetchGitHubRepoVisibility({
  owner,
  repoName,
  token,
  fetchImpl = fetch,
}) {
  const validOwner = validateOwner(owner);
  if (!SUITE_REPO_NAMES.includes(repoName)) {
    throw new Error(`Refusing to query non-suite repository "${repoName}".`);
  }
  const cleanToken = sanitizeToken(token);
  if (!cleanToken) {
    throw new Error(
      "Missing GitHub token for repository visibility verification. Set HIVRA_SUITE_SYNC_TOKEN (or pass --token-env).",
    );
  }

  // Strictly read-only GET request to verify visibility; never mutates repo settings.
  // Refuses HTTP redirects so a renamed/transferred repository cannot silently redirect.
  const expectedFullName = `${validOwner}/${repoName}`;
  const url = `https://api.github.com/repos/${encodeURIComponent(validOwner)}/${encodeURIComponent(repoName)}`;
  const res = await fetchImpl(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${cleanToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "hivra-suite-sync",
    },
  });

  if (res.status !== 200) {
    throw new Error(
      `GitHub API GET ${expectedFullName} failed with HTTP ${res.status} (refusing to sync unverified repository).`,
    );
  }

  const data = await res.json();
  if (
    typeof data?.full_name !== "string" ||
    data.full_name.toLowerCase() !== expectedFullName.toLowerCase()
  ) {
    throw new Error(
      `GitHub API identity mismatch for ${expectedFullName}: got full_name="${String(data?.full_name ?? "")}" (refusing to sync renamed or transferred repository).`,
    );
  }
  if (typeof data?.private !== "boolean") {
    throw new Error(
      `GitHub API response for ${expectedFullName} did not include a boolean "private" field.`,
    );
  }
  return {
    fullName: data.full_name,
    private: data.private,
    archived: Boolean(data.archived),
    defaultBranch: String(data.default_branch || "main"),
  };
}

export function assertRepoVisibilityAllowed(repoMeta, expectedVisibility) {
  validateExpectedVisibility(expectedVisibility);
  if (!repoMeta || typeof repoMeta.private !== "boolean") {
    throw new Error("Repository visibility metadata is missing boolean private flag.");
  }
  if (repoMeta.archived) {
    throw new Error(`Refusing to sync archived repository ${repoMeta.fullName || "unknown"}.`);
  }
  if (expectedVisibility === "private" && repoMeta.private !== true) {
    throw new Error(
      `Visibility guard blocked sync for ${repoMeta.fullName || "unknown"}: repository is public (private=false) while expectedVisibility="private".`,
    );
  }
}

function assertStageChecksPassed(manifest, { requireGitleaks = true } = {}) {
  if (!manifest || manifest.status !== "staged") {
    throw new Error(`Refusing to sync unstaged manifest for ${manifest?.repoName || "unknown"}.`);
  }
  const checks = manifest.checks || {};
  const required = [
    "publicTreeHygiene",
    "forbiddenStrings",
    "npmTest",
    "npmPackDryRun",
  ];
  if (requireGitleaks) {
    required.push("gitleaks");
  }
  for (const key of required) {
    if (checks[key] !== "pass") {
      throw new Error(
        `Pre-push verification gate failed for ${manifest.repoName}: check "${key}" is "${checks[key]}" (expected "pass").`,
      );
    }
  }
  if (!requireGitleaks && checks.gitleaks !== "pass" && checks.gitleaks !== "skipped") {
    throw new Error(
      `Pre-push verification gate failed for ${manifest.repoName}: check "gitleaks" is "${checks.gitleaks}".`,
    );
  }
  if (checks.pythonTest && checks.pythonTest !== "n/a" && checks.pythonTest !== "pass") {
    throw new Error(
      `Pre-push verification gate failed for ${manifest.repoName}: check "pythonTest" is "${checks.pythonTest}".`,
    );
  }
}

function replaceWorkingTreeFromStage(stageDir, workDir) {
  for (const entry of readdirSync(workDir)) {
    if (entry === ".git") continue;
    rmSync(path.join(workDir, entry), { recursive: true, force: true });
  }

  function copyDir(src, dst) {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src)) {
      if (entry === ".git") continue;
      const srcPath = path.join(src, entry);
      const dstPath = path.join(dst, entry);
      const st = lstatSync(srcPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to sync symlink from staged tree: ${srcPath}`);
      }
      if (st.isDirectory()) {
        copyDir(srcPath, dstPath);
      } else if (st.isFile()) {
        writeFileSync(dstPath, readFileSync(srcPath));
        chmodSync(dstPath, st.mode & 0o777);
      } else {
        throw new Error(`Refusing to sync unsupported file type from staged tree: ${srcPath}`);
      }
    }
  }

  copyDir(stageDir, workDir);
}

function getSourceHeadSha(sourceRoot) {
  const res = runGit(["rev-parse", "HEAD"], { cwd: sourceRoot });
  if (res.status !== 0) {
    return "unknown";
  }
  return res.stdout.trim() || "unknown";
}

function syncSingleVerifiedRepo({
  repoName,
  stageDir,
  manifest,
  owner,
  branch,
  sourceSha,
  dryRun,
  remoteUrl,
  gitEnv,
  secrets,
  authorName,
  authorEmail,
  tmpRoot,
}) {
  const workDir = path.join(tmpRoot, `work-${repoName}`);
  const lsRemote = runGit(["ls-remote", "--heads", remoteUrl, `refs/heads/${branch}`], {
    env: gitEnv,
    secrets,
  });
  if (lsRemote.error) throw lsRemote.error;
  if (lsRemote.status !== 0) {
    throw new Error(
      `Failed to query remote ${owner}/${repoName}: ${(lsRemote.stderr || lsRemote.stdout).trim()}`,
    );
  }

  const branchExists = lsRemote.stdout.trim().length > 0;
  if (branchExists) {
    assertGitOk(
      ["clone", "--depth", "1", "--branch", branch, "--single-branch", remoteUrl, workDir],
      { env: gitEnv, secrets },
    );
  } else {
    mkdirSync(workDir, { recursive: true });
    assertGitOk(["init", "--initial-branch", branch], { cwd: workDir, env: gitEnv, secrets });
    assertGitOk(["remote", "add", "origin", remoteUrl], { cwd: workDir, env: gitEnv, secrets });
  }

  replaceWorkingTreeFromStage(stageDir, workDir);
  assertGitOk(["add", "-A"], { cwd: workDir, env: gitEnv, secrets });
  for (const file of manifest.files || []) {
    assertGitOk(
      ["update-index", file.mode === "755" ? "--chmod=+x" : "--chmod=-x", "--", file.path],
      {
        cwd: workDir,
        env: gitEnv,
        secrets,
      },
    );
  }
  const porcelain = assertGitOk(["status", "--porcelain"], {
    cwd: workDir,
    env: gitEnv,
    secrets,
  });

  if (porcelain.length === 0) {
    return {
      repoName,
      targetRepo: `${owner}/${repoName}`,
      branch,
      status: "up-to-date",
      pushed: false,
      manifestSha256: manifest.manifestSha256,
      fileCount: manifest.fileCount,
      commitSha: branchExists
        ? assertGitOk(["rev-parse", "HEAD"], { cwd: workDir, env: gitEnv, secrets })
        : null,
    };
  }

  const shortSha = sourceSha === "unknown" ? "unknown" : sourceSha.slice(0, 12);
  const commitMessage = [
    `chore(sync): mirror ${repoName} from hivra-cloud/hivra@${shortSha}`,
    "",
    `Source-Commit: hivra-cloud/hivra@${sourceSha}`,
    `Manifest-SHA256: ${manifest.manifestSha256}`,
  ].join("\n");

  assertGitOk(
    [
      "-c",
      `user.name=${authorName}`,
      "-c",
      `user.email=${authorEmail}`,
      "commit",
      "-m",
      commitMessage,
    ],
    { cwd: workDir, env: gitEnv, secrets },
  );

  const commitSha = assertGitOk(["rev-parse", "HEAD"], {
    cwd: workDir,
    env: gitEnv,
    secrets,
  });
  const changedCount = porcelain.split("\n").filter(Boolean).length;

  if (dryRun) {
    return {
      repoName,
      targetRepo: `${owner}/${repoName}`,
      branch,
      status: "dry-run-ready",
      pushed: false,
      wouldPush: true,
      filesChanged: changedCount,
      manifestSha256: manifest.manifestSha256,
      fileCount: manifest.fileCount,
      commitSha,
    };
  }

  // Strictly non-force fast-forward push to target branch.
  assertGitOk(["push", "origin", `HEAD:refs/heads/${branch}`], {
    cwd: workDir,
    env: gitEnv,
    secrets,
  });

  return {
    repoName,
    targetRepo: `${owner}/${repoName}`,
    branch,
    status: "pushed",
    pushed: true,
    filesChanged: changedCount,
    manifestSha256: manifest.manifestSha256,
    fileCount: manifest.fileCount,
    commitSha,
  };
}

export async function syncHivraSuiteRepos({
  repo = "all",
  sourceRoot = REPO_ROOT,
  driveSourceDir,
  owner = "hivra-cloud",
  branch = "main",
  dryRun = true,
  expectedVisibility = "private",
  tokenEnv = "HIVRA_SUITE_SYNC_TOKEN",
  token,
  authorName = "Hivra Suite Sync",
  authorEmail = "noreply@hivra.cloud",
  verify = true,
  runGitleaks = true,
  requireGitleaks = true,
  // Injectable hooks strictly for deterministic unit tests (never exposed as CLI flags)
  fetchRepoVisibility = fetchGitHubRepoVisibility,
  resolveRemoteUrl = ({ owner: repoOwner, repoName }) =>
    `https://github.com/${encodeURIComponent(repoOwner)}/${encodeURIComponent(repoName)}.git`,
} = {}) {
  const validRepo = validateRepoSelection(repo);
  const validOwner = validateOwner(owner);
  const validBranch = validateBranch(branch);
  const validVisibility = validateExpectedVisibility(expectedVisibility);

  if (typeof tokenEnv !== "string" || !ENV_NAME_RE.test(tokenEnv)) {
    throw new Error(`Invalid --token-env "${tokenEnv}".`);
  }

  const resolvedToken = sanitizeToken(token !== undefined ? token : process.env[tokenEnv] || "");
  if (!dryRun && !resolvedToken) {
    throw new Error(
      `--push requires a GitHub token in ${tokenEnv}. Refusing to run push without credentials.`,
    );
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "hivra-suite-sync-"));
  const stageRoot = path.join(tmpRoot, "staged");
  const { env: gitEnv, secrets } = buildGitAuthEnv(resolvedToken);

  try {
    // 1. Fail-closed local staging + full hygiene/gitleaks/test/npm-pack gate.
    // Temporarily scrub the sync token from process.env so staging/test subprocesses
    // (npm test, python3, npm pack, external --drive-source tests) never inherit it.
    const hadTokenEnv = Object.prototype.hasOwnProperty.call(process.env, tokenEnv);
    const savedTokenEnv = process.env[tokenEnv];
    delete process.env[tokenEnv];
    let staged;
    try {
      staged = stageHivraSuiteRepos({
        repo: validRepo,
        sourceRoot,
        outDir: stageRoot,
        driveSourceDir,
        check: false,
        verify,
        runGitleaks,
        requireGitleaks,
      });
    } finally {
      if (hadTokenEnv) {
        process.env[tokenEnv] = savedTokenEnv;
      } else {
        delete process.env[tokenEnv];
      }
    }

    const sourceSha = getSourceHeadSha(sourceRoot);

    // 2. Two-phase preflight: validate stage gates, staged directories, and target
    // repository visibility/identity across ALL target repos before any git push runs.
    const plannedOps = [];
    for (const manifest of staged.manifest.repos) {
      if (manifest.status === "skipped-publish-hold") {
        plannedOps.push({
          type: "result",
          result: {
            repoName: manifest.repoName,
            targetRepo: `${validOwner}/${manifest.repoName}`,
            branch: validBranch,
            status: "skipped-publish-hold",
            pushed: false,
            reason: manifest.reason,
            manifestSha256: null,
            fileCount: 0,
          },
        });
        continue;
      }

      assertStageChecksPassed(manifest, { requireGitleaks });
      const stageDir = path.join(stageRoot, manifest.repoName);
      if (!existsSync(stageDir)) {
        throw new Error(`Expected staged directory missing for ${manifest.repoName}: ${stageDir}`);
      }

      // If dry-run without a token, return verified local staging summary without remote calls.
      if (dryRun && !resolvedToken) {
        plannedOps.push({
          type: "result",
          result: {
            repoName: manifest.repoName,
            targetRepo: `${validOwner}/${manifest.repoName}`,
            branch: validBranch,
            status: "dry-run-staged-only",
            pushed: false,
            visibilityVerified: false,
            manifestSha256: manifest.manifestSha256,
            fileCount: manifest.fileCount,
            checks: manifest.checks,
          },
        });
        continue;
      }

      // Fail-closed visibility & identity check (never mutates visibility)
      const repoMeta = await fetchRepoVisibility({
        owner: validOwner,
        repoName: manifest.repoName,
        token: resolvedToken,
      });
      const expectedFullName = `${validOwner}/${manifest.repoName}`;
      if (
        typeof repoMeta?.fullName !== "string" ||
        repoMeta.fullName.toLowerCase() !== expectedFullName.toLowerCase()
      ) {
        throw new Error(
          `Repository identity mismatch for ${expectedFullName}: got "${String(repoMeta?.fullName ?? "")}".`,
        );
      }
      assertRepoVisibilityAllowed(repoMeta, validVisibility);

      plannedOps.push({
        type: "sync",
        manifest,
        stageDir,
        repoMeta,
      });
    }

    // 3. Clone, mirror verified tree, commit if changed, push only when !dryRun.
    const results = [];
    for (const op of plannedOps) {
      if (op.type === "result") {
        results.push(op.result);
        continue;
      }
      const remoteUrl = resolveRemoteUrl({
        owner: validOwner,
        repoName: op.manifest.repoName,
      });
      const synced = syncSingleVerifiedRepo({
        repoName: op.manifest.repoName,
        stageDir: op.stageDir,
        manifest: op.manifest,
        owner: validOwner,
        branch: validBranch,
        sourceSha,
        dryRun,
        remoteUrl,
        gitEnv,
        secrets,
        authorName,
        authorEmail,
        tmpRoot,
      });
      results.push({
        ...synced,
        visibilityVerified: true,
        private: op.repoMeta.private,
      });
    }

    return {
      ok: true,
      schemaVersion: 1,
      dryRun,
      expectedVisibility: validVisibility,
      visibilityMutationSupported: false,
      owner: validOwner,
      branch: validBranch,
      sourceCommit: sourceSha,
      repos: results,
    };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function parseCliArgs(argv) {
  const opts = {
    repo: "all",
    owner: "hivra-cloud",
    branch: "main",
    driveSourceDir: undefined,
    dryRun: true,
    expectedVisibility: "private",
    tokenEnv: "HIVRA_SUITE_SYNC_TOKEN",
  };
  let sawDryRun = false;
  let sawPush = false;

  const readFlagValue = (flag, index) => {
    const val = argv[index + 1];
    if (val === undefined || val === "" || val.startsWith("-")) {
      throw new Error(`Flag ${flag} requires a value.`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") {
      opts.repo = readFlagValue(arg, i);
      i += 1;
    } else if (arg === "--owner") {
      opts.owner = readFlagValue(arg, i);
      i += 1;
    } else if (arg === "--branch") {
      opts.branch = readFlagValue(arg, i);
      i += 1;
    } else if (arg === "--drive-source") {
      opts.driveSourceDir = readFlagValue(arg, i);
      i += 1;
    } else if (arg === "--expected-visibility") {
      opts.expectedVisibility = readFlagValue(arg, i);
      i += 1;
    } else if (arg === "--token-env") {
      opts.tokenEnv = readFlagValue(arg, i);
      i += 1;
    } else if (arg === "--dry-run") {
      sawDryRun = true;
      opts.dryRun = true;
    } else if (arg === "--push" || arg === "--apply") {
      sawPush = true;
      opts.dryRun = false;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (sawDryRun && sawPush) {
    throw new Error("Conflicting flags: cannot pass both --dry-run and --push.");
  }

  validateRepoSelection(opts.repo);
  validateOwner(opts.owner);
  validateBranch(opts.branch);
  validateExpectedVisibility(opts.expectedVisibility);
  if (!ENV_NAME_RE.test(opts.tokenEnv)) {
    throw new Error(`Invalid --token-env "${opts.tokenEnv}".`);
  }

  return opts;
}

const isMain =
  process.argv[1] &&
  realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  let tokenEnvName = "HIVRA_SUITE_SYNC_TOKEN";
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    tokenEnvName = opts.tokenEnv || tokenEnvName;
    if (opts.help) {
      console.log(
        [
          "Usage: node scripts/release/sync-hivra-suite-repos.mjs [options]",
          "",
          "Options:",
          "  --repo <all|hivra-memory|hivra-drive|hivra-fleet|hivra-vault|hivra-mesh|hivra-beam|hivra-verify>",
          "  --owner <github-owner>                 Default: hivra-cloud",
          "  --branch <branch>                      Default: main",
          "  --drive-source <dir>                   Optional local path to services/hivra-drive",
          "  --expected-visibility <private|any>    Default: private (never mutates visibility)",
          "  --token-env <ENV_VAR>                  Default: HIVRA_SUITE_SYNC_TOKEN",
          "  --dry-run                              Stage & verify without pushing (default)",
          "  --push, --apply                        Push verified standalone trees to target repos",
        ].join("\n"),
      );
      process.exit(0);
    }
    const result = await syncHivraSuiteRepos(opts);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    const rawToken = process.env[tokenEnvName] || "";
    const trimmedToken = rawToken.trim();
    const secrets = [];
    for (const candidate of new Set([rawToken, trimmedToken])) {
      if (candidate) {
        secrets.push(
          candidate,
          Buffer.from(`x-access-token:${candidate}`, "utf8").toString("base64"),
        );
      }
    }
    console.error(`ERROR: ${redactSecrets(err?.message || err, secrets)}`);
    process.exit(1);
  }
}
