import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  captureLinuxWindowImage,
  linuxEvdevKeycode,
  listLinuxWindows,
  normalizeLinuxKeyCombo,
  runLinuxAtspiAction,
  runLinuxAtspiSetText,
  walkLinuxAtspiTree,
} from "./linux-helpers.mjs";
import { PersistentLinuxPythonTransport } from "./linux-warm-worker.mjs";
import { pruneAXNodes, resolveWindowSelector } from "./pruner.mjs";

export { buildLinuxWarmWorkerScript, parseLinuxWarmWorkerLine } from "./linux-warm-worker.mjs";

export { linuxEvdevKeycode, normalizeLinuxKeyCombo, parseSwayTreeOutput, parseWmctrlOutput } from "./linux-helpers.mjs";

const execFileAsync = promisify(execFile);

const defaultRunner = async (cmd, args, timeoutMs = 15_000, extraEnv) => {
  const res = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

const WINDOW_CACHE_TTL_MS = 500;
let sharedLinuxGeneration = 0;
const sharedLinuxElementCache = new Map();

export class LinuxCuaBackend {
  constructor(opts = {}) {
    this.platform = "linux";
    this.isDefaultRunner = !opts.runner;
    this.run = opts.runner ?? defaultRunner;
    this.env = opts.env ?? process.env;
    this.binCache = new Map();
    this.pyAtspiCache = null;
    this.windowCache = null;
    this.waylandWindowMeta = new Map();
    this.warm = opts.warmTransport ?? (!opts.runner ? new PersistentLinuxPythonTransport(this.env) : null);
  }

  sessionType() {
    const raw = (this.env.XDG_SESSION_TYPE || "").toLowerCase();
    if (raw === "x11") return "x11";
    if (raw === "wayland" || this.env.WAYLAND_DISPLAY) return "wayland";
    return "x11";
  }

  async hasBin(name, fresh = false) {
    if (!fresh && this.binCache.has(name)) return this.binCache.get(name);
    try {
      await this.run("which", [name], 3_000);
      this.binCache.set(name, true);
      return true;
    } catch {
      this.binCache.set(name, false);
      return false;
    }
  }

  async hasPyAtspi(fresh = false) {
    if (!fresh && this.pyAtspiCache !== null) return this.pyAtspiCache;
    try {
      await this.run("python3", ["-c", "import pyatspi"], 3_000);
      this.pyAtspiCache = true;
      return true;
    } catch {
      this.pyAtspiCache = false;
      return false;
    }
  }

  async runBinary(cmd, args, timeoutMs = 10_000) {
    if (this.isDefaultRunner) {
      const res = await execFileAsync(cmd, args, {
        timeout: timeoutMs,
        maxBuffer: 24 * 1024 * 1024,
        encoding: "buffer",
        env: { ...process.env, ...this.env },
      });
      return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout);
    }
    const res = await this.run(cmd, args, timeoutMs);
    return Buffer.from(res.stdout, "binary");
  }

  async resolveWin(selector) {
    if (this.windowCache && Date.now() - this.windowCache.at < WINDOW_CACHE_TTL_MS) {
      try { return resolveWindowSelector(this.windowCache.list, selector); } catch {}
    }
    return resolveWindowSelector(await this.windows(), selector);
  }

  async health() {
    const session = this.sessionType();
    const [hasXdotool, hasWmctrl, hasYdotool, hasWtype, hasDotool, hasPyAtspi, hasMaim, hasImport, hasGrim] =
      await Promise.all([
        this.hasBin("xdotool"), this.hasBin("wmctrl"), this.hasBin("ydotool"),
        this.hasBin("wtype"), this.hasBin("dotool"), this.hasPyAtspi(),
        this.hasBin("maim"), this.hasBin("import"), this.hasBin("grim"),
      ]);
    const inputReady = session === "wayland" ? hasYdotool || hasWtype || hasDotool || hasXdotool : hasXdotool;
    const captureReady = session === "wayland" ? hasGrim || hasMaim || hasImport : hasMaim || hasImport;
    return {
      ok: inputReady || hasPyAtspi,
      accessibilityGranted: hasPyAtspi,
      screenRecordingGranted: captureReady,
      skyLightAvailable: false,
      focusWithoutRaiseAvailable: session === "x11" ? hasXdotool && hasWmctrl : hasPyAtspi,
      socketPath: `linux://${session}`,
      overlayVisible: false,
      pid: process.pid,
      bundleId: "cloud.hivra.cli.linux",
    };
  }

  async ensureReady() {
    const session = this.sessionType();
    try {
      await this.run("gsettings", ["set", "org.gnome.desktop.interface", "toolkit-accessibility", "true"], 3_000);
    } catch {}
    const [
      hasXdotool, hasWmctrl, hasYdotool, hasWtype, hasDotool, hasPyAtspi,
      hasMaim, hasImport, hasGrim, hasApt, hasDnf, hasPacman,
    ] = await Promise.all([
      this.hasBin("xdotool", true), this.hasBin("wmctrl", true), this.hasBin("ydotool", true),
      this.hasBin("wtype", true), this.hasBin("dotool", true), this.hasPyAtspi(true),
      this.hasBin("maim", true), this.hasBin("import", true), this.hasBin("grim", true),
      this.hasBin("apt-get", true), this.hasBin("dnf", true), this.hasBin("pacman", true),
    ]);
    const missing = [];
    if (session === "x11") {
      if (!hasXdotool) missing.push("xdotool");
      if (!hasWmctrl) missing.push("wmctrl");
      if (!hasMaim && !hasImport) missing.push("maim");
    } else {
      if (!hasYdotool && !hasDotool) missing.push("ydotool");
      if (!hasWtype) missing.push("wtype");
      if (!hasGrim) missing.push("grim");
    }
    if (!hasPyAtspi) missing.push("python3-pyatspi");
    let installHint;
    if (missing.length > 0) {
      if (hasApt) installHint = `sudo apt-get update && sudo apt-get install -y ${missing.join(" ")}`;
      else if (hasDnf) installHint = `sudo dnf install -y ${missing.join(" ")}`;
      else if (hasPacman) installHint = `sudo pacman -S --noconfirm ${missing.join(" ")}`;
      else installHint = `Install packages: ${missing.join(", ")}`;
    }
    const ready = session === "x11" ? hasXdotool && hasWmctrl : hasYdotool || hasWtype || hasDotool || hasPyAtspi;
    return {
      ok: ready,
      platform: "linux",
      ready,
      daemonRunning: ready,
      autoLaunched: false,
      permissions: {
        accessibilityGranted: hasPyAtspi,
        screenRecordingGranted: session === "wayland" ? hasGrim : hasMaim || hasImport,
        sessionType: session,
      },
      onboardingOpened: false,
      waitedMs: 0,
      missingTools: missing,
      installHint,
      nextStep: ready
        ? `Linux (${session}) Computer Use is ready. Use ctrl+c/v/l/a/w shortcuts on Linux.`
        : `Run once to enable Linux Computer Use: ${installHint}`,
    };
  }

  async windows() {
    const { list, waylandMeta } = await listLinuxWindows({ session: this.sessionType(), run: this.run });
    this.waylandWindowMeta = waylandMeta;
    this.windowCache = { at: Date.now(), list };
    return list;
  }

  async focusWaylandWindow(win) {
    const meta = this.waylandWindowMeta.get(win.windowId);
    if (meta?.hyprAddress) {
      try { await this.run("hyprctl", ["dispatch", "focuswindow", `address:${meta.hyprAddress}`], 3_000); return; } catch {}
    }
    if (meta?.swayConId) {
      try { await this.run("swaymsg", [`[con_id=${meta.swayConId}]`, "focus"], 3_000); } catch {}
    }
  }

  async runYdotool(args, timeoutMs = 10_000) {
    try {
      await this.run("ydotool", args, timeoutMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/socket|ydotoold|connect|permission denied|ENOENT/i.test(msg)) {
        throw new Error(
          `Wayland ydotool failed (${msg}). Start ydotoold once: systemctl --user enable --now ydotool (or ensure YDOTOOL_SOCKET is writable).`,
        );
      }
      throw err;
    }
  }

  async see(selector, opts = {}) {
    const win = await this.resolveWin(selector);
    let rawNodes = [];
    const warnings = [];
    if (await this.hasPyAtspi()) {
      try { rawNodes = await walkLinuxAtspiTree(this.run, win.pid, this.warm); }
      catch { warnings.push("AT-SPI2 tree unavailable; install python3-pyatspi for semantic element refs."); }
    } else {
      warnings.push("AT-SPI2 tree unavailable; install python3-pyatspi for semantic element refs.");
    }

    let screenshotPath = null;
    let screenshotBase64 = null;
    let screenshotWidth = null;
    let screenshotHeight = null;
    if (opts.screenshot || opts.screenshotPath || opts.screenshotBase64) {
      try {
        const cap = await captureLinuxWindowImage({
          win,
          session: this.sessionType(),
          isDefaultRunner: this.isDefaultRunner,
          hasMaim: this.sessionType() === "x11" ? await this.hasBin("maim") : false,
          run: this.run,
          warm: this.warm,
          runBinary: (c, a, t) => this.runBinary(c, a, t),
          screenshotPath: opts.screenshotPath,
          wantBase64: Boolean(opts.screenshotBase64 || (opts.screenshot && !opts.screenshotPath)),
          maxWidth: opts.maxWidth,
          maxHeight: opts.maxHeight,
        });
        screenshotPath = cap.path;
        screenshotBase64 = cap.base64;
        screenshotWidth = cap.width;
        screenshotHeight = cap.height;
      } catch (err) {
        warnings.push(`Window screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const pruned = pruneAXNodes(rawNodes, win.bounds, {
      maxElements: opts.maxElements,
      includeStaticText: opts.includeStaticText,
    });
    const elMap = new Map();
    for (const el of pruned.elements) elMap.set(el.ref, el);
    sharedLinuxElementCache.set(win.windowId, { elements: elMap, nativeIds: pruned.nativeIdsByRef });
    if (sharedLinuxElementCache.size > 32) {
      const oldest = sharedLinuxElementCache.keys().next().value;
      if (oldest !== undefined) sharedLinuxElementCache.delete(oldest);
    }
    sharedLinuxGeneration += 1;

    return {
      window: win,
      generation: sharedLinuxGeneration,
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
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    let sx = opts.x ?? win.bounds.x + win.bounds.width / 2;
    let sy = opts.y ?? win.bounds.y + win.bounds.height / 2;
    if (opts.windowRelative && opts.x !== undefined && opts.y !== undefined) {
      sx = win.bounds.x + opts.x;
      sy = win.bounds.y + opts.y;
    }
    if (!opts.ref && (!Number.isFinite(sx) || !Number.isFinite(sy))) {
      throw new Error("Click coordinates must be finite numbers.");
    }
    let nativeId = "";
    if (opts.ref) {
      const norm = opts.ref.startsWith("@") ? opts.ref : `@${opts.ref}`;
      const cached = sharedLinuxElementCache.get(win.windowId);
      const el = cached?.elements.get(norm);
      if (!el) throw new Error(`Element ${norm} not found in cache for window ${win.windowId}. Run see() first.`);
      sx = el.frame.x + el.frame.width / 2;
      sy = el.frame.y + el.frame.height / 2;
      nativeId = cached?.nativeIds.get(norm) ?? "";
    }
    const btn = opts.button ?? "left";
    const count = Math.max(opts.count ?? 1, 1);
    const modifiers = (opts.modifiers ?? [])
      .map((m) => normalizeLinuxKeyCombo(m))
      .filter((m) => Boolean(m) && /^[a-zA-Z0-9_]+$/.test(m));

    if (nativeId && opts.delivery !== "foreground" && !opts.forcePointer && btn === "left" && count === 1 && modifiers.length === 0) {
      if ((await this.hasPyAtspi()) && (await runLinuxAtspiAction(this.run, win.pid, nativeId, this.warm))) {
        return { ok: true, route: "atspi_do_action", verified: true, point: { x: sx, y: sy }, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
      }
    }

    if (this.sessionType() === "wayland" && (await this.hasBin("ydotool"))) {
      await this.focusWaylandWindow(win);
      const btnHex = btn === "right" ? "0xC1" : btn === "middle" ? "0xC2" : "0xC0";
      await this.runYdotool(["mousemove", "--absolute", "-x", String(Math.round(sx)), "-y", String(Math.round(sy))]);
      const modCodes = modifiers.map(linuxEvdevKeycode).filter((c) => c !== null);
      if (modCodes.length > 0) await this.runYdotool(["key", ...modCodes.map((c) => `${c}:1`)]);
      try {
        for (let i = 0; i < count; i++) await this.runYdotool(["click", btnHex]);
      } finally {
        if (modCodes.length > 0) await this.runYdotool(["key", ...[...modCodes].reverse().map((c) => `${c}:0`)]);
      }
      return { ok: true, route: "wayland_ydotool_click", verified: true, point: { x: sx, y: sy }, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
    }

    const lx = Math.max(0, Math.round(sx - win.bounds.x));
    const ly = Math.max(0, Math.round(sy - win.bounds.y));
    const btnCode = btn === "right" ? "3" : btn === "middle" ? "2" : "1";
    const repeat = String(count);

    if (opts.delivery === "foreground" || opts.forcePointer) {
      const args = ["windowactivate", "--sync", String(win.windowId)];
      for (const m of modifiers) args.push("keydown", m);
      args.push("mousemove", "--sync", "--", String(Math.round(sx)), String(Math.round(sy)), "click", "--repeat", repeat, btnCode);
      for (const m of [...modifiers].reverse()) args.push("keyup", m);
      await this.run("xdotool", args, 10_000);
      return { ok: true, route: "x11_xdotool_foreground_click", verified: true, point: { x: sx, y: sy }, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
    }

    const args = [];
    for (const m of modifiers) args.push("keydown", "--window", String(win.windowId), m);
    args.push("mousemove", "--window", String(win.windowId), String(lx), String(ly), "click", "--window", String(win.windowId), "--repeat", repeat, btnCode);
    for (const m of [...modifiers].reverse()) args.push("keyup", "--window", String(win.windowId), m);
    await this.run("xdotool", args, 10_000);
    return { ok: true, route: "x11_xdotool_window_click", verified: true, point: { x: sx, y: sy }, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async type(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const text = String(opts.text ?? "").replace(/\r\n/g, "\n");
    if (opts.ref && opts.delivery !== "foreground") {
      const norm = opts.ref.startsWith("@") ? opts.ref : `@${opts.ref}`;
      const nativeId = sharedLinuxElementCache.get(win.windowId)?.nativeIds.get(norm) ?? "";
      if (nativeId && (await this.hasPyAtspi()) && (await runLinuxAtspiSetText(this.run, win.pid, nativeId, text, Boolean(opts.clearFirst), this.warm))) {
        return { ok: true, route: "atspi_editable_text", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
      }
    }
    if (opts.ref) await this.click({ windowId: win.windowId }, { ref: opts.ref, delivery: opts.delivery });
    if (opts.clearFirst) {
      await this.key({ windowId: win.windowId }, { combo: "ctrl+a", delivery: opts.delivery });
      await this.key({ windowId: win.windowId }, { combo: "backspace", delivery: opts.delivery });
    }
    const parts = text.split(/(\n|\t)/);
    if (this.sessionType() === "wayland") {
      await this.focusWaylandWindow(win);
      if (await this.hasBin("wtype")) {
        for (const part of parts) {
          if (!part) continue;
          if (part === "\n") await this.run("wtype", ["-k", "Return"], 5_000);
          else if (part === "\t") await this.run("wtype", ["-k", "Tab"], 5_000);
          else await this.run("wtype", ["--", part], 15_000);
        }
        return { ok: true, route: "wayland_wtype", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
      }
      if (await this.hasBin("ydotool")) {
        for (const part of parts) {
          if (!part) continue;
          if (part === "\n") await this.runYdotool(["key", "28:1", "28:0"], 5_000);
          else if (part === "\t") await this.runYdotool(["key", "15:1", "15:0"], 5_000);
          else await this.runYdotool(["type", "--key-delay", "4", "--", part], 15_000);
        }
        return { ok: true, route: "wayland_ydotool_type", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
      }
    }
    for (const part of parts) {
      if (!part) continue;
      if (part === "\n") await this.run("xdotool", ["key", "--window", String(win.windowId), "--", "Return"], 5_000);
      else if (part === "\t") await this.run("xdotool", ["key", "--window", String(win.windowId), "--", "Tab"], 5_000);
      else await this.run("xdotool", ["type", "--window", String(win.windowId), "--clearmodifiers", "--delay", "4", "--", part], 15_000);
    }
    return { ok: true, route: "x11_xdotool_window_type", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async key(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const fullCombo = opts.modifiers?.length ? `${opts.modifiers.join("+")}+${opts.combo}` : opts.combo;
    const xKey = normalizeLinuxKeyCombo(fullCombo);
    if (!xKey) throw new Error(`Invalid Linux key combo: "${String(opts.combo || "")}".`);
    if (this.sessionType() === "wayland") {
      await this.focusWaylandWindow(win);
      if (await this.hasBin("wtype")) {
        const segs = xKey.split("+").filter(Boolean);
        const main = segs.pop() ?? "";
        const wArgs = [];
        for (const mod of segs) wArgs.push("-M", mod === "super" ? "logo" : mod);
        if (main.length === 1 && !main.startsWith("-")) wArgs.push(main);
        else wArgs.push("-k", main);
        for (const mod of [...segs].reverse()) wArgs.push("-m", mod === "super" ? "logo" : mod);
        await this.run("wtype", wArgs, 10_000);
        return { ok: true, route: "wayland_wtype_key", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
      }
      if (await this.hasBin("ydotool")) {
        const codes = xKey.split("+").filter(Boolean).map(linuxEvdevKeycode);
        if (codes.every((c) => c !== null)) {
          await this.runYdotool(["key", ...codes.map((c) => `${c}:1`), ...[...codes].reverse().map((c) => `${c}:0`)], 10_000);
          return { ok: true, route: "wayland_ydotool_key", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
        }
      }
    }
    await this.run("xdotool", ["key", "--window", String(win.windowId), "--clearmodifiers", "--", xKey], 10_000);
    return { ok: true, route: "x11_xdotool_window_key", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async scroll(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const dy = opts.deltaY || 0;
    const dx = opts.deltaX || 0;
    if (!dy && !dx) return { ok: true, route: "x11_xdotool_window_scroll", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
    let sx = opts.x ?? win.bounds.x + win.bounds.width / 2;
    let sy = opts.y ?? win.bounds.y + win.bounds.height / 2;
    if (opts.windowRelative && opts.x !== undefined && opts.y !== undefined) {
      sx = win.bounds.x + opts.x;
      sy = win.bounds.y + opts.y;
    }
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
      throw new Error("Scroll coordinates must be finite numbers.");
    }
    if (this.sessionType() === "wayland" && (await this.hasBin("ydotool"))) {
      await this.focusWaylandWindow(win);
      await this.runYdotool(["mousemove", "--absolute", "-x", String(Math.round(sx)), "-y", String(Math.round(sy))]);
      const wy = dy ? Math.sign(dy) * Math.max(1, Math.min(12, Math.round(Math.abs(dy) / 40))) : 0;
      const wx = dx ? Math.sign(dx) * Math.max(1, Math.min(12, Math.round(Math.abs(dx) / 40))) : 0;
      await this.runYdotool(["mousemove", "-w", "--", String(wx), String(wy)]);
      return { ok: true, route: "wayland_ydotool_scroll", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
    }
    const args = [];
    if (opts.x !== undefined && opts.y !== undefined) {
      args.push("mousemove", "--window", String(win.windowId), String(Math.max(0, Math.round(sx - win.bounds.x))), String(Math.max(0, Math.round(sy - win.bounds.y))));
    }
    if (dy) args.push("click", "--window", String(win.windowId), "--repeat", String(Math.max(1, Math.min(Math.round(Math.abs(dy) / 40), 12))), dy < 0 ? "5" : "4");
    if (dx) args.push("click", "--window", String(win.windowId), "--repeat", String(Math.max(1, Math.min(Math.round(Math.abs(dx) / 40), 12))), dx < 0 ? "7" : "6");
    await this.run("xdotool", args, 10_000);
    return { ok: true, route: "x11_xdotool_window_scroll", verified: true, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async drag(selector, opts = {}) {
    const t0 = Date.now();
    const win = await this.resolveWin(selector);
    const fx = opts.windowRelative ? win.bounds.x + opts.fromX : opts.fromX;
    const fy = opts.windowRelative ? win.bounds.y + opts.fromY : opts.fromY;
    const tx = opts.windowRelative ? win.bounds.x + opts.toX : opts.toX;
    const ty = opts.windowRelative ? win.bounds.y + opts.toY : opts.toY;
    if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(tx) || !Number.isFinite(ty)) {
      throw new Error("Drag coordinates must be finite numbers.");
    }
    const inBounds = (x, y) =>
      x >= win.bounds.x - 2 && x <= win.bounds.x + win.bounds.width + 2 &&
      y >= win.bounds.y - 2 && y <= win.bounds.y + win.bounds.height + 2;
    if (!inBounds(fx, fy) || !inBounds(tx, ty)) {
      throw new Error(`Drag coordinates must lie within target window bounds (${win.appName}).`);
    }
    if (this.sessionType() === "wayland" && (await this.hasBin("ydotool"))) {
      await this.focusWaylandWindow(win);
      await this.runYdotool(["mousemove", "--absolute", "-x", String(Math.round(fx)), "-y", String(Math.round(fy))]);
      await this.runYdotool(["click", "0x40"]);
      try {
        for (let i = 1; i <= 8; i++) {
          await this.runYdotool(["mousemove", "--absolute", "-x", String(Math.round(fx + ((tx - fx) * i) / 8)), "-y", String(Math.round(fy + ((ty - fy) * i) / 8))]);
        }
      } finally {
        await this.runYdotool(["click", "0x80"]);
      }
      return { ok: true, route: "wayland_ydotool_drag", verified: true, point: { x: tx, y: ty }, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
    }
    const args = ["mousemove", "--", String(Math.round(fx)), String(Math.round(fy)), "mousedown", "1"];
    for (let i = 1; i <= 8; i++) {
      args.push("mousemove", "--", String(Math.round(fx + ((tx - fx) * i) / 8)), String(Math.round(fy + ((ty - fy) * i) / 8)));
    }
    args.push("mouseup", "1");
    await this.run("xdotool", args, 10_000);
    return { ok: true, route: "x11_xdotool_drag", verified: true, point: { x: tx, y: ty }, windowId: win.windowId, pid: win.pid, elapsedMs: Date.now() - t0 };
  }

  async cursor(opts = {}) {
    if (opts.action === "hide") return { ok: true, visible: false };
    return { ok: true, x: opts.x ?? 400, y: opts.y ?? 300 };
  }

  async stop() {
    this.windowCache = null;
    this.warm?.stop();
    return { ok: true, stopped: true };
  }
}
