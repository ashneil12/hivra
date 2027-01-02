"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAuth, useClerk } from "@clerk/nextjs";
import styles from "../desktop.module.css";

function scrubFinishUrl(): void {
  if (typeof window === "undefined" || !window.history?.replaceState) return;
  if (window.location.search || window.location.hash) {
    try {
      window.history.replaceState({}, "", "/desktop/finish");
    } catch {
      // Ignore restricted history APIs in embedded contexts.
    }
  }
}

const TRUSTED_MANAGED_CLERK_HOSTS = new Set([
  "clerk.hivra.cloud",
  "accounts.hivra.cloud",
]);

function readConfiguredClerkFrontendHost(): string | null {
  const key = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim();
  if (!key) return null;
  const match = /^pk_(?:live|test)_([A-Za-z0-9+/=_-]+)$/.exec(key);
  if (!match) return null;
  try {
    const normalized = match[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const decoded =
      typeof atob === "function"
        ? atob(padded)
        : Buffer.from(padded, "base64").toString("utf8");
    const host = decoded.replace(/\$+$/, "").trim().toLowerCase();
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

function isTrustedAbsoluteFinishOrigin(parsed: URL): boolean {
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }
  if (
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null" &&
    parsed.origin === window.location.origin
  ) {
    return true;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase();
  if (TRUSTED_MANAGED_CLERK_HOSTS.has(host)) {
    return true;
  }
  const configuredClerkHost = readConfiguredClerkFrontendHost();
  return configuredClerkHost !== null && host === configuredClerkHost;
}

function resolveSafeFinishDestination(raw: string | undefined): string {
  const candidate = typeof raw === "string" ? raw.trim() : "";
  if (!candidate) return "/dashboard";
  if (
    candidate.startsWith("/") &&
    !candidate.startsWith("//") &&
    !candidate.includes("\\")
  ) {
    try {
      const baseOrigin =
        typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
          ? window.location.origin
          : "https://hivra.cloud";
      const parsed = new URL(candidate, baseOrigin);
      if (
        parsed.origin === baseOrigin &&
        parsed.pathname.startsWith("/") &&
        !parsed.pathname.startsWith("//")
      ) {
        const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
        if (new URL(normalized, baseOrigin).origin === baseOrigin) {
          return normalized;
        }
      }
    } catch {
      return "/dashboard";
    }
    return "/dashboard";
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) {
      return "/dashboard";
    }
    if (isTrustedAbsoluteFinishOrigin(parsed)) {
      return parsed.toString();
    }
  } catch {
    return "/dashboard";
  }
  return "/dashboard";
}

/**
 * Turns the desktop app's one-time ticket into a session in this web view,
 * then opens Home. A web view that already holds a session (another account)
 * is signed out first so the ticket's account wins.
 */
export default function FinishSignIn({
  ticket,
  onNavigate,
}: {
  ticket: string;
  onNavigate?: (destination: string) => void;
}) {
  const clerk = useClerk();
  const { isLoaded } = useAuth();
  const started = useRef(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isLoaded || started.current) return;
    started.current = true;
    scrubFinishUrl();
    (async () => {
      try {
        if (clerk.session) await clerk.signOut(() => {});
        const signIn = clerk.client?.signIn;
        if (!signIn) throw new Error("sign-in unavailable");
        const attempt = await signIn.create({ strategy: "ticket", ticket });
        if (attempt.status !== "complete" || !attempt.createdSessionId) throw new Error(`status ${attempt.status}`);
        await clerk.setActive({
          session: attempt.createdSessionId,
          navigate: ({ decorateUrl }) => {
            const destination = resolveSafeFinishDestination(decorateUrl("/dashboard"));
            if (onNavigate) {
              onNavigate(destination);
            } else {
              // Full-document replace flushes any prior account's client caches,
              // avoids keeping consumed tickets in back history, and triggers desktop
              // shell page-load hooks reliably.
              window.location.replace(destination);
            }
          },
        });
      } catch {
        setFailed(true);
      }
    })();
  }, [clerk, isLoaded, onNavigate, ticket]);

  return (
    <main className={styles.page}>
      <div className={styles.card} role="status" aria-live="polite">
        {failed ? (
          <>
            <h1 className={styles.title}>That sign-in link has expired</h1>
            <p className={styles.body}>Links from the browser only last two minutes. Try signing in again from the app.</p>
            <Link className={styles.button} href="/sign-in">Sign in here instead</Link>
          </>
        ) : (
          <>
            <h1 className={styles.title}>Signing you in…</h1>
            <p className={styles.body}>This only takes a moment.</p>
          </>
        )}
      </div>
    </main>
  );
}
