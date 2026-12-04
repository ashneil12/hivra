import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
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
