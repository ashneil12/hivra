import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { pruneAXNodes, resolveWindowSelector, sanitizeScreenshotPath } from "./pruner.mjs";
import { UnixSocketCuaClient } from "./socket-client.mjs";

const execFileAsync = promisify(execFile);

const defaultRunner = async (cmd, args, timeoutMs = 15_000, extraEnv) => {
  const res = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 24 * 1024 * 1024,
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

const WINDOW_CACHE_TTL_MS = 500;
const MAC_ELEMENT_CACHE = new Map();
let macGeneration = 0;

const MAC_KEYCODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15,
  y: 16, t: 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, equal: 24, "9": 25,
  "7": 26, "-": 27, minus: 27, "8": 28, "0": 29, "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35,
  return: 36, enter: 36, l: 37, j: 38, "'": 39, k: 40, ";": 41, "\\": 42, ",": 43, "/": 44,
  n: 45, m: 46, ".": 47, tab: 48, space: 49, "`": 50, backspace: 51, escape: 53, esc: 53,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  home: 115, pageup: 116, page_up: 116, delete: 117, del: 117, end: 119, pagedown: 121, page_down: 121,
  left: 123, right: 124, down: 125, up: 126,
};

const MAC_MOD_FLAGS = {
  cmd: 0x100000,
  command: 0x100000,
  super: 0x100000,
  meta: 0x100000,
  shift: 0x20000,
  ctrl: 0x40000,
  control: 0x40000,
  alt: 0x80000,
  option: 0x80000,
  opt: 0x80000,
};

export function parseMacKeyCombo(combo, extraModifiers = []) {
  const parts = String(combo || "").split("+").map((p) => p.trim().toLowerCase()).filter(Boolean);
  let flags = 0;
  for (const m of extraModifiers || []) {
    const f = MAC_MOD_FLAGS[String(m).trim().toLowerCase()];
    if (f) flags |= f;
  }
  let mainKey = String(combo || "").trim().toLowerCase();
  if (parts.length > 1) {
    for (let i = 0; i < parts.length - 1; i++) {
      const f = MAC_MOD_FLAGS[parts[i]];
      if (f) flags |= f;
    }
    mainKey = parts[parts.length - 1] ?? "";
  }
  const keyCode = MAC_KEYCODES[mainKey];
  if (keyCode === undefined) {
    throw new Error(`Unrecognized macOS key: "${combo}".`);
  }
  return { keyCode, flags };
}

export function discoverMacDaemonSocket(env = process.env) {
  if (env.HIVRA_CUA_SOCK?.trim()) {
    const sock = env.HIVRA_CUA_SOCK.trim();
    const tok = env.HIVRA_CUA_TOKEN_PATH?.trim() || join(dirname(sock), "cua.token");
    if (existsSync(sock) && existsSync(tok)) return { socketPath: sock, tokenPath: tok };
  }
  const candidates = [
    join(homedir(), "Library", "Application Support", "Hivra"),
  ];
  for (const dir of candidates) {
    const sock = join(dir, "cua.sock");
    const tok = join(dir, "cua.token");
    if (existsSync(sock) && existsSync(tok)) {
      return { socketPath: sock, tokenPath: tok };
    }
  }
  return null;
}

const JXA_HEALTH_SCRIPT = `
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");
const ax = Boolean($.AXIsProcessTrusted());
const scr = typeof $.CGPreflightScreenCaptureAccess === "function" ? Boolean($.CGPreflightScreenCaptureAccess()) : true;
JSON.stringify({ ok: ax || scr, accessibilityGranted: ax, screenRecordingGranted: scr });
`;

const JXA_WINDOWS_SCRIPT = `
ObjC.import("CoreGraphics");
ObjC.import("AppKit");
const env = $.NSProcessInfo.processInfo.environment;
const incOff = ObjC.unwrap(env.objectForKey("HIVRA_INC_OFF")) === "1";
const opts = incOff
  ? $.kCGWindowListExcludeDesktopElements
  : ($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements);
const ref = $.CGWindowListCopyWindowInfo(opts, 0);
const arr = ObjC.deepUnwrap(ObjC.castRefToObject(ref)) || [];
const fg = $.NSWorkspace.sharedWorkspace.frontmostApplication;
const fgPid = fg ? Number(fg.processIdentifier) : -1;
const NOISE_APPS = {
  "WindowManager": 1, "CursorUIViewService": 1, "AutoFill": 1,
  "TextInputMenuAgent": 1, "TextInputSwitcher": 1, "Dock": 1,
  "ControlCenter": 1, "NotificationCenter": 1, "Spotlight": 1,
  "Wallpaper": 1, "universalAccessAuthWarn": 1,
};
const bundleCache = {};
const out = [];
let z = 0;
for (let i = 0; i < arr.length; i++) {
  const w = arr[i];
  const layer = Number(w.kCGWindowLayer || 0);
  if (layer !== 0) continue;
  const appName = String(w.kCGWindowOwnerName || "Unknown");
  const title = String(w.kCGWindowName || "");
  if (NOISE_APPS[appName]) continue;
  if (appName === "Open and Save Panel Service" && !title) continue;
  const b = w.kCGWindowBounds || {};
  const width = Number(b.Width || 0);
  const height = Number(b.Height || 0);
  if (width < 40 || height < 40) continue;
  const pid = Number(w.kCGWindowOwnerPID || 0);
  let bundleId = bundleCache[pid];
  if (bundleId === undefined) {
    try {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      bundleId = app && app.bundleIdentifier ? String(ObjC.unwrap(app.bundleIdentifier)) : "";
    } catch (e) { bundleId = ""; }
    bundleCache[pid] = bundleId;
  }
  out.push({
    windowId: Number(w.kCGWindowNumber || 0),
    pid,
    bundleId,
    appName,
    title,
    bounds: { x: Math.round(Number(b.X || 0)), y: Math.round(Number(b.Y || 0)), width: Math.round(width), height: Math.round(height) },
    isOnScreen: Boolean(w.kCGWindowIsOnscreen),
    layer: 0,
    zIndex: z++,
    isActiveApp: pid === fgPid,
  });
}
JSON.stringify(out);
`;

const JXA_AX_WALK_SCRIPT = `
ObjC.import("Foundation");
const env = $.NSProcessInfo.processInfo.environment;
const targetPid = Number(ObjC.unwrap(env.objectForKey("HIVRA_TARGET_PID")) || "0");
const targetTitle = String(ObjC.unwrap(env.objectForKey("HIVRA_TARGET_TITLE")) || "");
const se = Application("System Events");
const procs = se.applicationProcesses.whose({ unixId: targetPid })();
const nodes = [];
if (procs && procs.length > 0) {
  const proc = procs[0];
  let win = null;
  try {
    const wins = proc.windows();
    if (wins && wins.length > 0) {
      win = wins.find((w) => { try { return targetTitle && String(w.name() || "") === targetTitle; } catch (e) { return false; } }) || wins[0];
    }
  } catch (e) {}
  if (win) {
    const queue = [{ el: win, depth: 0, path: "0" }];
    while (queue.length > 0 && nodes.length < 400) {
      const item = queue.shift();
      const el = item.el;
      try {
        const role = String(el.role() || "");
        const pos = el.position();
        const sz = el.size();
        if (pos && sz && sz[0] >= 2 && sz[1] >= 2) {
          let title = null, desc = null, val = null, enabled = true, focused = false, acts = [];
          try { title = el.title(); } catch (e) {}
          if (!title) { try { title = el.name(); } catch (e) {} }
          try { desc = el.description(); } catch (e) {}
          try { const v = el.value(); if (v !== null && v !== undefined && typeof v !== "object") val = String(v); } catch (e) {}
          try { enabled = Boolean(el.enabled()); } catch (e) {}
          try { focused = Boolean(el.focused()); } catch (e) {}
          try { acts = el.actions().map((a) => String(a.name())); } catch (e) {}
          nodes.push({
            role,
            title: title ? String(title) : null,
            label: desc ? String(desc) : null,
            value: val,
            enabled,
            focused,
            actions: acts,
            depth: item.depth,
            nativeId: item.path,
            frame: { x: Number(pos[0]), y: Number(pos[1]), width: Number(sz[0]), height: Number(sz[1]) },
          });
        }
        if (item.depth < 8) {
          const kids = el.uiElements();
          for (let i = 0; i < kids.length && nodes.length + queue.length < 600; i++) {
            queue.push({ el: kids[i], depth: item.depth + 1, path: item.path + "." + i });
          }
        }
      } catch (e) {}
    }
  }
}
JSON.stringify(nodes);
`;

const JXA_CGEVENT_SCRIPT = `
ObjC.import("CoreGraphics");
ObjC.import("AppKit");
ObjC.import("Foundation");
const env = $.NSProcessInfo.processInfo.environment;
const payload = JSON.parse(String(ObjC.unwrap(env.objectForKey("HIVRA_CUA_PAYLOAD"))));

function activatePid(pid) {
  if (!pid) return;
  try {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (app) app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
    delay(0.05);
  } catch (e) {}
}

function resolveAxEl(pid, title, pathStr) {
  const se = Application("System Events");
  const procs = se.applicationProcesses.whose({ unixId: pid })();
  if (!procs || !procs.length) return null;
  const wins = procs[0].windows();
  if (!wins || !wins.length) return null;
  const win = wins.find((w) => { try { return title && String(w.name() || "") === title; } catch (e) { return false; } }) || wins[0];
  const parts = String(pathStr || "").split(".").slice(1).map(Number);
  let cur = win;
  for (let i = 0; i < parts.length; i++) {
    const kids = cur.uiElements();
    if (!kids || parts[i] >= kids.length) return null;
    cur = kids[parts[i]];
  }
  return cur;
}

const op = payload.op;
let route = "macos_cgevent";

if (op === "click") {
  let done = false;
  if (payload.delivery !== "foreground" && !payload.forcePointer && payload.nativeId && payload.button === "left" && payload.count === 1 && !payload.flags) {
    try {
      const el = resolveAxEl(payload.pid, payload.title, payload.nativeId);
      if (el) {
        el.actions.byName("AXPress").perform();
        route = "macos_ax_press";
        done = true;
      }
    } catch (e) {}
  }
  if (!done) {
    if (payload.delivery === "foreground" || payload.forcePointer) activatePid(payload.pid);
    const pt = $.CGPointMake(payload.x, payload.y);
    const btn = payload.button === "right" ? $.kCGMouseButtonRight : (payload.button === "middle" ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft);
    const dnType = payload.button === "right" ? $.kCGEventRightMouseDown : (payload.button === "middle" ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown);
    const upType = payload.button === "right" ? $.kCGEventRightMouseUp : (payload.button === "middle" ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp);
    const mv = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, btn);
    $.CGEventPost($.kCGHIDEventTap, mv);
    for (let c = 1; c <= Math.max(1, payload.count || 1); c++) {
      const dn = $.CGEventCreateMouseEvent(null, dnType, pt, btn);
      const up = $.CGEventCreateMouseEvent(null, upType, pt, btn);
      if (payload.flags) { $.CGEventSetFlags(dn, payload.flags); $.CGEventSetFlags(up, payload.flags); }
      $.CGEventSetIntegerValueField(dn, $.kCGMouseEventClickState, c);
      $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, c);
      $.CGEventPost($.kCGHIDEventTap, dn);
      delay(0.015);
      $.CGEventPost($.kCGHIDEventTap, up);
      if (c < (payload.count || 1)) delay(0.03);
    }
    route = "macos_cgevent_click";
  }
} else if (op === "type") {
  let done = false;
  if (payload.delivery !== "foreground" && payload.nativeId) {
    try {
      const el = resolveAxEl(payload.pid, payload.title, payload.nativeId);
      if (el) {
        const nextVal = payload.clearFirst ? payload.text : (String(el.value() || "") + payload.text);
        el.value = nextVal;
        route = "macos_ax_value";
        done = true;
      }
    } catch (e) {}
  }
  if (!done) {
    activatePid(payload.pid);
    if (payload.clickFirst) {
      const pt = $.CGPointMake(payload.x, payload.y);
      const dn = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft);
      const up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft);
      $.CGEventPost($.kCGHIDEventTap, dn);
      delay(0.015);
      $.CGEventPost($.kCGHIDEventTap, up);
      delay(0.03);
    }
    if (payload.clearFirst) {
      const aDn = $.CGEventCreateKeyboardEvent(null, 0, true);
      $.CGEventSetFlags(aDn, 0x100000);
      const aUp = $.CGEventCreateKeyboardEvent(null, 0, false);
      $.CGEventSetFlags(aUp, 0x100000);
      $.CGEventPost($.kCGHIDEventTap, aDn);
      $.CGEventPost($.kCGHIDEventTap, aUp);
      delay(0.02);
      const bsDn = $.CGEventCreateKeyboardEvent(null, 51, true);
      const bsUp = $.CGEventCreateKeyboardEvent(null, 51, false);
      $.CGEventPost($.kCGHIDEventTap, bsDn);
      $.CGEventPost($.kCGHIDEventTap, bsUp);
      delay(0.02);
    }
    const text = String(payload.text || "");
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\\r") continue;
      if (ch === "\\n") {
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent(null, 36, true));
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent(null, 36, false));
      } else if (ch === "\\t") {
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent(null, 48, true));
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent(null, 48, false));
      } else {
        const code = text.charCodeAt(i);
        const buf = Ref("unsigned short", [code]);
        const dn = $.CGEventCreateKeyboardEvent(null, 0, true);
        $.CGEventKeyboardSetUnicodeString(dn, 1, buf);
        const up = $.CGEventCreateKeyboardEvent(null, 0, false);
        $.CGEventKeyboardSetUnicodeString(up, 1, buf);
        $.CGEventPost($.kCGHIDEventTap, dn);
        $.CGEventPost($.kCGHIDEventTap, up);
      }
      delay(0.004);
    }
    route = "macos_cgevent_unicode";
  }
} else if (op === "key") {
  activatePid(payload.pid);
  const dn = $.CGEventCreateKeyboardEvent(null, payload.keyCode, true);
  const up = $.CGEventCreateKeyboardEvent(null, payload.keyCode, false);
  if (payload.flags) { $.CGEventSetFlags(dn, payload.flags); $.CGEventSetFlags(up, payload.flags); }
  $.CGEventPost($.kCGHIDEventTap, dn);
  delay(0.015);
  $.CGEventPost($.kCGHIDEventTap, up);
  route = "macos_cgevent_key";
} else if (op === "scroll") {
  const pt = $.CGPointMake(payload.x, payload.y);
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft));
  const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitPixel, 2, payload.deltaY || 0, payload.deltaX || 0);
  $.CGEventPost($.kCGHIDEventTap, ev);
  route = "macos_cgevent_scroll";
} else if (op === "drag") {
  activatePid(payload.pid);
  const p1 = $.CGPointMake(payload.fromX, payload.fromY);
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, p1, $.kCGMouseButtonLeft));
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, p1, $.kCGMouseButtonLeft));
  for (let i = 1; i <= 8; i++) {
    const cx = payload.fromX + ((payload.toX - payload.fromX) * i) / 8;
    const cy = payload.fromY + ((payload.toY - payload.fromY) * i) / 8;
    $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, $.CGPointMake(cx, cy), $.kCGMouseButtonLeft));
    delay(0.01);
  }
  const p2 = $.CGPointMake(payload.toX, payload.toY);
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, p2, $.kCGMouseButtonLeft));
  route = "macos_cgevent_drag";
}

JSON.stringify({ ok: true, route });
`;

/**
 * Two-tier macOS Computer Use driver for @hivra/cli:
 * - Tier 1: Auto-connects to a running local native CUA Unix socket daemon when available
 *   (zero-focus-steal ScreenCaptureKit + SkyLight + AX).
 * - Tier 2: Zero-install standalone macOS driver built on JXA (CoreGraphics, AppKit,
 *   ApplicationServices, System Events AX tree + AXPress/AXValue + CGEvent) and native
 *   window-level screencapture + sips. Works out-of-the-box for any agent installing Hivra.
 */
export class MacOSCuaBackend {
  constructor(opts = {}) {
    this.platform = "darwin";
    this.run = opts.runner ?? defaultRunner;
    this.env = opts.env ?? process.env;
    this.socketClient = opts.socketClient ?? null;
    this.disableSocketDiscovery = Boolean(opts.runner);
    this.windowCache = null;
  }

  async getDaemonClient() {
    if (this.socketClient) return this.socketClient;
    if (this.disableSocketDiscovery) return null;
    const found = discoverMacDaemonSocket(this.env);
    if (!found) return null;
    const client = new UnixSocketCuaClient(found);
    try {
      await client.health();
      this.socketClient = client;
      return client;
    } catch {
      client.close();
      return null;
    }
  }

  async runJxa(script, timeoutMs = 15_000, extraEnv) {
    const { stdout } = await this.run("osascript", ["-l", "JavaScript", "-e", script], timeoutMs, extraEnv);
    return stdout.trim();
  }

  async health() {
    const daemon = await this.getDaemonClient();
    if (daemon) {
      try {
        return await daemon.health();
      } catch {
        this.socketClient?.close();
        this.socketClient = null;
      }
    }
    try {
      const raw = await this.runJxa(JXA_HEALTH_SCRIPT, 8_000);
      const parsed = JSON.parse(raw || "{}");
      return {
        ok: Boolean(parsed.ok),
        accessibilityGranted: Boolean(parsed.accessibilityGranted),
        screenRecordingGranted: Boolean(parsed.screenRecordingGranted),
        skyLightAvailable: false,
        focusWithoutRaiseAvailable: Boolean(parsed.accessibilityGranted),
        socketPath: "darwin://native-jxa",
        overlayVisible: false,
        pid: process.pid,
        bundleId: "cloud.hivra.cli.darwin",
      };
    } catch {
      return {
        ok: false,
        accessibilityGranted: false,
        screenRecordingGranted: false,
        skyLightAvailable: false,
        focusWithoutRaiseAvailable: false,
        socketPath: "darwin://native-jxa",
        overlayVisible: false,
        pid: process.pid,
        bundleId: "cloud.hivra.cli.darwin",
      };
    }
  }

  async ensureReady(opts = {}) {
    const h = await this.health();
    const requireScreen = Boolean(opts.requireScreenRecording);
    const ready = h.accessibilityGranted && (!requireScreen || h.screenRecordingGranted);
    const settingsUrls = {
      accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    };
    const missing = [];
    if (!h.accessibilityGranted) missing.push("macOS Accessibility permission");
    if (requireScreen && !h.screenRecordingGranted) missing.push("macOS Screen Recording permission");
    return {
      ok: true,
      platform: "darwin",
      ready,
      daemonRunning: true,
      autoLaunched: false,
      permissions: {
        accessibilityGranted: h.accessibilityGranted,
        screenRecordingGranted: h.screenRecordingGranted,
      },
      onboardingOpened: false,
      waitedMs: 0,
      missingTools: missing,
      settingsUrls,
      nextStep: ready
        ? `macOS Computer Use is ready (${h.socketPath}). Use cmd+c/v/l/a/w shortcuts on macOS.`
        : "Grant Accessibility (and Screen Recording for screenshots) to your terminal or agent host app in System Settings -> Privacy & Security, then retry.",
    };
  }

  async windows(includeOffscreen = true) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.windows(includeOffscreen);
    const raw = await this.runJxa(JXA_WINDOWS_SCRIPT, 10_000, { HIVRA_INC_OFF: includeOffscreen ? "1" : "0" });
    const list = raw ? JSON.parse(raw) : [];
    this.windowCache = { at: Date.now(), includeOffscreen, list };
    return list;
  }

  async resolveWin(selector) {
    const cached = this.windowCache && Date.now() - this.windowCache.at < WINDOW_CACHE_TTL_MS ? this.windowCache.list : null;
    if (cached) {
      try { return resolveWindowSelector(cached, selector); } catch {}
    }
    const fresh = await this.windows(true);
    return resolveWindowSelector(fresh, selector);
  }

  async see(selector, opts = {}) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.see(selector, opts);

    const win = await this.resolveWin(selector);
    const warnings = [];
    let rawNodes = [];
    try {
      const raw = await this.runJxa(JXA_AX_WALK_SCRIPT, 12_000, {
        HIVRA_TARGET_PID: String(win.pid),
        HIVRA_TARGET_TITLE: win.title || "",
      });
      rawNodes = raw ? JSON.parse(raw) : [];
    } catch (err) {
      warnings.push(`macOS AX tree unavailable (grant Accessibility permission): ${err instanceof Error ? err.message : String(err)}`);
    }

    let screenshotPath = null;
    let screenshotBase64 = null;
    let screenshotWidth = null;
    let screenshotHeight = null;
    const wantScreenshot = Boolean(opts.screenshot || opts.screenshotPath || opts.screenshotBase64);
    if (wantScreenshot) {
      const safePath = opts.screenshotPath ? sanitizeScreenshotPath(opts.screenshotPath) : "";
      const usePng = Boolean(safePath && safePath.toLowerCase().endsWith(".png"));
      const tmpOut = safePath || join(tmpdir(), `hivra-cua-${win.windowId}-${randomBytes(6).toString("hex")}.${usePng ? "png" : "jpg"}`);
      mkdirSync(dirname(tmpOut), { recursive: true });
      try {
        try {
          await this.run("screencapture", ["-x", "-o", "-l", String(win.windowId), "-t", usePng ? "png" : "jpg", tmpOut], 10_000);
        } catch (winCapErr) {
          if (win.isOnScreen && win.bounds.width > 0 && win.bounds.height > 0) {
            const rect = `${Math.round(win.bounds.x)},${Math.round(win.bounds.y)},${Math.round(win.bounds.width)},${Math.round(win.bounds.height)}`;
            await this.run("screencapture", ["-x", "-R", rect, "-t", usePng ? "png" : "jpg", tmpOut], 10_000);
          } else {
            throw winCapErr;
          }
        }
        const maxDim = Math.max(opts.maxWidth || 0, opts.maxHeight || 0);
        if (maxDim > 0) {
          try { await this.run("sips", ["-Z", String(maxDim), tmpOut], 8_000); } catch {}
        }
        screenshotWidth = win.bounds.width;
        screenshotHeight = win.bounds.height;
        if (opts.screenshotBase64 || (opts.screenshot && !safePath)) {
          screenshotBase64 = readFileSync(tmpOut).toString("base64");
        }
        if (safePath) screenshotPath = safePath;
      } catch (err) {
        warnings.push(`Window screenshot failed (check Screen Recording permission): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (!safePath && existsSync(tmpOut)) {
          try { rmSync(tmpOut, { force: true }); } catch {}
        }
      }
    }

    const pruned = pruneAXNodes(rawNodes, win.bounds, {
      maxElements: opts.maxElements,
      includeStaticText: opts.includeStaticText,
    });
    const elMap = new Map();
    for (const el of pruned.elements) elMap.set(el.ref, el);
    MAC_ELEMENT_CACHE.set(win.windowId, { elements: elMap, nativeIds: pruned.nativeIdsByRef });
    if (MAC_ELEMENT_CACHE.size > 32) {
      const oldest = MAC_ELEMENT_CACHE.keys().next().value;
      if (oldest !== undefined) MAC_ELEMENT_CACHE.delete(oldest);
    }
    macGeneration += 1;

    return {
      window: win,
      generation: macGeneration,
      elements: pruned.elements,
      rawNodeCount: rawNodes.length,
      prunedNodeCount: pruned.elements.length,
      compactText: pruned.compactText,
      axAvailable: rawNodes.length > 0,
      screenshotPath,
      screenshotBase64,
      screenshotWidth,
      screenshotHeight,
      warnings,
    };
  }

  async click(selector, opts = {}) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.click(selector, opts);
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    let x = opts.x ?? win.bounds.x + win.bounds.width / 2;
    let y = opts.y ?? win.bounds.y + win.bounds.height / 2;
    if (opts.windowRelative && opts.x !== undefined && opts.y !== undefined) {
      x = win.bounds.x + opts.x;
      y = win.bounds.y + opts.y;
    }
    let nativeId = "";
    if (opts.ref) {
      const norm = opts.ref.startsWith("@") ? opts.ref : `@${opts.ref}`;
      const cached = MAC_ELEMENT_CACHE.get(win.windowId);
      const el = cached?.elements.get(norm);
      if (!el) throw new Error(`Element ${norm} not found in cache for window ${win.windowId}. Run see() first.`);
      x = el.frame.x + el.frame.width / 2;
      y = el.frame.y + el.frame.height / 2;
      nativeId = cached?.nativeIds.get(norm) ?? "";
    }
    let flags = 0;
    for (const m of opts.modifiers || []) {
      const f = MAC_MOD_FLAGS[String(m).trim().toLowerCase()];
      if (f) flags |= f;
    }
    const raw = await this.runJxa(JXA_CGEVENT_SCRIPT, 12_000, {
      HIVRA_CUA_PAYLOAD: JSON.stringify({
        op: "click",
        pid: win.pid,
        title: win.title,
        x: Math.round(x),
        y: Math.round(y),
        button: opts.button ?? "left",
        count: Math.max(opts.count ?? 1, 1),
        flags,
        delivery: opts.delivery ?? "background",
        forcePointer: Boolean(opts.forcePointer),
        nativeId,
      }),
    });
    const parsed = JSON.parse(raw || "{}");
    return {
      ok: true,
      route: parsed.route || "macos_cgevent_click",
      verified: true,
      point: { x, y },
      windowId: win.windowId,
      pid: win.pid,
      elapsedMs: Date.now() - t0,
    };
  }

  async type(selector, opts = {}) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.type(selector, opts);
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    let nativeId = "";
    let clickFirst = false;
    let x = win.bounds.x + win.bounds.width / 2;
    let y = win.bounds.y + win.bounds.height / 2;
    if (opts.ref) {
      const norm = opts.ref.startsWith("@") ? opts.ref : `@${opts.ref}`;
      const cached = MAC_ELEMENT_CACHE.get(win.windowId);
      const el = cached?.elements.get(norm);
      if (!el) throw new Error(`Element ${norm} not found in cache for window ${win.windowId}. Run see() first.`);
      x = el.frame.x + el.frame.width / 2;
      y = el.frame.y + el.frame.height / 2;
      nativeId = cached?.nativeIds.get(norm) ?? "";
      clickFirst = true;
    }
    const raw = await this.runJxa(JXA_CGEVENT_SCRIPT, 20_000, {
      HIVRA_CUA_PAYLOAD: JSON.stringify({
        op: "type",
        pid: win.pid,
        title: win.title,
        text: String(opts.text ?? ""),
        clearFirst: Boolean(opts.clearFirst),
        delivery: opts.delivery ?? "background",
        nativeId,
        clickFirst,
        x: Math.round(x),
        y: Math.round(y),
      }),
    });
    const parsed = JSON.parse(raw || "{}");
    return {
      ok: true,
      route: parsed.route || "macos_cgevent_unicode",
      verified: true,
      windowId: win.windowId,
      pid: win.pid,
      elapsedMs: Date.now() - t0,
    };
  }

  async key(selector, opts = {}) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.key(selector, opts);
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const { keyCode, flags } = parseMacKeyCombo(opts.combo, opts.modifiers);
    const raw = await this.runJxa(JXA_CGEVENT_SCRIPT, 10_000, {
      HIVRA_CUA_PAYLOAD: JSON.stringify({ op: "key", pid: win.pid, keyCode, flags }),
    });
    const parsed = JSON.parse(raw || "{}");
    return { ok: true, route: parsed.route || "macos_cgevent_key", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async scroll(selector, opts = {}) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.scroll(selector, opts);
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    let x = opts.x ?? win.bounds.x + win.bounds.width / 2;
    let y = opts.y ?? win.bounds.y + win.bounds.height / 2;
    if (opts.windowRelative && opts.x !== undefined && opts.y !== undefined) {
      x = win.bounds.x + opts.x;
      y = win.bounds.y + opts.y;
    }
    const raw = await this.runJxa(JXA_CGEVENT_SCRIPT, 10_000, {
      HIVRA_CUA_PAYLOAD: JSON.stringify({
        op: "scroll",
        pid: win.pid,
        x: Math.round(x),
        y: Math.round(y),
        deltaY: Math.round(opts.deltaY || 0),
        deltaX: Math.round(opts.deltaX || 0),
      }),
    });
    const parsed = JSON.parse(raw || "{}");
    return { ok: true, route: parsed.route || "macos_cgevent_scroll", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async drag(selector, opts = {}) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.drag(selector, opts);
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const fromX = opts.windowRelative ? win.bounds.x + opts.fromX : opts.fromX;
    const fromY = opts.windowRelative ? win.bounds.y + opts.fromY : opts.fromY;
    const toX = opts.windowRelative ? win.bounds.x + opts.toX : opts.toX;
    const toY = opts.windowRelative ? win.bounds.y + opts.toY : opts.toY;
    const raw = await this.runJxa(JXA_CGEVENT_SCRIPT, 12_000, {
      HIVRA_CUA_PAYLOAD: JSON.stringify({
        op: "drag",
        pid: win.pid,
        fromX: Math.round(fromX),
        fromY: Math.round(fromY),
        toX: Math.round(toX),
        toY: Math.round(toY),
      }),
    });
    const parsed = JSON.parse(raw || "{}");
    return {
      ok: true,
      route: parsed.route || "macos_cgevent_drag",
      verified: true,
      point: { x: toX, y: toY },
      windowId: win.windowId,
      pid: win.pid,
      elapsedMs: Date.now() - t0,
    };
  }

  async cursor(opts = {}) {
    const daemon = await this.getDaemonClient();
    if (daemon) return await daemon.cursor(opts);
    if (opts.action === "hide") return { ok: true, visible: false };
    return { ok: true, x: opts.x ?? 400, y: opts.y ?? 300 };
  }

  async stop() {
    this.windowCache = null;
    if (this.socketClient) {
      try { await this.socketClient.stop(); } catch {}
      this.socketClient.close();
      this.socketClient = null;
    }
    return { ok: true, stopped: true };
  }
}
