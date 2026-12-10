"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  ChevronDown,
  Monitor,
  RefreshCw,
  Search,
  ServerCog,
  Wrench,
} from "lucide-react";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";

import { pollWhenVisible } from "@/lib/poll-when-visible";
import { listAgentsResult, type HivraAgent } from "@/lib/hivra/agent-api";
import {
  isRunningState,
  unifiedStateLabel,
  unifyAll,
  type UnifiedAgent,
  type HermesInstanceLite,
} from "@/lib/hivra/unified-agent";
import { getAgent as catalogAgent } from "@/lib/hivra/agent-catalog";
import type { AgentSoftwareBadge, AgentSoftwareSummary } from "@/lib/hivra/agent-cli-status";
import styles from "../../agents/AgentsPage.module.css";

export type { HermesInstanceLite };

const TOOL_CAPABLE_TYPES = new Set(["claude-code", "codex"]);

/** Shared by the Agents and Computers inventories so their filters cannot drift. */
export type InventoryFilter = "all" | "running" | "starting" | "error" | "stopped";
export const INVENTORY_FILTERS: ReadonlyArray<readonly [InventoryFilter, string]> = [
  ["all", "All"],
  ["running", "Running"],
  ["starting", "Starting"],
  ["error", "Needs attention"],
  ["stopped", "Stopped"],
];

export function matchesInventoryFilter(
  state: UnifiedAgent["state"],
  filter: InventoryFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "starting")
    return state === "provisioning" || state === "updating";
  // An agent asleep or waking up is still a running agent.
  if (filter === "running") return isRunningState(state);
  return state === filter;
}

function appendHivraQuery(path: string, hivraQuery: string) {
  if (!hivraQuery) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${hivraQuery.replace(/^\?/, "")}`;
}

export function HivraAgentsPanel({
  hivraQuery = "",
  hermesInstances = [],
  hermesLoading = false,
  hermesError = null,
  onOpenInstance,
  onOpenConsole,
  onCounts,
  onRetryHermes,
}: {
  hivraQuery?: string;
  hermesInstances?: HermesInstanceLite[];
  hermesLoading?: boolean;
  hermesError?: string | null;
  onOpenInstance?: (id: string) => void;
  onOpenConsole?: (id: string) => void;
  onCounts?: (c: { running: number; total: number }) => void;
  onRetryHermes?: () => void;
}) {
  const router = useRouter();
  const [agents, setAgents] = useState<HivraAgent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<InventoryFilter>("all");
  const [openActions, setOpenActions] = useState<string | null>(null);
  const setRowActionsOpen = useCallback(
    (uid: string, open: boolean) =>
      setOpenActions((current) =>
        open ? uid : current === uid ? null : current,
      ),
    [],
  );

  // Read through a ref so an inline onCounts callback from a parent does not
  // change refresh's identity and refetch the inventory on every parent render.
  const onCountsRef = useRef(onCounts);
  useEffect(() => {
    onCountsRef.current = onCounts;
  }, [onCounts]);

  const refreshSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const refresh = useCallback(async (force = false) => {
    const seq = ++refreshSeqRef.current;
    setRefreshing(true);
    try {
      const result = await listAgentsResult(force ? { force: true } : undefined);
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      if (!result.error) {
        const resources = result.agents.filter(
          (agent) =>
            agent.status !== "deleted" &&
            catalogAgent(agent.type)?.resourceKind !== "computer",
        );
        setAgents(resources);
        onCountsRef.current?.({
          running: resources.filter((agent) => agent.status === "running").length,
          total: resources.length,
        });
      }
      setLoadError(result.error);
      setLoaded(true);
    } finally {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Owns the initial async inventory request and visibility-aware refresh interval.
    void refresh(false);
    const interval = window.setInterval(
      pollWhenVisible(() => void refresh(true)),
      15_000,
    );
    return () => {
      mountedRef.current = false;
      window.clearInterval(interval);
    };
  }, [refresh]);

  const prefetchedRef = useRef(new Set<string>());
  const prefetch = useCallback(
    (path: string) => {
      const href = appendHivraQuery(path, hivraQuery);
      if (prefetchedRef.current.has(href)) return;
      prefetchedRef.current.add(href);
      router.prefetch?.(href);
    },
    [router, hivraQuery],
  );
  const go = useCallback(
    (path: string) => router.push(appendHivraQuery(path, hivraQuery)),
    [router, hivraQuery],
  );
  const inventory = useMemo(
    () => unifyAll(hermesInstances, agents),
    [hermesInstances, agents],
  );
  const visible = useMemo(
    () =>
      inventory.filter(
        (agent) =>
          matchesInventoryFilter(agent.state, filter) &&
          `${agent.name} ${agent.typeLabel} ${agent.model || ""}`
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
      ),
    [inventory, filter, query],
  );
  const loading = !loaded || hermesLoading;
  const incomplete = Boolean(loadError || hermesError);

  return (
    <section className={styles.inventory} aria-label="Your agents">
      <div className={styles.inventoryHeading}>
        <h2>
          Your agents{" "}
          <span>
            {(loading || incomplete) && inventory.length === 0
              ? ""
              : inventory.length}
          </span>
        </h2>
        <button
          type="button"
          className={styles.textButton}
          disabled={refreshing || hermesLoading}
          onClick={() => {
            void refresh(true);
            onRetryHermes?.();
          }}
          aria-label="Refresh agents"
        >
          <RefreshCw
            size={14}
            className={refreshing ? styles.spin : undefined}
            aria-hidden
          />
          Refresh
        </button>
      </div>
      <div className={styles.toolbar}>
        <label className={styles.search}>
          <Search size={15} aria-hidden />
          <input
            type="search"
            aria-label="Search agents"
            placeholder="Find an agent…"
            enterKeyHint="search"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className={styles.filters} aria-label="Filter agents">
          {INVENTORY_FILTERS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {incomplete ? (
        <div className={styles.loadError} role="alert">
          <AlertTriangle size={16} aria-hidden />
          <span>
            <strong>Some agents could not be refreshed.</strong>
            <span>{loadError || hermesError}</span>
            {inventory.length > 0 ? (
              <small>
                Showing available inventory. Some details may be out of date.
              </small>
            ) : null}
          </span>
          <button
            type="button"
            className={styles.textButton}
            onClick={() => {
              void refresh();
              onRetryHermes?.();
            }}
          >
            Retry
          </button>
        </div>
      ) : null}
      {loading ? (
        <div className={styles.loading} role="status">
          <span aria-hidden="true" style={{ display: "inline-flex", flexShrink: 0 }}><ThinkingOrb state="searching" size={20} /></span>
          Loading agents…
        </div>
      ) : null}
      <div className={styles.agentList}>
        {visible.map((agent) => {
          const targetPath =
            agent.kind === "hermes"
              ? `/dashboard/instances/${encodeURIComponent(agent.id)}`
              : `/dashboard/agent/${encodeURIComponent(agent.id)}`;
          return (
          <AgentRow
            key={agent.uid}
            agent={agent}
            actionsOpen={openActions === agent.uid}
            onActionsOpenChange={setRowActionsOpen}
            onPrefetch={() => prefetch(targetPath)}
            onOpen={() =>
              agent.kind === "hermes" && onOpenInstance
                ? onOpenInstance(agent.id)
                : go(targetPath)
            }
            onConsole={
              agent.kind === "hermes" && onOpenConsole
                ? () => onOpenConsole(agent.id)
                : undefined
            }
            onTools={
              agent.kind === "hivra" &&
              isRunningState(agent.state) &&
              TOOL_CAPABLE_TYPES.has(agent.agentType || "")
                ? () =>
                    go(
                      `/dashboard/agent/${encodeURIComponent(agent.id)}?tab=manage&section=model&tools=1`,
                    )
                : undefined
            }
          />
          );
        })}
      </div>
      {!loading && !incomplete && inventory.length === 0 ? (
        <div className={styles.empty}>
          <Bot size={25} aria-hidden />
          <h3>No agents yet</h3>
          <p>Choose Launch to give your first agent a computer.</p>
        </div>
      ) : null}
      {!loading && inventory.length > 0 && visible.length === 0 ? (
        <div className={styles.empty}>
          <h3>No matching agents</h3>
          <p>Try another name or clear your filters.</p>
          <button
            type="button"
            className={styles.textButton}
            onClick={() => {
              setQuery("");
              setFilter("all");
            }}
          >
            Clear search and filters
          </button>
        </div>
      ) : null}
    </section>
  );
}

const SOFTWARE_TAG: Record<AgentSoftwareBadge, string> = {
  update_available: "Update available",
  updating: "Updating",
  update_failed: "Update didn't finish",
};

/** The tag's longer explanation. */
function softwareTitle(software: AgentSoftwareSummary, name: string): string {
  if (software.badge === "update_available") {
    return "An update is waiting for this agent. Open the agent, then Updates.";
  }
  if (software.badge === "updating") return `${name} is being updated to its newest release.`;
  return `The last ${name} update didn't finish. Open the agent, then Updates.`;
}

function AgentRow({
  agent,
  actionsOpen,
  onActionsOpenChange,
  onPrefetch,
  onOpen,
  onConsole,
  onTools,
}: {
  agent: UnifiedAgent;
  actionsOpen: boolean;
  onActionsOpenChange: (uid: string, open: boolean) => void;
  onPrefetch?: () => void;
  onOpen: () => void;
  onConsole?: () => void;
  onTools?: () => void;
}) {
  const browserReady = useHermesBrowserReady(
    agent.kind === "hermes" ? agent.id : undefined,
  );
  const actionsRef = useRef<HTMLDetailsElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const statusLabel = unifiedStateLabel(agent.state);
  const pair = agent.computerPair ?? null;
  const software = agent.software?.badge ? agent.software : null;
  const softwareLabel = agent.software?.badge ? SOFTWARE_TAG[agent.software.badge] : null;
  const { uid } = agent;
  const setActionsOpen = useCallback(
    (open: boolean) => onActionsOpenChange(uid, open),
    [onActionsOpenChange, uid],
  );

  // One menu at a time; an outside click or Escape closes it so menus never
  // stack over later rows. A click, not pointerdown: a touch scroll that
  // starts outside the menu keeps it open.
  useEffect(() => {
    if (!actionsOpen) return;
    // A menu opened near the fixed bottom navigation would sit under it.
    menuRef.current?.scrollIntoView?.({ block: "nearest" });
    const onClick = (event: MouseEvent) => {
      if (!actionsRef.current?.contains(event.target as Node))
        setActionsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const menu = actionsRef.current;
      // Return focus to the menu's summary only when focus was in the menu;
      // Escape from the search field or a dialog leaves focus where it is.
      const focusInMenu = Boolean(menu?.contains(document.activeElement));
      setActionsOpen(false);
      if (focusInMenu) menu?.querySelector("summary")?.focus();
    };
    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [actionsOpen, setActionsOpen]);

  const runAction = (action: () => void) => () => {
    setActionsOpen(false);
    action();
  };

  const destinationLabel =
    agent.resourceKind === "computer"
      ? "Open computer"
      : agent.surfaceKind === "dashboard"
        ? "Open dashboard"
        : "Open chat";

  return (
    <article className={styles.agentRow}>
      <button
        type="button"
        className={styles.agentPrimary}
        title={destinationLabel}
        onMouseEnter={onPrefetch}
        onFocus={onPrefetch}
        onClick={onOpen}
        aria-label={`Open ${agent.name}, ${[agent.typeLabel, pair?.relation.toLowerCase(), pair?.placement, pair?.size, statusLabel, softwareLabel].filter(Boolean).join(", ")}`}
      >
        <span className={styles.agentIcon} aria-hidden>
          <Bot size={17} />
        </span>
        <span className={styles.agentIdentity}>
          <strong>{agent.name}</strong>
          <small>
            {agent.typeLabel}
            {agent.model ? ` · ${agent.model}` : ""}
            {pair ? <span data-testid="agent-computer-pair"> · {[pair.relation, pair.placement].filter(Boolean).join(" · ")}</span> : null}
            <span aria-hidden="true"> · {destinationLabel}</span>
          </small>
          {software && softwareLabel ? (
            <span className={styles.agentSoftware} data-badge={software.badge} data-testid="agent-software-tag" title={softwareTitle(software, agent.typeLabel)}>
              {softwareLabel}
            </span>
          ) : null}
        </span>
        <span className={styles.agentResources}>
          {pair?.size ?? (typeof agent.cpu === "number"
            ? `${agent.cpu} CPU / ${agent.ram} GB`
            : "")}
        </span>
        <span className={styles.agentStatus} data-state={agent.state}>
          <span aria-hidden />
          {statusLabel}
        </span>
        <ArrowUpRight size={16} className={styles.rowArrow} aria-hidden />
      </button>
      {browserReady || onTools || onConsole ? (
        <details ref={actionsRef} className={styles.rowActions} open={actionsOpen}>
          <summary
            aria-label={`More actions for ${agent.name}`}
            onClick={(event) => {
              event.preventDefault();
              setActionsOpen(!actionsOpen);
            }}
          >
            Actions
            <ChevronDown size={13} aria-hidden />
          </summary>
          <div ref={menuRef}>
            {browserReady ? (
              <HermesBrowserButton
                instanceId={agent.id}
                onOpened={() => setActionsOpen(false)}
              />
            ) : null}
            {onTools ? (
              <button type="button" onClick={runAction(onTools)}>
                <Wrench size={13} aria-hidden />
                Tools
              </button>
            ) : null}
            {onConsole ? (
              <button type="button" onClick={runAction(onConsole)}>
                <ServerCog size={13} aria-hidden />
                Console
              </button>
            ) : null}
          </div>
        </details>
      ) : null}
    </article>
  );
}

function useHermesBrowserReady(instanceId?: string): boolean {
  const [readyForId, setReadyForId] = useState<string | null>(null);
  useEffect(() => {
    if (!instanceId) return;
    let alive = true;
    fetch(`/api/instances/${encodeURIComponent(instanceId)}/browser-sessions`, { cache: "no-store" })
      .then((response) => { if (alive) setReadyForId(response.ok ? instanceId : null); })
      .catch(() => { if (alive) setReadyForId(null); });
    return () => { alive = false; };
  }, [instanceId]);
  return Boolean(instanceId && readyForId === instanceId);
}

function HermesBrowserButton({
  instanceId,
  onOpened,
}: {
  instanceId: string;
  onOpened: () => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        onOpened();
        window.open(
          `/api/instances/${encodeURIComponent(instanceId)}/browser-stream`,
          "_blank",
          "noopener,noreferrer",
        );
      }}
    >
      <Monitor size={13} aria-hidden />
      Browser
    </button>
  );
}
