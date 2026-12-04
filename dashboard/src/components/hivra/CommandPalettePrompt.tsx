"use client";

import { useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Command, CornerDownLeft, Search, X } from "lucide-react";

import type {
  DeclarativeTerminalAction,
  PalettePromptRequest,
  PalettePromptResponse,
} from "@/lib/terminal-actions";

interface CommandPalettePromptProps {
  open: boolean;
  actions: DeclarativeTerminalAction[];
  activePrompt: PalettePromptRequest | null;
  onClose: () => void;
  onSelectAction: (action: DeclarativeTerminalAction) => void;
  onResolvePrompt: (response: PalettePromptResponse) => void;
}

function matchesTokens(haystack: string, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const tokens = trimmed.split(/\s+/);
  return tokens.every((token) => haystack.includes(token));
}

function CommandPaletteDialog({
  actions,
  activePrompt,
  onClose,
  onSelectAction,
  onResolvePrompt,
}: Omit<CommandPalettePromptProps, "open">) {
  const [query, setQuery] = useState(activePrompt?.value ?? "");
  const [inputValue, setInputValue] = useState(activePrompt?.value ?? "");
  const [selectedIndex, setSelectedIndex] = useState(0);

  const filteredActions = useMemo(() => {
    const q = query.trim();
    if (!q) return actions;
    return actions.filter((action) => {
      const hay = [
        action.title,
        action.name,
        action.description ?? "",
        action.category ?? "",
        action.shortcut ?? "",
        ...(action.keywords ?? []),
      ]
        .join(" ")
        .toLowerCase();
      return matchesTokens(hay, q);
    });
  }, [actions, query]);

  const filteredItems = useMemo(() => {
    if (!activePrompt?.items) return [];
    const q = query.trim();
    if (!q) return activePrompt.items;
    return activePrompt.items.filter((item) =>
      matchesTokens(`${item.title} ${item.subtitle ?? ""} ${item.detail ?? ""}`.toLowerCase(), q)
    );
  }, [activePrompt, query]);

  const isListMode = activePrompt?.kind !== "input" && activePrompt?.kind !== "confirm";
  const listLength = activePrompt?.kind === "pick" ? filteredItems.length : filteredActions.length;
  const clampedIndex = listLength > 0 ? Math.min(selectedIndex, listLength - 1) : -1;

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (activePrompt) {
        onResolvePrompt({ promptId: activePrompt.promptId, cancelled: true });
      } else {
        onClose();
      }
      return;
    }
    if (!isListMode || listLength === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((clampedIndex + 1) % listLength);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((clampedIndex - 1 + listLength) % listLength);
    } else if (event.key === "Enter" && clampedIndex >= 0) {
      event.preventDefault();
      event.stopPropagation();
      if (activePrompt?.kind === "pick") {
        const chosen = filteredItems[clampedIndex];
        if (chosen) {
          onResolvePrompt({ promptId: activePrompt.promptId, cancelled: false, value: chosen.id });
        }
      } else {
        const chosen = filteredActions[clampedIndex];
        if (chosen) {
          onSelectAction(chosen);
        }
      }
    }
  };

  return (
    <div
      role="dialog"
      aria-label={activePrompt ? activePrompt.title : "Terminal command palette"}
      data-testid="terminal-command-palette"
      onKeyDown={handleKeyDown}
      style={{
        position: "absolute",
        top: 12,
        left: "50%",
        transform: "translateX(-50%)",
        width: "min(460px, calc(100% - 24px))",
        zIndex: 50,
        borderRadius: 10,
        border: "1px solid rgba(45, 212, 191, 0.28)",
        background: "rgba(9, 13, 26, 0.97)",
        boxShadow: "0 18px 42px rgba(0, 0, 0, 0.55)",
        color: "#f8fafc",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "10px 12px",
          borderBottom: "1px solid rgba(148, 163, 184, 0.14)",
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, wordBreak: "break-word" }}>
          <Command size={13} style={{ color: "#2dd4bf", flexShrink: 0 }} />
          {activePrompt ? activePrompt.title : "Command Palette"}
        </span>
        <button
          type="button"
          aria-label="Close palette"
          onClick={() => {
            if (activePrompt) {
              onResolvePrompt({ promptId: activePrompt.promptId, cancelled: true });
            } else {
              onClose();
            }
          }}
          style={{ border: "none", background: "transparent", color: "#94a3b8", cursor: "pointer", padding: 2 }}
        >
          <X size={14} />
        </button>
      </div>

      {activePrompt?.kind === "input" ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onResolvePrompt({ promptId: activePrompt.promptId, cancelled: false, value: inputValue });
          }}
          style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}
        >
          <input
            autoFocus
            type="text"
            aria-label={activePrompt.title}
            placeholder={activePrompt.placeholder ?? "Type a value…"}
            value={inputValue}
            onChange={(event) => setInputValue(event.target.value)}
            style={{
              width: "100%",
              padding: "8px 10px",
              borderRadius: 6,
              border: "1px solid rgba(148, 163, 184, 0.24)",
              background: "#050814",
              color: "#f8fafc",
              fontSize: 13,
              fontFamily: '"JetBrains Mono", monospace',
            }}
          />
          <button
            type="submit"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "8px 10px",
              borderRadius: 6,
              border: "1px solid rgba(45, 212, 191, 0.3)",
              background: "rgba(45, 212, 191, 0.12)",
              color: "#99f6e4",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            <span>{activePrompt.confirmLabel ?? `Use "${inputValue}"`}</span>
            <CornerDownLeft size={13} />
          </button>
        </form>
      ) : activePrompt?.kind === "confirm" ? (
        <div style={{ padding: 12, display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button
            type="button"
            onClick={() => onResolvePrompt({ promptId: activePrompt.promptId, cancelled: true, confirmed: false })}
            style={{
              padding: "7px 12px",
              borderRadius: 6,
              border: "1px solid rgba(148, 163, 184, 0.2)",
              background: "transparent",
              color: "#cbd5e1",
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            autoFocus
            type="button"
            onClick={() => onResolvePrompt({ promptId: activePrompt.promptId, cancelled: false, confirmed: true })}
            style={{
              padding: "7px 12px",
              borderRadius: 6,
              border: "1px solid rgba(45, 212, 191, 0.35)",
              background: "rgba(45, 212, 191, 0.16)",
              color: "#99f6e4",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            {activePrompt.confirmLabel ?? "Confirm"}
          </button>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "8px 12px",
              borderBottom: "1px solid rgba(148, 163, 184, 0.12)",
            }}
          >
            <Search size={13} style={{ color: "#64748b" }} />
            <input
              autoFocus
              type="text"
              aria-label="Filter commands"
              placeholder={activePrompt?.placeholder ?? "Search actions…"}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelectedIndex(0);
              }}
              style={{ flex: 1, border: "none", outline: "none", background: "transparent", color: "#f8fafc", fontSize: 12 }}
            />
          </div>
          <div style={{ maxHeight: 240, overflowY: "auto", padding: 6, display: "flex", flexDirection: "column", gap: 4 }}>
            {activePrompt?.kind === "pick"
              ? filteredItems.map((item, idx) => {
                  const isSelected = idx === clampedIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-selected={isSelected ? "true" : "false"}
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => onResolvePrompt({ promptId: activePrompt.promptId, cancelled: false, value: item.id })}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 8,
                        textAlign: "left",
                        padding: "7px 10px",
                        borderRadius: 6,
                        border: isSelected ? "1px solid rgba(45, 212, 191, 0.35)" : "1px solid transparent",
                        background: isSelected ? "rgba(45, 212, 191, 0.14)" : "rgba(15, 23, 42, 0.55)",
                        color: "#f8fafc",
                        cursor: "pointer",
                      }}
                    >
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>{item.title}</div>
                        {item.subtitle && <div style={{ fontSize: 11, color: "#94a3b8" }}>{item.subtitle}</div>}
                      </div>
                      {item.detail && <span style={{ fontSize: 11, color: "#64748b" }}>{item.detail}</span>}
                    </button>
                  );
                })
              : filteredActions.map((action, idx) => {
                  const isSelected = idx === clampedIndex;
                  return (
                    <button
                      key={action.name}
                      type="button"
                      data-testid={`palette-action-${action.name}`}
                      data-selected={isSelected ? "true" : "false"}
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => onSelectAction(action)}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        textAlign: "left",
                        padding: "7px 10px",
                        borderRadius: 6,
                        border: isSelected ? "1px solid rgba(45, 212, 191, 0.35)" : "1px solid transparent",
                        background: isSelected ? "rgba(45, 212, 191, 0.14)" : "rgba(15, 23, 42, 0.55)",
                        color: "#f8fafc",
                        cursor: "pointer",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%" }}>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>{action.title}</span>
                        {action.shortcut && (
                          <kbd
                            data-testid={`palette-shortcut-${action.name}`}
                            style={{
                              fontSize: 10,
                              fontFamily: '"JetBrains Mono", monospace',
                              padding: "1px 5px",
                              borderRadius: 4,
                              border: "1px solid rgba(148, 163, 184, 0.25)",
                              background: "rgba(15, 23, 42, 0.85)",
                              color: "#94a3b8",
                              flexShrink: 0,
                            }}
                          >
                            {action.shortcut}
                          </kbd>
                        )}
                      </div>
                      {action.description && <div style={{ fontSize: 11, color: "#94a3b8" }}>{action.description}</div>}
                    </button>
                  );
                })}
          </div>
        </div>
      )}
    </div>
  );
}

export function CommandPalettePrompt(props: CommandPalettePromptProps) {
  if (!props.open && !props.activePrompt) {
    return null;
  }
  const dialogKey = props.activePrompt ? `prompt:${props.activePrompt.promptId}` : "palette";
  return (
    <CommandPaletteDialog
      key={dialogKey}
      actions={props.actions}
      activePrompt={props.activePrompt}
      onClose={props.onClose}
      onSelectAction={props.onSelectAction}
      onResolvePrompt={props.onResolvePrompt}
    />
  );
}
