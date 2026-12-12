'use client';

import { Bell, Download, MoreVertical, RefreshCw, Share2, Wifi, WifiOff, X } from "lucide-react";
import { useEffect, useState } from "react";

import { usePwaAppUpdate } from "@/components/pwa/usePwaAppUpdate";
import {
  isAndroidMobile,
  isIosDevice,
  isStandalonePwa,
  triggerHaptic,
  useWebPushNotifications,
} from "@/lib/pwa/web-push-client";

interface PwaAppExperienceProps {
  attentionCount: number;
  /** Hide the floating install/push nudge on chat, modal, keyboard, or Applications routes. */
  suppressNudge?: boolean;
  /** Leave Back and the workspace controls available while an update is pending. */
  reserveWorkspaceBar?: boolean;
}

type BeforeInstallPromptEventLike = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

type InstallGuidePlatform = "ios" | "android" | null;

const NUDGE_DISMISS_KEY = "hivra.pwa.nudge.dismissedUntil";
const NUDGE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

function isNudgeDismissed(): boolean {
  try {
    const raw = window.localStorage.getItem(NUDGE_DISMISS_KEY);
    if (!raw) return false;
    return Number(raw) > Date.now();
  } catch {
    return false;
  }
}

function dismissNudgeForWeek(): void {
  try {
    window.localStorage.setItem(NUDGE_DISMISS_KEY, String(Date.now() + NUDGE_COOLDOWN_MS));
  } catch {
    // Ignore storage errors in private browsing.
  }
}

export function PwaAppExperience({
  attentionCount,
  suppressNudge = false,
  reserveWorkspaceBar = false,
}: PwaAppExperienceProps) {
  const [offlineState, setOfflineState] = useState<"online" | "offline" | "reconnected">("online");
  const { hasPendingUpdate, setWaitingWorker, markControllerChanged, applyUpdate } =
    usePwaAppUpdate();
  const [deferredInstall, setDeferredInstall] = useState<BeforeInstallPromptEventLike | null>(null);
  const [nudgeDismissed, setNudgeDismissed] = useState(true);
  const [cookieBannerVisible, setCookieBannerVisible] = useState(false);
  const [installGuide, setInstallGuide] = useState<InstallGuidePlatform>(null);
  const [isMobileStandalone, setIsMobileStandalone] = useState(false);
  const [isMobileIos, setIsMobileIos] = useState(false);
  const [isMobileAndroid, setIsMobileAndroid] = useState(false);

  const push = useWebPushNotifications();

  // 1. Sync home-screen icon badge with pending approvals / attention count.
  useEffect(() => {
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (typeof nav.setAppBadge !== "function") return;
    if (attentionCount > 0) {
      void nav.setAppBadge(attentionCount).catch(() => undefined);
    } else if (typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => undefined);
    }
  }, [attentionCount]);

  // 2. Track online/offline state for subtle native connectivity pill.
  useEffect(() => {
    let timer: number | undefined;
    const onOffline = () => {
      window.clearTimeout(timer);
      setOfflineState("offline");
    };
    const onOnline = () => {
      setOfflineState("reconnected");
      timer = window.setTimeout(() => setOfflineState("online"), 2800);
    };
    if (!navigator.onLine) {
      setOfflineState("offline");
    }
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);



  // 3. Detect waiting or newly activated service worker updates.
  useEffect(() => {
    if (!("serviceWorker" in navigator) || !navigator.serviceWorker) return;
    let active = true;
    const sw = navigator.serviceWorker;
    const hadController = Boolean(sw.controller);

    const onControllerChange = () => {
      if (!active || !hadController) return;
      markControllerChanged();
    };

    if (typeof sw.addEventListener === "function") {
      sw.addEventListener("controllerchange", onControllerChange);
    }

    let trackedReg: ServiceWorkerRegistration | null = null;
    const installingCleanups: Array<() => void> = [];
    const onUpdateFound = () => {
      if (!active || !trackedReg) return;
      const installing = trackedReg.installing;
      if (!installing) return;
      const onStateChange = () => {
        if (!active) return;
        if (installing.state === "installed" && sw.controller) {
          setWaitingWorker(installing);
        }
      };
      installing.addEventListener("statechange", onStateChange);
      installingCleanups.push(() => installing.removeEventListener("statechange", onStateChange));
    };

    if (typeof sw.getRegistration === "function") {
      void sw.getRegistration().then((reg) => {
        if (!active || !reg) return;
        trackedReg = reg;
        if (reg.waiting) setWaitingWorker(reg.waiting);
        reg.addEventListener("updatefound", onUpdateFound);
      });
    }

    return () => {
      active = false;
      if (trackedReg) trackedReg.removeEventListener("updatefound", onUpdateFound);
      while (installingCleanups.length > 0) installingCleanups.pop()?.();
      if (typeof sw.removeEventListener === "function") {
        sw.removeEventListener("controllerchange", onControllerChange);
      }
    };
  }, [markControllerChanged, setWaitingWorker]);

  // 4. Platform detection + beforeinstallprompt capture for mobile install nudge.
  useEffect(() => {
    setIsMobileStandalone(isStandalonePwa());
    setIsMobileIos(isIosDevice());
    setIsMobileAndroid(isAndroidMobile());
    setNudgeDismissed(isNudgeDismissed());

    const handleBeforeInstall = (event: Event) => {
      if (isStandalonePwa()) return;
      const e = event as BeforeInstallPromptEventLike;
      e.preventDefault();
      setDeferredInstall(e);
    };
    const handleInstalled = () => {
      setDeferredInstall(null);
      setIsMobileStandalone(true);
      setInstallGuide(null);
    };
    window.addEventListener("beforeinstallprompt", handleBeforeInstall as EventListener);
    window.addEventListener("appinstalled", handleInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall as EventListener);
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, []);

  // 5. Never stack above the cookie consent banner on first visit.
  useEffect(() => {
    const checkCookieBanner = () => {
      setCookieBannerVisible(Boolean(document.querySelector(".hivra-cookie-consent")));
    };
    checkCookieBanner();
    const observer = new MutationObserver(checkCookieBanner);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  // 6. Close install guide modal on Escape.
  useEffect(() => {
    if (!installGuide) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setInstallGuide(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [installGuide]);

  const handleApplyUpdate = () => {
    triggerHaptic("light");
    applyUpdate();
  };

  const handleInstallTap = async () => {
    triggerHaptic("light");
    if (deferredInstall) {
      try {
        await deferredInstall.prompt();
        await deferredInstall.userChoice;
      } catch {
        if (isMobileAndroid) setInstallGuide("android");
        else if (isMobileIos) setInstallGuide("ios");
      } finally {
        setDeferredInstall(null);
      }
      return;
    }
    if (isMobileIos) {
      setInstallGuide("ios");
    } else if (isMobileAndroid) {
      setInstallGuide("android");
    }
  };

  const handleDismissNudge = () => {
    triggerHaptic("light");
    dismissNudgeForWeek();
    setNudgeDismissed(true);
  };

  const canShowNudge = !suppressNudge && !cookieBannerVisible && !nudgeDismissed;
  const showInstallNudge =
    canShowNudge &&
    !isMobileStandalone &&
    (Boolean(deferredInstall) || isMobileIos || isMobileAndroid);
  const showPushNudge = canShowNudge && isMobileStandalone && push.status === "ready";

  return (
    <>
      {/* Floating connectivity or SW update pill */}
      {(offlineState !== "online" || hasPendingUpdate) && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed left-1/2 z-[85] max-w-[calc(100vw-24px)] -translate-x-1/2"
          style={{
            top: "calc(12px + env(safe-area-inset-top, 0px))",
            marginTop: reserveWorkspaceBar ? 44 : 0,
          }}
        >
          {offlineState !== "online" ? (
            <div className="mono pointer-events-auto inline-flex max-w-full items-center gap-2 truncate border border-[var(--etched-border)] bg-[var(--ink-black)] px-3.5 py-2 text-[11px] font-semibold text-[var(--vellum-bg)] shadow-lg">
              {offlineState === "offline" ? (
                <>
                  <WifiOff size={13} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">Offline · Reconnecting…</span>
                </>
              ) : (
                <>
                  <Wifi size={13} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">Back online</span>
                </>
              )}
            </div>
          ) : hasPendingUpdate ? (
            <button
              type="button"
              onClick={handleApplyUpdate}
              className="mono pointer-events-auto inline-flex max-w-full items-center gap-2 truncate border border-[var(--hivra-red)] bg-[var(--ink-black)] px-3.5 py-2 text-[11px] font-semibold text-[var(--vellum-bg)] shadow-lg"
            >
              <RefreshCw size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">Update ready · Tap to refresh</span>
            </button>
          ) : null}
        </div>
      )}

      {/* Mobile-only compact install / push nudge above the bottom tab bar */}
      {(showInstallNudge || showPushNudge) && (
        <div
          data-testid="pwa-mobile-nudge"
          className="fixed z-[75] md:hidden"
          style={{
            left: "max(12px, env(safe-area-inset-left, 0px))",
            right: "max(12px, env(safe-area-inset-right, 0px))",
            bottom: "calc(74px + env(safe-area-inset-bottom, 0px))",
          }}
        >
          <div
            className="flex items-center gap-2.5 border border-[var(--etched-border)] px-3 py-2 shadow-lg"
            style={{
              background: "color-mix(in srgb, var(--bg-surface) 94%, transparent)",
              WebkitBackdropFilter: "blur(18px) saturate(180%)",
              backdropFilter: "blur(18px) saturate(180%)",
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/brand/hivra-icon-192.png"
              alt=""
              width={36}
              height={36}
              aria-hidden="true"
              className="h-9 w-9 shrink-0 border border-[var(--etched-border)] object-cover"
            />
            <div className="min-w-0 flex-1">
              <p className="m-0 truncate text-[13px] font-semibold leading-tight text-[var(--ink-black)]">
                {showPushNudge ? "Turn on push alerts" : "Install Hivra app"}
              </p>
              <p className="m-0 mt-0.5 truncate text-[11px] leading-tight text-[var(--text-secondary)]">
                {showPushNudge
                  ? "Know when an agent is ready or needs OK."
                  : "Full-screen app + lock-screen alerts."}
              </p>
            </div>
            <button
              type="button"
              disabled={showPushNudge && push.busy}
              onClick={() => {
                if (showPushNudge) {
                  void push.subscribe();
                } else {
                  void handleInstallTap();
                }
              }}
              className="mono inline-flex min-h-[38px] shrink-0 items-center gap-1.5 border border-[var(--hivra-red)] bg-[var(--hivra-red)] px-3 text-[11px] font-semibold text-white active:scale-95"
              style={{ cursor: showPushNudge && push.busy ? "wait" : "pointer" }}
            >
              {showPushNudge ? <Bell size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}
              {showPushNudge ? (push.busy ? "…" : "Enable") : "Install"}
            </button>
            <button
              type="button"
              aria-label="Dismiss banner"
              onClick={handleDismissNudge}
              className="-mr-1 flex min-h-[44px] min-w-[36px] shrink-0 items-center justify-center text-[var(--text-muted)]"
              style={{ cursor: "pointer" }}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Visual iOS / Android Add-to-Home-Screen sheet */}
      {installGuide && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={installGuide === "ios" ? "Install Hivra on iPhone" : "Install Hivra on Android"}
          className="fixed inset-0 z-[100] flex items-end justify-center bg-black/55 p-0 md:items-center md:p-4"
          onClick={() => setInstallGuide(null)}
        >
          <div
            className="max-h-[calc(100dvh-env(safe-area-inset-top,0px)-24px)] w-full max-w-md overflow-y-auto border-t border-[var(--etched-border)] bg-[var(--bg-surface)] p-5 md:border"
            style={{
              paddingBottom: "calc(20px + env(safe-area-inset-bottom, 0px))",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/brand/hivra-icon-192.png"
                  alt=""
                  width={44}
                  height={44}
                  aria-hidden="true"
                  className="h-11 w-11 shrink-0 border border-[var(--etched-border)] object-cover"
                />
                <div className="min-w-0">
                  <p className="mono m-0 text-[11px] font-semibold uppercase tracking-widest text-[var(--hivra-red)]">
                    Install app
                  </p>
                  <h2 className="serif m-0 mt-0.5 text-[21px] font-semibold leading-tight text-[var(--ink-black)]">
                    Add Hivra to Home Screen
                  </h2>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close install instructions"
                onClick={() => setInstallGuide(null)}
                className="flex h-11 w-11 shrink-0 items-center justify-center border border-[var(--etched-border)] text-[var(--text-muted)]"
                style={{ cursor: "pointer" }}
              >
                <X size={16} />
              </button>
            </div>

            {installGuide === "ios" ? (
              <ol className="m-0 space-y-3 pl-5 text-[14px] leading-relaxed text-[var(--text-secondary)]">
                <li>
                  Tap the{" "}
                  <strong className="text-[var(--ink-black)]">
                    <Share2 size={13} className="inline align-text-bottom" /> Share
                  </strong>{" "}
                  button in your browser toolbar.
                </li>
                <li>
                  Scroll down and tap{" "}
                  <strong className="text-[var(--ink-black)]">Add to Home Screen</strong>, then{" "}
                  <strong className="text-[var(--ink-black)]">Add</strong>.
                </li>
                <li>
                  Open <strong className="text-[var(--ink-black)]">Hivra</strong> from your Home Screen for full-screen mode and lock-screen push alerts.
                </li>
              </ol>
            ) : (
              <ol className="m-0 space-y-3 pl-5 text-[14px] leading-relaxed text-[var(--text-secondary)]">
                <li>
                  Tap the{" "}
                  <strong className="text-[var(--ink-black)]">
                    <MoreVertical size={13} className="inline align-text-bottom" /> menu
                  </strong>{" "}
                  button in your browser bar.
                </li>
                <li>
                  Choose <strong className="text-[var(--ink-black)]">Install app</strong> or{" "}
                  <strong className="text-[var(--ink-black)]">Add to Home screen</strong>.
                </li>
                <li>
                  Open <strong className="text-[var(--ink-black)]">Hivra</strong> from your Home Screen for full-screen mode and push alerts.
                </li>
              </ol>
            )}
          </div>
        </div>
      )}
    </>
  );
}
