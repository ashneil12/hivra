"use client";

import Link from "next/link";
import type { CSSProperties } from "react";
import { useDesktopApp } from "@/components/layout/useDesktopShell";

const HOME_LINK_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  minHeight: 44,
  padding: "0 20px",
  background: "transparent",
  color: "var(--ink-black, #1a1a1a)",
  border: "1px solid var(--etched-border, rgba(26, 26, 26, 0.18))",
  textDecoration: "none",
  fontFamily: "var(--font-mono, ui-monospace, monospace)",
  fontSize: 12,
  fontWeight: 700,
  letterSpacing: "0.12em",
  textTransform: "uppercase",
};

/**
 * Hides the public homepage link across ALL desktop app WebViews (HivraMac main
 * window, detached macOS surfaces, and Windows/Linux HivraDesktop) while keeping
 * `/offline` statically cacheable for the PWA service worker.
 */
export function OfflineHomeLink() {
  const desktopApp = useDesktopApp();
  if (desktopApp) return null;
  return (
    <Link href="/" data-web-chrome="" style={HOME_LINK_STYLE}>
      Back to home
    </Link>
  );
}
