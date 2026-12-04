import { execFileSync } from "node:child_process";

import {
  buildGuestPythonArgv,
  CUA_ACTION_PY,
  CUA_CAPTURE_PY,
  CUA_JSON_PREFIX,
  normalizeSafeKeyCombo,
  parseCuaGuestJson,
  parseDesktopAction,
  parseSafeOpenUrl,
} from "../computer-use-program";

describe("lite-agents visual computer-use program", () => {
  it("validates desktop actions and rejects unsafe coordinates, URLs, and key combos", () => {
    expect(parseDesktopAction({ type: "click", x: 640.4, y: 360.6 })).toEqual({
      ok: true,
      action: { type: "click", x: 640, y: 361 },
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

  it("chunks Python guest scripts and large payloads so every argv item stays under the 4096-byte local-bridge limit and compiles cleanly", () => {
    for (const script of [CUA_CAPTURE_PY, CUA_ACTION_PY]) {
      const argv = buildGuestPythonArgv(script, {
        action: { type: "type", text: "é".repeat(1000) },
      });
      expect(argv[0]).toBe("python3");
      for (const arg of argv) {
        expect(Buffer.byteLength(arg, "utf8")).toBeLessThanOrEqual(3900);
      }
      execFileSync(
        "python3",
        ["-c", 'import sys; compile(sys.argv[1], "cua.py", "exec")', script],
        { encoding: "utf8" },
      );
    }

    const waitArgv = buildGuestPythonArgv(CUA_ACTION_PY, { action: { type: "wait", ms: 100 } });
    const stdout = execFileSync(waitArgv[0], waitArgv.slice(1), { encoding: "utf8" });
    const parsed = parseCuaGuestJson(stdout);
    expect(parsed).toMatchObject({ ok: true, action: "wait" });
  });

  it("extracts the last prefixed JSON envelope even when stdout contains stray warnings", () => {
    const raw = `warning: display probe noise\n${CUA_JSON_PREFIX}{"ok":true,"display":"x11::99"}\n`;
    expect(parseCuaGuestJson(raw)).toEqual({ ok: true, display: "x11::99" });
    expect(parseCuaGuestJson("no marker here")).toBeNull();
  });
});
