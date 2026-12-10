import { createHash } from "node:crypto";
import path from "node:path";

import { normalizeGoalContract } from "../goal-contract.mjs";
import { findGitRootFast } from "../local-memory.mjs";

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

const SCENARIO_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const SERVICE_BOUNDARY_RANK = {
  unit_integration: 1,
  installed_binary: 2,
  live_service: 3,
  canary: 4,
};

const VALID_BOUNDARIES = new Set(QA_TARGET_BOUNDARIES);

function parsePositiveNumber(raw) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function targetBoundarySatisfies(executedAgainst, requiredBoundary) {
  if (!requiredBoundary || !executedAgainst) return false;
  if (!VALID_BOUNDARIES.has(requiredBoundary) || !VALID_BOUNDARIES.has(executedAgainst)) return false;
  if (executedAgainst === requiredBoundary) return true;
  if (requiredBoundary === "browser_ui" || requiredBoundary === "desktop_app") return false;
  if (executedAgainst === "browser_ui" || executedAgainst === "desktop_app") return false;
  return (SERVICE_BOUNDARY_RANK[executedAgainst] || 0) >= (SERVICE_BOUNDARY_RANK[requiredBoundary] || 0);
}

export function defaultBoundaryForDriver(driver) {
  if (driver === "browser") return "browser_ui";
  if (driver === "desktop_cua") return "desktop_app";
  if (driver === "http_api") return "live_service";
  return "installed_binary";
}

export function validateQaPlan(rawPlan) {
  let parsed = rawPlan;
  if (typeof rawPlan === "string") {
    try {
      parsed = JSON.parse(rawPlan);
    } catch (err) {
      throw new Error(`QA plan must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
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
    if (!id || !SCENARIO_ID_RE.test(id)) {
      throw new Error(`Invalid scenario id "${id}". Use 1-64 alphanumeric, '.', '_', or '-' characters.`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate scenario id "${id}".`);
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
    for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
      if (!steps[sIdx] || typeof steps[sIdx] !== "object" || Array.isArray(steps[sIdx])) {
        throw new Error(`Scenario "${id}" step ${sIdx} must be a JSON object.`);
      }
    }
    const timeoutVal = parsePositiveNumber(raw.timeoutMs);
    return {
      id,
      title: sTitle,
      required: raw.required !== false,
      category: String(raw.category || "happy_path").trim(),
      driver,
      boundary: requiredBoundary,
      ...(typeof raw.cookieProfile === "string" && raw.cookieProfile.trim() ? { cookieProfile: raw.cookieProfile.trim() } : {}),
      ...(typeof raw.identity === "string" && raw.identity.trim() ? { identity: raw.identity.trim() } : {}),
      ...(typeof raw.windowId === "number" && Number.isFinite(raw.windowId) ? { windowId: raw.windowId } : {}),
      ...(typeof raw.pid === "number" && Number.isFinite(raw.pid) ? { pid: raw.pid } : {}),
      ...(typeof raw.bundleId === "string" && raw.bundleId.trim() ? { bundleId: raw.bundleId.trim() } : {}),
      ...(typeof raw.appName === "string" && raw.appName.trim() ? { appName: raw.appName.trim() } : {}),
      ...(typeof raw.titleContains === "string" && raw.titleContains.trim() ? { titleContains: raw.titleContains.trim() } : {}),
      ...(raw.delivery === "foreground" || raw.delivery === "background" ? { delivery: raw.delivery } : {}),
      steps,
      assert: raw.assert && typeof raw.assert === "object" ? raw.assert : {},
      timeoutMs: timeoutVal !== undefined ? Math.max(1000, timeoutVal) : 30_000,
    };
  });

  let preflightParity;
  if (parsed.preflightParity && typeof parsed.preflightParity === "object") {
    const command = String(parsed.preflightParity.command || "").trim();
    if (!command) {
      throw new Error("preflightParity requires a non-empty 'command'.");
    }
    const pTimeout = parsePositiveNumber(parsed.preflightParity.timeoutMs);
    preflightParity = {
      command,
      ...(typeof parsed.preflightParity.expectContains === "string"
        ? { expectContains: parsed.preflightParity.expectContains }
        : {}),
      expectHeadShaPrefix: Boolean(parsed.preflightParity.expectHeadShaPrefix),
      timeoutMs: pTimeout !== undefined ? pTimeout : 10_000,
    };
  }

  const goalContract =
    parsed.goalContract !== undefined && parsed.goalContract !== null
      ? normalizeGoalContract(parsed.goalContract)
      : undefined;

  const cpuVal = parsePositiveNumber(envSpec.cpu);
  const ramVal = parsePositiveNumber(envSpec.ram);
  const readyTimeoutVal = parsePositiveNumber(envSpec.readyTimeoutMs);

  const normalized = {
    version: 1,
    title,
    environment: {
      env,
      os,
      ...(typeof envSpec.targetId === "string" && envSpec.targetId.trim() ? { targetId: envSpec.targetId.trim() } : {}),
      ...(typeof envSpec.computerType === "string" && envSpec.computerType.trim() ? { computerType: envSpec.computerType.trim() } : {}),
      ...(cpuVal !== undefined ? { cpu: cpuVal } : {}),
      ...(ramVal !== undefined ? { ram: ramVal } : {}),
      ...(readyTimeoutVal !== undefined ? { readyTimeoutMs: readyTimeoutVal } : {}),
      ...(typeof envSpec.sidecarUrl === "string" && envSpec.sidecarUrl.trim() ? { sidecarUrl: envSpec.sidecarUrl.trim() } : {}),
    },
    ...(preflightParity ? { preflightParity } : {}),
    ...(goalContract ? { goalContract } : {}),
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

  const stableSort = (v) => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(stableSort);
    const out = {};
    for (const k of Object.keys(v).sort()) {
      if (v[k] !== undefined) out[k] = stableSort(v[k]);
    }
    return out;
  };
  const canonical = JSON.stringify(stableSort(normalized));
  const planSha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
  return { plan: normalized, planSha256 };
}

export function buildStarterQaPlan({ cwd = process.cwd(), repoName, env = "local", targetId, url, cookieProfile } = {}) {
  const cleanEnv = String(env || "local").trim();
  if (!QA_TARGET_ENVS.includes(cleanEnv)) {
    throw new Error(`Invalid QA environment "${env}". Expected one of: ${QA_TARGET_ENVS.join(", ")}.`);
  }
  const name = repoName || path.basename(path.resolve(cwd)) || "project";
  const isGitRepo = cleanEnv === "local" ? Boolean(findGitRootFast(cwd)) : false;
  const scenarios = [
    cleanEnv === "local"
      ? isGitRepo
        ? {
            id: "repo-health-cli",
            title: "Verify working tree and test runner command",
            driver: "cli_daemon",
            boundary: "installed_binary",
            required: true,
            steps: [{ action: "exec", command: "git status --short" }],
            assert: { exitCode: 0 },
          }
        : {
            id: "local-health-cli",
            title: "Verify local runtime environment",
            driver: "cli_daemon",
            boundary: "installed_binary",
            required: true,
            steps: [{ action: "exec", command: "node -v" }],
            assert: { exitCode: 0 },
          }
      : {
          id: "sandbox-health-cli",
          title: "Verify remote Linux sandbox environment",
          driver: "cli_daemon",
          boundary: "installed_binary",
          required: true,
          steps: [{ action: "exec", command: "uname -s && test -d /workspace" }],
          assert: { exitCode: 0, stdoutContains: "Linux" },
        },
  ];

  if (typeof url === "string" && url.trim()) {
    const cleanUrl = url.trim();
    scenarios.push(
      {
        id: "live-http-check",
        title: `Verify HTTP 200 on ${cleanUrl}`,
        driver: "http_api",
        boundary: "live_service",
        required: true,
        steps: [{ action: "request", url: cleanUrl }],
        assert: { httpStatus: 200, noNetwork5xx: true },
      },
      {
        id: "browser-ui-check",
        title: `Verify browser UI, console errors, and 5xx on ${cleanUrl}`,
        driver: "browser",
        boundary: "browser_ui",
        required: true,
        ...(typeof cookieProfile === "string" && cookieProfile.trim() ? { cookieProfile: cookieProfile.trim() } : {}),
        steps: [
          { action: "goto", url: cleanUrl },
          { action: "screenshot" },
        ],
        assert: { noConsoleErrors: true, noNetwork5xx: true },
      },
    );
  }

  return {
    version: 1,
    title: `${name} Real-State QA Plan`,
    environment: {
      env: cleanEnv,
      os: cleanEnv === "local" ? "any" : "linux",
      ...(typeof targetId === "string" && targetId.trim() ? { targetId: targetId.trim() } : {}),
    },
    preflightParity:
      cleanEnv === "local"
        ? isGitRepo
          ? {
              command: "git rev-parse --short=12 HEAD",
              expectHeadShaPrefix: true,
            }
          : {
              command: "node -v",
              expectContains: "v",
            }
        : {
            command: "uname -s",
            expectContains: "Linux",
          },
    hygiene: {
      checkOrphanProcesses: true,
      watchPatterns: ["chromium", "chrome", "playwright"],
    },
    scenarios,
  };
}
