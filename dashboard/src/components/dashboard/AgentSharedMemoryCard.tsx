"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";

import type {
  SharedMemoryPortPromptResult,
  SharedMemoryStateView,
} from "./SharedMemorySettingsPanel";
import styles from "./SharedMemorySettingsPanel.module.css";

export interface AgentSharedMemoryCardProps {
  agentId: string;
  agentName?: string;
  agentType?: string;
  /** When true, wait until the user expands Shared Memory before fetching account state. */
  lazy?: boolean;
}

export function AgentSharedMemoryCard({
  agentId,
  agentName,
  agentType,
  lazy = false,
}: AgentSharedMemoryCardProps) {
  const [expanded, setExpanded] = useState(!lazy);
  const [state, setState] = useState<SharedMemoryStateView | null>(null);
  const [loading, setLoading] = useState(!lazy);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [portPrompt, setPortPrompt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const loadState = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/account/shared-memory", { cache: "no-store" });
      const payload = await res.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: SharedMemoryStateView;
      } | null;
      if (!mountedRef.current) return;
      if (res.ok && payload?.success && payload.data) {
        setState(payload.data);
      } else {
        setError(payload?.error || "Could not refresh Shared Memory status.");
      }
    } catch {
      if (mountedRef.current) setError("Could not refresh Shared Memory status.");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!expanded) return;
    void loadState();
  }, [expanded, loadState]);

  if (!expanded) {
    return (
      <section
        className={`${styles.section} ${styles.compactCard}`}
        data-testid="agent-shared-memory-card"
        aria-labelledby="agent-shared-memory-heading"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Shared Memory</span>
            <h3 id="agent-shared-memory-heading" className={styles.heading}>
              Cross-agent memory &amp; self-port prompt
            </h3>
          </div>
          <button
            type="button"
            className={`${styles.secondaryButton} ${styles.smallButton}`}
            onClick={() => setExpanded(true)}
          >
            Manage Shared Memory
          </button>
        </div>
      </section>
    );
  }

  if (!state) {
    if (loading || !error) return null;
    return (
      <section className={`${styles.section} ${styles.compactCard}`} data-testid="agent-shared-memory-card">
        <div className={styles.bannerError} role="alert">{error}</div>
        <button type="button" className={`${styles.secondaryButton} ${styles.smallButton}`} onClick={() => void loadState()}>Retry</button>
      </section>
    );
  }
  if (!state.enabled) return null;

  if (!state.optedIn) {
    return (
      <section
        className={`${styles.section} ${styles.compactCard}`}
        data-testid="agent-shared-memory-card"
        aria-labelledby="agent-shared-memory-heading"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <span className={styles.eyebrow}>Shared Memory</span>
            <h3 id="agent-shared-memory-heading" className={styles.heading}>
              Shared Memory not enabled yet
            </h3>
          </div>
          <span className={styles.badge}>Off</span>
        </div>
        <p className={styles.subcopy}>
          Enable Shared Memory in Settings so this agent can share durable notes and handoffs with
          your other agents.
        </p>
        <div className={styles.actionsRow}>
          <Link href="/dashboard/settings/memory" className={`${styles.primaryButton} ${styles.smallButton}`}>
            Enable in Settings
          </Link>
        </div>
      </section>
    );
  }

  const existingAgent = (state.existingAgents ?? []).find((item) => item.id === agentId);
  const principal = (state.principals ?? []).find(
    (item) =>
      (existingAgent?.principalId && item.principalId === existingAgent.principalId)
      || item.agentIdentityId === agentId,
  );
  const principalId = existingAgent?.principalId ?? principal?.principalId ?? null;
  const principalState = existingAgent?.principalState ?? principal?.state ?? null;

  const isSuspended = principalState === "suspended";
  const isConnected =
    principalState === "joined"
    || (Boolean(existingAgent?.connected) && !isSuspended && principalState !== "left");

  const statusLabel = isConnected
    ? "Connected"
    : isSuspended
      ? "Suspended"
      : "Not connected";

  const statusBadgeClass = isConnected
    ? styles.badgeActive
    : isSuspended
      ? styles.badgePaused
      : "";

  const handleConnect = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction("connect");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/account/shared-memory/backfill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "connect_agents", agentId }),
      });
      const payload = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!res.ok || !payload?.success) {
        setError(payload?.error || "Could not connect agent to Shared Memory.");
        return;
      }
      setNotice("Agent connected to Shared Memory.");
      await loadState();
    } catch {
      setError("Could not connect agent to Shared Memory.");
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handlePrincipalState = async (nextState: "suspended" | "joined" | "left") => {
    if (!principalId || busyRef.current) return;
    busyRef.current = true;
    setBusyAction(`principal-${nextState}`);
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
        setError(payload?.error || "Could not update Shared Memory access.");
        return;
      }
      setNotice(
        nextState === "left"
          ? "Agent access revoked."
          : nextState === "suspended"
            ? "Agent access suspended."
            : "Agent access resumed.",
      );
      await loadState();
    } catch {
      setError("Could not update Shared Memory access.");
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handleCopySelfPortPrompt = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction("port-prompt");
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = {
        mode: isConnected ? "port_memory_only" : "connect_and_port",
        agentId,
      };
      if (agentName) body.agentName = agentName;
      if (agentType) body.runtime = agentType;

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
        setError(payload?.error || "Could not generate self-port prompt.");
        return;
      }
      setPortPrompt(payload.data.prompt);
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        setError("Self-port prompt generated, but clipboard access is unavailable in this browser context.");
        return;
      }
      await navigator.clipboard.writeText(payload.data.prompt);
      setCopied(true);
      setNotice("Self-port prompt copied to clipboard.");
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Could not copy self-port prompt.");
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  return (
    <section
      className={`${styles.section} ${styles.compactCard}`}
      data-testid="agent-shared-memory-card"
      aria-labelledby="agent-shared-memory-heading"
    >
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <span className={styles.eyebrow}>Shared Memory</span>
          <h3 id="agent-shared-memory-heading" className={styles.heading}>
            {statusLabel}
          </h3>
        </div>
        <span className={`${styles.badge} ${statusBadgeClass}`}>{statusLabel}</span>
      </div>

      {error ? <div className={styles.bannerError} role="alert">{error}</div> : null}
      {notice ? <div className={styles.bannerInfo} role="status">{notice}</div> : null}

      <div className={styles.actionsRow}>
        {!isConnected && !isSuspended ? (
          <button
            type="button"
            className={`${styles.primaryButton} ${styles.smallButton}`}
            disabled={busyAction !== null}
            onClick={() => void handleConnect()}
          >
            {busyAction === "connect" ? "Connecting…" : "Connect Agent"}
          </button>
        ) : null}

        {isConnected && principalId ? (
          <button
            type="button"
            className={`${styles.secondaryButton} ${styles.smallButton}`}
            disabled={busyAction !== null}
            onClick={() => void handlePrincipalState("suspended")}
          >
            {busyAction === "principal-suspended" ? "Suspending…" : "Suspend"}
          </button>
        ) : null}

        {isSuspended && principalId ? (
          <button
            type="button"
            className={`${styles.secondaryButton} ${styles.smallButton}`}
            disabled={busyAction !== null}
            onClick={() => void handlePrincipalState("joined")}
          >
            {busyAction === "principal-joined" ? "Resuming…" : "Resume"}
          </button>
        ) : null}

        {(isConnected || isSuspended) && principalId ? (
          <button
            type="button"
            className={`${styles.dangerButton} ${styles.smallButton}`}
            disabled={busyAction !== null}
            onClick={() => void handlePrincipalState("left")}
          >
            {busyAction === "principal-left" ? "Revoking…" : "Revoke"}
          </button>
        ) : null}

        <button
          type="button"
          className={`${styles.secondaryButton} ${styles.smallButton}`}
          disabled={busyAction !== null}
          onClick={() => void handleCopySelfPortPrompt()}
        >
          {busyAction === "port-prompt"
            ? "Generating…"
            : copied
              ? "Copied!"
              : "Copy Self-Port Prompt"}
        </button>

        <Link href="/dashboard/settings/memory" className={`${styles.linkButton} ${styles.smallButton}`}>
          Manage Shared Memory
        </Link>
      </div>

      {portPrompt ? (
        <div className={styles.codeCard} data-testid="agent-port-prompt-preview">
          <div className={styles.codeCardHeader}>
            <span className={styles.fieldLabel}>Self-Port Prompt</span>
          </div>
          <pre className={styles.codeBlock}>{portPrompt}</pre>
        </div>
      ) : null}
    </section>
  );
}
