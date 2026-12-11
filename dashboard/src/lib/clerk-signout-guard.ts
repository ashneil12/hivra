import { isClerkAuthServerActionPath } from "@/lib/emergency-mitigation";

type BeforeSetActiveFn = (intent?: string) => Promise<void> | void;

interface ClerkWindow extends Window {
  __internal_onBeforeSetActive?: BeforeSetActiveFn;
  __hivraClerkSignOutGuardInstalled?: boolean;
}

const DEFAULT_BEFORE_SET_ACTIVE_TIMEOUT_MS = 1_500;

function shouldSkipBeforeSetActive(intent: string | undefined, win: ClerkWindow): boolean {
  // Clerk JS 6.8.0 signOut() invokes window.__internal_onBeforeSetActive() with
  // zero arguments (intent === undefined), bypassing @clerk/nextjs's own
  // `intent === "sign-out"` skip check. Skip both explicitly-tagged sign-out
  // and no-arg calls, and skip any route where proxy.ts disables Server Actions
  // (e.g. /dashboard/*), because invalidateCacheAction() returns 405 and
  // @clerk/nextjs wraps it in a Promise without a .catch() that hangs forever.
  if (intent === undefined || intent === "sign-out") {
    return true;
  }
  const pathname = win.location?.pathname;
  if (typeof pathname === "string" && pathname.length > 0 && !isClerkAuthServerActionPath(pathname)) {
    return true;
  }
  return false;
}

function wrapBeforeSetActive(
  fn: BeforeSetActiveFn | undefined,
  win: ClerkWindow,
  timeoutMs: number,
): BeforeSetActiveFn | undefined {
  if (typeof fn !== "function") return fn;
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BEFORE_SET_ACTIVE_TIMEOUT_MS;
  return (intent?: string) => {
    if (shouldSkipBeforeSetActive(intent, win)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, safeTimeoutMs);
      try {
        Promise.resolve(fn(intent)).then(done, done);
      } catch {
        done();
      }
    });
  };
}

export function installClerkSignOutGuard(
  targetWindow?: Window,
  timeoutMs = DEFAULT_BEFORE_SET_ACTIVE_TIMEOUT_MS,
): void {
  const win = (targetWindow ?? (typeof window !== "undefined" ? window : undefined)) as ClerkWindow | undefined;
  if (!win || win.__hivraClerkSignOutGuardInstalled) return;

  let current = wrapBeforeSetActive(win.__internal_onBeforeSetActive, win, timeoutMs);

  try {
    Object.defineProperty(win, "__internal_onBeforeSetActive", {
      configurable: true,
      enumerable: true,
      get() {
        return current;
      },
      set(next: BeforeSetActiveFn | undefined) {
        current = wrapBeforeSetActive(next, win, timeoutMs);
      },
    });
    win.__hivraClerkSignOutGuardInstalled = true;
  } catch {
    if (current) {
      try {
        win.__internal_onBeforeSetActive = current;
      } catch {
        // Non-writable property; leave as-is rather than crashing render.
      }
    }
  }
}
