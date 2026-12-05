/** @jest-environment jsdom */
import fs from "fs";
import path from "path";
import { isNewerAppBuild, resolveAppBuildId } from "../app-build";
import {
  clearBuildReloadAttempted,
  fetchServerAppBuildId,
  isInteractiveFullscreenRoute,
  isSafeToAutoReload,
  isUserEditingOrInModal,
  markBuildReloadAttempted,
  PWA_VERSION_ENDPOINT,
  readReloadedBuildId,
} from "../pwa-update-client";

describe("app-build helpers", () => {
  it("resolves NEXT_PUBLIC_APP_BUILD_ID and falls back to NEXT_PUBLIC_BUILD_GENERATED_AT", () => {
    expect(resolveAppBuildId({ NEXT_PUBLIC_APP_BUILD_ID: "  dpl_123  " })).toBe("dpl_123");
    expect(resolveAppBuildId({ NEXT_PUBLIC_BUILD_GENERATED_AT: "2026-12-05T05:00:00Z" })).toBe(
      "2026-12-05T05:00:00Z",
    );
    expect(resolveAppBuildId({ NEXT_PUBLIC_APP_BUILD_ID: "dev" })).toBeNull();
    expect(resolveAppBuildId({})).toBeNull();
  });

  it("detects newer builds only when both sides are present and differ", () => {
    expect(isNewerAppBuild("b1", "b2")).toBe(true);
    expect(isNewerAppBuild("b1", "b1")).toBe(false);
    expect(isNewerAppBuild(null, "b2")).toBe(false);
    expect(isNewerAppBuild("b1", null)).toBe(false);
  });

  it("reads literal process.env.NEXT_PUBLIC_APP_BUILD_ID for Next.js compile-time inlining", () => {
    const original = process.env.NEXT_PUBLIC_APP_BUILD_ID;
    process.env.NEXT_PUBLIC_APP_BUILD_ID = "dpl_inline_test";
    try {
      expect(resolveAppBuildId()).toBe("dpl_inline_test");
    } finally {
      if (original === undefined) delete process.env.NEXT_PUBLIC_APP_BUILD_ID;
      else process.env.NEXT_PUBLIC_APP_BUILD_ID = original;
    }

    const source = fs.readFileSync(path.join(__dirname, "..", "app-build.ts"), "utf8");
    expect(source).toContain("process.env.NEXT_PUBLIC_APP_BUILD_ID");
  });
});

describe("pwa-update-client", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    window.sessionStorage.clear();
  });

  it("fetches server buildId cleanly and ignores invalid/non-ok/dev responses", async () => {
    const okFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ buildId: " dpl_next " }),
    })) as unknown as typeof fetch;

    await expect(fetchServerAppBuildId(okFetch)).resolves.toBe("dpl_next");
    expect(okFetch).toHaveBeenCalledWith(PWA_VERSION_ENDPOINT, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
    });

    const badStatusFetch = jest.fn(async () => ({ ok: false })) as unknown as typeof fetch;
    await expect(fetchServerAppBuildId(badStatusFetch)).resolves.toBeNull();

    const missingFieldFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: {} }),
    })) as unknown as typeof fetch;
    await expect(fetchServerAppBuildId(missingFieldFetch)).resolves.toBeNull();

    const devFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ buildId: "dev" }),
    })) as unknown as typeof fetch;
    await expect(fetchServerAppBuildId(devFetch)).resolves.toBeNull();

    const throwingFetch = jest.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await expect(fetchServerAppBuildId(throwingFetch)).resolves.toBeNull();
  });

  it("identifies interactive fullscreen routes", () => {
    expect(isInteractiveFullscreenRoute("/dashboard/instances/abc/tui")).toBe(true);
    expect(isInteractiveFullscreenRoute("/dashboard/instances/abc/tui/pane")).toBe(true);
    expect(isInteractiveFullscreenRoute("/dashboard/computer/123/remote-desktop")).toBe(true);
    expect(isInteractiveFullscreenRoute("/dashboard")).toBe(false);
    expect(isInteractiveFullscreenRoute("/dashboard/agents")).toBe(false);
  });

  it("guards auto-reload on standalone, visibility, online, draft, modal, fullscreen, and reload loop", () => {
    const base = {
      targetBuildId: "build-2",
      standalone: true,
      pathname: "/dashboard",
      doc: document,
      nav: { onLine: true } as Navigator,
      storage: window.sessionStorage,
    };

    expect(isSafeToAutoReload(base)).toBe(true);
    expect(isSafeToAutoReload({ ...base, standalone: false })).toBe(false);
    expect(isSafeToAutoReload({ ...base, nav: { onLine: false } as Navigator })).toBe(false);
    expect(isSafeToAutoReload({ ...base, pathname: "/dashboard/instances/x/tui" })).toBe(false);
    expect(isSafeToAutoReload({ ...base, pathname: "/dashboard/computer/x/remote-desktop" })).toBe(false);

    // Hidden document blocks auto-reload
    const hiddenDoc = {
      ...document,
      visibilityState: "hidden",
      activeElement: null,
      querySelectorAll: () => [],
      querySelector: () => null,
    } as unknown as Document;
    expect(isSafeToAutoReload({ ...base, doc: hiddenDoc })).toBe(false);

    // Focused input blocks auto-reload
    const input = document.createElement("input");
    input.type = "text";
    document.body.appendChild(input);
    input.focus();
    expect(isUserEditingOrInModal(document)).toBe(true);
    expect(isSafeToAutoReload(base)).toBe(false);
    input.remove();

    // Unsent textarea draft blocks auto-reload even when blurred
    const textarea = document.createElement("textarea");
    textarea.value = "unsent message";
    document.body.appendChild(textarea);
    expect(isSafeToAutoReload(base)).toBe(false);
    textarea.remove();

    // Open modal dialog blocks auto-reload
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    expect(isSafeToAutoReload(base)).toBe(false);
    dialog.remove();

    // Reload loop guard blocks repeating same targetBuildId
    markBuildReloadAttempted("build-2", window.sessionStorage);
    expect(readReloadedBuildId(window.sessionStorage)).toBe("build-2");
    expect(isSafeToAutoReload(base)).toBe(false);

    clearBuildReloadAttempted(window.sessionStorage);
    expect(readReloadedBuildId(window.sessionStorage)).toBeNull();
    expect(isSafeToAutoReload(base)).toBe(true);
  });
});
