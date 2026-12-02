'use client';

import { Bell, Download, RefreshCw, Share2, Wifi, WifiOff, X } from "lucide-react";
import { useEffect, useState } from "react";

import {
  isIosDevice,
  isStandalonePwa,
  triggerHaptic,
  useWebPushNotifications,
} from "@/lib/pwa/web-push-client";

interface PwaAppExperienceProps {
  attentionCount: number;
}

type BeforeInstallPromptEventLike = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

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

export function PwaAppExperience({ attentionCount }: PwaAppExperienceProps) {
  const [offlineState, setOfflineState] = useState<"online" | "offline" | "reconnected">("online");
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [deferredInstall, setDeferredInstall] = useState<BeforeInstallPromptEventLike | null>(null);
  const [nudgeDismissed, setNudgeDismissed] = useState(true);
  const [showIosGuide, setShowIosGuide] = useState(false);
  const [isMobileStandalone, setIsMobileStandalone] = useState(false);
  const [isMobileIos, setIsMobileIos] = useState(false);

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

  // 3. Detect waiting service worker updates so installed PWAs update cleanly.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let active = true;
    void navigator.serviceWorker.getRegistration().then((reg) => {
      if (!active || !reg) return;
      if (reg.waiting) setWaitingWorker(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener("statechange", () => {
          if (installing.state === "installed" && navigator.serviceWorker.controller) {
            setWaitingWorker(installing);
          }
        });
      });
    });
    return () => {
      active = false;
    };
  }, []);

  // 4. Platform detection + beforeinstallprompt capture for mobile install nudge.
  useEffect(() => {
    setIsMobileStandalone(isStandalonePwa());
    setIsMobileIos(isIosDevice());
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
      setShowIosGuide(false);
    };
    window.addEventListener("beforeinstallprompt", handleBeforeInstall as EventListener);
    window.addEventListener("appinstalled", handleInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall as EventListener);
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, []);

  const handleApplyUpdate = () => {
    triggerHaptic("light");
    if (waitingWorker) {
      waitingWorker.postMessage({ type: "SKIP_WAITING" });
    }
    window.location.reload();
  };

  const handleInstallTap = async () => {
    triggerHaptic("light");
    if (deferredInstall) {
      try {
        await deferredInstall.prompt();
        await deferredInstall.userChoice;
      } finally {
        setDeferredInstall(null);
      }
      return;
    }
    if (isMobileIos) {
      setShowIosGuide(true);
    }
  };

  const handleDismissNudge = () => {
    dismissNudgeForWeek();
    setNudgeDismissed(true);
  };

  const showInstallNudge = !nudgeDismissed && !isMobileStandalone && (Boolean(deferredInstall) || isMobileIos);
  const showPushNudge = !nudgeDismissed && isMobileStandalone && push.status === "ready";

  return (
    <>
      {/* Floating connectivity or SW update pill */}
      {(offlineState !== "online" || waitingWorker) && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed left-1/2 z-[85] -translate-x-1/2"
          style={{
            top: "calc(12px + env(safe-area-inset-top, 0px))",
          }}
        >
          {offlineState !== "online" ? (
            <div className="mono pointer-events-auto inline-flex items-center gap-2 border border-[var(--etched-border)] bg-[var(--ink-black)] px-3.5 py-2 text-[11px] font-semibold text-[var(--vellum-bg)] shadow-lg">
              {offlineState === "offline" ? (
                <>
                  <WifiOff size={13} aria-hidden="true" />
                  Offline · Reconnecting…
                </>
              ) : (
                <>
                  <Wifi size={13} aria-hidden="true" />
                  Back online
                </>
              )}
            </div>
          ) : waitingWorker ? (
            <button
              type="button"
              onClick={handleApplyUpdate}
              className="mono pointer-events-auto inline-flex items-center gap-2 border border-[var(--hivra-red)] bg-[var(--ink-black)] px-3.5 py-2 text-[11px] font-semibold text-[var(--vellum-bg)] shadow-lg"
            >
              <RefreshCw size={13} aria-hidden="true" />
              Update ready · Tap to refresh
            </button>
          ) : null}
        </div>
      )}

      {/* Mobile-only compact install / push nudge above the bottom tab bar */}
      {(showInstallNudge || showPushNudge) && (
        <div
          data-testid="pwa-mobile-nudge"
          className="fixed right-3 left-3 z-[75] md:hidden"
          style={{
            bottom: "calc(74px + env(safe-area-inset-bottom, 0px))",
          }}
        >
          <div
            className="flex items-center justify-between gap-3 border border-[var(--etched-border)] px-3.5 py-2.5 shadow-lg"
            style={{
              background: "color-mix(in srgb, var(--bg-surface) 92%, transparent)",
              WebkitBackdropFilter: "blur(16px)",
              backdropFilter: "blur(16px)",
            }}
          >
            <div className="min-w-0 flex-1">
              <p className="m-0 truncate text-[13px] font-semibold text-[var(--ink-black)]">
                {showPushNudge ? "Turn on push alerts" : "Install Hivra app"}
              </p>
              <p className="m-0 truncate text-[11px] text-[var(--text-secondary)]">
                {showPushNudge
                  ? "Know when an agent is ready or needs your OK."
                  : "Full-screen app + lock-screen push alerts."}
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
              className="mono inline-flex min-h-[36px] shrink-0 items-center gap-1.5 border border-[var(--hivra-red)] bg-[var(--hivra-red)] px-3 text-[11px] font-semibold text-white"
            >
              {showPushNudge ? <Bell size={12} aria-hidden="true" /> : <Download size={12} aria-hidden="true" />}
              {showPushNudge ? (push.busy ? "…" : "Enable") : "Install"}
            </button>
            <button
              type="button"
              aria-label="Dismiss banner"
              onClick={handleDismissNudge}
              className="flex h-8 w-8 shrink-0 items-center justify-center text-[var(--text-muted)]"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Visual iOS Add-to-Home-Screen sheet */}
      {showIosGuide && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Install Hivra on iPhone"
          className="fixed inset-0 z-[100] flex items-end justify-center bg-black/50 p-0 md:items-center md:p-4"
          onClick={() => setShowIosGuide(false)}
        >
          <div
            className="w-full max-w-md border-t border-[var(--etched-border)] bg-[var(--bg-surface)] p-5 md:border"
            style={{
              paddingBottom: "calc(20px + env(safe-area-inset-bottom, 0px))",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <p className="mono m-0 text-[11px] font-semibold uppercase tracking-widest text-[var(--hivra-red)]">
                  Install app
                </p>
                <h2 className="serif m-0 mt-1 text-[22px] font-semibold text-[var(--ink-black)]">
                  Add Hivra to your Home Screen
                </h2>
              </div>
              <button
                type="button"
                aria-label="Close install instructions"
                onClick={() => setShowIosGuide(false)}
                className="flex h-10 w-10 items-center justify-center border border-[var(--etched-border)] text-[var(--text-muted)]"
              >
                <X size={16} />
              </button>
            </div>
            <ol className="m-0 space-y-2.5 pl-5 text-[14px] leading-relaxed text-[var(--text-secondary)]">
              <li>
                Tap the <strong className="text-[var(--ink-black)]"><Share2 size={13} className="inline align-text-bottom" /> Share</strong> button in Safari&rsquo;s toolbar.
              </li>
              <li>
                Scroll down and tap <strong className="text-[var(--ink-black)]">Add to Home Screen</strong>, then <strong className="text-[var(--ink-black)]">Add</strong>.
              </li>
              <li>
                Launch <strong className="text-[var(--ink-black)]">Hivra</strong> from your Home Screen for full-screen mode and lock-screen push alerts.
              </li>
            </ol>
          </div>
        </div>
      )}
    </>
  );
}
