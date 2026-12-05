'use client';

import { useEffect } from "react";

import { PWA_UPDATE_MIN_CHECK_INTERVAL_MS } from "@/lib/pwa/pwa-update-client";

export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      return;
    }

    const isLocalhost =
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1" ||
      window.location.hostname === "::1";

    if (!window.isSecureContext && !isLocalhost) {
      return;
    }

    let cancelled = false;
    let registration: ServiceWorkerRegistration | undefined;
    let lastUpdateCheckAt = 0;

    const triggerUpdate = (force = false) => {
      if (cancelled || !registration || typeof registration.update !== "function") {
        return;
      }
      const now = Date.now();
      if (!force && now - lastUpdateCheckAt < PWA_UPDATE_MIN_CHECK_INTERVAL_MS) {
        return;
      }
      lastUpdateCheckAt = now;
      void registration.update().catch(() => {
        // Swallow transient update check failures.
      });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerUpdate(false);
      }
    };

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        triggerUpdate(true);
      }
    };

    const onOnline = () => {
      triggerUpdate(false);
    };

    void navigator.serviceWorker
      .register("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      })
      .then((reg) => {
        if (!cancelled) {
          registration = reg;
        }
      })
      .catch(() => {
        // Swallow registration failures so the dashboard remains usable.
      });

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  return null;
}
