import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";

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

async function connectCdp(wsUrl, onEvent) {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("Node runtime does not provide WebSocket for CDP connections (Node >= 22 required).");
  }
  const ws = new globalThis.WebSocket(wsUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener("open", () => resolveOpen(), { once: true });
    ws.addEventListener("error", () => rejectOpen(new Error("CDP WebSocket failed to connect.")), { once: true });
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
        ws.send(JSON.stringify({ id, method, params }));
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

export async function runSidecarBrowserSteps({
  sidecarUrl,
  sidecarToken,
  identity = "qa",
  steps = [],
  artifactDir,
  scenarioId = "browser",
  fetchImpl = globalThis.fetch,
} = {}) {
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
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.message || data?.error || `Sidecar ${endpoint} failed with HTTP ${res.status}`);
    }
    return data;
  };

  const started = await post("/session/start", { identity });
  const sessionId = started.session_id;
  let currentUrl = "";
  let title = "";
  let bodyText = "";
  let screenshotPath = null;

  try {
    for (const step of steps) {
      const action = String(step.action || "").toLowerCase();
      if (action === "goto") {
        const r = await post("/goto", { session_id: sessionId, url: step.url });
        currentUrl = r.current_url || step.url || currentUrl;
        title = r.title || title;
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
        bodyText = scrubSecretsFromText(String(r.text || ""));
      } else if (action === "screenshot") {
        const r = await post("/screenshot", { session_id: sessionId, full_page: Boolean(step.fullPage), base64: true });
        if (r.base64 && artifactDir) {
          fs.mkdirSync(artifactDir, { recursive: true });
          screenshotPath = path.join(artifactDir, `${scenarioId}.png`);
          fs.writeFileSync(screenshotPath, Buffer.from(r.base64, "base64"));
        } else if (r.path) {
          screenshotPath = r.path;
        }
      }
    }
    if (!bodyText) {
      const r = await post("/get_text", { session_id: sessionId, selector: "body" }).catch(() => ({ text: "" }));
      bodyText = scrubSecretsFromText(String(r.text || ""));
    }
  } finally {
    await post("/session/end", { session_id: sessionId }).catch(() => {});
  }

  return {
    backend: "hivra-browser-sidecar",
    url: currentUrl,
    title: scrubSecretsFromText(title),
    bodyText: bodyText.slice(0, 8000),
    consoleErrors: [],
    network5xx: [],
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
} = {}) {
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
    };
  }

  const port = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-qa-chrome-"));
  const proc = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-extensions",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let cdp = null;
  const consoleErrors = [];
  const network5xx = [];

  try {
    let wsUrl = null;
    const deadline = Date.now() + Math.min(timeoutMs, 12_000);
    while (Date.now() < deadline) {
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
        consoleErrors.push(scrubSecretsFromText(String(msg)).slice(0, 400));
      } else if (method === "Runtime.consoleAPICalled" && params?.type === "error") {
        const txt = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        consoleErrors.push(scrubSecretsFromText(String(txt)).slice(0, 400));
      } else if (method === "Network.responseReceived") {
        const status = Number(params?.response?.status || 0);
        if (status >= 500) {
          network5xx.push({ url: scrubSecretsFromText(String(params.response.url || "")), status });
        }
      }
    });

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");

    // Inject ONLY explicitly domain-scoped cookies requested for this run (never echoed in output)
    if (Array.isArray(cookies) && cookies.length > 0) {
      for (const c of cookies) {
        if (!c?.name || c?.value === undefined || !c?.domain) continue;
        await cdp.send("Network.setCookie", {
          name: String(c.name),
          value: String(c.value),
          domain: String(c.domain),
          path: String(c.path || "/"),
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          ...(c.sameSite && ["Strict", "Lax", "None"].includes(c.sameSite) ? { sameSite: c.sameSite } : {}),
          ...(Number.isFinite(Number(c.expires)) ? { expires: Number(c.expires) } : {}),
        }).catch(() => {});
      }
    }

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r?.exceptionDetails) {
        throw new Error(r.exceptionDetails.text || "Page evaluation error");
      }
      return r?.result?.value;
    };

    const callPageFn = async (functionDeclaration, args = []) => {
      const win = await cdp.send("Runtime.evaluate", { expression: "window" });
      const objectId = win?.result?.objectId;
      if (!objectId) throw new Error("Unable to acquire page window reference.");
      const r = await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        awaitPromise: true,
        returnByValue: true,
      });
      if (r?.exceptionDetails) {
        throw new Error(r.exceptionDetails.text || "Page function error");
      }
      return r?.result?.value;
    };

    let screenshotPath = null;
    for (const step of steps) {
      const action = String(step.action || "").toLowerCase();
      if (action === "goto") {
        await cdp.send("Page.navigate", { url: String(step.url || "") });
        const navDeadline = Date.now() + Math.min(step.timeoutMs || 12_000, timeoutMs);
        while (Date.now() < navDeadline) {
          const state = await evalJs("document.readyState").catch(() => "loading");
          if (state === "complete" || state === "interactive") break;
          await sleep(100);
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
        if (!found) throw new Error(`wait_for timed out waiting for selector ${step.selector}`);
      } else if (action === "click" || action === "click_selector") {
        const ok = await callPageFn(
          "function(sel) { const el = document.querySelector(sel); if (!el) return false; el.click(); return true; }",
          [String(step.selector || "")],
        );
        if (!ok) throw new Error(`Selector not found for click: ${step.selector}`);
      } else if (action === "click_text") {
        const ok = await callPageFn(
          'function(want) { const els = Array.from(document.querySelectorAll(\'a,button,[role="button"],input[type="submit"],label\')); const hit = els.find((el) => (el.innerText || el.textContent || el.value || "").trim().toLowerCase().includes(want)); if (!hit) return false; hit.click(); return true; }',
          [String(step.text || "").toLowerCase()],
        );
        if (!ok) throw new Error(`Element with text not found: ${step.text}`);
      } else if (action === "fill") {
        const ok = await callPageFn(
          'function(sel, val) { const el = document.querySelector(sel); if (!el) return false; el.focus(); el.value = val; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; }',
          [String(step.selector || ""), String(step.value ?? step.text ?? "")],
        );
        if (!ok) throw new Error(`Selector not found for fill: ${step.selector}`);
      } else if (action === "screenshot") {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        if (shot?.data) {
          const outDir = artifactDir || os.tmpdir();
          fs.mkdirSync(outDir, { recursive: true });
          screenshotPath = step.outPath ? path.resolve(step.outPath) : path.join(outDir, `${scenarioId}.png`);
          fs.writeFileSync(screenshotPath, Buffer.from(shot.data, "base64"));
        }
      }
    }

    const url = String((await evalJs("window.location.href").catch(() => "")) || "");
    const title = scrubSecretsFromText(String((await evalJs("document.title").catch(() => "")) || ""));
    const bodyText = scrubSecretsFromText(
      String((await evalJs("(document.body && document.body.innerText) ? document.body.innerText : ''").catch(() => "")) || ""),
    ).slice(0, 8000);

    return {
      backend: "local-chrome-cdp",
      url,
      title,
      bodyText,
      consoleErrors,
      network5xx,
      screenshotPath,
    };
  } finally {
    if (cdp) cdp.close();
    const waitExit =
      proc.exitCode === null
        ? new Promise((resolve) => {
            const done = () => resolve();
            proc.once("exit", done);
            proc.once("close", done);
            setTimeout(done, 400).unref?.();
          })
        : Promise.resolve();
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await Promise.race([waitExit, sleep(120)]);
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await waitExit;
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {
      // ignore
    }
  }
}
