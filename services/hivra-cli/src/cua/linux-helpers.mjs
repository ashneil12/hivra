import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sanitizeScreenshotPath } from "./pruner.mjs";

function writeFileAtomic(filePath, buf) {
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, buf, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export const LINUX_ATSPI_WALK_PY = `
import json, sys
import pyatspi
target_pid = int(sys.argv[1])
nodes = []
desktop = pyatspi.Registry.getDesktop(0)
def walk(acc, depth, path):
    if depth > 18 or len(nodes) >= 1500: return
    try:
        role = acc.getRoleName()
        name = acc.name or ""
        comp = acc.queryComponent()
        ext = comp.getExtents(pyatspi.DESKTOP_COORDS)
        states = acc.getState()
        acts = []
        try:
            ai = acc.queryAction()
            acts = [ai.getName(i) for i in range(ai.nActions)]
        except Exception:
            pass
        val = None
        try:
            ti = acc.queryText()
            val = ti.getText(0, min(ti.characterCount, 120))
        except Exception:
            pass
        nodes.append({
            "role": role, "title": name, "value": val,
            "enabled": states.contains(pyatspi.STATE_ENABLED),
            "focused": states.contains(pyatspi.STATE_FOCUSED),
            "actions": acts, "depth": depth,
            "nativeId": ".".join(str(x) for x in path),
            "frame": {"x": ext.x, "y": ext.y, "width": ext.width, "height": ext.height}
        })
    except Exception:
        pass
    try:
        child_count = acc.childCount
    except Exception:
        return
    for i in range(child_count):
        if len(nodes) >= 1500: break
        try: walk(acc.getChildAtIndex(i), depth + 1, path + [i])
        except Exception: pass
for idx, app in enumerate(desktop):
    try:
        if app.get_process_id() == target_pid:
            walk(app, 0, [idx])
            break
    except Exception:
        pass
print(json.dumps(nodes))
`;

export const LINUX_ATSPI_ACTION_PY = `
import sys, pyatspi
target_pid = int(sys.argv[1])
path = [int(x) for x in sys.argv[2].split(".") if x.isdigit()]
if not path: sys.exit(1)
desktop = pyatspi.Registry.getDesktop(0)
app = None
for a in desktop:
    try:
        if a.get_process_id() == target_pid:
            app = a
            break
    except Exception:
        pass
if app is None: sys.exit(1)
cur = app
for idx in path[1:]:
    cur = cur.getChildAtIndex(idx)
ai = cur.queryAction()
if ai.nActions <= 0: sys.exit(1)
ok = ai.doAction(0)
sys.exit(0 if ok else 1)
`;

export const LINUX_ATSPI_SET_TEXT_PY = `
import base64, sys, pyatspi
target_pid = int(sys.argv[1])
path = [int(x) for x in sys.argv[2].split(".") if x.isdigit()]
val = base64.b64decode(sys.argv[3]).decode("utf-8")
clear_first = sys.argv[4] == "1"
if not path: sys.exit(1)
desktop = pyatspi.Registry.getDesktop(0)
app = None
for a in desktop:
    try:
        if a.get_process_id() == target_pid:
            app = a
            break
    except Exception:
        pass
if app is None: sys.exit(1)
cur = app
for idx in path[1:]:
    cur = cur.getChildAtIndex(idx)
et = cur.queryEditableText()
if clear_first:
    et.setTextContents(val)
else:
    ti = cur.queryText()
    pos = max(0, ti.characterCount)
    et.insertText(pos, val, len(val))
sys.exit(0)
`;

export const LINUX_PIL_RESIZE_PY = `
import base64, io, json, sys
from PIL import Image
b64_in = sys.stdin.read().strip() if sys.argv[1] == "-" else sys.argv[1]
raw = base64.b64decode(b64_in)
max_w = int(sys.argv[2]); max_h = int(sys.argv[3]); use_png = sys.argv[4] == "1"
im = Image.open(io.BytesIO(raw))
w, h = im.size
if max_w > 0 and w > max_w:
    h = max(1, round(h * max_w / w)); w = max_w
if max_h > 0 and h > max_h:
    w = max(1, round(w * max_h / h)); h = max_h
if (w, h) != im.size:
    im = im.resize((w, h), Image.Resampling.LANCZOS)
buf = io.BytesIO()
if use_png:
    im.save(buf, format="PNG")
else:
    if im.mode not in ("RGB", "L"): im = im.convert("RGB")
    im.save(buf, format="JPEG", quality=72, optimize=True)
print(json.dumps({"w": w, "h": h, "b64": base64.b64encode(buf.getvalue()).decode("ascii")}))
`;

export function parseSwayTreeOutput(stdout) {
  const results = [];
  let z = 0;
  try {
    const root = JSON.parse(stdout);
    const walk = (node) => {
      const pid = typeof node.pid === "number" ? node.pid : 0;
      const rect = node.rect;
      if (pid > 0 && rect && Number(rect.width) >= 40 && Number(rect.height) >= 40) {
        const winProps = node.window_properties;
        const app = String(node.app_id || winProps?.class || winProps?.instance || `pid-${pid}`);
        results.push({
          windowId: Number(node.id ?? z + 1),
          pid,
          bundleId: app.toLowerCase(),
          appName: app,
          title: String(node.name ?? ""),
          bounds: { x: Number(rect.x ?? 0), y: Number(rect.y ?? 0), width: Number(rect.width ?? 0), height: Number(rect.height ?? 0) },
          isOnScreen: Boolean(node.visible ?? true),
          layer: 0,
          zIndex: z++,
          isActiveApp: Boolean(node.focused),
        });
      }
      for (const listKey of ["nodes", "floating_nodes"]) {
        const children = node[listKey];
        if (Array.isArray(children)) {
          for (const ch of children) {
            if (ch && typeof ch === "object") walk(ch);
          }
        }
      }
    };
    walk(root);
  } catch {
    return [];
  }
  return results;
}

export function parseWmctrlOutput(stdout) {
  const results = [];
  let z = 0;
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const withClass = line.match(/^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+\.\S+)\s+\S+(?:\s+(.*))?$/);
    const plain = !withClass ? line.match(/^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+(?:\s+(.*))?$/) : null;
    const match = withClass ?? plain;
    if (!match) continue;
    const wid = Number.parseInt(match[1], 16);
    const desktop = Number(match[2]);
    const pid = Number(match[3]);
    const x = Number(match[4]);
    const y = Number(match[5]);
    const width = Number(match[6]);
    const height = Number(match[7]);
    const wmClass = withClass ? withClass[8] : "";
    const title = (withClass ? withClass[9] : match[8])?.trim() ?? "";
    if (width < 40 || height < 40) continue;
    const classApp = wmClass ? (wmClass.split(".").pop() || wmClass) : "";
    results.push({
      windowId: wid,
      pid,
      bundleId: (classApp || `pid-${pid}`).toLowerCase(),
      appName: classApp || `pid-${pid}`,
      title,
      bounds: { x, y, width, height },
      isOnScreen: desktop >= 0,
      layer: 0,
      zIndex: z++,
      isActiveApp: false,
    });
  }
  return results;
}

export function normalizeLinuxKeyCombo(combo) {
  const map = {
    cmd: "super", command: "super", meta: "super", win: "super", super: "super",
    ctrl: "ctrl", control: "ctrl", alt: "alt", option: "alt", opt: "alt", shift: "shift",
    return: "Return", enter: "Return", tab: "Tab", escape: "Escape", esc: "Escape",
    space: "space", backspace: "BackSpace", delete: "Delete", del: "Delete", insert: "Insert",
    home: "Home", end: "End", pageup: "Page_Up", page_up: "Page_Up", pagedown: "Page_Down", page_down: "Page_Down",
    up: "Up", down: "Down", left: "Left", right: "Right",
    "-": "minus", minus: "minus", "=": "equal", equal: "equal", "+": "plus", plus: "plus", "/": "slash", ".": "period", ",": "comma",
  };
  const trimmed = String(combo || "").trim();
  if (!trimmed) return "";
  const hasTrailingPlus = trimmed !== "+" && trimmed.endsWith("++");
  const rawParts = trimmed === "+"
    ? ["+"]
    : [...(hasTrailingPlus ? trimmed.slice(0, -1) : trimmed).split("+"), ...(hasTrailingPlus ? ["+"] : [])];
  return rawParts
    .map((p) => {
      const k = p.trim().toLowerCase();
      if (map[k]) return map[k];
      if (/^f([1-9]|1[0-2])$/.test(k)) return k.toUpperCase();
      return p.trim();
    })
    .filter(Boolean)
    .join("+");
}

const EVDEV_KEYCODES = {
  escape: 1, "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10, "0": 11,
  minus: 12, equal: 13, plus: 13, backspace: 14, tab: 15,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25,
  return: 28, ctrl: 29,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38,
  shift: 42,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50,
  comma: 51, period: 52, slash: 53,
  alt: 56, space: 57,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67, f10: 68, f11: 87, f12: 88,
  home: 102, up: 103, page_up: 104, left: 105, right: 106, end: 107, down: 108, page_down: 109, insert: 110, delete: 111,
  super: 125,
};

export function linuxEvdevKeycode(name) {
  return EVDEV_KEYCODES[String(name || "").trim().toLowerCase()] ?? null;
}

export async function walkLinuxAtspiTree(run, pid, warm = null) {
  if (warm) {
    try {
      const res = await warm.call({ op: "walk", pid }, 10_000);
      if (res.ok && Array.isArray(res.nodes)) return res.nodes;
    } catch {}
  }
  const { stdout } = await run("python3", ["-c", LINUX_ATSPI_WALK_PY, String(pid)], 10_000);
  return JSON.parse(stdout || "[]");
}

export async function runLinuxAtspiAction(run, pid, nativeId, warm = null) {
  if (warm) {
    try {
      const res = await warm.call({ op: "action", pid, nativeId }, 5_000);
      if (res.ok) return true;
    } catch {}
  }
  try {
    await run("python3", ["-c", LINUX_ATSPI_ACTION_PY, String(pid), nativeId], 5_000);
    return true;
  } catch {
    return false;
  }
}

export async function runLinuxAtspiSetText(run, pid, nativeId, text, clearFirst, warm = null) {
  if (warm) {
    try {
      const res = await warm.call({ op: "set_text", pid, nativeId, text, clearFirst }, 5_000);
      if (res.ok) return true;
    } catch {}
  }
  try {
    const b64 = Buffer.from(text, "utf8").toString("base64");
    await run("python3", ["-c", LINUX_ATSPI_SET_TEXT_PY, String(pid), nativeId, b64, clearFirst ? "1" : "0"], 5_000);
    return true;
  } catch {
    return false;
  }
}

export async function listLinuxWindows({ session, run }) {
  const waylandMeta = new Map();
  if (session === "wayland") {
    try {
      const { stdout } = await run("hyprctl", ["clients", "-j"], 5_000);
      const clients = JSON.parse(stdout);
      const list = clients.map((c, idx) => {
        const wid = Number.parseInt(String(c.address || idx).replace(/^0x/, ""), 16) || idx + 1;
        if (c.address) waylandMeta.set(wid, { hyprAddress: c.address });
        return {
          windowId: wid,
          pid: Number(c.pid ?? 0),
          bundleId: String(c.class ?? ""),
          appName: String(c.class ?? "Unknown"),
          title: String(c.title ?? ""),
          bounds: { x: Number(c.at?.[0] ?? 0), y: Number(c.at?.[1] ?? 0), width: Number(c.size?.[0] ?? 800), height: Number(c.size?.[1] ?? 600) },
          isOnScreen: Boolean(c.mapped ?? true),
          layer: 0,
          zIndex: idx,
          isActiveApp: Boolean(c.focusHistoryID === 0),
        };
      });
      return { list, waylandMeta };
    } catch {}
    try {
      const { stdout } = await run("swaymsg", ["-t", "get_tree"], 5_000);
      const parsed = parseSwayTreeOutput(stdout);
      for (const w of parsed) waylandMeta.set(w.windowId, { swayConId: w.windowId });
      if (parsed.length > 0) return { list: parsed, waylandMeta };
    } catch {}
  }

  let list;
  try {
    const { stdout } = await run("wmctrl", ["-lpGx"], 5_000);
    list = parseWmctrlOutput(stdout);
  } catch {
    const { stdout } = await run("wmctrl", ["-lpG"], 5_000);
    list = parseWmctrlOutput(stdout);
  }
  for (const w of list) {
    if (w.pid > 0 && w.appName === `pid-${w.pid}`) {
      try {
        const comm = readFileSync(`/proc/${w.pid}/comm`, "utf8").trim();
        if (comm) {
          w.appName = comm;
          w.bundleId = comm.toLowerCase();
        }
      } catch {}
    }
  }
  try {
    const { stdout } = await run("xdotool", ["getactivewindow"], 2_000);
    const activeId = Number.parseInt(stdout.trim(), 10);
    if (Number.isFinite(activeId) && activeId > 0) {
      for (const w of list) {
        if (w.windowId === activeId) w.isActiveApp = true;
      }
    }
  } catch {}
  return { list, waylandMeta };
}

export async function captureLinuxWindowImage(params) {
  const { win, session, isDefaultRunner, hasMaim, run, runBinary } = params;
  const safePath = params.screenshotPath ? sanitizeScreenshotPath(params.screenshotPath) : "";
  if (safePath) mkdirSync(dirname(safePath), { recursive: true, mode: 0o700 });
  const usePng = Boolean(safePath && safePath.toLowerCase().endsWith(".png"));
  const wantResize = Boolean((params.maxWidth && params.maxWidth > 0) || (params.maxHeight && params.maxHeight > 0));

  let imgBuf = null;
  if (session === "wayland") {
    const gx = Math.max(0, Math.round(win.bounds.x));
    const gy = Math.max(0, Math.round(win.bounds.y));
    const gw = Math.max(1, Math.round(win.bounds.width - Math.max(0, -win.bounds.x)));
    const gh = Math.max(1, Math.round(win.bounds.height - Math.max(0, -win.bounds.y)));
    const geom = `${gx},${gy} ${gw}x${gh}`;
    const args = usePng ? ["-g", geom, "-t", "png", "-"] : ["-g", geom, "-t", "jpeg", "-q", "72", "-"];
    imgBuf = await runBinary("grim", args, 10_000);
  } else if (hasMaim) {
    const args = usePng
      ? ["-i", String(win.windowId), "-u", "-f", "png"]
      : ["-i", String(win.windowId), "-u", "-f", "jpg", "-m", "7"];
    imgBuf = await runBinary("maim", args, 10_000);
  } else {
    const fmt = usePng ? "png:-" : "jpeg:-";
    imgBuf = await runBinary("import", ["-window", String(win.windowId), "-quality", "72", fmt], 10_000);
  }

  let outW = win.bounds.width;
  let outH = win.bounds.height;
  if (imgBuf && imgBuf.length > 0 && wantResize && (isDefaultRunner || params.warm)) {
    try {
      let resized = null;
      if (params.warm) {
        const wRes = await params.warm.call(
          {
            op: "resize",
            b64: imgBuf.toString("base64"),
            maxW: Math.max(0, Math.round(params.maxWidth ?? 0)),
            maxH: Math.max(0, Math.round(params.maxHeight ?? 0)),
            usePng,
          },
          8_000,
        );
        if (wRes.ok && wRes.b64) resized = wRes;
      }
      if (!resized && isDefaultRunner) {
        const stdout = await new Promise((resolve, reject) => {
          const child = spawn(
            "python3",
            [
              "-c",
              LINUX_PIL_RESIZE_PY,
              "-",
              String(Math.max(0, Math.round(params.maxWidth ?? 0))),
              String(Math.max(0, Math.round(params.maxHeight ?? 0))),
              usePng ? "1" : "0",
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          let out = "";
          let err = "";
          const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
            reject(new Error("python3 PIL resize timed out"));
          }, 8_000);
          timer.unref();
          child.stdout.on("data", (d) => { out += d.toString("utf8"); });
          child.stderr.on("data", (d) => { err += d.toString("utf8"); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(out);
            else reject(new Error(err || `python3 PIL resize exited ${code}`));
          });
          child.stdin.on("error", () => {});
          child.stdin.end(imgBuf.toString("base64"));
        });
        resized = JSON.parse(stdout);
      }
      if (resized?.b64) {
        imgBuf = Buffer.from(resized.b64, "base64");
        outW = resized.w ?? outW;
        outH = resized.h ?? outH;
      }
    } catch {}
  }
  if (safePath && imgBuf && imgBuf.length > 0) writeFileAtomic(safePath, imgBuf);
  return {
    path: safePath || null,
    base64: params.wantBase64 && imgBuf ? imgBuf.toString("base64") : null,
    width: outW,
    height: outH,
  };
}
