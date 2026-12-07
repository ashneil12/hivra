import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";
import { createCuaBackend, enforceCuaWindowSafety, handleCuaTool, runCuaScript } from "../cua/index.mjs";
import { createVerifiedCheckpoint } from "../local-memory.mjs";
import { runLocalChromeCdpSteps, runSidecarBrowserSteps } from "./browser-cdp.mjs";
import { loadScopedQaCookiesForUrl } from "./cookies.mjs";
import { defaultBoundaryForDriver, validateQaPlan } from "./plan.mjs";
import { buildQaReceipt, captureBuildStamp, writeQaReceiptFile } from "./receipt.mjs";
import { provisionQaTarget, QaEnvironmentBlockedError } from "./target-env.mjs";

function getJsonPath(root, dottedPath) {
  const segments = String(dottedPath || "").split(".").filter(Boolean);
  let cur = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[Number(seg)] : cur[seg];
  }
  return cur;
}

function tryParseJson(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if ((line.startsWith("{") && line.endsWith("}")) || (line.startsWith("[") && line.endsWith("]"))) {
        try {
          return JSON.parse(line);
        } catch {
          // keep scanning
        }
      }
    }
  }
  return undefined;
}

async function runCliScenario({ scenario, target }) {
  let lastExec = { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  const commands = [];
  for (const step of scenario.steps) {
    const cmd = String(step.command || "").trim();
    if (!cmd) throw new Error(`cli_daemon step in "${scenario.id}" requires 'command'.`);
    lastExec = await target.exec(cmd, {
      timeoutMs: step.timeoutMs || scenario.timeoutMs,
      env: step.env,
    });
    commands.push({ command: scrubSecretsFromText(cmd), exitCode: lastExec.exitCode, durationMs: lastExec.durationMs });
  }

  const stdoutClean = scrubSecretsFromText(lastExec.stdout);
  const stderrClean = scrubSecretsFromText(lastExec.stderr);
  const a = scenario.assert || {};
  const failures = [];

  if (a.exitCode !== undefined && lastExec.exitCode !== Number(a.exitCode)) {
    failures.push(`expected exitCode ${a.exitCode}, got ${lastExec.exitCode}`);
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
        if (actual !== expected) {
          failures.push(`jsonPath "${k}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        }
      }
    }
  }

  return {
    status: failures.length === 0 ? "pass" : "fail",
    detail: failures.length === 0 ? `CLI scenario passed (exit ${lastExec.exitCode}).` : failures.join("; "),
    executedAgainst: scenario.boundary || defaultBoundaryForDriver("cli_daemon"),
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
  for (const step of scenario.steps) {
    const url = String(step.url || "").trim();
    if (!url) throw new Error(`http_api step in "${scenario.id}" requires 'url'.`);
    lastUrl = url;
    const res = await fetchImpl(url, {
      method: String(step.method || "GET").toUpperCase(),
      headers: step.headers || {},
      ...(step.body !== undefined ? { body: typeof step.body === "string" ? step.body : JSON.stringify(step.body) } : {}),
    });
    lastStatus = res.status;
    lastBody = scrubSecretsFromText(await res.text());
  }

  const a = scenario.assert || {};
  const failures = [];
  if (a.httpStatus !== undefined && lastStatus !== Number(a.httpStatus)) {
    failures.push(`expected HTTP ${a.httpStatus}, got ${lastStatus}`);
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
        if (actual !== expected) {
          failures.push(`jsonPath "${k}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        }
      }
    }
  }

  return {
    status: failures.length === 0 ? "pass" : "fail",
    detail: failures.length === 0 ? `HTTP ${lastStatus} on ${lastUrl}` : failures.join("; "),
    executedAgainst: scenario.boundary || defaultBoundaryForDriver("http_api"),
    evidence: {
      url: lastUrl,
      status: lastStatus,
      bodyExcerpt: lastBody.slice(0, 1200),
    },
    artifacts: [],
  };
}

async function runBrowserDriverScenario({ scenario, plan, artifactDir, sidecarToken, chromeBinary, cookiesDir, homeDir, fetchImpl }) {
  const sidecarUrl = plan.environment?.sidecarUrl || process.env.HIVRA_BROWSER_SIDECAR_URL || "";
  let scopedCookies = [];
  let cookieWarning = null;
  if (scenario.cookieProfile) {
    if (sidecarUrl) {
      cookieWarning =
        "Local cookieProfile is ignored when running against a remote sidecarUrl; use sidecar identity auth or run local Chrome CDP.";
    } else {
      const firstGoto = (scenario.steps || []).find((s) => String(s?.action || "").toLowerCase() === "goto" && s?.url);
      const loaded = loadScopedQaCookiesForUrl({
        profile: scenario.cookieProfile,
        targetUrl: firstGoto?.url || "",
        cookiesDir,
        homeDir,
      });
      scopedCookies = loaded.cookies;
    }
  }
  const outcome = sidecarUrl
    ? await runSidecarBrowserSteps({
        sidecarUrl,
        sidecarToken: sidecarToken || process.env.HIVRA_BROWSER_SIDECAR_TOKEN || "",
        steps: scenario.steps,
        artifactDir,
        scenarioId: scenario.id,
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
  if (a.noConsoleErrors && outcome.consoleErrors.length > 0) {
    failures.push(`console errors: ${outcome.consoleErrors.slice(0, 3).join(" | ")}`);
  }
  if (a.noNetwork5xx && outcome.network5xx.length > 0) {
    failures.push(`network 5xx: ${outcome.network5xx.map((n) => `${n.status} ${n.url}`).slice(0, 3).join(" | ")}`);
  }
  if (a.visibleTextContains) {
    const needles = Array.isArray(a.visibleTextContains) ? a.visibleTextContains : [a.visibleTextContains];
    for (const n of needles) {
      if (!outcome.bodyText.includes(String(n))) failures.push(`page text missing "${n}"`);
    }
  }

  return {
    status: failures.length === 0 ? "pass" : "fail",
    detail: failures.length === 0 ? `Browser verified (${outcome.backend}) on ${outcome.url}` : failures.join("; "),
    executedAgainst: "browser_ui",
    evidence: {
      backend: outcome.backend,
      url: outcome.url,
      title: outcome.title,
      consoleErrorCount: outcome.consoleErrors.length,
      network5xxCount: outcome.network5xx.length,
      ...(scenario.cookieProfile ? { cookieProfile: scenario.cookieProfile, scopedCookiesLoaded: scopedCookies.length } : {}),
      ...(cookieWarning ? { cookieWarning } : {}),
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

async function runDesktopCuaScenario({ scenario, cuaBackend, env = process.env }) {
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
        logs.push(scrubSecretsFromText(JSON.stringify(res)).slice(0, 1200));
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
        logs.push(scrubSecretsFromText(snap?.compactText || "").slice(0, 1200));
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
        logs.push(scrubSecretsFromText(JSON.stringify(loggedRes)).slice(0, 1200));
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
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  execFileImpl,
} = {}) {
  const startedAt = Date.now();
  const runId = `qa-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const { plan, planSha256 } = validateQaPlan(planInput);
  const build = captureBuildStamp(repoDir);
  const effectiveArtifactDir = artifactDir || path.join(os.tmpdir(), `hivra-qa-artifacts-${runId}`);

  let target;
  try {
    target = await provisionQaTarget({ spec: plan.environment, repoDir, hubClient, execFileImpl });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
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
    const built = buildQaReceipt({
      runId,
      plan,
      planSha256,
      build,
      targetParity: { checked: false, passed: false, detail: msg },
      hygiene: { checked: false, passed: true, leakedProcesses: [], detail: "Skipped (target unavailable)." },
      scenarios: blockedScenarios,
      totalDurationMs: Date.now() - startedAt,
      hmacKey,
    });
    const receipt = { payload: built.payload, integrity: built.integrity };
    const savedPath = receiptOutputPath ? writeQaReceiptFile(receiptOutputPath, receipt) : null;
    return {
      ok: false,
      blockedEnv: err instanceof QaEnvironmentBlockedError,
      receipt,
      coverage: built.coverage,
      receiptPath: savedPath,
    };
  }

  let targetParity = { checked: false, passed: true, detail: "No preflight parity configured." };
  let hygiene = { checked: false, passed: true, leakedProcesses: [], detail: "No orphan-process check configured." };
  const scenarioResults = [];

  try {
    // 1. Preflight target parity check
    if (plan.preflightParity?.command) {
      const pRes = await target.exec(plan.preflightParity.command, {
        timeoutMs: plan.preflightParity.timeoutMs || 10_000,
      });
      const observed = scrubSecretsFromText(pRes.stdout).trim();
      let ok = pRes.exitCode === 0;
      if (ok && plan.preflightParity.expectContains && !observed.includes(plan.preflightParity.expectContains)) {
        ok = false;
      }
      if (ok && plan.preflightParity.expectHeadShaPrefix && build.headSha !== "non-git") {
        const shortSha = build.headSha.slice(0, 7);
        if (!observed.includes(shortSha)) ok = false;
      }
      targetParity = {
        checked: true,
        passed: ok,
        command: plan.preflightParity.command,
        observed: observed.slice(0, 200),
        detail: ok ? `Target parity verified (${observed.slice(0, 80)}).` : `Target parity mismatch: observed "${observed.slice(0, 120)}".`,
      };
    }

    // 2. Baseline processes for orphan-process hygiene check
    const baselinePids = new Set();
    if (plan.hygiene?.checkOrphanProcesses) {
      const before = await target.listProcesses();
      for (const p of before) baselinePids.add(p.pid);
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
            artifactDir: effectiveArtifactDir,
            sidecarToken,
            chromeBinary,
            cookiesDir,
            homeDir,
            fetchImpl,
          });
        } else if (scenario.driver === "desktop_cua") {
          res = await runDesktopCuaScenario({ scenario, cuaBackend, env });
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
          detail: scrubSecretsFromText(err instanceof Error ? err.message : String(err)),
          executedAgainst: scenario.boundary,
          evidence: {},
          artifacts: [],
        };
      }

      scenarioResults.push({
        scenarioId: scenario.id,
        title: scenario.title,
        required: scenario.required,
        status: res.status,
        driver: scenario.driver,
        requiredBoundary: scenario.boundary,
        executedAgainst: res.executedAgainst || scenario.boundary,
        env: target.env,
        os: target.os,
        targetLabel: target.targetLabel,
        durationMs: Date.now() - sStart,
        detail: res.detail,
        evidence: res.evidence || {},
        artifacts: Array.isArray(res.artifacts) ? res.artifacts : [],
      });
    }

    // 4. Orphan process hygiene check
    if (plan.hygiene?.checkOrphanProcesses) {
      const after = await target.listProcesses();
      const watch = (plan.hygiene.watchPatterns || []).map((w) => w.toLowerCase());
      const allow = (plan.hygiene.allowNewProcesses || []).map((w) => w.toLowerCase());
      const leaked = after.filter((p) => {
        if (baselinePids.has(p.pid)) return false;
        const lower = p.command.toLowerCase();
        if (allow.some((a) => lower.includes(a))) return false;
        return watch.length === 0 ? false : watch.some((w) => lower.includes(w));
      });
      hygiene = {
        checked: true,
        passed: leaked.length === 0,
        leakedProcesses: leaked.slice(0, 20),
        detail:
          leaked.length === 0
            ? "No orphan processes leaked."
            : `Detected ${leaked.length} leaked process(es): ${leaked.map((l) => l.pid).join(", ")}.`,
      };
    }
  } finally {
    await target.teardown().catch(() => {});
  }

  const built = buildQaReceipt({
    runId,
    plan,
    planSha256,
    build,
    targetParity,
    hygiene,
    scenarios: scenarioResults,
    totalDurationMs: Date.now() - startedAt,
    hmacKey,
  });

  const receipt = { payload: built.payload, integrity: built.integrity };
  const savedPath = receiptOutputPath ? writeQaReceiptFile(receiptOutputPath, receipt) : null;

  let checkpoint = null;
  if (recordCheckpoint && built.coverage.passed) {
    const passedChecks = scenarioResults
      .filter((s) => s.status === "pass")
      .map((s) => `${s.scenarioId} (${s.driver}/${s.executedAgainst}): ${s.detail}`);
    const created = createVerifiedCheckpoint({
      cwd: repoDir,
      goal: checkpointGoal || `QA plan "${plan.title || runId}" verified (${built.payload.summary.passed}/${built.payload.summary.total} passed)`,
      verifiedChecks: passedChecks,
      receiptDigest: `${built.integrity.alg}:${built.integrity.digest}`,
      localMemoryDir,
      homeDir,
      env,
    });
    checkpoint = {
      slug: created.page.slug,
      path: created.page.filePath,
      receiptDigest: `${built.integrity.alg}:${built.integrity.digest}`,
      trust: created.page.trust,
    };
  }

  return {
    ok: built.coverage.passed,
    receipt,
    coverage: built.coverage,
    receiptPath: savedPath,
    ...(checkpoint ? { checkpoint } : {}),
  };
}
