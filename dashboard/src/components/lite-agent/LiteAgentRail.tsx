"use client";

import Image from "next/image";
import {
  Clock,
  Cpu,
  Layers,
  MessageSquare,
  Palette,
  Plus,
  Send,
  X,
} from "lucide-react";

import type { Agent, DrawerTab, Me } from "./types";
import styles from "./LiteAgentApp.module.css";

export function LiteAgentRail({
  me,
  agent,
  agentInitial,
  railCollapsed,
  sending,
  sessionId,
  visibleSessions,
  deletingSessionId,
  enabledSchedulesCount,
  composioHasKey,
  composioAppsCount,
  connectedChannels,
  onlineTargetsCount,
  hasAnyComputer,
  onSelectAgent,
  onStartCreating,
  onNewChat,
  onSelectSession,
  onDeleteSession,
  onOpenDrawer,
  onToggleDrawer,
  onOpenComputeModal,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel,
}: {
  me: Me;
  agent: Agent;
  agentInitial: string;
  railCollapsed: boolean;
  sending: boolean;
  sessionId: string | null;
  visibleSessions: Array<{ id: string; title: string; updatedAt: string }>;
  deletingSessionId: string | null;
  enabledSchedulesCount: number;
  composioHasKey: boolean;
  composioAppsCount: number;
  connectedChannels: string[];
  onlineTargetsCount: number;
  hasAnyComputer: boolean;
  onSelectAgent: (id: string) => void;
  onStartCreating: () => void;
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onOpenDrawer: (tab: DrawerTab) => void;
  onToggleDrawer: (tab: DrawerTab) => void;
  onOpenComputeModal: () => void;
  onTouchStart?: (event: React.TouchEvent) => void;
  onTouchMove?: (event: React.TouchEvent) => void;
  onTouchEnd?: (event: React.TouchEvent) => void;
  onTouchCancel?: () => void;
}) {
  return (
    <aside
      id="lite-agent-rail"
      className={styles.rail}
      data-collapsed={railCollapsed ? "true" : "false"}
      aria-hidden={railCollapsed || undefined}
      inert={railCollapsed}
      aria-label="Personal agent navigation"
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      <button
        type="button"
        className={styles.agentEntry}
        aria-current="page"
        onClick={() => onOpenDrawer("agent")}
      >
        <span className={styles.agentEntryAvatar} aria-hidden="true">
          {agent.avatarUrl ? (
            <Image
              src={agent.avatarUrl}
              alt=""
              width={32}
              height={32}
              unoptimized
              className={styles.avatarImg}
            />
          ) : (
            agentInitial
          )}
        </span>
        <span className={styles.agentEntryMeta}>
          <strong>{agent.name}</strong>
          <small>Personal agent</small>
        </span>
      </button>

      <div className={styles.agentSwitcherRow}>
        {me.agents.length > 1 && (
          <select
            aria-label="Switch personal agent"
            className={styles.agentSelect}
            value={agent.id}
            disabled={sending}
            onChange={(e) => onSelectAgent(e.target.value)}
          >
            {me.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className={styles.railRowBtn}
          style={{ width: me.agents.length > 1 ? "auto" : "100%" }}
          onClick={onStartCreating}
        >
          <span className={styles.railRowLeft}>
            <Plus size={14} aria-hidden="true" />
            <span>New agent</span>
          </span>
          <span className={styles.railRowMeta} aria-hidden="true">
            {me.agents.length}/{me.limits.maxAgents}
          </span>
        </button>
      </div>

      <div className={styles.sessionList}>
        <span className={styles.railSectionLabel}>Chats</span>
        <button type="button" className={styles.railRowBtn} disabled={sending} onClick={onNewChat}>
          <span className={styles.railRowLeft}>
            <Plus size={14} aria-hidden="true" />
            <span className={styles.railRowTitle}>New chat</span>
          </span>
        </button>
        {visibleSessions.map((session) => (
          <div key={session.id} className={styles.sessionItemRow}>
            <button
              type="button"
              className={styles.railRowBtn}
              disabled={sending}
              data-active={session.id === sessionId ? "true" : "false"}
              onClick={() => onSelectSession(session.id)}
            >
              <span className={styles.railRowLeft}>
                <MessageSquare size={13} aria-hidden="true" />
                <span className={styles.railRowTitle}>{session.title}</span>
              </span>
            </button>
            {visibleSessions.length > 1 && (
              <button
                type="button"
                className={styles.sessionDeleteBtn}
                aria-label={`Delete chat ${session.title}`}
                title="Delete chat"
                disabled={sending || deletingSessionId === session.id}
                onClick={() => onDeleteSession(session.id)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
      </div>

      <div className={styles.railFooter}>
        <button type="button" className={styles.railRowBtn} onClick={() => onToggleDrawer("checkins")}>
          <span className={styles.railRowLeft}>
            <Clock size={14} aria-hidden="true" />
            <span className={styles.railRowTitle}>Check-ins</span>
          </span>
          <span className={styles.railRowMeta} aria-hidden="true">{enabledSchedulesCount}</span>
        </button>
        <button type="button" className={styles.railRowBtn} onClick={() => onToggleDrawer("apps")}>
          <span className={styles.railRowLeft}>
            <Layers size={14} aria-hidden="true" />
            <span className={styles.railRowTitle}>Apps</span>
          </span>
          <span className={styles.railRowMeta} aria-hidden="true">
            {composioHasKey ? (composioAppsCount > 0 ? `${composioAppsCount}` : "On") : ""}
          </span>
        </button>
        <button type="button" className={styles.railRowBtn} onClick={() => onToggleDrawer("channels")}>
          <span className={styles.railRowLeft}>
            <Send size={14} aria-hidden="true" />
            <span className={styles.railRowTitle}>Connect</span>
          </span>
          <span className={styles.railRowMeta} aria-hidden="true">
            {connectedChannels.length > 0
              ? connectedChannels[0]
              : onlineTargetsCount > 0
                ? `${onlineTargetsCount} ready`
                : ""}
          </span>
        </button>
        <button type="button" className={styles.railRowBtn} onClick={() => onOpenDrawer("agent")}>
          <span className={styles.railRowLeft}>
            <Palette size={14} aria-hidden="true" />
            <span className={styles.railRowTitle}>Name and bubbles</span>
          </span>
        </button>
        {!hasAnyComputer && (
          <button type="button" className={styles.railRowBtn} onClick={onOpenComputeModal}>
            <span className={styles.railRowLeft}>
              <Cpu size={14} aria-hidden="true" />
              <span className={styles.railRowTitle}>Give it a computer</span>
            </span>
          </button>
        )}
      </div>
    </aside>
  );
}
