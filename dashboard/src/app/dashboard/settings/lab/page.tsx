"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, FlaskConical, Loader2 } from "lucide-react";

import { DashboardPageShell } from "@/components/layout/DashboardPageShell";

interface LabPreview {
  id: string;
  name: string;
  status: "Private preview";
  summary: string;
}

interface LabState {
  eligible: boolean;
  enabled: boolean;
  enrolledAt: string | null;
  previews: LabPreview[];
}

export default function HivraLabPage() {
  const [lab, setLab] = useState<LabState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const loadAbortRef = useRef<AbortController | null>(null);

  const loadLab = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/settings/hivra-lab", {
        cache: "no-store",
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => null)) as { lab?: LabState; error?: string } | null;
      if (controller.signal.aborted) return;
      if (!res.ok || !data?.lab) {
        throw new Error(data?.error || "Could not load Hivra Lab");
      }
      setLab(data.lab);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Could not load Hivra Lab");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLab();
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [loadLab]);

  const toggle = async () => {
    if (!lab || !lab.eligible || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/settings/hivra-lab", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !lab.enabled }),
      });
      const data = (await res.json().catch(() => ({}))) as { lab?: LabState; error?: string };
      if (!res.ok || !data.lab) {
        setError("Could not update Hivra Lab right now.");
      } else {
        setLab(data.lab);
      }
    } catch {
      setError("Could not update Hivra Lab right now.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <DashboardPageShell maxWidth={824} padding="clamp(1rem, 3vw, 2rem)" topPadding="clamp(1rem, 3vw, 2rem)">
      <div style={{ display: "grid", gap: 20 }}>
        <Link
          href="/dashboard/settings"
          style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--text-secondary)", textDecoration: "none" }}
        >
          <ArrowLeft size={14} aria-hidden="true" /> Back to Settings
        </Link>

        <header style={{ display: "grid", gap: 8 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-secondary)" }}>
            <FlaskConical size={14} aria-hidden="true" /> Early access
          </span>
          <h1 className="serif" style={{ fontSize: "1.8rem", fontWeight: 600, margin: 0 }}>
            Hivra Lab
          </h1>
          <p style={{ margin: 0, fontSize: 14, color: "var(--text-secondary)", lineHeight: 1.6 }}>
            Try upcoming desktops and native apps before they go wide. Everything here is labeled Private preview and stays optional.
          </p>
        </header>

        {error && <p role="alert" style={{ margin: 0, fontSize: 13, color: "var(--danger, #c0392b)" }}>{error}</p>}

        {!lab ? (
          loading ? (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--text-secondary)", fontSize: 14 }}>
              <Loader2 size={16} className="animate-spin" /> Loading Hivra Lab...
            </div>
          ) : (
            <div>
              <button
                type="button"
                onClick={() => void loadLab()}
                style={{
                  minHeight: 38,
                  padding: "0 16px",
                  borderRadius: 999,
                  border: "1px solid var(--etched-border)",
                  background: "transparent",
                  color: "var(--text-primary)",
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Retry
              </button>
            </div>
          )
        ) : (
          <>
            <section
              style={{
                border: "1px solid var(--etched-border)",
                background: "var(--hg-fill-1)",
                borderRadius: 16,
                padding: "1.25rem",
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <div style={{ display: "grid", gap: 4 }}>
                <strong style={{ fontSize: 15 }}>
                  {lab.enabled ? "You are opted into Hivra Lab" : "Hivra Lab is currently off"}
                </strong>
                <span style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  {lab.eligible
                    ? "Your account has early access. Switch this on or off anytime."
                    : "Available with any paid plan or verified holder tier."}
                </span>
              </div>
              {lab.eligible ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={lab.enabled}
                  disabled={busy}
                  onClick={() => void toggle()}
                  style={{
                    minHeight: 38,
                    padding: "0 16px",
                    borderRadius: 999,
                    border: lab.enabled ? "none" : "1px solid var(--etched-border)",
                    background: lab.enabled ? "var(--text-primary)" : "transparent",
                    color: lab.enabled ? "var(--bg-primary, #fff)" : "var(--text-primary)",
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {busy ? "Saving..." : lab.enabled ? "Leave Hivra Lab" : "Join Hivra Lab"}
                </button>
              ) : (
                <Link
                  href="/dashboard/billing"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    minHeight: 38,
                    padding: "0 16px",
                    borderRadius: 999,
                    border: "1px solid var(--etched-border)",
                    color: "var(--text-primary)",
                    textDecoration: "none",
                    fontSize: 13,
                    fontWeight: 600,
                  }}
                >
                  View plans
                </Link>
              )}
            </section>

            <section style={{ display: "grid", gap: 10 }}>
              <h2 style={{ fontSize: 14, fontWeight: 600, margin: 0, color: "var(--text-secondary)" }}>
                What is in Private preview
              </h2>
              <div style={{ display: "grid", gap: 10 }}>
                {lab.previews.map((item) => (
                  <article
                    key={item.id}
                    style={{
                      border: "1px solid var(--etched-border)",
                      background: "var(--hg-fill-1)",
                      borderRadius: 14,
                      padding: "1rem 1.25rem",
                      display: "grid",
                      gap: 4,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <strong style={{ fontSize: 14 }}>{item.name}</strong>
                      <span
                        style={{
                          fontSize: 11,
                          padding: "2px 8px",
                          borderRadius: 999,
                          border: "1px solid var(--etched-border)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        {item.status}
                      </span>
                    </div>
                    <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5 }}>{item.summary}</p>
                  </article>
                ))}
              </div>
            </section>
          </>
        )}
      </div>
    </DashboardPageShell>
  );
}
