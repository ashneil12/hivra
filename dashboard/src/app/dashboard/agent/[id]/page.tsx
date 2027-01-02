"use client";

// Hivra per-agent view — Chat (<Agent> session) · Computer (Desktop,
// Browser, Files, Terminal) · Settings, in the agent sidebar and one floating pill. Server-backed: polls the agent until provisioning finishes, then the
// Chat tab connects to its runtime. Styled in the Command Center vocabulary
// (serif names, mono labels, theme-aware tokens). Flag-gated.

import styles from "./ResourceWorkspace.module.css";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";

import { Component, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAuth } from "@clerk/nextjs";
import dynamic from "next/dynamic";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { LoadingState } from "@/components/ui/LoadingState";
import { MessageSquareText, TerminalSquare, SquareTerminal, Settings2, ExternalLink, ArrowLeft, FolderTree, Sparkles, Send, Monitor, LayoutDashboard, GitBranch, CalendarClock, Plus, X, Globe, Computer } from "lucide-react";

import { getAgent as catalogAgent } from "@/lib/hivra/agent-catalog";
import { getComputerTemplate } from "@/lib/hivra/computer-catalog";
import { CATALOG_APP_GATEWAY_ENTRY } from "@/lib/hivra/catalog-manifests/ids";
import {
  AGENT_SURFACE_IDS,
  agentComputerPair,
  agentComputerPairDetail,
  agentPageSurfacesFor,
  agentSurfaceGroups,
  agentSurfaceLabel,
  agentSurfacesFor,
  isSandboxComputer,
  unavailableRequestedTab,
  visitTabForResource,
  type AgentSurfaceGroupId,
  type AgentSurfaceId,
} from "@/lib/agent-computers/agent-surfaces";
import { getAgent, browserStatus, browserToggle, fetchPlanStrict, type HivraAgent, type PlanInfo } from "@/lib/hivra/agent-api";
import { nextAgentStatusPollMs } from "@/lib/hivra/agent-status-poll";
import { agentSleepUiEnabled, agentSleepView, sleepGenerationOf } from "@/lib/hivra/agent-sleep-ui";
import { useAgentWake } from "@/components/hivra/useAgentWake";
import { AgentWakePanel, WokeUpNote } from "@/components/hivra/AgentWakePanel";
import { linkNamesManageSection } from "@/components/hivra/useManageSection";
import { useChatReadiness } from "@/components/hivra/useChatReadiness";
import { createChatWakeReadiness } from "@/lib/hivra/chat-wake-readiness";
import { createSurfaceMetadataCache, nativeStartCopy, surfaceEndpoints, useSurfaceBootstrap, type SurfaceAccessStatus, type SurfaceMetadataCache } from "@/components/hivra/useSurfaceBootstrap";
import { providerReadinessMessage } from "@/lib/hivra/provider-readiness-contract";
import { providerPowerMessage } from "@/lib/hivra/provider-power-contract";
import { ResourceSurfaceNavigation } from "@/components/hivra/ResourceSurfaceNavigation";
import { useNativeWorkspace } from "@/components/layout/NativeWorkspaceBridge";
import { AgentDesktopEntry } from "@/components/hivra/AgentDesktopEntry";
import { buildLaunchHref } from "@/lib/hivra/launch-navigation";
import { HivraProviderWorkspace } from "@/components/hivra/HivraProviderWorkspace";
import { AgentSoftwareChip } from "@/components/hivra/AgentSoftwareChip";
import { isSharedMemoryCompatibleType } from "@/lib/agent-network/brain-compatibility";
import { AgentSharedMemoryCard } from "@/components/dashboard/AgentSharedMemoryCard";
import type { ManageSectionId } from "@/lib/hivra/manage-sections";
import { ResourceSwitcher } from "@/components/hivra/ResourceSwitcher";
import { AgentShell } from "@/components/hivra/agent-shell/AgentShell";
import { AgentQuickSettings } from "@/components/hivra/agent-shell/quick-settings";
import { computerHasDesktop, resolveResourceLanding } from "@/lib/hivra/resource-landing";
import { refreshDesktopCapability } from "@/lib/remote-computers/desktop-session-lane";
import {
  SurfaceActionProvider,
  useSurfaceAction,
  useSurfaceActionStoreInstance,
} from "@/components/hivra/SurfaceActionContext";
import { hivraRuntimeUid } from "@/lib/workspace/runtime-selection";
import { lastTabFor } from "@/lib/workspace/recents";
import { resourceInventory } from "@/lib/workspace/resource-inventory";
import { useRecordVisit } from "@/components/workspace/useRecordVisit";
import { ChannelConnectNudge } from "@/components/hivra/ChannelConnectNudge";
const UpgradePaywallModal = dynamic(() => import("@/components/billing/UpgradePaywallModal").then((m) => m.UpgradePaywallModal), { ssr: false });
import { clientLog } from "@/lib/client/logger";
import { agentActivityPresentation } from "@/lib/hivra/agent-activity";
import { GOALS } from "@/lib/hivra/agent-identity";
import { AttachedAgentChat, useAttachedAgentChatRead } from "@/components/hivra/AttachedAgentChat";
import { withAttachedAgentChat } from "@/lib/agent-computers/attached-agent-surface";
import type { WelcomePersonalizationDraft } from "@/lib/welcome-personalization";
import {
  buildWelcomePersonalizationContext,
  parseWelcomePersonalizationContext,
} from "@/lib/welcome-personalization";

// A desktop stays mounted (hidden) while its owner works in other tabs, so
// its placeholder shows only while Desktop is the open tab.
const DesktopTabOpen = createContext(true);
function DesktopLoading() {
  return useContext(DesktopTabOpen) ? <LoadingState dark label="Opening your computer…" /> : null;
}
/** A part of the page whose code didn't download. */
class SurfaceCodeUnavailable extends Error {}
function surfaceCodeUnavailable(cause: unknown): never {
  throw new SurfaceCodeUnavailable("This part of the page didn't download.", { cause });
}

/**
 * Where a part of the page that loads on demand would be, says so if its code
 * didn't download (a dropped connection, or a release that replaced the file
 * while the page was open), so the tabs and chat around it keep working. The
 * failed download is remembered until the page reloads, so reloading is what
 * fetches it again. Any other fault in the part goes on to the dashboard's
 * own error page, as before.
 */
class SurfaceCodeBoundary extends Component<{ children: ReactNode; visible?: boolean }, { error: unknown; failed: boolean }> {
  state = { error: null as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown) {
    if (!(error instanceof SurfaceCodeUnavailable)) return;
    clientLog.error("Part of the agent page didn't download", error.cause ?? error, {
      source: "hivra-agent-page",
      route: "/dashboard/agent/[id]",
    });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (!(this.state.error instanceof SurfaceCodeUnavailable)) throw this.state.error;
    if (this.props.visible === false) return null;
    return (
      <div className={styles.statusPanel} role="alert">
        <h3>Couldn’t load this part of the page</h3>
        <p style={{ lineHeight: 1.6, color: "var(--text-muted)" }}>Check your connection, then reload the page to try again.</p>
        <button type="button" onClick={() => window.location.reload()}>Reload page</button>
      </div>
    );
  }
}

// Only computers, DigitalOcean sessions and the Tasks tab use these. Load them
// when one is shown, so an agent's page doesn't download the desktop and
// session code before it can open. (The browser paywall stays in the page:
// Manage already brings it along.)
const HivraRemoteDesktop = dynamic(
  () => import("@/components/hivra/HivraRemoteDesktop").then((mod) => mod.HivraRemoteDesktop, surfaceCodeUnavailable),
  { ssr: false, loading: DesktopLoading },
);
// The Claude app switch belongs to the desktop's own toolbar and loads with it.
const ClaudeAppSwitch = dynamic(
  () => import("@/components/hivra/ClaudeAppSwitch").then((mod) => mod.ClaudeAppSwitch, surfaceCodeUnavailable),
  { ssr: false, loading: () => null },
);
const HivraConsoleDesktop = dynamic(
  () => import("@/components/hivra/HivraConsoleDesktop").then((mod) => mod.HivraConsoleDesktop, surfaceCodeUnavailable),
  { ssr: false, loading: DesktopLoading },
);
const HivraOmarchyDesktop = dynamic(
  () => import("@/components/hivra/HivraOmarchyDesktop").then((mod) => mod.HivraOmarchyDesktop, surfaceCodeUnavailable),
  { ssr: false, loading: DesktopLoading },
);
const DigitalOceanAgentWorkspace = dynamic(
  () => import("@/components/hivra/DigitalOceanAgentWorkspace")
    .then((mod) => mod.DigitalOceanAgentWorkspace, surfaceCodeUnavailable),
  { ssr: false, loading: () => <LoadingState label="Opening your workspace…" /> },
);
const TasksPanel = dynamic(
  () => import("@/components/scheduled-tasks/TasksPanel").then((mod) => mod.TasksPanel, surfaceCodeUnavailable),
  { ssr: false, loading: () => <LoadingState compact label="Loading tasks…" /> },
);
// Manage and the Files, Skills and Telegram tabs are not the default tab:
// their code loads when the owner opens one (each sits in a SurfaceCodeBoundary).
const HivraManage = dynamic(
  () => import("@/components/hivra/HivraManage").then((mod) => mod.HivraManage, surfaceCodeUnavailable),
  { loading: () => <LoadingState compact label="Opening Manage…" /> },
);
const HivraFiles = dynamic(
  () => import("@/components/hivra/HivraFiles").then((mod) => mod.HivraFiles, surfaceCodeUnavailable),
  { loading: () => <LoadingState compact label="Loading files…" /> },
);
const HivraSkills = dynamic(
  () => import("@/components/hivra/HivraSkills").then((mod) => mod.HivraSkills, surfaceCodeUnavailable),
  { loading: () => <LoadingState compact label="Loading skills…" /> },
);
const HivraTelegram = dynamic(
  () => import("@/components/hivra/HivraTelegram").then((mod) => mod.HivraTelegram, surfaceCodeUnavailable),
  { loading: () => <LoadingState compact label="Loading Telegram…" /> },
);
const HivraChat = dynamic(() => import("@/components/hivra/HivraChat").then((mod) => mod.HivraChat, surfaceCodeUnavailable), { ssr: false, loading: () => <LoadingState compact label="Opening chat…" /> });
const ChatLoginGate = dynamic(() => import("@/components/hivra/CodexChatAccessGate").then((mod) => mod.CodexChatAccessGate, surfaceCodeUnavailable), { ssr: false, loading: () => <LoadingState compact label="Opening sign-in…" /> });
const HivraGitHubConnect = dynamic(() => import("@/components/hivra/HivraGitHubConnect").then((mod) => mod.HivraGitHubConnect, surfaceCodeUnavailable), { ssr: false, loading: () => <LoadingState compact label="Opening GitHub connect…" /> });
/**
 * Starts downloading a desktop's code before the page knows which computer it
 * shows (Omarchy's desktop is a thin wrapper around the remote one). The
 * desktop above reuses the download; if it fails, the desktop says so when it
 * renders.
 */
function startDesktopDownload(windows: boolean) {
  const download = windows
    ? import("@/components/hivra/HivraConsoleDesktop")
    : import("@/components/hivra/HivraRemoteDesktop");
  download.catch(() => undefined);
}

// Which tabs a resource has is one shared decision (agentSurfacesFor): the
// Computer Contract and the launch Review read it too, so what the agent is
// told and what its owner can open cannot drift apart.
type Tab = AgentSurfaceId;

const labelStyle: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 10,
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.16em",
  color: "var(--text-muted)",
};

const TAB_ICONS: Record<Tab, React.ReactNode> = {
  chat: <MessageSquareText size={14} />,
  aeon: <LayoutDashboard size={14} />,
  desktop: <Monitor size={14} />,
  terminal: <TerminalSquare size={14} />,
  browser: <Globe size={14} />,
  box: <SquareTerminal size={14} />,
  files: <FolderTree size={14} />,
  git: <GitBranch size={14} />,
  skills: <Sparkles size={14} />,
  telegram: <Send size={14} />,
  tasks: <CalendarClock size={14} />,
  manage: <Settings2 size={14} />,
};
const TABS: { id: Tab }[] = AGENT_SURFACE_IDS.map((id) => ({ id }));
const GROUP_ICONS: Record<AgentSurfaceGroupId, React.ReactNode> = {
  work: <MessageSquareText size={14} />,
  browser: <Globe size={14} />,
  computer: <Computer size={14} />,
  manage: <Settings2 size={14} />,
};
const WORK_PANE_ID = "agent-work-pane";

/**
 * The sidebar, ⌘K and Home reuse a list of agents read moments ago. After a
 * change made here (a delete, a stop, a rename) that list is out of date, and
 * Home would offer to continue in an agent just deleted.
 */
function listChanged(): void {
  resourceInventory.invalidate("hivra");
  // A computer's change can end or pause the agents added to it.
  resourceInventory.invalidate("attached");
}

/** A terminal delete leaves the resource route for the inventory that owns it. */
function deletedResourcePath(agent: HivraAgent): string {
  return catalogAgent(agent.type)?.surface === "computer" ? "/dashboard/computers" : "/dashboard";
}

/**
 * The surface a page opens on: a ?tab= deep link (e.g. the dashboard
 * checklist's "connect Telegram" item), then a fresh launch's conversation,
 * then the surface you last left THIS agent on. Never another agent's: a
 * remembered view used to be shared by every agent, so using one agent's
 * command line opened the next agent on its command line too, which on an
 * older computer can start a session nobody asked for. Anything else lands on
 * Chat, which `shownTab` turns into the resource's own landing view.
 */
function openingTab(id: string, requested: string | null | undefined, welcome: boolean): Tab {
  if (requested && TABS.some((t) => t.id === requested)) return requested as Tab;
  if (welcome) return "chat";
  return lastTabFor(hivraRuntimeUid(id)) ?? "chat";
}

/**
 * The surface actually shown for `tab`. A tab the resource does not have (a
 * stale link, a surface removed since) falls back to its landing view: a
 * computer's desktop (Manage for a terminal-only sandbox or one with no
 * desktop yet; Files for a Linux computer, which has no desktop), a dashboard
 * agent's dashboard, and everyone else's Chat.
 */
function shownTab(agent: HivraAgent, tab: Tab): Tab {
  const def = catalogAgent(agent.type);
  const surfaces = agentPageSurfacesFor(agent);
  // Git is not a tab: its changes are a view inside Files, so an old ?tab=git
  // link lands on Files (which opens Changes for it).
  if (tab === "git" && surfaces.includes("files")) return "files";
  if (def?.surface === "computer") {
    // Sandboxes are terminal-only: they have no desktop to land on, so
    // they open on Manage. Every other computer defers to the shared landing
    // decision rather than hardcoding "desktop" a second time.
    if (isSandboxComputer(agent)) return "manage";
    if (surfaces.includes(tab)) return tab;
    const landing = resolveResourceLanding({
      source: "hivra",
      type: agent.type,
      computerProfile: agent.computer_profile,
      status: agent.status,
      chatUrl: agent.chat_url,
      surfaceKind: def.surface,
      resourceKind: def.resourceKind,
    });
    if (landing.landing === "desktop") return "desktop";
    // A computer with no desktop (a Linux computer) opens on its files.
    if (landing.landing === "workspace") return surfaces.includes("files") ? "files" : "manage";
    return "manage";
  }
  if (surfaces.includes(tab)) return tab;
  // Dashboard agents have no "chat" tab, so the default falls back to the
  // dashboard surface. A stale or shared link can name a surface a CLI agent
  // lacks (Desktop, Dashboard); land on Chat rather than an empty pane.
  return def?.surface === "dashboard" ? "aeon" : "chat";
}

function Stub({ title, body }: { title: string; body: string }) {
  return (
    <div className={styles.statusPanel}>
      <div className="serif" style={{ fontSize: 22, fontWeight: 600, color: "var(--ink-black)", marginBottom: 6 }}>{title}</div>
      <div style={{ fontSize: 13, maxWidth: 440, margin: "0 auto", lineHeight: 1.6 }}>{body}</div>
    </div>
  );
}

function CanonicalizeUnavailableTab({
  unavailableTab,
  canonicalTab,
}: {
  unavailableTab: Tab | null;
  canonicalTab: Tab;
}) {
  useEffect(() => {
    if (!unavailableTab) return;
    const nextURL = new URL(window.location.href);
    // Do not overwrite a newer selection if navigation changed after render.
    if (nextURL.searchParams.get("tab") !== unavailableTab) return;
    nextURL.searchParams.set("tab", canonicalTab);
    window.history.replaceState(null, "", `${nextURL.pathname}${nextURL.search}${nextURL.hash}`);
  }, [canonicalTab, unavailableTab]);
  return null;
}

type SurfacePermission = "clipboard-read" | "clipboard-write" | "fullscreen";
// One shared first check of the computer's gateway for this page: every
// terminal, session tab and embedded surface opens on it (see
// createSurfaceMetadataCache), and the page starts it as soon as the
// computer's address is known.
const SurfaceMetadataContext = createContext<SurfaceMetadataCache | null>(null);

// Bumped when Manage reports a connection-service restart (an in-place update).
// Every mounted surface then re-checks the gateway at once instead of at its
// next focus or 30 s check: current gateways keep sign-ins across the restart
// (same bootId, nothing reloads), while a computer moving off an older gateway
// that kept them only in memory gets a new bootId and signs in again in its
// own frame (see useSurfaceBootstrap).
const SurfaceSignInEpoch = createContext(0);

function AuthenticatedSurface({
  url,
  token,
  label,
  background,
  permissions,
  onManage,
  surfaceId,
  surface = "computer-surface",
  expected = true,
  active = true,
  onAccessReady,
  onStatusChange,
  displayName,
  connectName,
}: {
  url: string;
  token: string;
  label: string;
  background: string;
  permissions?: readonly SurfacePermission[];
  onManage: () => void;
  /** Slot this surface publishes under, and whether it is the visible one. */
  surfaceId?: string;
  /** Which surface this is, for the metadata check's diagnostics. */
  surface?: string;
  /** False when this agent may legitimately not ship this surface. */
  expected?: boolean;
  active?: boolean;
  /** Called once the runtime is verified and the surface is being opened. */
  onAccessReady?: () => void;
  /** Reports surface access status so the page shell reflects starting state accurately. */
  onStatusChange?: (status: SurfaceAccessStatus | null) => void;
  /** Friendly name shown in the styled starting screen while the embedded app boots. */
  displayName?: string;
  /** When set, this surface can be handed to an external app (e.g. Agent Zero's
      desktop app "Add remote Instance") via a connect link or its sign-in form. */
  connectName?: string;
}) {
  const frameName = `hivra-surface-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const signInEpoch = useContext(SurfaceSignInEpoch);
  const newTabFormRef = useRef<HTMLFormElement>(null);
  // Probes the runtime before any bearer is sent, bootstraps this frame, and
  // signs in again, into a new frame keyed on the generation, when the
  // computer's gateway lost its sign-ins (see the hook). The page's shared
  // check of this computer answers the first probe of every surface.
  const metadataCache = useContext(SurfaceMetadataContext);
  const {
    status: accessStatus,
    agentKind: surfaceAgentKind,
    generation,
    starting,
    stalled,
    origin: surfaceOrigin,
    bootstrapUrl,
    destination,
    formRef,
    retry,
  } = useSurfaceBootstrap({ url, token, active, recheck: signInEpoch, metadataCache, surface, expected });
  const surfaceCopy = displayName ? nativeStartCopy(surfaceAgentKind, displayName) : { starting, stalled };
  useLayoutEffect(() => {
    onStatusChange?.(accessStatus);
    return () => {
      onStatusChange?.(null);
    };
  }, [accessStatus, onStatusChange]);
  const missingToken = !token;
  // With no src attribute, bare feature names target the initial document's
  // origin, not the guest reached by POST. Scope each permission to the same
  // validated guest origin used for bootstrap, never a wildcard or legacy
  // allowfullscreen grant that could follow navigation to another origin.
  const permissionsPolicy = surfaceOrigin && permissions?.length
    ? permissions.map((feature) => `${feature} ${surfaceOrigin}`).join("; ")
    : undefined;
  // Each sign-in of this surface (a new generation) is a verified runtime the
  // host may now talk to with the bearer, e.g. to list terminal sessions.
  useEffect(() => {
    if (accessStatus !== "ready" || generation < 1) return;
    onAccessReady?.();
  }, [accessStatus, generation, onAccessReady]);

  const openInNewTab = useCallback(() => {
    const form = newTabFormRef.current;
    if (accessStatus !== "ready" || !form || !bootstrapUrl || !destination || !token) return;
    form.requestSubmit();
  }, [accessStatus, bootstrapUrl, destination, token]);

  // "Connect app": mints a username+password grant on the box (the digest is
  // all it keeps) and shows the URL/credentials an external app can sign in
  // with — e.g. Agent Zero's desktop "Add remote Instance". The same pair also
  // forms a one-click connect link for browsers.
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectBusy, setConnectBusy] = useState<"mint" | "revoke" | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connectCopied, setConnectCopied] = useState<string | null>(null);
  const [connection, setConnection] = useState<{ kind: "grant"; url: string; username: string; password: string } | { kind: "hermes-desktop"; url: string; sessionToken: string } | null>(null);
  const surfaceResetKey = `${surfaceOrigin ?? ""}|${token ?? ""}`;
  const connectPair = connection?.kind === "grant" ? connection : null;
  const mintConnect = useCallback(async (mode = connectName === "Hermes" ? "desktop" : "browser") => {
    if (!surfaceOrigin || !destination || !token || connectBusyRef.current) return;
    const key = surfaceKeyRef.current; connectBusyRef.current = true; setConnectBusy("mint"); setConnectError(null);
    try {
      if (mode === "desktop") {
        const response = await fetch(`${surfaceOrigin}/api/hermes-desktop-connection`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", redirect: "error" });
        if (response.status === 503) { if (surfaceKeyRef.current === key) setConnectError("The Hermes Desktop backend is unavailable. In Manage, update Hermes and then update the connection service."); return; }
        if (!response.ok) throw new Error(String(response.status));
        const details: unknown = await response.json();
        if (!details || typeof details !== "object" || !("path" in details) || details.path !== "/hermes-desktop" || !("token" in details) || typeof details.token !== "string" || !/^[a-f0-9]{64}$/.test(details.token)) throw new Error("Invalid Hermes Desktop connection details");
        if (surfaceKeyRef.current === key) setConnection({ kind: "hermes-desktop", url: `${surfaceOrigin}${details.path}`, sessionToken: details.token });
        return;
      }
      const username = "hivra";
      const password = Array.from(crypto.getRandomValues(new Uint8Array(32))).map((b) => b.toString(16).padStart(2, "0")).join("");
      const answer = await fetch(`${surfaceOrigin}/connect/grant`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ username, password, ttlMs: 30 * 24 * 60 * 60 * 1000, destination }), cache: "no-store", redirect: "error" });
      if (!answer.ok) throw new Error(String(answer.status));
      if (surfaceKeyRef.current === key) setConnection({ kind: "grant", url: `${surfaceOrigin}${destination}`, username, password });
    } catch { if (surfaceKeyRef.current === key) setConnectError("This computer’s connection service can’t create connect links yet. Open Manage and choose Update connection service, then try again."); }
    finally { connectBusyRef.current = false; setConnectBusy(null); }
  }, [surfaceOrigin, destination, token, connectName]);
  const surfaceKeyRef = useRef(surfaceResetKey); surfaceKeyRef.current = surfaceResetKey;
  const connectBusyRef = useRef(false); const signinBusyRef = useRef(false); const copyTimerRef = useRef<number | null>(null);
  const revokeConnect = useCallback(async () => {
    if (!surfaceOrigin || !token || connectBusyRef.current) return;
    const key = surfaceKeyRef.current; connectBusyRef.current = true; setConnectBusy("revoke"); setConnectError(null);
    try {
      const response = await fetch(`${surfaceOrigin}/connect/grant`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` }, cache: "no-store", redirect: "error" });
      if (!response.ok) throw new Error(String(response.status));
      if (surfaceKeyRef.current === key) setConnection(current => current?.kind === "grant" ? null : current);
    } catch { if (surfaceKeyRef.current === key) setConnectError("Couldn’t revoke browser links. Try again."); }
    finally { connectBusyRef.current = false; setConnectBusy(null); }
  }, [surfaceOrigin, token]);
  const copyConnect = useCallback(async (field: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value); setConnectCopied(field);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => { copyTimerRef.current = null; setConnectCopied((now) => (now === field ? null : now)); }, 2000);
    } catch { setConnectCopied(null); }
  }, []);
  const connectLink = connectPair ? `${surfaceOrigin}/connect/${encodeURIComponent(connectPair.username)}:${encodeURIComponent(connectPair.password)}` : null;
  useEffect(() => {
    if (!connectOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setConnectOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); if (copyTimerRef.current !== null) { window.clearTimeout(copyTimerRef.current); copyTimerRef.current = null; } };
  }, [connectOpen]);

  // "Direct sign-in": an owner-set password on the box itself. With one saved,
  // opening the box's URL shows its sign-in page — the computer can be opened
  // straight from a bookmark without passing through the dashboard first.
  const [signinOpen, setSigninOpen] = useState(false);
  const [signinBusy, setSigninBusy] = useState<"load" | "save" | "clear" | null>(null);
  const [signinError, setSigninError] = useState<string | null>(null);
  const [signinSet, setSigninSet] = useState<boolean | null>(null);
  const [signinPw, setSigninPw] = useState("");
  const [seenSurfaceResetKey, setSeenSurfaceResetKey] = useState(surfaceResetKey);
  if (seenSurfaceResetKey !== surfaceResetKey) {
    setSeenSurfaceResetKey(surfaceResetKey); setConnection(null); setConnectOpen(false); setConnectError(null); setSigninOpen(false); setSigninSet(null); setSigninPw(""); setSigninError(null);
  }
  const signinUnsupported = "This computer’s connection service doesn’t support direct sign-in yet. Open Manage and choose Update connection service, then try again.";
  const loadSigninStatus = useCallback(async () => {
    if (!surfaceOrigin || !token) return;
    const key = surfaceKeyRef.current; setSigninBusy("load"); setSigninError(null);
    try {
      const answer = await fetch(`${surfaceOrigin}/api/signin-password`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", redirect: "error" });
      if (answer.status === 404 || answer.status === 405) throw new Error("unsupported");
      if (!answer.ok) throw new Error(String(answer.status));
      const body = (await answer.json()) as { set?: boolean };
      if (surfaceKeyRef.current === key) setSigninSet(Boolean(body && body.set));
    } catch (error) { if (surfaceKeyRef.current === key) setSigninError(error instanceof Error && error.message === "unsupported" ? signinUnsupported : "The computer didn’t answer — try again."); }
    finally { setSigninBusy(null); }
  }, [surfaceOrigin, token]);
  const saveSigninPassword = useCallback(async () => {
    const trimmedPw = signinPw.trim();
    if (!surfaceOrigin || !token || trimmedPw.length < 8 || trimmedPw.length > 128 || /\s/.test(trimmedPw)) { setSigninError("Password needs 8–128 characters, no spaces."); return; }
    if (signinBusyRef.current) return;
    const key = surfaceKeyRef.current; signinBusyRef.current = true; setSigninBusy("save"); setSigninError(null);
    try {
      const answer = await fetch(`${surfaceOrigin}/api/signin-password`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ password: trimmedPw }), cache: "no-store", redirect: "error",
      });
      if (answer.status === 404 || answer.status === 405) throw new Error("unsupported");
      if (answer.status === 400) throw new Error("invalid");
      if (!answer.ok) throw new Error(String(answer.status));
      if (surfaceKeyRef.current === key) { setSigninSet(true); setSigninPw(""); }
    } catch (error) {
      if (surfaceKeyRef.current === key) setSigninError(error instanceof Error && error.message === "unsupported" ? signinUnsupported
        : error instanceof Error && error.message === "invalid" ? "Password needs 8–128 characters, no spaces."
        : "The computer didn’t answer — try again.");
    } finally { signinBusyRef.current = false; setSigninBusy(null); }
  }, [surfaceOrigin, token, signinPw]);
  const clearSigninPassword = useCallback(async () => {
    if (!surfaceOrigin || !token || signinBusyRef.current) return;
    const key = surfaceKeyRef.current; signinBusyRef.current = true; setSigninBusy("clear"); setSigninError(null);
    try {
      const answer = await fetch(`${surfaceOrigin}/api/signin-password`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` }, cache: "no-store", redirect: "error" });
      if (!answer.ok) throw new Error(String(answer.status));
      if (surfaceKeyRef.current === key) setSigninSet(false);
    } catch { if (surfaceKeyRef.current === key) setSigninError("The computer didn’t answer — try again."); }
    finally { signinBusyRef.current = false; setSigninBusy(null); }
  }, [surfaceOrigin, token]);
  useEffect(() => {
    if (!signinOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setSigninOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [signinOpen]);

  // "Open in new tab" is the everyday action of this surface, so it belongs in
  // the title bar with the rest of the chrome. The button below still drives
  // the same hidden form — the behaviour does not move, only where it is drawn.
  // It renders as a small ghost icon in the pane's corner when nothing received
  // the publish (a standalone render, or this surface not being the active one).
  const openInNewTabActions = useMemo(
    () => [
      {
        id: "open-in-new-tab",
        label: "Open in new tab",
        icon: "external-link" as const,
        onSelect: openInNewTab,
        disabled: accessStatus !== "ready",
      },
      ...(connectName
        ? [{
            id: "connect-app",
            label: "Connect app",
            icon: "link" as const,
            onSelect: () => {
              setConnectOpen(true);
              if (!connection && connectBusy !== "mint") void mintConnect();
            },
            disabled: accessStatus !== "ready",
          }]
        : []),
      {
        id: "direct-signin",
        label: "Direct sign-in",
        icon: "link" as const,
        onSelect: () => {
          setSigninOpen(true);
          if (signinSet === null && signinBusy !== "load") void loadSigninStatus();
        },
        disabled: accessStatus !== "ready",
      },
    ],
    [openInNewTab, accessStatus, connectName, connection, connectBusy, mintConnect, signinSet, signinBusy, loadSigninStatus],
  );
  const { published: actionsLifted } = useSurfaceAction(
    surfaceId,
    active,
    openInNewTabActions,
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, position: "relative" }}>
      {connectName && connectOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Connect app"
          onClick={(event) => { if (event.target === event.currentTarget) setConnectOpen(false); }}
          style={{ position: "absolute", inset: 0, zIndex: 30, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(12,12,12,0.5)", padding: 20 }}
        >
          <div style={{ background: "var(--bg-surface)", border: "1px solid var(--etched-border)", boxShadow: "0 18px 50px rgba(0,0,0,0.35)", maxWidth: 520, width: "100%", padding: "22px 24px", color: "var(--ink-black)" }}>
            <div className="serif" style={{ fontSize: 20, marginBottom: 4 }}>Connect the {connectName} app</div>
            {connection?.kind === "hermes-desktop" ? (
              <>
                <p className="mono" style={{ fontSize: 12, lineHeight: 1.7 }}>In Hermes Desktop, open Settings → Gateways → Remote gateway. Enter the Remote URL and session token, then choose Save and reconnect.</p>
                {([
                  ["Remote URL", connection.url],
                  ["Session token", connection.sessionToken],
                ] as const).map(([field, value]) => (
                  <div key={field} className="mono" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 8 }}>
                    <span style={{ width: 96, color: "var(--ink-soft)" }}>{field}</span>
                    <code style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{value}</code>
                    <button type="button" onClick={() => void copyConnect(field, value)}>{connectCopied === field ? "Copied ✓" : "Copy"}</button>
                  </div>
                ))}
                <p style={{ fontSize: 12, color: "var(--ink-soft)" }}>Keep the session token private. It grants access to this Hermes computer.</p>
              </>
            ) : connectPair ? (
              <>
                <ol className="mono" style={{ fontSize: 12, lineHeight: 1.7, margin: "8px 0 14px", paddingLeft: 18, color: "var(--ink-soft)" }}>
                  <li>Open the {connectName} app on your computer.</li>
                  <li>{connectName === "Agent Zero" ? "Choose “Add remote”." : "Open its remote settings."}</li>
                  <li>Paste these:</li>
                </ol>
                {([
                  ["URL", connectPair.url],
                  ["Username", connectPair.username],
                  ["Password", connectPair.password],
                ] as const).map(([field, value]) => (
                  <div key={field} className="mono" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 8 }}>
                    <span style={{ width: 76, color: "var(--ink-soft)" }}>{field}</span>
                    <code style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", background: "var(--bg-page)", padding: "6px 8px", border: "1px solid var(--etched-border)" }}>{value}</code>
                    <button type="button" className="mono" onClick={() => void copyConnect(field, value)} style={{ minWidth: 68, border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "6px 10px", cursor: "pointer" }}>
                      {connectCopied === field ? "Copied ✓" : "Copy"}
                    </button>
                  </div>
                ))}
                {connectLink ? (
                  <>
                    <p className="mono" style={{ fontSize: 12, margin: "14px 0 8px", color: "var(--ink-soft)" }}>
                      Or open it straight in a browser — this link signs you in:
                    </p>
                    <div className="mono" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                      <code style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", background: "var(--bg-page)", padding: "6px 8px", border: "1px solid var(--etched-border)" }}>{connectLink}</code>
                      <button type="button" className="mono" onClick={() => void copyConnect("link", connectLink)} style={{ minWidth: 68, border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "6px 10px", cursor: "pointer" }}>
                        {connectCopied === "link" ? "Copied ✓" : "Copy"}
                      </button>
                    </div>
                  </>
                ) : null}
                {connectName === "Agent Zero" ? (
                  <p className="mono" style={{ fontSize: 12, lineHeight: 1.6, margin: "14px 0 0", color: "var(--ink-soft)" }}>
                    Using the A0 CLI? Run <code>a0 --host {surfaceOrigin}</code> and sign in with the username and password above.
                  </p>
                ) : null}
                <p style={{ fontSize: 12, lineHeight: 1.6, margin: "14px 0 0", color: "var(--ink-soft)" }}>
                  Anyone with the password or the link can open your dashboard — keep them private. They stop working after 30 days or when you Disconnect.
                </p>
              </>
            ) : connectError ? (
              <p style={{ fontSize: 13, lineHeight: 1.6, margin: "8px 0 0" }}>{connectError}</p>
            ) : (
              <p style={{ fontSize: 13, lineHeight: 1.6, margin: "8px 0 0" }}>{connectBusy === "revoke" ? "Disconnecting…" : "Creating your sign-in…"}</p>
            )}
            {connection && connectError ? <p style={{ color: "var(--danger)", fontSize: 12 }}>{connectError}</p> : null}
            <div style={{ display: "flex", gap: 10, marginTop: 18, flexWrap: "wrap" }}>
              {connectName === "Hermes" ? (
                <button type="button" className="mono" onClick={() => void mintConnect(connectPair ? "desktop" : "browser")} disabled={connectBusy !== null} style={{ border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "8px 12px", cursor: "pointer" }}>
                  {connectPair ? "Show Desktop connection" : "Create browser link"}
                </button>
              ) : null}
              {connectPair ? (
                <button type="button" className="mono" onClick={() => void mintConnect("browser")} disabled={connectBusy !== null} style={{ border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "8px 12px", cursor: "pointer" }}>
                  New link
                </button>
              ) : null}
              {connectPair || connectName === "Hermes" ? (
                <button type="button" className="mono" onClick={() => void revokeConnect()} disabled={connectBusy !== null} style={{ border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "8px 12px", cursor: "pointer" }}>
                  {connectName === "Hermes" ? "Revoke browser links" : "Disconnect"}
                </button>
              ) : null}
              <button type="button" className="mono" onClick={() => setConnectOpen(false)} style={{ marginLeft: "auto", border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "8px 12px", cursor: "pointer" }}>
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {signinOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Direct sign-in"
          onClick={(event) => { if (event.target === event.currentTarget) setSigninOpen(false); }}
          style={{ position: "absolute", inset: 0, zIndex: 30, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(12,12,12,0.5)", padding: 20 }}
        >
          <div style={{ background: "var(--bg-surface)", border: "1px solid var(--etched-border)", boxShadow: "0 18px 50px rgba(0,0,0,0.35)", maxWidth: 520, width: "100%", padding: "22px 24px", color: "var(--ink-black)" }}>
            <div className="serif" style={{ fontSize: 20, marginBottom: 4 }}>Direct sign-in</div>
            {signinSet === null && signinBusy === "load" ? (
              <p style={{ fontSize: 13, lineHeight: 1.6, margin: "8px 0 0" }}>Checking the computer…</p>
            ) : (
              <>
                <p style={{ fontSize: 13, lineHeight: 1.6, margin: "8px 0 14px" }}>
                  Set a password for this computer and you can open it straight from its address — no dashboard first:
                </p>
                {surfaceOrigin ? (
                  <div className="mono" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 14 }}>
                    <code style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", background: "var(--bg-page)", padding: "6px 8px", border: "1px solid var(--etched-border)" }}>{surfaceOrigin}</code>
                    <button type="button" className="mono" onClick={() => void copyConnect("signin-url", surfaceOrigin)} style={{ minWidth: 68, border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "6px 10px", cursor: "pointer" }}>
                      {connectCopied === "signin-url" ? "Copied ✓" : "Copy"}
                    </button>
                  </div>
                ) : null}
                <p style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 8px" }}>
                  {signinSet
                    ? "A password is set — visitors see a sign-in page instead of the closed notice."
                    : "No password yet. Without one the address stays closed to anyone who isn’t signed in."}
                </p>
                <div className="mono" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder={signinSet ? "New password" : "Choose a password"}
                    value={signinPw}
                    onChange={(event) => setSigninPw(event.target.value)}
                    style={{ flex: 1, background: "var(--bg-page)", border: "1px solid var(--etched-border)", padding: "7px 8px", color: "var(--ink-black)", font: "inherit" }}
                  />
                </div>
                <p style={{ fontSize: 12, lineHeight: 1.6, margin: "8px 0 0", color: "var(--ink-soft)" }}>
                  8–128 characters, no spaces. Anyone with it can open your dashboard — keep it private.
                </p>
                {signinError ? <p style={{ fontSize: 13, lineHeight: 1.6, margin: "10px 0 0", color: "var(--ink-black)" }}>{signinError}</p> : null}
              </>
            )}
            <div style={{ display: "flex", gap: 10, marginTop: 18, flexWrap: "wrap" }}>
              <button type="button" className="mono" onClick={() => void saveSigninPassword()} disabled={signinBusy !== null || signinPw.trim().length < 8 || signinPw.trim().length > 128 || /\s/.test(signinPw.trim())} style={{ border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "8px 12px", cursor: "pointer" }}>
                {signinBusy === "save" ? "Saving…" : signinSet ? "Change password" : "Set password"}
              </button>
              {signinSet ? (
                <button type="button" className="mono" onClick={() => void clearSigninPassword()} disabled={signinBusy !== null} style={{ border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "8px 12px", cursor: "pointer" }}>
                  {signinBusy === "clear" ? "Removing…" : "Remove password"}
                </button>
              ) : null}
              <button type="button" className="mono" onClick={() => setSigninOpen(false)} style={{ marginLeft: "auto", border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "8px 12px", cursor: "pointer" }}>
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {accessStatus === "ready" ? (
        <>
          <form ref={formRef} action={bootstrapUrl} method="POST" target={frameName} style={{ display: "none" }}>
            <input type="hidden" name="token" value={token} />
            <input type="hidden" name="destination" value={destination} />
          </form>
          <form ref={newTabFormRef} action={bootstrapUrl} method="POST" target="_blank" rel="noopener noreferrer" style={{ display: "none" }}>
            <input type="hidden" name="token" value={token} />
            <input type="hidden" name="destination" value={destination} />
          </form>
        </>
      ) : null}
      {actionsLifted || accessStatus !== "ready" ? null : (
        <button type="button" onClick={openInNewTab} aria-label="Open in new tab" title="Open in new tab" className={styles.newTabCorner}>
          <ExternalLink size={14} aria-hidden="true" />
        </button>
      )}
      {accessStatus === "ready" ? (
        <iframe key={generation} name={frameName} title={label} allow={permissionsPolicy} style={{ flex: 1, minHeight: 0, width: "100%", border: 0, background }} />
      ) : (
        <div className={styles.statusPanel} role="status">
          {accessStatus === "checking" || accessStatus === "starting" ? <div style={{ display: "flex", justifyContent: "center", marginBottom: 12 }}><ThinkingOrb size={32} state="connecting" /></div> : null}
          <div className="serif" style={{ fontSize: 22, color: "var(--ink-black)", marginBottom: 8 }}>
            {accessStatus === "checking" ? "Connecting securely…" : accessStatus === "starting" ? surfaceCopy.starting.title : accessStatus === "stalled" ? surfaceCopy.stalled.title : accessStatus === "upgrade-required" ? "Connection update needed" : "Couldn’t verify secure access"}
          </div>
          <p style={{ fontSize: 13, maxWidth: 460, margin: "0 auto", lineHeight: 1.6 }}>
            {accessStatus === "checking"
              ? "Checking this computer’s connection service."
              : accessStatus === "starting"
                ? surfaceCopy.starting.detail
                : accessStatus === "stalled"
                  ? surfaceCopy.stalled.detail
                  : accessStatus === "upgrade-required"
                    ? "This computer uses an older connection service. It needs a runtime update before this surface can be opened securely. Your computer and its data are unchanged."
                    : missingToken
                      ? "Secure access credentials for this computer aren’t available in the dashboard, so this view can’t open here. Your computer and its files are unchanged. Contact support to restore access."
                      : "The computer’s connection service isn’t reachable yet. Check its status in Manage, then try again."}
          </p>
          {accessStatus === "upgrade-required" ? (
            <p style={{ fontSize: 13, maxWidth: 460, margin: "12px auto 0", lineHeight: 1.6 }}>
              Open Manage and choose <strong>Update connection service</strong>. Hivra updates it in place, without restarting the computer or deleting its files or agent login.
            </p>
          ) : null}
          {accessStatus !== "checking" ? (
            <div style={{ display: "flex", justifyContent: "center", gap: 10, flexWrap: "wrap", marginTop: 18 }}>
              <button type="button" onClick={onManage} className="mono" style={{ border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "9px 14px", cursor: "pointer" }}>
                Open Manage
              </button>
              {accessStatus === "starting" ? null : (
                <button type="button" onClick={retry} className="mono" style={{ border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", padding: "9px 14px", cursor: "pointer" }}>
                  {accessStatus === "upgrade-required" ? "Check again" : "Try again"}
                </button>
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function TerminalView({ url, token, label, onManage, surfaceId, active = true, onAccessReady }: { url: string; token: string; label: string; onManage: () => void; surfaceId?: string; active?: boolean; onAccessReady?: () => void }) {
  return <AuthenticatedSurface url={url} token={token} label={label} background="#000" onManage={onManage} surfaceId={surfaceId} surface="terminal" active={active} onAccessReady={onAccessReady} />;
}

// Each terminal tab is one persistent session on the computer: the tab's slot
// (?arg=N) names a tmux session that keeps running when the tab closes, the
// page refreshes or the connection drops. The cap bounds how many sessions one
// terminal can hold on a small computer.
const MAX_TERMINAL_SESSIONS = 8;

function terminalSurfaceOf(url: string): "agent" | "box" | null {
  try {
    const { pathname } = new URL(url);
    if (pathname === "/box-terminal" || pathname.startsWith("/box-terminal/")) return "box";
    if (pathname === "/terminal" || pathname.startsWith("/terminal/")) return "agent";
  } catch { /* malformed surface URL: no session management */ }
  return null;
}

function terminalSessionUrl(url: string, slot: number): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("arg", String(slot));
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * How the owner names one of this terminal's sessions: "Terminal 1" for the
 * shell, "Claude Code 1" for the agent's own command line.
 */
function sessionLabel(sessionName: string, n: number): string {
  return `${sessionName} ${n}`;
}

function RetainedTerminal({ active, surfaceId, label, sessionName, ...surface }: { active: boolean; surfaceId?: string; url: string; token: string; label: string; sessionName: string; onManage: () => void }) {
  const [opened, setOpened] = useState(active);
  const [sessions, setSessions] = useState<number[]>([1]);
  const [current, setCurrent] = useState(1);
  const terminalSurface = terminalSurfaceOf(surface.url);
  // The session list carries the bearer, so ask only after a frame has verified
  // this runtime's secure surface protocol (the same gate as its bootstrap).
  // Verification belongs to this exact endpoint and credential; a rotated token
  // is verified again before it is sent anywhere.
  const accessKey = `${surface.url}\n${surface.token}`;
  const [verifiedKey, setVerifiedKey] = useState<string | null>(null);
  const runtimeVerified = verifiedKey === accessKey;
  const onAccessReady = useCallback(() => setVerifiedKey(accessKey), [accessKey]);
  // Lazily open once, then preserve this browsing context between tab changes.
  // Navigating an active ttyd frame can be cancelled by its beforeunload guard;
  // reusing it would show one shell under the other terminal's heading.
  if (active && !opened) setOpened(true);
  // Sessions outlive the page: reopen a tab for each one still running.
  useEffect(() => {
    if (!runtimeVerified || !terminalSurface || !surface.token) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const origin = new URL(surface.url).origin;
        const response = await fetch(`${origin}/api/terminal/sessions?surface=${terminalSurface}`, {
          cache: "no-store", credentials: "omit", redirect: "error", headers: { Authorization: `Bearer ${surface.token}` }, signal: controller.signal,
        });
        // Older computers have no session list; they keep one fresh tab.
        if (!response.ok) return;
        const body = (await response.json()) as { sessions?: Array<{ slot?: unknown }> };
        const live = (body.sessions ?? []).map((session) => Number(session.slot))
          .filter((slot) => Number.isInteger(slot) && slot >= 1 && slot <= MAX_TERMINAL_SESSIONS);
        if (live.length) setSessions((prev) => [...new Set([...prev, ...live])].sort((a, b) => a - b));
      } catch { /* the first tab still works without the list */ }
    })();
    return () => controller.abort();
  }, [runtimeVerified, terminalSurface, surface.url, surface.token]);
  if (!opened && !active) return null;
  const addSession = () => {
    const free = Array.from({ length: MAX_TERMINAL_SESSIONS }, (_, i) => i + 1).find((slot) => !sessions.includes(slot));
    if (free === undefined) return;
    setSessions((prev) => [...prev, free].sort((a, b) => a - b));
    setCurrent(free);
  };
  // Closing a tab only detaches its frame, so end the session on the computer.
  const closeSession = (n: number) => {
    const index = sessions.indexOf(n);
    const next = sessions.filter((s) => s !== n);
    if (!next.length) return;
    if (runtimeVerified && terminalSurface && surface.token) {
      try {
        void fetch(`${new URL(surface.url).origin}/api/terminal/sessions/close`, {
          method: "POST", credentials: "omit", keepalive: true, redirect: "error",
          headers: { Authorization: `Bearer ${surface.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ surface: terminalSurface, slot: n }),
        }).catch(() => undefined);
      } catch { /* malformed surface URL */ }
    }
    setSessions(next);
    if (n === current) setCurrent(next[Math.max(0, index - 1)]);
  };
  const atLimit = sessions.length >= MAX_TERMINAL_SESSIONS;
  const newLabel = sessionName === "Terminal" ? "New terminal" : `New ${sessionName} session`;
  const newTitle = atLimit ? `Up to ${MAX_TERMINAL_SESSIONS} at once` : `${newLabel} — opens another one alongside`;
  return (
    <div hidden={!active} inert={!active} className={styles.terminalStack}>
      {/* One session needs no strip. With more, each is a tab named by its
          number and the new-terminal control stays in the strip. */}
      {sessions.length > 1 ? (
        <div role="tablist" aria-label={`${label} sessions`} className={styles.sessionStrip}>
          {sessions.map((n) => (
            <div key={n} className={styles.sessionTab} data-active={n === current ? "true" : undefined}>
              <button type="button" role="tab" aria-selected={n === current} aria-controls={`${surfaceId || "terminal"}-session-${n}`} onClick={() => setCurrent(n)}>
                {sessionLabel(sessionName, n)}
              </button>
              <button type="button" aria-label={`Close ${sessionLabel(sessionName, n)}`} title="Close — ends this one's process" onClick={() => closeSession(n)} className={styles.sessionClose}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
          <button type="button" aria-label={newLabel} title={newTitle} disabled={atLimit} onClick={addSession} className={styles.sessionAdd}>
            <Plus size={13} aria-hidden="true" /><span>New</span>
          </button>
        </div>
      ) : (
        <button type="button" aria-label={newLabel} title={newTitle} onClick={addSession} className={styles.sessionNew}>
          <Plus size={14} aria-hidden="true" />
        </button>
      )}
      {sessions.map((n) => (
        <div key={n} id={`${surfaceId || "terminal"}-session-${n}`} role="tabpanel" hidden={n !== current} className={styles.sessionPanel}>
          <TerminalView {...surface} url={terminalSessionUrl(surface.url, n)} label={n === 1 ? label : `${label} · ${n}`} surfaceId={surfaceId} active={active && n === current} onAccessReady={onAccessReady} />
        </div>
      ))}
    </div>
  );
}

// Embedded web dashboard (Aeon) — the box hosts a Next.js app on a loopback
// port; the box's token-gated proxy fronts it under /aeon. Rendered in an iframe
// just like the terminal/browser surfaces.
function DashboardView({ url, token, label, onManage, surfaceId, active = true, connectName, displayName, onStatusChange }: { url: string; token: string; label: string; onManage: () => void; surfaceId?: string; active?: boolean; connectName?: string; displayName?: string; onStatusChange?: (status: SurfaceAccessStatus | null) => void }) {
  return <AuthenticatedSurface url={url} token={token} label={label} background="var(--bg-surface)" permissions={["clipboard-read", "clipboard-write"]} onManage={onManage} surfaceId={surfaceId} surface="agent-runtime" active={active} connectName={connectName} displayName={displayName} onStatusChange={onStatusChange} />;
}

// Live browser — the agent's real Chrome (headful on the box's Xvfb), streamed
// over noVNC through the box tunnel. This legacy surface has no shared session
// input fence, so default its viewer to read-only instead of implying that the
// agent has paused or that conflict-free takeover is available. The title bar
// says "View only" beside the status.
function BrowserView({ url, token, onManage, surfaceId, active = true }: { url: string; token: string; onManage: () => void; surfaceId?: string; active?: boolean }) {
  return <AuthenticatedSurface url={url} token={token} label="Live browser" background="#000" permissions={["fullscreen"]} onManage={onManage} surfaceId={surfaceId} surface="browser" active={active} />;
}

function BrowserDisabledView({
  isFreePlan,
  planUnknown,
  onManage,
  onUpgrade,
  onTurnOn,
}: {
  isFreePlan: boolean;
  /** A Hivra Cloud plan not read yet: turning on waits for it, as in Manage. */
  planUnknown: boolean;
  onManage: () => void;
  onUpgrade: () => void;
  /** Turns the browser on right here. Absent when the computer can't be asked. */
  onTurnOn?: () => Promise<string | null>;
}) {
  const [turningOn, setTurningOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canTurnOn = Boolean(onTurnOn) && !isFreePlan && !planUnknown;
  const turnOn = async () => {
    if (!onTurnOn || turningOn) return;
    setTurningOn(true);
    setError(null);
    const failure = await onTurnOn();
    setTurningOn(false);
    if (failure) setError(failure);
  };
  const body = isFreePlan
    ? "The live browser needs a paid plan."
    : canTurnOn
      ? "Turn it on to let your agent use a real browser you can watch here."
      : "Turn it on in Manage to open the live browser.";

  return (
    <div className={styles.statusPanel} role="status">
      <h3>Browser automation is off</h3>
      <p style={{ fontSize: 13, lineHeight: 1.6 }}>{body}</p>
      <div className={styles.statusActions}>
        {isFreePlan ? (
          <button type="button" className={styles.statusPrimary} onClick={onUpgrade}>See plans</button>
        ) : canTurnOn ? (
          <button type="button" className={styles.statusPrimary} onClick={() => { void turnOn(); }} disabled={turningOn} aria-busy={turningOn || undefined}>
            {turningOn ? "Turning on…" : "Turn on browser"}
          </button>
        ) : null}
        <button type="button" className={isFreePlan || canTurnOn ? styles.statusSecondary : styles.statusPrimary} onClick={onManage}>
          <Settings2 size={14} aria-hidden="true" /> Open Manage
        </button>
      </div>
      {error ? <p role="alert" className={styles.statusNote}>{error}</p> : null}
    </div>
  );
}

/**
 * The chat surface's answer when the computer has not confirmed its model
 * connection. Checking again holds a visible "Checking…" state for at least a
 * beat, so a fast failure still reads as a real second attempt, and says when
 * it last tried. When Hivra can't get any answer from the computer at all, it
 * says so plainly rather than offering a retry as the only way out.
 */
function ConnectionCheckPanel({
  readiness,
  unreachable,
  checking,
  checkedAt,
  onCheck,
  onManage,
}: {
  readiness: "upgrade_required" | "unavailable";
  unreachable: boolean;
  checking: boolean;
  checkedAt: number | null;
  onCheck: () => void;
  onManage: () => void;
}) {
  const title = readiness === "upgrade_required"
    ? "This computer needs a Chat update"
    : unreachable ? "Can’t reach this computer" : "Couldn’t check the model connection";
  const body = readiness === "upgrade_required"
    ? "Its saved model connection needs a newer Hivra Chat runtime. Your key and files are unchanged. Open Manage and choose Update connection service (the computer keeps running); you can still use native sign-in in the Codex terminal."
    : unreachable
      ? "Hivra isn’t getting answers from this computer right now. It may be restarting, or it may have been removed. Your saved settings haven’t changed. Manage shows its power state and lets you restart it."
      : "The computer hasn’t confirmed its connection yet. Check Inference in Manage, or check again. Your saved settings haven’t changed.";
  return (
    <div className={styles.statusPanel} role="status">
      <h3>{title}</h3>
      <p style={{ lineHeight: 1.6, color: "var(--text-muted)" }}>{body}</p>
      <div className={styles.statusActions}>
        <button type="button" className={styles.statusPrimary} onClick={onCheck} disabled={checking} aria-busy={checking || undefined}>
          {checking ? "Checking…" : "Check connection"}
        </button>
        <button type="button" className={styles.statusSecondary} onClick={onManage}>
          <Settings2 size={14} aria-hidden="true" /> Open Manage
        </button>
      </div>
      {checkedAt && !checking && !Number.isNaN(new Date(checkedAt).getTime()) ? (
        <p className={styles.statusNote}>
          Checked again at <time dateTime={new Date(checkedAt).toISOString()}>{new Date(checkedAt).toLocaleTimeString()}</time>. Still no answer.
        </p>
      ) : null}
    </div>
  );
}

function ProvisioningPersonalizationPanel({ agent }: { agent: HivraAgent }) {
  const storedDraft = parseWelcomePersonalizationContext(agent.context);
  const [draft, setDraft] = useState<WelcomePersonalizationDraft>({
    goal: agent.goal || (agent.type === "claude-code" ? "build" : "assist"),
    context: storedDraft.context,
    firstTask: agent.first_task || storedDraft.firstTask,
    who: storedDraft.who,
    business: storedDraft.business,
    goals: storedDraft.goals,
  });
  const saveTimerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const latestDraftRef = useRef(draft);
  const persistDraft = useCallback((snapshot: WelcomePersonalizationDraft, keepalive = false) => {
    dirtyRef.current = false;
    void fetch(`/api/hivra/agents/${encodeURIComponent(agent.id)}/action`, {
      method: "POST", headers: { "Content-Type": "application/json" }, ...(keepalive ? { keepalive: true } : {}),
      body: JSON.stringify({ action: "onboarding", goal: snapshot.goal, context: buildWelcomePersonalizationContext(snapshot), firstTask: snapshot.firstTask }),
    }).catch((error) => {
      clientLog.warn("Hivra provisioning personalization save failed", { source: "hivra-agent-page", route: "/api/hivra/agents/[id]/action", failureType: "hivra_provisioning_personalization_save_failed", agentId: agent.id, agentType: agent.type }, error);
    });
  }, [agent.id, agent.type]);
  const updateDraft = (update: (current: WelcomePersonalizationDraft) => WelcomePersonalizationDraft) => {
    dirtyRef.current = true;
    setDraft((current) => { const next = update(current); latestDraftRef.current = next; return next; });
  };
  useEffect(() => {
    if (!dirtyRef.current) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => { saveTimerRef.current = null; persistDraft(draft); }, 500);
    return () => { if (saveTimerRef.current) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; } };
  }, [agent.id, agent.type, draft, persistDraft]);
  useEffect(() => () => {
    if (saveTimerRef.current) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
    if (dirtyRef.current) persistDraft(latestDraftRef.current, true);
  }, [persistDraft]);

  return (
    <div style={{ maxWidth: 560, margin: "22px auto 0", border: "1px solid var(--etched-border)", background: "var(--bg-surface)", padding: 16, display: "grid", gap: 12, textAlign: "left" }}>
      <div>
        <span className="mono" style={{ ...labelStyle, color: "var(--text-secondary)" }}>While you wait</span>
        <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
          Shape the first conversation so {agent.name} can get useful faster.
        </p>
      </div>
      <label style={{ display: "grid", gap: 6 }}>
        <span className="mono" style={labelStyle}>Focus</span>
        <select
          value={draft.goal || "assist"}
          onChange={(event) => updateDraft((current) => ({ ...current, goal: event.target.value }))}
          className={styles.personalizationField}
        >
          {GOALS.map((goal) => (
            <option key={goal.id} value={goal.id}>{goal.label}</option>
          ))}
        </select>
      </label>
      <label style={{ display: "grid", gap: 6 }}>
        <span className="mono" style={labelStyle}>Context</span>
        <textarea
          value={draft.context || ""}
          onChange={(event) => updateDraft((current) => ({ ...current, context: event.target.value }))}
          placeholder="What should it know about you, your work, or this project?"
          rows={3}
          className={styles.personalizationField}
        />
      </label>
      <label style={{ display: "grid", gap: 6 }}>
        <span className="mono" style={labelStyle}>First task</span>
        <input
          value={draft.firstTask || ""}
          onChange={(event) => updateDraft((current) => ({ ...current, firstTask: event.target.value }))}
          placeholder="What should it help you do first?"
          enterKeyHint="done"
          className={styles.personalizationField}
        />
      </label>
    </div>
  );
}

export default function AgentPage() {
  const { isLoaded, isSignedIn, userId, sessionId } = useAuth();
  if (!isLoaded || !isSignedIn || !userId || !sessionId) return <LoadingState label="Opening your workspace…" />;
  return <AuthenticatedAgentPage key={JSON.stringify([userId, sessionId])} />;
}

function AuthenticatedAgentPage() {
  const { enabled: nativeWorkspace } = useNativeWorkspace();
  const router = useRouter();
  const searchParams = useSearchParams();
  const params = useParams();
  // One registry per agent page. Never a module singleton: a route change or a
  // reused module in a test must not carry another page's actions over.
  const actionStore = useSurfaceActionStoreInstance();
  const [surfaceMetadataCache] = useState(createSurfaceMetadataCache);
  const id = (params?.id as string) || "";
  // A launch result arrives with ?welcome=1. It describes this arrival, not the
  // page: read it once per agent and keep it for the visit, then drop it from
  // the address so a reload, a copied link or a native shell sees only the route.
  const welcomeParam = searchParams?.get("welcome") === "1";
  const [welcomeArrival, setWelcomeArrival] = useState<string | null>(() => (welcomeParam ? id : null));
  if (welcomeParam && welcomeArrival !== id) setWelcomeArrival(id);
  const launchWelcome = welcomeArrival === id;
  useEffect(() => {
    if (!welcomeParam) return;
    const nextURL = new URL(window.location.href);
    nextURL.searchParams.delete("welcome");
    window.history.replaceState(null, "", `${nextURL.pathname}${nextURL.search}${nextURL.hash}`);
  }, [welcomeParam]);
  const [agent, setAgent] = useState<HivraAgent | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [statusObservation, setStatusObservation] = useState<{
    agentId: string;
    receivedAt: number;
    unavailable: boolean;
  } | null>(null);
  // Lazy initializer keeps it SSR-safe: the server has no recents and the tab
  // value doesn't affect the loading render, so there's no hydration flash.
  const [tab, setTab] = useState<Tab>(() => openingTab(id, searchParams?.get("tab"), launchWelcome));
  const requestedTab = searchParams?.get("tab");
  // The agent whose Manage the owner chose here (its tab, or Open Manage on
  // the setup progress). Only that choice, or a link to one of Manage's
  // sections, replaces the setup progress while it is being set up.
  const [manageChosenFor, setManageChosenFor] = useState<string | null>(null);
  // Another agent in the same page instance starts from its own opening tab,
  // not from the surface the previous agent was left on.
  const [tabAgentId, setTabAgentId] = useState(id);
  if (tabAgentId !== id) {
    setTabAgentId(id); setManageChosenFor(null);
    setTab(openingTab(id, requestedTab, launchWelcome));
  }
  const [lastRequestedTab, setLastRequestedTab] = useState(requestedTab);
  // Reconcile a changed deep link before committing a stale surface.
  if (requestedTab !== lastRequestedTab) {
    setLastRequestedTab(requestedTab);
    if (requestedTab && TABS.some((candidate) => candidate.id === requestedTab)) {
      setTab(requestedTab as Tab);
      if (requestedTab !== "manage") setManageChosenFor(null);
    } else if (!requestedTab) setManageChosenFor(null);
  }
  // Chat turns are tied to the open request, so unmounting the chat would stop
  // every running conversation. Once opened, keep it mounted (hidden) while the
  // owner works in other surfaces so parallel chats keep doing their work.
  const [openedChat, setOpenedChat] = useState<{ id: string; url: string; token: string | null | undefined; openWakeCycle?: number } | null>(null);
  const chatOpened = !!openedChat && agent?.id === id && agent.status === "running"
    && openedChat.id === id && openedChat.url === agent.chat_url && openedChat.token === agent.api_token;
  if (openedChat && !chatOpened && agent?.id === id) setOpenedChat(null);
  const kvmChat = agentSleepUiEnabled() && agent?.deployment_mode === "hivra-managed"
    && agent.computer_substrate === "proxmox-kvm" && (agent.type === "claude-code" || agent.type === "codex");
  const retainKvmChat = chatOpened && kvmChat;
  // Manage keeps unsaved edits (a resize selection, a model id, a destroy
  // confirmation) while the owner looks at another surface: once opened for
  // this agent, it stays mounted and hidden.
  const [manageOpenedFor, setManageOpenedFor] = useState<string | null>(null);
  const [browserState, setBrowserState] = useState<{ agentId: string; enabled: boolean } | null>(null);
  const browserOn = browserState?.agentId === id ? browserState.enabled : null;
  const setBrowserOn = useCallback((enabled: boolean | null) => setBrowserState(enabled === null ? null : { agentId: id, enabled }), [id]);
  const browserMountedRef = useRef(true); const browserTargetIdRef = useRef(id);

  const browserProbeRef = useRef<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [surfaceSignInEpoch, setSurfaceSignInEpoch] = useState(0);
  // Asleep, an agent's computer cannot answer: wake it once, show a short wait
  // instead of the surfaces, and hold every call to it until it is awake. With
  // the sleep switch off, every agent reads as awake and none of this runs.
  const sleepView = agent?.id === id ? agentSleepView(agent) : "awake";
  const awake = sleepView === "awake";
  const cachedType = (() => {
    const body = resourceInventory.getSnapshot().hivra.body as { data?: { agents?: Array<{ id?: unknown; type?: unknown }> } } | null | undefined;
    const found = body?.data?.agents?.find((item) => item?.id === id);
    return typeof found?.type === "string" ? found.type : null;
  })();
  const knownNonChatAgent = cachedType !== null && cachedType !== "claude-code" && cachedType !== "codex";
  const waitForChatEligibility = tab === "chat" && !knownNonChatAgent;
  const wake = useAgentWake(id, sleepView, agent?.id === id ? agent.sleep_state : undefined, (serverGeneration) => {
    if (typeof serverGeneration === "number") {
      setAgent((prev) => {
        if (!prev || prev.id !== id || prev.sleep_state === "awake") return prev;
        if (serverGeneration < sleepGenerationOf(prev)) return prev;
        return { ...prev, sleep_state: "awake", sleep_generation: serverGeneration };
      });
    }
    setReloadKey((k) => k + 1);
  }, agent?.id === id, retainKvmChat && tab === "chat", waitForChatEligibility);
  const [dashboardSurface, setDashboardSurface] = useState<{ agentId: string; status: SurfaceAccessStatus } | null>(null);
  const handleDashboardStatusChange = useCallback((nextStatus: SurfaceAccessStatus | null) => {
    setDashboardSurface((prev) => {
      if (nextStatus === null) return prev?.agentId === id ? null : prev;
      return prev?.agentId === id && prev.status === nextStatus ? prev : { agentId: id, status: nextStatus };
    });
  }, [id]);
  // The surfaces start fresh after every wake: their connections died with the sleep.
  const wakeEpoch = agentSleepUiEnabled() && agent?.id === id ? sleepGenerationOf(agent) : 0;
  const surfaceEpoch = wakeEpoch ? `:g${wakeEpoch}` : "";
  const [sleepCycle, setSleepCycle] = useState<number | null>(null);
  const sleepClaimGeneration = agent?.sleep_state === "napping" || agent?.sleep_state === "hibernated"
    ? Math.max(0, wakeEpoch - 1)
    : wakeEpoch;
  if (sleepView === "asleep" && sleepCycle !== sleepClaimGeneration) setSleepCycle(sleepClaimGeneration);
  const coordinateWake = retainKvmChat && agent?.owner_chat_prewake === true && Boolean(agent?.api_token);
  const wakeIdentity = useMemo(
    () => coordinateWake ? [id, agent?.chat_url, agent?.type, agent?.api_token, sleepCycle] : null,
    [coordinateWake, id, agent?.chat_url, agent?.type, agent?.api_token, sleepCycle],
  );
  const wakeReadiness = useMemo(() => wakeIdentity ? createChatWakeReadiness() : undefined, [wakeIdentity]);
  useLayoutEffect(() => () => wakeReadiness?.clear(), [wakeReadiness]);
  const refreshChatReadiness = () => {
    wakeReadiness?.clear();
    setReloadKey(k => k + 1);
  };
  const chatReadiness = useChatReadiness(id, agent?.id === id && awake ? agent.status : undefined, agent?.chat_url, agent?.type, agent?.api_token, reloadKey, wakeReadiness);
  const loggedIn = chatReadiness === null ? null : chatReadiness === "native_connected" || chatReadiness === "provider_configured";
  // A second look at a failed connection check. While it runs, the failure
  // panel stays put with its button showing "Checking…" (for at least a beat,
  // so a fast failure still reads as a real attempt) instead of flashing to a
  // loader and back. A success moves on at once.
  const [recheck, setRecheck] = useState<{ agentId: string; startedAt: number; from: "upgrade_required" | "unavailable" } | null>(null);
  const [recheckedAt, setRecheckedAt] = useState<{ agentId: string; at: number } | null>(null);
  const rechecking = recheck?.agentId === id;
  useEffect(() => {
    if (!recheck || chatReadiness === null) return;
    const settled = chatReadiness !== "unavailable" && chatReadiness !== "upgrade_required";
    const timer = window.setTimeout(() => {
      setRecheck(null);
      setRecheckedAt(settled ? null : { agentId: recheck.agentId, at: Date.now() });
    }, settled ? 0 : Math.max(0, recheck.startedAt + 700 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [recheck, chatReadiness]);
  const shownReadiness = rechecking && (chatReadiness === null || chatReadiness === "unavailable" || chatReadiness === "upgrade_required")
    ? recheck.from
    : chatReadiness;
  const [planResult, setPlanResult] = useState<{ value: PlanInfo | null; agentId: string; version: number } | null>(null);
  const plan = planResult?.agentId === id && planResult.version === reloadKey ? planResult.value : null;
  // Free-plan browser lock → the shared upgrade paywall (instead of a dead-end button).
  const [paywallOpen, setPaywallOpen] = useState(false);
  const timerRef = useRef<number | null>(null);
  const loggedFailureRef = useRef<string | null>(null);
  // Latest agent for the poll loop, so a transient fetch failure can tell
  // "never loaded" apart from "loaded fine before this blip".
  const agentRef = useRef<HivraAgent | null>(null);
  const capabilityPrefetchRef = useRef<string | null>(null);
  agentRef.current = agent;
  useEffect(() => {
    browserMountedRef.current = true; browserTargetIdRef.current = id; capabilityPrefetchRef.current = null; browserProbeRef.current = null; setBrowserOn(null);
    return () => { browserMountedRef.current = false; };
  }, [id, setBrowserOn]);

  useEffect(() => {
    let alive = true;
    void fetchPlanStrict().then((value) => {
      if (alive) setPlanResult({ value, agentId: id, version: reloadKey });
    });
    return () => { alive = false; };
  }, [id, reloadKey]);

  // For browser-capable agents, learn the box's live browser-automation state
  // (drives the Browser tab visibility + the Manage toggle + the resize floor).
  useEffect(() => {
    if (awake && agent?.id === id && agent.status === "running" && agent.chat_url && catalogAgent(agent.type)?.browser && browserOn === null) {
      // One probe per agent at a time: browserOn stays null until this resolves,
      // and each poll that changes the agent object re-runs this effect.
      if (browserProbeRef.current === agent.id) return;
      const probedId = agent.id;
      const probedType = agent.type;
      const probedStatus = agent.status;
      browserProbeRef.current = probedId;
      void browserStatus(agent.chat_url, agent.api_token).then((s) => {
        if (browserProbeRef.current === probedId) browserProbeRef.current = null;
        if (!browserMountedRef.current || browserTargetIdRef.current !== probedId) return;
        if (s.error) {
          clientLog.warn("Browser status probe failed", {
            source: "hivra-agent-page",
            route: "/dashboard/agent/[id]",
            instanceId: probedId,
            agentType: probedType,
            status: probedStatus,
            error: s.error,
          });
        }
        setBrowserState({ agentId: probedId, enabled: s.enabled });
      });
    }
  }, [agent, browserOn, awake, id]);

  useEffect(() => {
    if (agent?.status !== "error") return;
    const logKey = `${agent.id}:${agent.error || ""}`;
    if (loggedFailureRef.current === logKey) return;
    loggedFailureRef.current = logKey;
    clientLog.warn("Hivra agent provisioning failed", {
      source: "hivra-agent-page",
      route: "/dashboard/agent/[id]",
      instanceId: agent.id,
      agentType: agent.type,
      status: agent.status,
      vmid: agent.vmid ?? null,
      hasChatUrl: Boolean(agent.chat_url),
      error: agent.error || null,
    });
  }, [agent]);

  // Load + poll. Converging (provisioning, or another operation holding the
  // computer, such as a desktop preparation) reads every few seconds: on
  // Hivra-managed computers this read is what completes the operation, and
  // Manage's map blocks its controls until a fresh read unblocks them. A
  // settled page keeps reading slowly while visible, because a Start or Stop
  // can come from another tab, the computer list or the API; a page that
  // stopped at Error or Stopped left that operation open until a reload.
  //
  // getAgent returns null for BOTH "not found" and transient failures
  // (network blip, cold start, auth hiccup) — a single
  // null used to wipe the agent to "Agent not found" AND stop the poll loop,
  // stranding the row in "provisioning" with the box already converged. Keep
  // the last known agent on a blip and keep polling; only show "not found"
  // after the initial load fails repeatedly.
  useEffect(() => {
    let alive = true;
    let reading = false;
    let initialFailures = 0;
    const visible = () => document.visibilityState === "visible";
    const schedule = (delay: number | null) => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = delay == null ? null : window.setTimeout(() => void tick(), delay);
    };
    const tick = async () => {
      if (reading) return;
      reading = true;
      timerRef.current = null;
      let a: HivraAgent | null;
      try { a = await getAgent(id); } finally { reading = false; }
      if (!alive) return;
      if (a) {
        initialFailures = 0;
        const fresh = a;
        if (fresh.status === "deleted") {
          const previous = agentRef.current;
          const wasOpen = previous?.id === fresh.id && previous.status !== "deleted";
          if (previous?.id !== fresh.id || wasOpen) listChanged();
          setAgent(wasOpen ? null : fresh);
          setStatusObservation(null);
          setLoaded(true);
          schedule(null);
          if (wasOpen) router.push(deletedResourcePath(fresh));
          return;
        }
        // An unchanged settled read keeps the same object so effects keyed
        // on the agent don't re-run every poll.
        setAgent((previous) => previous && JSON.stringify(previous) === JSON.stringify(fresh) ? previous : fresh);
        setStatusObservation({ agentId: id, receivedAt: Date.now(), unavailable: false });
        setLoaded(true);
        schedule(nextAgentStatusPollMs(fresh, visible()));
        return;
      }
      const last = agentRef.current;
      if (last?.id === id) {
        setStatusObservation((previous) => previous?.agentId === id
          ? { ...previous, unavailable: true }
          : null);
        // Transient blip: keep the stale agent rendered and keep reading.
        schedule(last.status === "deleted" ? null : nextAgentStatusPollMs(last, visible()));
        return;
      }
      initialFailures += 1;
      if (initialFailures < 3) {
        schedule(2000);
        return;
      }
      setAgent(null);
      setLoaded(true);
    };
    // A hidden settled page pauses; coming back reads at once.
    const onVisibility = () => {
      if (!visible() || reading) return;
      schedule(null);
      void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void tick();
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisibility);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [id, reloadKey, router]);

  const go = useCallback(
    (path: string) => router.push(path),
    [router],
  );

  // Keep the current surface in the shareable URL without reloading its
  // retained sessions or adding a Back entry for every local tab click.
  const selectTab = useCallback((t: Tab) => {
    setTab(t);
    setManageChosenFor(t === "manage" ? id : null);
    const nextURL = new URL(window.location.href);
    nextURL.searchParams.set("tab", t);
    window.history.replaceState(null, "", `${nextURL.pathname}${nextURL.search}${nextURL.hash}`);
  }, [id]);

  // "Update available" beside the agent's name opens Manage › Updates: the
  // link a newly mounted Manage reads, and a request an open one follows.
  const [manageSectionRequest, setManageSectionRequest] = useState<{ section: ManageSectionId; id: number } | null>(null);
  const openManageUpdates = useCallback(() => {
    const nextURL = new URL(window.location.href);
    nextURL.searchParams.set("section", "updates");
    nextURL.hash = "agent-software";
    window.history.replaceState(null, "", `${nextURL.pathname}${nextURL.search}${nextURL.hash}`);
    setManageSectionRequest((current) => ({ section: "updates", id: (current?.id ?? 0) + 1 }));
    selectTab("manage");
  }, [selectTab]);
  // The pill's quick settings (Model, Computer size, Updates) open their Manage section.
  const openManageSection = useCallback((section: ManageSectionId) => {
    const nextURL = new URL(window.location.href);
    nextURL.searchParams.set("section", section);
    nextURL.hash = "";
    window.history.replaceState(null, "", `${nextURL.pathname}${nextURL.search}${nextURL.hash}`);
    setManageSectionRequest((current) => ({ section, id: (current?.id ?? 0) + 1 }));
    selectTab("manage");
  }, [selectTab]);

  // Remember this agent and the surface actually on screen, so Home can offer
  // it back ("Pick up where you left off") and the switchers can list it under
  // Recent and reopen it where you were. Only once the agent has loaded here:
  // an unknown or unavailable page is not somewhere to return to. A
  // DigitalOcean session keeps its own views and opens on its chat. Recording
  // cannot navigate: Home follows it only when the app itself opens at Home.
  // An agent added to this computer (design 5.8): the computer gains a Chat
  // tab that reaches it through the computer's gateway.
  const attachedRead = useAttachedAgentChatRead(agent, id);
  const attachedAgent = attachedRead.target;

  // While that agent's Chat is on screen, the visit is the agent's own
  // (`a-<attachment id>`), not the computer's Desktop.
  const attachedVisit = Boolean(attachedAgent && agent?.id === id && tab === "chat");
  const resolvedVisitTab: Tab | null = agent && agent.id === id && agent.status !== "deleted"
    ? attachedVisit || agent.computer_substrate === "do-managed-session" ? "chat" : shownTab(agent, tab)
    : null;
  const visitTab: Tab | null = agent && resolvedVisitTab
    ? visitTabForResource({ isComputer: catalogAgent(agent.type)?.surface === "computer", type: agent.type, status: agent.status, computerProfile: agent.computer_profile, computerSubstrate: agent.computer_substrate, tab, resolvedTab: resolvedVisitTab, attachedChecking: requestedTab === "chat" && attachedRead.checking })
    : null;
  useRecordVisit(
    attachedVisit && attachedAgent ? `a-${attachedAgent.attachmentId}` : id ? hivraRuntimeUid(id) : null,
    visitTab,
  );

  // Read-only capability refresh once per computer id/session, started as
  // soon as the computer is known so Desktop rarely waits on it. It is the
  // same in-flight proof the Linux desktop joins when its first session
  // request finds the proof expired: one guest inspection, one of the
  // computer's refreshes per 15 minutes, and no second proof racing the
  // first. Nothing aborts it, since the desktop may be waiting on it.
  // Never prepare — Omarchy autoPrepare stays prepare=1 only.
  useEffect(() => {
    if (!agent || agent.status !== "running" || agent.id !== id || !awake) return;
    if (catalogAgent(agent.type)?.surface !== "computer") return;
    if (isSandboxComputer(agent)) return;
    // No desktop, so no desktop capability to read.
    if (!computerHasDesktop(agent.computer_profile)) return;
    if (capabilityPrefetchRef.current === agent.id) return;
    capabilityPrefetchRef.current = agent.id;
    void refreshDesktopCapability(agent.id).catch(() => {});
  }, [agent, id, awake]);

  // Check the computer's connection service as soon as its address is known,
  // so opening a terminal or another session tab doesn't wait for it. Windows
  // computers and provider desktops have no surface that uses it.
  const checksSurfaceAccess = agent?.id === id && awake && agent.status === "running" && agent.computer_profile !== "windows"
    && !isSandboxComputer(agent) && !(agent.computer_substrate === "provider-vm" && agent.type === "linux-desktop");
  const surfaceCheckUrl = checksSurfaceAccess ? agent.chat_url : null;
  const surfaceCheckToken = checksSurfaceAccess ? agent.api_token : null;
  useEffect(() => {
    if (!surfaceCheckUrl || !surfaceCheckToken) return;
    const endpoint = surfaceEndpoints(surfaceCheckUrl);
    if (endpoint) void surfaceMetadataCache.read(endpoint.metadataUrl, surfaceCheckToken);
  }, [surfaceMetadataCache, surfaceCheckToken, surfaceCheckUrl]);

  // Computers open on their desktop (?tab=desktop; open=fast for Windows).
  // Start downloading its code alongside the computer's record instead of
  // after it, so the desktop can start connecting as soon as the record
  // arrives.
  const desktopRequested = requestedTab === "desktop";
  const fastDesktopRequested = searchParams?.get("open") === "fast";
  useEffect(() => {
    if (desktopRequested) startDesktopDownload(fastDesktopRequested);
  }, [desktopRequested, fastDesktopRequested]);

  if (loaded && !agent) {
    return (
      <div className={styles.statusPanel}>
        <div className="serif" style={{ fontSize: 22, color: "var(--ink-black)", marginBottom: 14 }}>Agent not found.</div>
        <button type="button" onClick={() => go("/dashboard")} className="mono" style={{ border: "1px solid var(--ink-black)", background: "var(--ink-black)", color: "var(--bg-surface)", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.1em", fontWeight: 800, padding: "9px 16px", cursor: "pointer" }}>
          Back to Home
        </button>
      </div>
    );
  }
  if (!agent || agent.id !== id) {
    return <LoadingState label="Opening your workspace…" />;
  }
  const def = catalogAgent(agent.type);
  const isComputer = def?.surface === "computer";
  const dashboardPath = def?.dashboardPath ?? (
    def?.id === "deepseek-harness" ? "/" :
    def?.id === "openclaw" || def?.id === "agent-zero" || def?.id === "openbot" ||
    def?.id === "nuphos" || def?.id === "hermes" || def?.id === "aeon" ? `/${def.id}/` :
    CATALOG_APP_GATEWAY_ENTRY
  );
  if (agent.status === "deleted") {
    return (
      <div className={styles.statusPanel}>
        <h3>{isComputer ? "Computer deleted" : "Agent deleted"}</h3>
        <p>{agent.name} has been deleted and can no longer be opened.</p>
        <div className={styles.statusActions}>
          <button type="button" className={styles.statusPrimary} onClick={() => go(deletedResourcePath(agent))}>
            {isComputer ? "Back to computers" : "Back to agents"}
          </button>
        </div>
      </div>
    );
  }
  if (agent.computer_substrate === "do-managed-session") {
    // DigitalOcean runs this agent's sandbox; Hivra is its chat and control
    // surface, with its own Chat, Files and Manage views. The computer tabs
    // (Terminal, Browser, Git) and Skills do not apply.
    return (
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
        {/* The global rail is not drawn on agent pages and this session has no sidebar of its own. */}
        <div className={styles.backBar}>
          <button type="button" className={styles.backLink} onClick={() => go("/dashboard")}>
            <ArrowLeft size={14} aria-hidden="true" /> All agents
          </button>
        </div>
        <SurfaceCodeBoundary>
          <DigitalOceanAgentWorkspace agentId={agent.id} firstTask={agent.first_task} manage={agent.manage} onChanged={listChanged} onDeleted={() => { listChanged(); go("/dashboard"); }} />
        </SurfaceCodeBoundary>
      </div>
    );
  }

  const accent = def?.accent || "var(--gold-leaf)";
  const cliKind = def?.cliKind ?? "claude";
  const isDashboard = def?.surface === "dashboard";
  const providerWorkspace = agent.computer_substrate === "provider-vm" && agent.type === "linux-desktop"
    && agent.computer_profile === "ubuntu-desktop";
  // For a computer, a running lifecycle record plus its provisioned chat_url
  // is the durable workspace capability signal (agentSurfacesFor). The
  // surfaces handle transient gateway outages themselves so navigation does
  // not appear and disappear with live probes.
  const computerTabs: Tab[] = isComputer ? withAttachedAgentChat(agentSurfacesFor(agent), attachedAgent) : [];
  // Native clients get the plain list: no Desktop for an agent, as before.
  const tabs = withAttachedAgentChat(agentPageSurfacesFor(agent), attachedAgent)
    .filter((id) => !(nativeWorkspace && !isComputer && id === "desktop"))
    .map((id) => ({
    id,
    // A computer's own shell is just "Terminal"; an agent's CLI is its session.
    label: agentSurfaceLabel(id, def),
    icon: TAB_ICONS[id],
  }));
  // Agent pages group their surfaces: Agent (Chat, <Agent> session) · Browser
  // · Computer (Desktop, Files, Terminal) · Manage. Computers keep
  // their short flat list. Agent and Manage always open their first view (Chat
  // or the dashboard, Settings); Computer reopens the view last used in it,
  // Files the first time (the Desktop entry there is a choice, not a place to land).
  const surfaceGroups = isComputer ? undefined : agentSurfaceGroups(tabs.map((t) => t.id), def).map((group) => ({
    id: group.id,
    // The sidebar's rows: the agent's chat, its computer, and its settings.
    label: group.id === "manage" ? "Settings" : group.id === "work" && !isDashboard ? "Chat" : group.label,
    icon: group.id === "work" && isDashboard ? TAB_ICONS.aeon : GROUP_ICONS[group.id],
    surfaces: group.surfaces,
    home: group.id === "computer" ? undefined : group.surfaces[0],
    start: group.id === "computer" && group.surfaces.includes("files") ? "files" as const : undefined,
  }));
  // Where this agent's computer runs and how big it is: a tooltip on the name in
  // the title bar (Settings does not repeat it).
  const computerDetail = agentComputerPairDetail(agentComputerPair(agent));
  const computerNote = `${agent.name || "This agent"}’s own computer${computerDetail ? ` · ${computerDetail}` : ""}`;
  const switcherKind = isComputer ? "computer" : "agent";
  // One shared decision with the workspace: resource-landing owns "what does
  // this resource open on", so the two routes cannot drift apart again.
  const landing = resolveResourceLanding({
    source: "hivra",
    type: agent.type,
    computerProfile: agent.computer_profile,
    status: agent.status,
    chatUrl: agent.chat_url,
    surfaceKind: def?.surface,
    resourceKind: def?.resourceKind,
  });
  // The attached agent's Chat (design 5.8). Its deep link waits for the
  // computer's attach read rather than open the landing surface (and start a
  // Desktop session) only to replace it a moment later.
  const attachedChatShown = isComputer && !isSandboxComputer(agent) && tab === "chat"
    && (computerTabs.includes("chat") || (requestedTab === "chat" && attachedRead.checking));
  const effectiveTab: Tab = attachedChatShown ? "chat" : shownTab(agent, tab);
  const unavailableTab = unavailableRequestedTab({ isComputer, type: agent.type, status: agent.status, computerProfile: agent.computer_profile, computerSubstrate: agent.computer_substrate, requestedTab, availableTabs: isComputer ? computerTabs : tabs.map((t) => t.id), attachedChecking: attachedRead.checking });
  const provisioning = agent.status === "provisioning";
  const chatSurfaceReady = !isDashboard && !isComputer && agent.status === "running" && Boolean(agent.chat_url)
    && chatReadiness !== "upgrade_required" && chatReadiness !== "unavailable" && loggedIn === true;
  const openSleepingChat = kvmChat && (agent.sleep_state === "hibernated" || agent.sleep_state === "napping")
    && agent.status === "running" && agent.owner_chat_prewake === true && Boolean(agent.api_token);
  if (effectiveTab === "chat" && (chatSurfaceReady || openSleepingChat) && !chatOpened && agent.chat_url) {
    setOpenedChat({ id, url: agent.chat_url, token: agent.api_token, openWakeCycle: openSleepingChat ? sleepClaimGeneration : undefined });
  }
  const showRetainedChat = retainKvmChat && (!awake || chatReadiness === null || chatSurfaceReady);
  const showChat = effectiveTab === "chat" && (chatSurfaceReady && awake || showRetainedChat);
  // While it is being set up, a computer or agent shows its setup progress.
  // Manage replaces it only when the owner asks for Manage, so Delete is
  // always reachable: its tab or Open Manage here, or a link to one of its
  // sections (the launch's Open it to delete). A launch's own landing
  // (?welcome=1) and a bare ?tab=manage (where a Linux Sandbox always lands)
  // keep the progress and its While you wait, and open Manage once ready.
  const manageLinked = requestedTab === "manage" && !launchWelcome
    && Boolean(searchParams && linkNamesManageSection(searchParams));
  const manageAsked = manageChosenFor === agent.id || manageLinked;
  const showManage = effectiveTab === "manage" && (!provisioning || manageAsked);
  if (showManage && manageOpenedFor !== agent.id) setManageOpenedFor(agent.id);
  const manageMounted = manageOpenedFor === agent.id;
  const activityProductName = isSandboxComputer(agent) ? "Linux Sandbox" : (agent.computer_profile && getComputerTemplate(agent.computer_profile)?.name) || (agent.type === "linux-desktop" && agent.computer_profile ? "Linux computer" : def?.name) || "the agent";
  const activity = agentActivityPresentation(agent, activityProductName);
  const setupIssue = provisioning && activity.freshLaunch && Boolean(agent.error?.trim());
  // Every surface verifies the running gateway's auth capability, then POSTs
  // its bearer in the body for an opaque HttpOnly cookie and clean URL.
  // Provider ownership is not a proxy for the installed runtime protocol.
  const tok = agent.api_token || "";
  const isFreePlan = agent.deployment_mode !== "self-managed" && Boolean(plan && (!plan.subscribed || plan.key === "free"));
  const managePanel = (
    <SurfaceCodeBoundary>
      {!isComputer && isSharedMemoryCompatibleType(agent.type) ? (
        <AgentSharedMemoryCard
          agentId={agent.id}
          agentName={agent.name}
          agentType={agent.type}
          lazy
        />
      ) : null}
      <HivraManage
        key={agent.id}
        agent={agent}
        def={def}
        plan={plan}
        chatReadiness={chatReadiness}
        onChanged={() => { listChanged(); refreshChatReadiness(); }}
        onConnectionServiceRestarted={() => setSurfaceSignInEpoch((epoch) => epoch + 1)}
        onDestroyed={() => { listChanged(); go(isComputer ? "/dashboard/computers" : "/dashboard"); }}
        browserOn={browserOn}
        onBrowserChange={(e) => setBrowserOn(e)}
        softwareChipInHeader={Boolean(nativeWorkspace)}
        sectionRequest={manageSectionRequest}
      />
    </SurfaceCodeBoundary>
  );

  // The page's own rows under the floating pill: the channel nudge, then the work
  // pane that holds every surface (mounted and retained exactly as before).
  const content = (
    <>
      {/* Post-deploy channel nudge: fresh welcome landings with no Telegram
          connected get a one-line pointer to the Telegram tab (the component
          gates itself on this visit's welcome + probe + per-box dismiss).
          Hidden while already on the Telegram tab and for dashboard-surface
          agents (no Telegram tab to point at). */}
      {awake && agent.status === "running" && agent.chat_url && !isDashboard && !isComputer && effectiveTab !== "telegram" ? (
        <ChannelConnectNudge
          welcome={launchWelcome}
          boxUrl={agent.chat_url}
          token={agent.api_token}
          boxId={agent.id}
          onConnect={() => selectTab("telegram")}
        />
      ) : null}

      {wake.wokeMs !== null && awake && !(effectiveTab === "aeon" && (!dashboardSurface || dashboardSurface.agentId !== agent.id || dashboardSurface.status === "checking" || dashboardSurface.status === "starting")) ? <WokeUpNote ms={wake.wokeMs} /> : null}

      <div id={WORK_PANE_ID} className={styles.workPane} style={{ flex: 1, minHeight: 0, position: "relative" }}>
        {/* A desktop session is expensive to establish and is revoked when this
            page closes, so keep it mounted (hidden) while the owner switches
            among local surfaces. Only computers have a desktop. */}
        <DesktopTabOpen.Provider value={effectiveTab === "desktop"}>
        <SurfaceCodeBoundary visible={effectiveTab === "desktop"}>
        {isComputer && !isSandboxComputer(agent) && agent.status === "running" && awake ? (
          agent.computer_profile === "omarchy" ? (
            <HivraOmarchyDesktop key={`omarchy:${agent.id}${surfaceEpoch}`} computerId={agent.id} name={agent.name}
              active={effectiveTab === "desktop"}
              autoPrepare={isComputer && searchParams?.get("prepare") === "1"}
              handoffWarmOrigin={(() => { try { return agent.chat_url ? new URL(agent.chat_url).origin : null; } catch { return null; } })()} />
          ) : agent.computer_profile === "windows" ? (
            <HivraConsoleDesktop key={`console:${agent.id}${surfaceEpoch}`} computerId={agent.id} name={agent.name}
              profile={agent.computer_profile} active={effectiveTab === "desktop"}
              autoOpenFast={landing.desktopAutoOpen || searchParams?.get("open") === "fast"} />
          ) : landing.desktopTransport === "remote" ? (
            <HivraRemoteDesktop
              key={`remote:${agent.id}${surfaceEpoch}`}
              computerId={agent.id}
              name={agent.name}
              active={effectiveTab === "desktop"}
              // When the box tunnel is already up, auto-prepare can leave Desktop
              // stuck on "Repairing…" and disrupt Terminal/Files attach needed for
              // cross-path proof. Only auto-prepare computers that cannot attach yet.
              autoPrepare={isComputer && !agent.chat_url}
              handoffWarmOrigin={(() => { try { return agent.chat_url ? new URL(agent.chat_url).origin : null; } catch { return null; } })()}
              // The optional Claude app: full screen by default, the regular
              // desktop one switch away. It renders nothing on a computer that
              // does not offer it.
              toolbarSlot={agent.chat_url && agent.api_token ? <ClaudeAppSwitch boxUrl={agent.chat_url} token={agent.api_token} active={effectiveTab === "desktop"} /> : null}
            />
          ) : null
        ) : null}
        </SurfaceCodeBoundary>
        </DesktopTabOpen.Provider>
        {chatOpened && (chatSurfaceReady && awake || retainKvmChat) && agent.chat_url ? (
          <div hidden={!showChat} inert={!showChat} style={{ height: "100%", minHeight: 0 }}>
            <SurfaceCodeBoundary visible={showChat}><HivraChat key={`${agent.id}:${agent.chat_url}:chat${retainKvmChat ? "" : surfaceEpoch}`} boxUrl={agent.chat_url} agentName={agent.name} accent={accent} agentKind={cliKind} storageKey={agent.id} token={agent.api_token} goal={agent.goal} context={agent.context} firstTask={agent.first_task} emoji={agent.emoji} instanceId={agent.id} modelLabel={agent.llm_config?.model} computerId={agent.id}
              guestPaused={retainKvmChat ? !awake || !chatSurfaceReady : undefined}
              typingWakeGeneration={showChat && retainKvmChat && agent.owner_chat_prewake === true ? wakeEpoch : undefined}
              preWakeOnOpen={!awake && showChat && retainKvmChat && agent.owner_chat_prewake === true && openedChat?.openWakeCycle === sleepCycle}
              wakeReadiness={wakeReadiness}
              onConnectionServiceRestarted={() => setSurfaceSignInEpoch((epoch) => epoch + 1)} /></SurfaceCodeBoundary>
          </div>
        ) : null}
        {awake && agent.status === "running" && agent.chat_url && agent.computer_profile !== "windows" ? (
          <>
            {!isDashboard && !isComputer ? (
              <RetainedTerminal
                key={`${agent.id}:${agent.chat_url}:terminal${surfaceEpoch}`}
                active={effectiveTab === "terminal"}
                surfaceId="terminal"
                url={`${agent.chat_url.replace(/\/$/, "")}/terminal/`}
                token={tok}
                label={`${def?.name || "Agent"} session`}
                sessionName={def?.name || "Agent"}
                onManage={() => selectTab("manage")}
              />
            ) : null}
            {providerWorkspace ? <>
              <HivraProviderWorkspace key={`${agent.id}:${agent.chat_url}:workspace-box${surfaceEpoch}`} computerId={agent.id}
                boxOrigin={agent.chat_url} surface="box-terminal" active={effectiveTab === "box"} />
              <HivraProviderWorkspace key={`${agent.id}:${agent.chat_url}:workspace-files${surfaceEpoch}`} computerId={agent.id}
                boxOrigin={agent.chat_url} surface="files" active={effectiveTab === "files"} />
            </> : <RetainedTerminal
              key={`${agent.id}:${agent.chat_url}:box${surfaceEpoch}`}
              active={effectiveTab === "box"}
              surfaceId="box"
              url={`${agent.chat_url.replace(/\/$/, "")}/box-terminal/`}
              token={tok}
              label="Terminal"
              sessionName="Terminal"
              onManage={() => selectTab("manage")}
            />}
          </>
        ) : null}
        {/* Manage stays mounted once opened, and is reachable in every state,
            including while the computer is still being set up, so its owner
            can always find Delete. */}
        {manageMounted ? (
          <div hidden={!showManage} inert={!showManage} style={{ height: "100%", minHeight: 0 }}>
            {managePanel}
          </div>
        ) : null}
        {showManage || (showChat && showRetainedChat) ? null : !awake ? (
          <AgentWakePanel name={agent.name} failure={wake.failure} onRetry={wake.retry} resting={wake.resting} sleepState={agent.sleep_state} stored={Boolean(agent.sleep_stored_at)} />
        ) : provisioning && !setupIssue && agent.computer_profile === "windows" && agent.deployment_mode === "self-managed" ? (
          <div style={{ padding: "clamp(32px, 6vw, 56px) clamp(16px, 4vw, 40px)", maxHeight: "100%", overflowY: "auto", textAlign: "center", color: "var(--text-muted)" }}>
            <div role="status" aria-live="polite">
              <div className="serif" style={{ fontSize: 24, color: "var(--ink-black)", marginBottom: 10 }}>Finish Windows setup on your Proxmox host</div>
              <p style={{ fontSize: 13, maxWidth: 560, margin: "0 auto", lineHeight: 1.65 }}>
                Hivra created and started {agent.vmid ? `VM ${agent.vmid}` : "the Windows setup VM"} with your selected ISO. Open that VM&apos;s Proxmox console to complete Windows installation. Hivra will not collect a product key or bypass activation.
              </p>
              <p style={{ fontSize: 13, maxWidth: 560, margin: "16px auto 0", padding: "14px 16px", border: "1px solid var(--etched-border)", lineHeight: 1.65 }}>
                Automatic guest readiness and customer-host RDP enrolment are not implemented yet. The fast Guacamole/RDP button remains unavailable until that exact guest is separately prepared and verified.
              </p>
            </div>
            <button
              type="button"
              onClick={() => selectTab("manage")}
              style={{ display: "inline-flex", alignItems: "center", gap: 8, marginTop: 18, padding: "10px 16px", border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", fontSize: 13, cursor: "pointer" }}
            ><Settings2 size={14} /> Open Manage</button>
          </div>
        ) : provisioning ? (
          <div style={{ padding: "clamp(32px, 6vw, 56px) clamp(16px, 4vw, 40px)", maxHeight: "100%", overflowY: "auto", textAlign: "center", color: "var(--text-muted)" }}>
            <div role="status" aria-live="polite">
              {!setupIssue ? <div style={{ display: "flex", justifyContent: "center" }}><ThinkingOrb size={32} state="connecting" /></div> : null}
              <div className="serif" style={{ fontSize: 24, fontWeight: 600, color: "var(--ink-black)", margin: "14px 0 6px", overflowWrap: "anywhere" }}>
                {setupIssue ? "Setup hit a problem" : `${activity.verb} ${agent.emoji ? `${agent.emoji} ` : ""}${agent.name}…`}
              </div>
              <div style={{ fontSize: 13, maxWidth: 460, margin: "0 auto", lineHeight: 1.6 }}>
                {setupIssue
                  ? "Hivra couldn’t confirm that setup finished. This page keeps checking. Don’t launch a replacement yet. Open Manage for details."
                  : activity.body}
              </div>
              {statusObservation?.agentId === id && !Number.isNaN(new Date(statusObservation.receivedAt).getTime()) ? <div
                aria-live="off"
                style={{ fontSize: 12, maxWidth: 460, margin: "16px auto 0", lineHeight: 1.6 }}
              >
                Last status response: <time dateTime={new Date(statusObservation.receivedAt).toISOString()}>
                  {new Date(statusObservation.receivedAt).toLocaleTimeString()}
                </time>. This is a status check, not installation progress.
              </div> : null}
              {statusObservation?.agentId === id && statusObservation.unavailable ? <p
                role="alert"
                style={{ fontSize: 13, maxWidth: 460, margin: "12px auto 0", color: "var(--ink-black)", lineHeight: 1.6 }}
              >Couldn’t get the latest status. Showing the last response and checking again automatically. This does not mean setup failed.</p> : null}
              {agent.computer_substrate === "provider-vm" && providerReadinessMessage(agent.readiness_stage) ? <p
                role={agent.readiness_stage === "verification_unavailable" ? "alert" : undefined}
                style={{ fontSize: 13, maxWidth: 480, margin: "18px auto 0", padding: "14px 16px", border: "1px solid var(--etched-border)", lineHeight: 1.6 }}
              >{providerReadinessMessage(agent.readiness_stage)}</p> : null}
              {agent.computer_substrate === "provider-vm" && providerPowerMessage(agent.power_stage) ? <p
                role={["verification_unavailable", "request_uncertain", "failed"].includes(String(agent.power_stage)) ? "alert" : undefined}
                style={{ fontSize: 13, maxWidth: 480, margin: "18px auto 0", padding: "14px 16px", border: "1px solid var(--etched-border)", lineHeight: 1.6 }}
              >{providerPowerMessage(agent.power_stage)}</p> : null}
            </div>
            <button
              type="button"
              onClick={() => selectTab("manage")}
              style={{ display: "inline-flex", alignItems: "center", gap: 8, marginTop: 18, padding: "10px 16px", border: "1px solid var(--etched-border)", background: "var(--bg-surface)", color: "var(--ink-black)", fontSize: 13, cursor: "pointer" }}
            ><Settings2 size={14} /> Open Manage</button>
            {activity.freshLaunch && !setupIssue && launchWelcome && !isDashboard && !isComputer ? <ProvisioningPersonalizationPanel key={agent.id} agent={agent} /> : null}
          </div>
        ) : agent.status === "error" ? (
          <Stub title={agent.provisioned_at ? "Computer isn’t ready" : "Provisioning failed"} body={agent.error || "Something went wrong bringing up the computer. Destroy it and try again."} />
        ) : effectiveTab === "aeon" ? (
          !agent.chat_url ? (
            <Stub title="Dashboard not reachable" body="The computer is up but its dashboard isn't connected yet. Give it a moment." />
          ) : loggedIn === null && def?.connect === "github" ? (
            <LoadingState compact label="Checking access…" />
          ) : loggedIn || def?.connect !== "github" ? (
            // No GitHub connect step (OpenClaw, Agent Zero — they run ON the box, not
            // on the user's GitHub) → go straight to the embedded dashboard; the box's
            // own gate + auto-login handle access. ONLY Aeon (connect:"github") ever
            // sees HivraGitHubConnect, whose "your Aeon fork" copy is Aeon-specific.
            <DashboardView key={agent.id} url={`${agent.chat_url.replace(/\/$/, "")}${dashboardPath}`}
              token={tok} label={`${def?.name || "Agent"} · dashboard`} surfaceId="aeon" active={effectiveTab === "aeon"} onManage={() => selectTab("manage")} connectName={def?.name} displayName={agent.name || def?.name} onStatusChange={handleDashboardStatusChange} />
          ) : (
            <SurfaceCodeBoundary><HivraGitHubConnect boxUrl={agent.chat_url} boxId={agent.id} onDone={refreshChatReadiness} productName={def?.name} displayName={agent.name} emoji={agent.emoji} token={agent.api_token} defaultManagedCredits={Boolean(agent.managed_venice)} /></SurfaceCodeBoundary>
          )
        ) : effectiveTab === "chat" && isComputer ? (
          attachedAgent && agent.chat_url ? (
            <AttachedAgentChat computerId={agent.id} computerName={agent.name} chatUrl={agent.chat_url}
              installationId={attachedAgent.installationId} token={agent.api_token} agentName={attachedAgent.agentName} />
          ) : attachedRead.checking ? <LoadingState compact label="Checking this computer…" />
            : <Stub title="No agent here yet" body="Add an agent to this computer in Manage." />
        ) : effectiveTab === "chat" ? (
          !agent.chat_url ? (
            <Stub title="Runtime not reachable" body="The computer is up but its chat isn't connected yet. Give it a moment." />
          ) : shownReadiness === "upgrade_required" || shownReadiness === "unavailable" ? (
            <ConnectionCheckPanel
              readiness={shownReadiness}
              unreachable={statusObservation?.agentId === id && statusObservation.unavailable}
              checking={rechecking}
              checkedAt={recheckedAt?.agentId === id ? recheckedAt.at : null}
              onCheck={() => {
                setRecheck({ agentId: id, startedAt: Date.now(), from: shownReadiness });
                refreshChatReadiness();
              }}
              onManage={() => selectTab("manage")}
            />
          ) : loggedIn === null ? (
            <LoadingState compact label="Checking access…" />
          ) : loggedIn ? null : (
            <SurfaceCodeBoundary><ChatLoginGate agentId={agent.id} ready={agent.status === "running" && !agent.activity} onManageModel={() => openManageSection("model")} boxUrl={agent.chat_url} onDone={refreshChatReadiness} agentKind={cliKind} productName={def?.name} displayName={agent.name} emoji={agent.emoji} token={agent.api_token} /></SurfaceCodeBoundary>
          )
        ) : effectiveTab === "desktop" ? (
          !isComputer ? (
            // An agent has no screen of its own: connect a desktop or launch one.
            <AgentDesktopEntry
              agentId={agent.id}
              agentName={agent.name}
              onLaunch={() => go(buildLaunchHref({ profile: "ubuntu-desktop", start: true }))}
              onOpenComputer={(computerId) => go(`/dashboard/agent/${encodeURIComponent(computerId)}?tab=desktop`)}
              onManage={() => selectTab("manage")}
            />
          ) : agent.status === "running" ? null : <Stub title="Not ready" body="The computer must be running before its desktop can open." />
        ) : effectiveTab === "files" ? (
          providerWorkspace && agent.status === "running" && agent.chat_url ? null
            : agent.chat_url && !providerWorkspace ? <SurfaceCodeBoundary>
              {/* Git's changes are a view here; ?tab=git opens it directly. */}
              <HivraFiles boxUrl={agent.chat_url} token={agent.api_token} workspaceRoot={isComputer}
                showChanges view={tab === "git" ? "changes" : "files"}
                onViewChange={(next) => selectTab(next === "changes" ? "git" : "files")} />
            </SurfaceCodeBoundary> : <Stub title="Not ready" body="The computer isn't reachable yet." />
        ) : effectiveTab === "skills" ? (
          agent.chat_url ? <SurfaceCodeBoundary><HivraSkills boxUrl={agent.chat_url} token={agent.api_token} /></SurfaceCodeBoundary> : <Stub title="Not ready" body="The computer isn't reachable yet." />
        ) : effectiveTab === "telegram" ? (
          agent.chat_url ? <SurfaceCodeBoundary><HivraTelegram boxUrl={agent.chat_url} boxId={agent.id} token={agent.api_token} agentName={agent.name} /></SurfaceCodeBoundary> : <Stub title="Not ready" body="The computer isn't reachable yet." />
        ) : effectiveTab === "tasks" ? (
          agent.status === "running" ? (
            <SurfaceCodeBoundary>
              <TasksPanel
                instanceId={agent.id}
                agentName={agent.name}
                agentStatus={agent.status}
                isFreePlan={isFreePlan}
                currentPlan={plan?.key ?? null}
              />
            </SurfaceCodeBoundary>
          ) : (
            <Stub title="Not ready" body="The computer isn't running yet. Scheduled tasks become available once it's online." />
          )
        ) : effectiveTab === "terminal" || effectiveTab === "box" ? (
          agent.status === "running" && agent.chat_url ? null : <Stub title="Not ready" body="The computer isn't reachable yet." />
        ) : effectiveTab === "browser" ? (
          browserOn === false ? (
            <BrowserDisabledView
              isFreePlan={isFreePlan}
              planUnknown={agent.deployment_mode !== "self-managed" && !plan}
              onManage={() => selectTab("manage")}
              onUpgrade={() => setPaywallOpen(true)}
              onTurnOn={agent.chat_url ? async () => {
                const result = await browserToggle(agent.chat_url!, true, agent.api_token);
                if (!result.ok) {
                  if (/requires a paid plan/i.test(result.error || "")) setPaywallOpen(true);
                  return "Couldn’t turn the browser on. Try again, or turn it on in Manage.";
                }
                setBrowserOn(true);
                return null;
              } : undefined}
            />
          ) : agent.chat_url ? (
            <BrowserView key={agent.id} url={`${agent.chat_url.replace(/\/$/, "")}/vnc/vnc.html?path=vnc/websockify&autoconnect=true&resize=scale&reconnect=true&view_only=true`} token={tok} surfaceId="browser" active={effectiveTab === "browser"} onManage={() => selectTab("manage")} />
          ) : (
            <Stub title="Not ready" body="The computer isn't reachable yet." />
          )
        ) : null}
      </div>
    </>
  );

  return (
    <SurfaceSignInEpoch.Provider value={surfaceSignInEpoch}>
    <SurfaceActionProvider store={actionStore}>
    <SurfaceMetadataContext.Provider value={surfaceMetadataCache}>
    <div className={styles.workspace} style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, position: "relative", zIndex: 1, maxWidth: "100%" }}>
      <CanonicalizeUnavailableTab
        unavailableTab={unavailableTab}
        canonicalTab={effectiveTab}
      />
      {nativeWorkspace ? (
        <>
          {/* A native client draws its own chrome; the bar only publishes the surface list and lifts actions. */}
          <ResourceSurfaceNavigation
            surfaces={tabs}
            active={effectiveTab}
            onSelect={selectTab}
            exportHref={agent.status === "running" && awake && !isComputer ? `/api/hivra/agents/${agent.id}/export` : undefined}
          />
          {content}
        </>
      ) : (
        <AgentQuickSettings
          key={agent.id}
          agent={agent}
          surfaces={tabs.map((t) => t.id)}
          enabled={!isComputer && agent.status === "running" && awake}
          onOpenSurface={selectTab}
          onOpenManageSection={openManageSection}
          onChanged={() => { listChanged(); refreshChatReadiness(); }}
          onConnectionServiceRestarted={() => setSurfaceSignInEpoch((epoch) => epoch + 1)}
        >
          {({ settings, busy, suggestion }) => (
          <AgentShell
            name={`${agent.emoji ? `${agent.emoji} ` : ""}${agent.name}`}
            status={setupIssue ? "error" : provisioning ? activity.label : sleepView === "asleep" ? "asleep" : sleepView === "waking" ? "waking up" : (effectiveTab === "aeon" && awake && agent.status === "running" && Boolean(agent.chat_url) && dashboardSurface?.agentId === agent.id && (dashboardSurface.status === "stalled" || dashboardSurface.status === "unavailable" || dashboardSurface.status === "upgrade-required")) ? "error" : agent.status}
            nameTitle={isComputer ? undefined : computerNote}
            switcher={<ResourceSwitcher variant="sidebar" showKind={false} currentUid={agent.id} name={`${agent.emoji ? `${agent.emoji} ` : ""}${agent.name}`} kind={switcherKind} />}
            titleExtras={isComputer ? null : <AgentSoftwareChip agent={agent} onOpen={openManageUpdates} />}
            surfaces={tabs}
            groups={surfaceGroups}
            active={effectiveTab}
            onSelect={selectTab}
            chatSurface="chat"
            panelId={WORK_PANE_ID}
            exportHref={agent.status === "running" && awake && !isComputer ? `/api/hivra/agents/${agent.id}/export` : undefined}
            surfaceNote={{ browser: "View only" }}
            homeLabel={isDashboard ? def?.name : undefined}
            quickSettings={settings}
            busy={busy ?? (effectiveTab === "aeon" && awake && agent.status === "running" && Boolean(agent.chat_url) && dashboardSurface?.agentId === agent.id && dashboardSurface.status === "starting" ? "Starting" : null)}
            suggestion={suggestion}
          >
            {content}
          </AgentShell>
          )}
        </AgentQuickSettings>
      )}

      {paywallOpen ? (
        <UpgradePaywallModal
          feature="browser"
          currentPlan={plan?.key ?? null}
          onClose={() => setPaywallOpen(false)}
        />
      ) : null}
    </div>
    </SurfaceMetadataContext.Provider>
    </SurfaceActionProvider>
    </SurfaceSignInEpoch.Provider>
  );
}
