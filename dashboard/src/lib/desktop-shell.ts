/**
 * Desktop app signals.
 *
 * A Hivra desktop app loads the dashboard in its own web views, and two
 * signals answer two different questions about the page:
 *
 * - Is this page in one of the app's web views? Each one adds a user-agent
 *   product token: `HivraMac/<version>` on the macOS alpha,
 *   `HivraDesktop/<version>` on later shells. That includes windows with no
 *   native navigation around them, such as the macOS alpha's detached
 *   surfaces and pop-ups. What holds for the whole app (analytics consent is
 *   never assumed, Home never resumes on its own) follows this: isDesktopApp.
 * - Does the app draw its own navigation around this view? Only then does the
 *   app inject `window.__HIVRA_NATIVE_WORKSPACE__` at document start, in the
 *   main frame of its trusted origin, and only then does the page leave its
 *   own chrome out: isDesktopShell and html[data-shell="desktop"]. A window
 *   without native navigation keeps the web sidebar, or it could not reach
 *   another page, Settings or sign-out. A user agent alone never hides it.
 *
 * Both are presentation only. A page script can forge either, so nothing may
 * use them for trust, auth or metadata. The message-handler bridge in
 * native-workspace.ts stays the only gate for data sent to the app.
 */

import { safeInternalPath } from "./safe-internal-path";

export const DESKTOP_SHELL_ATTRIBUTE = "data-shell" as const;
export const DESKTOP_SHELL_VALUE = "desktop" as const;

/** A whole product token, so "NotHivraMac/1.0" is not a desktop app. */
const DESKTOP_USER_AGENT = /(?:^|\s)Hivra(?:Mac|Desktop)\//;

/** Whether a User-Agent string carries a Hivra desktop app product token. Presentation only. */
export function isDesktopAppUserAgent(userAgent: unknown): boolean {
  return typeof userAgent === "string" && DESKTOP_USER_AGENT.test(userAgent);
}

type DesktopHost = {
  __HIVRA_NATIVE_WORKSPACE__?: unknown;
  navigator?: { userAgent?: unknown };
};

/** Whether the app wraps this view in its own navigation. Presentation only. */
export function detectDesktopShell(host: DesktopHost): boolean {
  // Any marker object counts: a later bridge version still wraps the view.
  const marker = host.__HIVRA_NATIVE_WORKSPACE__;
  return typeof marker === "object" && marker !== null;
}

/** Whether this page is in any of a desktop app's web views. Presentation only. */
export function detectDesktopApp(host: DesktopHost): boolean {
  if (detectDesktopShell(host)) return true;
  return isDesktopAppUserAgent(host.navigator?.userAgent);
}

function detectInWindow(detect: (host: DesktopHost) => boolean): boolean {
  if (typeof window === "undefined") return false;
  try {
    return detect(window as unknown as DesktopHost);
  } catch {
    return false;
  }
}

/** Client helper, with the same answer as the pre-paint script below. */
export function isDesktopShell(): boolean {
  return detectInWindow(detectDesktopShell);
}

/** Client helper: any window of a desktop app, with or without native navigation. */
export function isDesktopApp(): boolean {
  return detectInWindow(detectDesktopApp);
}

/**
 * Same-origin route prefixes that belong inside the desktop app shell.
 * Kept aligned with `HivraWebContentPolicy.desktopAppRoutePrefixes` (HivraMac)
 * and `DESKTOP_APP_ROUTE_PREFIXES` (HivraDesktop).
 */
export const DESKTOP_APP_ROUTE_PREFIXES = [
  "/dashboard",
  "/desktop",
  "/sign-in",
  "/sign-up",
  "/login",
  "/auth",
  "/api",
  "/clerk-assets",
  "/get-started",
  "/checkout",
  "/wake",
  "/enroll",
  "/offline",
] as const;

/** Whether a safe internal path falls within the desktop app/auth/callback route allowlist. */
export function isDesktopAppRoutePath(path: string): boolean {
  if (typeof path !== "string") return false;
  const rawInputPathname = path.trim().split(/[?#]/, 1)[0];
  if (/%(?:2f|2e|5c|25)/i.test(rawInputPathname)) return false;
  const safe = safeInternalPath(path);
  if (!safe) return false;
  const rawPathname = safe.split(/[?#]/, 1)[0];
  if (/%(?:2f|2e|5c|25)/i.test(rawPathname)) return false;
  const pathname = rawPathname.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return DESKTOP_APP_ROUTE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Resolves the post-sign-out redirect target. Normal web browsers land on the
 * public homepage (`/`), while desktop app WebViews (`HivraMac` / `HivraDesktop`)
 * stay inside the auth/app route boundary (`/sign-in`, which triggers the native
 * Welcome screen) instead of falling through to the marketing site.
 */
export function resolveSignOutRedirectUrl(
  requestedUrl?: string | null,
  desktopApp: boolean = isDesktopApp(),
): string {
  const safe = safeInternalPath(requestedUrl);
  if (!desktopApp) {
    return safe ?? "/";
  }
  if (!safe || !isDesktopAppRoutePath(safe)) {
    return "/sign-in";
  }
  return safe;
}

/**
 * Resolves the brand logo home link on `/sign-in` and `/sign-up`.
 * Self-host local auth and desktop app WebViews suppress the `/` marketing link.
 */
export function resolveAuthHomeHref(isLocalAuth: boolean, userAgent: unknown): string | undefined {
  return isLocalAuth || isDesktopAppUserAgent(userAgent) ? undefined : "/";
}

/**
 * Runs from the root layout's <head>, before the body is parsed, so CSS can
 * hide web chrome on first paint instead of after hydration. It must stay
 * inline and synchronous: a deferred script paints the chrome first, and the
 * server cannot see the injected marker. Keep it in step with
 * detectDesktopShell; desktop-shell.test.ts runs both against the same cases.
 */
export const DESKTOP_SHELL_BOOTSTRAP = `(function(){try{var m=window.__HIVRA_NATIVE_WORKSPACE__;`
  + `if(typeof m==="object"&&m!==null)`
  + `document.documentElement.setAttribute(${JSON.stringify(DESKTOP_SHELL_ATTRIBUTE)},${JSON.stringify(DESKTOP_SHELL_VALUE)})`
  + `}catch(e){}})();`;
