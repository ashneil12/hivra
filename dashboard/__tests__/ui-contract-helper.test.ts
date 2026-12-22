/** @jest-environment node */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import {
  DEFAULT_FLAG_MATRIX,
  UI_CONTRACT_VIEWPORTS,
  attachUiContractObservers,
  checkVideoLeadingFrames,
  evaluateFrameLumaStdDevs,
  evaluateUiContractSnapshot,
  rectsOverlap,
  withFlagMatrix,
} from "../e2e/helpers/ui-contract";

describe("shared Playwright UI contract helpers (L3)", () => {
  it("defines 1440px desktop and 390px mobile contract viewports", () => {
    expect(UI_CONTRACT_VIEWPORTS.desktop).toMatchObject({ width: 1440, enforceTapTargets: false });
    expect(UI_CONTRACT_VIEWPORTS.mobile).toMatchObject({ width: 390, enforceTapTargets: true });
  });

  it("flags horizontal overflow, <44px mobile tap targets, cookie-banner overlap, and forbidden terms", () => {
    const violations = evaluateUiContractSnapshot(
      {
        viewportName: "mobile",
        scrollWidth: 420,
        clientWidth: 390,
        bodyText: "Powered by gVisor and Web Craft Studio on 8B-12B models",
        undersizedTapTargets: [{ selector: "button", label: "Close", width: 32, height: 32 }],
        cookieBannerRect: { x: 0, y: 760, width: 390, height: 84 },
        primaryInteractiveRects: [
          { label: "Start Sandbox", rect: { x: 20, y: 780, width: 180, height: 48 } },
        ],
      },
      { enforceTapTargets: true }
    );

    const kinds = violations.map((v) => v.kind);
    expect(kinds).toContain("horizontal-overflow");
    expect(kinds).toContain("tap-target-too-small");
    expect(kinds).toContain("cookie-banner-overlap");
    expect(kinds).toContain("forbidden-public-term");
  });

  it("passes cleanly when layout, tap targets, cookie banner, and copy satisfy the contract", () => {
    const violations = evaluateUiContractSnapshot(
      {
        viewportName: "mobile",
        scrollWidth: 390,
        clientWidth: 390,
        bodyText: "Hivra Design and isolated cloud sandboxes",
        undersizedTapTargets: [],
        cookieBannerRect: { x: 0, y: 760, width: 390, height: 84 },
        primaryInteractiveRects: [
          { label: "Start Sandbox", rect: { x: 20, y: 600, width: 180, height: 48 } },
        ],
      },
      { enforceTapTargets: true }
    );
    expect(violations).toEqual([]);
    expect(
      rectsOverlap(
        { x: 0, y: 760, width: 390, height: 84 },
        { x: 20, y: 600, width: 180, height: 48 }
      )
    ).toBe(false);
  });

  it("rejects any blank leading video frame and accepts visible leading frames", () => {
    expect(evaluateFrameLumaStdDevs([0, 0.1, 0.5])).toHaveLength(1);
    expect(evaluateFrameLumaStdDevs([0, 24.2, 32.8])).toHaveLength(1);
    expect(evaluateFrameLumaStdDevs([])).toHaveLength(1);
    expect(evaluateFrameLumaStdDevs([18.0, 24.2, 32.8])).toEqual([]);
    const missing = checkVideoLeadingFrames("nonexistent-ui-contract-proof.webm");
    expect(missing).toHaveLength(1);
    expect(missing[0].kind).toBe("blank-leading-video-frame");
  });

  it("returns a blank-leading-video-frame violation instead of throwing on a corrupt/0-byte video", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-contract-video-"));
    const emptyVideoPath = path.join(tmpDir, "empty.webm");
    fs.writeFileSync(emptyVideoPath, Buffer.alloc(0));
    try {
      const violations = checkVideoLeadingFrames(emptyVideoPath);
      expect(violations).toHaveLength(1);
      expect(violations[0].kind).toBe("blank-leading-video-frame");
      expect(violations[0].detail).toContain(emptyVideoPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("captures pageerror, console error, and HTTP >=500 violations and supports reset and detach", () => {
    const emitter = new EventEmitter();
    const observer = attachUiContractObservers(emitter as unknown as Page);

    emitter.emit("pageerror", new Error("Unhandled rejection"));
    emitter.emit("console", { type: () => "log", text: () => "harmless log" });
    emitter.emit("console", { type: () => "warning", text: () => "harmless warning" });
    emitter.emit("console", { type: () => "error", text: () => "Console explosion" });
    emitter.emit("response", { status: () => 200, url: () => "https://canary.hermesos.cloud/" });
    emitter.emit("response", { status: () => 404, url: () => "https://canary.hermesos.cloud/missing" });
    emitter.emit("response", { status: () => 502, url: () => "https://canary.hermesos.cloud/api/health" });

    const firstPass = observer.getViolations();
    expect(firstPass).toEqual([
      { kind: "page-error", detail: "Unhandled rejection" },
      { kind: "console-error", detail: "Console explosion" },
      { kind: "http-5xx", detail: "HTTP 502 from https://canary.hermesos.cloud/api/health" },
    ]);

    observer.reset();
    expect(observer.getViolations()).toEqual([]);

    observer.detach();
    emitter.emit("pageerror", new Error("Ignored after detach"));
    emitter.emit("console", { type: () => "error", text: () => "Ignored console error" });
    emitter.emit("response", { status: () => 500, url: () => "https://canary.hermesos.cloud/api/fail" });
    expect(observer.getViolations()).toEqual([]);
  });

  it("iterates all 4 HIVRA_CARD_TRIAL x HIVRA_AUTH_MODE permutations and restores env", async () => {
    const prevTrial = process.env.HIVRA_CARD_TRIAL;
    const prevAuth = process.env.HIVRA_AUTH_MODE;
    process.env.HIVRA_CARD_TRIAL = "sentinel-trial";
    process.env.HIVRA_AUTH_MODE = "sentinel-auth";

    const seen: string[] = [];
    try {
      await withFlagMatrix((entry) => {
        expect(process.env.HIVRA_CARD_TRIAL).toBe(entry.cardTrial);
        expect(process.env.HIVRA_AUTH_MODE).toBe(entry.authMode);
        seen.push(`${entry.cardTrial}:${entry.authMode}`);
      });

      expect(DEFAULT_FLAG_MATRIX).toHaveLength(4);
      expect(seen).toEqual(["on:clerk", "on:local", "off:clerk", "off:local"]);
      expect(process.env.HIVRA_CARD_TRIAL).toBe("sentinel-trial");
      expect(process.env.HIVRA_AUTH_MODE).toBe("sentinel-auth");
    } finally {
      if (prevTrial === undefined) delete process.env.HIVRA_CARD_TRIAL;
      else process.env.HIVRA_CARD_TRIAL = prevTrial;
      if (prevAuth === undefined) delete process.env.HIVRA_AUTH_MODE;
      else process.env.HIVRA_AUTH_MODE = prevAuth;
    }
  });
});
