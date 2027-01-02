/** @jest-environment jsdom */
import {
  DESKTOP_SHELL_ATTRIBUTE,
  DESKTOP_SHELL_BOOTSTRAP,
  DESKTOP_SHELL_VALUE,
  detectDesktopApp,
  detectDesktopShell,
  isDesktopApp,
  isDesktopAppRoutePath,
  isDesktopShell,
  resolveAuthHomeHref,
  resolveSignOutRedirectUrl,
} from "../desktop-shell";

const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.80 Safari/537.36";

type Case = { name: string; userAgent: string; marker?: unknown; app: boolean; shell: boolean };

// One table for the helpers and the pre-paint script: they must never disagree.
// `app`: a web view the desktop app owns. `shell`: one it wraps in its own
// navigation, so the page leaves its web chrome out.
const CASES: Case[] = [
  { name: "a plain browser", userAgent: CHROME, app: false, shell: false },
  { name: "plain Safari", userAgent: SAFARI, app: false, shell: false },
  // The Mac alpha sends its token from every web view, including detached
  // surfaces and pop-ups that have no native navigation around them.
  { name: "the macOS alpha's user agent alone", userAgent: `${SAFARI} HivraMac/0.1`, app: true, shell: false },
  { name: "a later desktop shell's user agent alone", userAgent: `${CHROME} HivraDesktop/1.4.2`, app: true, shell: false },
  { name: "a desktop token at the start", userAgent: "HivraDesktop/2.0", app: true, shell: false },
  { name: "the macOS alpha's workspace view", userAgent: `${SAFARI} HivraMac/0.1`, marker: { version: 1 }, app: true, shell: true },
  { name: "the workspace marker alone", userAgent: SAFARI, marker: { version: 1 }, app: true, shell: true },
  { name: "a later marker version", userAgent: SAFARI, marker: { version: 2 }, app: true, shell: true },
  { name: "a token inside another product name", userAgent: `${CHROME} NotHivraMac/1.0`, app: false, shell: false },
  { name: "a longer product name", userAgent: `${CHROME} HivraMacintosh/1.0`, app: false, shell: false },
  { name: "the product name without a version", userAgent: `${CHROME} HivraDesktop`, app: false, shell: false },
  { name: "a marker that is not an object", userAgent: CHROME, marker: true, app: false, shell: false },
  { name: "a null marker", userAgent: CHROME, marker: null, app: false, shell: false },
];

type TestWindow = Window & { __HIVRA_NATIVE_WORKSPACE__?: unknown };

function setEnvironment({ userAgent, marker }: { userAgent: string; marker?: unknown }) {
  Object.defineProperty(window.navigator, "userAgent", { value: userAgent, configurable: true });
  const host = window as TestWindow;
  if (marker === undefined) delete host.__HIVRA_NATIVE_WORKSPACE__;
  else host.__HIVRA_NATIVE_WORKSPACE__ = marker;
}

function runBootstrap() {
  // The layout inlines this exact text into <head>; run it as the parser would.
  new Function(DESKTOP_SHELL_BOOTSTRAP)();
}

describe("desktop shell detection", () => {
  afterEach(() => {
    delete (window.navigator as unknown as Record<string, unknown>).userAgent;
    delete (window as TestWindow).__HIVRA_NATIVE_WORKSPACE__;
    document.documentElement.removeAttribute(DESKTOP_SHELL_ATTRIBUTE);
  });

  it.each(CASES)("$name → app: $app, shell: $shell (helpers and pre-paint script agree)", (testCase) => {
    setEnvironment(testCase);
    const host = { __HIVRA_NATIVE_WORKSPACE__: testCase.marker, navigator: { userAgent: testCase.userAgent } };

    expect(detectDesktopApp(host)).toBe(testCase.app);
    expect(isDesktopApp()).toBe(testCase.app);
    expect(detectDesktopShell(host)).toBe(testCase.shell);
    expect(isDesktopShell()).toBe(testCase.shell);

    runBootstrap();
    expect(document.documentElement.getAttribute(DESKTOP_SHELL_ATTRIBUTE))
      .toBe(testCase.shell ? DESKTOP_SHELL_VALUE : null);
  });

  it("leaves an ordinary browser's document untouched", () => {
    setEnvironment({ userAgent: CHROME });
    const before = document.documentElement.outerHTML;
    runBootstrap();
    expect(document.documentElement.outerHTML).toBe(before);
  });

  it("never throws, even when the browser hides its user agent or the marker throws", () => {
    Object.defineProperty(window.navigator, "userAgent", { value: undefined, configurable: true });
    expect(() => runBootstrap()).not.toThrow();
    expect(detectDesktopShell({ navigator: {} })).toBe(false);
    expect(detectDesktopShell({})).toBe(false);
    expect(detectDesktopApp({ navigator: {} })).toBe(false);
    expect(detectDesktopApp({})).toBe(false);

    Object.defineProperty(window, "__HIVRA_NATIVE_WORKSPACE__", {
      configurable: true,
      get() { throw new Error("hostile getter"); },
    });
    expect(() => runBootstrap()).not.toThrow();
    expect(isDesktopShell()).toBe(false);
    expect(isDesktopApp()).toBe(false);
    expect(document.documentElement.hasAttribute(DESKTOP_SHELL_ATTRIBUTE)).toBe(false);
  });

  it("stays a small, self-contained script with no dependency on the bundle", () => {
    expect(DESKTOP_SHELL_BOOTSTRAP.length).toBeLessThan(400);
    expect(DESKTOP_SHELL_BOOTSTRAP).not.toMatch(/require\(|import\s|__webpack|document\.cookie|fetch\(|postMessage/);
  });

  it("routes desktop sign-outs to /sign-in while preserving / for web browsers", () => {
    expect(resolveSignOutRedirectUrl("/", false)).toBe("/");
    expect(resolveSignOutRedirectUrl(undefined, false)).toBe("/");
    expect(resolveSignOutRedirectUrl("//evil.example/phish", false)).toBe("/");
    expect(resolveSignOutRedirectUrl("https://evil.example/", false)).toBe("/");

    expect(resolveSignOutRedirectUrl("/", true)).toBe("/sign-in");
    expect(resolveSignOutRedirectUrl("/?logged_out=1", true)).toBe("/sign-in");
    expect(resolveSignOutRedirectUrl("/pricing", true)).toBe("/sign-in");
    expect(resolveSignOutRedirectUrl("/setup", true)).toBe("/sign-in");
    expect(resolveSignOutRedirectUrl("//evil.example/phish", true)).toBe("/sign-in");
    expect(resolveSignOutRedirectUrl("/dashboard/billing", true)).toBe("/dashboard/billing");
    expect(resolveSignOutRedirectUrl("/sign-in?from=logout", true)).toBe("/sign-in?from=logout");
    expect(resolveSignOutRedirectUrl(undefined, true)).toBe("/sign-in");

    expect(isDesktopAppRoutePath("/dashboard")).toBe(true);
    expect(isDesktopAppRoutePath("/sign-in?x=1")).toBe(true);
    expect(isDesktopAppRoutePath("/")).toBe(false);
    expect(isDesktopAppRoutePath("/pricing")).toBe(false);
    expect(isDesktopAppRoutePath("/setup")).toBe(false);
    expect(isDesktopAppRoutePath("//evil.example/dashboard")).toBe(false);
    expect(isDesktopAppRoutePath("/dashboard/%2f..%2fpricing")).toBe(false);
    expect(isDesktopAppRoutePath("/dashboard/%252e%252e/pricing")).toBe(false);
    expect(isDesktopAppRoutePath("/dashboard/%2e%2e/pricing")).toBe(false);
    expect(isDesktopAppRoutePath("/dashboard/%2e/settings")).toBe(false);
    expect(isDesktopAppRoutePath("/dashboard/%5cpricing")).toBe(false);
    expect(resolveSignOutRedirectUrl("/dashboard/%2f..%2fpricing", true)).toBe("/sign-in");
    expect(resolveSignOutRedirectUrl("/dashboard/%252e%252e/pricing", true)).toBe("/sign-in");

    setEnvironment({ userAgent: `${SAFARI} HivraMac/0.3.0` });
    expect(resolveSignOutRedirectUrl("/")).toBe("/sign-in");

    setEnvironment({ userAgent: `${CHROME} HivraDesktop/0.3.0` });
    expect(resolveSignOutRedirectUrl("/")).toBe("/sign-in");

    setEnvironment({ userAgent: CHROME });
    expect(resolveSignOutRedirectUrl("/")).toBe("/");
  });

  it("suppresses the auth shell home link in local mode and desktop WebViews", () => {
    expect(resolveAuthHomeHref(false, CHROME)).toBe("/");
    expect(resolveAuthHomeHref(false, `${SAFARI} HivraMac/0.3.0`)).toBeUndefined();
    expect(resolveAuthHomeHref(false, `${CHROME} HivraDesktop/0.3.0`)).toBeUndefined();
    expect(resolveAuthHomeHref(true, CHROME)).toBeUndefined();
  });
});
