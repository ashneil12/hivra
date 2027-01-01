"use client";

import type { ReactNode } from "react";
import InteractiveBackground from "@/components/InteractiveBackground";
import LandingHeader from "@/components/layout/LandingHeader";
import { useDesktopApp } from "@/components/layout/useDesktopShell";
import Footer from "@/components/landing/Footer";

/**
 * Renders the public marketing header/footer shell on normal web browsers,
 * while stripping public chrome inside desktop apps (`HivraMac` / `HivraDesktop`)
 * so 404s on allowlisted routes never expose marketing navigation links.
 */
export function DesktopAwareNotFoundShell({ children }: { children: ReactNode }) {
  const desktopApp = useDesktopApp();
  return (
    <div
      className="relative min-h-screen font-sans"
      style={{ background: "var(--vellum-bg)", overflowX: "clip" }}
    >
      {!desktopApp ? <InteractiveBackground /> : null}
      {!desktopApp ? <LandingHeader /> : null}
      {children}
      {!desktopApp ? <Footer /> : null}
    </div>
  );
}
