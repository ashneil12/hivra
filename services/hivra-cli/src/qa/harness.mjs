import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";
const CUA_MODULE_URL = new URL("../cua/index.mjs", import.meta.url);
let cachedCuaModulePromise = null;
async function loadCuaModule() {
  if (!cachedCuaModulePromise) {
    cachedCuaModulePromise = import("../cua/index.mjs").catch((err) => {
      if (err?.code === "ERR_MODULE_NOT_FOUND" && !existsSync(CUA_MODULE_URL)) {
        return null;
      }
      cachedCuaModulePromise = null;
      throw err;
    });
  }
  return cachedCuaModulePromise;
}
import { detectPartialClaimsInTexts, evaluateGoalContract, extractGoalTargetsFromTitle, getJsonPath, normalizeGoalContract, tryParseJson } from "../goal-contract.mjs";
import { createVerifiedCheckpoint } from "../local-memory.mjs";
import { SecretRedactor } from "../redactor.mjs";
import { runLocalChromeCdpSteps, runSidecarBrowserSteps, scrubBrowserText } from "./browser-cdp.mjs";
import { collectScopedCookiesForSteps } from "./cookies.mjs";
import { defaultBoundaryForDriver, validateQaPlan } from "./plan.mjs";
import { attestQaReceiptDigest } from "../accountability/evidence.mjs";
import { buildQaReceipt, captureBuildStamp, writeQaReceiptFile } from "./receipt.mjs";
import { provisionQaTarget, QaEnvironmentBlockedError } from "./target-env.mjs";

const sharedRedactor = new SecretRedactor();

function scrubText(input) {
  return scrubSecretsFromText(sharedRedactor.redactText(String(input ?? "")));
}

async function runCliScenario({ scenario, target }) {
  let lastExec = { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  const commands = [];
  const stepFailures = [];
  for (let i = 0; i < scenario.steps.length; i += 1) {
    const step = scenario.steps[i];
    const cmd = String(step.command || "").trim();
    if (!cmd) throw new Error(`cli_daemon step in "${scenario.id}" requires 'command'.`);
    lastExec = await target.exec(cmd, {
      cwd: typeof step.cwd === "string" && step.cwd.trim() ? step.cwd.trim() : undefined,
      timeoutMs: step.timeoutMs || scenario.timeoutMs,
      env: step.env,
    });
    commands.push({ command: scrubText(cmd), exitCode: lastExec.exitCode, durationMs: lastExec.durationMs });
    const isLast = i === scenario.steps.length - 1;
    if (!isLast && !step.allowFailure) {
      const wantCode = step.expectExitCode !== undefined ? Number(step.expectExitCode) : 0;
      if (lastExec.exitCode !== wantCode) {
        stepFailures.push(`step ${i + 1} expected exitCode ${wantCode}, got ${lastExec.exitCode}`);
        break;
      }
    }
  }

  const stdoutClean = scrubText(lastExec.stdout);
  const stderrClean = scrubText(lastExec.stderr);
  const a = scenario.assert || {};
  const failures = [...stepFailures];
  const expectedExit = a.exitCode !== undefined ? Number(a.exitCode) : 0;
  if (stepFailures.length === 0 && lastExec.exitCode !== expectedExit) {
    failures.push(`expected exitCode ${expectedExit}, got ${lastExec.exitCode}`);
  }
  if (a.stdoutContains) {
    const needles = Array.isArray(a.stdoutContains) ? a.stdoutContains : [a.stdoutContains];
    for (const n of needles) {
      if (!stdoutClean.includes(String(n))) failures.push(`stdout missing "${n}"`);
    }
  }
  if (a.stdoutNotContains) {
    const needles = Array.isArray(a.stdoutNotContains) ? a.stdoutNotContains : [a.stdoutNotContains];
    for (const n of needles) {
      if (stdoutClean.includes(String(n))) failures.push(`stdout unexpectedly contained "${n}"`);
    }
  }
  if (a.jsonPathEquals && typeof a.jsonPathEquals === "object") {
    const parsed = tryParseJson(stdoutClean);
    if (parsed === undefined) {
      failures.push("stdout was not valid JSON for jsonPathEquals assertion");
    } else {
      for (const [k, expected] of Object.entries(a.jsonPathEquals)) {
        const actual = getJsonPath(parsed, k);
        if (!isDeepStrictEqual(actual, expected)) {
          failures.push(`jsonPath "${k}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        }
      }
    }
  }

  return {
    status: failures.length === 0 ? "pass" : "fail",
    detail: failures.length === 0 ? `CLI scenario passed (exit ${lastExec.exitCode}).` : failures.join("; "),
    executedAgainst: target.env === "local" ? "installed_binary" : "live_service",
    rawOutput: stdoutClean.slice(0, 65536),
    evidence: {
      exitCode: lastExec.exitCode,
      commands,
      stdoutExcerpt: stdoutClean.slice(0, 1200),
      stderrExcerpt: stderrClean.slice(0, 600),
    },
    artifacts: [],
  };
}

async function runHttpScenario({ scenario, fetchImpl }) {
  let lastStatus = 0;
  let lastBody = "";
  let lastUrl = "";
  const seen5xx = [];
  for (const step of scenario.steps) {
    const url = String(step.url || "").trim();
    if (!url) throw new Error(`http_api step in "${scenario.id}" requires 'url'.`);
    lastUrl = scrubText(url);
    const stepTimeout = Math.max(1000, Number(step.timeoutMs || scenario.timeoutMs || 30_000));
    const res = await fetchImpl(url, {
      method: String(step.method || "GET").toUpperCase(),
      headers: step.headers || {},
      ...(step.body !== undefined ? { body: typeof step.body === "string" ? step.body : JSON.stringify(step.body) } : {}),
      signal: AbortSignal.timeout(stepTimeout),
    });
    lastStatus = res.status;
    lastBody = scrubText(await res.text());
    if (lastStatus >= 500) {
      seen5xx.push({ url: lastUrl, status: lastStatus });
    }
  }

  const a = scenario.assert || {};
  const failures = [];
  if (a.httpStatus !== undefined && lastStatus !== Number(a.httpStatus)) {
    failures.push(`expected HTTP ${a.httpStatus}, got ${lastStatus}`);
  }
  if (a.noNetwork5xx && seen5xx.length > 0) {
    failures.push(`HTTP 5xx response(s): ${seen5xx.map((s) => `${s.status} ${s.url}`).slice(0, 3).join(", ")}`);
  }
  if (a.bodyContains) {
    const needles = Array.isArray(a.bodyContains) ? a.bodyContains : [a.bodyContains];
    for (const n of needles) {
      if (!lastBody.includes(String(n))) failures.push(`response body missing "${n}"`);
    }
  }
  if (a.bodyNotContains) {
    const needles = Array.isArray(a.bodyNotContains) ? a.bodyNotContains : [a.bodyNotContains];
    for (const n of needles) {
      if (lastBody.includes(String(n))) failures.push(`response body unexpectedly contained "${n}"`);
    }
  }
  if (a.jsonPathEquals && typeof a.jsonPathEquals === "object") {
    const parsed = tryParseJson(lastBody);
    if (parsed === undefined) {
      failures.push("HTTP body was not valid JSON for jsonPathEquals assertion");
    } else {
      for (const [k, expected] of Object.entries(a.jsonPathEquals)) {
        const actual = getJsonPath(parsed, k);
        if (!isDeepStrictEqual(actual, expected)) {
          failures.push(`jsonPath "${k}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        }
      }
    }
  }

  return {
    status: failures.length === 0 ? "pass" : "fail",
    detail: failures.length === 0 ? `HTTP ${lastStatus} on ${lastUrl}` : failures.join("; "),
    executedAgainst: (() => {
      try {
        const host = new URL(lastUrl).hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
        if (!host || host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":")) return "live_service";
        return host.startsWith("canary.") || host.includes(".canary.") ? "canary" : "live_service";
      } catch {
        return "live_service";
      }
    })(),
    rawOutput: lastBody.slice(0, 65536),
    evidence: {
      url: lastUrl,
      status: lastStatus,
      bodyExcerpt: lastBody.slice(0, 1200),
    },
    artifacts: [],
  };
}

async function runBrowserDriverScenario({ scenario, plan, target, runId, artifactDir, sidecarToken, chromeBinary, cookiesDir, homeDir, env, fetchImpl, onSpawnChrome }) {
  const envSidecarUrl = String(env?.HIVRA_BROWSER_SIDECAR_URL || "").trim();
  const sidecarUrl = String(plan.environment?.sidecarUrl || envSidecarUrl || "").trim();
  let effectiveSidecarToken = sidecarToken || "";
  if (!effectiveSidecarToken && sidecarUrl && envSidecarUrl && env?.HIVRA_BROWSER_SIDECAR_TOKEN) {
    try {
      if (new URL(sidecarUrl).origin === new URL(envSidecarUrl).origin) {
        effectiveSidecarToken = env.HIVRA_BROWSER_SIDECAR_TOKEN;
      }
    } catch {}
  }
  if (sidecarUrl) {
    let parsedSidecar;
    try { parsedSidecar = new URL(sidecarUrl); } catch { throw new Error(`Invalid sidecarUrl: ${sidecarUrl}`); }
    if (parsedSidecar.protocol !== "http:" && parsedSidecar.protocol !== "https:") {
      throw new Error(`Unsupported sidecarUrl protocol: ${parsedSidecar.protocol}`);
    }
  }
  if ((target.env === "ephemeral_vm" || target.env === "cloud_computer") && !sidecarUrl) {
    return {
      status: "blocked_env",
      detail: `Browser scenarios under "${target.env}" require a Hivra Browser Sidecar URL (--sidecar-url or HIVRA_BROWSER_SIDECAR_URL); refusing to run local Chrome and stamp it "${target.env}".`,
      executedAgainst: "browser_ui",
      evidence: {},
      artifacts: [],
    };
  }

  let scopedCookies = [];
  let cookieScope = null;
  if (scenario.cookieProfile) {
    const loaded = collectScopedCookiesForSteps({
      profile: scenario.cookieProfile,
      steps: scenario.steps,
      cookiesDir,
      homeDir,
      env,
    });
    scopedCookies = loaded.cookies;
    cookieScope = {
      profile: scenario.cookieProfile,
      allowDomains: loaded.allowDomains,
      matchedCount: scopedCookies.length,
      cookieNames: scopedCookies.map((c) => `${c.name}@${c.domain}`),
    };
  }

  if (sidecarUrl && scopedCookies.length > 0) {
    const parsedSidecar = new URL(sidecarUrl);
    const isLoopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsedSidecar.hostname.toLowerCase());
    const matchesEnv = envSidecarUrl
      ? (() => { try { return parsedSidecar.origin === new URL(envSidecarUrl).origin; } catch { return false; } })()
      : false;
    const trustedOrigin = isLoopback || matchesEnv;
    if (!trustedOrigin) {
      throw new Error("Refusing to send browser cookies to an untrusted sidecarUrl origin (must match HIVRA_BROWSER_SIDECAR_URL or loopback).");
    }
  }

  const sidecarIdentity = scenario.identity || `qa-${runId}-${scenario.id}`.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 64);
  const outcome = sidecarUrl
    ? await runSidecarBrowserSteps({
        sidecarUrl,
        sidecarToken: effectiveSidecarToken,
        identity: sidecarIdentity,
        cookies: scopedCookies,
        steps: scenario.steps,
        artifactDir,
        scenarioId: scenario.id,
        timeoutMs: scenario.timeoutMs,
        fetchImpl,
      })
    : await runLocalChromeCdpSteps({
        steps: scenario.steps,
        cookies: scopedCookies,
        artifactDir,
        scenarioId: scenario.id,
        chromeBinary,
        timeoutMs: scenario.timeoutMs,
        fetchImpl,
        onSpawn: onSpawnChrome,
      });

  if (outcome.blockedEnv) {
    return {
      status: "blocked_env",
      detail: outcome.reason || "Browser runtime unavailable.",
      executedAgainst: "browser_ui",
      evidence: {},
      artifacts: [],
    };
  }

  const a = scenario.assert || {};
  const failures = [];
  if (cookieScope && cookieScope.matchedCount > 0 && Number(outcome.cookiesInjected ?? 0) === 0) {
    failures.push(`scoped cookie injection failed: matched ${cookieScope.matchedCount} cookie(s) for profile "${cookieScope.profile}" but 0 were accepted by browser`);
  }
  if (a.noConsoleErrors) {
    if (outcome.consoleTelemetryCaptured === false) {
      failures.push("browser backend did not report console error telemetry (cannot verify noConsoleErrors)");
    } else if (outcome.consoleErrors.length > 0) {
      failures.push(`console errors: ${outcome.consoleErrors.slice(0, 3).join(" | ")}`);
    }
  }
  if (a.noNetwork5xx) {
    if (outcome.networkTelemetryCaptured === false) {
      failures.push("browser backend did not report network 5xx telemetry (cannot verify noNetwork5xx)");
    } else if (outcome.network5xx.length > 0) {
      failures.push(`network 5xx: ${outcome.network5xx.map((n) => `${n.status} ${n.url}`).slice(0, 3).join(" | ")}`);
    }
  }
  if (a.visibleTextContains) {
    const needles = Array.isArray(a.visibleTextContains) ? a.visibleTextContains : [a.visibleTextContains];
    for (const n of needles) {
      if (!outcome.bodyText.includes(String(n))) failures.push(`page text missing "${n}"`);
    }
  }

  const scrubbedUrl = scrubBrowserText(outcome.url, scopedCookies);
  return {
    status: failures.length === 0 ? "pass" : "fail",
    detail: failures.length === 0 ? `Browser verified (${outcome.backend}) on ${scrubbedUrl}` : failures.join("; "),
    executedAgainst: "browser_ui",
    evidence: {
      backend: outcome.backend,
      url: scrubbedUrl,
      title: outcome.title,
      consoleErrorCount: outcome.consoleErrors.length,
      network5xxCount: outcome.network5xx.length,
      consoleTelemetryCaptured: outcome.consoleTelemetryCaptured !== false,
      networkTelemetryCaptured: outcome.networkTelemetryCaptured !== false,
      ...(outcome.consoleErrors.length > 0 ? { consoleErrors: outcome.consoleErrors.slice(0, 10) } : {}),
      ...(outcome.network5xx.length > 0 ? { network5xx: outcome.network5xx.slice(0, 10) } : {}),
      ...(cookieScope ? { cookieScope: { ...cookieScope, injectedCount: Number(outcome.cookiesInjected ?? scopedCookies.length) } } : {}),
      bodyExcerpt: outcome.bodyText.slice(0, 1000),
    },
    artifacts: outcome.screenshotPath ? [outcome.screenshotPath] : [],
  };
}

const DESKTOP_CUA_DIRECT_ACTIONS = new Set([
  "click", "double_click", "right_click", "click_text", "fill", "type", "key", "scroll", "drag", "stop",
]);

function extractDesktopCuaSelector(step = {}, scenario = {}) {
  const sel = {};
  const winId = step.windowId ?? scenario.windowId;
  const pid = step.pid ?? scenario.pid;
  const bundleId = step.bundleId ?? scenario.bundleId;
  const appName = step.appName ?? scenario.appName;
  const titleContains = step.titleContains ?? scenario.titleContains;
  if (typeof winId === "number" && Number.isFinite(winId)) sel.windowId = winId;
  if (typeof pid === "number" && Number.isFinite(pid)) sel.pid = pid;
  if (typeof bundleId === "string" && bundleId.trim()) sel.bundleId = bundleId.trim();
  if (typeof appName === "string" && appName.trim()) sel.appName = appName.trim();
  if (typeof titleContains === "string" && titleContains.trim()) sel.titleContains = titleContains.trim();
  return sel;
}

async function runDesktopCuaScenario({ scenario, target, cuaBackend, env = process.env }) {
  if ((target?.env === "ephemeral_vm" || target?.env === "cloud_computer") && !cuaBackend) {
    return {
      status: "blocked_env",
      detail: `Desktop CUA cannot target remote headless sandbox "${target.env}" without an explicit remote CUA backend.`,
      executedAgainst: "desktop_app",
      evidence: {},
      artifacts: [],
    };
  }
  const cua = await loadCuaModule();
  if (!cua) {
    return {
      status: "blocked_env",
      detail: "Desktop CUA driver requires the full Hivra CLI CUA runtime (not bundled in standalone @hivra/verify).",
      executedAgainst: "desktop_app",
      evidence: {},
      artifacts: [],
    };
  }
  const { createCuaBackend, enforceCuaWindowSafety, handleCuaTool, runCuaScript } = cua;
  let backend = cuaBackend;
  let ownedBackend = false;
  if (!backend) {
    try {
      backend = createCuaBackend();
      ownedBackend = true;
    } catch (err) {
      return {
        status: "blocked_env",
        detail: err instanceof Error ? err.message : String(err),
        executedAgainst: "desktop_app",
        evidence: {},
        artifacts: [],
      };
    }
  }
  try {
    if (typeof backend.ensureReady === "function") {
      const readiness = await backend.ensureReady({ requireScreenRecording: false }).catch(() => null);
      if (readiness && readiness.ready === false) {
        return {
          status: "blocked_env",
          detail: readiness.nextStep || "Desktop CUA runtime is not ready.",
          executedAgainst: "desktop_app",
          evidence: { permissions: readiness.permissions, missingTools: readiness.missingTools },
          artifacts: [],
        };
      }
    }

    const logs = [];
    const artifacts = [];
    const failures = [];

    for (const step of scenario.steps) {
      const sel = extractDesktopCuaSelector(step, scenario);
      enforceCuaWindowSafety(sel, env);
      const act = String(step.action || "").trim().toLowerCase();
      const delivery = step.delivery === "foreground" || (step.delivery !== "background" && scenario.delivery === "foreground") ? "foreground" : "background";

      if (act === "script") {
        if (typeof step.code !== "string" || !step.code.trim()) {
          throw new Error(`desktop_cua script step in "${scenario.id}" requires 'code'.`);
        }
        const res = await runCuaScript({
          client: backend,
          target: Object.keys(sel).length > 0 ? sel : undefined,
          code: step.code,
          delivery,
          timeoutMs: step.timeoutMs || scenario.timeoutMs,
          maxSteps: step.maxSteps,
          proofScreenshotPath: step.proofScreenshotPath,
          env,
        });
        if (res.proofScreenshotPath) artifacts.push(res.proofScreenshotPath);
        if (!res.ok) failures.push(res.error || "desktop CUA script failed");
        logs.push(scrubText(JSON.stringify(res)).slice(0, 1200));
      } else if (act === "see") {
        const snap = typeof backend.windows === "function"
          ? await handleCuaTool(
              "hivra_cua_see",
              {
                ...sel,
                screenshot: Boolean(step.screenshot || step.screenshotPath || step.screenshotBase64),
                screenshotPath: step.screenshotPath,
                screenshotBase64: Boolean(step.screenshotBase64),
                maxElements: step.maxElements,
                includeStaticText: step.includeStaticText,
              },
              { backend, env },
            )
          : await backend.see(sel, {
              screenshot: Boolean(step.screenshot || step.screenshotPath || step.screenshotBase64),
              screenshotPath: step.screenshotPath,
            });
        if (snap?.window) enforceCuaWindowSafety(snap.window, env);
        if (snap?.screenshotPath) artifacts.push(snap.screenshotPath);
        logs.push(scrubText(snap?.compactText || "").slice(0, 1200));
      } else if (act === "action" || DESKTOP_CUA_DIRECT_ACTIONS.has(act)) {
        const actionName = act === "action" ? String(step.cuaAction || step.op || "").trim().toLowerCase() : act;
        const res = await handleCuaTool(
          "hivra_cua_action",
          {
            ...step,
            ...sel,
            action: actionName,
            delivery,
          },
          { backend, env },
        );
        if (res && res.ok === false) failures.push(res.error || `desktop CUA action "${actionName}" failed`);
        const loggedRes = res && typeof res === "object" && "screenshotBase64" in res
          ? { ...res, screenshotBase64: "[omitted]" }
          : res;
        logs.push(scrubText(JSON.stringify(loggedRes)).slice(0, 1200));
      } else {
        throw new Error(`Unsupported desktop_cua step action "${step.action}" in "${scenario.id}".`);
      }
    }

    const combined = logs.join("\n");
    const a = scenario.assert || {};
    if (a.cuaTextContains) {
      const needles = Array.isArray(a.cuaTextContains) ? a.cuaTextContains : [a.cuaTextContains];
      for (const n of needles) {
        if (!combined.includes(String(n))) failures.push(`desktop CUA output missing "${n}"`);
      }
    }
    if (a.cuaTextNotContains) {
      const needles = Array.isArray(a.cuaTextNotContains) ? a.cuaTextNotContains : [a.cuaTextNotContains];
      for (const n of needles) {
        if (combined.includes(String(n))) failures.push(`desktop CUA output unexpectedly contained "${n}"`);
      }
    }
    return {
      status: failures.length === 0 ? "pass" : "fail",
      detail: failures.length === 0 ? "Desktop CUA scenario passed." : failures.join("; "),
      executedAgainst: "desktop_app",
      evidence: { outputExcerpt: combined.slice(0, 1200) },
      artifacts,
    };
  } finally {
    if (ownedBackend && typeof backend?.stop === "function") {
      await backend.stop().catch(() => {});
    }
  }
}

function applyEnvironmentOverrides(rawPlanInput, envOverride) {
  if (!envOverride || typeof envOverride !== "object") return rawPlanInput;
  let parsed;
  if (typeof rawPlanInput === "string") {
    try {
      parsed = JSON.parse(rawPlanInput);
    } catch (err) {
      throw new Error(`Invalid QA plan JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    parsed = structuredClone(rawPlanInput);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const currentEnv = parsed.environment && typeof parsed.environment === "object" ? parsed.environment : {};
  const nextEnv = { ...currentEnv };
  if (typeof envOverride.env === "string" && envOverride.env.trim()) {
    const overridden = envOverride.env.trim();
    if (overridden !== nextEnv.env && overridden === "ephemeral_vm" && !envOverride.targetId) {
      delete nextEnv.targetId;
    }
    nextEnv.env = overridden;
    if (overridden === "ephemeral_vm" || overridden === "cloud_computer") {
      nextEnv.os = "linux";
    }
  }
  if (typeof envOverride.targetId === "string" && envOverride.targetId.trim()) {
    nextEnv.targetId = envOverride.targetId.trim();
  }
  if (typeof envOverride.sidecarUrl === "string" && envOverride.sidecarUrl.trim()) {
    nextEnv.sidecarUrl = envOverride.sidecarUrl.trim();
  }
  return { ...parsed, environment: nextEnv };
}

function mergeGoalContracts(planContract, overrideContract, expectList) {
  const cleanExpect = (Array.isArray(expectList) ? expectList : expectList ? [expectList] : []).filter(Boolean);
  const hasOverride = Boolean(overrideContract && typeof overrideContract === "object" && !Array.isArray(overrideContract));
  if (!planContract && !hasOverride && cleanExpect.length === 0) return null;
  const basePlan = planContract ? { ...planContract } : {};
  if (hasOverride) {
    if (overrideContract.operator !== undefined && overrideContract.countOperator === undefined && (overrideContract.expectedCount !== undefined || overrideContract.expectedState === undefined)) {
      delete basePlan.countOperator;
    }
    if (overrideContract.operator !== undefined && overrideContract.stateOperator === undefined && overrideContract.expectedState !== undefined) {
      delete basePlan.stateOperator;
    }
    if (overrideContract.expectedCount !== undefined && overrideContract.minCount === undefined) {
      delete basePlan.minCount;
    }
  }
  const merged = {
    ...basePlan,
    ...(hasOverride ? overrideContract : {}),
    assertions: [
      ...(Array.isArray(planContract?.assertions) ? planContract.assertions : []).filter((a) => {
        if (hasOverride && overrideContract.expectedCount !== undefined && (a.kind === "count_condition" || a.kind === "ratio_target")) {
          return false;
        }
        if (hasOverride && overrideContract.expectedState !== undefined && a.kind === "state_condition") {
          return false;
        }
        return true;
      }),
      ...(hasOverride && Array.isArray(overrideContract.expectations) ? overrideContract.expectations : []),
      ...(hasOverride && Array.isArray(overrideContract.assertions) ? overrideContract.assertions : []),
    ],
  };
  return normalizeGoalContract(merged, cleanExpect);
}

export async function runQaPlan({
  planInput,
  repoDir = process.cwd(),
  artifactDir,
  receiptOutputPath,
  hmacKey,
  hubClient = null,
  cuaBackend = null,
  chromeBinary,
  sidecarToken,
  cookiesDir,
  recordCheckpoint = false,
  checkpointGoal = "",
  goalContractOverride = null,
  expect = [],
  localMemoryDir,
  cliDir,
  accountabilityDir,
  homeDir = os.homedir(),
  env = process.env,
  envOverride = null,
  fetchImpl = globalThis.fetch,
  execFileImpl,
} = {}) {
  const startedAt = Date.now();
  const runId = `qa-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const effectiveInput = applyEnvironmentOverrides(planInput, envOverride);
  const { plan, planSha256 } = validateQaPlan(effectiveInput);
  const effectiveGoalContract = mergeGoalContracts(plan.goalContract || null, goalContractOverride, expect);
  const build = captureBuildStamp(repoDir);
  const effectiveArtifactDir = artifactDir || path.join(os.tmpdir(), `hivra-qa-artifacts-${runId}`);

  let target;
  try {
    target = await provisionQaTarget({ spec: plan.environment, repoDir, hubClient, execFileImpl });
  } catch (err) {
    const msg = scrubText(err instanceof Error ? err.message : String(err));
    const blockedScenarios = plan.scenarios.map((s) => ({
      scenarioId: s.id,
      title: s.title,
      required: s.required,
      status: "blocked_env",
      driver: s.driver,
      requiredBoundary: s.boundary,
      executedAgainst: s.boundary,
      env: plan.environment.env,
      os: plan.environment.os,
      targetLabel: `blocked:${plan.environment.env}`,
      durationMs: 0,
      detail: msg,
      evidence: {},
      artifacts: [],
    }));
    const blockedGoalContract = effectiveGoalContract
      ? {
          checked: true,
          passed: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          expectedCount: effectiveGoalContract.expectedCount ?? null,
          minCount: effectiveGoalContract.minCount ?? effectiveGoalContract.expectedCount ?? null,
          achievedCount: 0,
          unit: effectiveGoalContract.unit ?? null,
          expectedState: effectiveGoalContract.expectedState ?? null,
          actualState: null,
          assertions: [],
          failures: [`Target unavailable: ${msg}`],
          summary: `RED / INCOMPLETE (target unavailable: ${msg.slice(0, 80)})`,
        }
      : null;
    const built = buildQaReceipt({
      runId,
      plan,
      planSha256,
      build,
      targetParity: { checked: false, passed: false, detail: msg },
      hygiene: { checked: false, passed: true, leakedProcesses: [], detail: "Skipped (target unavailable)." },
      goalContract: blockedGoalContract,
      scenarios: blockedScenarios,
      totalDurationMs: Date.now() - startedAt,
      hmacKey,
    });
    const receipt = { payload: built.payload, integrity: built.integrity };
    const savedPath = receiptOutputPath ? writeQaReceiptFile(receiptOutputPath, receipt) : null;
    return {
      ok: false,
      verdict: built.payload.verdict,
      ...(blockedGoalContract ? { goalContract: blockedGoalContract } : {}),
      blockedEnv: err instanceof QaEnvironmentBlockedError,
      receipt,
      coverage: built.coverage,
      receiptPath: savedPath,
    };
  }

  let targetParity = { checked: false, passed: true, detail: "No preflight parity configured." };
  let hygiene = { checked: false, passed: true, leakedProcesses: [], detail: "No orphan-process check configured." };
  let goalContractResult = null;
  const scenarioResults = [];
  const scenarioObservedTexts = [];
  let teardownResult = null;
  const spawnedChromePids = new Set();
  const runChromeUserDataDirs = new Set();
  let ranDesktopCua = false;

  try {
    // 1. Preflight target parity check
    if (plan.preflightParity?.command) {
      try {
        const pRes = await target.exec(plan.preflightParity.command, {
          timeoutMs: plan.preflightParity.timeoutMs || 10_000,
        });
        const observed = scrubText(pRes.stdout).trim();
        let ok = pRes.exitCode === 0;
        let failReason = "";
        if (ok && plan.preflightParity.expectContains && !observed.includes(plan.preflightParity.expectContains)) {
          ok = false;
          failReason = `missing expected "${plan.preflightParity.expectContains}"`;
        }
        if (ok && plan.preflightParity.expectHeadShaPrefix) {
          if (build.headSha === "non-git") {
            ok = false;
            failReason = "local repoDir is not a git repository (cannot verify HEAD SHA parity)";
          } else {
            const shortSha = build.headSha.slice(0, 7);
            if (!observed.includes(shortSha)) {
              ok = false;
              failReason = `expected HEAD prefix ${shortSha}`;
            }
          }
        }
        const errHint = pRes.exitCode !== 0 && pRes.stderr ? ` (stderr: ${scrubText(pRes.stderr).trim().slice(0, 120)})` : "";
        targetParity = {
          checked: true,
          passed: ok,
          command: plan.preflightParity.command,
          observed: observed.slice(0, 200),
          detail: ok
            ? `Target parity verified (${observed.slice(0, 80)}).`
            : `Target parity mismatch: observed "${observed.slice(0, 120)}"${failReason ? ` (${failReason})` : ""}${errHint}.`,
        };
      } catch (parityErr) {
        targetParity = {
          checked: true,
          passed: false,
          command: plan.preflightParity.command,
          observed: "",
          detail: `Target parity command failed: ${scrubText(parityErr instanceof Error ? parityErr.message : String(parityErr))}`,
        };
      }
    }

    // 2. Baseline processes for orphan-process hygiene check
    const watchPatterns = (plan.hygiene?.watchPatterns || []).map((w) => String(w || "").trim().toLowerCase()).filter(Boolean);
    const canCheckProcesses = Boolean(plan.hygiene?.checkOrphanProcesses) && target.supportsProcessCheck !== false && watchPatterns.length > 0;
    const baselinePids = new Set();
    let baselineError = null;
    if (canCheckProcesses) {
      try {
        const before = await target.listProcesses();
        for (const p of before) baselinePids.add(p.pid);
      } catch (err) {
        baselineError = err instanceof Error ? err.message : String(err);
      }
    }

    // 3. Execute scenarios across real surface drivers
    for (const scenario of plan.scenarios) {
      const sStart = Date.now();
      let res;
      try {
        if (scenario.driver === "cli_daemon") {
          res = await runCliScenario({ scenario, target });
        } else if (scenario.driver === "http_api") {
          res = await runHttpScenario({ scenario, fetchImpl });
        } else if (scenario.driver === "browser") {
          res = await runBrowserDriverScenario({
            scenario,
            plan,
            target,
            runId,
            artifactDir: effectiveArtifactDir,
            sidecarToken,
            chromeBinary,
            cookiesDir,
            homeDir,
            env,
            fetchImpl,
            onSpawnChrome: ({ pid, userDataDir }) => {
              if (Number.isFinite(pid)) spawnedChromePids.add(pid);
              if (typeof userDataDir === "string" && userDataDir) runChromeUserDataDirs.add(userDataDir);
            },
          });
        } else if (scenario.driver === "desktop_cua") {
          ranDesktopCua = true;
          res = await runDesktopCuaScenario({ scenario, target, cuaBackend, env });
        } else {
          res = {
            status: "fail",
            detail: `Unsupported driver "${scenario.driver}".`,
            executedAgainst: scenario.boundary,
            evidence: {},
            artifacts: [],
          };
        }
      } catch (err) {
        res = {
          status: "fail",
          detail: scrubText(err instanceof Error ? err.message : String(err)),
          executedAgainst: scenario.boundary,
          evidence: {},
          artifacts: [],
        };
      }

      const executionEnv =
        scenario.driver === "browser" && res.evidence?.backend === "hivra-browser-sidecar"
          ? "cloud_sidecar"
          : scenario.driver === "http_api" && target.env !== "local"
            ? "runner_http"
            : target.env;

      if (res.rawOutput) scenarioObservedTexts.push(res.rawOutput);
      else if (res.evidence?.stdoutExcerpt) scenarioObservedTexts.push(res.evidence.stdoutExcerpt);
      if (res.evidence?.bodyExcerpt && !res.rawOutput) scenarioObservedTexts.push(res.evidence.bodyExcerpt);
      if (res.evidence?.outputExcerpt) scenarioObservedTexts.push(res.evidence.outputExcerpt);
      scenarioResults.push({
        scenarioId: scenario.id,
        title: scenario.title,
        required: scenario.required,
        status: res.status,
        driver: scenario.driver,
        requiredBoundary: scenario.boundary,
        executedAgainst: res.executedAgainst || scenario.boundary,
        env: executionEnv,
        os: executionEnv === target.env ? target.os : "any",
        targetLabel: executionEnv === target.env ? target.targetLabel : `${executionEnv}:${scenario.id}`,
        durationMs: Date.now() - sStart,
        detail: res.detail,
        evidence: res.evidence || {},
        artifacts: Array.isArray(res.artifacts) ? res.artifacts : [],
      });
    }

    if (!cuaBackend && ranDesktopCua) {
      const cua = await loadCuaModule().catch(() => null);
      if (typeof cua?.stopAllCuaBackends === "function") {
        try {
          await cua.stopAllCuaBackends();
        } catch {}
      }
    }

    // 4. Orphan process hygiene check
    if (plan.hygiene?.checkOrphanProcesses) {
      if (target.supportsProcessCheck === false) {
        hygiene = {
          checked: false,
          passed: true,
          leakedProcesses: [],
          detail: `Orphan process check is unsupported on target environment "${target.env}" (${target.os}).`,
        };
      } else if (watchPatterns.length === 0) {
        hygiene = {
          checked: false,
          passed: true,
          leakedProcesses: [],
          detail: "Orphan process check skipped because no watchPatterns were configured.",
        };
      } else {
        try {
          if (baselineError) throw new Error(`Baseline process snapshot failed: ${baselineError}`);
          const allow = (plan.hygiene.allowNewProcesses || []).map((w) => String(w || "").toLowerCase()).filter(Boolean);
          const isBrowserWatchPattern = (w) => w === "chrome" || w === "chromium" || w === "playwright";
          const isRunOwnedProcess = (p) => {
            if (spawnedChromePids.has(p.pid)) return true;
            if (p.command.includes(runId)) return true;
            for (const dir of runChromeUserDataDirs) {
              if (dir && p.command.includes(dir)) return true;
            }
            return false;
          };
          const isUnrelatedConcurrentBrowser = (p, lower) => {
            if (isRunOwnedProcess(p)) return false;
            if (lower.includes("--user-data-dir=")) return true;
            if (/--type=(?:renderer|gpu-process|utility|zygote|crashpad|broker|network-service|storage-service)\b/.test(lower)) {
              return true;
            }
            if (lower.includes("chrome helper") || lower.includes("chromium helper") || lower.includes("crashpad_handler")) {
              return true;
            }
            if (lower.includes("playwright_chromiumdev_profile") || lower.includes("ms-playwright")) {
              return true;
            }
            return false;
          };
          const findLeaked = (procs) =>
            procs.filter((p) => {
              if (baselinePids.has(p.pid)) return false;
              const lower = p.command.toLowerCase();
              if (allow.some((a) => lower.includes(a))) return false;
              return watchPatterns.some((w) => {
                if (!lower.includes(w)) return false;
                if (isBrowserWatchPattern(w) && isUnrelatedConcurrentBrowser(p, lower)) return false;
                return true;
              });
            });
          let leaked = findLeaked(await target.listProcesses());
          if (leaked.length > 0) {
            await sleep(450);
            leaked = findLeaked(await target.listProcesses());
          }
          hygiene = {
            checked: true,
            passed: leaked.length === 0,
            leakedProcesses: leaked.slice(0, 20),
            detail:
              leaked.length === 0
                ? "No orphan processes leaked."
                : `Detected ${leaked.length} leaked process(es): ${leaked.map((l) => l.pid).join(", ")}.`,
          };
        } catch (hygErr) {
          hygiene = {
            checked: true,
            passed: false,
            leakedProcesses: [],
            detail: `Orphan process check failed: ${scrubText(hygErr instanceof Error ? hygErr.message : String(hygErr))}`,
          };
        }
      }
    }

    // 5. Goal-contract verification (executed on target before teardown so ephemeral/remote state is live)
    const titleTargets = extractGoalTargetsFromTitle(checkpointGoal || plan.title || "");
    const intrinsicBatchPartials = detectPartialClaimsInTexts(scenarioObservedTexts, { strictBatchOnly: true }).partials;
    const observedPartials = detectPartialClaimsInTexts(scenarioObservedTexts, { strictBatchOnly: false }).partials;
    const matchingTitleTarget = !effectiveGoalContract
      ? titleTargets.find((t) => observedPartials.some((p) => p.expected === t.count)) || null
      : null;
    const contractToEvaluate =
      effectiveGoalContract ||
      (matchingTitleTarget ? { expectedCount: matchingTitleTarget.count, unit: matchingTitleTarget.unit } : null);
    if (contractToEvaluate || intrinsicBatchPartials.length > 0) {
      try {
        goalContractResult = await evaluateGoalContract({
          goalContract: contractToEvaluate,
          cwd: repoDir,
          env,
          execCommand: (cmd) => target.exec(cmd, { timeoutMs: 60_000 }),
          observedTexts: scenarioObservedTexts,
          driftTexts: [checkpointGoal || plan.title || ""].filter(Boolean),
          allowIntrinsicDriftCheck: true,
        });
      } catch (gcErr) {
        const gcMsg = scrubText(gcErr instanceof Error ? gcErr.message : String(gcErr));
        const safeContract = contractToEvaluate || {};
        goalContractResult = {
          checked: true,
          passed: false,
          status: "RED",
          verdict: "INCOMPLETE",
          stamp: "RED / INCOMPLETE",
          expectedCount: safeContract.expectedCount ?? null,
          minCount: safeContract.minCount ?? null,
          achievedCount: null,
          countOperator: safeContract.countOperator || ">=",
          unit: safeContract.unit ?? null,
          expectedState: safeContract.expectedState ?? null,
          actualState: null,
          stateOperator: safeContract.stateOperator || "==",
          assertions: [],
          failures: [`Goal-contract probe failed: ${gcMsg}`],
          summary: `RED / INCOMPLETE (probe error: ${gcMsg.slice(0, 80)})`,
        };
      }
    }
  } finally {
    if (!cuaBackend && ranDesktopCua) {
      const cua = await loadCuaModule().catch(() => null);
      if (typeof cua?.stopAllCuaBackends === "function") {
        try {
          await cua.stopAllCuaBackends();
        } catch {}
      }
    }
    teardownResult = await target.teardown().catch((err) => ({
      attempted: target.env === "ephemeral_vm",
      deleted: false,
      detail: scrubText(err instanceof Error ? err.message : String(err)),
    }));
  }

  if (target.env === "ephemeral_vm" && teardownResult?.attempted) {
    const cleaned = Boolean(teardownResult.deleted);
    hygiene = {
      ...hygiene,
      checked: true,
      passed: hygiene.passed && cleaned,
      ephemeralTeardown: teardownResult,
      detail: cleaned
        ? `${hygiene.detail} ${teardownResult.detail}`.trim()
        : `Ephemeral VM cleanup failed: ${teardownResult.detail}`,
    };
  }

  const built = buildQaReceipt({
    runId,
    plan,
    planSha256,
    build,
    targetParity,
    hygiene,
    goalContract: goalContractResult,
    scenarios: scenarioResults,
    totalDurationMs: Date.now() - startedAt,
    hmacKey,
  });

  const receipt = { payload: built.payload, integrity: built.integrity };
  const savedPath = receiptOutputPath ? writeQaReceiptFile(receiptOutputPath, receipt) : null;
  if (built.coverage.passed && built.integrity?.digest) {
    try {
      attestQaReceiptDigest({
        digest: built.integrity.digest,
        cwd: repoDir,
        accountabilityDir,
        cliDir,
        homeDir,
        env,
      });
    } catch {
      // Do not fail QA execution if optional accountability directory is read-only.
    }
  }

  let checkpoint = null;
  if (recordCheckpoint && (built.coverage.passed || (goalContractResult?.checked && !goalContractResult.passed))) {
    const passedChecks = scenarioResults
      .filter((s) => s.status === "pass")
      .map((s) => `${s.scenarioId} (${s.driver}/${s.executedAgainst}): ${s.detail}`);
    const created = createVerifiedCheckpoint({
      cwd: repoDir,
      goal: checkpointGoal || `QA plan "${plan.title || runId}" (${built.payload.summary.passed}/${built.payload.summary.total} scenario(s) passed)`,
      verifiedChecks: passedChecks,
      receiptDigest: `${built.integrity.alg}:${built.integrity.digest}`,
      goalContract: goalContractResult,
      localMemoryDir,
      homeDir,
      env,
    });
    checkpoint = {
      slug: created.page.slug,
      path: created.page.filePath,
      receiptDigest: `${built.integrity.alg}:${built.integrity.digest}`,
      trust: created.page.trust,
      ...(goalContractResult?.checked ? { stamp: goalContractResult.stamp } : {}),
    };
  }

  return {
    ok: built.coverage.passed,
    verdict: built.payload.verdict,
    ...(goalContractResult?.checked ? { goalContract: goalContractResult } : {}),
    blockedEnv: built.coverage.summary.requiredBlockedEnv > 0 && built.coverage.summary.requiredFailed === 0,
    receipt,
    coverage: built.coverage,
    receiptPath: savedPath,
    ...(checkpoint ? { checkpoint } : {}),
  };
}
