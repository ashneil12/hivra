#!/usr/bin/env node
"use strict";

/**
 * Unified local & CI preflight runner (`npm run preflight` from `dashboard/`).
 *
 * Runs every mechanical L1/L2/L3 guard, diff-scoped secret scan, lint, and
 * typecheck sequentially before a pull request reaches code review or CI.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const GITLEAKS_CHANGED_FILES_FIX_HINT =
  'Fix-hint: Replace high-entropy literals (e.g. 16-hex tokens) with low-entropy placeholders (such as "test-placeholder") or assemble synthetic fixtures dynamically at runtime. If already committed, amend or squash it out of branch history before pushing.';
const GITLEAKS_COMMITS_FIX_HINT =
  "Fix-hint: A secret or high-entropy literal exists in branch commit history. Amend or squash the offending commit instead of stacking a removal commit on top.";

const DASHBOARD_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DASHBOARD_DIR, "..");

const USAGE_TEXT = [
  "Usage: npm run preflight -- [options]",
  "",
  "Options:",
  "  --base <git-ref>          Base commit/ref for diff-scoped checks (default: origin/canary, origin/main, canary, main, or HEAD)",
  "  --fail-fast               Stop immediately after the first failing step",
  "  --allow-missing-gitleaks  Skip gitleaks steps when the gitleaks binary is not installed",
  "  --skip-heavy              Skip jest:related, lint, and typecheck steps",
  "  -h, --help                Show this help message",
].join("\n");

/**
 * @param {Record<string, string | undefined>} [baseEnv]
 */
function sanitizedGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of [
    "GIT_DIR", "GIT_WORK_TREE", "GIT_PREFIX", "GIT_INDEX_FILE",
    "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "HIVRA_PR_BLOAT_HOTFIX_EXEMPT",
  ]) delete env[k];
  return env;
}

function resolveCommitSha(repoRoot, ref) {
  const res = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: repoRoot,
    env: sanitizedGitEnv(),
    encoding: "utf8",
  });
  if (res.status !== 0) return null;
  const sha = (res.stdout || "").trim();
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
}

function gitRefExists(repoRoot, ref) {
  return resolveCommitSha(repoRoot, ref) !== null;
}

/**
 * @param {string} repoRoot
 * @param {string | null} [explicitBase]
 * @param {Record<string, string | undefined>} [env]
 */
function resolveBaseRef(repoRoot, explicitBase, env = process.env) {
  const requested = explicitBase || env.HIVRA_PREFLIGHT_BASE || null;
  if (requested) {
    if (requested.startsWith("-")) {
      throw new Error(`Invalid preflight --base ref: "${requested}" must not start with "-".`);
    }
    if (!gitRefExists(repoRoot, requested)) {
      throw new Error(
        `Invalid preflight --base ref: "${requested}" does not resolve to a git commit.`
      );
    }
    return requested;
  }
  for (const candidate of ["origin/canary", "origin/main", "canary", "main"]) {
    if (gitRefExists(repoRoot, candidate)) return candidate;
  }
  return "HEAD";
}

function hasCommitsSince(repoRoot, baseRef) {
  const res = spawnSync("git", ["rev-list", "--count", `${baseRef}..HEAD`], {
    cwd: repoRoot,
    env: sanitizedGitEnv(),
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`Failed to compute commit count for ${baseRef}..HEAD (exit ${res.status}).`);
  }
  const count = Number.parseInt((res.stdout || "").trim(), 10);
  return Number.isFinite(count) && count > 0;
}

const DASHBOARD_SRC_CODE_RE = /^dashboard\/src\/.+\.(?:[cm]?[jt]sx?)$/i;

/**
 * Collects repository-relative paths under `pathPrefix` across `baseRef...HEAD`
 * (falling back to `baseRef..HEAD` on shallow clones without a merge-base),
 * staged index, unstaged worktree, and untracked files using NUL-delimited `-z`
 * output so spaces/non-ASCII paths are never git-quoted.
 */
function collectChangedRepoFiles(repoRoot, baseRef, pathPrefix, options = {}) {
  const includeDeleted = Boolean(options.includeDeleted);
  const diffFilterArgs = includeDeleted ? [] : ["--diff-filter=ACMR"];
  const env = sanitizedGitEnv();
  const runGit = (args) =>
    spawnSync("git", args, {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });

  // Try 3-dot merge-base diff first; fall back to 2-dot diff on shallow clones without merge-base.
  let branchDiff = runGit(["diff", "--name-only", "-z", ...diffFilterArgs, `${baseRef}...HEAD`, "--", pathPrefix]);
  if (branchDiff.status !== 0) {
    branchDiff = runGit(["diff", "--name-only", "-z", ...diffFilterArgs, `${baseRef}..HEAD`, "--", pathPrefix]);
  }

  const results = [
    branchDiff,
    runGit(["diff", "--name-only", "-z", ...diffFilterArgs, "--cached", "--", pathPrefix]),
    runGit(["diff", "--name-only", "-z", ...diffFilterArgs, "--", pathPrefix]),
    runGit(["ls-files", "--others", "--exclude-standard", "-z", "--", pathPrefix]),
  ];

  const found = new Set();
  for (const res of results) {
    if (!res || res.status !== 0) continue;
    for (const rawEntry of String(res.stdout || "").split("\0")) {
      const rel = rawEntry.replace(/\\/g, "/");
      if (!rel) continue;
      if (includeDeleted || fs.existsSync(path.join(repoRoot, rel))) {
        found.add(rel);
      }
    }
  }
  return [...found].sort();
}

/**
 * Collects changed/added `dashboard/src/**` source files as dashboard-relative `src/...` paths
 * for `jest --findRelatedTests`.
 */
function collectChangedDashboardSrcFiles(repoRoot, baseRef, options = {}) {
  const rawPaths = Array.isArray(options.changedDashboardSrcFiles)
    ? options.changedDashboardSrcFiles
    : collectChangedRepoFiles(repoRoot, baseRef, "dashboard/src", { includeDeleted: false });
  const normalized = new Set();
  for (const raw of rawPaths) {
    const clean = String(raw || "").trim().replace(/\\/g, "/");
    if (!clean) continue;
    if (DASHBOARD_SRC_CODE_RE.test(clean)) {
      normalized.add(clean.slice("dashboard/".length));
    } else if (/^src\/.+\.(?:[cm]?[jt]sx?)$/i.test(clean)) {
      normalized.add(clean);
    }
  }
  return [...normalized].sort();
}

/**
 * Collects changed/added/deleted `.github/workflows/**` files to gate workflow action-inventory checks.
 */
function collectChangedWorkflowFiles(repoRoot, baseRef, options = {}) {
  const rawPaths = Array.isArray(options.changedWorkflowFiles)
    ? options.changedWorkflowFiles
    : collectChangedRepoFiles(repoRoot, baseRef, ".github/workflows", { includeDeleted: true });
  return rawPaths
    .map((p) => String(p || "").trim().replace(/\\/g, "/"))
    .filter((p) => /^\.github\/workflows\/.+\.ya?ml$/i.test(p))
    .sort();
}

function runGitleaksChangedFiles(options) {
  const {
    repoRoot,
    baseRef,
    gitleaksConfig,
    gitleaksIgnore,
    changedFiles,
    env,
    spawnFn = spawnSync,
    stdio = "inherit",
  } = options;
  const files = Array.isArray(changedFiles)
    ? changedFiles
    : collectChangedRepoFiles(repoRoot, baseRef, ".", { includeDeleted: false });
  const resolvedRoot = path.resolve(repoRoot);
  const copyTargets = [];
  for (const rawRel of files) {
    const rel = String(rawRel || "").trim().replace(/\\/g, "/");
    if (!rel || rel.startsWith("/") || rel.split("/").includes("..")) continue;
    const srcPath = path.resolve(resolvedRoot, rel);
    if (!srcPath.startsWith(`${resolvedRoot}${path.sep}`)) continue;
    let stat;
    try {
      stat = fs.lstatSync(srcPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    copyTargets.push({ rel, srcPath });
  }
  if (copyTargets.length === 0) {
    return { status: 0 };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-preflight-gitleaks-"));
  try {
    for (const { rel, srcPath } of copyTargets) {
      const dstPath = path.join(tempDir, rel);
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }
    const dirArgs = ["dir", ".", "--config", gitleaksConfig];
    if (gitleaksIgnore && fs.existsSync(gitleaksIgnore)) {
      dirArgs.push("--gitleaks-ignore-path", gitleaksIgnore);
    }
    dirArgs.push("--redact=100", "--max-archive-depth", "2", "--max-decode-depth", "3");
    return spawnFn("gitleaks", dirArgs, {
      cwd: tempDir,
      stdio,
      env,
      shell: false,
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function hasBinary(bin) {
  const lookup = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(lookup, [bin], { stdio: "ignore" });
  return res.status === 0;
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 */
function resolveNpmRunner(env = process.env, platform = process.platform) {
  const npmExecPath = env.npm_execpath;
  if (npmExecPath && /\.(c|m)?js$/i.test(npmExecPath) && fs.existsSync(npmExecPath)) {
    return { cmd: process.execPath, prefixArgs: [npmExecPath], shell: false };
  }
  if (platform === "win32") {
    return { cmd: "npm.cmd", prefixArgs: [], shell: true };
  }
  return { cmd: "npm", prefixArgs: [], shell: false };
}

function appendNodeOption(existing, flag) {
  const current = String(existing || "").trim();
  if (!current) return flag;
  const tokens = current.split(/\s+/);
  if (tokens.includes(flag)) return current;
  return `${current} ${flag}`;
}

function resolveJestRunner(dashboardDir, platform = process.platform) {
  try {
    const jestBin = require.resolve("jest/bin/jest", { paths: [dashboardDir] });
    return { cmd: process.execPath, prefixArgs: [jestBin], shell: false };
  } catch {
    if (platform === "win32") {
      return { cmd: "npx.cmd", prefixArgs: ["--no-install", "jest"], shell: true };
    }
    return { cmd: "npx", prefixArgs: ["--no-install", "jest"], shell: false };
  }
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 */
function parseArgs(argv, env = process.env) {
  const opts = {
    base: null,
    failFast: false,
    allowMissingGitleaks: env.HIVRA_PREFLIGHT_ALLOW_MISSING_GITLEAKS === "1",
    skipHeavy: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--base") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --base <git-ref>.");
      }
      opts.base = next;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const val = arg.slice("--base=".length);
      if (!val || val.startsWith("-")) {
        throw new Error("Missing value for --base=<git-ref>.");
      }
      opts.base = val;
    } else if (arg === "--fail-fast") {
      opts.failFast = true;
    } else if (arg === "--allow-missing-gitleaks") {
      opts.allowMissingGitleaks = true;
    } else if (arg === "--skip-heavy") {
      opts.skipHeavy = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown preflight flag: "${arg}".`);
    } else {
      throw new Error(
        `Unexpected positional argument: "${arg}". Use --base <git-ref> to set the base ref.`
      );
    }
  }
  return opts;
}

function buildPreflightPlan(options = {}) {
  const dashboardDir = options.dashboardDir || DASHBOARD_DIR;
  const repoRoot = options.repoRoot || REPO_ROOT;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const pkgPath = path.join(dashboardDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const scripts = pkg.scripts || {};
  const baseRef = resolveBaseRef(repoRoot, options.base || null, env);
  const baseSha = resolveCommitSha(repoRoot, baseRef) || baseRef;

  const npmRunner = resolveNpmRunner(env, platform);
  const jestRunner = options.jestRunner || resolveJestRunner(dashboardDir, platform);
  const npmStep = (name, npmArgs, extra = {}) => ({
    name,
    cmd: npmRunner.cmd,
    args: [...npmRunner.prefixArgs, ...npmArgs],
    cwd: dashboardDir,
    shell: npmRunner.shell,
    optional: false,
    skipReason: undefined,
    ...extra,
  });

  const safeNpmBaseRef = npmRunner.shell ? baseSha : baseRef;

  /**
   * @type {Array<{
   *   name: string;
   *   cmd?: string;
   *   args?: string[];
   *   cwd?: string;
   *   env?: Record<string, string>;
   *   shell?: boolean;
   *   optional: boolean;
   *   skipReason?: string;
   * }>}
   */
  const steps = [
    {
      name: "public-tree-hygiene",
      cmd: process.execPath,
      args: [path.join(repoRoot, "scripts", "release", "public-tree-hygiene.mjs")],
      cwd: dashboardDir,
      shell: false,
      optional: !fs.existsSync(path.join(repoRoot, "scripts", "release", "public-tree-hygiene.mjs")),
    },
    npmStep("guard:slop-ratchet", ["run", "guard:slop-ratchet", "--", "--base", safeNpmBaseRef, "--head", "HEAD"], {
      optional: !scripts["guard:slop-ratchet"],
    }),
    npmStep("guard:feature-map", ["run", "guard:feature-map"], {
      optional: !scripts["guard:feature-map"],
    }),
    npmStep("guard:workflow-hygiene", ["run", "guard:workflow-hygiene"], {
      optional: !scripts["guard:workflow-hygiene"],
    }),
    npmStep("guard:hot-surfaces", ["run", "guard:hot-surfaces", "--", "--base", safeNpmBaseRef, "--head", "HEAD"], {
      optional: !scripts["guard:hot-surfaces"],
    }),
    npmStep("db:types:check", ["run", "db:types:check"], {
      optional: !scripts["db:types:check"],
      skipReason: "db:types:check script not present in this repository",
    }),
    {
      name: "check-test-wiring",
      cmd: process.execPath,
      args: [path.join(dashboardDir, "scripts", "check-test-wiring.cjs")],
      cwd: dashboardDir,
      shell: false,
      optional: !fs.existsSync(path.join(dashboardDir, "scripts", "check-test-wiring.cjs")),
    },
    {
      name: "check-supabase-migration-hygiene",
      cmd: process.execPath,
      args: [
        path.join(dashboardDir, "scripts", "check-supabase-migration-hygiene.cjs"),
        "--base",
        baseRef,
        "--head",
        "HEAD",
      ],
      cwd: dashboardDir,
      shell: false,
      optional: !fs.existsSync(
        path.join(dashboardDir, "scripts", "check-supabase-migration-hygiene.cjs")
      ),
    },
    {
      name: "token-geo-surfaces",
      cmd: jestRunner.cmd,
      args: [
        ...jestRunner.prefixArgs,
        "--runTestsByPath",
        "src/lib/compliance/__tests__/token-geo-surfaces.test.ts",
        "--no-coverage",
      ],
      cwd: dashboardDir,
      shell: jestRunner.shell,
      optional: !fs.existsSync(
        path.join(dashboardDir, "src", "lib", "compliance", "__tests__", "token-geo-surfaces.test.ts")
      ),
    },
    {
      name: "user-copy-vocabulary",
      cmd: jestRunner.cmd,
      args: [
        ...jestRunner.prefixArgs,
        "--runTestsByPath",
        "src/__tests__/user-copy-vocabulary.test.ts",
        "--no-coverage",
      ],
      cwd: dashboardDir,
      shell: jestRunner.shell,
      optional: !fs.existsSync(
        path.join(dashboardDir, "src", "__tests__", "user-copy-vocabulary.test.ts")
      ),
    },
    {
      name: "compare-global-framing",
      cmd: jestRunner.cmd,
      args: [
        ...jestRunner.prefixArgs,
        "--runTestsByPath",
        "src/lib/compare/__tests__/global-framing-guard.test.ts",
        "--no-coverage",
      ],
      cwd: dashboardDir,
      shell: jestRunner.shell,
      optional: !fs.existsSync(
        path.join(dashboardDir, "src", "lib", "compare", "__tests__", "global-framing-guard.test.ts")
      ),
      skipReason: "compare global-framing guard not present in this repository",
    },
    npmStep("verify:formal", ["run", "verify:formal"], {
      optional: !scripts["verify:formal"],
    }),
  ];

  // Diff-scoped workflow action-inventory check whenever `.github/workflows/*.yml` changes
  const workflowInventoryTest = path.join(repoRoot, "scripts", "release", "public-release-metadata.test.mjs");
  const changedWorkflows = collectChangedWorkflowFiles(repoRoot, baseRef, options);
  if (changedWorkflows.length > 0 && fs.existsSync(workflowInventoryTest)) {
    steps.push({
      name: "workflow-inventory",
      cmd: process.execPath,
      args: ["--test", workflowInventoryTest],
      cwd: repoRoot,
      shell: false,
      optional: false,
    });
  }

  // Diff-scoped gitleaks: scan commits since baseRef (when present), all changed+untracked
  // files via `gitleaks dir` (matching CI Current tree safety verbatim), AND staged/worktree diffs.
  const gitleaksConfig = path.join(repoRoot, ".gitleaks.toml");
  const gitleaksIgnore = path.join(repoRoot, ".gitleaksignore");
  const gitleaksInstalled =
    typeof options.hasGitleaks === "boolean" ? options.hasGitleaks : hasBinary("gitleaks");
  const commitsAhead = hasCommitsSince(repoRoot, baseRef);

  if (!fs.existsSync(gitleaksConfig)) {
    steps.push({
      name: "gitleaks",
      optional: true,
      skipReason: ".gitleaks.toml not present in this repository",
    });
  } else if (!gitleaksInstalled && options.allowMissingGitleaks) {
    steps.push({
      name: "gitleaks",
      optional: true,
      skipReason: "gitleaks binary not installed (--allow-missing-gitleaks)",
    });
  } else {
    if (commitsAhead) {
      const commitArgs = ["git", "--config", gitleaksConfig];
      if (fs.existsSync(gitleaksIgnore)) {
        commitArgs.push("--gitleaks-ignore-path", gitleaksIgnore);
      }
      commitArgs.push(`--log-opts=${baseRef}..HEAD`, "--redact=100");
      steps.push({
        name: "gitleaks:commits",
        cmd: "gitleaks",
        args: commitArgs,
        cwd: repoRoot,
        shell: false,
        optional: false,
        fixHint: GITLEAKS_COMMITS_FIX_HINT,
      });
    }
    steps.push({
      name: "gitleaks:changed-files",
      optional: false,
      fixHint: GITLEAKS_CHANGED_FILES_FIX_HINT,
      run: ({ env: stepEnv, spawnFn }) =>
        runGitleaksChangedFiles({
          repoRoot,
          baseRef,
          gitleaksConfig,
          gitleaksIgnore,
          changedFiles: options.changedRepoFiles,
          env: stepEnv,
          spawnFn,
        }),
    });
    const stagedArgs = ["protect", "--staged", "--config", gitleaksConfig];
    if (fs.existsSync(gitleaksIgnore)) {
      stagedArgs.push("--gitleaks-ignore-path", gitleaksIgnore);
    }
    stagedArgs.push("--redact=100");
    steps.push({
      name: "gitleaks:staged",
      cmd: "gitleaks",
      args: stagedArgs,
      cwd: repoRoot,
      shell: false,
      optional: false,
      fixHint: GITLEAKS_CHANGED_FILES_FIX_HINT,
    });
    const worktreeArgs = ["protect", "--config", gitleaksConfig];
    if (fs.existsSync(gitleaksIgnore)) {
      worktreeArgs.push("--gitleaks-ignore-path", gitleaksIgnore);
    }
    worktreeArgs.push("--redact=100");
    steps.push({
      name: "gitleaks:working-tree",
      cmd: "gitleaks",
      args: worktreeArgs,
      cwd: repoRoot,
      shell: false,
      optional: false,
      fixHint: GITLEAKS_CHANGED_FILES_FIX_HINT,
    });
  }

  // Heavy Node checks run sequentially at the end to avoid local memory contention
  if (!options.skipHeavy) {
    const changedSrcFiles = collectChangedDashboardSrcFiles(repoRoot, baseRef, options);
    if (changedSrcFiles.length > 0) {
      const isDirectNodeJest = jestRunner.cmd === process.execPath;
      const jestRelatedStep = {
        name: "jest:related",
        cmd: jestRunner.cmd,
        args: [
          ...(isDirectNodeJest ? ["--experimental-vm-modules"] : []),
          ...jestRunner.prefixArgs,
          "--findRelatedTests",
          "--passWithNoTests",
          "--no-coverage",
          "--runInBand",
          ...changedSrcFiles,
        ],
        cwd: dashboardDir,
        shell: jestRunner.shell,
        optional: false,
      };
      if (!isDirectNodeJest) {
        jestRelatedStep.env = {
          NODE_OPTIONS: appendNodeOption(env.NODE_OPTIONS, "--experimental-vm-modules"),
        };
      }
      steps.push(jestRelatedStep);
    }
    steps.push(
      npmStep("lint", ["run", "lint"], { optional: !scripts.lint }),
      npmStep("typecheck", ["run", "typecheck"], { optional: !scripts.typecheck })
    );
  }

  return { baseRef, steps };
}

function runPreflight(argv = process.argv.slice(2), overrides = {}) {
  const opts = parseArgs(argv, overrides.env || process.env);
  if (opts.help) {
    console.log(USAGE_TEXT);
    return 0;
  }

  const plan =
    overrides.plan ||
    buildPreflightPlan({
      ...opts,
      ...(overrides.planOptions || {}),
      env: overrides.env || process.env,
    });
  const { baseRef, steps } = plan;
  const results = [];
  let failed = 0;
  let skipped = 0;
  const childEnv = sanitizedGitEnv(overrides.env || process.env);
  const spawnFn = overrides.spawnFn || spawnSync;

  console.log(`\n=== Hivra Preflight (base: ${baseRef}) ===\n`);

  for (const step of steps) {
    if (step.optional) {
      skipped += 1;
      const reason = step.skipReason || "not applicable";
      results.push({ name: step.name, status: "SKIP", elapsedMs: 0, reason });
      console.log(`[SKIP] ${step.name} (${reason})`);
      continue;
    }

    console.log(`--- Running ${step.name} ---`);
    const started = Date.now();
    const stepEnv = step.env ? { ...childEnv, ...step.env } : childEnv;
    const res =
      typeof step.run === "function"
        ? step.run({ env: stepEnv, spawnFn })
        : spawnFn(step.cmd, step.args, {
            cwd: step.cwd,
            stdio: "inherit",
            env: stepEnv,
            shell: Boolean(step.shell),
          });
    const elapsedMs = Date.now() - started;

    if (res.error || res.status !== 0) {
      failed += 1;
      const reason = res.error
        ? res.error.message
        : res.signal
          ? `signal ${res.signal}`
          : `exit ${res.status}`;
      results.push({ name: step.name, status: "FAIL", elapsedMs, reason });
      console.error(`[FAIL] ${step.name} (${(elapsedMs / 1000).toFixed(1)}s) — ${reason}`);
      if (step.fixHint) {
        console.error(`${step.fixHint}`);
      }
      console.error("");
      if (opts.failFast) break;
    } else {
      results.push({ name: step.name, status: "PASS", elapsedMs });
      console.log(`[PASS] ${step.name} (${(elapsedMs / 1000).toFixed(1)}s)\n`);
    }
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  console.log("=== Hivra Preflight Summary ===");
  for (const r of results) {
    const secs = `${(r.elapsedMs / 1000).toFixed(1)}s`;
    const suffix = r.reason ? ` — ${r.reason}` : "";
    console.log(`  [${r.status}] ${r.name} (${secs})${suffix}`);
  }
  const verdict = failed === 0 ? "PASS" : "FAIL";
  console.log(
    `\nPreflight: ${verdict} (${passed} passed, ${failed} failed, ${skipped} skipped)\n`
  );

  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exit(runPreflight());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Preflight error: ${message}`);
    process.exit(1);
  }
}

module.exports = {
  GITLEAKS_CHANGED_FILES_FIX_HINT,
  GITLEAKS_COMMITS_FIX_HINT,
  USAGE_TEXT,
  appendNodeOption,
  buildPreflightPlan,
  collectChangedDashboardSrcFiles,
  collectChangedRepoFiles,
  collectChangedWorkflowFiles,
  parseArgs,
  resolveBaseRef,
  resolveCommitSha,
  resolveJestRunner,
  resolveNpmRunner,
  runGitleaksChangedFiles,
  runPreflight,
  sanitizedGitEnv,
};
