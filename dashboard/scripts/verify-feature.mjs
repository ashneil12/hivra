#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DASHBOARD_ROOT = path.join(REPO_ROOT, "dashboard");
const FEATURE_MAP_PATH = path.join(REPO_ROOT, "docs", "feature-map.json");

const PAID_OR_GATED_SPECS = new Set([
  "dashboard/e2e/first-run-audit.spec.ts",
  "dashboard/e2e/launch-sweep.spec.ts",
  "dashboard/e2e/trial-to-pro.spec.ts",
  "dashboard/e2e/golden-deploy.authed.spec.ts",
  "dashboard/e2e/onboarding-deploy.journey.spec.ts",
]);

export function loadFeatureMap(mapPath = FEATURE_MAP_PATH) {
  return JSON.parse(fs.readFileSync(mapPath, "utf8"));
}

export function findRelatedUnitTests(owningFiles, repoRoot = REPO_ROOT) {
  const found = new Set();
  for (const rel of owningFiles ?? []) {
    const abs = path.join(repoRoot, rel);
    const dir = path.dirname(abs);
    const base = path.basename(abs, path.extname(abs));
    const testsDir = path.join(dir, "__tests__");
    if (!fs.existsSync(testsDir)) continue;
    for (const entry of fs.readdirSync(testsDir)) {
      if (
        (entry.includes(base) || base === "page") &&
        /\.test\.tsx?$/.test(entry)
      ) {
        found.add(path.relative(path.join(repoRoot, "dashboard"), path.join(testsDir, entry)));
      }
    }
  }
  return [...found].sort();
}

export function buildVerificationPlan(feature, options = {}) {
  const baseUrl = options.baseUrl || process.env.E2E_BASE_URL || "https://canary.hermesos.cloud";
  const allowGatedE2e = Boolean(options.allowGatedE2e);
  const unitTests = findRelatedUnitTests(feature.owningFiles, options.repoRoot || REPO_ROOT);
  const safeE2eSpecs = [];
  const skippedGatedSpecs = [];

  for (const spec of feature.e2eSpecs ?? []) {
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
      "Paid-infrastructure E2E specs stay blocked unless explicitly enabled.",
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
  if (!feature) {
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
      execFileSync(
        "npx",
        ["jest", "--no-coverage", "--runTestsByPath", ...plan.unitTests],
        { cwd: DASHBOARD_ROOT, stdio: "pipe", encoding: "utf8" }
      );
      report.steps.push({ kind: "jest", files: plan.unitTests, status: "passed" });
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
    try {
      execFileSync("npx", ["playwright", "test", ...relSpecs], {
        cwd: DASHBOARD_ROOT,
        env: { ...process.env, E2E_BASE_URL: plan.baseUrl },
        stdio: "pipe",
        encoding: "utf8",
      });
      report.steps.push({ kind: "playwright", specs: relSpecs, status: "passed" });
    } catch (err) {
      report.ok = false;
      report.steps.push({
        kind: "playwright",
        specs: relSpecs,
        status: "failed",
        output: String(err?.stdout || err?.stderr || err?.message || "").slice(-1500),
      });
    }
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

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = runCli();
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exit(res.exitCode);
}
