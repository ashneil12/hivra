import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import {
  FEATURE_MAP_PATH,
  validateFeatureMap,
} from "../scripts/check-feature-map.cjs";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DASHBOARD_ROOT = path.resolve(__dirname, "..");

describe("docs/feature-map.json and verify-feature CLI", () => {
  test("canonical docs/feature-map.json passes drift validation against disk", () => {
    const raw = JSON.parse(fs.readFileSync(FEATURE_MAP_PATH, "utf8"));
    const result = validateFeatureMap(raw, REPO_ROOT);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.featureCount).toBeGreaterThanOrEqual(10);
  });

  test("requires feature coverage when a page exists on disk", () => {
    const map = JSON.parse(fs.readFileSync(FEATURE_MAP_PATH, "utf8"));
    map.features = map.features.filter((feature: { id: string }) => feature.id !== "agent-tools");
    expect(validateFeatureMap(map, REPO_ROOT).errors).toContain("Unmapped page route: /dashboard/tools");
  });

  test("validateFeatureMap rejects missing routes, missing APIs, and unsafe operator flags", () => {
    const broken = {
      version: 1,
      features: [
        {
          id: "broken-surface",
          name: "Broken",
          surface: "operator",
          risk: "high",
          routes: ["/does-not-exist"],
          apiRoutes: ["/api/does-not-exist"],
          owningFiles: ["dashboard/src/missing.ts"],
          e2eSpecs: ["dashboard/e2e/missing.spec.ts"],
          readOnlyExplorerSafe: true,
        },
      ],
    };
    const result = validateFeatureMap(broken, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(5);
  });

  describe("verification reports", () => {
    let fixture: string;
    let cli: string;
    beforeEach(() => {
      fixture = fs.mkdtempSync(path.join(os.tmpdir(), "verify-feature-test-"));
      fs.mkdirSync(path.join(fixture, "dashboard/scripts"), { recursive: true });
      fs.mkdirSync(path.join(fixture, "docs"));
      const script = path.join(fixture, "dashboard/scripts/verify-feature.mjs");
      fs.copyFileSync(path.join(DASHBOARD_ROOT, "scripts/verify-feature.mjs"), script);
      cli = path.join(fixture, "feature-check.mjs");
      fs.symlinkSync(script, cli);
    });
    afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

    function verify(feature: object) {
      fs.writeFileSync(path.join(fixture, "docs/feature-map.json"), JSON.stringify({
        features: [{ id: "fixture", ...feature }],
      }));
      const env = { ...process.env };
      // Playwright rejects Jest worker processes. Invoke the CLI in its normal shell environment.
      delete env.JEST_WORKER_ID;
      const result = spawnSync(process.execPath, [cli, "fixture", "--e2e"], {
        encoding: "utf8",
        env: {
          ...env, TMPDIR: fixture, TEMP: fixture, TMP: fixture,
          PATH: [fixture, process.env.PATH].join(path.delimiter),
        },
      });
      if (!result.stdout) throw new Error(result.stderr || "Verifier emitted no report");
      const report = JSON.parse(result.stdout);
      expect(JSON.parse(fs.readFileSync(report.reportPath, "utf8")).ok).toBe(report.ok);
      return { exitCode: result.status, report };
    }

    test("gated-only plans cannot claim verification", () => {
      const { report, exitCode } = verify({ e2eSpecs: ["dashboard/e2e/launch-sweep.spec.ts"] });
      expect(exitCode).toBe(1);
      expect(report.ok).toBe(false);
      expect(report.steps).toEqual([]);
      expect(report.reason).toMatch(/no checks ran/i);
    });

    test("Playwright runs only the mapped spec, including literal brackets in its name", () => {
      const dashboard = path.join(fixture, "dashboard");
      fs.symlinkSync(path.join(DASHBOARD_ROOT, "node_modules"), path.join(dashboard, "node_modules"), "dir");
      fs.mkdirSync(path.join(dashboard, "e2e"));
      fs.writeFileSync(path.join(dashboard, "playwright.config.js"), "module.exports = { testDir: './e2e', workers: 1 };");
      const spec = (value: boolean) =>
        `const { test, expect } = require('@playwright/test'); test('check', () => expect(${value}).toBe(true));`;
      fs.writeFileSync(path.join(dashboard, "e2e/mapped[1].spec.js"), spec(true));
      fs.writeFileSync(path.join(dashboard, "e2e/mapped1.spec.js"), spec(false));

      const { report, exitCode } = verify({ e2eSpecs: ["dashboard/e2e/mapped[1].spec.js"] });
      expect(report.steps).toEqual([expect.objectContaining({ status: "passed", expected: 1 })]);
      expect(exitCode).toBe(0);
    }, 60_000);

    test.each([
      { unitPassed: 2, browserPassed: 1, gated: false, ok: true },
      { unitPassed: 0, browserPassed: 1, gated: false, ok: false },
      { unitPassed: 2, browserPassed: 0, gated: false, ok: false },
      { unitPassed: 2, browserPassed: 0, gated: true, ok: false },
    ])("checks actual results for $unitPassed unit, $browserPassed browser, gated=$gated",
      ({ unitPassed, browserPassed, gated, ok }) => {
        fs.writeFileSync(path.join(fixture, "dashboard/sample.test.ts"), "");
        fs.writeFileSync(path.join(fixture, "npx"), [
          "#!/usr/bin/env node",
          "if (process.argv[2] === 'jest' && process.argv.includes('--json')) {",
          `  console.log(JSON.stringify({ numPassedTests: ${unitPassed}, numPendingTests: 1 }));`,
          "} else if (process.argv[2] === 'playwright' && process.argv.includes('--reporter=json')) {",
          `  require('node:fs').writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({ stats: { expected: ${browserPassed}, flaky: 0, skipped: 1 } }));`,
          "} else process.exitCode = 2;",
        ].join("\n"), { mode: 0o755 });
        const { report, exitCode } = verify({
          unitTests: ["dashboard/sample.test.ts"],
          e2eSpecs: [gated ? "dashboard/e2e/launch-sweep.spec.ts" : "dashboard/e2e/sample.spec.ts"],
        });
        expect(exitCode).toBe(ok ? 0 : 1);
        expect(report.ok).toBe(ok);
        expect(report.steps[0].status).toBe(unitPassed ? "passed" : "failed");
        if (gated) expect(report.reason).toMatch(/no eligible browser specs/i);
        if (unitPassed && !gated) {
          expect(report.steps[1].status).toBe(browserPassed ? "passed" : "failed");
        }
      },
    );
  });

  test("verify-feature CLI lists features and emits structured dry-run plans", () => {
    const listOut = execFileSync(
      "node",
      ["scripts/verify-feature.mjs", "--list", "--json"],
      { cwd: DASHBOARD_ROOT, encoding: "utf8" }
    );
    const list = JSON.parse(listOut);
    expect(Array.isArray(list)).toBe(true);
    expect(list.some((f: { id: string }) => f.id === "launch-journey")).toBe(true);

    const planOut = execFileSync(
      "node",
      ["scripts/verify-feature.mjs", "launch-journey", "--dry-run"],
      { cwd: DASHBOARD_ROOT, encoding: "utf8" }
    );
    const plan = JSON.parse(planOut);
    expect(plan.featureId).toBe("launch-journey");
    expect(plan.unitTests.length).toBeGreaterThan(0);
    expect(plan.skippedGatedSpecs).toContain(
      "dashboard/e2e/onboarding-deploy.journey.spec.ts"
    );
  });
});
