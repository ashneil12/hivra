// What an agent's page shows, where its computer runs, and how the two are
// described. Pure and client-safe.
//
// One decision feeds three readers: the agent page tabs, the launch Review's
// "Your agent can use" row, and the Computer Contract Hivra gives the agent
// (computer-contract-input.ts). A parity test pins them together, so the tabs a
// user sees and what the agent is told cannot drift apart.

import { getAgent as catalogAgent, type AgentDef } from "@/lib/hivra/agent-catalog";
import { computerHasDesktop } from "@/lib/hivra/resource-landing";

/** Every surface an agent or computer page can show, in display order. */
export const AGENT_SURFACE_IDS = [
  "chat", "aeon", "desktop", "terminal", "browser", "box", "files", "git", "skills", "telegram", "tasks", "manage",
] as const;
export type AgentSurfaceId = (typeof AGENT_SURFACE_IDS)[number];

/** Surfaces that look at the agent's computer rather than at the agent. */
export const COMPUTER_SURFACE_IDS = ["box", "files", "browser", "git"] as const satisfies readonly AgentSurfaceId[];

/** The fields of a stored agent row this decision reads. */
export interface AgentSurfaceSubject {
  type: string;
  status?: string | null;
  computer_profile?: string | null;
  computer_substrate?: string | null;
  chat_url?: string | null;
}

// Tabs shown for dashboard-surface agents (Aeon, OpenClaw, Agent Zero): the
// embedded dashboard, the computer's shell and files, and Manage. Desktop
// belongs to computers only: the desktop service refuses agent resources.
const DASHBOARD_SURFACES: readonly AgentSurfaceId[] = ["aeon", "box", "files", "manage"];
const COMPUTER_BASE_SURFACES: readonly AgentSurfaceId[] = ["desktop", "manage"];
const COMPUTER_HEADLESS_SURFACES: readonly AgentSurfaceId[] = ["manage"];
const COMPUTER_WORKSPACE_SURFACES: readonly AgentSurfaceId[] = ["box", "files"];

function ordered(ids: Iterable<AgentSurfaceId>): AgentSurfaceId[] {
  const wanted = new Set(ids);
  return AGENT_SURFACE_IDS.filter((id) => wanted.has(id));
}

/**
 * The surfaces the agent page shows for this row, in display order.
 *
 * Browser-capable agents keep the Browser tab even while browser automation is
 * toggled off, so the owner can find the switch; the tab itself explains that
 * it is off. A DigitalOcean session has its own workspace with Chat and a
 * read-only Files view.
 *
 * No Hivra agent shows Tasks: scheduled tasks run on the Hermes lane's own
 * scheduler (/api/instances/[id]/cron), which Hivra computers do not have, so
 * the tab could only ever fail to load. The id stays so it can come back when a
 * Hivra computer scheduler exists.
 */
export function agentSurfacesFor(subject: AgentSurfaceSubject): AgentSurfaceId[] {
  const def = catalogAgent(subject.type);
  if (subject.computer_substrate === "do-managed-session") return ["chat", "files"];
  if (def?.surface === "computer") {
    if (isSandboxComputer(subject)) return ["manage"];
    const hasWorkspace = subject.status === "running"
      && subject.computer_profile !== "windows"
      && Boolean(subject.chat_url?.trim());
    // A computer with no desktop (a Linux computer), or a profile Hivra does
    // not know, never lists Desktop.
    const base = computerHasDesktop(subject.computer_profile) ? COMPUTER_BASE_SURFACES : COMPUTER_HEADLESS_SURFACES;
    return ordered(hasWorkspace ? [...base, ...COMPUTER_WORKSPACE_SURFACES] : base);
  }
  if (def?.surface === "dashboard") {
    return ordered([...DASHBOARD_SURFACES, ...(def.browser ? ["browser" as const] : [])]);
  }
  return AGENT_SURFACE_IDS.filter((id) => id !== "aeon" && id !== "desktop" && id !== "tasks" && (id !== "browser" || Boolean(def?.browser)));
}

/** The one user-facing name for each surface. The shell is "Terminal"
 * everywhere; an agent's own command line is "<agent> session". */
export function agentSurfaceLabel(id: AgentSurfaceId, def?: Pick<AgentDef, "name"> | null): string {
  switch (id) {
    case "chat": return "Chat";
    case "aeon": return "Dashboard";
    case "desktop": return "Desktop";
    case "terminal": return `${def?.name || "Agent"} session`;
    case "browser": return "Browser";
    case "box": return "Terminal";
    case "files": return "Files";
    case "git": return "Git";
    case "skills": return "Skills";
    case "telegram": return "Telegram";
    case "tasks": return "Tasks";
    case "manage": return "Manage";
  }
}

export type AgentSurfaceGroupId = "work" | "browser" | "computer" | "manage";
export interface AgentSurfaceGroup {
  id: AgentSurfaceGroupId;
  label: string;
  surfaces: AgentSurfaceId[];
}

const GROUP_OF: Record<AgentSurfaceId, AgentSurfaceGroupId> = {
  chat: "work", terminal: "work", aeon: "work",
  browser: "browser",
  desktop: "computer", box: "computer", files: "computer", git: "computer",
  manage: "manage", skills: "manage", tasks: "manage", telegram: "manage",
};
// Inside a group the order is the one the owner reads, not the storage order.
// The agent's own session sits next to Chat. The browser the agent drives is
// its own place, so it is quick to check on. The computer lists what you would
// look at on the box: its screen, files, then a plain shell. Git has no place
// of its own: its changes are a view inside Files (see HivraFiles).
const GROUP_ORDER: Record<AgentSurfaceGroupId, readonly AgentSurfaceId[]> = {
  work: ["chat", "terminal", "aeon"],
  browser: ["browser"],
  computer: ["desktop", "files", "box"],
  manage: ["manage", "skills", "tasks", "telegram"],
};

/**
 * Agent pages group their surfaces as the agent, its browser, its computer, and
 * Manage: Agent (Chat, its own session) · Browser · Computer (Desktop, Files,
 * Terminal) · Manage. Git is not a tab: its changes are a view inside Files. Groups with
 * no surface are dropped. Computers keep their short flat list and never call this.
 */
export function agentSurfaceGroups(surfaces: readonly AgentSurfaceId[], def?: Pick<AgentDef, "surface"> | null): AgentSurfaceGroup[] {
  const present = new Set(surfaces);
  const groups: AgentSurfaceGroup[] = (["work", "browser", "computer", "manage"] as const).map((id) => ({
    id,
    label: id === "work" ? (def?.surface === "dashboard" ? "Dashboard" : "Agent") : id === "browser" ? "Browser" : id === "computer" ? "Computer" : "Manage",
    surfaces: GROUP_ORDER[id].filter((surface) => present.has(surface)),
  }));
  return groups.filter((group) => group.surfaces.length > 0);
}

/**
 * An agent never owns a desktop of its own, but it can be given one: linked to
 * one of the owner's desktop computers, or launched beside it. So its page
 * always shows a Desktop entry in the Computer group that explains the choice,
 * except for a DigitalOcean session, which has its own page.
 */
export function agentOffersDesktopEntry(subject: Pick<AgentSurfaceSubject, "type" | "computer_substrate">): boolean {
  if (subject.computer_substrate === "do-managed-session") return false;
  return catalogAgent(subject.type)?.surface !== "computer";
}

/**
 * The tabs the agent page draws: `agentSurfacesFor` without the Git tab (its
 * changes open inside Files) and, for an agent, with the Desktop entry.
 * `agentSurfacesFor` stays the shared decision the Computer Contract and the
 * launch Review read.
 */
export function agentPageSurfacesFor(subject: AgentSurfaceSubject): AgentSurfaceId[] {
  const base = agentSurfacesFor(subject).filter((id) => id !== "git");
  return agentOffersDesktopEntry(subject) ? ordered([...base, "desktop"]) : base;
}

export function agentSurfaceGroupOf(id: AgentSurfaceId): AgentSurfaceGroupId {
  return GROUP_OF[id];
}

// ── Where the computer runs ────────────────────────────────────────────────

export type ComputerPlacement = "hivra-cloud" | "my-server" | "my-cloud" | "digitalocean";

export interface ComputerPlacementSubject {
  deployment_mode?: string | null;
  computer_substrate?: string | null;
}

/** Placement from the stored lifecycle binding, never from a live probe. */
export function computerPlacementFor(subject: ComputerPlacementSubject): ComputerPlacement {
  if (subject.computer_substrate === "do-managed-session") return "digitalocean";
  if (subject.computer_substrate === "provider-vm") return "my-cloud";
  // gVisor sandboxes run on a server the owner connected unless their stored
  // launch binding is Hivra-managed; Proxmox rows are Hivra Cloud unless the
  // owner's own host holds them.
  if (subject.computer_substrate === "gvisor") return subject.deployment_mode === "hivra-managed" ? "hivra-cloud" : "my-server";
  return subject.deployment_mode === "self-managed" ? "my-server" : "hivra-cloud";
}

export const COMPUTER_PLACEMENT_LABEL: Record<ComputerPlacement, string> = {
  "hivra-cloud": "Hivra Cloud",
  "my-server": "My server",
  "my-cloud": "My cloud",
  digitalocean: "My cloud · DigitalOcean",
};

function formatAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

/** "1.5 CPU / 3 GB" from the reserved size, or null when the row has none. */
export function computerSizeLabel(subject: { cpu?: number | null; ram?: number | null }): string | null {
  const cpu = Number(subject.cpu), ram = Number(subject.ram);
  if (!Number.isFinite(cpu) || !Number.isFinite(ram) || cpu <= 0 || ram <= 0) return null;
  return `${formatAmount(cpu)} CPU / ${formatAmount(ram)} GB`;
}

/** Where an agent's computer runs and how big it is, for list cards. */
export interface AgentComputerPair {
  /** Fixed until attach exists: every agent has its own computer. */
  relation: "On its own computer";
  /** Null when the row carries no placement at all: nothing is guessed. */
  placement: string | null;
  size: string | null;
}

export function agentComputerPair(subject: ComputerPlacementSubject & { cpu?: number | null; ram?: number | null }): AgentComputerPair {
  const placed = Boolean(subject.deployment_mode || subject.computer_substrate);
  return {
    relation: "On its own computer",
    placement: placed ? COMPUTER_PLACEMENT_LABEL[computerPlacementFor(subject)] : null,
    size: computerSizeLabel(subject),
  };
}

/** "Hivra Cloud · 1.5 CPU / 3 GB", or whichever parts the row has. */
export function agentComputerPairDetail(pair: Pick<AgentComputerPair, "placement" | "size">): string {
  return [pair.placement, pair.size].filter(Boolean).join(" · ");
}

/**
 * The linked pair, told from the agent's side: "on its own computer (Hivra
 * Cloud · 1.5 CPU / 3 GB)". Every agent has its own computer until attach
 * exists, so the relation is fixed; placement and size come from the row.
 */
export function agentComputerPairLabel(subject: ComputerPlacementSubject & { cpu?: number | null; ram?: number | null }): string {
  const detail = agentComputerPairDetail(agentComputerPair(subject));
  return detail ? `on its own computer (${detail})` : "on its own computer";
}

// ── Launch Review ──────────────────────────────────────────────────────────

/** Surfaces the owner watches the agent through, in the order Review lists them. */
const WATCH_ORDER: readonly AgentSurfaceId[] = ["chat", "aeon", "terminal", "box", "files", "browser", "git"];

function listPhrase(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * The launch Review's "You can see its work in" row, built from the same
 * surfaces the agent page will show (ATT-15). `browser` is the owner's launch
 * choice for browser-capable agents: with it off the Browser tab only explains
 * how to turn it on, so Review doesn't offer it as a place to watch.
 */
export function agentLaunchWatchRow(
  subject: AgentSurfaceSubject & ComputerPlacementSubject,
  options: { browser: boolean },
): string {
  const def = catalogAgent(subject.type);
  const surfaces = agentSurfacesFor(subject);
  return listPhrase(WATCH_ORDER.filter((id) => surfaces.includes(id) && (id !== "browser" || options.browser))
    .map((id) => id === "browser" ? "Browser (view-only)" : agentSurfaceLabel(id, def)));
}

export function isSandboxComputer(subject: {
  type?: string | null;
  computerProfile?: string | null;
  computerSubstrate?: string | null;
  computer_profile?: string | null;
  computer_substrate?: string | null;
}): boolean {
  const substrate = subject.computerSubstrate ?? subject.computer_substrate;
  const profile = subject.computerProfile ?? subject.computer_profile;
  return substrate === "gvisor"
    || subject.type === "linux-terminal"
    || profile === "linux-terminal";
}

/**
 * The requested `?tab=` query value when the URL names a surface this resource
 * does not have and should be canonicalized to its landing view, or null when
 * the URL is valid or waiting on provisioning, stopped-host startup, or
 * attached-agent readiness.
 *
 * While a non-sandbox computer is provisioning, its workspace tabs (`files`,
 * `box`) are not exposed yet; rewriting them to `manage` during setup would
 * strand the page on Manage once the computer becomes running. Likewise, a
 * stopped non-sandbox computer keeps `?tab=chat` (attach state is only read
 * while running) and non-Windows workspace links (`?tab=files`, `?tab=box`,
 * `?tab=git`) intact so starting a stopped computer reopens the intended view.
 */
export function unavailableRequestedTab(params: {
  isComputer: boolean;
  type?: string | null;
  status: string | null | undefined;
  computerProfile?: string | null;
  computerSubstrate: string | null | undefined;
  requestedTab: string | null | undefined;
  availableTabs: readonly AgentSurfaceId[];
  attachedChecking?: boolean;
}): AgentSurfaceId | null {
  const { isComputer, type, status, computerProfile, computerSubstrate, requestedTab, availableTabs, attachedChecking } = params;
  if (!requestedTab || !(AGENT_SURFACE_IDS as readonly string[]).includes(requestedTab)) return null;
  const known = requestedTab as AgentSurfaceId;
  if (isComputer) {
    const sandbox = isSandboxComputer({ type, computerProfile, computerSubstrate });
    // Wait for provisioning to finish on non-sandbox computers so neither valid
    // workspace deep links (?tab=files, ?tab=box) nor stale links get rewritten
    // to the transient Manage fallback and stranded there once running.
    if (!sandbox && status === "provisioning") return null;
    if (!sandbox && status !== "running" && status !== "error") {
      // ?tab=chat waits while a non-sandbox computer is stopped (attach gate is
      // only read while running).
      if (known === "chat") return null;
      // Non-Windows workspace links wait while stopped so opening a stopped
      // headless computer from the sidebar doesn't strand on Manage after Start.
      if (computerProfile !== "windows" && (known === "files" || known === "box" || known === "git")) {
        return null;
      }
    }
    if (known === "chat" && !sandbox && status === "running" && attachedChecking) {
      return null;
    }
  }
  // ?tab=git is no tab but still a good link: it opens Files › Changes.
  const effective = known === "git" ? "files" : known;
  return availableTabs.includes(effective) ? null : known;
}

/**
 * The tab recorded in Recents for a resource view. While a non-sandbox
 * computer is provisioning or stopped, `shownTab` falls back to `"manage"`
 * transiently; keep an explicit non-Windows `"files"`/`"box"` choice in Recents
 * instead of overwriting it with `"manage"`, and skip recording stale/pending
 * tabs (including stopped attached `?tab=chat`) until settled.
 */
export function visitTabForResource(params: {
  isComputer: boolean;
  type?: string | null;
  status: string | null | undefined;
  computerProfile: string | null | undefined;
  computerSubstrate: string | null | undefined;
  tab: AgentSurfaceId;
  resolvedTab: AgentSurfaceId;
  attachedChecking?: boolean;
}): AgentSurfaceId | null {
  const { isComputer, type, status, computerProfile, computerSubstrate, tab, resolvedTab, attachedChecking } = params;
  const sandbox = isSandboxComputer({ type, computerProfile, computerSubstrate });
  if (isComputer && !sandbox && tab === "chat" && status === "running" && attachedChecking) {
    return null;
  }
  if (resolvedTab === "manage" && tab !== "manage") {
    if (isComputer && !sandbox && status !== "running" && status !== "error") {
      if (computerProfile !== "windows" && COMPUTER_WORKSPACE_SURFACES.includes(tab)) {
        return tab;
      }
      return null;
    }
    if (status === "provisioning") {
      return null;
    }
  }
  return resolvedTab;
}
