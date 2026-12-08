"use client";

// Client hooks for the BYO-Composio connect UX (MCP-consumer-key model):
//   useComposioKey()     — hasKey / paste / remove the user's Composio key
//   useComposioConnect() — enabled flag + launch(slug): opens the hosted Composio
//                          OAuth popup for an app DIRECTLY (the server turns the
//                          slug into a login link via the Tool Router's
//                          COMPOSIO_MANAGE_CONNECTIONS — no "ask the agent" hop).
//
// Both gate on NEXT_PUBLIC_COMPOSIO_CONNECT_ENABLED.

import { useCallback, useEffect, useRef, useState } from "react";

import { isComposioConnectFlagOn } from "@/lib/composio/config";

// ── key management ─────────────────────────────────────────────────────────
export interface UseComposioKey {
  enabled: boolean;
  loading: boolean;
  hasKey: boolean;
  keyPreview: string | null;
  /** Save (validate + store) a pasted key. Resolves { ok, message? }. */
  save: (key: string) => Promise<{ ok: boolean; message?: string }>;
  /** Remove the stored key. */
  remove: () => Promise<boolean>;
  refresh: () => void;
  /** Set when the last load failed. Until a load succeeds, hasKey is not a verdict. */
  error?: string | null;
}

export function useComposioKey(): UseComposioKey {
  const enabled = isComposioConnectFlagOn();
  const [loading, setLoading] = useState<boolean>(enabled);
  const [hasKey, setHasKey] = useState(false);
  const [keyPreview, setKeyPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const keyReqRef = useRef(0);
  const keyAbortRef = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    if (!enabled) return;
    const reqId = ++keyReqRef.current;
    keyAbortRef.current?.abort();
    const controller = new AbortController();
    keyAbortRef.current = controller;
    fetch("/api/account/composio/key", { cache: "no-store", signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`composio key load failed: ${r.status}`);
        return r.json();
      })
      .then((j) => {
        if (reqId !== keyReqRef.current) return;
        setHasKey(Boolean(j?.data?.hasKey));
        setKeyPreview(j?.data?.keyPreview ?? null);
        setError(null);
      })
      // A failed load keeps the last known key state instead of reading as "no key".
      .catch((err) => {
        if (reqId !== keyReqRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError("Couldn't load your Composio key status. Try again.");
      })
      .finally(() => {
        if (reqId === keyReqRef.current) setLoading(false);
      });
  }, [enabled]);

  useEffect(() => {
    refresh();
    return () => {
      keyReqRef.current += 1;
      keyAbortRef.current?.abort();
    };
  }, [refresh]);

  const save = useCallback(
    async (key: string): Promise<{ ok: boolean; message?: string }> => {
      try {
        const res = await fetch("/api/account/composio/key", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key }),
          cache: "no-store",
        });
        const j = (await res.json().catch(() => null)) as
          | { data?: { hasKey?: boolean; keyPreview?: string | null }; error?: string; message?: string }
          | null;
        if (res.ok && j?.data?.hasKey) {
          setHasKey(true);
          setKeyPreview(j.data.keyPreview ?? null);
          return { ok: true };
        }
        return { ok: false, message: j?.error || j?.message || "That key was rejected." };
      } catch {
        return { ok: false, message: "Couldn't save the key. Try again." };
      }
    },
    [],
  );

  const remove = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch("/api/account/composio/key", { method: "DELETE", cache: "no-store" });
      if (res.ok) {
        setHasKey(false);
        setKeyPreview(null);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  return { enabled, loading, hasKey, keyPreview, save, remove, refresh, error };
}

// ── connect launcher ───────────────────────────────────────────────────────
export interface UseComposioConnect {
  enabled: boolean;
  /** Slug currently being launched (for a per-tile spinner), or null. */
  launching: string | null;
  /** Open the hosted Composio OAuth for a toolkit slug. Resolves { ok, message? }. */
  launch: (toolkitSlug: string) => Promise<{ ok: boolean; message?: string }>;
}

export function useComposioConnect(): UseComposioConnect {
  const enabled = isComposioConnectFlagOn();
  const [launching, setLaunching] = useState<string | null>(null);

  const launch = useCallback(
    async (toolkitSlug: string): Promise<{ ok: boolean; message?: string }> => {
      if (!enabled) return { ok: false };
      const slug = toolkitSlug.trim().toLowerCase();
      if (!slug) return { ok: false };
      // Open a blank popup SYNCHRONOUSLY (on the click) so it isn't blocked, then
      // point it at the login link once the server returns it.
      const popup =
        typeof window !== "undefined"
          ? window.open("", "composio_connect", "width=560,height=720")
          : null;
      if (popup) {
        try { popup.opener = null; } catch {}
      }
      setLaunching(slug);
      try {
        const timeoutSignal =
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(20_000)
            : undefined;
        const res = await fetch("/api/account/composio/connect-link", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toolkitSlug: slug }),
          cache: "no-store",
          ...(timeoutSignal ? { signal: timeoutSignal } : {}),
        });
        const j = (await res.json().catch(() => null)) as
          | { data?: { redirectUrl?: string }; error?: string; message?: string }
          | null;
        const url = j?.data?.redirectUrl;
        let safeUrl: string | null = null;
        if (url) {
          try {
            const parsed = new URL(url);
            if (parsed.protocol === "https:") safeUrl = parsed.toString();
          } catch {
            safeUrl = null;
          }
        }
        if (!res.ok || !safeUrl) {
          popup?.close();
          return { ok: false, message: j?.error || j?.message || "Couldn't start that connection." };
        }
        if (popup) {
          try {
            popup.opener = null;
          } catch {
            // ignore cross-origin opener restriction
          }
          popup.location.href = safeUrl;
        } else if (typeof window !== "undefined") {
          window.location.href = safeUrl;
        }
        return { ok: true };
      } catch {
        popup?.close();
        return { ok: false, message: "Couldn't start that connection." };
      } finally {
        setLaunching(null);
      }
    },
    [enabled],
  );

  return { enabled, launching, launch };
}

// ── connected apps ─────────────────────────────────────────────────────────
export interface UseComposioConnectedApps {
  /** Toolkit slugs the user has an ACTIVE connection for (lowercase). */
  apps: Set<string>;
  loading: boolean;
  refresh: () => void;
  /** Set when the last load failed. The apps set then holds the last known list, not an empty one. */
  error?: string | null;
}

export function useComposioConnectedApps(): UseComposioConnectedApps {
  const enabled = isComposioConnectFlagOn();
  const [apps, setApps] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<string | null>(null);

  const appsReqRef = useRef(0);
  const appsAbortRef = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    if (!enabled) return;
    const reqId = ++appsReqRef.current;
    appsAbortRef.current?.abort();
    const controller = new AbortController();
    appsAbortRef.current = controller;
    fetch("/api/account/composio/connected-apps", { cache: "no-store", signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`composio connected-apps load failed: ${r.status}`);
        return r.json();
      })
      .then((j) => {
        if (reqId !== appsReqRef.current) return;
        const list = j?.data?.apps;
        if (!Array.isArray(list)) throw new Error("composio connected-apps payload has no apps list");
        setApps(new Set(list.filter((s: unknown): s is string => typeof s === "string")));
        setError(null);
      })
      // A failed load keeps the last known apps instead of reading as "no connected apps".
      .catch((err) => {
        if (reqId !== appsReqRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError("Couldn't load your connected apps. Try again.");
      })
      .finally(() => {
        if (reqId === appsReqRef.current) setLoading(false);
      });
  }, [enabled]);

  useEffect(() => {
    refresh();
    if (!enabled || typeof window === "undefined") {
      return () => {
        appsReqRef.current += 1;
        appsAbortRef.current?.abort();
      };
    }
    // The OAuth completes in a popup; when the user returns to this tab, re-check.
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      appsReqRef.current += 1;
      appsAbortRef.current?.abort();
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, refresh]);

  return { apps, loading, refresh, error };
}
