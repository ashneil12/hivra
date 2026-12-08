"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Command,
  Loader2,
  Plus,
  ShieldAlert,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";

import { TerminalPanel } from "@/components/TerminalPanel";
import { CommandPalettePrompt } from "@/components/hivra/CommandPalettePrompt";
import { NeedsAttentionInbox } from "@/components/hivra/NeedsAttentionInbox";
import { useManagedTimeout } from "@/hooks/primitives";
import { useTerminalAttentionCleanup } from "@/hooks/useTerminalAttentionCleanup";
import {
  TerminalNavigationHistory,
  clearBlockAttention,
  clearCompletedAttention,
  getAttentionInboxSnapshot,
  publishBlockAttention,
} from "@/lib/attention-inbox-store";
import { sanitizeDisplayUri, type TabProgramStatusSummary } from "@/lib/program-status";
import {
  BUILTIN_TERMINAL_ACTIONS,
  type DeclarativeTerminalAction,
  type PalettePromptRequest,
  type PalettePromptResponse,
} from "@/lib/terminal-actions";
import {
  openTerminalWorkspaceTab,
  closeTerminalWorkspaceTab,
  readStoredTerminalWorkspaceState,
  renameTerminalWorkspaceTab,
  setTerminalWorkspaceActiveTab,
  writeStoredTerminalWorkspaceState,
  type TerminalWorkspaceState,
} from "@/lib/terminal-workspace-state";

interface ShellTerminalWorkspaceProps {
  instanceId: string;
  isActive: boolean;
}

function syncWorkspaceStatuses(state: TerminalWorkspaceState): TerminalWorkspaceState {
  const nextTabs = state.tabs.map((tab) => ({
    ...tab,
    status: tab.id === state.activeTabId ? ("active" as const) : ("idle" as const),
  }));

  const tabsChanged = nextTabs.some((tab, index) => {
    const previousTab = state.tabs[index];
    return previousTab.status !== tab.status;
  });

  if (!tabsChanged) {
    return state;
  }

  return {
    ...state,
    tabs: nextTabs,
  };
}

function mergeRenderedTabIds(
  currentIds: string[],
  workspace: TerminalWorkspaceState
): string[] {
  const validTabIds = new Set(workspace.tabs.map((tab) => tab.id));
  const nextIds = currentIds.filter((tabId) => validTabIds.has(tabId));

  if (!nextIds.includes(workspace.activeTabId)) {
    nextIds.push(workspace.activeTabId);
  }

  if (nextIds.length === currentIds.length && nextIds.every((tabId, index) => tabId === currentIds[index])) {
    return currentIds;
  }

  return nextIds;
}

// Touch sizing: tabs grow to 44px and only the active tab shows its close
// button (closing stops that shell), with a 44px hit area.
const SHELL_TABS_TOUCH_CSS = `
@media (pointer: coarse) {
  .shell-terminal-tab-button { min-height: 44px !important; padding: 0 12px !important; }
  .shell-terminal-tab-close { width: 44px !important; height: 44px !important; margin-right: 0 !important; }
  .shell-terminal-tab[data-active="false"] .shell-terminal-tab-close { display: none !important; }
  .shell-terminal-new-tab { width: 44px !important; height: 44px !important; }
}`;

function loadInitialWorkspace(instanceId: string): TerminalWorkspaceState {
  return syncWorkspaceStatuses(
    typeof window === "undefined"
      ? readStoredTerminalWorkspaceState(instanceId, {
          getItem: () => null,
        })
      : readStoredTerminalWorkspaceState(instanceId)
  );
}

function createSeededNavHistory(instanceId: string, initialTabId: string): TerminalNavigationHistory {
  const history = new TerminalNavigationHistory();
  history.visit({ instanceId, tabId: initialTabId });
  return history;
}

export function ShellTerminalWorkspace({
  instanceId,
  isActive,
}: ShellTerminalWorkspaceProps) {
  const initialWorkspace = useMemo(() => loadInitialWorkspace(instanceId), [instanceId]);
  const [workspace, setWorkspace] = useState<TerminalWorkspaceState>(initialWorkspace);
  const workspaceRef = useRef<TerminalWorkspaceState>(initialWorkspace);
  const [renderedTabIds, setRenderedTabIds] = useState<string[]>(() => [initialWorkspace.activeTabId]);
  const [programStatuses, setProgramStatuses] = useState<Record<string, TabProgramStatusSummary | null>>({});
  const programStatusesRef = useRef<Record<string, TabProgramStatusSummary | null>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [activePrompt, setActivePrompt] = useState<PalettePromptRequest | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  useManagedTimeout(() => setActionNotice(null), actionNotice ? 2400 : null, actionNotice);
  const pendingFileDownloadRef = useRef<string | null>(null);
  const [navState, setNavState] = useState({ canGoBack: false, canGoForward: false });
  const navHistoryRef = useRef<TerminalNavigationHistory | null>(null);

  useTerminalAttentionCleanup(instanceId);

  useEffect(() => {
    writeStoredTerminalWorkspaceState(instanceId, workspace);
  }, [instanceId, workspace]);

  const ensureNavHistory = useCallback(() => {
    if (!navHistoryRef.current) {
      navHistoryRef.current = createSeededNavHistory(instanceId, workspaceRef.current.activeTabId);
    }
    return navHistoryRef.current;
  }, [instanceId]);

  const syncNavState = useCallback(() => {
    const history = ensureNavHistory();
    setNavState({
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
    });
  }, [ensureNavHistory]);

  const activeTab = useMemo(
    () => workspace.tabs.find((tab) => tab.id === workspace.activeTabId) ?? null,
    [workspace]
  );

  const activateTabInternal = useCallback(
    (tabId: string, recordHistory: boolean) => {
      const nextWorkspace = syncWorkspaceStatuses(
        setTerminalWorkspaceActiveTab(workspaceRef.current, tabId)
      );
      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);
      setRenderedTabIds((currentIds) => mergeRenderedTabIds(currentIds, nextWorkspace));
      if (recordHistory) {
        ensureNavHistory().visit({ instanceId, tabId });
        syncNavState();
      }
    },
    [ensureNavHistory, instanceId, syncNavState]
  );

  const handleOpenTab = useCallback(() => {
    const nextWorkspace = syncWorkspaceStatuses(openTerminalWorkspaceTab(workspaceRef.current));
    workspaceRef.current = nextWorkspace;
    setWorkspace(nextWorkspace);
    setRenderedTabIds((currentIds) => mergeRenderedTabIds(currentIds, nextWorkspace));
    ensureNavHistory().visit({ instanceId, tabId: nextWorkspace.activeTabId });
    syncNavState();
  }, [ensureNavHistory, instanceId, syncNavState]);

  const handleActivateTab = useCallback(
    (tabId: string) => {
      activateTabInternal(tabId, true);
    },
    [activateTabInternal]
  );

  const handleCloseTab = useCallback(
    (tabId: string) => {
      clearBlockAttention(instanceId, tabId);
      setProgramStatuses((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        programStatusesRef.current = next;
        return next;
      });
      setActivePrompt((cur) => (cur?.promptId === `rename_${tabId}` ? null : cur));
      const nextWorkspace = syncWorkspaceStatuses(
        closeTerminalWorkspaceTab(workspaceRef.current, tabId)
      );
      workspaceRef.current = nextWorkspace;
      setWorkspace(nextWorkspace);
      setRenderedTabIds((currentIds) => mergeRenderedTabIds(currentIds, nextWorkspace));
      const history = ensureNavHistory();
      history.remove({ instanceId, tabId });
      history.visit({ instanceId, tabId: nextWorkspace.activeTabId });
      syncNavState();
    },
    [ensureNavHistory, instanceId, syncNavState]
  );

  const handleNavigateBack = useCallback(() => {
    const prev = ensureNavHistory().back();
    syncNavState();
    if (prev && prev.instanceId === instanceId) {
      activateTabInternal(prev.tabId, false);
    }
  }, [activateTabInternal, ensureNavHistory, instanceId, syncNavState]);

  const handleNavigateForward = useCallback(() => {
    const next = ensureNavHistory().forward();
    syncNavState();
    if (next && next.instanceId === instanceId) {
      activateTabInternal(next.tabId, false);
    }
  }, [activateTabInternal, ensureNavHistory, instanceId, syncNavState]);

  const flashActionNotice = useCallback((text: string) => {
    setActionNotice(text);
  }, []);

  const handleJumpNextAttention = useCallback(() => {
    const items = getAttentionInboxSnapshot().filter((item) => item.instanceId === instanceId);
    if (items.length === 0) return;
    const currentId = workspaceRef.current.activeTabId;
    const currentIdx = items.findIndex((item) => item.tabId === currentId);
    const nextItem = currentIdx >= 0 ? items[(currentIdx + 1) % items.length] : items[0];
    if (!nextItem) return;
    activateTabInternal(nextItem.tabId, true);
    if (nextItem.summary.state !== "blocked") {
      clearBlockAttention(instanceId, nextItem.tabId);
      const nextMap = { ...programStatusesRef.current, [nextItem.tabId]: null };
      programStatusesRef.current = nextMap;
      setProgramStatuses(nextMap);
    }
  }, [activateTabInternal, instanceId]);

  const handleCycleTab = useCallback(
    (delta: 1 | -1) => {
      const tabs = workspaceRef.current.tabs;
      if (tabs.length <= 1) return;
      const curIdx = tabs.findIndex((t) => t.id === workspaceRef.current.activeTabId);
      const nextIdx = curIdx >= 0 ? (curIdx + delta + tabs.length) % tabs.length : 0;
      const target = tabs[nextIdx];
      if (target) {
        activateTabInternal(target.id, true);
      }
    },
    [activateTabInternal]
  );

  const handleWorkspaceKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (!isActive) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        handleJumpNextAttention();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === "]" || event.key === "}")) {
        event.preventDefault();
        handleCycleTab(1);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === "[" || event.key === "{")) {
        event.preventDefault();
        handleCycleTab(-1);
        return;
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey) {
        if (event.code === "KeyN") {
          event.preventDefault();
          handleOpenTab();
          return;
        }
        const digitMatch = /^Digit([1-9])$/.exec(event.code);
        if (digitMatch) {
          const idx = Number(digitMatch[1]) - 1;
          const target = workspaceRef.current.tabs[idx];
          if (target) {
            event.preventDefault();
            activateTabInternal(target.id, true);
            return;
          }
        }
      }
      if (event.metaKey && !event.shiftKey && event.key === "[" && ensureNavHistory().canGoBack()) {
        event.preventDefault();
        handleNavigateBack();
      } else if (event.metaKey && !event.shiftKey && event.key === "]" && ensureNavHistory().canGoForward()) {
        event.preventDefault();
        handleNavigateForward();
      }
    },
    [activateTabInternal, ensureNavHistory, handleCycleTab, handleJumpNextAttention, handleNavigateBack, handleNavigateForward, handleOpenTab, isActive]
  );

  const handleProgramStatusChange = useCallback(
    (tabId: string, summary: TabProgramStatusSummary | null) => {
      const nextMap = { ...programStatusesRef.current, [tabId]: summary };
      programStatusesRef.current = nextMap;
      setProgramStatuses(nextMap);
      const tabTitle = workspaceRef.current.tabs.find((t) => t.id === tabId)?.title ?? tabId;
      publishBlockAttention(instanceId, tabId, tabTitle, summary);
    },
    [instanceId]
  );

  const openSafeTerminalUri = useCallback((uri: string) => {
    try {
      const parsed = new URL(uri, window.location.origin);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
      window.open(parsed.toString(), "_blank", "noopener,noreferrer");
    } catch { /* ignore invalid URI */ }
  }, []);

  const handleRemoteFileLink = useCallback((uri: string, potentiallyExecutable: boolean) => {
    if (!potentiallyExecutable) {
      openSafeTerminalUri(uri);
      return;
    }
    pendingFileDownloadRef.current = uri;
    setActivePrompt({
      promptId: `file_exec_${Date.now()}`,
      kind: "confirm",
      title: `Executable file link detected: ${sanitizeDisplayUri(uri)}`,
      confirmLabel: "Allow download",
    });
  }, [openSafeTerminalUri]);

  const handleSelectAction = useCallback(
    (action: DeclarativeTerminalAction) => {
      setPaletteOpen(false);
      switch (action.name) {
        case "new_tab":
          handleOpenTab();
          break;
        case "rename_tab":
          if (activeTab) {
            setActivePrompt({
              promptId: `rename_${activeTab.id}`,
              kind: "input",
              title: "Rename active tab",
              placeholder: "e.g. tests, logs, codex",
              value: activeTab.title,
              confirmLabel: "Rename tab",
            });
          }
          break;
        case "nav_back":
          handleNavigateBack();
          break;
        case "nav_forward":
          handleNavigateForward();
          break;
        case "next_tab":
          handleCycleTab(1);
          break;
        case "jump_next_attention":
          handleJumpNextAttention();
          break;
        case "clear_done_attention":
          clearCompletedAttention(instanceId);
          flashActionNotice("Cleared finished notifications");
          break;
        case "copy_agent_setup":
          navigator.clipboard?.writeText("npx @hivra/cli agents install").catch(() => undefined);
          flashActionNotice("Copied setup command");
          break;
        case "copy_attach_command":
          navigator.clipboard?.writeText(`hivra attach ${instanceId}`).catch(() => undefined);
          flashActionNotice("Copied attach command");
          break;
      }
    },
    [activeTab, flashActionNotice, handleCycleTab, handleJumpNextAttention, handleNavigateBack, handleNavigateForward, handleOpenTab, instanceId]
  );

  const handleResolvePrompt = useCallback(
    (response: PalettePromptResponse) => {
      setActivePrompt(null);
      if (response.promptId.startsWith("file_exec_")) {
        const uri = pendingFileDownloadRef.current;
        pendingFileDownloadRef.current = null;
        if (!response.cancelled && response.confirmed && uri) {
          openSafeTerminalUri(uri);
        }
        return;
      }
      if (response.cancelled) return;
      if (response.promptId.startsWith("rename_") && response.value?.trim()) {
        const tabId = response.promptId.slice("rename_".length);
        const trimmed = response.value.trim();
        const nextWorkspace = renameTerminalWorkspaceTab(workspaceRef.current, tabId, trimmed);
        workspaceRef.current = nextWorkspace;
        setWorkspace(nextWorkspace);
        const existingStatus = programStatusesRef.current[tabId];
        if (existingStatus) {
          publishBlockAttention(instanceId, tabId, trimmed, existingStatus);
        }
      }
    },
    [instanceId]
  );

  if (!activeTab) {
    return null;
  }

  const { canGoBack, canGoForward } = navState;

  return (
    <div
      data-testid="shell-terminal-workspace"
      onKeyDown={handleWorkspaceKeyDown}
      style={{
        height: "100%",
        display: "grid",
        gridTemplateRows: "auto minmax(0, 1fr)",
        minHeight: 0,
        background: "#050711",
        color: "#e5e7eb",
        borderRadius: 14,
        overflow: "hidden",
        position: "relative",
      }}
    >
      <style>{SHELL_TABS_TOUCH_CSS}</style>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "4px 8px",
          minHeight: 36,
          borderBottom: "1px solid var(--hg-stroke-subtle)",
          background: "rgba(9, 12, 22, 0.94)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
            flex: 1,
            overflowX: "auto",
            scrollbarWidth: "thin",
          }}
        >
          {workspace.tabs.map((tab) => {
            const isTabActive = tab.id === workspace.activeTabId;
            const prog = programStatuses[tab.id];
            const statusTooltip = prog
              ? [prog.app, prog.state, prog.kind ? `(${prog.kind})` : null, prog.msg].filter(Boolean).join(" · ")
              : undefined;

            return (
              <div
                key={tab.id}
                data-testid={`shell-terminal-tab-${tab.id}`}
                data-active={isTabActive ? "true" : "false"}
                data-program-status={prog?.state ?? "none"}
                title={statusTooltip}
                className="shell-terminal-tab"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 2,
                  minWidth: 0,
                  maxWidth: 240,
                  borderRadius: 7,
                  border:
                    prog?.state === "blocked"
                      ? "1px solid rgba(251, 191, 36, 0.45)"
                      : prog?.state === "error"
                        ? "1px solid rgba(248, 113, 113, 0.45)"
                        : "1px solid transparent",
                  background: isTabActive ? "rgba(255, 255, 255, 0.10)" : "transparent",
                }}
              >
                <button
                  type="button"
                  onClick={() => handleActivateTab(tab.id)}
                  onDoubleClick={() =>
                    setActivePrompt({
                      promptId: `rename_${tab.id}`,
                      kind: "input",
                      title: "Rename active tab",
                      placeholder: "e.g. tests, logs, codex",
                      value: tab.title,
                      confirmLabel: "Rename tab",
                    })
                  }
                  aria-pressed={isTabActive}
                  className="shell-terminal-tab-button"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    minWidth: 0,
                    border: "none",
                    background: "transparent",
                    color: isTabActive ? "#f8fafc" : "rgba(203, 213, 225, 0.76)",
                    cursor: "pointer",
                    padding: "7px 8px",
                    fontFamily: "var(--font-sans)",
                    fontSize: 12,
                    fontWeight: isTabActive ? 700 : 500,
                  }}
                >
                  {prog?.state === "working" ? (
                    <Loader2 size={13} aria-hidden="true" style={{ color: "#38bdf8", flexShrink: 0, animation: "spin 1s linear infinite" }} />
                  ) : prog?.state === "blocked" ? (
                    <ShieldAlert size={13} aria-hidden="true" style={{ color: "#fbbf24", flexShrink: 0 }} />
                  ) : prog?.state === "error" ? (
                    <AlertCircle size={13} aria-hidden="true" style={{ color: "#f87171", flexShrink: 0 }} />
                  ) : prog?.state === "done" ? (
                    <CheckCircle2 size={13} aria-hidden="true" style={{ color: "#34d399", flexShrink: 0 }} />
                  ) : (
                    <TerminalIcon size={13} aria-hidden="true" style={{ color: tab.status === "active" ? "#e5e7eb" : "rgba(148, 163, 184, 0.62)", flexShrink: 0 }} />
                  )}
                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {tab.title}
                  </span>
                </button>

                <button
                  type="button"
                  aria-label={`Close ${tab.title}`}
                  className="shell-terminal-tab-close"
                  onClick={(event) => {
                    event.stopPropagation();
                    handleCloseTab(tab.id);
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: 24,
                    height: 24,
                    border: "none",
                    background: "transparent",
                    color: isTabActive ? "rgba(226, 232, 240, 0.72)" : "rgba(148, 163, 184, 0.58)",
                    cursor: "pointer",
                    flexShrink: 0,
                    borderRadius: 4,
                    marginRight: 2,
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {(canGoBack || canGoForward) && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
              <button
                type="button"
                aria-label="Navigate back to previous pane"
                title="Navigate back (Cmd+[)"
                disabled={!canGoBack}
                onClick={handleNavigateBack}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  border: "1px solid rgba(255, 255, 255, 0.12)",
                  background: "rgba(255, 255, 255, 0.06)",
                  color: canGoBack ? "#e5e7eb" : "#475569",
                  cursor: canGoBack ? "pointer" : "default",
                }}
              >
                <ArrowLeft size={13} />
              </button>
              <button
                type="button"
                aria-label="Navigate forward to next pane"
                title="Navigate forward (Cmd+])"
                disabled={!canGoForward}
                onClick={handleNavigateForward}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  border: "1px solid rgba(255, 255, 255, 0.12)",
                  background: "rgba(255, 255, 255, 0.06)",
                  color: canGoForward ? "#e5e7eb" : "#475569",
                  cursor: canGoForward ? "pointer" : "default",
                }}
              >
                <ArrowRight size={13} />
              </button>
            </div>
          )}

          {actionNotice && (
            <span
              role="status"
              data-testid="terminal-action-notice"
              style={{
                display: "inline-flex",
                alignItems: "center",
                height: 26,
                padding: "0 8px",
                borderRadius: 6,
                border: "1px solid rgba(52, 211, 153, 0.35)",
                background: "rgba(16, 185, 129, 0.14)",
                color: "#6ee7b7",
                fontSize: 11,
                fontWeight: 600,
                whiteSpace: "nowrap",
              }}
            >
              {actionNotice}
            </span>
          )}

          <NeedsAttentionInbox
            instanceId={instanceId}
            onSelectItem={(item) => {
              handleActivateTab(item.tabId);
              if (item.summary.state !== "blocked") {
                const nextMap = { ...programStatusesRef.current, [item.tabId]: null };
                programStatusesRef.current = nextMap;
                setProgramStatuses(nextMap);
              }
            }}
            onClearCompleted={(clearedTabIds) => {
              const nextMap = { ...programStatusesRef.current };
              for (const tabId of clearedTabIds) {
                nextMap[tabId] = null;
              }
              programStatusesRef.current = nextMap;
              setProgramStatuses(nextMap);
            }}
          />

          <button
            type="button"
            aria-label="Open terminal command palette"
            title="Command palette (Cmd+Shift+P)"
            onClick={() => setPaletteOpen((v) => !v)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 30,
              height: 30,
              borderRadius: 7,
              border: "1px solid rgba(255, 255, 255, 0.12)",
              background: "rgba(255, 255, 255, 0.06)",
              color: "#e5e7eb",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <Command size={13} />
          </button>

          <button
            type="button"
            onClick={handleOpenTab}
            aria-label="Open another terminal tab"
            title="New tab"
            className="shell-terminal-new-tab"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 32,
              height: 32,
              borderRadius: 7,
              border: "1px solid rgba(255, 255, 255, 0.12)",
              background: "rgba(255, 255, 255, 0.06)",
              color: "#e5e7eb",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <Plus size={16} />
          </button>
        </div>
      </div>

      <div
        data-testid="shell-terminal-workspace-body"
        style={{
          position: "relative",
          minHeight: 0,
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        {isActive && (
          <CommandPalettePrompt
            open={paletteOpen}
            actions={BUILTIN_TERMINAL_ACTIONS}
            activePrompt={activePrompt}
            onClose={() => setPaletteOpen(false)}
            onSelectAction={handleSelectAction}
            onResolvePrompt={handleResolvePrompt}
          />
        )}

        {renderedTabIds.map((tabId) => {
          const tab = workspace.tabs.find((entry) => entry.id === tabId);
          if (!tab) {
            return null;
          }

          const isTabActive = workspace.activeTabId === tab.id;

          return (
            <div
              key={tab.id}
              data-testid={`shell-terminal-surface-${tab.id}`}
              aria-hidden={!isTabActive}
              style={{
                position: "absolute",
                inset: 0,
                visibility: isTabActive ? "visible" : "hidden",
                opacity: isTabActive ? 1 : 0,
                pointerEvents: isTabActive ? "auto" : "none",
              }}
            >
              <TerminalPanel
                instanceId={instanceId}
                isActive={isActive && isTabActive}
                sessionMode="shell"
                surfaceKey={tab.id}
                onProgramStatusChange={(summary) => handleProgramStatusChange(tab.id, summary)}
                onRemoteFileLink={handleRemoteFileLink}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
