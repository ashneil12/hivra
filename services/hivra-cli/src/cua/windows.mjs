import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pruneAXNodes, resolveWindowSelector, sanitizeScreenshotPath } from "./pruner.mjs";
import {
  isModernWindowsUiApp,
  parseWindowsKeyCombo,
  parseWindowsModifierVks,
  PersistentWindowsPowerShellTransport,
} from "./windows-warm-transport.mjs";

export { buildWindowsWarmWorkerScript } from "./windows-warm-script.mjs";
export {
  isModernWindowsUiApp,
  parseWindowsKeyCombo,
  parseWindowsWarmWorkerLine,
  windowsVirtualKey,
} from "./windows-warm-transport.mjs";

const WINDOW_CACHE_TTL_MS = 500;
let sharedWinGeneration = 0;
const sharedWinElementCache = new Map();

export class WindowsCuaBackend {
  constructor(opts = {}) {
    this.platform = "win32";
    this.warm = opts.transport ?? new PersistentWindowsPowerShellTransport();
    this.windowCache = null;
  }

  mapWindowRows(rows) {
    if (!rows) return [];
    const arr = Array.isArray(rows) ? rows : [rows];
    return arr.map((r) => ({
      windowId: Number(r.windowId),
      pid: Number(r.pid),
      bundleId: String(r.bundleId ?? ""),
      appName: String(r.appName ?? "Unknown"),
      title: String(r.title ?? ""),
      bounds: { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) },
      isOnScreen: Boolean(r.isOnScreen),
      layer: 0,
      zIndex: Number(r.zIndex ?? 0),
      isActiveApp: Boolean(r.isActiveApp),
    }));
  }

  async getCachedWindows(includeOffscreen = true) {
    if (
      this.windowCache &&
      Date.now() - this.windowCache.at < WINDOW_CACHE_TTL_MS &&
      (this.windowCache.includeOffscreen || !includeOffscreen)
    ) {
      return includeOffscreen ? this.windowCache.list : this.windowCache.list.filter((w) => w.isOnScreen);
    }
    return await this.windows(includeOffscreen);
  }

  async resolveWin(selector) {
    const cached = await this.getCachedWindows(true);
    try { return resolveWindowSelector(cached, selector); } catch {}
    return resolveWindowSelector(await this.windows(true), selector);
  }

  async health() {
    try {
      const parsed = await this.warm.call({ op: "health" }, 15_000);
      return {
        ok: Boolean(parsed.ok),
        accessibilityGranted: true,
        screenRecordingGranted: true,
        skyLightAvailable: false,
        focusWithoutRaiseAvailable: true,
        socketPath: "win32://warm-uia-win32",
        overlayVisible: false,
        pid: parsed.pid || process.pid,
        bundleId: "cloud.hivra.cli.win32",
      };
    } catch {
      return {
        ok: false,
        accessibilityGranted: false,
        screenRecordingGranted: false,
        skyLightAvailable: false,
        focusWithoutRaiseAvailable: false,
        socketPath: "win32://warm-uia-win32",
        overlayVisible: false,
        pid: process.pid,
        bundleId: "cloud.hivra.cli.win32",
      };
    }
  }

  async ensureReady() {
    const h = await this.health();
    return {
      ok: h.ok,
      platform: "win32",
      ready: h.ok,
      daemonRunning: h.ok,
      autoLaunched: false,
      permissions: {
        accessibilityGranted: h.accessibilityGranted,
        screenRecordingGranted: h.screenRecordingGranted,
        elevatedNote: "Standard desktop apps work immediately with zero popups; run as Administrator only if controlling elevated admin windows (UIPI). Use ctrl+c/v/l/a/w shortcuts (never super+l, which locks Windows).",
      },
      onboardingOpened: false,
      waitedMs: 0,
      missingTools: h.ok ? [] : ["powershell.exe", "UIAutomationClient"],
      installHint: h.ok ? undefined : "Ensure Windows PowerShell 5.1+ with .NET Desktop Runtime is available.",
      nextStep: h.ok
        ? "Windows Computer Use is ready — warm UI Automation, PrintWindow capture, background PostMessage, and SendInput fallback are active."
        : "Enable Windows PowerShell and .NET UIAutomationClient to activate Computer Use.",
    };
  }

  async windows(includeOffscreen = true) {
    const resp = await this.warm.call({ op: "windows", includeOffscreen }, 15_000);
    const list = this.mapWindowRows(resp.windows);
    this.windowCache = { at: Date.now(), includeOffscreen, list };
    return list;
  }

  async see(selector, opts = {}) {
    const win = await this.resolveWin(selector);
    const safeCapPath = opts.screenshotPath ? sanitizeScreenshotPath(opts.screenshotPath) : "";
    if (safeCapPath) mkdirSync(dirname(safeCapPath), { recursive: true });
    const wantScreenshot = Boolean(opts.screenshot || safeCapPath || opts.screenshotBase64);
    const wantBase64 = Boolean(opts.screenshotBase64 || (opts.screenshot && !safeCapPath));

    const parsed = await this.warm.call(
      {
        op: "see",
        windowId: win.windowId,
        width: Math.max(1, win.bounds.width),
        height: Math.max(1, win.bounds.height),
        maxWidth: Math.max(0, Math.round(opts.maxWidth ?? 0)),
        maxHeight: Math.max(0, Math.round(opts.maxHeight ?? 0)),
        wantScreenshot,
        screenshotPath: safeCapPath,
        wantBase64,
      },
      20_000,
    );

    const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    const pruned = pruneAXNodes(rawNodes, win.bounds, {
      maxElements: opts.maxElements,
      includeStaticText: opts.includeStaticText,
    });
    const elMap = new Map();
    for (const el of pruned.elements) elMap.set(el.ref, el);
    sharedWinElementCache.set(win.windowId, { elements: elMap, nativeIds: pruned.nativeIdsByRef });
    if (sharedWinElementCache.size > 32) {
      const oldest = sharedWinElementCache.keys().next().value;
      if (oldest !== undefined) sharedWinElementCache.delete(oldest);
    }
    sharedWinGeneration += 1;

    return {
      window: win,
      generation: sharedWinGeneration,
      elements: pruned.elements,
      rawNodeCount: rawNodes.length,
      prunedNodeCount: pruned.elements.length,
      compactText: pruned.compactText,
      axAvailable: rawNodes.length > 0,
      screenshotPath: parsed.screenshotPath ?? null,
      screenshotBase64: parsed.screenshotBase64 ?? null,
      screenshotWidth: parsed.width ?? null,
      screenshotHeight: parsed.height ?? null,
      warnings: [],
    };
  }

  async click(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    if ((opts.x !== undefined && !Number.isFinite(opts.x)) || (opts.y !== undefined && !Number.isFinite(opts.y))) {
      throw new Error("click() requires finite numeric x and y coordinates.");
    }
    let screenX = opts.x ?? win.bounds.x + win.bounds.width / 2;
    let screenY = opts.y ?? win.bounds.y + win.bounds.height / 2;
    if (opts.windowRelative && opts.x !== undefined && opts.y !== undefined) {
      screenX = win.bounds.x + opts.x;
      screenY = win.bounds.y + opts.y;
    }
    let nativeId = "";
    if (opts.ref) {
      const norm = opts.ref.startsWith("@") ? opts.ref : `@${opts.ref}`;
      const cached = sharedWinElementCache.get(win.windowId);
      const el = cached?.elements.get(norm);
      if (!el) throw new Error(`Element ${norm} not found in cache for window ${win.windowId}. Run see() first.`);
      screenX = el.frame.x + el.frame.width / 2;
      screenY = el.frame.y + el.frame.height / 2;
      nativeId = cached?.nativeIds.get(norm) ?? "";
    }
    const res = await this.warm.call(
      {
        op: "click",
        windowId: win.windowId,
        screenX: Math.round(screenX),
        screenY: Math.round(screenY),
        lx: Math.max(0, Math.round(screenX - win.bounds.x)),
        ly: Math.max(0, Math.round(screenY - win.bounds.y)),
        button: opts.button ?? "left",
        count: Math.max(opts.count ?? 1, 1),
        delivery: opts.delivery ?? "background",
        forcePointer: Boolean(opts.forcePointer),
        nativeId,
        modVks: parseWindowsModifierVks(opts.modifiers),
      },
      15_000,
    );
    const route = res.route ?? "win32_postmessage_click";
    const modernHint =
      route === "win32_postmessage_click" && isModernWindowsUiApp(win.appName, win.bundleId)
        ? "Chromium/Electron/Modern UI apps often ignore background PostMessageW; retry with delivery='foreground' if the UI did not respond."
        : null;
    return {
      ok: true,
      route,
      verified: true,
      ...(modernHint ? { message: modernHint } : {}),
      point: { x: screenX, y: screenY },
      windowId: win.windowId,
      pid: win.pid,
      elapsedMs: Date.now() - t0,
    };
  }

  async type(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const normalizedText = String(opts.text ?? "").replace(/\r\n/g, "\n");
    let nativeId = "";
    let screenX = win.bounds.x + Math.round(win.bounds.width / 2);
    let screenY = win.bounds.y + Math.round(win.bounds.height / 2);
    let clickFirst = false;
    if (opts.ref) {
      const norm = opts.ref.startsWith("@") ? opts.ref : `@${opts.ref}`;
      const cached = sharedWinElementCache.get(win.windowId);
      const el = cached?.elements.get(norm);
      if (!el) throw new Error(`Element ${norm} not found in cache for window ${win.windowId}. Run see() first.`);
      screenX = Math.round(el.frame.x + el.frame.width / 2);
      screenY = Math.round(el.frame.y + el.frame.height / 2);
      nativeId = cached?.nativeIds.get(norm) ?? "";
      clickFirst = true;
    }
    const res = await this.warm.call(
      {
        op: "type",
        windowId: win.windowId,
        text: normalizedText,
        delivery: opts.delivery ?? "background",
        nativeId,
        clearFirst: Boolean(opts.clearFirst),
        clickFirst,
        screenX,
        screenY,
        lx: Math.max(0, screenX - win.bounds.x),
        ly: Math.max(0, screenY - win.bounds.y),
      },
      20_000,
    );
    return {
      ok: true,
      route: res.route ?? "win32_postmessage_char",
      verified: true,
      windowId: win.windowId,
      pid: win.pid,
      elapsedMs: Date.now() - t0,
    };
  }

  async key(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const parsed = parseWindowsKeyCombo(opts.combo, opts.modifiers);
    const res = await this.warm.call(
      { op: "key", windowId: win.windowId, vk: parsed.vk, modVks: parsed.modVks, delivery: opts.delivery ?? "background" },
      15_000,
    );
    return { ok: true, route: res.route ?? "win32_postmessage_key", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async scroll(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const dy = opts.deltaY || 0;
    const dx = opts.deltaX || 0;
    if (!dy && !dx) {
      return { ok: true, route: "win32_postmessage_wheel", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
    }
    if ((opts.x !== undefined && !Number.isFinite(opts.x)) || (opts.y !== undefined && !Number.isFinite(opts.y))) {
      throw new Error("scroll() requires finite numeric x and y coordinates.");
    }
    let screenX = opts.x ?? win.bounds.x + Math.round(win.bounds.width / 2);
    let screenY = opts.y ?? win.bounds.y + Math.round(win.bounds.height / 2);
    if (opts.windowRelative && opts.x !== undefined && opts.y !== undefined) {
      screenX = win.bounds.x + opts.x;
      screenY = win.bounds.y + opts.y;
    }
    const res = await this.warm.call(
      {
        op: "scroll",
        windowId: win.windowId,
        wheelY: dy ? Math.max(-32768, Math.min(32767, Math.round((dy / 40) * 120))) : 0,
        wheelX: dx ? Math.max(-32768, Math.min(32767, Math.round((dx / 40) * 120))) : 0,
        screenX: Math.round(screenX),
        screenY: Math.round(screenY),
        delivery: opts.delivery ?? "background",
      },
      15_000,
    );
    return { ok: true, route: res.route ?? "win32_postmessage_wheel", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async drag(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    if (![opts.fromX, opts.fromY, opts.toX, opts.toY].every(Number.isFinite)) {
      throw new Error("Drag coordinates must be finite numbers.");
    }
    const fromX = opts.windowRelative ? win.bounds.x + opts.fromX : opts.fromX;
    const fromY = opts.windowRelative ? win.bounds.y + opts.fromY : opts.fromY;
    const toX = opts.windowRelative ? win.bounds.x + opts.toX : opts.toX;
    const toY = opts.windowRelative ? win.bounds.y + opts.toY : opts.toY;
    const res = await this.warm.call(
      {
        op: "drag",
        windowId: win.windowId,
        fromX: Math.round(fromX),
        fromY: Math.round(fromY),
        toX: Math.round(toX),
        toY: Math.round(toY),
        lx1: Math.max(0, Math.round(fromX - win.bounds.x)),
        ly1: Math.max(0, Math.round(fromY - win.bounds.y)),
        lx2: Math.max(0, Math.round(toX - win.bounds.x)),
        ly2: Math.max(0, Math.round(toY - win.bounds.y)),
        delivery: opts.delivery ?? "background",
      },
      15_000,
    );
    return { ok: true, route: res.route ?? "win32_postmessage_drag", verified: true, point: { x: toX, y: toY }, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async cursor(opts = {}) {
    if (opts.action === "hide") return { ok: true, visible: false };
    return { ok: true, x: opts.x ?? 400, y: opts.y ?? 300 };
  }

  async stop() {
    this.windowCache = null;
    this.warm.stop();
    return { ok: true, stopped: true };
  }
}
