"use client";

// HivraSkills — lists the agent's installed skills (~/.claude/skills or
// ~/.codex/skills SKILL.md), in the Command Center vocabulary, with a remove
// action. Talks to the box's token-gated /api/skills (+ DELETE /api/skills/:id).
// Add new skills from the Terminal.

import { useCallback, useEffect, useRef, useState } from "react";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { hermesMotion } from "@/components/ui/motion";
import { useGraceCommit } from "@/components/ui/tactile";
import { useParams } from "next/navigation";
import { Loader2, Sparkles, Boxes, Trash2, Plus } from "lucide-react";

import { listBoxSkills, deleteBoxSkill, type BoxSkill } from "@/lib/hivra/agent-api";
import { SkillInstallPicker } from "@/components/hivra/SkillInstallPicker";

const mono: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 10,
  textTransform: "uppercase",
  letterSpacing: "0.16em",
  opacity: 0.62,
};

// The destructive remove control grows to a 44px square on touch screens.
const SKILLS_CSS = `@media (pointer: coarse) { .skill-remove { min-width: 44px; min-height: 44px; } }`;

export function HivraSkills({ boxUrl, token }: { boxUrl: string; token?: string | null }) {
  const params = useParams();
  const rawId = params?.id;
  const agentId = Array.isArray(rawId) ? rawId[0] : (rawId as string | undefined);
  const [skills, setSkills] = useState<BoxSkill[] | null>(null);
  const [removingIds, setRemovingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const mountedRef = useRef(true);
  const removingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(() => {
    void listBoxSkills(boxUrl, token).then((loaded) => {
      if (mountedRef.current) setSkills(loaded);
    });
  }, [boxUrl, token]);

  useEffect(() => {
    load();
  }, [load]);

  const commitRemove = useCallback(
    async (s: BoxSkill) => {
      if (removingIdsRef.current.has(s.id)) return;
      removingIdsRef.current.add(s.id);
      if (mountedRef.current) {
        setRemoveError(null);
        setRemovingIds(new Set(removingIdsRef.current));
      }
      try {
        const res = await deleteBoxSkill(boxUrl, s.id, token);
        if (!mountedRef.current) return;
        if (!res.ok) {
          setRemoveError(res.error || `Could not remove "${s.name}" from this computer.`);
        } else {
          setSkills((prev) => (prev ? prev.filter((x) => x.id !== s.id) : prev));
        }
      } catch (cause) {
        if (!mountedRef.current) return;
        setRemoveError(
          cause instanceof Error && cause.message
            ? cause.message
            : `Could not remove "${s.name}" from this computer.`,
        );
      } finally {
        removingIdsRef.current.delete(s.id);
        if (mountedRef.current) {
          setRemovingIds(new Set(removingIdsRef.current));
        }
      }
    },
    [boxUrl, token],
  );

  const {
    pending: pendingRemove,
    schedule: scheduleRemove,
    cancel: cancelRemove,
    commitNow: commitRemoveNow,
  } = useGraceCommit<BoxSkill>({
    delayMs: hermesMotion.tactile.coyoteUndoMs,
    flushOnUnmount: false,
    onCommit: commitRemove,
  });

  const remove = useCallback(
    (s: BoxSkill) => {
      if (removingIdsRef.current.has(s.id)) return;
      setRemoveError(null);
      scheduleRemove(s);
    },
    [scheduleRemove],
  );

  return (
    <div style={{ maxWidth: 920, margin: "0 auto", padding: "32px 20px", height: "100%", overflowY: "auto" }}>
      <style>{SKILLS_CSS}</style>
      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 16, marginBottom: 6, flexWrap: "wrap" }}>
        <div>
          <div className="mono" style={{ ...mono, marginBottom: 6 }}>Skills</div>
          <h2 className="serif" style={{ fontSize: "clamp(1.6rem, 4vw, 2.2rem)", fontWeight: 600, margin: 0, color: "var(--ink-black)" }}>
            {skills === null ? "Skills" : `${skills.length} installed`}
          </h2>
        </div>
        {agentId ? (
          <button
            type="button"
            onClick={() => setPicking(true)}
            style={{ border: "1px solid var(--gold-leaf)", background: "transparent", color: "var(--ink-black)", padding: "8px 16px", minHeight: 40, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 7, fontSize: 13 }}
          >
            <Plus size={14} style={{ color: "var(--gold-leaf)" }} /> Add skills
          </button>
        ) : null}
      </div>
      <p style={{ fontSize: 13, color: "var(--text-secondary)", margin: "8px 0 22px", lineHeight: 1.6 }}>
        Capabilities the agent can invoke. Add skills from the curated catalog above, or remove one below. Skills live on the box (<span className="mono" style={{ ...mono, textTransform: "none", letterSpacing: 0, fontSize: 12 }}>~/.claude/skills</span>).
      </p>

      {pendingRemove ? (
        <div
          role="status"
          aria-live="polite"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            marginBottom: 14,
            padding: "10px 14px",
            border: "1px solid var(--hg-stroke-strong, var(--etched-border))",
            borderRadius: 10,
            background: "var(--hg-glass)",
            fontSize: 13,
            color: "var(--ink-black)",
          }}
        >
          <span>
            Removing &quot;{pendingRemove.name}&quot;… This deletes the skill folder on this computer.
          </span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              onClick={cancelRemove}
              style={{
                border: "1px solid var(--etched-border)",
                background: "var(--hg-fill-1)",
                color: "var(--ink-black)",
                padding: "6px 12px",
                minHeight: 34,
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Undo
            </button>
            <button
              type="button"
              disabled={removingIds.has(pendingRemove.id)}
              onClick={commitRemoveNow}
              style={{
                border: "1px solid var(--hg-bad)",
                background: "transparent",
                color: "var(--hg-bad)",
                padding: "6px 12px",
                minHeight: 34,
                fontSize: 12,
                fontWeight: 600,
                cursor: removingIds.has(pendingRemove.id) ? "default" : "pointer",
              }}
            >
              Remove now
            </button>
          </div>
        </div>
      ) : null}

      {removeError ? (
        <div
          role="alert"
          style={{
            marginBottom: 14,
            padding: "9px 13px",
            border: "1px solid var(--hg-bad)",
            background: "color-mix(in srgb, var(--hg-bad) 8%, transparent)",
            color: "var(--hg-bad)",
            fontSize: 12.5,
            lineHeight: 1.5,
          }}
        >
          {removeError}
        </div>
      ) : null}

      {skills === null ? (
        <div style={{ padding: 40, textAlign: "center" }}><ThinkingOrb size={32} state="searching" label="Loading" /></div>
      ) : skills.length === 0 ? (
        <div style={{ border: "1px dashed var(--etched-border)", padding: "28px 20px", textAlign: "center", color: "var(--text-muted)", fontSize: 13.5 }}>
          No skills installed yet.
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 300px), 1fr))", gap: 12 }}>
          {skills.map((s) => {
            const isPending = pendingRemove?.id === s.id;
            const isRemoving = removingIds.has(s.id);
            return (
            <div key={s.id} style={{ border: "1px solid var(--hg-stroke)", borderRadius: 14, background: "var(--hg-glass)", backdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)", WebkitBackdropFilter: "blur(var(--hg-glass-blur)) saturate(1.3)", boxShadow: "var(--hg-glass-edge), var(--hg-shadow-sm)", padding: 16, display: "grid", gap: 8, minWidth: 0, opacity: isPending ? 0.48 : 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                <Sparkles size={14} style={{ color: "var(--gold-leaf)", flexShrink: 0 }} />
                <strong className="serif" style={{ fontSize: 17, fontWeight: 600, color: "var(--ink-black)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</strong>
                <button
                  type="button"
                  onClick={() => remove(s)}
                  disabled={isRemoving || isPending}
                  aria-busy={isRemoving || undefined}
                  aria-label="Remove skill"
                  title="Remove skill"
                  className="skill-remove"
                  style={{ border: "1px solid var(--etched-border)", background: "transparent", color: "var(--hg-bad)", padding: "4px 6px", cursor: isRemoving || isPending ? "default" : "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}
                >
                  {isRemoving ? <Loader2 size={12} style={{ animation: "spin 1s linear infinite" }} /> : <Trash2 size={12} />}
                </button>
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5, display: "-webkit-box", WebkitLineClamp: 4, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                {s.description || "No description."}
              </div>
            </div>
            );
          })}
        </div>
      )}
      {skills && skills.length > 0 ? (
        <div className="mono" style={{ ...mono, display: "inline-flex", alignItems: "center", gap: 7, marginTop: 18, opacity: 0.5 }}>
          <Boxes size={12} /> read from the box · skills dir
        </div>
      ) : null}

      {picking && agentId ? (
        <SkillInstallPicker
          agentId={agentId}
          boxUrl={boxUrl}
          token={token}
          onClose={() => setPicking(false)}
          onInstalled={load}
        />
      ) : null}
    </div>
  );
}
