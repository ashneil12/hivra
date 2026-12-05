"use client";

import { useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AlertCircle, Bell, CheckCircle2, ShieldAlert } from "lucide-react";

import {
  clearBlockAttention,
  clearCompletedAttention,
  getAttentionInboxSnapshot,
  subscribeAttentionInbox,
  type AttentionInboxItem,
} from "@/lib/attention-inbox-store";

interface NeedsAttentionInboxProps {
  instanceId?: string;
  onSelectItem?: (item: AttentionInboxItem) => void;
  onClearCompleted?: (clearedTabIds: string[]) => void;
}

const EMPTY_SNAPSHOT: AttentionInboxItem[] = [];

export function NeedsAttentionInbox({ instanceId, onSelectItem, onClearCompleted }: NeedsAttentionInboxProps) {
  const allItems = useSyncExternalStore(
    subscribeAttentionInbox,
    getAttentionInboxSnapshot,
    () => EMPTY_SNAPSHOT
  );
  const items = instanceId ? allItems.filter((item) => item.instanceId === instanceId) : allItems;
  const [open, setOpen] = useState(false);
  const isOpen = open && items.length > 0;

  if (items.length === 0) {
    return null;
  }

  const blockedCount = items.filter((i) => i.summary.state === "blocked").length;
  const errorCount = items.filter((i) => i.summary.state === "error").length;

  const pillColor = blockedCount > 0 ? "#fbbf24" : errorCount > 0 ? "#f87171" : "#34d399";
  const pillBorder =
    blockedCount > 0
      ? "rgba(251, 191, 36, 0.35)"
      : errorCount > 0
        ? "rgba(248, 113, 113, 0.35)"
        : "rgba(52, 211, 153, 0.35)";

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div style={{ position: "relative", flexShrink: 0 }} onKeyDown={handleKeyDown}>
      <button
        type="button"
        data-testid="needs-attention-pill"
        aria-expanded={isOpen}
        aria-label={`Needs attention (${items.length})`}
        onClick={() => setOpen((v) => !v)}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          height: 30,
          padding: "0 10px",
          borderRadius: 6,
          border: `1px solid ${pillBorder}`,
          background: "rgba(15, 23, 42, 0.9)",
          color: pillColor,
          fontSize: 11,
          fontWeight: 600,
          cursor: "pointer",
          fontFamily: '"JetBrains Mono", monospace',
        }}
      >
        <Bell size={12} aria-hidden="true" />
        <span>
          {blockedCount > 0
            ? `${blockedCount} waiting`
            : errorCount > 0
              ? `${errorCount} failed`
              : `${items.length} done`}
        </span>
      </button>

      {isOpen && (
        <>
          <div
            aria-hidden="true"
            onClick={() => setOpen(false)}
            style={{ position: "fixed", inset: 0, zIndex: 39 }}
          />
          <div
            role="dialog"
            aria-label="Needs attention inbox"
            data-testid="needs-attention-popover"
            style={{
              position: "absolute",
              right: 0,
              top: 36,
              width: 320,
              maxHeight: 300,
              overflowY: "auto",
              zIndex: 40,
              borderRadius: 8,
              border: "1px solid rgba(148, 163, 184, 0.22)",
              background: "#0b1020",
              boxShadow: "0 12px 32px rgba(0, 0, 0, 0.45)",
              padding: 8,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "2px 6px",
                fontSize: 11,
                color: "#94a3b8",
              }}
            >
              <span>Needs your attention</span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {items.some((item) => item.summary.state !== "blocked") && (
                  <button
                    type="button"
                    data-testid="attention-clear-done"
                    onClick={() => {
                      const cleared = clearCompletedAttention(instanceId);
                      if (cleared.length > 0) {
                        onClearCompleted?.(cleared);
                      }
                      if (blockedCount === 0) {
                        setOpen(false);
                      }
                    }}
                    style={{
                      border: "1px solid rgba(148, 163, 184, 0.24)",
                      borderRadius: 4,
                      background: "rgba(30, 41, 59, 0.7)",
                      color: "#cbd5e1",
                      fontSize: 10,
                      padding: "1px 6px",
                      cursor: "pointer",
                    }}
                  >
                    Clear done
                  </button>
                )}
                <kbd style={{ fontSize: 10, padding: "1px 4px", borderRadius: 4, border: "1px solid rgba(148, 163, 184, 0.25)", color: "#cbd5e1" }}>
                  ⌘⇧A
                </kbd>
                <span>{items.length}</span>
              </span>
            </div>

            {items.map((item) => {
              const Icon =
                item.summary.state === "blocked"
                  ? ShieldAlert
                  : item.summary.state === "error"
                    ? AlertCircle
                    : CheckCircle2;
              const accent =
                item.summary.state === "blocked"
                  ? "#fbbf24"
                  : item.summary.state === "error"
                    ? "#f87171"
                    : "#34d399";

              return (
                <button
                  key={item.key}
                  type="button"
                  data-testid={`attention-item-${item.tabId}`}
                  onClick={() => {
                    onSelectItem?.(item);
                    if (item.summary.state !== "blocked") {
                      clearBlockAttention(item.instanceId, item.tabId);
                    }
                    setOpen(false);
                  }}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    width: "100%",
                    textAlign: "left",
                    padding: "8px 10px",
                    borderRadius: 6,
                    border: "1px solid rgba(148, 163, 184, 0.14)",
                    background: "rgba(15, 23, 42, 0.72)",
                    color: "#f8fafc",
                    cursor: "pointer",
                  }}
                >
                  <Icon size={14} style={{ color: accent, flexShrink: 0, marginTop: 2 }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, display: "flex", gap: 6, alignItems: "center" }}>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {item.tabTitle}
                      </span>
                      {item.summary.app && (
                        <span style={{ fontSize: 10, color: "#94a3b8" }}>{item.summary.app}</span>
                      )}
                      {item.summary.kind && (
                        <span style={{ fontSize: 10, color: accent }}>({item.summary.kind})</span>
                      )}
                    </div>
                    {item.summary.msg && (
                      <div
                        style={{
                          fontSize: 11,
                          color: "#cbd5e1",
                          marginTop: 2,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.summary.msg}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
