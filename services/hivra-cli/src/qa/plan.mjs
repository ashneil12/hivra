import { createHash } from "node:crypto";
import path from "node:path";

export const QA_TARGET_ENVS = ["local", "cloud_computer", "ephemeral_vm"];
export const QA_TARGET_OSES = ["macos", "linux", "windows", "any"];
export const QA_SURFACE_DRIVERS = ["cli_daemon", "http_api", "browser", "desktop_cua"];
export const QA_TARGET_BOUNDARIES = [
  "unit_integration",
  "installed_binary",
  "live_service",
  "canary",
  "browser_ui",
  "desktop_app",
];

const BOUNDARY_RANK = {
  unit_integration: 1,
  installed_binary: 2,
  live_service: 3,
  browser_ui: 3,
  desktop_app: 3,
  canary: 4,
};

export function targetBoundarySatisfies(executedAgainst, requiredBoundary) {
  if (!requiredBoundary || executedAgainst === requiredBoundary) return true;
  if (requiredBoundary === "browser_ui" || requiredBoundary === "desktop_app") {
    return executedAgainst === requiredBoundary;
  }
  return (BOUNDARY_RANK[executedAgainst] || 0) >= (BOUNDARY_RANK[requiredBoundary] || 0);
}

export function defaultBoundaryForDriver(driver) {
  if (driver === "browser") return "browser_ui";
  if (driver === "desktop_cua") return "desktop_app";
  if (driver === "http_api") return "live_service";
  return "installed_binary";
}

export function validateQaPlan(rawPlan) {
  const parsed = typeof rawPlan === "string" ? JSON.parse(rawPlan) : rawPlan;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("QA plan must be a JSON object.");
  }

  const title = String(parsed.title || "").trim();
  if (!title) throw new Error("QA plan requires a non-empty 'title'.");

  const envSpec = parsed.environment && typeof parsed.environment === "object" ? parsed.environment : {};
  const env = String(envSpec.env || "local").trim();
  if (!QA_TARGET_ENVS.includes(env)) {
    throw new Error(`Invalid QA environment.env "${env}". Expected one of: ${QA_TARGET_ENVS.join(", ")}.`);
  }
  const os = String(envSpec.os || "any").trim();
  if (!QA_TARGET_OSES.includes(os)) {
    throw new Error(`Invalid QA environment.os "${os}". Expected one of: ${QA_TARGET_OSES.join(", ")}.`);
  }

  if (!Array.isArray(parsed.scenarios) || parsed.scenarios.length === 0) {
    throw new Error("QA plan must define at least one scenario in 'scenarios'.");
  }

  const seenIds = new Set();
  const scenarios = parsed.scenarios.map((raw, idx) => {
    if (!raw || typeof raw !== "object") {
      throw new Error(`Scenario at index ${idx} must be an object.`);
    }
    const id = String(raw.id || `scenario-${idx + 1}`).trim();
    if (!id || seenIds.has(id)) {
      throw new Error(`Duplicate or empty scenario id "${id}".`);
    }
    seenIds.add(id);

    const sTitle = String(raw.title || id).trim();
    const driver = String(raw.driver || "cli_daemon").trim();
    if (!QA_SURFACE_DRIVERS.includes(driver)) {
      throw new Error(`Scenario "${id}" has invalid driver "${driver}". Expected: ${QA_SURFACE_DRIVERS.join(", ")}.`);
    }
    const requiredBoundary = String(raw.boundary || defaultBoundaryForDriver(driver)).trim();
    if (!QA_TARGET_BOUNDARIES.includes(requiredBoundary)) {
      throw new Error(`Scenario "${id}" has invalid boundary "${requiredBoundary}".`);
    }
    const steps = Array.isArray(raw.steps) ? raw.steps : [];
    if (steps.length === 0) {
      throw new Error(`Scenario "${id}" must contain at least one step.`);
    }
    return {
      id,
      title: sTitle,
      required: raw.required !== false,
      category: String(raw.category || "happy_path").trim(),
      driver,
      boundary: requiredBoundary,
      ...(typeof raw.cookieProfile === "string" && raw.cookieProfile.trim() ? { cookieProfile: raw.cookieProfile.trim() } : {}),
      ...(typeof raw.windowId === "number" && Number.isFinite(raw.windowId) ? { windowId: raw.windowId } : {}),
      ...(typeof raw.pid === "number" && Number.isFinite(raw.pid) ? { pid: raw.pid } : {}),
      ...(typeof raw.bundleId === "string" && raw.bundleId.trim() ? { bundleId: raw.bundleId.trim() } : {}),
      ...(typeof raw.appName === "string" && raw.appName.trim() ? { appName: raw.appName.trim() } : {}),
      ...(typeof raw.titleContains === "string" && raw.titleContains.trim() ? { titleContains: raw.titleContains.trim() } : {}),
      ...(raw.delivery === "foreground" || raw.delivery === "background" ? { delivery: raw.delivery } : {}),
      steps,
      assert: raw.assert && typeof raw.assert === "object" ? raw.assert : {},
      timeoutMs: Number.isFinite(Number(raw.timeoutMs)) ? Math.max(1000, Number(raw.timeoutMs)) : 30_000,
    };
  });

  const normalized = {
    version: 1,
    title,
    environment: {
      env,
      os,
      ...(typeof envSpec.targetId === "string" && envSpec.targetId.trim() ? { targetId: envSpec.targetId.trim() } : {}),
      ...(typeof envSpec.computerType === "string" && envSpec.computerType.trim() ? { computerType: envSpec.computerType.trim() } : {}),
      ...(Number.isFinite(Number(envSpec.cpu)) ? { cpu: Number(envSpec.cpu) } : {}),
      ...(Number.isFinite(Number(envSpec.ram)) ? { ram: Number(envSpec.ram) } : {}),
      ...(typeof envSpec.sidecarUrl === "string" && envSpec.sidecarUrl.trim() ? { sidecarUrl: envSpec.sidecarUrl.trim() } : {}),
    },
    ...(parsed.preflightParity && typeof parsed.preflightParity === "object"
      ? {
          preflightParity: {
            command: String(parsed.preflightParity.command || "").trim(),
            ...(typeof parsed.preflightParity.expectContains === "string"
              ? { expectContains: parsed.preflightParity.expectContains }
              : {}),
            expectHeadShaPrefix: Boolean(parsed.preflightParity.expectHeadShaPrefix),
            timeoutMs: Number.isFinite(Number(parsed.preflightParity.timeoutMs))
              ? Number(parsed.preflightParity.timeoutMs)
              : 10_000,
          },
        }
      : {}),
    ...(parsed.hygiene && typeof parsed.hygiene === "object"
      ? {
          hygiene: {
            checkOrphanProcesses: Boolean(parsed.hygiene.checkOrphanProcesses),
            watchPatterns: Array.isArray(parsed.hygiene.watchPatterns)
              ? parsed.hygiene.watchPatterns.map(String).filter(Boolean)
              : [],
            allowNewProcesses: Array.isArray(parsed.hygiene.allowNewProcesses)
              ? parsed.hygiene.allowNewProcesses.map(String).filter(Boolean)
              : [],
          },
        }
      : {}),
    scenarios,
  };

  const canonical = JSON.stringify(normalized);
  const planSha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
  return { plan: normalized, planSha256 };
}

export function buildStarterQaPlan({ cwd = process.cwd(), repoName } = {}) {
  const name = repoName || path.basename(path.resolve(cwd)) || "project";
  return {
    version: 1,
    title: `${name} Real-State QA Plan`,
    environment: {
      env: "local",
      os: "any",
    },
    preflightParity: {
      command: "git rev-parse --short=12 HEAD",
      expectHeadShaPrefix: true,
    },
    hygiene: {
      checkOrphanProcesses: true,
      watchPatterns: ["chromium", "chrome", "playwright"],
    },
    scenarios: [
      {
        id: "repo-health-cli",
        title: "Verify working tree and test runner command",
        driver: "cli_daemon",
        boundary: "installed_binary",
        required: true,
        steps: [
          { action: "exec", command: "git status --short" },
        ],
        assert: {
          exitCode: 0,
        },
      },
    ],
  };
}
