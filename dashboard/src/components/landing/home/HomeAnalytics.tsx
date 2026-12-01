"use client";

import { useEffect } from "react";
import posthog from "posthog-js";
import { hasAnalyticsConsent } from "@/lib/consent/cookie-consent";
import { sendGaEvent } from "@/lib/telemetry/ga-client";

/**
 * Counts clicks on the homepage's calls to action (every link carrying a
 * data-cta name), so the page's effect on starts can be measured. Sends to
 * PostHog (when loaded) and GA4 (only with stored analytics consent).
 */
export default function HomeAnalytics() {
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-cta]") : null;
      if (!target) return;
      const cta = target.dataset.cta;
      const href = target.getAttribute("href");
      if (!cta) return;
      if ((posthog as unknown as { __loaded?: boolean }).__loaded) {
        try {
          posthog.capture("home_cta_clicked", { cta, href });
        } catch {
          /* analytics must never break a click */
        }
      }
      if (hasAnalyticsConsent()) {
        try {
          sendGaEvent("cta_click", { cta_id: cta, destination: href ?? "" });
        } catch {
          /* analytics must never break a click */
        }
      }
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
  return null;
}
