import { execFileSync } from "node:child_process";

import { shellQuoteArg } from "../compute-bridge";
import {
  buildGuestPythonArgv,
  CUA_JSON_PREFIX,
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

  it("chunks and compresses Python guest program under Proxmox/gVisor 16KB total limits and 4KB per-arg bridge limits, compiles cleanly, and executes batched waits", () => {
    const argv = buildGuestPythonArgv(CUA_PROGRAM_PY, {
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
});
