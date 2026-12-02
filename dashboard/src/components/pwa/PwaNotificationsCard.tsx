'use client';

import { Bell, BellOff, CheckCircle2, Send, Share2, Smartphone } from "lucide-react";

import { useWebPushNotifications } from "@/lib/pwa/web-push-client";

export function PwaNotificationsCard() {
  const {
    status,
    busy,
    error,
    testFeedback,
    subscribedCount,
    subscribe,
    unsubscribe,
    sendTest,
  } = useWebPushNotifications();

  const statusPill = (() => {
    switch (status) {
      case "subscribed":
        return { label: "Active", accent: true };
      case "needs-ios-install":
        return { label: "Install app first", accent: false };
      case "denied":
        return { label: "Blocked", accent: false };
      case "server-unconfigured":
        return { label: "Unavailable", accent: false };
      case "unsupported":
        return { label: "Unsupported", accent: false };
      case "loading":
        return { label: "Checking…", accent: false };
      default:
        return { label: "Off", accent: false };
    }
  })();

  return (
    <div
      id="notifications"
      data-testid="pwa-notifications-card"
      className="border border-[var(--etched-border)] bg-[var(--bg-surface)] p-4"
    >
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p
            className="mono"
            style={{
              fontSize: 12,
              fontWeight: 600,
              letterSpacing: 0,
              margin: 0,
              color: "var(--text-muted)",
            }}
          >
            Push notifications
          </p>
          <h3 className="serif" style={{ fontSize: 20, fontWeight: 600, margin: "4px 0 0" }}>
            Lock-screen agent alerts
          </h3>
        </div>
        <span
          className="mono inline-flex shrink-0 items-center gap-1.5 border px-2.5 py-1 text-[11px] font-semibold uppercase"
          style={{
            borderColor: statusPill.accent ? "var(--hivra-red-line)" : "var(--etched-border)",
            color: statusPill.accent ? "var(--hivra-red)" : "var(--text-secondary)",
            background: statusPill.accent ? "var(--hivra-red-soft)" : "transparent",
          }}
        >
          {status === "subscribed" ? <CheckCircle2 size={12} aria-hidden="true" /> : <Bell size={12} aria-hidden="true" />}
          {statusPill.label}
        </span>
      </div>

      <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, color: "var(--text-secondary)" }}>
        Get instant notifications on your phone or desktop when a specialist finishes setting up or pauses waiting for your approval.
      </p>

      {status === "needs-ios-install" && (
        <div className="mt-4 border border-dashed border-[var(--etched-border)] p-3 text-[13px] leading-relaxed text-[var(--text-secondary)]">
          <p className="mono m-0 mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase text-[var(--ink-black)]">
            <Share2 size={13} aria-hidden="true" />
            Required on iPhone &amp; iPad
          </p>
          <ol className="m-0 list-decimal pl-5">
            <li>Tap the <strong>Share</strong> icon in your browser bar.</li>
            <li>Choose <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</li>
            <li>Open <strong>Hivra</strong> from your Home Screen and tap <strong>Enable notifications</strong>.</li>
          </ol>
        </div>
      )}

      {status === "denied" && (
        <p role="status" className="mt-4 text-[13px] leading-relaxed text-[var(--yellow)]">
          Notifications are currently blocked for Hivra. Re-enable them in iOS Settings → Notifications → Hivra (or your browser site settings), then refresh.
        </p>
      )}

      {status === "unsupported" && (
        <p className="mt-4 flex items-center gap-2 text-[13px] text-[var(--text-muted)]">
          <Smartphone size={14} aria-hidden="true" />
          This browser does not support Web Push notifications.
        </p>
      )}

      {status === "server-unconfigured" && (
        <p className="mt-4 text-[13px] text-[var(--text-muted)]">
          Web Push VAPID keys are not configured on this environment yet.
        </p>
      )}

      {(status === "ready" || status === "subscribed") && (
        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          {status === "ready" ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void subscribe()}
              className="mono inline-flex min-h-[44px] items-center gap-2 border border-[var(--hivra-red)] bg-[var(--hivra-red)] px-4 text-[12px] font-semibold text-white outline-none focus-visible:ring-2 focus-visible:ring-[var(--hivra-red)] focus-visible:ring-offset-2"
              style={{ cursor: busy ? "wait" : "pointer" }}
            >
              <Bell size={14} aria-hidden="true" />
              {busy ? "Enabling…" : "Enable notifications"}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void sendTest()}
                className="mono inline-flex min-h-[44px] items-center gap-2 border border-[var(--ink-black)] bg-[var(--ink-black)] px-4 text-[12px] font-semibold text-[var(--bg-surface)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--hivra-red)] focus-visible:ring-offset-2"
                style={{ cursor: busy ? "wait" : "pointer" }}
              >
                <Send size={14} aria-hidden="true" />
                {busy ? "Sending…" : "Send test notification"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void unsubscribe()}
                className="mono inline-flex min-h-[44px] items-center gap-2 border border-[var(--etched-border)] bg-transparent px-4 text-[12px] font-semibold text-[var(--text-secondary)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--hivra-red)] focus-visible:ring-offset-2"
                style={{ cursor: busy ? "wait" : "pointer" }}
              >
                <BellOff size={14} aria-hidden="true" />
                Turn off on this device
              </button>
            </>
          )}
        </div>
      )}

      {status === "subscribed" && subscribedCount > 0 && (
        <p className="mono mt-3 mb-0 text-[11px] text-[var(--text-muted)]">
          Subscribed on {subscribedCount} active browser{subscribedCount === 1 ? "" : "s"}.
        </p>
      )}

      {testFeedback && (
        <p role="status" className="mt-3 mb-0 text-[13px] font-medium text-[var(--ink-black)]">
          {testFeedback}
        </p>
      )}

      {error && (
        <p role="alert" className="mt-3 mb-0 text-[13px] text-[var(--hivra-red)]">
          {error}
        </p>
      )}
    </div>
  );
}
