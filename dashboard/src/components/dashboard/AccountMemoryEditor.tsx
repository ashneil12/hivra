"use client";

// Self-contained editor for the account-level shared memory (Wave 5.1).
// Loads the current blob from GET /api/account/memory and saves via PUT.
// The API stores the canonical (trimmed + clamped) value and echoes it back,
// so we reflect that on save rather than the raw textarea contents.

import { useCallback, useEffect, useRef, useState } from "react";

const MAX_LEN = 4000;

type Status = "idle" | "loading" | "saving" | "saved" | "error";

export function AccountMemoryEditor() {
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loadNonce, setLoadNonce] = useState(0);
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState<string | null>(null);
  const latestContentRef = useRef("");
  const savingRef = useRef(false);
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    (async () => {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      setStatus("loading");
      setError(null);
      try {
        const res = await fetch("/api/account/memory", { cache: "no-store", signal: controller.signal });
        const data = await res.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!res.ok || !data?.success) {
          setError(data?.error || "Couldn't load your memory. Try refreshing.");
          setStatus("error");
          return;
        }
        const loadedContent = typeof data.data?.content === "string" ? data.data.content : "";
        latestContentRef.current = loadedContent;
        setContent(loadedContent);
        setSavedContent(loadedContent);
        setLoaded(true);
        setStatus("idle");
      } catch {
        if (controller.signal.aborted) return;
        setError("Couldn't load your memory. Try refreshing.");
        setStatus("error");
      }
    })();
    return () => {
      mountedRef.current = false;
      controller.abort();
    };
  }, [loadNonce]);

  const save = useCallback(async () => {
    if (!loaded || savingRef.current) return;
    savingRef.current = true;
    const seq = ++saveSeqRef.current;
    const submitted = latestContentRef.current;
    setStatus("saving");
    setError(null);
    try {
      const res = await fetch("/api/account/memory", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: submitted }),
      });
      const data = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== saveSeqRef.current) return;
      if (!res.ok || !data?.success) {
        setError(data?.error || "Save failed. Try again.");
        setStatus("error");
        return;
      }
      const canonical = typeof data.data?.content === "string" ? data.data.content : submitted;
      setSavedContent(canonical);
      if (latestContentRef.current === submitted) {
        latestContentRef.current = canonical;
        setContent(canonical);
        setStatus("saved");
      } else {
        setStatus("idle");
      }
    } catch {
      if (!mountedRef.current || seq !== saveSeqRef.current) return;
      setError("Save failed. Try again.");
      setStatus("error");
    } finally {
      savingRef.current = false;
    }
  }, [loaded]);

  const loading = status === "loading";
  const saving = status === "saving";
  const dirty = loaded && !loading && content !== savedContent;
  const saveDisabled = !loaded || loading || saving || (!dirty && status !== "error");
  const remaining = MAX_LEN - content.length;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
      <label
        htmlFor="account-memory"
        style={{ fontSize: 14, fontWeight: 500, display: "block" }}
      >
        What should all your agents know about you?
      </label>

      <textarea
        id="account-memory"
        value={content}
        maxLength={MAX_LEN}
        disabled={loading || !loaded}
        onChange={(e) => {
          latestContentRef.current = e.target.value;
          setContent(e.target.value);
          if (status === "saved" || status === "error") setStatus("idle");
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            if (!saveDisabled) void save();
          }
        }}
        placeholder={
          loading
            ? "Loading…"
            : "e.g. I run a B2B SaaS for dentists. I prefer concise, direct answers. Always show your work before taking destructive actions."
        }
        rows={10}
        autoCapitalize="sentences"
        style={{
          width: "100%",
          resize: "vertical",
          padding: "1rem",
          fontFamily: "var(--font-mono), monospace",
          fontSize: 13,
          lineHeight: 1.6,
          border: "1px solid var(--etched-border)",
          background: "var(--bg-surface)",
          color: "var(--ink-black)",
          borderRadius: 0,
          opacity: loading || !loaded ? 0.6 : 1,
        }}
      />

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "1rem",
          flexWrap: "wrap",
        }}
      >
        <div style={{ fontSize: 12, minHeight: 18, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          {status === "saved" && !dirty && (
            <span role="status" style={{ color: "var(--hg-ok)" }}>Saved — new agents will start with this.</span>
          )}
          {status === "error" && error && (
            <>
              <span role="alert" style={{ color: "var(--red, var(--hg-bad))" }}>{error}</span>
              {!loaded && (
                <button
                  type="button"
                  onClick={() => setLoadNonce((n) => n + 1)}
                  style={{
                    background: "none",
                    border: "1px solid var(--etched-border)",
                    padding: "4px 10px",
                    fontSize: 11,
                    cursor: "pointer",
                    color: "var(--ink-black)",
                  }}
                >
                  Retry load
                </button>
              )}
            </>
          )}
          {dirty && status !== "error" && (
            <span role="status" style={{ color: "var(--ink-black)", fontWeight: 500 }}>Unsaved changes</span>
          )}
          {(status === "idle" || status === "saving" || dirty) && (
            <span style={{ opacity: 0.5 }}>{remaining} characters left</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span className="mono" style={{ fontSize: 10, opacity: 0.5, letterSpacing: "0.04em" }}>
            ⌘S / Ctrl+S
          </span>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saveDisabled}
            aria-busy={saving || undefined}
            style={{
              padding: "12px 24px",
              background: "var(--ink-black)",
              color: "var(--bg-surface)",
              border: "1px solid var(--ink-black)",
              cursor: saveDisabled ? "not-allowed" : "pointer",
              opacity: saveDisabled ? 0.6 : 1,
              fontFamily: "var(--font-mono), monospace",
              fontSize: 10,
              textTransform: "uppercase",
              letterSpacing: "0.1em",
              fontWeight: 600,
            }}
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>

      <p style={{ fontSize: 12, opacity: 0.55, lineHeight: 1.6, margin: 0 }}>
        Read-only for your agents — they fold this into their starting notes but keep their own
        private memory per agent. Changing it here only affects agents you deploy from now on.
      </p>
    </div>
  );
}
