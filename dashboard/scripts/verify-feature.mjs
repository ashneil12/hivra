#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const DASHBOARD_ROOT = path.join(REPO_ROOT, "dashboard");
const FEATURE_MAP_PATH = path.join(REPO_ROOT, "docs", "feature-map.json");
const FEATURE_ID_RE = /^[a-z0-9-]+$/;

const PAID_OR_GATED_SPECS = new Set([
  "dashboard/e2e/first-run-audit.spec.ts",
  "dashboard/e2e/launch-sweep.spec.ts",
  "dashboard/e2e/trial-to-pro.spec.ts",
  "dashboard/e2e/golden-deploy.authed.spec.ts",
  "dashboard/e2e/onboarding-deploy.journey.spec.ts",
  "dashboard/e2e/remote-desktop-canary.spec.ts",
  "dashboard/e2e/venice-claim.acceptance.spec.ts",
]);

export function loadFeatureMap(mapPath = FEATURE_MAP_PATH) {
  return JSON.parse(fs.readFileSync(mapPath, "utf8"));
}

export function resolveUnitTests(feature, repoRoot = REPO_ROOT) {
  const found = new Set();
  for (const rel of feature.unitTests ?? []) {
    if (typeof rel !== "string" || rel.startsWith("-")) continue;
    const normalized = rel.replace(/^dashboard\//, "");
    if (fs.existsSync(path.join(repoRoot, "dashboard", normalized))) {
      found.add(normalized);
    }
  }
  if (found.size > 0) return [...found].sort();

  for (const rel of feature.owningFiles ?? []) {
    const abs = path.join(repoRoot, rel);
    const dir = path.dirname(abs);
    const base = path.basename(abs, path.extname(abs));
    if (base === "page") continue;
    const testsDir = path.join(dir, "__tests__");
    if (!fs.existsSync(testsDir)) continue;
    for (const entry of fs.readdirSync(testsDir)) {
      if (entry.includes(base) && /\.(?:test|pglite)\.tsx?$/.test(entry)) {
        found.add(path.relative(path.join(repoRoot, "dashboard"), path.join(testsDir, entry)));
      }
    }
  }
  return [...found].sort();
}

export function buildVerificationPlan(feature, options = {}) {
  const baseUrl = options.baseUrl || process.env.E2E_BASE_URL || "https://canary.hermesos.cloud";
  const allowGatedE2e = Boolean(options.allowGatedE2e);
  const unitTests = resolveUnitTests(feature, options.repoRoot || REPO_ROOT);
  const safeE2eSpecs = [];
  const skippedGatedSpecs = [];

  for (const spec of feature.e2eSpecs ?? []) {
    if (typeof spec !== "string" || spec.startsWith("-")) continue;
    if (PAID_OR_GATED_SPECS.has(spec) && !allowGatedE2e) {
      skippedGatedSpecs.push(spec);
    } else {
      safeE2eSpecs.push(spec);
    }
  }

  return {
    featureId: feature.id,
    name: feature.name,
    surface: feature.surface,
    risk: feature.risk,
    baseUrl,
    routes: feature.routes,
    apiRoutes: feature.apiRoutes,
    unitTests,
    safeE2eSpecs,
    skippedGatedSpecs,
    readOnlyExplorerSafe: Boolean(feature.readOnlyExplorerSafe),
    verificationHints: feature.verificationHints ?? [],
    policyNotes: [
      "Never create Clerk accounts or submit sign-up forms; authenticated E2E uses standing QA credentials only.",
      "Paid-infrastructure and env-gated E2E specs stay blocked unless explicitly enabled.",
    ],
  };
}

function parseArgs(argv) {
  const args = {
    list: false,
    dryRun: false,
    json: false,
    runE2e: false,
    baseUrl: null,
    featureId: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--list") args.list = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--json") args.json = true;
    else if (a === "--e2e") args.runE2e = true;
    else if (a.startsWith("--base-url=")) args.baseUrl = a.slice("--base-url=".length);
    else if (a === "--base-url" && argv[i + 1]) {
      args.baseUrl = argv[i + 1];
      i += 1;
    } else if (!a.startsWith("-") && !args.featureId) {
      args.featureId = a;
    }
  }
  return args;
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const map = loadFeatureMap();

  if (args.list || !args.featureId) {
    if (args.json) {
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          map.features.map((f) => ({
            id: f.id,
            surface: f.surface,
            risk: f.risk,
            routes: f.routes,
            readOnlyExplorerSafe: f.readOnlyExplorerSafe,
          })),
          null,
          2
        ),
      };
    }
    const lines = ["Hivra Feature Map (use: npm run verify:feature -- <id> [--dry-run] [--e2e]):", ""];
    for (const f of map.features) {
      lines.push(
        `  ${f.id.padEnd(28)} [${f.surface}/${f.risk}]  routes=${f.routes.join(", ")}`
      );
    }
    return { exitCode: 0, stdout: lines.join("\n") };
  }

  const feature = map.features.find((f) => f.id === args.featureId);
  if (!feature || !FEATURE_ID_RE.test(feature.id)) {
    return {
      exitCode: 2,
      stderr: `Unknown feature "${args.featureId}". Run with --list to see valid feature IDs.`,
    };
  }

  const plan = buildVerificationPlan(feature, { baseUrl: args.baseUrl });
  if (args.dryRun) {
    return { exitCode: 0, stdout: JSON.stringify(plan, null, 2) };
  }

  const report = {
    ...plan,
    ranAt: new Date().toISOString(),
    steps: [],
    ok: true,
  };

  if (plan.unitTests.length > 0) {
    try {
      const existingNodeOptions = process.env.NODE_OPTIONS ?? "";
      const nodeOptions = existingNodeOptions.includes("--experimental-vm-modules")
        ? existingNodeOptions
        : `--experimental-vm-modules ${existingNodeOptions}`.trim();
      const stdout = execFileSync(
        "npx",
        ["jest", "--json", "--runInBand", "--no-coverage", "--runTestsByPath", ...plan.unitTests],
        {
          cwd: DASHBOARD_ROOT,
          env: { ...process.env, NODE_OPTIONS: nodeOptions },
          stdio: "pipe",
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        }
      );
      const { numPassedTests, numPendingTests } = JSON.parse(stdout);
      if (!(numPassedTests > 0)) throw new Error("Jest completed without a passing test.");
      report.steps.push({
        kind: "jest", files: plan.unitTests, status: "passed",
        passed: numPassedTests, skipped: numPendingTests,
      });
    } catch (err) {
      report.ok = false;
      report.steps.push({
        kind: "jest",
        files: plan.unitTests,
        status: "failed",
        output: String(err?.stdout || err?.stderr || err?.message || "").slice(-1500),
      });
    }
  }

  if (args.runE2e && plan.safeE2eSpecs.length > 0 && report.ok) {
    const relSpecs = plan.safeE2eSpecs.map((s) => s.replace(/^dashboard\//, ""));
    // Playwright treats each positional filter as a regex and reserves everything
    // after "--" for user arguments. Keep each mapped spec an exact file match.
    const fileFilters = relSpecs.map((spec) => {
      const file = path.resolve(DASHBOARD_ROOT, spec);
      return "^" + file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
    });
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-feature-browser-"));
    const resultFile = path.join(outputDir, "playwright.json");
    try {
      execFileSync("npx", ["playwright", "test", "--reporter=json", ...fileFilters], {
        cwd: DASHBOARD_ROOT,
        env: { ...process.env, E2E_BASE_URL: plan.baseUrl, PLAYWRIGHT_JSON_OUTPUT_FILE: resultFile },
        stdio: "pipe",
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      const { stats } = JSON.parse(fs.readFileSync(resultFile, "utf8"));
      if (!(stats.expected + stats.flaky > 0)) throw new Error("Playwright completed without an executed test.");
      report.steps.push({
        kind: "playwright", specs: relSpecs, status: "passed",
        expected: stats.expected, flaky: stats.flaky, skipped: stats.skipped,
      });
    } catch (err) {
      report.ok = false;
      report.steps.push({
        kind: "playwright",
        specs: relSpecs,
        status: "failed",
        output: String(err?.stdout || err?.stderr || err?.message || "").slice(-1500),
      });
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  }

  if (report.steps.length === 0) {
    report.ok = false;
    report.reason = "No checks ran for this feature. Inspect its dry-run plan for mapped tests and gated specs.";
  } else if (args.runE2e && plan.safeE2eSpecs.length === 0) {
    report.ok = false;
    report.reason = "Browser verification was requested but no eligible browser specs were mapped.";
  }

  const outDir = path.join(os.tmpdir(), "hivra-verify-feature");
  fs.mkdirSync(outDir, { recursive: true });
  const reportPath = path.join(outDir, `${feature.id}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  report.reportPath = reportPath;

  return {
    exitCode: report.ok ? 0 : 1,
    stdout: JSON.stringify(report, null, 2),
  };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)) {
  const res = runCli();
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exitCode = res.exitCode;
}
