'use client';

import { useCallback, useRef, useState } from "react";

import {
  useDocumentEvent,
  useInterval,
  useManagedTimeout,
  useMountedRef,
  useWindowEvent,
} from "@/hooks/primitives";
import { isNewerAppBuild, resolveAppBuildId } from "@/lib/pwa/app-build";
import {
  clearBuildReloadAttempted,
  fetchServerAppBuildId,
  isSafeToAutoReload,
  markBuildReloadAttempted,
  PWA_INITIAL_CHECK_DELAY_MS,
  PWA_UPDATE_MIN_CHECK_INTERVAL_MS,
  PWA_UPDATE_POLL_INTERVAL_MS,
  PWA_UPDATE_RESUME_HIDDEN_MS,
  pwaUpdateRuntime,
} from "@/lib/pwa/pwa-update-client";

export interface PwaAppUpdateState {
  hasPendingUpdate: boolean;
  setWaitingWorker: (worker: ServiceWorker | null) => void;
  markControllerChanged: () => void;
  applyUpdate: () => void;
}

export function usePwaAppUpdate(): PwaAppUpdateState {
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [updateBuildId, setUpdateBuildId] = useState<string | null>(null);
  const [controllerChanged, setControllerChanged] = useState(false);

  const clientBuildId = resolveAppBuildId();
  const mountedRef = useMountedRef();
  const inFlightRef = useRef(false);
  const lastCheckAtRef = useRef(0);
  const hiddenAtRef = useRef<number | null>(null);

  const checkForUpdate = useCallback(
    async (reason: "mount" | "resume" | "poll" | "online", force = false) => {
      if (!clientBuildId || !mountedRef.current || inFlightRef.current) return;
      if (document.visibilityState !== "visible" || navigator.onLine === false) return;

      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < PWA_UPDATE_MIN_CHECK_INTERVAL_MS) {
        return;
      }

      inFlightRef.current = true;
      lastCheckAtRef.current = now;

      try {
        if (
          "serviceWorker" in navigator &&
          navigator.serviceWorker &&
          typeof navigator.serviceWorker.getRegistration === "function"
        ) {
          void navigator.serviceWorker
            .getRegistration()
            .then((reg) => reg?.update().catch(() => undefined))
            .catch(() => undefined);
        }

        const serverBuildId = await fetchServerAppBuildId();
        if (!mountedRef.current || !serverBuildId || !isNewerAppBuild(clientBuildId, serverBuildId)) {
          return;
        }

        if (
          (reason === "resume" || reason === "online") &&
          isSafeToAutoReload({ targetBuildId: serverBuildId })
        ) {
          markBuildReloadAttempted(serverBuildId);
          pwaUpdateRuntime.reload();
          return;
        }

        setUpdateBuildId(serverBuildId);
      } finally {
        inFlightRef.current = false;
      }
    },
    [clientBuildId, mountedRef],
  );

  useManagedTimeout(
    () => {
      void checkForUpdate("mount", true);
    },
    clientBuildId ? PWA_INITIAL_CHECK_DELAY_MS : null,
  );

  useInterval(
    () => {
      if (document.visibilityState === "visible") {
        void checkForUpdate("poll", false);
      }
    },
    clientBuildId ? PWA_UPDATE_POLL_INTERVAL_MS : null,
  );

  useDocumentEvent("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAtRef.current = Date.now();
      return;
    }
    const wasHiddenLong =
      hiddenAtRef.current !== null &&
      Date.now() - hiddenAtRef.current >= PWA_UPDATE_RESUME_HIDDEN_MS;
    hiddenAtRef.current = null;
    void checkForUpdate("resume", wasHiddenLong);
  });

  useWindowEvent("pageshow", (event) => {
    if (event.persisted) {
      void checkForUpdate("resume", true);
    }
  });

  useWindowEvent("online", () => {
    void checkForUpdate("online", true);
  });

  const markControllerChanged = useCallback(() => {
    if (!mountedRef.current) return;
    if (isSafeToAutoReload({ targetBuildId: "sw-controllerchange" })) {
      markBuildReloadAttempted("sw-controllerchange");
      pwaUpdateRuntime.reload();
      return;
    }
    setControllerChanged(true);
  }, [mountedRef]);

  const applyUpdate = useCallback(() => {
    clearBuildReloadAttempted();
    if (waitingWorker) {
      waitingWorker.postMessage({ type: "SKIP_WAITING" });
    }
    pwaUpdateRuntime.reload();
  }, [waitingWorker]);

  return {
    hasPendingUpdate: Boolean(waitingWorker || updateBuildId || controllerChanged),
    setWaitingWorker,
    markControllerChanged,
    applyUpdate,
  };
}
