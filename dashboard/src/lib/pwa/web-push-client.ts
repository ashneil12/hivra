'use client';

import { useCallback, useEffect, useState } from "react";

export type WebPushStatus =
  | "loading"
  | "unsupported"
  | "needs-ios-install"
  | "server-unconfigured"
  | "denied"
  | "ready"
  | "subscribed";

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  try {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      Boolean(nav.standalone)
    );
  } catch {
    return Boolean(nav.standalone);
  }
}

export function isIosDevice(): boolean {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent;
  const isiOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && /Mobile\//i.test(ua));
  return isiOS && /WebKit/i.test(ua);
}

export function isAndroidMobile(): boolean {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent;
  return /Android/i.test(ua);
}

export function triggerHaptic(style: "light" | "medium" = "light"): void {
  if (typeof window === "undefined") return;
  try {
    if (typeof window.navigator?.vibrate === "function") {
      window.navigator.vibrate(style === "medium" ? 16 : 8);
    }
  } catch {
    // Vibration API is unsupported on iOS Safari and best-effort elsewhere.
  }
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

export interface UseWebPushResult {
  status: WebPushStatus;
  busy: boolean;
  error: string | null;
  testFeedback: string | null;
  subscribedCount: number;
  subscribe: () => Promise<boolean>;
  unsubscribe: () => Promise<boolean>;
  sendTest: () => Promise<boolean>;
  refresh: () => Promise<void>;
}

export function useWebPushNotifications(): UseWebPushResult {
  const [status, setStatus] = useState<WebPushStatus>("loading");
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null);
  const [subscribedCount, setSubscribedCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (typeof window === "undefined") return;

    const ios = isIosDevice();
    const standalone = isStandalonePwa();

    if (ios && !standalone) {
      setStatus("needs-ios-install");
      return;
    }

    const supported =
      "serviceWorker" in navigator &&
      "PushManager" in window &&
      "Notification" in window;

    if (!supported) {
      setStatus("unsupported");
      return;
    }

    try {
      const configRes = await fetch("/api/pwa/push/config", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!configRes.ok) {
        setStatus("server-unconfigured");
        return;
      }
      const json = (await configRes.json()) as {
        data?: {
          enabled?: boolean;
          vapidPublicKey?: string | null;
          subscribedCount?: number;
          endpoints?: string[];
        };
      };
      const cfg = json.data;
      if (!cfg?.enabled || !cfg.vapidPublicKey) {
        setStatus("server-unconfigured");
        return;
      }

      setVapidPublicKey(cfg.vapidPublicKey);
      setSubscribedCount(cfg.subscribedCount ?? 0);

      if (Notification.permission === "denied") {
        setStatus("denied");
        return;
      }

      const registration = await navigator.serviceWorker.ready;
      const existing = await registration.pushManager.getSubscription();
      if (existing && (cfg.endpoints ?? []).includes(existing.endpoint)) {
        setStatus("subscribed");
      } else {
        setStatus("ready");
      }
    } catch {
      setStatus("server-unconfigured");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const subscribe = useCallback(async (): Promise<boolean> => {
    if (!vapidPublicKey || busy) return false;
    setBusy(true);
    setError(null);
    setTestFeedback(null);
    triggerHaptic("light");

    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setStatus(permission === "denied" ? "denied" : "ready");
        setError(
          permission === "denied"
            ? "Notifications are blocked in your device or browser settings."
            : "Notification permission was dismissed.",
        );
        return false;
      }

      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        });
      }

      const serialized = subscription.toJSON();
      if (!serialized.endpoint || !serialized.keys?.p256dh || !serialized.keys?.auth) {
        throw new Error("Browser returned an incomplete push subscription.");
      }

      const res = await fetch("/api/pwa/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          endpoint: serialized.endpoint,
          keys: {
            p256dh: serialized.keys.p256dh,
            auth: serialized.keys.auth,
          },
          userAgent: navigator.userAgent.slice(0, 256),
        }),
      });
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(errJson?.error || "Could not save push subscription.");
      }

      triggerHaptic("medium");
      setStatus("subscribed");
      setSubscribedCount((c) => Math.max(1, c));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not enable push notifications.");
      return false;
    } finally {
      setBusy(false);
    }
  }, [busy, vapidPublicKey]);

  const unsubscribe = useCallback(async (): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setTestFeedback(null);
    triggerHaptic("light");

    try {
      const registration = await navigator.serviceWorker.ready;
      const existing = await registration.pushManager.getSubscription();
      if (existing) {
        await fetch("/api/pwa/push/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ endpoint: existing.endpoint }),
        }).catch(() => undefined);
        await existing.unsubscribe().catch(() => undefined);
      }
      setStatus("ready");
      setSubscribedCount((c) => Math.max(0, c - 1));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disable push notifications.");
      return false;
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const sendTest = useCallback(async (): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setTestFeedback(null);
    triggerHaptic("light");

    try {
      const res = await fetch("/api/pwa/push/test", {
        method: "POST",
        credentials: "same-origin",
      });
      const json = (await res.json().catch(() => null)) as {
        error?: string;
        data?: { sent?: number; failed?: number };
      } | null;
      if (!res.ok) {
        throw new Error(json?.error || "Could not send test notification.");
      }
      const sent = json?.data?.sent ?? 0;
      setTestFeedback(
        sent > 0
          ? `Sent to ${sent} device${sent === 1 ? "" : "s"}. Check your notification tray.`
          : "No active device accepted the test push. Try re-enabling notifications.",
      );
      return sent > 0;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send test notification.");
      return false;
    } finally {
      setBusy(false);
    }
  }, [busy]);

  return {
    status,
    busy,
    error,
    testFeedback,
    subscribedCount,
    subscribe,
    unsubscribe,
    sendTest,
    refresh,
  };
}
