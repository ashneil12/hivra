import { execFileSync } from "node:child_process";

import { shellQuoteArg } from "../compute-bridge";
import {
  buildGuestPythonArgv,
  CUA_JSON_PREFIX,
  CUA_LINUX_PROGRAM_PY,
  CUA_PROGRAM_PY,
  normalizeSafeKeyCombo,
  parseCaptureRegion,
  parseCuaGuestJson,
  parseDesktopAction,
  parseDesktopSteps,
  parseSafeOpenUrl,
  parseWaitAfterMs,
} from "../computer-use-program";

describe("lite-agents visual computer-use program", () => {
  it("validates desktop actions, batches, and regions while rejecting unsafe inputs", () => {
    expect(parseDesktopAction({ type: "click", x: 640.4, y: 360.6 })).toEqual({
      ok: true,
      action: { type: "click", x: 640, y: 361 },
    });
    expect(parseDesktopAction({ type: "triple_click", x: 120, y: 240 })).toEqual({
      ok: true,
      action: { type: "triple_click", x: 120, y: 240 },
    });
    expect(parseDesktopAction({ type: "drag", fromX: 10, fromY: 20, toX: 300, toY: 400 })).toEqual({
      ok: true,
      action: { type: "drag", fromX: 10, fromY: 20, toX: 300, toY: 400 },
    });
    expect(parseDesktopAction({ type: "type", text: "hello\u0000world" })).toEqual({
      ok: true,
      action: { type: "type", text: "helloworld" },
    });
    expect(parseDesktopAction({ type: "key", keys: "Control+Tab" })).toEqual({
      ok: true,
      action: { type: "key", keys: "ctrl+Tab" },
    });
    expect(normalizeSafeKeyCombo("Control+Shift+Enter")).toBe("ctrl+shift+Return");
    expect(parseDesktopAction({ type: "scroll", x: 500, y: 400, direction: "down", amount: 5 })).toEqual({
      ok: true,
      action: { type: "scroll", x: 500, y: 400, direction: "down", amount: 5 },
    });
    expect(parseDesktopAction({ type: "open_url", url: "https://example.com/app" })).toEqual({
      ok: true,
      action: { type: "open_url", url: "https://example.com/app" },
    });
    expect(parseDesktopAction({ type: "wait", ms: 250 })).toEqual({
      ok: true,
      action: { type: "wait", ms: 250 },
    });

    expect(
      parseDesktopSteps(undefined, [
        { type: "click", x: 200, y: 100 },
        { type: "type", text: "hivra.cloud" },
        { type: "key", keys: "Return" },
      ]),
    ).toEqual({
      ok: true,
      steps: [
        { type: "click", x: 200, y: 100 },
        { type: "type", text: "hivra.cloud" },
        { type: "key", keys: "Return" },
      ],
    });
    expect(parseDesktopSteps(undefined, [])).toEqual({ ok: false, error: "invalid_desktop_steps" });
    expect(parseDesktopSteps(undefined, Array.from({ length: 9 }, () => ({ type: "wait", ms: 100 })))).toEqual({
      ok: false,
      error: "invalid_desktop_steps",
    });
    expect(
      parseDesktopSteps(undefined, [
        { type: "wait", ms: 5000 },
        { type: "wait", ms: 4000 },
      ]),
    ).toEqual({ ok: false, error: "wait_budget_exceeded" });

    expect(parseCaptureRegion({ x: 100, y: 50, width: 320, height: 240, imageWidth: 1280, imageHeight: 720 })).toEqual({
      x: 100,
      y: 50,
      width: 320,
      height: 240,
      imageWidth: 1280,
      imageHeight: 720,
    });
    expect(parseCaptureRegion({ x: 10, y: 10, width: 20, height: 20 })).toBeNull();
    expect(parseWaitAfterMs(9000)).toBe(3000);
    expect(parseWaitAfterMs(-50)).toBe(0);

    expect(parseDesktopAction({ type: "click", x: -5, y: 100 }).ok).toBe(false);
    expect(parseDesktopAction({ type: "click", x: 99999, y: 100 }).ok).toBe(false);
    expect(parseDesktopAction({ type: "open_url", url: "javascript:alert(1)" }).ok).toBe(false);
    expect(parseDesktopAction({ type: "open_url", url: "file:///etc/passwd" }).ok).toBe(false);
    expect(parseDesktopAction({ type: "open_url", url: "http://169.254.169.254/latest/meta-data" }).ok).toBe(false);
    expect(parseDesktopAction({ type: "open_url", url: "http://127.0.0.1:8080/admin" }).ok).toBe(false);
    expect(parseDesktopAction({ type: "open_url", url: "http://localhost:3000" }).ok).toBe(false);
    expect(parseDesktopAction({ type: "open_url", url: "https://user:pass@example.com/app" }).ok).toBe(false);
    expect(parseDesktopAction({ type: "open_url", url: "https://127.0.0.1.nip.io/app" }).ok).toBe(false);
    expect(parseSafeOpenUrl("https://example.com\nrm -rf /")).toBeNull();
    expect(normalizeSafeKeyCombo("Return; rm -rf /")).toBeNull();
    expect(normalizeSafeKeyCombo("ctrl+alt+shift+super+a")).toBeNull();
    expect(normalizeSafeKeyCombo("ctrl")).toBeNull();
    expect(normalizeSafeKeyCombo("super")).toBeNull();
    expect(normalizeSafeKeyCombo("ctrl+")).toBeNull();
    expect(normalizeSafeKeyCombo("ctrl++a")).toBeNull();
    expect(normalizeSafeKeyCombo("meta+c")).toBe("super+c");
    expect(parseDesktopAction({ type: "type", text: "" }).ok).toBe(false);
    expect(parseDesktopAction({ type: "type", text: "\x01\x02hello" })).toEqual({
      ok: true,
      action: { type: "type", text: "hello" },
    });
  });

  it("chunks and compresses Python guest programs under Proxmox/gVisor 16KB total limits and 4KB per-arg bridge limits, compiles cleanly, and executes batched waits", () => {
    const argv = buildGuestPythonArgv(CUA_LINUX_PROGRAM_PY, {
      mode: "act",
      steps: [
        { type: "click", x: 640, y: 360 },
        { type: "type", text: "é".repeat(1000) },
        { type: "key", keys: "Return" },
      ],
      captureAfter: true,
    });
    expect(argv[0]).toBe("python3");
    let totalArgvBytes = 0;
    for (const arg of argv) {
      const len = Buffer.byteLength(arg, "utf8");
      expect(len).toBeLessThanOrEqual(3900);
      totalArgvBytes += len;
    }
    expect(totalArgvBytes).toBeLessThanOrEqual(16_000);
    const quotedCommand = argv.map(shellQuoteArg).join(" ");
    expect(Buffer.byteLength(quotedCommand, "utf8")).toBeLessThanOrEqual(16_000);

    // Even worst-case high-entropy 8x960-char URLs fit under the 16 KiB Proxmox/gVisor limit for CUA_LINUX_PROGRAM_PY
    const worstUrlsArgv = buildGuestPythonArgv(CUA_LINUX_PROGRAM_PY, {
      mode: "act",
      steps: Array.from({ length: 8 }, (_, idx) => ({
        type: "open_url",
        url: `https://example.com/${idx}/${Array.from({ length: 900 }, (__, j) => String.fromCharCode(97 + ((idx * 17 + j * 31) % 26))).join("")}`,
      })),
      captureAfter: true,
    });
    expect(Buffer.byteLength(worstUrlsArgv.map(shellQuoteArg).join(" "), "utf8")).toBeLessThanOrEqual(16_384);

    // Full cross-platform CUA_PROGRAM_PY keeps every arg under the 4 KiB bridge limit
    const fullArgv = buildGuestPythonArgv(CUA_PROGRAM_PY, { mode: "capture", maxWidth: 1280, maxBytes: 135000 });
    for (const arg of fullArgv) {
      expect(Buffer.byteLength(arg, "utf8")).toBeLessThanOrEqual(3900);
    }

    execFileSync(
      "python3",
      ["-c", 'import sys; compile(sys.argv[1], "cua_linux.py", "exec")', CUA_LINUX_PROGRAM_PY],
      { encoding: "utf8" },
    );
    execFileSync(
      "python3",
      ["-c", 'import sys; compile(sys.argv[1], "cua.py", "exec")', CUA_PROGRAM_PY],
      { encoding: "utf8" },
    );

    const waitArgv = buildGuestPythonArgv(CUA_PROGRAM_PY, {
      mode: "act",
      steps: [
        { type: "wait", ms: 100 },
        { type: "wait", ms: 100 },
      ],
      captureAfter: false,
    });
    const stdout = execFileSync(waitArgv[0], waitArgv.slice(1), { encoding: "utf8" });
    const parsed = parseCuaGuestJson(stdout);
    expect(parsed).toMatchObject({ ok: true, action: "wait", completedSteps: 2 });
  });

  it("rejects oversized batched type text that would blow past remote argv limits", () => {
    expect(
      parseDesktopSteps(undefined, [
        { type: "type", text: "a".repeat(900) },
        { type: "type", text: "b".repeat(900) },
        { type: "type", text: "c".repeat(900) },
      ]),
    ).toEqual({ ok: false, error: "batch_text_too_large" });
  });

  it("extracts the last prefixed JSON envelope even when stdout contains stray warnings", () => {
    const raw = `warning: display probe noise\n${CUA_JSON_PREFIX}{"ok":true,"display":"x11::99"}\n`;
    expect(parseCuaGuestJson(raw)).toEqual({ ok: true, display: "x11::99" });
    expect(parseCuaGuestJson("no marker here")).toBeNull();
  });

  it("supports Windows Win32 SendInput/DPI/key mapping and Linux Wayland/X11 dispatch inside CUA_PROGRAM_PY", () => {
    // Load only the function definitions from CUA_PROGRAM_PY (before top-level `try:`) and test Windows + Linux Wayland + X11 paths directly in Python.
    const harness = [
      "import json, os, sys, types",
      "src = sys.argv[1]",
      "defs = src.split('\\ntry:\\n', 1)[0]",
      "ns = {}",
      "exec(compile(defs, 'cua_defs.py', 'exec'), ns)",
      // 1) Windows detection does not call os.getuid()
      "ns['platform'] = types.SimpleNamespace(system=lambda: 'Windows')",
      "orig_getuid = getattr(os, 'getuid', None)",
      "env_w, kind_w, disp_w = ns['det'](False)",
      "assert (kind_w, disp_w) == ('windows', 'primary'), (kind_w, disp_w)",
      // 2) Windows VK mapping, extended flags, and SendInput payload sequence
      "sent = []",
      "moved = []",
      "ns['win_u32'] = lambda: types.SimpleNamespace(SetCursorPos=lambda x, y: moved.append((x, y)))",
      "ns['win_send'] = lambda items: sent.append([(it.type, it.u.mi.dwFlags, it.u.mi.mouseData, it.u.ki.wVk, it.u.ki.wScan, it.u.ki.dwFlags) for it in items])",
      "ns['time'] = types.SimpleNamespace(sleep=lambda _: None)",
      "ns['win_key']('ctrl+shift+Delete')",
      "assert sent[-1] == [(1, 0, 0, 17, 0, 0), (1, 0, 0, 16, 0, 0), (1, 0, 0, 46, 0, 1), (1, 0, 0, 46, 0, 3), (1, 0, 0, 16, 0, 2), (1, 0, 0, 17, 0, 2)], sent[-1]",
      "ns['win_key']('super+l')",
      "assert sent[-1][0][3] == 91 and sent[-1][0][5] == 1 and sent[-1][1][3] == 76",
      "ns['win_type']('Hi\\n\\t!')",
      "assert any(ev[4] == ord('H') and ev[5] == 4 for batch in sent for ev in batch)",
      "assert any(ev[3] == 13 for batch in sent for ev in batch)",
      "assert any(ev[3] == 9 for batch in sent for ev in batch)",
      "ns['win_mouse']('double_click', 500, 300, 1920, 1080)",
      "assert moved[-1] == (500, 300)",
      "ns['win_scroll'](400, 200, 'down', 3, 1920, 1080)",
      "assert sent[-1][0][1] == 0x800 and sent[-1][0][2] == ((-360) & 0xFFFFFFFF)",
      // 3) Linux Wayland (Hyprland/Omarchy + ydotool + wtype + dotool)
      "calls = []",
      "def fake_run(cmd, env=None, input=None, capture_output=False, text=False, timeout=None):",
      "    calls.append((list(cmd), input))",
      "    if cmd[:2] == ['hyprctl', '-j'] and cmd[2] == 'monitors':",
      "        return types.SimpleNamespace(returncode=0, stdout=json.dumps([{'focused': True, 'width': 2560, 'height': 1440, 'scale': 2.0, 'transform': 0}]), stderr='')",
      "    if cmd[:2] == ['hyprctl', '-j'] and cmd[2] == 'activewindow':",
      "        return types.SimpleNamespace(returncode=0, stdout=json.dumps({'title': 'Chromium', 'class': 'chromium'}), stderr='')",
      "    return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
      "ns['S'] = types.SimpleNamespace(run=fake_run, Popen=lambda *a, **kw: None, DEVNULL=None)",
      "ns['W'] = lambda b: b if b in ('hyprctl', 'ydotool', 'wtype', 'grim', 'xdotool', 'maim') else None",
      "wl_env = {'WAYLAND_DISPLAY': 'wayland-1', 'HYPRLAND_INSTANCE_SIGNATURE': 'sig1', 'XDG_SESSION_TYPE': 'wayland'}",
      "assert ns['wl_screen_size'](wl_env) == (1280, 720)",
      "assert ns['wl_front_app'](wl_env) == 'Chromium'",
      "ns['run_wl'](wl_env, 1280, 720, 1280, 720, {'type': 'double_click', 'x': 300, 'y': 200})",
      "assert (['hyprctl', 'dispatch', 'movecursor', '300', '200'], None) in calls",
      "assert (['ydotool', 'click', '--repeat', '2', '--next-delay', '55', '0xC0'], None) in calls",
      "ns['run_wl'](wl_env, 1280, 720, 1280, 720, {'type': 'key', 'keys': 'super+Page_Up'})",
      "assert (['wtype', '-M', 'logo', '-k', 'Prior', '-m', 'logo'], None) in calls",
      "ns['run_wl'](wl_env, 1280, 720, 1280, 720, {'type': 'scroll', 'x': 100, 'y': 100, 'direction': 'down', 'amount': 4})",
      "assert (['ydotool', 'mousemove', '-w', '--', '0', '-4'], None) in calls",
      // Verify Wayland wtype failure (e.g. GNOME/KDE) falls through to ydotool including tab splitting
      "calls.clear()",
      "def fake_run_gnome(cmd, env=None, input=None, capture_output=False, text=False, timeout=None):",
      "    calls.append((list(cmd), input))",
      "    if cmd[0] == 'wtype': return types.SimpleNamespace(returncode=1, stdout='', stderr='Compositor does not support virtual keyboard')",
      "    return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
      "ns['S'] = types.SimpleNamespace(run=fake_run_gnome, Popen=lambda *a, **kw: None, DEVNULL=None)",
      "ns['run_wl'](wl_env, 1280, 720, 1280, 720, {'type': 'type', 'text': 'a\\tb'})",
      "assert (['ydotool', 'key', '15:1', '15:0'], None) in calls",
      "ns['S'] = types.SimpleNamespace(run=fake_run, Popen=lambda *a, **kw: None, DEVNULL=None)",
      // 4) Linux X11 super -> Super_L and tab handling
      "calls.clear()",
      "ns['run_x11']({'DISPLAY': ':0'}, 1920, 1080, 1920, 1080, {'type': 'key', 'keys': 'super+c'})",
      "assert (['xdotool', 'key', '--clearmodifiers', '--', 'Super_L+c'], None) in calls",
      "calls.clear()",
      "ns['run_x11']({'DISPLAY': ':0'}, 1920, 1080, 1920, 1080, {'type': 'type', 'text': 'a\\tb\\nc'})",
      "assert (['xdotool', 'key', '--clearmodifiers', 'Tab'], None) in calls",
      "assert (['xdotool', 'key', '--clearmodifiers', 'Return'], None) in calls",
      // Verify ydotoold socket failure returns actionable systemctl hint
      "failed = []",
      "ns['fail'] = lambda e, h='': (_ for _ in ()).throw(RuntimeError(e + '|' + h))",
      "ns['W'] = lambda b: b if b == 'ydotool' else None",
      "ns['det_x11'] = lambda e, u: (None, None)",
      "ns['S'] = types.SimpleNamespace(run=lambda *a, **kw: types.SimpleNamespace(returncode=1, stdout='', stderr='ydotool: failed to connect to ydotoold socket'))",
      "try:",
      "    ns['run_wl']({'WAYLAND_DISPLAY': 'wayland-1'}, 1280, 720, 1280, 720, {'type': 'click', 'x': 10, 'y': 10})",
      "    raise AssertionError('expected fail')",
      "except RuntimeError as ex:",
      "    assert 'systemctl --user enable --now ydotool' in str(ex), str(ex)",
      "print('OK')",
    ].join("\n");
    const out = execFileSync("python3", ["-c", harness, CUA_PROGRAM_PY], { encoding: "utf8" });
    expect(out.trim()).toBe("OK");
  });
});
