import { Worker } from "node:worker_threads";
import { enforceCuaWindowSafety, isSensitiveBlockedWindow } from "./policy.mjs";
import { computeSteeringDelta, findBestElement, resolveWindowSelector } from "./pruner.mjs";

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

let nextId = 1;
const pending = new Map();

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "rpc_result") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || "CUA RPC failed"));
  }
});

function hostCall(method, argsJson) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ type: "rpc", id, method, argsJson });
  });
}

function hostLog(argsJson) {
  parentPort.postMessage({ type: "log", argsJson });
}

const context = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});

const WORKER_BOOTSTRAP_HEAD = \`
  const _stringify = JSON.stringify;
  const _parse = JSON.parse;
  const _Promise = Promise;
  const _Error = Error;
  const _String = String;
  const safeErrStr = (e) => {
    try { return e && typeof e.message === "string" ? e.message : _String(e); }
    catch { return "Unknown guest error"; }
  };
  const callHost = (method, args) =>
    new _Promise((resolve, reject) => {
      let serialized;
      try { serialized = _stringify(args); } catch (e) { reject(new _Error(safeErrStr(e))); return; }
      if (typeof serialized !== "string") { reject(new _Error("Failed to serialize CUA RPC arguments.")); return; }
      __hostCall(method, serialized).then(
        (resJson) => {
          try { resolve(resJson === undefined ? undefined : _parse(resJson)); }
          catch (e) { reject(new _Error(safeErrStr(e))); }
        },
        (err) => reject(new _Error(safeErrStr(err))),
      );
    });
  const log = (...args) => {
    try { __hostLog(_stringify(args)); } catch { __hostLog("[]"); }
  };

  let lastSnap = __initialSnapshotJson ? _parse(__initialSnapshotJson) : null;
  const cua = {};
  for (const name of __methodNames) {
    if (name === "lastSnapshot") continue;
    cua[name] = (...a) => {
      if (name === "use") lastSnap = null;
      const p = callHost(name, a);
      if (name === "see" || name === "waitFor" || name === "waitForGone") {
        return p.then((s) => { if (s && Array.isArray(s.elements)) lastSnap = s; return s; });
      }
      return p;
    };
  }
  cua.lastSnapshot = () => lastSnap;
  const findBestElement = \`;

const WORKER_BOOTSTRAP_TAIL = \`;
  cua.find = (query, opts = {}) => {
    const snap = opts && opts.snapshot ? opts.snapshot : lastSnap;
    const elements = snap && Array.isArray(snap.elements) ? snap.elements : [];
    return findBestElement(elements, query, opts);
  };
  cua.waitFor = async (matcher, opts = {}) => {
    if (typeof matcher === "string") {
      const s = await callHost("waitFor", [matcher, opts]);
      if (s && s.window && Array.isArray(s.elements)) lastSnap = s;
      return s;
    }
    const timeoutMs = Math.min(Number(opts.timeoutMs) || 5000, 15000);
    const intervalMs = Math.max(Number(opts.intervalMs) || 200, 50);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const snap = await callHost("see", [{ fresh: true }]);
      if (snap && snap.window && Array.isArray(snap.elements)) lastSnap = snap;
      if (Boolean(matcher(snap))) return snap;
      if (Date.now() >= deadline) throw new Error("waitFor timed out waiting for predicate.");
      await callHost("wait", [intervalMs]);
    }
  };
  cua.waitForGone = async (matcher, opts = {}) => {
    if (typeof matcher === "string") {
      const s = await callHost("waitForGone", [matcher, opts]);
      if (s && s.window && Array.isArray(s.elements)) lastSnap = s;
      return s;
    }
    const timeoutMs = Math.min(Number(opts.timeoutMs) || 5000, 15000);
    const intervalMs = Math.max(Number(opts.intervalMs) || 150, 50);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const snap = await callHost("see", [{ fresh: true }]);
      if (snap && snap.window && Array.isArray(snap.elements)) lastSnap = snap;
      if (!Boolean(matcher(snap))) return snap;
      if (Date.now() >= deadline) throw new Error("waitForGone timed out waiting for predicate to disappear.");
      await callHost("wait", [intervalMs]);
    }
  };

  globalThis.cua = cua;
  globalThis.mac = cua;
  globalThis.log = log;
  globalThis.console = { log, warn: log, error: log };
  \`;

const bootstrap = vm.compileFunction(
  WORKER_BOOTSTRAP_HEAD + workerData.findBestElementSource + WORKER_BOOTSTRAP_TAIL,
  ["__hostCall", "__hostLog", "__methodNames", "__initialSnapshotJson"],
  { parsingContext: context },
);
bootstrap(hostCall, hostLog, workerData.methodNames, workerData.initialSnapshotJson);

(async () => {
  try {
    const wrapped = \`(async () => {\\n\${workerData.code}\\n})()\`;
    const script = new vm.Script(wrapped, { filename: "hivra-cua-script.js" });
    const result = await script.runInContext(context, { timeout: workerData.timeoutMs });
    let resultJson;
    try { resultJson = result === undefined ? undefined : JSON.stringify(result); } catch { resultJson = JSON.stringify(String(result)); }
    parentPort.postMessage({ type: "done", ok: true, resultJson });
  } catch (err) {
    let errText = "Guest script threw an unstringifiable value";
    try { errText = err && typeof err.message === "string" ? err.message : String(err); } catch {}
    parentPort.postMessage({ type: "done", ok: false, error: errText });
  }
})();
`;

async function runSandboxedWorker({ code, timeoutMs, methodNames, initialSnapshot, onRpc, onLog }) {
  const initialSnapshotJson = initialSnapshot ? JSON.stringify(initialSnapshot) : null;
  return await new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { code, timeoutMs, methodNames, initialSnapshotJson, findBestElementSource: findBestElement.toString() },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, codeRangeSizeMb: 32, stackSizeMb: 4 },
    });
    let rpcChain = Promise.resolve();
    let settled = false;
    const finish = (ok, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {});
      if (ok) resolve(val);
      else reject(val instanceof Error ? val : new Error(String(val)));
    };
    const timer = setTimeout(() => {
      finish(false, new Error(`CUA script exceeded timeout (${timeoutMs}ms).`));
    }, timeoutMs);
    timer.unref();

    worker.on("message", (msg) => {
      if (settled || !msg || typeof msg !== "object") return;
      if (msg.type === "log") {
        try {
          const args = typeof msg.argsJson === "string" ? JSON.parse(msg.argsJson) : [];
          onLog(...(Array.isArray(args) ? args : [args]));
        } catch {}
        return;
      }
      if (msg.type === "rpc") {
        const id = msg.id;
        const method = String(msg.method ?? "");
        let args = [];
        try {
          const parsed = typeof msg.argsJson === "string" ? JSON.parse(msg.argsJson) : [];
          if (Array.isArray(parsed)) args = parsed;
        } catch {}
        rpcChain = rpcChain.then(async () => {
          if (settled) return;
          try {
            const res = await onRpc(method, args);
            if (settled) return;
            let resultJson;
            try { resultJson = res === undefined ? undefined : JSON.stringify(res); }
            catch { resultJson = JSON.stringify(String(res)); }
            worker.postMessage({ type: "rpc_result", id, ok: true, result: resultJson });
          } catch (err) {
            if (settled) return;
            worker.postMessage({ type: "rpc_result", id, ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        });
        return;
      }
      if (msg.type === "done") {
        if (msg.ok) {
          let parsed;
          if (typeof msg.resultJson === "string") {
            try { parsed = JSON.parse(msg.resultJson); } catch { parsed = msg.resultJson; }
          }
          finish(true, parsed);
        } else {
          finish(false, new Error(String(msg.error || "CUA script failed")));
        }
      }
    });
    worker.on("error", (err) => finish(false, err));
    worker.on("exit", (code) => {
      if (!settled) finish(false, new Error(`CUA script worker exited unexpectedly (code ${code}).`));
    });
  });
}

export async function runCuaScript(input) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 20_000, 1_000), 60_000);
  const maxSteps = Math.min(Math.max(input.maxSteps ?? 40, 1), 100);
  const defaultDelivery = input.delivery ?? "background";
  const env = input.env ?? process.env;

  const steps = [];
  const logs = [];
  let activeSelector = input.target ?? null;
  let activeWindow = null;
  let initialSnapshot = null;
  let initialSnapshotAt = 0;
  let lastSnapshot = null;
  let cachedWindows = null;
  let timedOut = false;
  const refHistory = new Map();

  const rememberSnapshotRefs = (snap) => {
    for (const el of snap?.elements || []) {
      if (el?.ref) refHistory.set(el.ref, el);
    }
  };

  const isStaleRefError = (err) => /not found in cache|stale|invalid element/i.test(err instanceof Error ? err.message : String(err));
  const ensureBudget = () => {
    if (timedOut || Date.now() - startedAt > timeoutMs) {
      timedOut = true;
      throw new Error(`CUA script exceeded timeout (${timeoutMs}ms).`);
    }
    if (steps.length >= maxSteps) throw new Error(`CUA script exceeded maxSteps (${maxSteps}).`);
  };
  const recordStep = (action, detail, t0, route) => {
    steps.push({ action, detail, ...(route ? { route } : {}), elapsedMs: Date.now() - t0 });
  };
  const resolveTarget = (override) => {
    const sel = override ?? activeSelector;
    if (!sel || Object.keys(sel).length === 0) {
      throw new Error("No target window selected. Pass a selector or call await cua.see({ appName: '...' }) first.");
    }
    return sel;
  };
  const resolveAndCheckWindow = async (sel) => {
    enforceCuaWindowSafety(sel, env);
    const now = Date.now();
    const rawList = cachedWindows && now - cachedWindows.at < 1500
      ? cachedWindows.list
      : await input.client.windows(true).then((w) => { cachedWindows = { at: now, list: w }; return w; });
    const list = rawList.map((w) =>
      isSensitiveBlockedWindow(w, env) ? { ...w, title: "", safetyBlocked: true } : w,
    );
    const win = resolveWindowSelector(list, sel);
    enforceCuaWindowSafety(win, env);
    return win;
  };

  const api = {
    async windows(includeOffscreen = true) {
      ensureBudget();
      const t0 = Date.now();
      const rawList = await input.client.windows(includeOffscreen);
      cachedWindows = { at: Date.now(), list: rawList };
      const list = rawList.map((w) =>
        isSensitiveBlockedWindow(w, env) ? { ...w, title: "", safetyBlocked: true } : w,
      );
      recordStep("windows", `${list.length} windows`, t0);
      return list;
    },
    async use(selector) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(selector);
      activeWindow = win;
      activeSelector = { windowId: win.windowId };
      lastSnapshot = null;
      initialSnapshot = null;
      initialSnapshotAt = 0;
      recordStep("use", `${win.appName} (${win.windowId})`, t0);
      return win;
    },
    async see(selectorOrOpts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const selCandidate = {};
      for (const k of ["windowId", "pid", "bundleId", "appName", "titleContains"]) {
        if (selectorOrOpts && selectorOrOpts[k] !== undefined) selCandidate[k] = selectorOrOpts[k];
      }
      const wantsCustom = Boolean(selectorOrOpts?.screenshot || selectorOrOpts?.screenshotPath || selectorOrOpts?.screenshotBase64 || selectorOrOpts?.fresh);
      if (Object.keys(selCandidate).length === 0 && !wantsCustom && initialSnapshot && steps.length === 0 && Date.now() - initialSnapshotAt < 400) {
        recordStep("see", `${initialSnapshot.window.appName} (cached ${initialSnapshot.prunedNodeCount} AX)`, t0);
        return initialSnapshot;
      }
      const sel = Object.keys(selCandidate).length > 0 ? selCandidate : resolveTarget();
      const win = await resolveAndCheckWindow(sel);
      const snap = await input.client.see({ windowId: win.windowId }, {
        screenshot: selectorOrOpts?.screenshot,
        screenshotPath: selectorOrOpts?.screenshotPath,
        screenshotBase64: selectorOrOpts?.screenshotBase64,
        maxElements: selectorOrOpts?.maxElements,
        includeStaticText: selectorOrOpts?.includeStaticText,
        maxWidth: selectorOrOpts?.maxWidth,
        maxHeight: selectorOrOpts?.maxHeight,
      });
      activeWindow = snap.window;
      activeSelector = { windowId: snap.window.windowId };
      if (!initialSnapshot || initialSnapshot.window.windowId !== snap.window.windowId) {
        initialSnapshot = snap;
        initialSnapshotAt = Date.now();
      }
      lastSnapshot = snap;
      rememberSnapshotRefs(snap);
      recordStep("see", `${snap.window.appName} (${snap.prunedNodeCount}/${snap.rawNodeCount} AX)`, t0);
      return snap;
    },
    async click(target, opts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(resolveTarget());
      const params = typeof target === "string"
        ? { ...opts, ref: target.trim().toLowerCase(), delivery: opts.delivery ?? defaultDelivery }
        : { ...opts, x: target.x, y: target.y, windowRelative: Boolean(target.windowRelative), delivery: opts.delivery ?? defaultDelivery };
      try {
        const res = await input.client.click({ windowId: win.windowId }, params);
        recordStep("click", typeof target === "string" ? target : `(${target.x},${target.y})`, t0, res.route);
        return res;
      } catch (err) {
        if (typeof target === "string" && isStaleRefError(err)) {
          const prevEl = lastSnapshot?.elements.find((e) => e.ref === params.ref) || refHistory.get(params.ref);
          const query = prevEl?.title || prevEl?.label || prevEl?.placeholder || prevEl?.value;
          if (query) {
            const refreshed = await api.see({ fresh: true });
            const relocated = findBestElement(refreshed.elements, query, { role: prevEl?.role, onlyClickable: true });
            if (relocated) {
              const retryRes = await input.client.click({ windowId: refreshed.window.windowId }, { ...params, ref: relocated.ref });
              recordStep("click", `${target}->${relocated.ref} (healed)`, t0, retryRes.route);
              return retryRes;
            }
          }
        }
        throw err;
      }
    },
    async doubleClick(target, opts = {}) { return await api.click(target, { ...opts, count: 2 }); },
    async rightClick(target, opts = {}) { return await api.click(target, { ...opts, button: "right" }); },
    async type(refOrText, maybeText, opts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(resolveTarget());
      const secondIsOpts = maybeText !== null && typeof maybeText === "object";
      const effectiveOpts = secondIsOpts ? maybeText : (opts || {});
      const isRefFirst = maybeText !== undefined && !secondIsOpts;
      const ref = isRefFirst ? String(refOrText).trim().toLowerCase() : undefined;
      const text = String(isRefFirst ? maybeText : refOrText);
      const params = { text, ref, clearFirst: effectiveOpts.clearFirst, delivery: effectiveOpts.delivery ?? defaultDelivery };
      try {
        const res = await input.client.type({ windowId: win.windowId }, params);
        recordStep("type", ref ? `${ref} (${text.length} chars)` : `${text.length} chars`, t0, res.route);
        return res;
      } catch (err) {
        if (ref && isStaleRefError(err)) {
          const prevEl = lastSnapshot?.elements.find((e) => e.ref === ref) || refHistory.get(ref);
          const query = prevEl?.title || prevEl?.label || prevEl?.placeholder || prevEl?.value;
          if (query) {
            const inputRoles = new Set(["textbox", "searchbox", "textarea", "combobox"]);
            const refreshed = await api.see({ fresh: true });
            const relocated = findBestElement(refreshed.elements.filter((e) => inputRoles.has(e.role)), query, {});
            if (relocated) {
              const retryRes = await input.client.type({ windowId: refreshed.window.windowId }, { ...params, ref: relocated.ref });
              recordStep("type", `${ref}->${relocated.ref} (healed)`, t0, retryRes.route);
              return retryRes;
            }
          }
        }
        throw err;
      }
    },
    async key(combo, opts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(resolveTarget());
      const res = await input.client.key({ windowId: win.windowId }, { combo, modifiers: opts.modifiers, delivery: opts.delivery ?? defaultDelivery });
      recordStep("key", combo, t0, res.route);
      return res;
    },
    async press(combo, opts = {}) { return await api.key(combo, opts); },
    async scroll(deltaY, opts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(resolveTarget());
      const res = await input.client.scroll({ windowId: win.windowId }, { deltaY, ...opts, delivery: opts.delivery ?? defaultDelivery });
      recordStep("scroll", `dy=${deltaY}`, t0, res.route);
      return res;
    },
    async drag(from, to, opts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(resolveTarget());
      const res = await input.client.drag({ windowId: win.windowId }, {
        fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, windowRelative: opts.windowRelative, delivery: opts.delivery ?? defaultDelivery,
      });
      recordStep("drag", `(${from.x},${from.y})->(${to.x},${to.y})`, t0, res.route);
      return res;
    },
    async clickText(query, opts = {}) {
      if (typeof query === "string" && /^@e\d+$/i.test(query.trim())) {
        return await api.click(query.trim(), opts);
      }
      let snap = lastSnapshot ?? (await api.see());
      let hit = findBestElement(snap.elements, query, { role: opts.role, onlyClickable: true });
      if (!hit) {
        snap = await api.see({ fresh: true });
        hit = findBestElement(snap.elements, query, { role: opts.role, onlyClickable: true });
      }
      if (!hit) throw new Error(`No UI element matching "${query}" found in ${snap.window.appName}.`);
      return await api.click(hit.ref, { button: opts.button, count: opts.count, delivery: opts.delivery, forcePointer: opts.forcePointer });
    },
    async fill(query, text, opts = {}) {
      if (typeof query === "string" && /^@e\d+$/i.test(query.trim())) {
        return await api.type(query.trim(), text, { clearFirst: opts.clearFirst ?? true, delivery: opts.delivery });
      }
      let snap = lastSnapshot ?? (await api.see());
      const inputRoles = new Set(["textbox", "searchbox", "textarea", "combobox"]);
      let hit = findBestElement(snap.elements.filter((e) => inputRoles.has(e.role)), query, {});
      if (!hit) {
        snap = await api.see({ fresh: true });
        hit = findBestElement(snap.elements.filter((e) => inputRoles.has(e.role)), query, {});
      }
      if (!hit) throw new Error(`No text input matching "${query}" found in ${snap.window.appName}.`);
      return await api.type(hit.ref, text, { clearFirst: opts.clearFirst ?? true, delivery: opts.delivery });
    },
    async wait(ms) {
      ensureBudget();
      const clamped = Math.min(Math.max(Number(ms) || 0, 0), 5_000);
      await new Promise((r) => setTimeout(r, clamped));
    },
    async waitFor(matcher, opts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(resolveTarget());
      const deadline = Date.now() + Math.min(opts.timeoutMs ?? 5_000, 15_000);
      const interval = Math.max(opts.intervalMs ?? 200, 50);
      while (true) {
        if (timedOut || Date.now() - startedAt > timeoutMs) { timedOut = true; throw new Error(`CUA script exceeded timeout (${timeoutMs}ms).`); }
        const snap = await input.client.see({ windowId: win.windowId });
        enforceCuaWindowSafety(snap.window, env);
        activeWindow = snap.window;
        lastSnapshot = snap;
        rememberSnapshotRefs(snap);
        if (snap.compactText.toLowerCase().includes(String(matcher).toLowerCase()) || snap.window.title.toLowerCase().includes(String(matcher).toLowerCase())) {
          recordStep("waitFor", String(matcher), t0);
          return snap;
        }
        if (Date.now() >= deadline) throw new Error(`waitFor timed out waiting for ${JSON.stringify(matcher)}.`);
        await new Promise((r) => setTimeout(r, interval));
      }
    },
    async waitForGone(matcher, opts = {}) {
      ensureBudget();
      const t0 = Date.now();
      const win = await resolveAndCheckWindow(resolveTarget());
      const deadline = Date.now() + Math.min(opts.timeoutMs ?? 5_000, 15_000);
      const interval = Math.max(opts.intervalMs ?? 150, 50);
      while (true) {
        if (timedOut || Date.now() - startedAt > timeoutMs) { timedOut = true; throw new Error(`CUA script exceeded timeout (${timeoutMs}ms).`); }
        const snap = await input.client.see({ windowId: win.windowId });
        enforceCuaWindowSafety(snap.window, env);
        activeWindow = snap.window;
        lastSnapshot = snap;
        rememberSnapshotRefs(snap);
        const stillThere = snap.compactText.toLowerCase().includes(String(matcher).toLowerCase()) || snap.window.title.toLowerCase().includes(String(matcher).toLowerCase());
        if (!stillThere) {
          recordStep("waitForGone", String(matcher), t0);
          return snap;
        }
        if (Date.now() >= deadline) throw new Error(`waitForGone timed out waiting for ${JSON.stringify(matcher)} to disappear.`);
        await new Promise((r) => setTimeout(r, interval));
      }
    },
    async text(opts = {}) {
      const snap = opts.fresh || !lastSnapshot ? await api.see({ fresh: opts.fresh }) : lastSnapshot;
      return snap.compactText;
    },
  };

  const log = (...args) => {
    if (logs.length >= 60) return;
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ").slice(0, 400));
  };

  try {
    if (input.target && Object.keys(input.target).length > 0) {
      const preWin = await resolveAndCheckWindow(input.target);
      const preSnap = await input.client.see({ windowId: preWin.windowId });
      activeWindow = preSnap.window;
      activeSelector = { windowId: preSnap.window.windowId };
      initialSnapshot = preSnap;
      initialSnapshotAt = Date.now();
      lastSnapshot = preSnap;
      rememberSnapshotRefs(preSnap);
    }

    const result = await runSandboxedWorker({
      code: input.code,
      timeoutMs,
      methodNames: Object.keys(api),
      initialSnapshot,
      onLog: log,
      onRpc: async (method, args) => {
        if (!Object.hasOwn(api, method) || typeof api[method] !== "function") throw new Error(`Unknown CUA method: ${method}`);
        return await api[method](...args);
      },
    });

    let steering = null;
    let proofScreenshotPath = null;
    if (activeWindow && steps.some((s) => s.action !== "see" && s.action !== "windows" && s.action !== "use")) {
      try {
        const afterSnap = await input.client.see(
          { windowId: activeWindow.windowId },
          { screenshot: Boolean(input.proofScreenshotPath), screenshotPath: input.proofScreenshotPath },
        );
        lastSnapshot = afterSnap;
        activeWindow = afterSnap.window;
        proofScreenshotPath = afterSnap.screenshotPath ?? null;
        if (initialSnapshot) steering = computeSteeringDelta(initialSnapshot, afterSnap);
      } catch {}
    }

    return {
      ok: true,
      result: result === undefined ? null : result,
      steps,
      logs,
      steering,
      finalWindow: activeWindow,
      proofScreenshotPath,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      result: null,
      steps,
      logs,
      steering: null,
      finalWindow: activeWindow,
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
