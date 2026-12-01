"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

import type { BrainPage, BrainPageRevision } from "@/lib/agent-network/brain-types";
import styles from "./SharedMemorySettingsPanel.module.css";

export interface SharedMemoryConfigView {
  backend: "hivra_pg" | "gbrain";
  migrationState: string;
  sharedMemoryOptedInAt: string | null;
  sharedMemoryConsentVersion: string | null;
  autoJoinPersonalDefault: boolean;
  gbrainEndpoint: string | null;
  gbrainPoolProfile: Record<string, unknown>;
  maxPages: number;
}

export interface SharedMemoryPrincipalView {
  principalId: string;
  agentIdentityId: string;
  state: string;
  createdAt: string;
  keyRegistered: boolean;
}

export interface SharedMemoryExistingAgentView {
  id: string;
  name: string;
  type: string;
  status: string;
  connected: boolean;
  principalId: string | null;
  principalState: string | null;
}

export interface SharedMemoryExternalClientView {
  id: string;
  label: string;
  clientKind: string;
  principalId: string;
  state: string;
  createdAt: string;
}

export interface SharedMemoryGbrainEligibilityView {
  eligible: boolean;
  planKey: string;
  isSelfHosted: boolean;
  reason: string | null;
  poolProfile: {
    reservedCpu: number;
    burstCpu: number;
    reservedRamMb: number;
    scaleToZeroIdleMinutes: number;
    oversubscriptionEligible: boolean;
  };
}

export interface SharedMemoryStateView {
  enabled: boolean;
  optedIn: boolean;
  orgId: string | null;
  config: SharedMemoryConfigView | null;
  policySettings: { networkEnabled: boolean; paused: boolean } | null;
  principals: SharedMemoryPrincipalView[];
  gbrainEligibility: SharedMemoryGbrainEligibilityView | null;
  isSelfHosted: boolean;
  hasWarmStartMemory?: boolean;
  connectedApps?: string[];
  existingAgents?: SharedMemoryExistingAgentView[];
  externalClients?: SharedMemoryExternalClientView[];
}

export type SharedMemoryPageView = BrainPage;

export interface SharedMemoryMcpSnippet {
  initCommand: string;
  mcpConfigJson: string;
  configPathHint: string;
}

export interface SharedMemoryPortPromptResult {
  prompt: string;
  mode: string;
  principalId?: string;
  joinNonce?: string;
  expiresAt?: string;
  mcpSnippet?: SharedMemoryMcpSnippet | null;
}

export interface SharedMemoryCreatedClientResult {
  clientId: string;
  principalId: string;
  label: string;
  clientKind: string;
  joinNonce: string;
  expiresAt: string;
  mcpSnippet: SharedMemoryMcpSnippet;
  selfPortPrompt: string;
}

type ExplorerTab = "all" | "pinned" | "handoffs" | "apps" | "scratchpads";
type PortPromptMode = "connect_and_port" | "port_memory_only";
type ExternalClientKind =
  | "claude_desktop"
  | "cursor"
  | "windsurf"
  | "local_cli"
  | "custom_app";

const ERASE_CONFIRM_PHRASE = "ERASE SHARED MEMORY";

const EXPLORER_TABS: ReadonlyArray<{ id: ExplorerTab; label: string }> = [
  { id: "all", label: "All" },
  { id: "pinned", label: "Pinned Core" },
  { id: "handoffs", label: "Active Handoffs" },
  { id: "apps", label: "Connected Apps" },
  { id: "scratchpads", label: "Private Scratchpads" },
];

const EXTERNAL_CLIENT_KINDS: ReadonlyArray<{ value: ExternalClientKind; label: string }> = [
  { value: "claude_desktop", label: "Claude Desktop" },
  { value: "cursor", label: "Cursor" },
  { value: "windsurf", label: "Windsurf" },
  { value: "local_cli", label: "Local CLI" },
  { value: "custom_app", label: "Custom App" },
];

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function backendDisplayLabel(backend: "hivra_pg" | "gbrain" | undefined): string {
  return backend === "gbrain"
    ? "Dedicated gbrain (Tier B)"
    : "Hivra Shared Memory (Tier A)";
}

function clientKindLabel(kind: string): string {
  return EXTERNAL_CLIENT_KINDS.find((item) => item.value === kind)?.label ?? kind;
}

function workflowStatusClass(status: string): string {
  switch (status) {
    case "open":
      return styles.statusOpen;
    case "in_progress":
      return styles.statusInProgress;
    case "blocked":
      return styles.statusBlocked;
    case "done":
      return styles.statusDone;
    default:
      return "";
  }
}

function matchesExplorerTab(page: SharedMemoryPageView, tab: ExplorerTab): boolean {
  switch (tab) {
    case "all":
      return true;
    case "pinned":
      return page.pinned === true;
    case "handoffs":
      return page.pageType === "handoff" || page.slug.startsWith("workflows/");
    case "apps":
      return page.pageType === "app_context" || page.slug.startsWith("apps/");
    case "scratchpads":
      return page.source.startsWith("agent/");
  }
}

export function SharedMemorySettingsPanel() {
  const [state, setState] = useState<SharedMemoryStateView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Copy feedback
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Pre-opt-in state
  const [optInAutoJoin, setOptInAutoJoin] = useState(true);
  const [optInImportWarmStart, setOptInImportWarmStart] = useState(true);
  const [optInImportConnectedApps, setOptInImportConnectedApps] = useState(true);

  // Backfill & Self-Port Prompt state
  const [portPromptMode, setPortPromptMode] = useState<PortPromptMode>("connect_and_port");
  const [portPromptAgentId, setPortPromptAgentId] = useState<string>("");
  const [portPromptResult, setPortPromptResult] = useState<SharedMemoryPortPromptResult | null>(null);

  // Connect External Apps & Clients state
  const [newClientKind, setNewClientKind] = useState<ExternalClientKind>("cursor");
  const [newClientLabel, setNewClientLabel] = useState("");
  const [createdClient, setCreatedClient] = useState<SharedMemoryCreatedClientResult | null>(null);

  // Memory Explorer state
  const [pages, setPages] = useState<SharedMemoryPageView[]>([]);
  const [pagesLoading, setPagesLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [explorerTab, setExplorerTab] = useState<ExplorerTab>("all");

  // Add / Pin Memory inline form
  const [showAddForm, setShowAddForm] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newTags, setNewTags] = useState("");
  const [newPinned, setNewPinned] = useState(false);

  // Page detail drawer
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [selectedPage, setSelectedPage] = useState<SharedMemoryPageView | null>(null);
  const [selectedRevisions, setSelectedRevisions] = useState<BrainPageRevision[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Dedicated gbrain (Tier B)
  const [gbrainEndpoint, setGbrainEndpoint] = useState("");
  const [gbrainBearerToken, setGbrainBearerToken] = useState("");
  const [gbrainPlanResult, setGbrainPlanResult] = useState<string | null>(null);

  // Danger Zone — Erase
  const [eraseConfirmInput, setEraseConfirmInput] = useState("");

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async (key: string, text: string) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 2000);
    } catch {
      setError("Could not copy to clipboard.");
    }
  }, []);

  const loadState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/account/shared-memory", { cache: "no-store" });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: SharedMemoryStateView;
      } | null;
      if (!res.ok || !payload?.success || !payload.data) {
        setError(payload?.error || "Could not load shared memory settings.");
        setLoading(false);
        return;
      }
      setState(payload.data);
      if (payload.data.config?.gbrainEndpoint) {
        setGbrainEndpoint(payload.data.config.gbrainEndpoint);
      }
      setLoading(false);
    } catch {
      setError("Could not load shared memory settings.");
      setLoading(false);
    }
  }, []);

  const loadPages = useCallback(async (opts?: { q?: string; pinnedOnly?: boolean; includeArchived?: boolean }) => {
    setPagesLoading(true);
    try {
      const params = new URLSearchParams();
      const q = opts?.q ?? searchQuery;
      const pinned = opts?.pinnedOnly ?? pinnedOnly;
      const archived = opts?.includeArchived ?? includeArchived;
      if (q.trim()) params.set("q", q.trim());
      if (pinned) params.set("pinnedOnly", "true");
      if (archived) params.set("includeArchived", "true");
      const queryString = params.toString();
      const url = `/api/account/shared-memory/pages${queryString ? `?${queryString}` : ""}`;
      const res = await fetch(url, { cache: "no-store" });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: { pages?: SharedMemoryPageView[] };
      } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Could not load shared memory pages.");
        setPagesLoading(false);
        return;
      }
      setPages(Array.isArray(payload.data?.pages) ? payload.data.pages : []);
      setPagesLoading(false);
    } catch {
      setError("Could not load shared memory pages.");
      setPagesLoading(false);
    }
  }, [searchQuery, pinnedOnly, includeArchived]);

  const loadPageDetail = useCallback(async (pageId: string) => {
    setSelectedPageId(pageId);
    setDetailLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/account/shared-memory/pages/${encodeURIComponent(pageId)}`, {
        cache: "no-store",
      });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: { page?: SharedMemoryPageView; revisions?: BrainPageRevision[] };
      } | null;
      if (!res.ok || !payload?.success || !payload.data?.page) {
        setError(payload?.error || "Could not load page details.");
        setDetailLoading(false);
        return;
      }
      setSelectedPage(payload.data.page);
      setSelectedRevisions(Array.isArray(payload.data.revisions) ? payload.data.revisions : []);
      setDetailLoading(false);
    } catch {
      setError("Could not load page details.");
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  useEffect(() => {
    if (state?.enabled && state.optedIn) {
      void loadPages({ q: "", pinnedOnly: false, includeArchived: false });
    }
    // Load initial pages once opted in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.enabled, state?.optedIn]);

  const filteredPages = useMemo(
    () => pages.filter((page) => matchesExplorerTab(page, explorerTab)),
    [pages, explorerTab],
  );

  const postAccountAction = async (
    actionKey: string,
    body: Record<string, unknown>,
    successMessage: string,
  ) => {
    setBusyAction(actionKey);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account/shared-memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Shared memory update failed.");
        return;
      }
      setNotice(successMessage);
      await loadState();
    } catch {
      setError("Shared memory update failed.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleBackfillAction = async (
    action: "seed_account_memory" | "seed_connected_apps" | "connect_agents",
    agentId?: string,
  ) => {
    const key = agentId ? `backfill-${action}-${agentId}` : `backfill-${action}`;
    setBusyAction(key);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = { action };
      if (agentId) body.agentId = agentId;
      const res = await fetch("/api/account/shared-memory/backfill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Backfill request failed.");
        return;
      }
      setNotice(
        action === "seed_account_memory"
          ? "Imported warm-start notes (USER.md) into pinned core memory."
          : action === "seed_connected_apps"
            ? "Synced connected apps list (non-secret conventions only) into app memory."
            : agentId
              ? "Connected agent to Shared Memory."
              : "Connected and backfilled existing agents.",
      );
      await Promise.all([loadState(), loadPages()]);
    } catch {
      setError("Backfill request failed.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleGeneratePortPrompt = async () => {
    setBusyAction("generate-port-prompt");
    setError(null);
    setNotice(null);
    try {
      const selectedAgent = (state?.existingAgents ?? []).find((a) => a.id === portPromptAgentId);
      const body: Record<string, unknown> = { mode: portPromptMode };
      if (selectedAgent) {
        body.agentId = selectedAgent.id;
        body.agentName = selectedAgent.name;
        body.runtime = selectedAgent.type;
      }
      const res = await fetch("/api/account/shared-memory/port-prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: SharedMemoryPortPromptResult;
      } | null;
      if (!res.ok || !payload?.success || !payload.data?.prompt) {
        setError(payload?.error || "Could not generate agent self-port prompt.");
        return;
      }
      setPortPromptResult(payload.data);
      setNotice("Generated agent self-port prompt.");
    } catch {
      setError("Could not generate agent self-port prompt.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateExternalClient = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedLabel = newClientLabel.trim();
    if (!trimmedLabel) {
      setError("Enter a label for the external app or client.");
      return;
    }
    setBusyAction("create-external-client");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account/shared-memory/clients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: trimmedLabel,
          clientKind: newClientKind,
        }),
      });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: SharedMemoryCreatedClientResult;
      } | null;
      if (!res.ok || !payload?.success || !payload.data) {
        setError(payload?.error || "Could not create external app connection.");
        return;
      }
      setCreatedClient(payload.data);
      setNewClientLabel("");
      setNotice(`Created connection for ${payload.data.label}.`);
      await loadState();
    } catch {
      setError("Could not create external app connection.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreatePage = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!newTitle.trim() || !newContent.trim()) {
      setError("Title and content are required.");
      return;
    }
    setBusyAction("create-page");
    setError(null);
    setNotice(null);
    try {
      const parsedTags = newTags
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean);
      const res = await fetch("/api/account/shared-memory/pages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: newTitle.trim(),
          content: newContent.trim(),
          tags: parsedTags,
          pinned: newPinned,
          source: "org",
        }),
      });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: { page?: SharedMemoryPageView };
      } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Could not save memory page.");
        return;
      }
      setNewTitle("");
      setNewContent("");
      setNewTags("");
      setNewPinned(false);
      setShowAddForm(false);
      setNotice("Memory page saved.");
      await loadPages();
    } catch {
      setError("Could not save memory page.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevertRevision = async (pageId: string, targetRevision: number) => {
    setBusyAction(`revert-${pageId}-${targetRevision}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/account/shared-memory/pages/${encodeURIComponent(pageId)}/revert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetRevision }),
      });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || `Could not revert to revision ${targetRevision}.`);
        return;
      }
      setNotice(`Reverted page to revision ${targetRevision}.`);
      await Promise.all([loadPageDetail(pageId), loadPages()]);
    } catch {
      setError(`Could not revert to revision ${targetRevision}.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleArchivePage = async (pageId: string) => {
    setBusyAction(`archive-${pageId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/account/shared-memory/pages/${encodeURIComponent(pageId)}`, {
        method: "DELETE",
      });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Could not archive memory page.");
        return;
      }
      setSelectedPageId(null);
      setSelectedPage(null);
      setSelectedRevisions([]);
      setNotice("Memory page archived.");
      await loadPages();
    } catch {
      setError("Could not archive memory page.");
    } finally {
      setBusyAction(null);
    }
  };

  const handlePrincipalState = async (
    principalId: string,
    nextState: "suspended" | "joined" | "left",
  ) => {
    setBusyAction(`principal-${principalId}-${nextState}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/account/shared-memory/principals/${encodeURIComponent(principalId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: nextState }),
        },
      );
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Could not update connected agent state.");
        return;
      }
      setNotice(
        nextState === "left"
          ? "Access revoked."
          : nextState === "suspended"
            ? "Access suspended."
            : "Access resumed.",
      );
      await loadState();
    } catch {
      setError("Could not update connected agent state.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleGbrainAction = async (
    action: "plan" | "connect" | "migrate_to_gbrain" | "migrate_to_hivra_pg",
  ) => {
    setBusyAction(`gbrain-${action}`);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = { action };
      if (action === "connect") {
        if (!gbrainEndpoint.trim()) {
          setError("Enter your gbrain endpoint URL first.");
          return;
        }
        body.endpoint = gbrainEndpoint.trim();
        if (gbrainBearerToken.trim()) {
          body.bearerToken = gbrainBearerToken.trim();
        }
      }
      const res = await fetch("/api/account/shared-memory/gbrain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: Record<string, unknown>;
      } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "gbrain request failed.");
        return;
      }
      if (action === "plan") {
        setGbrainPlanResult(
          payload.data ? JSON.stringify(payload.data, null, 2) : "Launch plan ready.",
        );
        setNotice("Checked gbrain launch plan.");
      } else {
        setGbrainBearerToken("");
        setNotice(
          action === "connect"
            ? "Connected gbrain endpoint."
            : action === "migrate_to_gbrain"
              ? "Transferred shared memory to dedicated gbrain. Running agents switch on their next tool call."
              : "Transferred shared memory back to Tier A (Hivra Shared Memory).",
        );
        await loadState();
      }
    } catch {
      setError("gbrain request failed.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleEraseAll = async () => {
    if (eraseConfirmInput !== ERASE_CONFIRM_PHRASE) return;
    setBusyAction("erase");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account/shared-memory", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: ERASE_CONFIRM_PHRASE }),
      });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Could not erase shared memory.");
        return;
      }
      setEraseConfirmInput("");
      setPages([]);
      setSelectedPageId(null);
      setSelectedPage(null);
      setSelectedRevisions([]);
      setNotice("All shared memory pages and revisions have been erased.");
      await loadState();
    } catch {
      setError("Could not erase shared memory.");
    } finally {
      setBusyAction(null);
    }
  };

  if (loading) {
    return (
      <section className={styles.section} aria-busy="true">
        <span className={styles.eyebrow}>Shared Memory</span>
        <p className={styles.subcopy}>Loading shared memory status…</p>
      </section>
    );
  }

  if (error && !state) {
    return (
      <section className={styles.section}>
        <span className={styles.eyebrow}>Shared Memory</span>
        <div className={styles.bannerError} role="alert">{error}</div>
        <div className={styles.actionsRow}>
          <button type="button" className={styles.secondaryButton} onClick={() => void loadState()}>
            Retry
          </button>
        </div>
      </section>
    );
  }

  // Gate strictly on server-observed feature flag so Production never renders unfinished UI.
  if (!state || !state.enabled) {
    return null;
  }

  const isPaused = Boolean(state.policySettings?.paused);
  const autoJoinEnabled = Boolean(state.config?.autoJoinPersonalDefault);
  const eligibility = state.gbrainEligibility;
  const pool = eligibility?.poolProfile;
  const hasWarmStartMemory = Boolean(state.hasWarmStartMemory);
  const connectedApps = state.connectedApps ?? [];
  const existingAgents = state.existingAgents ?? [];
  const unconnectedAgents = existingAgents.filter((agent) => !agent.connected);
  const externalClients = state.externalClients ?? [];

  // ── Pre-Opt-In Consent Card ──────────────────────────────────────────────
  if (!state.optedIn) {
    const optInPayload: Record<string, unknown> = {
      action: "opt_in",
      autoJoinPersonalDefault: optInAutoJoin,
    };
    if (hasWarmStartMemory) {
      optInPayload.importWarmStart = optInImportWarmStart;
    }
    if (connectedApps.length > 0) {
      optInPayload.importConnectedApps = optInImportConnectedApps;
    }

    return (
      <div className={styles.root} data-testid="shared-memory-panel">
        <section className={styles.section} aria-labelledby="shared-memory-opt-in-heading">
          <div className={styles.sectionHeader}>
            <div className={styles.sectionTitleGroup}>
              <span className={styles.eyebrow}>Shared Memory · Canary</span>
              <h2 id="shared-memory-opt-in-heading" className={styles.heading}>
                Shared Memory across your agents
              </h2>
            </div>
            <span className={styles.badge}>Off</span>
          </div>

          <div className={styles.disclosure}>
            <p>
              Shared Memory starts off. No agent memory is stored until you explicitly enable it.
            </p>
            <p>
              {state.isSelfHosted
                ? "Shared notes are stored in your own database (self-hosted). You can inspect every page, export all notes as Markdown, or erase everything at any time."
                : "Shared notes are stored on Hivra Cloud under your account (or your own database when self-hosted). You can inspect every page, export all notes as Markdown, or erase everything at any time."}
            </p>
          </div>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={optInAutoJoin}
              onChange={(e) => setOptInAutoJoin(e.target.checked)}
              disabled={busyAction !== null}
            />
            <span>Automatically connect newly launched agents (can be turned off per launch)</span>
          </label>

          {hasWarmStartMemory ? (
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={optInImportWarmStart}
                onChange={(e) => setOptInImportWarmStart(e.target.checked)}
                disabled={busyAction !== null}
              />
              <span>Import my existing warm-start notes (USER.md) into pinned core memory</span>
            </label>
          ) : null}

          {connectedApps.length > 0 ? (
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={optInImportConnectedApps}
                onChange={(e) => setOptInImportConnectedApps(e.target.checked)}
                disabled={busyAction !== null}
              />
              <span>
                Sync my connected apps list (non-secret conventions only) into app memory
              </span>
            </label>
          ) : null}

          {error ? <div className={styles.bannerError} role="alert">{error}</div> : null}
          {notice ? <div className={styles.bannerInfo} role="status">{notice}</div> : null}

          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busyAction !== null}
              onClick={() =>
                void postAccountAction(
                  "opt-in",
                  optInPayload,
                  "Shared Memory enabled.",
                )
              }
            >
              {busyAction === "opt-in" ? "Enabling…" : "Enable Shared Memory"}
            </button>
          </div>
        </section>
      </div>
    );
  }

  // ── Post-Opt-In Full Management Console ──────────────────────────────────
  return (
    <div className={styles.root} data-testid="shared-memory-panel">
      {error ? <div className={styles.bannerError} role="alert">{error}</div> : null}
      {notice ? <div className={styles.bannerInfo} role="status">{notice}</div> : null}

      {/* 1. Status & Controls */}
      <section className={styles.section} aria-labelledby="shared-memory-status-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Shared Memory · Canary</span>
            <h2 id="shared-memory-status-heading" className={styles.heading}>
              {backendDisplayLabel(state.config?.backend)}
            </h2>
          </div>
          <div className={styles.badgeRow}>
            <span className={`${styles.badge} ${isPaused ? styles.badgePaused : styles.badgeActive}`}>
              {isPaused ? "Paused" : "Active"}
            </span>
          </div>
        </div>

        <div className={styles.statusBar}>
          <div className={styles.metaGrid}>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>Observed Backend</span>
              <span className={styles.metaValue}>{backendDisplayLabel(state.config?.backend)}</span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>Consent Recorded</span>
              <span className={styles.metaValue}>
                {formatTimestamp(state.config?.sharedMemoryOptedInAt)}
              </span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>Page Limit</span>
              <span className={styles.metaValue}>{state.config?.maxPages ?? "—"} pages</span>
            </div>
          </div>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={autoJoinEnabled}
              disabled={busyAction !== null}
              onChange={(e) =>
                void postAccountAction(
                  "set-auto-join",
                  { action: "set_auto_join", autoJoinPersonalDefault: e.target.checked },
                  e.target.checked
                    ? "Newly launched agents will auto-connect to Shared Memory."
                    : "Auto-connect turned off for new launches.",
                )
              }
            />
            <span>Automatically connect newly launched agents (can be turned off per launch)</span>
          </label>

          <div className={styles.actionsRow}>
            {isPaused ? (
              <button
                type="button"
                className={styles.primaryButton}
                disabled={busyAction !== null}
                onClick={() =>
                  void postAccountAction(
                    "resume",
                    { action: "opt_in", autoJoinPersonalDefault: autoJoinEnabled },
                    "Shared Memory resumed.",
                  )
                }
              >
                {busyAction === "resume" ? "Resuming…" : "Resume Shared Memory"}
              </button>
            ) : (
              <button
                type="button"
                className={styles.secondaryButton}
                disabled={busyAction !== null}
                onClick={() =>
                  void postAccountAction(
                    "pause",
                    { action: "opt_out", pauseOnly: true },
                    "Shared Memory paused.",
                  )
                }
              >
                {busyAction === "pause" ? "Pausing…" : "Pause"}
              </button>
            )}

            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busyAction !== null}
              onClick={() =>
                void postAccountAction(
                  "turn-off",
                  { action: "opt_out", pauseOnly: false },
                  "Shared Memory turned off.",
                )
              }
            >
              {busyAction === "turn-off" ? "Turning off…" : "Turn Off"}
            </button>

            <a
              href="/api/account/shared-memory/export"
              download
              className={styles.linkButton}
            >
              Export Markdown
            </a>
          </div>
        </div>
      </section>

      {/* 2. Backfill & Port Existing Agents */}
      <section className={styles.section} aria-labelledby="backfill-port-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Backfill &amp; Self-Porting</span>
            <h2 id="backfill-port-heading" className={styles.heading}>
              Backfill &amp; Port Existing Agents
            </h2>
          </div>
        </div>

        {(unconnectedAgents.length > 0 || hasWarmStartMemory || connectedApps.length > 0) ? (
          <div className={styles.inlineForm}>
            {unconnectedAgents.length > 0 ? (
              <div className={styles.field}>
                <div className={styles.pageRowTop}>
                  <span className={styles.fieldLabel}>
                    Unconnected Existing Agents ({unconnectedAgents.length})
                  </span>
                  <button
                    type="button"
                    className={`${styles.primaryButton} ${styles.smallButton}`}
                    disabled={busyAction !== null}
                    onClick={() => void handleBackfillAction("connect_agents")}
                  >
                    {busyAction === "backfill-connect_agents"
                      ? "Connecting…"
                      : "Connect & Backfill All"}
                  </button>
                </div>
                <ul className={styles.principalList}>
                  {unconnectedAgents.map((agent) => (
                    <li key={agent.id} className={styles.principalRow}>
                      <div className={styles.principalInfo}>
                        <span className={styles.principalId}>{agent.name}</span>
                        <div className={styles.badgeRow}>
                          <span className={styles.badge}>{agent.type}</span>
                          <span className={styles.badge}>{agent.status}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`${styles.secondaryButton} ${styles.smallButton}`}
                        disabled={busyAction !== null}
                        onClick={() => void handleBackfillAction("connect_agents", agent.id)}
                      >
                        {busyAction === `backfill-connect_agents-${agent.id}`
                          ? "Connecting…"
                          : "Connect"}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {(hasWarmStartMemory || connectedApps.length > 0) ? (
              <div className={styles.field}>
                <span className={styles.fieldLabel}>Account Context Backfill</span>
                <div className={styles.actionsRow}>
                  {hasWarmStartMemory ? (
                    <button
                      type="button"
                      className={styles.secondaryButton}
                      disabled={busyAction !== null}
                      onClick={() => void handleBackfillAction("seed_account_memory")}
                    >
                      {busyAction === "backfill-seed_account_memory"
                        ? "Importing…"
                        : "Import USER.md"}
                    </button>
                  ) : null}
                  {connectedApps.length > 0 ? (
                    <button
                      type="button"
                      className={styles.secondaryButton}
                      disabled={busyAction !== null}
                      onClick={() => void handleBackfillAction("seed_connected_apps")}
                    >
                      {busyAction === "backfill-seed_connected_apps"
                        ? "Syncing…"
                        : "Sync Connected Apps"}
                    </button>
                  ) : null}
                </div>
                {connectedApps.length > 0 ? (
                  <p className={styles.subcopy}>
                    Connected apps ({connectedApps.join(", ")}): syncs non-secret conventions only — no OAuth tokens or credentials are ever stored.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Agent Self-Port Prompt Generator */}
        <div className={styles.inlineForm}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Agent Self-Port Prompt Generator</span>
            <p className={styles.subcopy}>
              Generate a copy-paste prompt so any running or local agent can connect with a
              single-use nonce, audit its local notes, and port durable facts into Shared Memory.
            </p>
          </div>

          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <label htmlFor="sm-port-mode" className={styles.fieldLabel}>
                Prompt Mode
              </label>
              <select
                id="sm-port-mode"
                className={styles.select}
                value={portPromptMode}
                onChange={(e) => setPortPromptMode(e.target.value as PortPromptMode)}
                disabled={busyAction !== null}
              >
                <option value="connect_and_port">Connect &amp; Port All Memory</option>
                <option value="port_memory_only">Port Local Memory Only</option>
              </select>
            </div>

            <div className={styles.field}>
              <label htmlFor="sm-port-agent" className={styles.fieldLabel}>
                Target Agent (optional)
              </label>
              <select
                id="sm-port-agent"
                className={styles.select}
                value={portPromptAgentId}
                onChange={(e) => setPortPromptAgentId(e.target.value)}
                disabled={busyAction !== null}
              >
                <option value="">Any / External Agent</option>
                {existingAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name} ({agent.type})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busyAction !== null}
              onClick={() => void handleGeneratePortPrompt()}
            >
              {busyAction === "generate-port-prompt"
                ? "Generating…"
                : "Generate Agent Prompt"}
            </button>
          </div>

          {portPromptResult ? (
            <div className={styles.codeCard} data-testid="port-prompt-output">
              <div className={styles.codeCardHeader}>
                <span className={styles.fieldLabel}>
                  Self-Port Prompt ({portPromptResult.mode})
                </span>
                <button
                  type="button"
                  className={`${styles.secondaryButton} ${styles.smallButton}`}
                  onClick={() => void handleCopy("port-prompt", portPromptResult.prompt)}
                >
                  {copiedKey === "port-prompt" ? "Copied!" : "Copy Prompt"}
                </button>
              </div>
              <pre className={styles.codeBlock}>{portPromptResult.prompt}</pre>
            </div>
          ) : null}
        </div>
      </section>

      {/* 3. Connect External Apps & Clients */}
      <section className={styles.section} aria-labelledby="external-clients-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>External MCP Clients</span>
            <h2 id="external-clients-heading" className={styles.heading}>
              Connect External Apps &amp; Clients ({externalClients.length})
            </h2>
          </div>
        </div>

        <form className={styles.inlineForm} onSubmit={(e) => void handleCreateExternalClient(e)}>
          <p className={styles.subcopy}>
            Register Claude Desktop, Cursor, Windsurf, or a local CLI as a first-class principal
            using zero-secret MCP config and a short-lived join nonce.
          </p>

          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <label htmlFor="sm-client-kind" className={styles.fieldLabel}>
                Client Kind
              </label>
              <select
                id="sm-client-kind"
                className={styles.select}
                value={newClientKind}
                onChange={(e) => setNewClientKind(e.target.value as ExternalClientKind)}
                disabled={busyAction !== null}
              >
                {EXTERNAL_CLIENT_KINDS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.field}>
              <label htmlFor="sm-client-label" className={styles.fieldLabel}>
                Client Label
              </label>
              <input
                id="sm-client-label"
                className={styles.input}
                value={newClientLabel}
                onChange={(e) => setNewClientLabel(e.target.value)}
                placeholder="e.g. My Cursor IDE"
                disabled={busyAction !== null}
              />
            </div>
          </div>

          <div className={styles.actionsRow}>
            <button
              type="submit"
              className={styles.primaryButton}
              disabled={busyAction !== null}
            >
              {busyAction === "create-external-client"
                ? "Generating…"
                : "Generate App Connection"}
            </button>
          </div>
        </form>

        {createdClient ? (
          <div className={styles.inlineForm} data-testid="created-client-output">
            <div className={styles.pageRowTop}>
              <span className={styles.fieldLabel}>
                Setup for {createdClient.label} ({clientKindLabel(createdClient.clientKind)})
              </span>
              <span className={styles.badge}>
                Expires {formatTimestamp(createdClient.expiresAt)}
              </span>
            </div>

            <div className={styles.codeCard}>
              <div className={styles.codeCardHeader}>
                <span className={styles.fieldLabel}>1. Init Command</span>
                <button
                  type="button"
                  className={`${styles.secondaryButton} ${styles.smallButton}`}
                  onClick={() =>
                    void handleCopy("client-init", createdClient.mcpSnippet.initCommand)
                  }
                >
                  {copiedKey === "client-init" ? "Copied!" : "Copy Command"}
                </button>
              </div>
              <pre className={styles.codeBlock}>{createdClient.mcpSnippet.initCommand}</pre>
            </div>

            <div className={styles.codeCard}>
              <div className={styles.codeCardHeader}>
                <span className={styles.fieldLabel}>
                  2. Zero-Secret MCP Config ({createdClient.mcpSnippet.configPathHint})
                </span>
                <button
                  type="button"
                  className={`${styles.secondaryButton} ${styles.smallButton}`}
                  onClick={() =>
                    void handleCopy("client-mcp-json", createdClient.mcpSnippet.mcpConfigJson)
                  }
                >
                  {copiedKey === "client-mcp-json" ? "Copied!" : "Copy JSON"}
                </button>
              </div>
              <pre className={styles.codeBlock}>{createdClient.mcpSnippet.mcpConfigJson}</pre>
            </div>

            {createdClient.selfPortPrompt ? (
              <div className={styles.codeCard}>
                <div className={styles.codeCardHeader}>
                  <span className={styles.fieldLabel}>3. Self-Port Prompt</span>
                  <button
                    type="button"
                    className={`${styles.secondaryButton} ${styles.smallButton}`}
                    onClick={() =>
                      void handleCopy("client-port-prompt", createdClient.selfPortPrompt)
                    }
                  >
                    {copiedKey === "client-port-prompt" ? "Copied!" : "Copy Prompt"}
                  </button>
                </div>
                <pre className={styles.codeBlock}>{createdClient.selfPortPrompt}</pre>
              </div>
            ) : null}
          </div>
        ) : null}

        {externalClients.length === 0 ? (
          <div className={styles.emptyState}>
            No external apps or clients connected yet.
          </div>
        ) : (
          <ul className={styles.principalList}>
            {externalClients.map((client) => (
              <li key={client.id} className={styles.principalRow}>
                <div className={styles.principalInfo}>
                  <span className={styles.principalId}>{client.label}</span>
                  <div className={styles.badgeRow}>
                    <span className={styles.badge}>{clientKindLabel(client.clientKind)}</span>
                    <span
                      className={`${styles.badge} ${
                        client.state === "joined"
                          ? styles.badgeActive
                          : client.state === "suspended"
                            ? styles.badgePaused
                            : client.state === "left"
                              ? styles.badgeDanger
                              : ""
                      }`}
                    >
                      {client.state}
                    </span>
                  </div>
                </div>

                <div className={styles.actionsRow}>
                  {client.state === "joined" ? (
                    <button
                      type="button"
                      className={`${styles.secondaryButton} ${styles.smallButton}`}
                      disabled={busyAction !== null}
                      onClick={() => void handlePrincipalState(client.principalId, "suspended")}
                    >
                      Suspend
                    </button>
                  ) : null}
                  {client.state === "suspended" ? (
                    <button
                      type="button"
                      className={`${styles.secondaryButton} ${styles.smallButton}`}
                      disabled={busyAction !== null}
                      onClick={() => void handlePrincipalState(client.principalId, "joined")}
                    >
                      Resume
                    </button>
                  ) : null}
                  {client.state !== "left" ? (
                    <button
                      type="button"
                      className={`${styles.dangerButton} ${styles.smallButton}`}
                      disabled={busyAction !== null}
                      onClick={() => void handlePrincipalState(client.principalId, "left")}
                    >
                      Revoke
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 4. Memory Explorer */}
      <section className={styles.section} aria-labelledby="memory-explorer-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Memory Explorer</span>
            <h2 id="memory-explorer-heading" className={styles.heading}>
              Stored Pages ({filteredPages.length})
            </h2>
          </div>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={() => setShowAddForm((prev) => !prev)}
          >
            {showAddForm ? "Close Form" : "Add / Pin Memory"}
          </button>
        </div>

        <div className={styles.tabBar} role="tablist" aria-label="Filter shared memory by scope">
          {EXPLORER_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={explorerTab === tab.id}
              className={`${styles.tabButton} ${explorerTab === tab.id ? styles.tabButtonActive : ""}`}
              onClick={() => setExplorerTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <form
          className={styles.searchBar}
          onSubmit={(e) => {
            e.preventDefault();
            void loadPages({ q: searchQuery, pinnedOnly, includeArchived });
          }}
        >
          <input
            type="search"
            aria-label="Search shared memory"
            className={`${styles.input} ${styles.searchInput}`}
            placeholder="Search shared memory…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={pinnedOnly}
              onChange={(e) => {
                setPinnedOnly(e.target.checked);
                void loadPages({ q: searchQuery, pinnedOnly: e.target.checked, includeArchived });
              }}
            />
            <span>Pinned only</span>
          </label>
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => {
                setIncludeArchived(e.target.checked);
                void loadPages({ q: searchQuery, pinnedOnly, includeArchived: e.target.checked });
              }}
            />
            <span>Include archived</span>
          </label>
          <button type="submit" className={styles.secondaryButton} disabled={pagesLoading}>
            {pagesLoading ? "Searching…" : "Search"}
          </button>
        </form>

        {showAddForm ? (
          <form className={styles.inlineForm} onSubmit={(e) => void handleCreatePage(e)}>
            <div className={styles.field}>
              <label htmlFor="sm-new-title" className={styles.fieldLabel}>Title</label>
              <input
                id="sm-new-title"
                className={styles.input}
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="e.g. Architecture Decisions"
                required
              />
            </div>
            <div className={styles.field}>
              <label htmlFor="sm-new-content" className={styles.fieldLabel}>Content (Markdown)</label>
              <textarea
                id="sm-new-content"
                className={styles.textarea}
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                placeholder="Write durable context, preferences, or project notes…"
                required
              />
            </div>
            <div className={styles.field}>
              <label htmlFor="sm-new-tags" className={styles.fieldLabel}>Tags (comma-separated)</label>
              <input
                id="sm-new-tags"
                className={styles.input}
                value={newTags}
                onChange={(e) => setNewTags(e.target.value)}
                placeholder="architecture, preferences"
              />
            </div>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={newPinned}
                onChange={(e) => setNewPinned(e.target.checked)}
              />
              <span>Pin to wake-up brief</span>
            </label>
            <div className={styles.actionsRow}>
              <button
                type="submit"
                className={styles.primaryButton}
                disabled={busyAction === "create-page"}
              >
                {busyAction === "create-page" ? "Saving…" : "Save Memory"}
              </button>
            </div>
          </form>
        ) : null}

        <div className={styles.explorerLayout}>
          {filteredPages.length === 0 ? (
            <div className={styles.emptyState}>
              {pagesLoading ? "Loading pages…" : "No shared memory pages found."}
            </div>
          ) : (
            <ul className={styles.pageList}>
              {filteredPages.map((page) => {
                const workflowStatus =
                  typeof page.metadata?.workflowStatus === "string"
                    ? page.metadata.workflowStatus
                    : null;
                return (
                  <li key={page.id}>
                    <button
                      type="button"
                      className={styles.pageRowButton}
                      data-selected={selectedPageId === page.id}
                      onClick={() => void loadPageDetail(page.id)}
                    >
                      <div className={styles.pageRowTop}>
                        <span className={styles.pageTitle}>{page.title}</span>
                        <div className={styles.badgeRow}>
                          <span className={styles.badge}>{page.source}</span>
                          {page.pinned ? <span className={`${styles.badge} ${styles.badgeActive}`}>Pinned</span> : null}
                          {workflowStatus ? (
                            <span className={`${styles.badge} ${workflowStatusClass(workflowStatus)}`}>
                              {workflowStatus}
                            </span>
                          ) : null}
                          {page.actorLabel ? (
                            <span className={`${styles.badge} ${styles.actorBadge}`}>
                              {page.actorLabel}
                            </span>
                          ) : null}
                          {page.status === "archived" ? (
                            <span className={`${styles.badge} ${styles.badgePaused}`}>Archived</span>
                          ) : null}
                          <span className={styles.badge}>rev {page.revision}</span>
                        </div>
                      </div>
                      <span className={styles.pageMeta}>
                        {page.slug}
                        {page.tags.length > 0 ? ` · ${page.tags.join(", ")}` : ""}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {selectedPageId ? (
            <div className={styles.detailDrawer} data-testid="memory-detail-drawer">
              {detailLoading || !selectedPage ? (
                <p className={styles.subcopy}>Loading page details…</p>
              ) : (
                <>
                  <div className={styles.detailHeader}>
                    <div className={styles.sectionTitleGroup}>
                      <span className={styles.eyebrow}>
                        {selectedPage.source} / {selectedPage.slug} · rev {selectedPage.revision}
                      </span>
                      <h3 className={styles.heading}>{selectedPage.title}</h3>
                      <div className={styles.badgeRow}>
                        {selectedPage.actorLabel ? (
                          <span className={`${styles.badge} ${styles.actorBadge}`}>
                            {selectedPage.actorLabel}
                          </span>
                        ) : null}
                        {typeof selectedPage.metadata?.workflowStatus === "string" ? (
                          <span
                            className={`${styles.badge} ${workflowStatusClass(selectedPage.metadata.workflowStatus)}`}
                          >
                            {selectedPage.metadata.workflowStatus}
                          </span>
                        ) : null}
                        {typeof selectedPage.metadata?.assignedTo === "string" &&
                        selectedPage.metadata.assignedTo ? (
                          <span className={styles.badge}>
                            Assigned: {selectedPage.metadata.assignedTo}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className={styles.actionsRow}>
                      {selectedPage.status === "active" ? (
                        <button
                          type="button"
                          className={`${styles.dangerButton} ${styles.smallButton}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleArchivePage(selectedPage.id)}
                        >
                          {busyAction === `archive-${selectedPage.id}` ? "Archiving…" : "Archive"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`${styles.secondaryButton} ${styles.smallButton}`}
                        onClick={() => {
                          setSelectedPageId(null);
                          setSelectedPage(null);
                          setSelectedRevisions([]);
                        }}
                      >
                        Close
                      </button>
                    </div>
                  </div>

                  <pre className={styles.markdownBody}>{selectedPage.bodyMd}</pre>

                  <div className={styles.field}>
                    <span className={styles.fieldLabel}>
                      Revision History ({selectedRevisions.length})
                    </span>
                    {selectedRevisions.length === 0 ? (
                      <div className={styles.emptyState}>No revisions recorded yet.</div>
                    ) : (
                      <ul className={styles.revisionList}>
                        {selectedRevisions.map((rev) => (
                          <li key={rev.id} className={styles.revisionRow}>
                            <div className={styles.principalInfo}>
                              <span className={styles.pageMeta}>
                                rev {rev.revision} · {formatTimestamp(rev.createdAt)}
                                {rev.changeReason ? ` · ${rev.changeReason}` : ""}
                              </span>
                            </div>
                            {rev.revision !== selectedPage.revision ? (
                              <button
                                type="button"
                                className={`${styles.secondaryButton} ${styles.smallButton}`}
                                disabled={busyAction !== null}
                                onClick={() => void handleRevertRevision(selectedPage.id, rev.revision)}
                              >
                                {busyAction === `revert-${selectedPage.id}-${rev.revision}`
                                  ? "Reverting…"
                                  : `Revert to rev ${rev.revision}`}
                              </button>
                            ) : (
                              <span className={styles.badge}>Current</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : null}
        </div>
      </section>

      {/* 5. Connected Agents */}
      <section className={styles.section} aria-labelledby="connected-agents-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Connected Agents</span>
            <h2 id="connected-agents-heading" className={styles.heading}>
              Agent Principals ({state.principals.length})
            </h2>
          </div>
        </div>

        {state.principals.length === 0 ? (
          <div className={styles.emptyState}>
            No agents are connected yet. Newly launched agents will connect automatically when auto-join is enabled.
          </div>
        ) : (
          <ul className={styles.principalList}>
            {state.principals.map((principal) => (
              <li key={principal.principalId} className={styles.principalRow}>
                <div className={styles.principalInfo}>
                  <span className={styles.principalId}>{principal.agentIdentityId}</span>
                  <div className={styles.badgeRow}>
                    <span
                      className={`${styles.badge} ${
                        principal.state === "joined"
                          ? styles.badgeActive
                          : principal.state === "suspended"
                            ? styles.badgePaused
                            : principal.state === "left"
                              ? styles.badgeDanger
                              : ""
                      }`}
                    >
                      {principal.state}
                    </span>
                    <span className={styles.badge}>
                      {principal.keyRegistered ? "Key registered" : "Awaiting key"}
                    </span>
                  </div>
                </div>

                <div className={styles.actionsRow}>
                  {principal.state === "joined" ? (
                    <button
                      type="button"
                      className={`${styles.secondaryButton} ${styles.smallButton}`}
                      disabled={busyAction !== null}
                      onClick={() => void handlePrincipalState(principal.principalId, "suspended")}
                    >
                      Suspend
                    </button>
                  ) : null}
                  {principal.state === "suspended" ? (
                    <button
                      type="button"
                      className={`${styles.secondaryButton} ${styles.smallButton}`}
                      disabled={busyAction !== null}
                      onClick={() => void handlePrincipalState(principal.principalId, "joined")}
                    >
                      Resume
                    </button>
                  ) : null}
                  {principal.state !== "left" ? (
                    <button
                      type="button"
                      className={`${styles.dangerButton} ${styles.smallButton}`}
                      disabled={busyAction !== null}
                      onClick={() => void handlePrincipalState(principal.principalId, "left")}
                    >
                      Revoke
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 6. Dedicated gbrain Engine (Tier B) */}
      <section className={styles.section} aria-labelledby="gbrain-engine-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Dedicated gbrain Engine (Tier B)</span>
            <h2 id="gbrain-engine-heading" className={styles.heading}>
              {eligibility?.eligible
                ? "Dedicated gbrain available"
                : "Upgrade for Dedicated gbrain"}
            </h2>
          </div>
          <span className={styles.badge}>
            {eligibility?.eligible ? "Eligible" : `Plan: ${eligibility?.planKey ?? "current"}`}
          </span>
        </div>

        {!eligibility?.eligible ? (
          <>
            <p className={styles.subcopy}>
              Dedicated gbrain (Tier B) is available on Power ($19.99/mo), Command ($49/mo), or
              Self-hosted installations. Your account currently uses Hivra Shared Memory (Tier A)
              at zero extra token cost.
            </p>
            {eligibility?.reason ? (
              <p className={styles.subcopy}>{eligibility.reason}</p>
            ) : null}
            <div className={styles.actionsRow}>
              <Link href="/dashboard/billing?tab=plans" className={styles.primaryButton}>
                View Plans
              </Link>
            </div>
          </>
        ) : (
          <>
            <p className={styles.subcopy}>
              Pool-accounted oversubscription + idle scale-to-zero:{" "}
              {pool
                ? `${pool.reservedCpu} vCPU reserved / ${pool.burstCpu} vCPU burst, ${pool.reservedRamMb} MB RAM, scales to zero after ${pool.scaleToZeroIdleMinutes}m idle`
                : "0.25 vCPU reserved / 1 vCPU burst, 512 MB RAM, scales to zero after 15m idle"}
              . Transferring between Tier A and gbrain switches running agents transparently on
              their next tool call without changing running boxes.
            </p>

            <div className={styles.inlineForm}>
              <div className={styles.field}>
                <label htmlFor="gbrain-endpoint" className={styles.fieldLabel}>
                  gbrain Endpoint URL
                </label>
                <input
                  id="gbrain-endpoint"
                  className={styles.input}
                  type="url"
                  placeholder="https://gbrain.example.com"
                  value={gbrainEndpoint}
                  onChange={(e) => setGbrainEndpoint(e.target.value)}
                />
              </div>
              <div className={styles.field}>
                <label htmlFor="gbrain-token" className={styles.fieldLabel}>
                  Bearer Token (optional)
                </label>
                <input
                  id="gbrain-token"
                  className={styles.input}
                  type="password"
                  placeholder="Leave blank if unchanged"
                  value={gbrainBearerToken}
                  onChange={(e) => setGbrainBearerToken(e.target.value)}
                />
              </div>

              <div className={styles.actionsRow}>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  disabled={busyAction !== null}
                  onClick={() => void handleGbrainAction("plan")}
                >
                  {busyAction === "gbrain-plan" ? "Checking…" : "Check Launch Plan"}
                </button>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  disabled={busyAction !== null}
                  onClick={() => void handleGbrainAction("connect")}
                >
                  {busyAction === "gbrain-connect" ? "Connecting…" : "Connect gbrain"}
                </button>
                {state.config?.backend === "gbrain" ? (
                  <button
                    type="button"
                    className={styles.primaryButton}
                    disabled={busyAction !== null}
                    onClick={() => void handleGbrainAction("migrate_to_hivra_pg")}
                  >
                    {busyAction === "gbrain-migrate_to_hivra_pg"
                      ? "Transferring…"
                      : "Transfer to Tier A"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={styles.primaryButton}
                    disabled={busyAction !== null}
                    onClick={() => void handleGbrainAction("migrate_to_gbrain")}
                  >
                    {busyAction === "gbrain-migrate_to_gbrain"
                      ? "Transferring…"
                      : "Transfer to gbrain"}
                  </button>
                )}
              </div>

              {gbrainPlanResult ? (
                <pre className={styles.markdownBody}>{gbrainPlanResult}</pre>
              ) : null}
            </div>
          </>
        )}
      </section>

      {/* 7. Danger Zone — Erase All Shared Memory */}
      <section
        className={`${styles.section} ${styles.dangerSection}`}
        aria-labelledby="erase-shared-memory-heading"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Danger Zone</span>
            <h2 id="erase-shared-memory-heading" className={styles.heading}>
              Erase All Shared Memory
            </h2>
          </div>
        </div>

        <p className={styles.subcopy}>
          Permanently deletes all shared memory pages and immutable revision history for your
          account. Export Markdown first if you want a backup. Type{" "}
          <strong>{ERASE_CONFIRM_PHRASE}</strong> to enable erasure.
        </p>

        <div className={styles.field}>
          <label htmlFor="erase-shared-memory-confirm" className={styles.fieldLabel}>
            Type {ERASE_CONFIRM_PHRASE} to confirm
          </label>
          <input
            id="erase-shared-memory-confirm"
            className={styles.input}
            value={eraseConfirmInput}
            onChange={(e) => setEraseConfirmInput(e.target.value)}
            placeholder={ERASE_CONFIRM_PHRASE}
            autoComplete="off"
          />
        </div>

        <div className={styles.actionsRow}>
          <button
            type="button"
            className={styles.dangerButton}
            disabled={eraseConfirmInput !== ERASE_CONFIRM_PHRASE || busyAction !== null}
            onClick={() => void handleEraseAll()}
          >
            {busyAction === "erase" ? "Erasing…" : "Erase All Shared Memory"}
          </button>
        </div>
      </section>
    </div>
  );
}
