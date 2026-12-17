import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

import { findLocalChromeBinary, runLocalChromeCdpSteps, runSidecarBrowserSteps } from "./qa/browser-cdp.mjs";
import { collectScopedCookiesForSteps } from "./qa/cookies.mjs";

export function getBrowserSuperpowerStatus({ env = process.env } = {}) {
  const localChrome = findLocalChromeBinary();
  const sidecarUrl = String(env?.HIVRA_BROWSER_SIDECAR_URL || "").trim() || null;
  return {
    ok: Boolean(localChrome || sidecarUrl),
    preferredMode: sidecarUrl ? "cloud-sidecar" : localChrome ? "isolated-local-cdp" : "unavailable",
    sidecarConfigured: Boolean(sidecarUrl),
    sidecarUrl,
    localChromeAvailable: Boolean(localChrome),
    localChromePath: localChrome,
    coexistenceNote:
      "For personal signed-in local browsing, defer to the user's preferred local browser tool (e.g. Aside). Use Hivra Browser for isolated, disposable, cloud-sidecar, or automated QA browser sessions.",
  };
}

export async function runIsolatedBrowser({
  steps = [],
  cookies = [],
  cookieProfile,
  cookiesDir,
  homeDir = os.homedir(),
  sidecarUrl,
  sidecarToken,
  identity = "hivra",
  artifactDir = path.join(os.tmpdir(), "hivra-browser-artifacts"),
  scenarioId = `browser-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
  chromeBinary,
  timeoutMs = 30_000,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("At least one browser step is required (e.g. { action: 'goto', url: 'https://...' }).");
  }
  let effectiveCookies = Array.isArray(cookies) ? [...cookies] : [];
  if (cookieProfile && typeof cookieProfile === "string" && cookieProfile.trim()) {
    const loaded = collectScopedCookiesForSteps({
      profile: cookieProfile.trim(),
      steps,
      cookiesDir,
      homeDir,
      env,
    });
    const seen = new Set(effectiveCookies.map((c) => `${c.name}|${c.domain}|${c.path || "/"}`));
    for (const c of loaded.cookies) {
      const key = `${c.name}|${c.domain}|${c.path || "/"}`;
      if (!seen.has(key)) {
        seen.add(key);
        effectiveCookies.push(c);
      }
    }
  }

  const envSidecar = String(env?.HIVRA_BROWSER_SIDECAR_URL || "").trim();
  const effectiveSidecar = String(sidecarUrl || envSidecar || "").trim();
  let effectiveToken = String(sidecarToken || "").trim();
  if (!effectiveToken && effectiveSidecar && envSidecar && env?.HIVRA_BROWSER_SIDECAR_TOKEN) {
    try {
      if (new URL(effectiveSidecar).origin === new URL(envSidecar).origin) {
        effectiveToken = String(env.HIVRA_BROWSER_SIDECAR_TOKEN).trim();
      }
    } catch {}
  }
  const rawIdentity = identity === "hivra" && effectiveCookies.length > 0
    ? `hivra-scoped-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`
    : String(identity || "hivra").trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(rawIdentity)) {
    throw new Error(`Invalid browser identity "${identity}".`);
  }

  if (effectiveSidecar) {
    let parsedSidecar;
    try { parsedSidecar = new URL(effectiveSidecar); } catch { throw new Error(`Invalid sidecarUrl: ${effectiveSidecar}`); }
    if (parsedSidecar.protocol !== "http:" && parsedSidecar.protocol !== "https:") {
      throw new Error(`Unsupported sidecarUrl protocol: ${parsedSidecar.protocol}`);
    }
    if (effectiveCookies.length > 0) {
      const isLoopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsedSidecar.hostname.toLowerCase());
      const matchesEnv = envSidecar
        ? (() => { try { return parsedSidecar.origin === new URL(envSidecar).origin; } catch { return false; } })()
        : false;
      const trustedOrigin = isLoopback || matchesEnv;
      if (!trustedOrigin) {
        throw new Error("Refusing to send browser cookies to an untrusted sidecarUrl origin (must match HIVRA_BROWSER_SIDECAR_URL or loopback).");
      }
    }
    const res = await runSidecarBrowserSteps({
      sidecarUrl: effectiveSidecar,
      sidecarToken: effectiveToken || undefined,
      identity: rawIdentity,
      cookies: effectiveCookies,
      steps,
      artifactDir,
      scenarioId,
      timeoutMs,
      fetchImpl,
    });
    return { ok: true, ...res };
  }

  const res = await runLocalChromeCdpSteps({
    steps,
    cookies: effectiveCookies,
    artifactDir,
    scenarioId,
    chromeBinary,
    timeoutMs,
    fetchImpl,
  });
  return { ok: !res.blockedEnv, ...res };
}

export const QA_AND_BROWSER_MCP_TOOLS = [
  {
    name: "hivra_qa_run",
    description:
      "Run a real multi-surface Hivra QA plan (cli_daemon, http_api, browser, desktop_cua) locally, on a Hivra Cloud computer, or on an ephemeral Hivra sandbox. Grades only real observed state (exit codes, HTTP responses, DOM/console/network traces, screenshots, orphan-process hygiene) and returns a tamper-evident SHA-256/HMAC QaReceipt.",
    inputSchema: {
      type: "object",
      properties: {
        plan_path: { type: "string", description: "Path to a hivra-qa.json plan file." },
        plan: { type: "object", description: "Inline QA plan object (alternative to plan_path)." },
        repo_dir: { type: "string", description: "Repository directory for git build stamp & local execution (defaults to cwd)." },
        out_path: { type: "string", description: "Optional path to write the signed QaReceipt JSON file." },
        artifact_dir: { type: "string", description: "Optional directory to store browser screenshot artifacts." },
        env_override: { type: "string", enum: ["local", "cloud_computer", "ephemeral_vm"], description: "Optional target environment override." },
        hmac_env: { type: "string", description: "Optional env var name holding an HMAC key for hmac-sha256 receipt signing." },
        record_checkpoint: { type: "boolean", description: "When true and QA passes, automatically writes a [VERIFIED] checkpoint with the receipt digest to Local Shared Memory (or RED / INCOMPLETE if goal contract fails)." },
        checkpoint_goal: { type: "string", description: "Optional goal summary attached to the recorded checkpoint." },
        expect: { type: "array", items: { type: "string" }, description: "Goal-contract assertions (e.g. 'node check.mjs >= 1004', '1004/1004', 'state == READY'). Stamps RED / INCOMPLETE if unmet even when scenarios pass." },
        goal_contract: { type: "object", description: "Structured goal contract ({ expectedCount, minCount, actualCount, unit, expectedState, actualState, command, jsonPath, expectContains, expectations })." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_qa_cookies",
    description:
      "Manage strictly domain-scoped local QA cookie profiles (list, import, clear). Never exposes raw cookie values; drops unrelated domains at import time and only sends cookies matching the exact target hostname.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "import", "clear"], description: "Operation to perform (default: list)." },
        profile: { type: "string", description: "Cookie profile name (required for import/clear)." },
        file_path: { type: "string", description: "Path to exported cookies.json or Netscape cookies.txt file (required for import)." },
        allow_domains: {
          type: "array",
          items: { type: "string" },
          description: "Exact domain(s) or URL(s) allowed to be imported (required for import unless url is provided).",
        },
        url: { type: "string", description: "Convenience target URL whose hostname is added to allow_domains." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_qa_verify_receipt",
    description: "Cryptographically verify a Hivra QaReceipt JSON file or object (constant-time digest check + coverage verdict).",
    inputSchema: {
      type: "object",
      properties: {
        receipt_path: { type: "string", description: "Path to a QaReceipt JSON file." },
        receipt: { type: "object", description: "Inline QaReceipt object." },
        hmac_env: { type: "string", description: "Optional env var name holding the HMAC key for hmac-sha256 receipts." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_browser_run",
    description:
      "Run an isolated, automated browser workflow (goto, click_text, click_selector, fill, wait_for, screenshot) via a Hivra Cloud Browser sidecar or isolated headless Chromium CDP, returning URL, title, visible text, console errors, network 5xx, and screenshot path. Respects Aside for personal signed-in local browsing.",
    inputSchema: {
      type: "object",
      required: ["steps"],
      properties: {
        steps: {
          type: "array",
          items: { type: "object" },
          description: "Ordered browser steps: goto, click_text, click_selector, fill, wait_for, wait, screenshot.",
        },
        sidecar_url: { type: "string", description: "Optional Hivra Browser Sidecar URL (defaults to HIVRA_BROWSER_SIDECAR_URL or local isolated Chrome CDP)." },
        identity: { type: "string", description: "Persistent sidecar browser profile identity (default 'hivra')." },
        cookie_profile: { type: "string", description: "Optional domain-scoped QA cookie profile imported via 'hivra qa cookies import' (only injected on matching target hostnames)." },
        timeout_ms: { type: "number", description: "Overall timeout in ms (default 30000)." },
      },
      additionalProperties: false,
    },
  },
];
