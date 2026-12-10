import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";
import { SecretRedactor } from "../redactor.mjs";
import { normalizeDomainEntry } from "./cookies.mjs";

const CHROME_CANDIDATES = [
  process.env.CHROME || "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function findLocalChromeBinary(candidates = CHROME_CANDIDATES) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function buildLocalChromeArgs({ port, userDataDir }) {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--disable-crash-reporter",
    "--noerrdialogs",
    "--disable-component-update",
    "--use-mock-keychain",
    "--password-store=basic",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function trimTrailingSlashes(url) {
  let out = String(url || "").trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function buildBrowserRedactor(cookies = []) {
  const knownSecrets = [];
  for (const c of cookies || []) {
    const val = typeof c?.value === "string" ? c.value : "";
    if (val.length >= 6) {
      knownSecrets.push(val);
      try {
        const enc = encodeURIComponent(val);
        if (enc !== val && enc.length >= 6) knownSecrets.push(enc);
      } catch {
        // ignore encoding failure
      }
    }
  }
  return new SecretRedactor(knownSecrets);
}

export function scrubBrowserText(text, cookies = [], redactor = null) {
  const effectiveRedactor = redactor || buildBrowserRedactor(cookies);
  return scrubSecretsFromText(effectiveRedactor.redactText(String(text ?? "")));
}

function resolveNearestExistingRealpath(p) {
  const resolved = path.resolve(p);
  if (fs.existsSync(resolved)) return fs.realpathSync(resolved);
  let probe = path.dirname(resolved);
  const tail = [path.basename(resolved)];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  const realBase = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
  return path.join(realBase, ...tail);
}

function assertSafeOutPath(targetPath, allowedRoots) {
  const resolved = path.resolve(targetPath);
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) {
      throw new Error(`Refused writing screenshot to symbolic link: ${targetPath}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const canonical = resolveNearestExistingRealpath(resolved);
  const ok = allowedRoots.some((root) => {
    if (!root) return false;
    const realRoot = resolveNearestExistingRealpath(root);
    const rel = path.relative(realRoot, canonical);
    const outside = rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../");
    return Boolean(rel) && !outside && !path.isAbsolute(rel);
  });
  if (!ok) {
    throw new Error(`Screenshot outPath "${targetPath}" must reside within the artifact directory, system temp directory, or ~/.hivra/screenshots.`);
  }
  // Preserve caller's resolved path when only a system prefix (e.g. macOS /var -> /private/var) differs,
  // while still verifying every existing ancestor resolves inside an allowed root.
  const sameResolvedTarget = (() => {
    try {
      return resolveNearestExistingRealpath(resolved) === canonical;
    } catch {
      return false;
    }
  })();
  return sameResolvedTarget ? resolved : canonical;
}

function safeArtifactPath(artifactDir, scenarioId, explicitOutPath) {
  if (explicitOutPath) {
    const roots = [
      artifactDir ? path.resolve(artifactDir) : null,
      os.tmpdir(),
      ...(process.platform !== "win32" && fs.existsSync("/tmp") ? ["/tmp"] : []),
      path.join(os.homedir(), ".hivra", "screenshots"),
    ].filter(Boolean);
    const resolved = assertSafeOutPath(explicitOutPath, roots);
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    return resolved;
  }
  if (!artifactDir) return null;
  const baseDir = path.resolve(artifactDir);
  const rawSlug = String(scenarioId || "browser").replace(/[^a-z0-9._-]+/gi, "-");
  let slugStart = 0;
  let slugEnd = rawSlug.length;
  while (slugStart < slugEnd && (rawSlug.charCodeAt(slugStart) === 45 || rawSlug.charCodeAt(slugStart) === 46)) slugStart += 1;
  while (slugEnd > slugStart && (rawSlug.charCodeAt(slugEnd - 1) === 45 || rawSlug.charCodeAt(slugEnd - 1) === 46)) slugEnd -= 1;
  const slug = rawSlug.slice(slugStart, slugEnd) || "browser";
  const resolved = path.resolve(baseDir, `${slug}.png`);
  if (!resolved.startsWith(baseDir + path.sep) && resolved !== baseDir) {
    throw new Error(`Invalid scenario artifact path for "${scenarioId}".`);
  }
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  return resolved;
}

function normalizeCdpSameSite(raw, secure) {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "strict") return "Strict";
  if (v === "lax") return "Lax";
  if ((v === "none" || v === "no_restriction") && secure) return "None";
  return undefined;
}

function buildCdpCookiePayload(c) {
  const name = String(c?.name || "");
  if (!name || c?.value === undefined || !c?.domain) return null;
  const isHostPrefix = name.startsWith("__Host-");
  const isSecurePrefix = name.startsWith("__Secure-");
  const cleanHost = normalizeDomainEntry(c.domain);
  if (!cleanHost) return null;
  const secure = isHostPrefix || isSecurePrefix ? true : Boolean(c.secure);
  const cookiePath = isHostPrefix ? "/" : String(c.path || "/");
  const sameSite = normalizeCdpSameSite(c.sameSite, secure);
  const expiresNum = Number(c.expires);
  const hasExpires = Number.isFinite(expiresNum) && expiresNum > 0;

  const base = {
    name,
    value: String(c.value),
    path: cookiePath,
    secure,
    httpOnly: Boolean(c.httpOnly),
    ...(sameSite ? { sameSite } : {}),
    ...(hasExpires ? { expires: expiresNum } : {}),
  };

  const isHostOnly = isHostPrefix || c.hostOnly === true || (c.hostOnly === undefined && !String(c.domain).trim().startsWith("."));
  if (isHostOnly) {
    const scheme = secure ? "https" : "http";
    const hostFormatted = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
    return {
      ...base,
      url: `${scheme}://${hostFormatted}${cookiePath.startsWith("/") ? cookiePath : `/${cookiePath}`}`,
    };
  }
  return {
    ...base,
    domain: String(c.domain).trim().startsWith(".") ? `.${cleanHost}` : cleanHost,
  };
}

async function connectCdp(wsUrl, onEvent) {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("Node runtime does not provide WebSocket for CDP connections (Node >= 22 required).");
  }
  const ws = new globalThis.WebSocket(wsUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    const openTimer = setTimeout(() => {
      try { ws.close(); } catch {}
      rejectOpen(new Error("CDP WebSocket handshake timed out."));
    }, 10_000);
    openTimer.unref?.();
    ws.addEventListener("open", () => { clearTimeout(openTimer); resolveOpen(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(openTimer); rejectOpen(new Error("CDP WebSocket failed to connect.")); }, { once: true });
    ws.addEventListener("close", () => { clearTimeout(openTimer); rejectOpen(new Error("CDP WebSocket closed during handshake.")); }, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  let closed = false;

  ws.addEventListener("close", () => {
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(new Error("CDP WebSocket closed."));
    }
    pending.clear();
  });

  ws.addEventListener("message", (evt) => {
    let msg;
    try {
      msg = JSON.parse(String(evt.data || ""));
    } catch {
      return;
    }
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || "CDP error"));
      else waiter.resolve(msg.result || {});
      return;
    }
    if (typeof msg.method === "string" && onEvent) {
      onEvent(msg.method, msg.params || {});
    }
  });

  return {
    send(method, params = {}, timeoutMs = 15_000) {
      if (closed) return Promise.reject(new Error("CDP connection closed."));
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP call "${method}" timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (sendErr) {
          clearTimeout(timer);
          pending.delete(id);
          reject(sendErr);
        }
      });
    },
    close() {
      if (!closed) {
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    },
  };
}

function waitForChildExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    proc.once("exit", onExit);
  });
}

export async function runSidecarBrowserSteps({
  sidecarUrl,
  sidecarToken,
  identity = "qa",
  cookies = [],
  steps = [],
  artifactDir,
  scenarioId = "browser",
  timeoutMs = 30_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const redactor = buildBrowserRedactor(cookies);
  const scrub = (val) => scrubBrowserText(val, cookies, redactor);
  const base = trimTrailingSlashes(sidecarUrl);
  const headers = {
    "Content-Type": "application/json",
    ...(sidecarToken ? { Authorization: `Bearer ${sidecarToken}` } : {}),
  };
  const post = async (endpoint, body) => {
    const res = await fetchImpl(`${base}${endpoint}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 30_000)),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      throw new Error(scrub(data?.message || data?.error || `Sidecar ${endpoint} failed with HTTP ${res.status}`));
    }
    return data;
  };

  let cookiesInjected = 0;
  if (Array.isArray(cookies) && cookies.length > 0) {
    const imp = await post("/cookies/import", {
      identity,
      file: JSON.stringify(cookies),
    });
    cookiesInjected = Number(imp?.imported ?? cookies.length);
  }

  const started = await post("/session/start", { identity });
  const sessionId = started.session_id;
  let currentUrl = "";
  let title = "";
  let bodyText = "";
  let hasBodyText = false;
  let screenshotPath = null;
  const consoleErrors = [];
  const network5xx = [];
  let consoleTelemetryCaptured = false;
  let networkTelemetryCaptured = false;

  try {
    for (const step of steps) {
      const action = String(step.action || "").toLowerCase();
      if (action === "goto") {
        const r = await post("/goto", { session_id: sessionId, url: step.url });
        currentUrl = scrub(r.current_url || step.url || currentUrl);
        title = r.title || title;
        if (Array.isArray(r.console_errors)) {
          consoleTelemetryCaptured = true;
          for (const err of r.console_errors) consoleErrors.push(scrub(err).slice(0, 400));
        }
        if (Array.isArray(r.network_5xx)) {
          networkTelemetryCaptured = true;
          for (const n of r.network_5xx) {
            network5xx.push({ url: scrub(n?.url || ""), status: Number(n?.status || 500) });
          }
        }
      } else if (action === "wait") {
        await sleep(Math.min(10_000, Math.max(50, Number(step.ms || step.timeoutMs || 250))));
      } else if (action === "click_text") {
        await post("/click_text", { session_id: sessionId, text: step.text, ...(step.nth !== undefined ? { nth: step.nth } : {}) });
      } else if (action === "click" || action === "click_selector") {
        await post("/click_selector", { session_id: sessionId, selector: step.selector });
      } else if (action === "fill") {
        await post("/fill", { session_id: sessionId, selector: step.selector, value: step.value ?? step.text ?? "" });
      } else if (action === "wait_for") {
        await post("/wait_for", { session_id: sessionId, selector: step.selector, ...(step.timeoutMs ? { timeout_ms: step.timeoutMs } : {}) });
      } else if (action === "text" || action === "get_text") {
        const r = await post("/get_text", { session_id: sessionId, selector: step.selector || "body" });
        bodyText = scrub(String(r.text || ""));
        hasBodyText = true;
      } else if (action === "screenshot") {
        const r = await post("/screenshot", { session_id: sessionId, full_page: Boolean(step.fullPage), base64: true });
        const targetPath = safeArtifactPath(artifactDir, scenarioId, step.outPath);
        if (r.base64 && targetPath) {
          fs.writeFileSync(targetPath, Buffer.from(r.base64, "base64"), { mode: 0o600 });
          try { fs.chmodSync(targetPath, 0o600); } catch {}
          screenshotPath = targetPath;
        } else if (step.outPath) {
          throw new Error("Sidecar screenshot did not return base64 data to write requested outPath.");
        } else if (r.path) {
          screenshotPath = r.path;
        }
      } else {
        throw new Error(`Unsupported sidecar browser step action "${step.action}".`);
      }
    }
    if (!hasBodyText) {
      const r = await post("/get_text", { session_id: sessionId, selector: "body" }).catch(() => ({ text: "" }));
      bodyText = scrub(String(r.text || ""));
    }
  } finally {
    await post("/session/end", { session_id: sessionId }).catch(() => {});
  }

  return {
    backend: "hivra-browser-sidecar",
    url: currentUrl,
    title: scrub(title),
    bodyText: bodyText.slice(0, 64_000),
    consoleErrors,
    network5xx,
    consoleTelemetryCaptured,
    networkTelemetryCaptured,
    cookiesInjected,
    screenshotPath,
  };
}

export async function runLocalChromeCdpSteps({
  steps = [],
  cookies = [],
  artifactDir,
  scenarioId = "browser",
  chromeBinary,
  timeoutMs = 30_000,
  fetchImpl = globalThis.fetch,
  onSpawn = null,
} = {}) {
  const redactor = buildBrowserRedactor(cookies);
  const scrub = (val) => scrubBrowserText(val, cookies, redactor);
  const chrome = chromeBinary || findLocalChromeBinary();
  if (!chrome) {
    return {
      blockedEnv: true,
      reason: "No local Chrome/Chromium binary found (set CHROME env var or configure a Hivra Cloud Browser sidecar URL).",
      url: "",
      title: "",
      bodyText: "",
      consoleErrors: [],
      network5xx: [],
      consoleTelemetryCaptured: false,
      networkTelemetryCaptured: false,
    };
  }

  const port = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-qa-chrome-"));
  let spawnErr = null;
  const killProcTree = (signal) => {
    try {
      if (process.platform !== "win32" && proc.pid) {
        process.kill(-proc.pid, signal);
        return;
      }
    } catch {
      // Fall back to direct pid signal when group already exited.
    }
    try {
      proc.kill(signal);
    } catch {
      // ignore
    }
  };
  const proc = spawn(
    chrome,
    buildLocalChromeArgs({ port, userDataDir }),
    { stdio: "ignore", detached: process.platform !== "win32" },
  );
  if (typeof onSpawn === "function") {
    try {
      onSpawn({ pid: proc.pid, userDataDir });
    } catch {
      // ignore tracker error
    }
  }
  proc.on("error", (err) => {
    spawnErr = err;
  });

  const cleanupOnSignal = (sig) => {
    killProcTree("SIGKILL");
    if (sig && process.listenerCount(sig) === 0) {
      try { process.kill(process.pid, sig); } catch {}
    }
  };
  process.once("SIGTERM", cleanupOnSignal);
  process.once("SIGINT", cleanupOnSignal);
  let cdp = null;
  const consoleErrors = [];
  const network5xx = [];
  let mainFrameId = null;
  let navState = null;

  try {
    let wsUrl = null;
    const deadline = Date.now() + Math.min(timeoutMs, 15_000);
    while (Date.now() < deadline) {
      if (spawnErr) throw spawnErr;
      if (proc.exitCode !== null) {
        throw new Error(`Chrome exited early with status ${proc.exitCode} before CDP became ready.`);
      }
      try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = await res.json();
          const pageTarget = Array.isArray(targets)
            ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
            : null;
          if (pageTarget) {
            wsUrl = pageTarget.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // Chrome still booting.
      }
      await sleep(150);
    }
    if (!wsUrl) {
      throw new Error(`Chrome CDP endpoint on port ${port} did not become ready.`);
    }

    cdp = await connectCdp(wsUrl, (method, params) => {
      if (method === "Runtime.exceptionThrown") {
        const msg = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || "Unhandled exception";
        consoleErrors.push(scrub(msg).slice(0, 400));
      } else if (method === "Runtime.consoleAPICalled" && params?.type === "error") {
        const txt = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        consoleErrors.push(scrub(txt).slice(0, 400));
      } else if (method === "Log.entryAdded" && params?.entry?.level === "error" && params?.entry?.source !== "network") {
        const txt = params?.entry?.text || "Browser error";
        consoleErrors.push(scrub(txt).slice(0, 400));
      } else if (method === "Network.responseReceived") {
        const status = Number(params?.response?.status || 0);
        if (status >= 500) {
          network5xx.push({ url: scrub(params.response.url || ""), status });
        }
      } else if (method === "Page.frameNavigated") {
        const frame = params?.frame;
        if (frame && (!frame.parentId || frame.id === mainFrameId)) {
          mainFrameId = frame.id;
          if (navState) navState.navigated = true;
        }
      } else if (method === "Page.frameStoppedLoading") {
        if ((!mainFrameId || params?.frameId === mainFrameId) && navState && navState.navigated) {
          navState.stopped = true;
          navState.resolve?.();
        }
      } else if (method === "Page.loadEventFired") {
        if (navState && navState.navigated) {
          navState.stopped = true;
          navState.resolve?.();
        }
      }
    });

    await cdp.send("Page.enable");
    const tree = await cdp.send("Page.getFrameTree").catch(() => null);
    if (tree?.frameTree?.frame?.id) {
      mainFrameId = tree.frameTree.frame.id;
    }
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Log.enable").catch(() => {});

    let cookiesInjected = 0;
    if (Array.isArray(cookies) && cookies.length > 0) {
      for (const c of cookies) {
        const payload = buildCdpCookiePayload(c);
        if (!payload) continue;
        const setRes = await cdp.send("Network.setCookie", payload).catch(() => ({ success: false }));
        if (setRes?.success) cookiesInjected += 1;
      }
    }

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r?.exceptionDetails) {
        throw new Error(scrub(r.exceptionDetails.text || "Page evaluation error"));
      }
      return r?.result?.value;
    };

    const callPageFn = async (functionDeclaration, args = []) => {
      const win = await cdp.send("Runtime.evaluate", { expression: "window" });
      const objectId = win?.result?.objectId;
      if (!objectId) throw new Error("Unable to acquire page window reference.");
      try {
        const r = await cdp.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration,
          arguments: args.map((value) => ({ value })),
          awaitPromise: true,
          returnByValue: true,
        });
        if (r?.exceptionDetails) {
          throw new Error(scrub(r.exceptionDetails.text || "Page function error"));
        }
        return r?.result?.value;
      } finally {
        void cdp.send("Runtime.releaseObject", { objectId }, 1500).catch(() => {});
      }
    };

    let screenshotPath = null;
    let bodyTextOverride = null;
    for (const step of steps) {
      const action = String(step.action || "").toLowerCase();
      if (action === "goto") {
        const targetUrl = String(step.url || "");
        const navTimeout = Math.min(step.timeoutMs || 20_000, timeoutMs);
        let resolveNav;
        const loadPromise = new Promise((res) => {
          resolveNav = res;
        });
        navState = { navigated: false, stopped: false, resolve: resolveNav };
        try {
          const navRes = await cdp.send("Page.navigate", { url: targetUrl }, navTimeout);
          if (navRes?.errorText) {
            throw new Error(scrub(`Navigation to ${targetUrl} failed: ${navRes.errorText}`));
          }
          if (navRes?.frameId && !mainFrameId) {
            mainFrameId = navRes.frameId;
          }
          if (navRes?.loaderId) {
            await Promise.race([loadPromise, sleep(Math.min(6000, navTimeout))]);
            const navDeadline = Date.now() + navTimeout;
            let pageReady = false;
            while (Date.now() < navDeadline) {
              const info = await evalJs("({ state: document.readyState, href: window.location.href })").catch(() => null);
              if (
                info &&
                (info.state === "complete" || info.state === "interactive") &&
                (navState.navigated || targetUrl === "about:blank" || info.href !== "about:blank")
              ) {
                pageReady = true;
                break;
              }
              await sleep(100);
            }
            if (!pageReady) {
              throw new Error(scrub(`Navigation to ${targetUrl} timed out waiting for page ready state`));
            }
          }
        } finally {
          navState = null;
        }
        await sleep(150);
      } else if (action === "wait") {
        await sleep(Math.min(10_000, Math.max(50, Number(step.ms || step.timeoutMs || 250))));
      } else if (action === "wait_for") {
        const selector = String(step.selector || "");
        const waitDeadline = Date.now() + Math.min(step.timeoutMs || 8000, timeoutMs);
        let found = false;
        while (Date.now() < waitDeadline) {
          found = Boolean(
            await callPageFn("function(sel) { return Boolean(document.querySelector(sel)); }", [selector]).catch(
              () => false,
            ),
          );
          if (found) break;
          await sleep(120);
        }
        if (!found) throw new Error(scrub(`wait_for timed out waiting for selector ${step.selector}`));
      } else if (action === "click" || action === "click_selector") {
        const ok = await callPageFn(
          "function(sel) { const el = document.querySelector(sel); if (!el) return false; el.click(); return true; }",
          [String(step.selector || "")],
        );
        if (!ok) throw new Error(scrub(`Selector not found for click: ${step.selector}`));
      } else if (action === "click_text") {
        const wantText = String(step.text || "").trim().toLowerCase();
        if (!wantText) throw new Error("click_text step requires non-empty text.");
        const nth = Number.isInteger(Number(step.nth)) ? Number(step.nth) : 0;
        const ok = await callPageFn(
          'function(want, nth) { const els = Array.from(document.querySelectorAll(\'a,button,[role="button"],input[type="submit"],input[type="button"],label\')).filter((el) => (el.innerText || el.textContent || el.value || "").trim().toLowerCase().includes(want)); const hit = els[nth]; if (!hit) return false; hit.click(); return true; }',
          [wantText, Math.max(0, nth)],
        );
        if (!ok) throw new Error(scrub(`Element with text not found: ${step.text}`));
      } else if (action === "fill") {
        const ok = await callPageFn(
          'function(sel, val) { const el = document.querySelector(sel); if (!el) return false; el.focus(); const tag = String(el.tagName || "").toUpperCase(); if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") { const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : tag === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype; const desc = Object.getOwnPropertyDescriptor(proto, "value"); if (desc && typeof desc.set === "function") { desc.set.call(el, val); } else { el.value = val; } } else if (el.isContentEditable) { el.textContent = val; } else { return false; } el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; }',
          [String(step.selector || ""), String(step.value ?? step.text ?? "")],
        );
        if (!ok) throw new Error(scrub(`Selector not found for fill: ${step.selector}`));
      } else if (action === "text" || action === "get_text") {
        const txt = await callPageFn(
          "function(sel) { const el = document.querySelector(sel); return el ? (el.innerText || el.textContent || '') : ''; }",
          [String(step.selector || "body")],
        );
        bodyTextOverride = scrub(String(txt || ""));
      } else if (action === "screenshot") {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png", ...(step.fullPage ? { captureBeyondViewport: true } : {}) });
        if (shot?.data) {
          screenshotPath = safeArtifactPath(artifactDir, scenarioId, step.outPath);
          if (screenshotPath) {
            fs.writeFileSync(screenshotPath, Buffer.from(shot.data, "base64"), { mode: 0o600 });
            try { fs.chmodSync(screenshotPath, 0o600); } catch {}
          }
        }
      } else {
        throw new Error(`Unsupported local Chrome browser step action "${step.action}".`);
      }
    }

    const url = scrub(String((await evalJs("window.location.href").catch(() => "")) || ""));
    const title = scrub(String((await evalJs("document.title").catch(() => "")) || ""));
    const bodyText =
      bodyTextOverride !== null
        ? bodyTextOverride.slice(0, 64_000)
        : scrub(
            String((await evalJs("(document.body && document.body.innerText) ? document.body.innerText : ''").catch(() => "")) || ""),
          ).slice(0, 64_000);

    return {
      backend: "local-chrome-cdp",
      url,
      title,
      bodyText,
      consoleErrors,
      network5xx,
      consoleTelemetryCaptured: true,
      networkTelemetryCaptured: true,
      cookiesInjected,
      screenshotPath,
    };
  } finally {
    if (cdp) {
      await cdp.send("Browser.close", {}, 1500).catch(() => {});
      cdp.close();
    }
    const exitedCleanly = await waitForChildExit(proc, 1200);
    if (!exitedCleanly) {
      killProcTree("SIGTERM");
      const sigtermDone = await waitForChildExit(proc, 300);
      if (!sigtermDone) {
        killProcTree("SIGKILL");
        await waitForChildExit(proc, 500);
      }
    }
    process.removeListener("SIGTERM", cleanupOnSignal);
    process.removeListener("SIGINT", cleanupOnSignal);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
}
