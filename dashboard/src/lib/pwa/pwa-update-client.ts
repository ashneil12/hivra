import { isStandalonePwa } from "@/lib/pwa/web-push-client";

export const PWA_VERSION_ENDPOINT = "/api/pwa/version";
export const PWA_UPDATE_RELOAD_GUARD_KEY = "hivra.pwa.reloadedBuildId";
export const PWA_UPDATE_MIN_CHECK_INTERVAL_MS = 60_000;
export const PWA_UPDATE_POLL_INTERVAL_MS = 5 * 60_000;
export const PWA_UPDATE_RESUME_HIDDEN_MS = 10_000;
export const PWA_INITIAL_CHECK_DELAY_MS = 5_000;

const NON_TEXT_INPUT_TYPES = new Set(["button", "submit", "reset", "checkbox", "radio"]);
const FULLSCREEN_TUI_PATTERN = /^\/dashboard\/instances\/[^/]+\/tui(?:\/|$)/;
const REMOTE_DESKTOP_PATTERN = /\/remote-desktop(?:\/|$)/;

export const pwaUpdateRuntime = {
  reload(): void {
    window.location.reload();
  },
};

export async function fetchServerAppBuildId(
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const response = await fetchImpl(PWA_VERSION_ENDPOINT, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as { buildId?: unknown } | null;
    if (!payload || typeof payload.buildId !== "string") {
      return null;
    }
    const trimmed = payload.buildId.trim();
    if (!trimmed || trimmed === "dev") {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export function isUserEditingOrInModal(doc: Document = document): boolean {
  const active = doc.activeElement;
  if (active && active instanceof HTMLElement) {
    const tag = active.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT" || active.isContentEditable) {
      return true;
    }
    if (tag === "INPUT") {
      const inputType = ((active as HTMLInputElement).type || "text").toLowerCase();
      if (!NON_TEXT_INPUT_TYPES.has(inputType)) {
        return true;
      }
    }
  }

  const textareas = doc.querySelectorAll("textarea");
  for (const el of textareas) {
    if (el.value.trim().length > 0) {
      return true;
    }
  }

  return Boolean(doc.querySelector('[role="dialog"][aria-modal="true"], dialog[open]'));
}

export function isInteractiveFullscreenRoute(pathname: string): boolean {
  return FULLSCREEN_TUI_PATTERN.test(pathname) || REMOTE_DESKTOP_PATTERN.test(pathname);
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function readReloadedBuildId(storage: Storage | null = getDefaultStorage()): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(PWA_UPDATE_RELOAD_GUARD_KEY);
  } catch {
    return null;
  }
}

export function markBuildReloadAttempted(
  targetBuildId: string,
  storage: Storage | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(PWA_UPDATE_RELOAD_GUARD_KEY, targetBuildId);
  } catch {
    // Ignore storage errors in private browsing.
  }
}

export function clearBuildReloadAttempted(
  storage: Storage | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(PWA_UPDATE_RELOAD_GUARD_KEY);
  } catch {
    // Ignore storage errors in private browsing.
  }
}

export interface AutoReloadSafetyParams {
  targetBuildId: string;
  standalone?: boolean;
  pathname?: string;
  doc?: Document;
  nav?: Navigator;
  storage?: Storage | null;
}

export function isSafeToAutoReload({
  targetBuildId,
  standalone = isStandalonePwa(),
  pathname = typeof window !== "undefined" ? window.location.pathname : "",
  doc = document,
  nav = navigator,
  storage = getDefaultStorage(),
}: AutoReloadSafetyParams): boolean {
  if (!standalone) return false;
  if (doc.visibilityState !== "visible") return false;
  if (nav.onLine === false) return false;
  if (isInteractiveFullscreenRoute(pathname)) return false;
  if (isUserEditingOrInModal(doc)) return false;
  if (readReloadedBuildId(storage) === targetBuildId) return false;
  return true;
}
