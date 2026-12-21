#!/usr/bin/env node
"use strict";

/**
 * Unified local & CI preflight runner (`npm run preflight` from `dashboard/`).
 *
 * Runs every mechanical L1/L2/L3 guard, diff-scoped secret scan, lint, and
 * typecheck sequentially before a pull request reaches code review or CI.
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DASHBOARD_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DASHBOARD_DIR, "..");

function sanitizedGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_PREFIX;
  return env;
}

function gitRefExists(repoRoot, ref) {
  const res = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], {
    cwd: repoRoot,
    env: sanitizedGitEnv(),
    stdio: "ignore",
  });
  return res.status === 0;
}

function resolveBaseRef(repoRoot, explicitBase) {
  const requested = explicitBase || process.env.HIVRA_PREFLIGHT_BASE || null;
  if (requested) {
    if (requested.startsWith("-")) {
      throw new Error(`Invalid preflight --base ref: "${requested}" must not start with "-".`);
    }
    if (!gitRefExists(repoRoot, requested)) {
      throw new Error(`Invalid preflight --base ref: "${requested}" does not exist in git.`);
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

function hasBinary(bin) {
  const lookup = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(lookup, [bin], { stdio: "ignore" });
  return res.status === 0;
}

function parseArgs(argv) {
  const opts = {
    base: null,
    failFast: false,
    allowMissingGitleaks: process.env.HIVRA_PREFLIGHT_ALLOW_MISSING_GITLEAKS === "1",
    skipHeavy: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base") {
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
    }
  }
  return opts;
}

function buildPreflightPlan(options = {}) {
  const dashboardDir = options.dashboardDir || DASHBOARD_DIR;
  const repoRoot = options.repoRoot || REPO_ROOT;
  const pkgPath = path.join(dashboardDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const scripts = pkg.scripts || {};
  const baseRef = resolveBaseRef(repoRoot, options.base || null);

  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";

  const steps = [
    {
      name: "public-tree-hygiene",
      cmd: process.execPath,
      args: [path.join(repoRoot, "scripts", "release", "public-tree-hygiene.mjs")],
      cwd: dashboardDir,
      optional: !fs.existsSync(path.join(repoRoot, "scripts", "release", "public-tree-hygiene.mjs")),
    },
    {
      name: "guard:slop-ratchet",
      cmd: npmCmd,
      args: ["run", "guard:slop-ratchet"],
      cwd: dashboardDir,
      optional: !scripts["guard:slop-ratchet"],
    },
    {
      name: "guard:feature-map",
      cmd: npmCmd,
      args: ["run", "guard:feature-map"],
      cwd: dashboardDir,
      optional: !scripts["guard:feature-map"],
    },
    {
      name: "guard:hot-surfaces",
      cmd: npmCmd,
      args: ["run", "guard:hot-surfaces", "--", "--base", baseRef, "--head", "HEAD"],
      cwd: dashboardDir,
      optional: !scripts["guard:hot-surfaces"],
    },
    {
      name: "db:types:check",
      cmd: npmCmd,
      args: ["run", "db:types:check"],
      cwd: dashboardDir,
      optional: !scripts["db:types:check"],
      skipReason: "db:types:check script not present in this repository",
    },
    {
      name: "check-test-wiring",
      cmd: process.execPath,
      args: [path.join(dashboardDir, "scripts", "check-test-wiring.cjs")],
      cwd: dashboardDir,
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
      optional: !fs.existsSync(
        path.join(dashboardDir, "scripts", "check-supabase-migration-hygiene.cjs")
      ),
    },
    {
      name: "token-geo-surfaces",
      cmd: npxCmd,
      args: ["jest", "src/lib/compliance/__tests__/token-geo-surfaces.test.ts", "--no-coverage"],
      cwd: dashboardDir,
      optional: !fs.existsSync(
        path.join(dashboardDir, "src", "lib", "compliance", "__tests__", "token-geo-surfaces.test.ts")
      ),
    },
    {
      name: "user-copy-vocabulary",
      cmd: npxCmd,
      args: ["jest", "src/__tests__/user-copy-vocabulary.test.ts", "--no-coverage"],
      cwd: dashboardDir,
      optional: !fs.existsSync(
        path.join(dashboardDir, "src", "__tests__", "user-copy-vocabulary.test.ts")
      ),
    },
    {
      name: "verify:formal",
      cmd: npmCmd,
      args: ["run", "verify:formal"],
      cwd: dashboardDir,
      optional: !scripts["verify:formal"],
    },
  ];

  // Diff-scoped gitleaks: scan commits since baseRef (when present) AND uncommitted working-tree changes
  const gitleaksConfig = path.join(repoRoot, ".gitleaks.toml");
  const gitleaksIgnore = path.join(repoRoot, ".gitleaksignore");
  const gitleaksInstalled = hasBinary("gitleaks");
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
        optional: false,
      });
    }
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
      optional: false,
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
      optional: false,
    });
  }

  // Heavy Node checks run sequentially at the end to avoid local memory contention
  if (!options.skipHeavy) {
    steps.push(
      {
        name: "lint",
        cmd: npmCmd,
        args: ["run", "lint"],
        cwd: dashboardDir,
        optional: !scripts.lint,
      },
      {
        name: "typecheck",
        cmd: npmCmd,
        args: ["run", "typecheck"],
        cwd: dashboardDir,
        optional: !scripts.typecheck,
      }
    );
  }

  return { baseRef, steps };
}

function runPreflight(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const { baseRef, steps } = buildPreflightPlan(opts);
  const results = [];
  let failed = 0;
  let skipped = 0;
  const childEnv = sanitizedGitEnv();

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
    const res = spawnSync(step.cmd, step.args, {
      cwd: step.cwd,
      stdio: "inherit",
      env: childEnv,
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
      console.error(`[FAIL] ${step.name} (${(elapsedMs / 1000).toFixed(1)}s) — ${reason}\n`);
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
  process.exit(runPreflight());
}

module.exports = { buildPreflightPlan, parseArgs, resolveBaseRef, runPreflight };
