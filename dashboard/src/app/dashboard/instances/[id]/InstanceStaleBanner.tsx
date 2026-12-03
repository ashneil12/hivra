'use client';

import type React from "react";
import { AlertTriangle, X } from "lucide-react";

export function InstanceStaleBanner({
  error,
  retrying,
  onRetry,
}: {
  error: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      role="status"
      data-testid="instance-stale-status-banner"
      className="instance-chat-banner"
      style={{
        background: "color-mix(in srgb, var(--hg-bad) 8%, var(--bg-surface))",
        borderBottom: "1px solid var(--hg-bad)",
        padding: "8px 16px",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
        zIndex: 55,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <AlertTriangle size={14} aria-hidden="true" style={{ color: "var(--hg-bad)", flexShrink: 0 }} />
        <span style={{ fontSize: 12.5, color: "var(--hg-text)", overflowWrap: "anywhere" }}>
          Status couldn&apos;t be refreshed: {error}
        </span>
      </div>
      <button
        type="button"
        disabled={retrying}
        onClick={onRetry}
        className="mono"
        style={{
          minHeight: 32,
          padding: "0 12px",
          border: "1px solid var(--hg-bad)",
          background: "transparent",
          color: "var(--hg-bad)",
          fontSize: 11,
          fontWeight: 700,
          textTransform: "uppercase",
          letterSpacing: "0.1em",
          cursor: retrying ? "not-allowed" : "pointer",
          opacity: retrying ? 0.6 : 1,
          flexShrink: 0,
        }}
      >
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
}

export const CONNECT_MODAL_OVERLAY_STYLE: React.CSSProperties = {
  position: "fixed",
  top: 0,
  left: 0,
  right: 0,
  height: "var(--workspace-viewport-height, 100dvh)",
  background: "color-mix(in srgb, var(--overlay-bg) 78%, rgba(0,0,0,0.22))",
  backdropFilter: "blur(10px)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  zIndex: 9999,
  boxSizing: "border-box",
  paddingTop: "max(clamp(16px, 2.4vw, 30px), env(safe-area-inset-top, 0px))",
  paddingRight: "max(clamp(16px, 2.4vw, 30px), env(safe-area-inset-right, 0px))",
  paddingBottom: "max(clamp(16px, 2.4vw, 30px), env(safe-area-inset-bottom, 0px))",
  paddingLeft: "max(clamp(16px, 2.4vw, 30px), env(safe-area-inset-left, 0px))",
};

export const CONNECT_MODAL_PANEL_STYLE: React.CSSProperties = {
  position: "relative",
  display: "flex",
  flexDirection: "column",
  maxHeight: "calc(var(--workspace-viewport-height, 100dvh) - 32px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))",
  overflow: "hidden",
  boxSizing: "border-box",
  background: "color-mix(in srgb, var(--bg-surface) 96%, transparent)",
  border: "1px solid var(--etched-border)",
  boxShadow: "var(--hg-shadow-lg)",
};

export function ConnectModalHeader({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexShrink: 0,
        padding: "0 0 0 16px",
        background: "var(--bg-surface)",
        borderBottom: "1px solid var(--etched-border)",
      }}
    >
      <span
        className="mono"
        style={{
          fontSize: 11,
          fontWeight: 700,
          textTransform: "uppercase",
          letterSpacing: "0.14em",
          color: "var(--text-muted)",
        }}
      >
        {title}
      </span>
      <button
        type="button"
        autoFocus
        onClick={onClose}
        aria-label="Close"
        style={{
          width: 44,
          height: 44,
          flexShrink: 0,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          border: "none",
          borderLeft: "1px solid var(--etched-border)",
          background: "transparent",
          cursor: "pointer",
          color: "var(--text-muted)",
        }}
      >
        <X size={16} />
      </button>
    </div>
  );
}
