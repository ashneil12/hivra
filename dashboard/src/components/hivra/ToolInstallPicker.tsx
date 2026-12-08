"use client";

// ToolInstallPicker — a modal that lets the user browse the curated TOOL catalog
// and one-click attach a tool to this box. A tool is an MCP server (+ optional
// credentials + teaching skills); installed-vs-available is diffed against the
// live box MCP list (a tool is installed iff its mcpName is a connected server).
// Install POSTs to the in-app tools route (which SSHes the MCP config + skills
// onto the box); remove DELETEs it. Each card is self-contained — its own env
// inputs, its own action — so a keyless tool installs in one click and a keyed
// tool blocks until its required fields are filled.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { Loader2, Check, Plus, X, Wrench, Trash2 } from "lucide-react";

import { listBoxMcp } from "@/lib/hivra/agent-api";
import { SafePortal } from "@/components/ui/SafePortal";
import { useInfrastructureDialog } from "@/components/infrastructure/useInfrastructureDialog";
import { readJson } from "@/lib/client/read-json";

// Portaled above the app chrome (mobile header z60, bottom bar z80). The overlay
// covers only the visible viewport, so with the keyboard open the panel centres
// in the visible band and the close button and footer stay reachable.
const OVERLAY_Z = 1000;
const MODAL_MAX_HEIGHT = "min(760px, calc(var(--workspace-viewport-height, 100dvh) - 40px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)))";
// A short visible viewport (keyboard open, landscape phone) drops the intro so the
// credential fields keep the scroll room.
const PICKER_CSS = `
.tool-picker-overlay { container: tool-picker / size; }
@container tool-picker (max-height: 520px) {
  .tool-picker-intro { display: none; }
}
`;

const mono: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 10,
  textTransform: "uppercase",
  letterSpacing: "0.16em",
  opacity: 0.62,
};

interface ToolEnvFieldMeta {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  placeholder?: string;
}
interface ToolMeta {
  id: string;
  name: string;
  description: string;
  category: string;
  trust: "builtin" | "trusted" | "community";
  mcpName: string;
  env: ToolEnvFieldMeta[];
  skillCount: number;
}

export function ToolInstallPicker({
  agentId,
  boxUrl,
  token,
  onClose,
  onChanged,
}: {
  agentId: string;
  boxUrl: string;
  token?: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [catalog, setCatalog] = useState<ToolMeta[] | null>(null);
  const [installedNames, setInstalledNames] = useState<Set<string>>(new Set());
  const [loadError, setLoadError] = useState<string | null>(null);
  // Per-tool env input values, keyed `${toolId}:${envKey}`.
  const [envValues, setEnvValues] = useState<Record<string, string>>({});
  // Which tool is mid-action, and the last per-tool error.
  const [acting, setActing] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const actingRef = useRef(false);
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
      const [catRes, boxMcp] = await Promise.all([
        fetch(`/api/hivra/agents/${encodeURIComponent(agentId)}/tools`, { cache: "no-store", signal: controller.signal }),
        listBoxMcp(boxUrl, token),
      ]);
      const j = await readJson(catRes);
      if (!mountedRef.current || seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (!catRes.ok || !j || j.success !== true) {
        setLoadError((j?.error as string) || `Couldn't load the tool catalog (${catRes.status})`);
        setCatalog([]);
        return;
      }
      const d = j.data as { supported?: boolean; tools?: ToolMeta[] };
      setCatalog(d.tools || []);
      setInstalledNames(new Set((boxMcp.servers || []).map((s) => s.name)));
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current || controller.signal.aborted) return;
      setLoadError(e instanceof Error ? e.message : "Network error loading tools");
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

  const decorated = useMemo(() => {
    if (!catalog) return [];
    return catalog
      .map((t) => ({ ...t, installed: installedNames.has(t.mcpName) }))
      .sort((a, b) => {
        if (a.installed !== b.installed) return a.installed ? 1 : -1;
        return a.name.localeCompare(b.name);
      });
  }, [catalog, installedNames]);

  const availableCount = decorated.filter((t) => !t.installed).length;
  // Escape would drop typed credentials without a prompt, so it only closes an untouched picker.
  const hasTypedCredentials = Object.values(envValues).some((value) => value !== "");

  const setEnv = useCallback((toolId: string, key: string, val: string) => {
    setEnvValues((prev) => ({ ...prev, [`${toolId}:${key}`]: val }));
  }, []);

  const missingRequired = useCallback(
    (t: ToolMeta): boolean =>
      t.env.some((f) => f.required && !(envValues[`${t.id}:${f.key}`] || "").trim()),
    [envValues],
  );

  const install = useCallback(
    async (t: ToolMeta) => {
      if (actingRef.current) return;
      actingRef.current = true;
      setActing(t.id);
      setRowError((p) => ({ ...p, [t.id]: "" }));
      try {
        const env: Record<string, string> = {};
        for (const f of t.env) {
          const v = (envValues[`${t.id}:${f.key}`] || "").trim();
          if (v) env[f.key] = v;
        }
        const r = await fetch(`/api/hivra/agents/${encodeURIComponent(agentId)}/tools`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tools: [{ id: t.id, env }] }),
        });
        const j = await readJson(r);
        if (!mountedRef.current) return;
        if (!r.ok || !j || j.success !== true) {
          setRowError((p) => ({ ...p, [t.id]: (j?.error as string) || `Install failed (${r.status})` }));
          return;
        }
        setInstalledNames((prev) => new Set(prev).add(t.mcpName));
        // Drop the plaintext secret from React state now it's on the box — a later
        // Remove re-renders empty inputs; a re-install can't resend a stale value.
        setEnvValues((prev) => {
          const next = { ...prev };
          for (const f of t.env) delete next[`${t.id}:${f.key}`];
          return next;
        });
        onChanged();
      } catch (e) {
        if (mountedRef.current) setRowError((p) => ({ ...p, [t.id]: e instanceof Error ? e.message : "Network error" }));
      } finally {
        actingRef.current = false;
        if (mountedRef.current) setActing(null);
      }
    },
    [agentId, envValues, onChanged],
  );

  const remove = useCallback(
    async (t: ToolMeta) => {
      if (actingRef.current) return;
      actingRef.current = true;
      setActing(t.id);
      setRowError((p) => ({ ...p, [t.id]: "" }));
      try {
        const r = await fetch(`/api/hivra/agents/${encodeURIComponent(agentId)}/tools/${encodeURIComponent(t.id)}`, {
          method: "DELETE",
        });
        const j = await readJson(r);
        if (!mountedRef.current) return;
        if (!r.ok || !j || j.success !== true) {
          setRowError((p) => ({ ...p, [t.id]: (j?.error as string) || `Remove failed (${r.status})` }));
          return;
        }
        setInstalledNames((prev) => {
          const next = new Set(prev);
          next.delete(t.mcpName);
          return next;
        });
        onChanged();
      } catch (e) {
        if (mountedRef.current) setRowError((p) => ({ ...p, [t.id]: e instanceof Error ? e.message : "Network error" }));
      } finally {
        actingRef.current = false;
        if (mountedRef.current) setActing(null);
      }
    },
    [agentId, onChanged],
  );

  const inputStyle: React.CSSProperties = {
    padding: "10px 12px",
    minHeight: 44,
    border: "1px solid var(--etched-border)",
    background: "var(--hg-fill-1)",
    color: "var(--ink-black)",
    fontSize: 12,
    fontFamily: "var(--font-mono)",
    outline: "none",
    minWidth: 0,
    width: "100%",
    boxSizing: "border-box",
  };

  return (
    <SafePortal>
      <style>{PICKER_CSS}</style>
      <PickerDialog onClose={onClose} closeOnEscape={acting === null && !hasTypedCredentials}>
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
              <div className="mono" style={{ ...mono, marginBottom: 6 }}>Add tools</div>
              <h3 className="serif" style={{ fontSize: "clamp(1.2rem, 3vw, 1.6rem)", fontWeight: 600, margin: 0, color: "var(--ink-black)" }}>
                Tool catalog
              </h3>
              <p className="tool-picker-intro" style={{ fontSize: 12.5, color: "var(--text-secondary)", margin: "6px 0 0", lineHeight: 1.5, maxWidth: 480 }}>
                Attach a capability to this agent — each tool wires up an MCP server (and any teaching skills) on the box. Credentials stay on the box and are never shown back here.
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
                No installable tools in the catalog yet.
              </div>
            ) : (
              <div style={{ display: "grid", gap: 10 }}>
                {decorated.map((t) => {
                  const busy = acting === t.id;
                  const blocked = !t.installed && missingRequired(t);
                  return (
                    <div
                      key={t.id}
                      style={{
                        border: `1px solid ${t.installed ? "var(--gold-leaf)" : "var(--etched-border)"}`,
                        background: t.installed ? "var(--hg-fill-2)" : "var(--hg-fill-1)",
                        padding: "12px 14px",
                        display: "grid",
                        gap: 10,
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "flex-start", gap: 12, minWidth: 0 }}>
                        <span style={{ marginTop: 2, flexShrink: 0, width: 16, height: 16, display: "inline-flex", alignItems: "center", justifyContent: "center", color: "var(--gold-leaf)" }}>
                          {t.installed ? <Check size={14} /> : <Wrench size={13} style={{ opacity: 0.5 }} />}
                        </span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <strong className="serif" style={{ fontSize: 15.5, fontWeight: 600, color: "var(--ink-black)" }}>{t.name}</strong>
                            <span className="mono" style={{ ...mono, fontSize: 9, opacity: 0.85, color: t.installed ? "var(--text-muted)" : "var(--gold-leaf)" }}>
                              {t.installed ? "Installed" : "Available"}
                            </span>
                            <span className="mono" style={{ ...mono, fontSize: 9 }}>{t.category}</span>
                            {t.skillCount > 0 ? <span className="mono" style={{ ...mono, fontSize: 9 }}>+{t.skillCount} skill{t.skillCount > 1 ? "s" : ""}</span> : null}
                          </div>
                          <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5, marginTop: 4 }}>
                            {t.description}
                          </div>
                        </div>
                      </div>

                      {/* Credential inputs — only when not yet installed and the tool needs them. */}
                      {!t.installed && t.env.length > 0 ? (
                        <div style={{ display: "grid", gap: 7, paddingLeft: 28 }}>
                          {t.env.map((f) => (
                            <label key={f.key} style={{ display: "grid", gap: 3 }}>
                              <span className="mono" style={{ ...mono, fontSize: 9, opacity: 0.8 }}>
                                {f.label}{f.required ? " *" : " (optional)"}
                              </span>
                              <input
                                type={f.secret ? "password" : "text"}
                                autoComplete={f.secret ? "new-password" : "off"}
                                autoCapitalize="none"
                                autoCorrect="off"
                                spellCheck={false}
                                value={envValues[`${t.id}:${f.key}`] || ""}
                                onChange={(e) => setEnv(t.id, f.key, e.target.value)}
                                placeholder={f.placeholder || f.key}
                                style={inputStyle}
                              />
                            </label>
                          ))}
                        </div>
                      ) : null}

                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, paddingLeft: 28 }}>
                        <span style={{ fontSize: 11.5, color: "var(--hg-bad)", minHeight: 14 }}>{rowError[t.id] || ""}</span>
                        {t.installed ? (
                          <button
                            type="button"
                            disabled={acting !== null}
                            onClick={() => void remove(t)}
                            style={{ border: "1px solid var(--etched-border)", background: "transparent", color: "var(--hg-bad)", padding: "6px 14px", minHeight: 40, cursor: busy ? "default" : "pointer", fontSize: 12.5, display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}
                          >
                            {busy ? <Loader2 size={12} style={{ animation: "spin 1s linear infinite" }} /> : <Trash2 size={12} />}
                            Remove
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={acting !== null || blocked}
                            onClick={() => void install(t)}
                            style={{
                              border: "1px solid var(--gold-leaf)",
                              background: busy || blocked ? "transparent" : "var(--gold-leaf)",
                              color: busy || blocked ? "var(--text-muted)" : "var(--hg-on-accent)",
                              padding: "6px 16px",
                              minHeight: 40,
                              flexShrink: 0,
                              cursor: busy || blocked ? "default" : "pointer",
                              fontSize: 12.5,
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                            }}
                          >
                            {busy ? <Loader2 size={12} style={{ animation: "spin 1s linear infinite" }} /> : <Plus size={12} />}
                            Install
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "14px 22px", borderTop: "1px solid var(--etched-border)", flexWrap: "wrap" }}>
            <div className="mono" style={{ ...mono, opacity: 0.7 }}>
              {catalog && !loadError ? `${availableCount} available` : ""}
            </div>
            <button type="button" onClick={onClose} style={{ border: "1px solid var(--etched-border)", background: "transparent", color: "var(--text-secondary)", padding: "8px 16px", minHeight: 44, cursor: "pointer", fontSize: 13 }}>
              Done
            </button>
          </div>
        </div>
      </PickerDialog>
    </SafePortal>
  );
}

// Mounted inside the portal so the hook sees the dialog node: focus moves in,
// Tab stays inside, Escape closes (not mid-request or with typed credentials),
// and focus returns to the trigger.
function PickerDialog({ onClose, closeOnEscape, children }: { onClose: () => void; closeOnEscape: boolean; children: React.ReactNode }) {
  const dialogRef = useInfrastructureDialog({ onClose, closeOnEscape });
  return (
    <div
      ref={dialogRef as React.RefObject<HTMLDivElement>}
      role="dialog"
      aria-modal="true"
      aria-label="Add tools"
      tabIndex={-1}
      onClick={onClose}
      className="tool-picker-overlay"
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
