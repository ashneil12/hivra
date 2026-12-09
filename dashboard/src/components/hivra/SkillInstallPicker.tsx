"use client";

// SkillInstallPicker — a modal over HivraSkills that lets the user browse the
// curated catalog and one-click install skills onto this box. The diff
// (Installed vs Available) is computed against the live box /api/skills list.
// Install is a POST to the in-app installer route, which SSHes the SKILL.md onto
// the box (the box has no skills write endpoint). On success the parent reloads
// its installed list.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { Loader2, Check, Plus, X, Sparkles } from "lucide-react";

import { listBoxSkills } from "@/lib/hivra/agent-api";
import { isCuratedSkillInstalled } from "@/lib/hivra/curated-skill-match";
import { SafePortal } from "@/components/ui/SafePortal";
import { useInfrastructureDialog } from "@/components/infrastructure/useInfrastructureDialog";
import { readJson } from "@/lib/client/read-json";

// Portaled above the app chrome (mobile header z60, bottom bar z80). The overlay
// covers only the visible viewport, so the close button and footer stay reachable.
const OVERLAY_Z = 1000;
const MODAL_MAX_HEIGHT = "min(760px, calc(var(--workspace-viewport-height, 100dvh) - 40px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)))";
const PICKER_CSS = `
@media (max-width: 767px) {
  .skill-picker-footer { padding-bottom: calc(14px + env(safe-area-inset-bottom, 0px)) !important; }
}
@media (max-width: 479px) {
  .skill-picker-actions { flex-wrap: wrap; width: 100%; }
  .skill-picker-actions > button { flex: 1 1 100%; justify-content: center; }
}
`;

const mono: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 10,
  textTransform: "uppercase",
  letterSpacing: "0.16em",
  opacity: 0.62,
};

interface SkillMeta {
  id: string;
  name: string;
  description: string;
  category: string | null;
  installedAs: string | null;
}

export function SkillInstallPicker({
  agentId,
  boxUrl,
  token,
  onClose,
  onInstalled,
}: {
  agentId: string;
  boxUrl: string;
  token?: string | null;
  onClose: () => void;
  onInstalled: () => void;
}) {
  const [catalog, setCatalog] = useState<SkillMeta[] | null>(null);
  const [installedNames, setInstalledNames] = useState<{ name: string }[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const installingRef = useRef(false);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;
    setLoadError(null);
    setCatalog(null);
    try {
      const [catRes, boxSkills] = await Promise.all([
        fetch(`/api/hivra/agents/${encodeURIComponent(agentId)}/skills/install`, { cache: "no-store", signal: controller.signal }),
        listBoxSkills(boxUrl, token),
      ]);
      const j = await readJson(catRes);
      if (!mountedRef.current || seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (!catRes.ok || !j || j.success !== true) {
        setLoadError((j?.error as string) || `Couldn't load the skill catalog (${catRes.status})`);
        setCatalog([]);
        return;
      }
      const d = j.data as { supported?: boolean; skills?: SkillMeta[] };
      setCatalog(d.skills || []);
      setInstalledNames((boxSkills || []).map((s) => ({ name: s.name })));
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current || controller.signal.aborted) return;
      setLoadError(e instanceof Error ? e.message : "Network error loading skills");
      setCatalog([]);
    }
  }, [agentId, boxUrl, token]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, [load]);

  // Decorate each catalog entry with its installed state (live diff).
  const decorated = useMemo(() => {
    if (!catalog) return [];
    return catalog
      .map((s) => ({ ...s, installed: isCuratedSkillInstalled(s, installedNames) }))
      .sort((a, b) => {
        // Available first, then alphabetical.
        if (a.installed !== b.installed) return a.installed ? 1 : -1;
        return a.name.localeCompare(b.name);
      });
  }, [catalog, installedNames]);

  const availableCount = decorated.filter((s) => !s.installed).length;

  const toggle = useCallback((id: string, installed: boolean) => {
    if (installed) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const install = useCallback(async () => {
    if (installingRef.current || selected.size === 0) return;
    installingRef.current = true;
    setInstalling(true);
    setInstallError(null);
    try {
      const r = await fetch(`/api/hivra/agents/${encodeURIComponent(agentId)}/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skillIds: Array.from(selected) }),
      });
      const j = await readJson(r);
      if (!mountedRef.current) return;
      if (!r.ok || !j || j.success !== true) {
        setInstallError((j?.error as string) || `Install failed (${r.status})`);
        return;
      }
      setSelected(new Set());
      onInstalled(); // parent refreshes its installed list
      onClose();
    } catch (e) {
      if (mountedRef.current) setInstallError(e instanceof Error ? e.message : "Network error during install");
    } finally {
      installingRef.current = false;
      if (mountedRef.current) setInstalling(false);
    }
  }, [agentId, selected, onInstalled, onClose]);

  return (
    <SafePortal>
      <style>{PICKER_CSS}</style>
      <PickerDialog onClose={onClose} closeOnEscape={!installing}>
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            width: "min(720px, 100%)",
            maxHeight: MODAL_MAX_HEIGHT,
            display: "flex",
            flexDirection: "column",
            background: "var(--hg-glass-strong)",
            backdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)",
            WebkitBackdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)",
            border: "1px solid var(--hg-stroke)",
            borderRadius: 20,
            overflow: "hidden",
            boxShadow: 'var(--hg-shadow-lg)',
          }}
        >
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, padding: "20px 22px 14px", borderBottom: "1px solid var(--etched-border)" }}>
            <div>
              <div className="mono" style={{ ...mono, marginBottom: 6 }}>Add skills</div>
              <h3 className="serif" style={{ fontSize: "clamp(1.2rem, 3vw, 1.6rem)", fontWeight: 600, margin: 0, color: "var(--ink-black)" }}>
                Curated catalog
              </h3>
              <p style={{ fontSize: 12.5, color: "var(--text-secondary)", margin: "6px 0 0", lineHeight: 1.5, maxWidth: 460 }}>
                Pick skills to install onto this agent. Each install writes the skill onto the box — the agent keeps it for good.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              style={{ border: "1px solid var(--etched-border)", background: "transparent", color: "var(--text-secondary)", padding: 0, minWidth: 44, minHeight: 44, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
            >
              <X size={16} />
            </button>
          </div>

          <div style={{ overflowY: "auto", overscrollBehavior: "contain", padding: "16px 22px", flex: 1, minHeight: 0 }}>
            {catalog === null ? (
              <div style={{ padding: 48, textAlign: "center" }}><ThinkingOrb size={32} state="searching" label="Loading" /></div>
            ) : loadError ? (
              <div style={{ border: "1px dashed var(--etched-border)", padding: "24px 20px", textAlign: "center", color: "var(--hg-bad)", fontSize: 13.5 }}>
                {loadError}
                <div style={{ marginTop: 12 }}>
                  <button type="button" onClick={() => void load()} style={{ border: "1px solid var(--etched-border)", background: "transparent", color: "var(--ink-black)", padding: "6px 14px", minHeight: 40, cursor: "pointer", fontSize: 12.5 }}>Retry</button>
                </div>
              </div>
            ) : decorated.length === 0 ? (
              <div style={{ border: "1px dashed var(--etched-border)", padding: "28px 20px", textAlign: "center", color: "var(--text-muted)", fontSize: 13.5 }}>
                No installable skills in the catalog.
              </div>
            ) : (
              <div style={{ display: "grid", gap: 10 }}>
                {decorated.map((s) => {
                  const checked = selected.has(s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={s.installed}
                      onClick={() => toggle(s.id, s.installed)}
                      aria-pressed={checked}
                      style={{
                        textAlign: "left",
                        border: `1px solid ${checked ? "var(--gold-leaf)" : "var(--etched-border)"}`,
                        background: checked ? "var(--hg-fill-2)" : "var(--hg-fill-1)",
                        padding: "12px 14px",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 12,
                        cursor: s.installed ? "default" : "pointer",
                        opacity: s.installed ? 0.62 : 1,
                        minWidth: 0,
                      }}
                    >
                      <span style={{ marginTop: 2, flexShrink: 0, width: 16, height: 16, display: "inline-flex", alignItems: "center", justifyContent: "center", color: "var(--gold-leaf)" }}>
                        {s.installed ? <Check size={14} /> : checked ? <Check size={14} /> : <Sparkles size={13} style={{ opacity: 0.5 }} />}
                      </span>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong className="serif" style={{ fontSize: 15.5, fontWeight: 600, color: "var(--ink-black)" }}>{s.name}</strong>
                          <span className="mono" style={{ ...mono, fontSize: 9, opacity: 0.85, color: s.installed ? "var(--text-muted)" : "var(--gold-leaf)" }}>
                            {s.installed ? "Installed" : "Available"}
                          </span>
                          {s.category ? <span className="mono" style={{ ...mono, fontSize: 9 }}>{s.category}</span> : null}
                        </span>
                        <span style={{ display: "block", fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5, marginTop: 4 }}>
                          {s.description || "No description."}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="skill-picker-footer" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "14px 22px", borderTop: "1px solid var(--etched-border)", flexWrap: "wrap" }}>
            <div className="mono" style={{ ...mono, opacity: 0.7 }}>
              {installError ? <span style={{ color: "var(--hg-bad)", textTransform: "none", letterSpacing: 0, fontSize: 12 }}>{installError}</span>
                : catalog && !loadError ? `${selected.size} selected · ${availableCount} available` : ""}
            </div>
            <div className="skill-picker-actions" style={{ display: "flex", gap: 8 }}>
              <button type="button" onClick={onClose} disabled={installing} style={{ border: "1px solid var(--etched-border)", background: "transparent", color: "var(--text-secondary)", padding: "8px 16px", minHeight: 44, cursor: installing ? "default" : "pointer", fontSize: 13 }}>
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void install()}
                disabled={installing || selected.size === 0}
                style={{
                  border: "1px solid var(--gold-leaf)",
                  background: selected.size === 0 || installing ? "transparent" : "var(--gold-leaf)",
                  color: selected.size === 0 || installing ? "var(--text-muted)" : "var(--hg-on-accent)",
                  padding: "8px 18px",
                  minHeight: 44,
                  cursor: installing || selected.size === 0 ? "default" : "pointer",
                  fontSize: 13,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 7,
                }}
              >
                {installing ? <Loader2 size={13} style={{ animation: "spin 1s linear infinite" }} /> : <Plus size={13} />}
                {installing ? "Installing…" : `Install${selected.size ? ` ${selected.size}` : ""}`}
              </button>
            </div>
          </div>
        </div>
      </PickerDialog>
    </SafePortal>
  );
}

// Mounted inside the portal so the hook sees the dialog node: focus moves in,
// Tab stays inside, Escape closes (not mid-install), and focus returns to the trigger.
function PickerDialog({ onClose, closeOnEscape, children }: { onClose: () => void; closeOnEscape: boolean; children: React.ReactNode }) {
  const dialogRef = useInfrastructureDialog({ onClose, closeOnEscape });
  return (
    <div
      ref={dialogRef as React.RefObject<HTMLDivElement>}
      role="dialog"
      aria-modal="true"
      aria-label="Add skills"
      tabIndex={-1}
      onClick={onClose}
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        height: "var(--workspace-viewport-height, 100dvh)",
        zIndex: OVERLAY_Z,
        background: 'color-mix(in srgb, var(--hg-bg) 40%, transparent)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)',
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        boxSizing: "border-box",
        outline: "none",
      }}
    >
      {children}
    </div>
  );
}
