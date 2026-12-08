"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

import type { BrainPage, BrainPageRevision } from "@/lib/agent-network/brain-types";
import { AgentMeshAndMovesPanel } from "./AgentMeshAndMovesPanel";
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

export interface MorningBriefItem {
  id: string;
  slug: string;
  title: string;
  updatedAt: string;
  actorLabel?: string;
  metadata?: Record<string, unknown>;
}

export interface MorningBriefView {
  activeHandoffs: MorningBriefItem[];
  blockedHandoffs: MorningBriefItem[];
  pendingProposalsCount: number;
  recentLessons: Array<{ id: string; slug: string; title: string; updatedAt: string }>;
  recentPages: MorningBriefItem[];
  episodeSummaryCount: number;
  generatedAt: string;
}

export type ImportProvider = "chatgpt" | "claude" | "gemini" | "markdown";

export interface ImportedMemoryPagePreview {
  slug: string;
  title: string;
  pageType: string;
  tags: string[];
  bodyMd: string;
}

export interface SkippedSensitiveItem {
  title: string;
  reason: string;
}

export interface MemoryImportResult {
  dryRun: boolean;
  importedCount: number;
  pages: ImportedMemoryPagePreview[];
  skippedSensitive: SkippedSensitiveItem[];
}

export interface MemoryReviewProposal {
  id: string;
  kind: string;
  status: "pending" | "approved" | "rejected" | "undone";
  title: string;
  rationale: string;
  evalPassed: boolean;
  createdAt: string;
  proposedPayload?: Record<string, unknown>;
}

export interface MemoryReviewCounts {
  pending: number;
  approved: number;
  rejected: number;
  undone: number;
}

export interface EpisodePrincipalSummary {
  principalId: string;
  rootCount: number;
  latestAt: string;
}

export interface EpisodeNodeView {
  id: string;
  level: number;
  seq: number;
  summaryLine: string;
  rawContent: string | null;
  childCount: number;
  tags: string[];
  createdAt: string;
}

interface EpisodeZoomView {
  node: EpisodeNodeView;
  children: EpisodeNodeView[];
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

const IMPORT_PROVIDERS: ReadonlyArray<{ id: ImportProvider; label: string; placeholder: string }> = [
  {
    id: "chatgpt",
    label: "ChatGPT",
    placeholder: "Paste exported ChatGPT memories or custom instructions…",
  },
  {
    id: "claude",
    label: "Claude",
    placeholder: "Paste exported Claude project knowledge or memory notes…",
  },
  {
    id: "gemini",
    label: "Gemini",
    placeholder: "Paste exported Gemini saved info or notes…",
  },
  {
    id: "markdown",
    label: "Markdown",
    placeholder: "Paste Markdown notes (sections split by headings)…",
  },
];

function unwrapPayload<T>(payload: unknown): T | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (record.success === false) return null;
  if ("data" in record && record.data !== undefined && record.data !== null) {
    return record.data as T;
  }
  return payload as T;
}

function extractErrorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string") {
    return (payload as { error: string }).error;
  }
  return fallback;
}

function proposalKindLabel(kind: string): string {
  switch (kind) {
    case "merge_duplicate":
      return "Merge duplicate";
    case "resolve_contradiction":
      return "Resolve contradiction";
    case "archive_stale":
      return "Archive stale";
    case "lesson_from_mistake":
    case "lesson":
      return "Lesson from mistake";
    case "promote_to_shared":
    case "promote":
      return "Promote to shared";
    default:
      return kind.replace(/_/g, " ");
  }
}

function proposalStatusClass(status: MemoryReviewProposal["status"]): string {
  switch (status) {
    case "approved":
      return styles.badgeActive;
    case "pending":
      return styles.badgePaused;
    case "rejected":
      return styles.badgeDanger;
    default:
      return "";
  }
}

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

  // Wave 4 — Cross-Agent Morning Brief state
  const [morningBrief, setMorningBrief] = useState<MorningBriefView | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);

  // Wave 4 — Import from ChatGPT / Claude / Gemini / Markdown state
  const [importProvider, setImportProvider] = useState<ImportProvider>("chatgpt");
  const [importRawText, setImportRawText] = useState("");
  const [importResult, setImportResult] = useState<MemoryImportResult | null>(null);

  // Wave 4 — Review Memory & Lessons Inbox state
  const [reviewProposals, setReviewProposals] = useState<MemoryReviewProposal[]>([]);
  const [reviewCounts, setReviewCounts] = useState<MemoryReviewCounts | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);

  // Wave 4 — Episodic Memory Tree & Zoom Viewer state
  const [episodePrincipals, setEpisodePrincipals] = useState<EpisodePrincipalSummary[]>([]);
  const [selectedEpisodePrincipalId, setSelectedEpisodePrincipalId] = useState<string>("");
  const selectedEpisodePrincipalIdRef = useRef<string>("");
  selectedEpisodePrincipalIdRef.current = selectedEpisodePrincipalId;
  const pagesReqSeqRef = useRef(0);
  const pageDetailReqSeqRef = useRef(0);
  const [episodeNodes, setEpisodeNodes] = useState<EpisodeNodeView[]>([]);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [zoomedNodesById, setZoomedNodesById] = useState<Record<string, EpisodeZoomView>>({});
  const [zoomLoadingId, setZoomLoadingId] = useState<string | null>(null);

  // Optional BYO Small-LLM Summarizer state (Agent's Own Subscription on by default)
  const [summarizerProvider, setSummarizerProvider] = useState<
    "off" | "local_cli" | "openrouter" | "openai_compatible" | "anthropic"
  >("local_cli");
  const [summarizerModel, setSummarizerModel] = useState<string>("auto");
  const [summarizerBaseUrl, setSummarizerBaseUrl] = useState<string>("");
  const [summarizerApiKey, setSummarizerApiKey] = useState<string>("");
  const [summarizerHasSavedKey, setSummarizerHasSavedKey] = useState<boolean>(false);
  const [summarizerClearKey, setSummarizerClearKey] = useState<boolean>(false);
  const [summarizerPresets, setSummarizerPresets] = useState<
    Record<string, Array<{ id: string; label: string }>>
  >({
    local_cli: [
      { id: "auto", label: "Auto-detect (Claude Haiku / Codex)" },
      { id: "claude:haiku", label: "Claude Code — Haiku" },
      { id: "codex:gpt-4o-mini", label: "Codex — gpt-4o-mini" },
    ],
    openrouter: [
      { id: "google/gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite" },
      { id: "openai/gpt-4o-mini", label: "GPT-4o Mini" },
      { id: "anthropic/claude-haiku-4-5", label: "Claude Haiku 4.5" },
      { id: "deepseek/deepseek-chat-v3-0324", label: "DeepSeek V3" },
    ],
    openai_compatible: [
      { id: "gpt-4o-mini", label: "GPT-4o Mini" },
      { id: "gpt-4.1-nano", label: "GPT-4.1 Nano" },
      { id: "llama-3.1-8b-instant", label: "Llama 3.1 8B Instant" },
    ],
    anthropic: [{ id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }],
  });
  const [summarizerResult, setSummarizerResult] = useState<string | null>(null);

  // Optional BYO Semantic Embeddings state ($0 local hybrid by default)
  const [embeddingProvider, setEmbeddingProvider] = useState<
    "local" | "openrouter" | "openai_compatible"
  >("local");
  const [embeddingModel, setEmbeddingModel] = useState<string>("");
  const [embeddingBaseUrl, setEmbeddingBaseUrl] = useState<string>("");
  const [embeddingApiKey, setEmbeddingApiKey] = useState<string>("");
  const [embeddingHasSavedKey, setEmbeddingHasSavedKey] = useState<boolean>(false);
  const [embeddingClearKey, setEmbeddingClearKey] = useState<boolean>(false);
  const [embeddingPresets, setEmbeddingPresets] = useState<
    Record<string, Array<{ id: string; label: string }>>
  >({
    openrouter: [
      { id: "openai/text-embedding-3-small", label: "OpenAI text-embedding-3-small" },
      { id: "qwen/qwen3-embedding-8b", label: "Qwen3 Embedding 8B" },
      { id: "mistralai/mistral-embed", label: "Mistral Embed" },
    ],
    openai_compatible: [
      { id: "text-embedding-3-small", label: "OpenAI text-embedding-3-small" },
      { id: "nomic-embed-text", label: "nomic-embed-text (Ollama)" },
    ],
  });
  const [embeddingResult, setEmbeddingResult] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      episodesAbortRef.current?.abort();
      zoomAbortRef.current?.abort();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async (key: string, text: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setError("Clipboard access is unavailable in this browser context.");
        return;
      }
      await navigator.clipboard.writeText(text);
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

  const pagesSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const episodesAbortRef = useRef<AbortController | null>(null);
  const zoomAbortRef = useRef<AbortController | null>(null);
  const selectedPrincipalIdRef = useRef(selectedEpisodePrincipalId);
  selectedPrincipalIdRef.current = selectedEpisodePrincipalId;

  const loadPages = useCallback(async (opts?: { q?: string; pinnedOnly?: boolean; includeArchived?: boolean }) => {
    const seq = ++pagesSeqRef.current;
    setPagesLoading(true);
    try {
      const params = new URLSearchParams();
      const q = opts?.q ?? searchQuery; const pinned = opts?.pinnedOnly ?? pinnedOnly; const archived = opts?.includeArchived ?? includeArchived;
      if (q.trim()) params.set("q", q.trim());
      if (pinned) params.set("pinnedOnly", "true");
      if (archived) params.set("includeArchived", "true");
      const queryString = params.toString();
      const res = await fetch(`/api/account/shared-memory/pages${queryString ? `?${queryString}` : ""}`, { cache: "no-store" });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string; data?: { pages?: SharedMemoryPageView[] } } | null;
      if (seq !== pagesSeqRef.current) return;
      if (!res.ok || !payload?.success) { setError(payload?.error || "Could not load shared memory pages."); setPagesLoading(false); return; }
      setPages(Array.isArray(payload.data?.pages) ? payload.data.pages : []);
      setPagesLoading(false);
    } catch { if (seq === pagesSeqRef.current) { setError("Could not load shared memory pages."); setPagesLoading(false); } }
  }, [searchQuery, pinnedOnly, includeArchived]);

  const loadPageDetail = useCallback(async (pageId: string) => {
    const seq = ++detailSeqRef.current;
    setSelectedPageId(pageId); setDetailLoading(true); setError(null);
    try {
      const res = await fetch(`/api/account/shared-memory/pages/${encodeURIComponent(pageId)}`, { cache: "no-store" });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string; data?: { page?: SharedMemoryPageView; revisions?: BrainPageRevision[] } } | null;
      if (seq !== detailSeqRef.current) return;
      if (!res.ok || !payload?.success || !payload.data?.page) { setError(payload?.error || "Could not load page details."); setSelectedPage(null); setDetailLoading(false); return; }
      setSelectedPage(payload.data.page);
      setSelectedRevisions(Array.isArray(payload.data.revisions) ? payload.data.revisions : []);
      setDetailLoading(false);
    } catch { if (seq === detailSeqRef.current) { setError("Could not load page details."); setSelectedPage(null); setDetailLoading(false); } }
  }, []);

  const loadMorningBrief = useCallback(async (opts?: { silent?: boolean }) => {
    setBriefLoading(true);
    try {
      const res = await fetch("/api/account/shared-memory/morning-brief", { cache: "no-store" });
      const raw = await res.json().catch(() => null);
      if (!res.ok) {
        if (!opts?.silent) {
          setError(extractErrorMessage(raw, "Could not load morning brief."));
        }
        setBriefLoading(false);
        return;
      }
      const data = unwrapPayload<{ brief?: MorningBriefView } & Partial<MorningBriefView>>(raw);
      const candidate = data?.brief ?? (Array.isArray(data?.activeHandoffs) ? (data as MorningBriefView) : null);
      if (candidate && Array.isArray(candidate.activeHandoffs)) {
        setMorningBrief(candidate);
      } else {
        setMorningBrief(null);
      }
      setBriefLoading(false);
    } catch {
      if (!opts?.silent) {
        setError("Could not load morning brief.");
      }
      setBriefLoading(false);
    }
  }, []);

  const loadReviewInbox = useCallback(async (opts?: { silent?: boolean }) => {
    setReviewLoading(true);
    try {
      const res = await fetch("/api/account/shared-memory/review", { cache: "no-store" });
      const raw = await res.json().catch(() => null);
      if (!res.ok) {
        if (!opts?.silent) {
          setError(extractErrorMessage(raw, "Could not load review inbox."));
        }
        setReviewLoading(false);
        return;
      }
      const data = unwrapPayload<{
        proposals?: MemoryReviewProposal[];
        counts?: MemoryReviewCounts;
      }>(raw);
      if (data && Array.isArray(data.proposals)) {
        setReviewProposals(data.proposals);
        if (data.counts) {
          setReviewCounts(data.counts);
        }
      } else {
        setReviewProposals([]);
        setReviewCounts(null);
      }
      setReviewLoading(false);
    } catch {
      if (!opts?.silent) {
        setError("Could not load review inbox.");
      }
      setReviewLoading(false);
    }
  }, []);

  const loadEpisodeNodes = useCallback(async (principalId: string, opts?: { silent?: boolean }) => {
    episodesAbortRef.current?.abort(); zoomAbortRef.current?.abort();
    if (!principalId) { setEpisodeNodes([]); setZoomedNodesById({}); setEpisodesLoading(false); return; }
    const controller = new AbortController(); episodesAbortRef.current = controller;
    setEpisodesLoading(true);
    try {
      const res = await fetch(`/api/account/shared-memory/episodes?principalId=${encodeURIComponent(principalId)}`, { cache: "no-store", signal: controller.signal });
      const raw = await res.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!res.ok) {
        if (!opts?.silent) setError(extractErrorMessage(raw, "Could not load episodic memory nodes."));
        setEpisodesLoading(false); return;
      }
      const data = unwrapPayload<{ nodes?: EpisodeNodeView[] }>(raw);
      setEpisodeNodes(Array.isArray(data?.nodes) ? data.nodes : []);
      setZoomedNodesById({}); setEpisodesLoading(false);
    } catch {
      if (!controller.signal.aborted) {
        if (!opts?.silent) setError("Could not load episodic memory nodes.");
        setEpisodesLoading(false);
      }
    }
  }, []);

  const loadEpisodePrincipals = useCallback(async (opts?: { silent?: boolean }) => {
    setEpisodesLoading(true);
    try {
      const res = await fetch("/api/account/shared-memory/episodes", { cache: "no-store" });
      const raw = await res.json().catch(() => null);
      if (!res.ok) {
        if (!opts?.silent) setError(extractErrorMessage(raw, "Could not load episodic memory trees."));
        setEpisodesLoading(false); return;
      }
      const data = unwrapPayload<{ principals?: EpisodePrincipalSummary[] }>(raw);
      const list = Array.isArray(data?.principals) ? data.principals : [];
      setEpisodePrincipals(list);
      if (list.length > 0) {
        const currentSel = selectedPrincipalIdRef.current;
        const resolvedId = currentSel && list.some((p) => p.principalId === currentSel) ? currentSel : list[0].principalId;
        setSelectedEpisodePrincipalId(resolvedId);
        await loadEpisodeNodes(resolvedId, opts);
      } else {
        setSelectedEpisodePrincipalId("");
        setEpisodeNodes([]);
        setZoomedNodesById({});
        setEpisodesLoading(false);
      }
    } catch {
      if (!opts?.silent) {
        setError("Could not load episodic memory trees.");
      }
      setEpisodesLoading(false);
    }
  }, [loadEpisodeNodes]);

  const loadSummarizerConfig = useCallback(async () => {
    try {
      const res = await fetch("/api/account/shared-memory/summarizer", { cache: "no-store" });
      if (!res.ok) return;
      const raw = await res.json().catch(() => null);
      const data = unwrapPayload<{
        summarizer?: {
          provider?: "off" | "local_cli" | "openrouter" | "openai_compatible" | "anthropic";
          model?: string | null;
          baseUrl?: string | null;
          hasApiKey?: boolean;
        };
        embedding?: {
          provider?: "local" | "openrouter" | "openai_compatible";
          model?: string | null;
          baseUrl?: string | null;
          hasApiKey?: boolean;
        };
        presets?: Record<string, Array<{ id: string; label: string }>>;
        embeddingPresets?: Record<string, Array<{ id: string; label: string }>>;
      }>(raw);
      if (data?.summarizer) {
        setSummarizerProvider(data.summarizer.provider ?? "local_cli");
        setSummarizerModel(data.summarizer.model ?? "auto");
        setSummarizerBaseUrl(data.summarizer.baseUrl ?? "");
        setSummarizerHasSavedKey(Boolean(data.summarizer.hasApiKey));
      }
      if (data?.embedding) {
        setEmbeddingProvider(data.embedding.provider ?? "local");
        setEmbeddingModel(data.embedding.model ?? "");
        setEmbeddingBaseUrl(data.embedding.baseUrl ?? "");
        setEmbeddingHasSavedKey(Boolean(data.embedding.hasApiKey));
      }
      if (data?.presets && typeof data.presets === "object") {
        setSummarizerPresets(data.presets);
      }
      if (data?.embeddingPresets && typeof data.embeddingPresets === "object") {
        setEmbeddingPresets(data.embeddingPresets);
      }
    } catch {
      // Best-effort optional settings load.
    }
  }, []);

  const handleSummarizerAction = async (action: "save" | "test" | "upgrade_tree") => {
    setBusyAction("summarizer-" + action);
    setError(null);
    setNotice(null);
    setSummarizerResult(null);
    try {
      const body: Record<string, unknown> = {
        action,
        provider: summarizerProvider,
        model: summarizerModel.trim(),
        baseUrl: summarizerBaseUrl.trim(),
        clearApiKey: summarizerClearKey,
      };
      if (summarizerApiKey.trim()) {
        body.apiKey = summarizerApiKey.trim();
      }
      const res = await fetch("/api/account/shared-memory/summarizer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok || raw?.success === false) {
        setError(raw?.error || "Summarizer request failed.");
        return;
      }
      const data = unwrapPayload<{
        summarizer?: {
          provider?: "off" | "local_cli" | "openrouter" | "openai_compatible" | "anthropic";
          model?: string | null;
          baseUrl?: string | null;
          hasApiKey?: boolean;
        };
        preview?: string;
        latencyMs?: number;
        upgradedCount?: number;
        scannedCount?: number;
        skippedReason?: string;
      }>(raw);
      if (action === "save" && data?.summarizer) {
        setSummarizerProvider(data.summarizer.provider ?? "off");
        setSummarizerModel(data.summarizer.model ?? "");
        setSummarizerBaseUrl(data.summarizer.baseUrl ?? "");
        setSummarizerHasSavedKey(Boolean(data.summarizer.hasApiKey));
        setSummarizerApiKey("");
        setSummarizerClearKey(false);
        setNotice(
          data.summarizer.provider === "off"
            ? "Episodic summarizer set to deterministic SQL mode."
            : "Saved small-LLM summarizer (" + data.summarizer.provider + " / " + (data.summarizer.model ?? "") + ").",
        );
      } else if (action === "test" && data?.preview) {
        setSummarizerResult(
          "Test preview (" + String(data.latencyMs ?? 0) + "ms): " + data.preview,
        );
      } else if (action === "upgrade_tree") {
        setSummarizerResult(
          data?.skippedReason === "disabled"
            ? "Enable and save a small-LLM provider first to upgrade existing tree summaries."
            : "Upgraded " + String(data?.upgradedCount ?? 0) + " of " + String(data?.scannedCount ?? 0) + " merged zoom-tree summary node(s).",
        );
        if (selectedEpisodePrincipalId) {
          void loadEpisodeNodes(selectedEpisodePrincipalId, { silent: true });
        }
      }
    } catch {
      setError("Summarizer request failed.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleEmbeddingAction = async (
    action: "save_embedding" | "test_embedding" | "reindex_embeddings",
  ) => {
    setBusyAction("embedding-" + action);
    setError(null);
    setNotice(null);
    setEmbeddingResult(null);
    try {
      const body: Record<string, unknown> = {
        action,
        provider: embeddingProvider,
        model: embeddingModel.trim(),
        baseUrl: embeddingBaseUrl.trim(),
        clearApiKey: embeddingClearKey,
      };
      if (embeddingApiKey.trim()) {
        body.apiKey = embeddingApiKey.trim();
      }
      const res = await fetch("/api/account/shared-memory/summarizer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok || raw?.success === false) {
        setError(raw?.error || "Embedding settings request failed.");
        return;
      }
      const data = unwrapPayload<{
        embedding?: {
          provider?: "local" | "openrouter" | "openai_compatible";
          model?: string | null;
          baseUrl?: string | null;
          hasApiKey?: boolean;
        };
        model?: string;
        dimensions?: number;
        latencyMs?: number;
        reindexedCount?: number;
        scannedCount?: number;
      }>(raw);
      if (action === "save_embedding" && data?.embedding) {
        setEmbeddingProvider(data.embedding.provider ?? "local");
        setEmbeddingModel(data.embedding.model ?? "");
        setEmbeddingBaseUrl(data.embedding.baseUrl ?? "");
        setEmbeddingHasSavedKey(Boolean(data.embedding.hasApiKey));
        setEmbeddingApiKey("");
        setEmbeddingClearKey(false);
        setNotice(
          data.embedding.provider === "local"
            ? "Embeddings set to built-in local hybrid mode ($0)."
            : "Saved BYO embeddings (" + data.embedding.provider + " / " + (data.embedding.model ?? "") + "). Click Re-index Pages to refresh vectors.",
        );
      } else if (action === "test_embedding") {
        setEmbeddingResult(
          "Embedding OK (" + String(data?.latencyMs ?? 0) + "ms): " + (data?.model ?? "local") + " · " + String(data?.dimensions ?? 0) + " dims",
        );
      } else if (action === "reindex_embeddings") {
        setEmbeddingResult(
          "Re-indexed " + String(data?.reindexedCount ?? 0) + " of " + String(data?.scannedCount ?? 0) + " page(s) with " + (data?.model ?? "local-trigram-v1") + ".",
        );
      }
    } catch {
      setError("Embedding settings request failed.");
    } finally {
      setBusyAction(null);
    }
  };

  useEffect(() => {
    void loadState();
  }, [loadState]);

  useEffect(() => {
    if (state?.enabled && state.optedIn) {
      void loadPages({ q: "", pinnedOnly: false, includeArchived: false });
      void loadMorningBrief({ silent: true });
      void loadReviewInbox({ silent: true });
      void loadEpisodePrincipals({ silent: true });
      void loadSummarizerConfig();
    }
    // Load initial pages and Wave 4 auxiliary views once opted in.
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
    if (busyActionRef.current) return;
    const trimmedLabel = newClientLabel.trim();
    if (!trimmedLabel) {
      setError("Enter a label for the external app or client.");
      return;
    }
    busyActionRef.current = "create-external-client";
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
      busyActionRef.current = null;
      setBusyAction(null);
    }
  };

  const handleCreatePage = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busyActionRef.current) return;
    if (!newTitle.trim() || !newContent.trim()) {
      setError("Title and content are required.");
      return;
    }
    busyActionRef.current = "create-page";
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
      busyActionRef.current = null;
      setBusyAction(null);
    }
  };

  const handleRevertRevision = async (pageId: string, targetRevision: number) => {
    if (busyActionRef.current) return;
    busyActionRef.current = `revert-${pageId}-${targetRevision}`;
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
      busyActionRef.current = null;
      setBusyAction(null);
    }
  };

  const handleArchivePage = async (pageId: string) => {
    if (busyActionRef.current) return;
    busyActionRef.current = `archive-${pageId}`;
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
      detailSeqRef.current += 1;
      setSelectedPageId(null);
      setSelectedPage(null);
      setSelectedRevisions([]);
      setNotice("Memory page archived.");
      await loadPages();
    } catch {
      setError("Could not archive memory page.");
    } finally {
      busyActionRef.current = null;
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

  const handleImportFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = typeof file.text === "function"
        ? await file.text()
        : await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ""));
            reader.onerror = () => reject(new Error("Could not read file."));
            reader.readAsText(file);
          });
      setImportRawText(text);
      setImportResult(null);
    } catch {
      setError("Could not read the selected import file.");
    }
  };

  const handleImportMemory = async (dryRun: boolean) => {
    if (!importRawText.trim()) {
      setError("Paste exported memory text or select a file first.");
      return;
    }
    const actionKey = dryRun ? "import-preview" : "import-commit";
    setBusyAction(actionKey);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account/shared-memory/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: importProvider,
          rawText: importRawText,
          dryRun,
        }),
      });
      const raw = await res.json().catch(() => null);
      const data = unwrapPayload<MemoryImportResult>(raw);
      if (!res.ok || !data || !Array.isArray(data.pages)) {
        setError(extractErrorMessage(raw, "Could not process memory import."));
        return;
      }
      setImportResult({
        dryRun: Boolean(data.dryRun),
        importedCount: typeof data.importedCount === "number" ? data.importedCount : data.pages.length,
        pages: data.pages,
        skippedSensitive: Array.isArray(data.skippedSensitive) ? data.skippedSensitive : [],
      });
      if (!dryRun) {
        setNotice(`Imported ${data.importedCount ?? data.pages.length} memory page(s) into Shared Memory.`);
        await Promise.all([loadPages(), loadMorningBrief({ silent: true })]);
      }
    } catch {
      setError("Could not process memory import.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleReviewScan = async () => {
    setBusyAction("review-scan");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account/shared-memory/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "scan" }),
      });
      const raw = await res.json().catch(() => null);
      const data = unwrapPayload<{
        created?: MemoryReviewProposal[];
        scannedPages?: number;
        scannedEpisodes?: number;
      }>(raw);
      if (!res.ok || !data) {
        setError(extractErrorMessage(raw, "Could not run tidy-up scan."));
        return;
      }
      const createdCount = Array.isArray(data.created) ? data.created.length : 0;
      setNotice(
        `Tidy-up scan complete: ${createdCount} new proposal${createdCount === 1 ? "" : "s"} found.`,
      );
      await Promise.all([loadReviewInbox({ silent: true }), loadMorningBrief({ silent: true })]);
    } catch {
      setError("Could not run tidy-up scan.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleReviewAction = async (
    action: "approve" | "reject" | "undo",
    proposalId: string,
  ) => {
    setBusyAction(`review-${action}-${proposalId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account/shared-memory/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, proposalId }),
      });
      const raw = await res.json().catch(() => null);
      const data = unwrapPayload<{ proposal?: MemoryReviewProposal }>(raw);
      if (!res.ok || !data) {
        setError(extractErrorMessage(raw, `Could not ${action} proposal.`));
        return;
      }
      if (data.proposal) {
        setReviewProposals((prev) =>
          prev.map((item) => (item.id === proposalId ? data.proposal! : item)),
        );
      }
      setNotice(
        action === "approve"
          ? "Proposal approved and applied."
          : action === "reject"
            ? "Proposal rejected."
            : "Proposal undone and reverted.",
      );
      await Promise.all([
        loadReviewInbox({ silent: true }),
        loadMorningBrief({ silent: true }),
        loadPages(),
      ]);
    } catch {
      setError(`Could not ${action} proposal.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleZoomEpisodeNode = async (nodeId: string) => {
    zoomAbortRef.current?.abort();
    const controller = new AbortController(); zoomAbortRef.current = controller;
    const principalAtStart = selectedPrincipalIdRef.current;
    setZoomLoadingId(nodeId); setError(null);
    try {
      const res = await fetch(`/api/account/shared-memory/episodes?nodeId=${encodeURIComponent(nodeId)}`, { cache: "no-store", signal: controller.signal });
      const raw = await res.json().catch(() => null);
      if (controller.signal.aborted || selectedPrincipalIdRef.current !== principalAtStart) return;
      const data = unwrapPayload<{ zoom?: EpisodeZoomView } & Partial<EpisodeZoomView>>(raw);
      const zoom = data?.zoom ?? (data?.node ? { node: data.node, children: data.children ?? [] } : null);
      if (!res.ok || !zoom) { setError(extractErrorMessage(raw, "Could not zoom into episodic node.")); return; }
      setZoomedNodesById((prev) => ({ ...prev, [nodeId]: { node: zoom.node, children: Array.isArray(zoom.children) ? zoom.children : [] } }));
    } catch {
      if (!controller.signal.aborted) setError("Could not zoom into episodic node.");
    } finally {
      if (!controller.signal.aborted) setZoomLoadingId(null);
    }
  };

  const handleCollapseEpisodeNode = (nodeId: string) => {
    setZoomedNodesById((prev) => {
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
  };

  const handleEraseAll = async () => {
    if (busyActionRef.current || eraseConfirmInput !== ERASE_CONFIRM_PHRASE) return;
    busyActionRef.current = "erase";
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
      detailSeqRef.current += 1;
      setSelectedPageId(null);
      setSelectedPage(null);
      setSelectedRevisions([]);
      setMorningBrief(null);
      setImportResult(null);
      setReviewProposals([]);
      setReviewCounts(null);
      setEpisodePrincipals([]);
      setSelectedEpisodePrincipalId("");
      setEpisodeNodes([]);
      setZoomedNodesById({});
      setNotice("All shared memory pages and revisions have been erased.");
      await loadState();
    } catch {
      setError("Could not erase shared memory.");
    } finally {
      busyActionRef.current = null;
      setBusyAction(null);
    }
  };

  if (loading && !state) {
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
              <span className={styles.eyebrow}>Shared Memory</span>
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

  const resolveEpisodePrincipalLabel = (principalId: string): string => {
    const match = state.principals.find((p) => p.principalId === principalId);
    if (match?.agentIdentityId) return match.agentIdentityId;
    const extMatch = externalClients.find((c) => c.principalId === principalId);
    if (extMatch?.label) return extMatch.label;
    return principalId;
  };

  const renderEpisodeNode = (node: EpisodeNodeView, depth = 0): React.ReactNode => {
    const zoomed = zoomedNodesById[node.id];
    const isSummaryNode = node.level > 0 || node.childCount > 0;
    const levelLabel = node.level > 0 ? `Level ${node.level}` : "Raw";
    const isZooming = zoomLoadingId === node.id;

    return (
      <li key={node.id} className={styles.episodeNode} data-testid={`episode-node-${node.id}`}>
        <div className={styles.pageRowTop}>
          <div className={styles.badgeRow}>
            <span className={`${styles.badge} ${node.level > 0 ? styles.actorBadge : ""}`}>
              {levelLabel}
            </span>
            <span className={styles.badge}>#{node.seq}</span>
            {node.childCount > 0 ? (
              <span className={styles.badge}>{node.childCount} children</span>
            ) : null}
          </div>
          {isSummaryNode ? (
            zoomed ? (
              <button
                type="button"
                className={`${styles.secondaryButton} ${styles.smallButton}`}
                onClick={() => handleCollapseEpisodeNode(node.id)}
              >
                Collapse
              </button>
            ) : (
              <button
                type="button"
                className={`${styles.secondaryButton} ${styles.smallButton}`}
                disabled={isZooming}
                onClick={() => void handleZoomEpisodeNode(node.id)}
              >
                {isZooming ? "Zooming…" : "Zoom in"}
              </button>
            )
          ) : null}
        </div>

        <span className={styles.pageTitle}>{node.summaryLine}</span>

        <span className={styles.pageMeta}>
          {formatTimestamp(node.createdAt)}
          {node.tags.length > 0 ? ` · ${node.tags.join(", ")}` : ""}
        </span>

        {node.rawContent ? (
          <pre className={styles.codeBlock}>{node.rawContent}</pre>
        ) : null}

        {zoomed ? (
          <div className={styles.episodeBranch} data-testid={`episode-zoom-${node.id}`}>
            <div className={styles.episodeBreadcrumb}>
              <span className={styles.fieldLabel}>
                {levelLabel} → {zoomed.children.length} child
                {zoomed.children.length === 1 ? " node" : " nodes"}
              </span>
              <button
                type="button"
                className={`${styles.secondaryButton} ${styles.smallButton}`}
                onClick={() => handleCollapseEpisodeNode(node.id)}
              >
                Hide children
              </button>
            </div>
            {zoomed.node.rawContent && zoomed.node.rawContent !== node.rawContent ? (
              <pre className={styles.codeBlock}>{zoomed.node.rawContent}</pre>
            ) : null}
            {zoomed.children.length === 0 ? (
              <div className={styles.emptyState}>No child nodes recorded for this summary.</div>
            ) : depth < 6 ? (
              <ul className={styles.episodeTree}>
                {zoomed.children.map((child) => renderEpisodeNode(child, depth + 1))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </li>
    );
  };

  // ── Post-Opt-In Full Management Console ──────────────────────────────────
  return (
    <div className={styles.root} data-testid="shared-memory-panel">
      {error ? <div className={styles.bannerError} role="alert">{error}</div> : null}
      {notice ? <div className={styles.bannerInfo} role="status">{notice}</div> : null}

      {/* 1. Status & Controls */}
      <section className={styles.section} aria-labelledby="shared-memory-status-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Shared Memory</span>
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

      {/* 1b. Cross-Agent Morning Brief */}
      <section
        className={styles.section}
        aria-labelledby="morning-brief-heading"
        data-testid="morning-brief-section"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Morning Brief</span>
            <h2 id="morning-brief-heading" className={styles.heading}>
              Cross-Agent Morning Brief
            </h2>
          </div>
          <div className={styles.actionsRow}>
            {morningBrief?.generatedAt ? (
              <span className={styles.pageMeta}>
                Updated {formatTimestamp(morningBrief.generatedAt)}
              </span>
            ) : null}
            <button
              type="button"
              className={`${styles.secondaryButton} ${styles.smallButton}`}
              disabled={briefLoading || busyAction !== null}
              onClick={() => void loadMorningBrief({ silent: false })}
            >
              {briefLoading ? "Refreshing…" : "Refresh brief"}
            </button>
          </div>
        </div>

        <div className={styles.metaGrid}>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>Active Handoffs</span>
            <span className={styles.metaValue} data-testid="brief-stat-active-handoffs">
              {morningBrief?.activeHandoffs.length ?? 0}
            </span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>Blocked Work</span>
            <span className={styles.metaValue} data-testid="brief-stat-blocked-work">
              {morningBrief?.blockedHandoffs.length ?? 0}
            </span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>Pending Reviews</span>
            <span className={styles.metaValue} data-testid="brief-stat-pending-reviews">
              {morningBrief?.pendingProposalsCount ?? 0}
            </span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>Learned Rules</span>
            <span className={styles.metaValue} data-testid="brief-stat-learned-rules">
              {morningBrief?.recentLessons.length ?? 0}
            </span>
          </div>
        </div>

        {morningBrief &&
        (morningBrief.activeHandoffs.length > 0 ||
          morningBrief.blockedHandoffs.length > 0 ||
          morningBrief.recentLessons.length > 0) ? (
          <div className={styles.briefGrid}>
            {morningBrief.activeHandoffs.length > 0 ? (
              <div className={styles.briefGroup}>
                <span className={styles.fieldLabel}>
                  Active Handoffs ({morningBrief.activeHandoffs.length})
                </span>
                <ul className={styles.simpleList}>
                  {morningBrief.activeHandoffs.map((item) => {
                    const wfStatus =
                      typeof item.metadata?.workflowStatus === "string"
                        ? item.metadata.workflowStatus
                        : null;
                    return (
                      <li key={item.id} className={styles.simpleListRow}>
                        <div className={styles.pageRowTop}>
                          <span className={styles.pageTitle}>{item.title}</span>
                          <div className={styles.badgeRow}>
                            {wfStatus ? (
                              <span className={`${styles.badge} ${workflowStatusClass(wfStatus)}`}>
                                {wfStatus}
                              </span>
                            ) : null}
                            {item.actorLabel ? (
                              <span className={`${styles.badge} ${styles.actorBadge}`}>
                                {item.actorLabel}
                              </span>
                            ) : null}
                          </div>
                        </div>
                        <span className={styles.pageMeta}>
                          {item.slug} · {formatTimestamp(item.updatedAt)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}

            {morningBrief.blockedHandoffs.length > 0 ? (
              <div className={styles.briefGroup}>
                <span className={styles.fieldLabel}>
                  Blocked Work ({morningBrief.blockedHandoffs.length})
                </span>
                <ul className={styles.simpleList}>
                  {morningBrief.blockedHandoffs.map((item) => (
                    <li key={item.id} className={styles.simpleListRow}>
                      <div className={styles.pageRowTop}>
                        <span className={styles.pageTitle}>{item.title}</span>
                        <div className={styles.badgeRow}>
                          <span className={`${styles.badge} ${styles.statusBlocked}`}>
                            blocked
                          </span>
                          {item.actorLabel ? (
                            <span className={`${styles.badge} ${styles.actorBadge}`}>
                              {item.actorLabel}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <span className={styles.pageMeta}>
                        {item.slug} · {formatTimestamp(item.updatedAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {morningBrief.recentLessons.length > 0 ? (
              <div className={styles.briefGroup}>
                <span className={styles.fieldLabel}>
                  Recent Lessons ({morningBrief.recentLessons.length})
                </span>
                <ul className={styles.simpleList}>
                  {morningBrief.recentLessons.map((lesson) => (
                    <li key={lesson.id} className={styles.simpleListRow}>
                      <span className={styles.pageTitle}>{lesson.title}</span>
                      <span className={styles.pageMeta}>
                        {lesson.slug} · {formatTimestamp(lesson.updatedAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : (
          <div className={styles.emptyState}>
            {briefLoading
              ? "Loading cross-agent morning brief…"
              : "No active handoffs, blocked work, or recent lessons yet."}
          </div>
        )}
      </section>

      {/* 1c. Review Memory & Lessons Inbox */}
      <section
        className={styles.section}
        aria-labelledby="review-inbox-heading"
        data-testid="review-inbox-section"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Review Inbox</span>
            <h2 id="review-inbox-heading" className={styles.heading}>
              Review Memory &amp; Lessons Inbox
            </h2>
          </div>
          <div className={styles.actionsRow}>
            {reviewCounts ? (
              <div className={styles.badgeRow}>
                <span className={`${styles.badge} ${styles.badgePaused}`}>
                  Pending: {reviewCounts.pending}
                </span>
                <span className={`${styles.badge} ${styles.badgeActive}`}>
                  Approved: {reviewCounts.approved}
                </span>
              </div>
            ) : null}
            <button
              type="button"
              className={`${styles.secondaryButton} ${styles.smallButton}`}
              disabled={busyAction !== null || reviewLoading}
              onClick={() => void handleReviewScan()}
            >
              {busyAction === "review-scan" ? "Scanning…" : "Run Tidy-Up Scan"}
            </button>
          </div>
        </div>

        <div className={styles.disclosure}>
          <p>
            Ask me first — agents propose tidy-ups and lessons from mistakes, and never auto-change
            permissions, spend limits, or rules without your approval.
          </p>
        </div>

        {reviewProposals.length === 0 ? (
          <div className={styles.emptyState}>
            {reviewLoading
              ? "Loading review proposals…"
              : "No memory tidy-up or lesson proposals yet. Run a tidy-up scan to check for duplicates, contradictions, or lessons."}
          </div>
        ) : (
          <ul className={styles.proposalList}>
            {reviewProposals.map((proposal) => (
              <li key={proposal.id} className={styles.proposalRow} data-testid={`proposal-row-${proposal.id}`}>
                <div className={styles.pageRowTop}>
                  <span className={styles.pageTitle}>{proposal.title}</span>
                  <div className={styles.badgeRow}>
                    <span className={styles.badge}>{proposalKindLabel(proposal.kind)}</span>
                    <span className={`${styles.badge} ${proposalStatusClass(proposal.status)}`}>
                      {proposal.status}
                    </span>
                    {!proposal.evalPassed ? (
                      <span className={`${styles.badge} ${styles.badgePaused}`}>Needs check</span>
                    ) : null}
                  </div>
                </div>
                <p className={styles.proposalRationale}>{proposal.rationale}</p>
                <div className={styles.pageRowTop}>
                  <span className={styles.pageMeta}>
                    Proposed {formatTimestamp(proposal.createdAt)}
                  </span>
                  <div className={styles.actionsRow}>
                    {proposal.status === "pending" ? (
                      <>
                        <button
                          type="button"
                          className={`${styles.primaryButton} ${styles.smallButton}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleReviewAction("approve", proposal.id)}
                        >
                          {busyAction === `review-approve-${proposal.id}` ? "Approving…" : "Approve"}
                        </button>
                        <button
                          type="button"
                          className={`${styles.secondaryButton} ${styles.smallButton}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleReviewAction("reject", proposal.id)}
                        >
                          {busyAction === `review-reject-${proposal.id}` ? "Rejecting…" : "Reject"}
                        </button>
                      </>
                    ) : null}
                    {proposal.status === "approved" ? (
                      <button
                        type="button"
                        className={`${styles.secondaryButton} ${styles.smallButton}`}
                        disabled={busyAction !== null}
                        onClick={() => void handleReviewAction("undo", proposal.id)}
                      >
                        {busyAction === `review-undo-${proposal.id}` ? "Undoing…" : "Undo"}
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 1d. Import from ChatGPT, Claude, or Gemini */}
      <section
        className={styles.section}
        aria-labelledby="memory-import-heading"
        data-testid="memory-import-section"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Import Memory</span>
            <h2 id="memory-import-heading" className={styles.heading}>
              Import from ChatGPT, Claude, or Gemini
            </h2>
          </div>
        </div>

        <p className={styles.subcopy}>
          Bring your existing memories from ChatGPT, Claude, Gemini, or Markdown files into Shared
          Memory. Secrets and credentials are automatically scrubbed before import.
        </p>

        <div className={styles.tabBar} role="tablist" aria-label="Import source provider">
          {IMPORT_PROVIDERS.map((provider) => (
            <button
              key={provider.id}
              type="button"
              role="tab"
              aria-selected={importProvider === provider.id}
              className={`${styles.tabButton} ${importProvider === provider.id ? styles.tabButtonActive : ""}`}
              onClick={() => {
                setImportProvider(provider.id);
                setImportResult(null);
              }}
            >
              {provider.label}
            </button>
          ))}
        </div>

        <div className={styles.inlineForm}>
          <div className={styles.field}>
            <label htmlFor="sm-import-raw-text" className={styles.fieldLabel}>
              Exported Memory Text
            </label>
            <textarea
              id="sm-import-raw-text"
              className={styles.textarea}
              value={importRawText}
              onChange={(e) => setImportRawText(e.target.value)}
              placeholder={
                IMPORT_PROVIDERS.find((p) => p.id === importProvider)?.placeholder ??
                "Paste exported memory text…"
              }
              disabled={busyAction !== null}
            />
          </div>

          <div className={styles.fileInputRow}>
            <label htmlFor="sm-import-file" className={styles.fieldLabel}>
              Or load file (.txt, .md, .json)
            </label>
            <input
              id="sm-import-file"
              type="file"
              accept=".txt,.md,.json"
              className={styles.fileInput}
              disabled={busyAction !== null}
              onChange={(e) => void handleImportFileChange(e)}
            />
          </div>

          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busyAction !== null || !importRawText.trim()}
              onClick={() => void handleImportMemory(true)}
            >
              {busyAction === "import-preview" ? "Previewing…" : "Preview Import"}
            </button>
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busyAction !== null || !importRawText.trim()}
              onClick={() => void handleImportMemory(false)}
            >
              {busyAction === "import-commit" ? "Importing…" : "Import into Shared Memory"}
            </button>
          </div>
        </div>

        {importResult ? (
          <div className={styles.inlineForm} data-testid="memory-import-result">
            <div className={styles.pageRowTop}>
              <span className={styles.fieldLabel}>
                {importResult.dryRun
                  ? `Preview: ${importResult.pages.length} page${importResult.pages.length === 1 ? "" : "s"} ready`
                  : `Imported ${importResult.importedCount} page${importResult.importedCount === 1 ? "" : "s"}`}
              </span>
              <span className={`${styles.badge} ${importResult.dryRun ? "" : styles.badgeActive}`}>
                {importResult.dryRun ? "Dry Run" : "Committed"}
              </span>
            </div>

            {importResult.skippedSensitive.length > 0 ? (
              <div className={styles.bannerWarning} role="status" data-testid="import-skipped-sensitive">
                <strong>
                  Skipped {importResult.skippedSensitive.length} sensitive item
                  {importResult.skippedSensitive.length === 1 ? "" : "s"} (secret scrubbing):
                </strong>
                <ul className={styles.simpleList}>
                  {importResult.skippedSensitive.map((item, idx) => (
                    <li key={`${item.title}-${idx}`} className={styles.simpleListRow}>
                      <span className={styles.pageTitle}>{item.title}</span>
                      <span className={styles.pageMeta}>{item.reason}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {importResult.pages.length === 0 ? (
              <div className={styles.emptyState}>No importable pages detected in this text.</div>
            ) : (
              <ul className={styles.simpleList}>
                {importResult.pages.map((page) => (
                  <li key={page.slug} className={styles.simpleListRow}>
                    <div className={styles.pageRowTop}>
                      <span className={styles.pageTitle}>{page.title}</span>
                      <span className={styles.badge}>{page.pageType}</span>
                    </div>
                    <span className={styles.pageMeta}>
                      {page.slug}
                      {page.tags.length > 0 ? ` · ${page.tags.join(", ")}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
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
            <div className={styles.field}>
              <span className={styles.fieldLabel}>
                Optional: Install zero-tool auto-capture hooks (Claude Code / Codex)
              </span>
              <pre className={styles.codeBlock}>
                hivra-agent-link install-hooks
              </pre>
            </div>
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
              {detailLoading ? (
                <p className={styles.subcopy}>Loading page details…</p>
              ) : !selectedPage ? (
                <div className={styles.actionsRow}>
                  <p className={styles.subcopy}>Could not load page details.</p>
                  <button type="button" className={`${styles.secondaryButton} ${styles.smallButton}`} onClick={() => void loadPageDetail(selectedPageId)}>Retry</button>
                  <button type="button" className={`${styles.secondaryButton} ${styles.smallButton}`} onClick={() => { detailSeqRef.current += 1; setSelectedPageId(null); setSelectedPage(null); setSelectedRevisions([]); }}>Close</button>
                </div>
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

      {/* 4b. Episodic Memory Tree & Zoom Viewer */}
      <section
        className={styles.section}
        aria-labelledby="episodic-tree-heading"
        data-testid="episodic-tree-section"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Episodic Memory</span>
            <h2 id="episodic-tree-heading" className={styles.heading}>
              Episodic Memory Tree &amp; Zoom Viewer
            </h2>
          </div>
          <button
            type="button"
            className={`${styles.secondaryButton} ${styles.smallButton}`}
            disabled={episodesLoading || busyAction !== null}
            onClick={() => void loadEpisodePrincipals({ silent: false })}
          >
            {episodesLoading ? "Loading…" : "Refresh tree"}
          </button>
        </div>

        <p className={styles.subcopy}>
          Inspect hierarchical agent session summaries in chronological order. Zoom into any summary
          node to reveal its child summaries or exact raw leaf entries.
        </p>

        {episodePrincipals.length === 0 ? (
          <div className={styles.emptyState}>
            {episodesLoading
              ? "Loading episodic memory trees…"
              : "No agent episodic trees recorded yet."}
          </div>
        ) : (
          <>
            <div className={styles.field}>
              <label htmlFor="sm-episode-principal" className={styles.fieldLabel}>
                Agent Episodic Tree
              </label>
              <select
                id="sm-episode-principal"
                className={styles.select}
                value={selectedEpisodePrincipalId}
                disabled={episodesLoading}
                onChange={(e) => {
                  const nextPrincipalId = e.target.value;
                  setSelectedEpisodePrincipalId(nextPrincipalId);
                  void loadEpisodeNodes(nextPrincipalId, { silent: false });
                }}
              >
                {episodePrincipals.map((entry) => (
                  <option key={entry.principalId} value={entry.principalId}>
                    {resolveEpisodePrincipalLabel(entry.principalId)} ({entry.rootCount} roots)
                  </option>
                ))}
              </select>
            </div>

            {episodeNodes.length === 0 ? (
              <div className={styles.emptyState}>
                {episodesLoading
                  ? "Loading episodic nodes…"
                  : "No top-level episodic nodes found for this agent."}
              </div>
            ) : (
              <ul className={styles.episodeTree}>
                {episodeNodes.map((node) => renderEpisodeNode(node, 0))}
              </ul>
            )}
          </>
        )}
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
                : "gbrain Engine (Self-Hosted or Managed)"}
            </h2>
          </div>
          <span className={styles.badge}>
            {eligibility?.eligible ? "Managed + Self-Hosted" : "Self-Hosted Unlocked"}
          </span>
        </div>

        <p className={styles.subcopy}>
          Open-source gbrain is never locked — you can run it on your own server or VPS using your
          own machine&apos;s RAM and disk and connect your endpoint below on any plan. Switching to
          gbrain keeps Hivra&apos;s episodic zoom trees, Review Memory + 1-click Undo, Morning
          Brief, and ChatGPT/Claude/Gemini importer active on top.
        </p>

        {!eligibility?.eligible ? (
          <>
            <p className={styles.subcopy}>
              1-click managed gbrain inside your Hivra workspace runs inside your own workspace
              compute pool (~0.25 vCPU / 512 MB RAM when awake, 0 MB idle) and requires Power
              ($19.99/mo), Command ($49/mo), or a self-hosted deployment for the extra RAM headroom.
            </p>
            {eligibility?.reason ? (
              <p className={styles.subcopy}>{eligibility.reason}</p>
            ) : null}
            <div className={styles.actionsRow}>
              <Link href="/dashboard/billing?tab=plans" className={styles.secondaryButton}>
                View Plans
              </Link>
            </div>
          </>
        ) : (
          <p className={styles.subcopy}>
            Managed workspace pool profile (scale-to-zero):{" "}
            {pool
              ? `${pool.reservedCpu} vCPU reserved / ${pool.burstCpu} vCPU burst, ${pool.reservedRamMb} MB RAM, scales to zero after ${pool.scaleToZeroIdleMinutes}m idle`
              : "0.25 vCPU reserved / 1 vCPU burst, 512 MB RAM, scales to zero after 15m idle"}
            . Transferring between Hivra Shared Memory and gbrain switches running agents
            transparently on their next tool call.
          </p>
        )}

        <div className={styles.inlineForm}>
          <div className={styles.field}>
            <label htmlFor="gbrain-endpoint" className={styles.fieldLabel}>
              gbrain Endpoint URL (self-hosted or managed)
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
            {eligibility?.eligible ? (
              <button
                type="button"
                className={styles.secondaryButton}
                disabled={busyAction !== null}
                onClick={() => void handleGbrainAction("plan")}
              >
                {busyAction === "gbrain-plan" ? "Checking…" : "Check Launch Plan"}
              </button>
            ) : null}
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
      </section>

      {/* 6b. Optional Small-LLM Episodic Summarizer */}
      <section className={styles.section} aria-labelledby="summarizer-settings-heading">
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>OptMem Tree Compression</span>
            <h2 id="summarizer-settings-heading" className={styles.heading}>
              Episodic Summarizer (Optional Small LLM)
            </h2>
          </div>
          <span className={styles.badge}>
            {summarizerProvider === "off"
              ? "Deterministic SQL ($0)"
              : summarizerProvider === "local_cli"
                ? "Agent Subscription ($0 extra) · " + (summarizerModel || "auto")
                : summarizerProvider + " · " + (summarizerModel || "custom")}
          </span>
        </div>

        <p className={styles.subcopy}>
          Your episodic zoom trees compress automatically in SQL at zero cost. Optionally connect
          your own small model key (OpenRouter, Anthropic, or any OpenAI-compatible endpoint) to
          rewrite merged parent summaries and polish mistake lesson drafts. Raw leaves stay
          immutable and lossless either way.
        </p>

        <div className={styles.formStack}>
          <div className={styles.field}>
            <label htmlFor="summarizer-provider" className={styles.fieldLabel}>
              Summarizer Provider
            </label>
            <select
              id="summarizer-provider"
              className={styles.select}
              value={summarizerProvider}
              onChange={(e) => {
                const next = e.target.value as
                  | "off"
                  | "local_cli"
                  | "openrouter"
                  | "openai_compatible"
                  | "anthropic";
                setSummarizerProvider(next);
                if (next !== "off") {
                  const defaultPreset = summarizerPresets[next]?.[0]?.id ?? "";
                  if (defaultPreset) setSummarizerModel(defaultPreset);
                }
              }}
              disabled={busyAction !== null}
            >
              <option value="local_cli">Agent&apos;s Own Subscription — Claude Haiku / Codex (default, $0 extra)</option>
              <option value="off">Off — Deterministic SQL only ($0)</option>
              <option value="openrouter">OpenRouter (any small model)</option>
              <option value="openai_compatible">OpenAI-Compatible / Local Endpoint</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </div>

          {summarizerProvider !== "off" ? (
            <>
              <div className={styles.field}>
                <label htmlFor="summarizer-model" className={styles.fieldLabel}>
                  Small Model ID (pick a preset or type any model)
                </label>
                <input
                  id="summarizer-model"
                  className={styles.input}
                  value={summarizerModel}
                  onChange={(e) => setSummarizerModel(e.target.value)}
                  placeholder="e.g. google/gemini-2.5-flash-lite"
                  disabled={busyAction !== null}
                />
                {Array.isArray(summarizerPresets[summarizerProvider]) &&
                summarizerPresets[summarizerProvider].length > 0 ? (
                  <div className={styles.actionsRow}>
                    {summarizerPresets[summarizerProvider].map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className={styles.secondaryButton + " " + styles.smallButton}
                        disabled={busyAction !== null}
                        onClick={() => setSummarizerModel(preset.id)}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {summarizerProvider === "openai_compatible" ? (
                <div className={styles.field}>
                  <label htmlFor="summarizer-base-url" className={styles.fieldLabel}>
                    Base URL (HTTPS remote or local endpoint when self-hosted)
                  </label>
                  <input
                    id="summarizer-base-url"
                    className={styles.input}
                    value={summarizerBaseUrl}
                    onChange={(e) => setSummarizerBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    disabled={busyAction !== null}
                  />
                </div>
              ) : null}

              {summarizerProvider === "local_cli" ? (
                <div className={styles.bannerInfo}>
                  Runs in the background right on your agent box or laptop using your existing
                  Claude Code or Codex login — no OpenRouter or API key needed. Automatically
                  compresses merged zoom-tree nodes, adds semantic search tags, and drafts mistake
                  lessons for your approval.
                </div>
              ) : (
              <div className={styles.field}>
                <label htmlFor="summarizer-api-key" className={styles.fieldLabel}>
                  API Key {summarizerHasSavedKey ? "(saved & encrypted — leave blank to keep)" : ""}
                </label>
                <input
                  id="summarizer-api-key"
                  type="password"
                  className={styles.input}
                  value={summarizerApiKey}
                  onChange={(e) => setSummarizerApiKey(e.target.value)}
                  placeholder={summarizerHasSavedKey ? "•••••••• (saved)" : "Paste provider API key"}
                  autoComplete="off"
                  disabled={busyAction !== null}
                />
                {summarizerHasSavedKey ? (
                  <label className={styles.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={summarizerClearKey}
                      onChange={(e) => setSummarizerClearKey(e.target.checked)}
                      disabled={busyAction !== null}
                    />
                    <span>Clear saved API key on save</span>
                  </label>
                ) : null}
              </div>
              )}
            </>
          ) : null}

          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busyAction !== null}
              onClick={() => void handleSummarizerAction("save")}
            >
              {busyAction === "summarizer-save" ? "Saving…" : "Save Summarizer"}
            </button>
            {summarizerProvider !== "off" ? (
              <>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  disabled={busyAction !== null}
                  onClick={() => void handleSummarizerAction("test")}
                >
                  {busyAction === "summarizer-test" ? "Testing…" : "Test Model"}
                </button>
                {summarizerProvider !== "local_cli" ? (
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    disabled={busyAction !== null}
                    onClick={() => void handleSummarizerAction("upgrade_tree")}
                  >
                    {busyAction === "summarizer-upgrade_tree"
                      ? "Upgrading…"
                      : "Upgrade Existing Tree Nodes"}
                  </button>
                ) : null}
              </>
            ) : null}
          </div>

          {summarizerResult ? (
            <div className={styles.bannerInfo} role="status">
              {summarizerResult}
            </div>
          ) : null}
        </div>

        <hr style={{ margin: "1.5rem 0", opacity: 0.15 }} />

        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Hybrid Search Vectors</span>
            <h3 className={styles.heading}>Semantic Embeddings (Optional Upgrade)</h3>
          </div>
          <span className={styles.badge}>
            {embeddingProvider === "local"
              ? "Built-in Local Hybrid ($0)"
              : embeddingProvider + " · " + (embeddingModel || "custom")}
          </span>
        </div>

        <p className={styles.subcopy}>
          Built-in BM25 + local trigram vectors + concept tags run at zero cost by default.
          Optionally plug in an OpenRouter, OpenAI-compatible, or local Ollama embedding model
          for dense neural vectors.
        </p>

        <div className={styles.formStack}>
          <div className={styles.field}>
            <label htmlFor="embedding-provider" className={styles.fieldLabel}>
              Embedding Provider
            </label>
            <select
              id="embedding-provider"
              className={styles.select}
              value={embeddingProvider}
              onChange={(e) => {
                const next = e.target.value as "local" | "openrouter" | "openai_compatible";
                setEmbeddingProvider(next);
                if (next !== "local") {
                  const first = embeddingPresets[next]?.[0]?.id ?? "";
                  if (first) setEmbeddingModel(first);
                }
              }}
              disabled={busyAction !== null}
            >
              <option value="local">Built-in Local Hybrid (default, $0)</option>
              <option value="openrouter">OpenRouter Embeddings</option>
              <option value="openai_compatible">OpenAI-Compatible / Local Ollama</option>
            </select>
          </div>

          {embeddingProvider !== "local" ? (
            <>
              <div className={styles.field}>
                <label htmlFor="embedding-model" className={styles.fieldLabel}>
                  Embedding Model ID
                </label>
                <input
                  id="embedding-model"
                  className={styles.input}
                  value={embeddingModel}
                  onChange={(e) => setEmbeddingModel(e.target.value)}
                  placeholder="e.g. openai/text-embedding-3-small"
                  disabled={busyAction !== null}
                />
                {Array.isArray(embeddingPresets[embeddingProvider]) &&
                embeddingPresets[embeddingProvider].length > 0 ? (
                  <div className={styles.actionsRow}>
                    {embeddingPresets[embeddingProvider].map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className={styles.secondaryButton + " " + styles.smallButton}
                        disabled={busyAction !== null}
                        onClick={() => setEmbeddingModel(preset.id)}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              {embeddingProvider === "openai_compatible" ? (
                <div className={styles.field}>
                  <label htmlFor="embedding-base-url" className={styles.fieldLabel}>
                    Embedding Base URL
                  </label>
                  <input
                    id="embedding-base-url"
                    className={styles.input}
                    value={embeddingBaseUrl}
                    onChange={(e) => setEmbeddingBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    disabled={busyAction !== null}
                  />
                </div>
              ) : null}

              <div className={styles.field}>
                <label htmlFor="embedding-api-key" className={styles.fieldLabel}>
                  Embedding API Key {embeddingHasSavedKey ? "(saved & encrypted — leave blank to keep)" : ""}
                </label>
                <input
                  id="embedding-api-key"
                  type="password"
                  className={styles.input}
                  value={embeddingApiKey}
                  onChange={(e) => setEmbeddingApiKey(e.target.value)}
                  placeholder={embeddingHasSavedKey ? "•••••••• (saved)" : "Paste embedding API key"}
                  autoComplete="off"
                  disabled={busyAction !== null}
                />
                {embeddingHasSavedKey ? (
                  <label className={styles.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={embeddingClearKey}
                      onChange={(e) => setEmbeddingClearKey(e.target.checked)}
                      disabled={busyAction !== null}
                    />
                    <span>Clear saved embedding key on save</span>
                  </label>
                ) : null}
              </div>
            </>
          ) : null}

          <div className={styles.actionsRow}>
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busyAction !== null}
              onClick={() => void handleEmbeddingAction("save_embedding")}
            >
              {busyAction === "embedding-save_embedding" ? "Saving…" : "Save Embeddings"}
            </button>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busyAction !== null}
              onClick={() => void handleEmbeddingAction("test_embedding")}
            >
              {busyAction === "embedding-test_embedding" ? "Testing…" : "Test Embeddings"}
            </button>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={busyAction !== null}
              onClick={() => void handleEmbeddingAction("reindex_embeddings")}
            >
              {busyAction === "embedding-reindex_embeddings" ? "Re-indexing…" : "Re-index Pages"}
            </button>
          </div>

          {embeddingResult ? (
            <div className={styles.bannerInfo} role="status">
              {embeddingResult}
            </div>
          ) : null}
        </div>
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
          <button type="button" className={styles.dangerButton} disabled={eraseConfirmInput !== ERASE_CONFIRM_PHRASE || busyAction !== null} onClick={() => void handleEraseAll()}>
            {busyAction === "erase" ? "Erasing…" : "Erase All Shared Memory"}
          </button>
        </div>
      </section>
      <AgentMeshAndMovesPanel />
    </div>
  );
}
