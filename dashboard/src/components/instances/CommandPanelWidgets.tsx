'use client';

import type React from 'react';
import {
  CalendarDays,
  FileText,
  GitBranch,
  Hash,
  Inbox as InboxIcon,
  Layers,
  Loader2,
} from 'lucide-react';
import type { InstanceActivityDigest } from '@/lib/command-center/activity';

export function subscribeChannelsPref(notify: () => void) {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('storage', notify);
  return () => window.removeEventListener('storage', notify);
}

export function readChannelsPref(): '1' | '0' | null {
  try {
    const v = window.localStorage.getItem('hivra_cmdpanel_channels_open');
    return v === '1' || v === '0' ? v : null;
  } catch {
    return null;
  }
}

export const KICKER: React.CSSProperties = {
  fontFamily: 'var(--font-mono), monospace',
  fontSize: 10,
  textTransform: 'uppercase',
  letterSpacing: '0.16em',
  fontWeight: 700,
  color: 'var(--text-secondary)',
  opacity: 0.8,
};

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ display: 'grid', gap: 10, minWidth: 0 }}>
      <div className="mono cmdp-small" style={KICKER}>
        {title}
      </div>
      {children}
    </section>
  );
}

export function briefText(
  digest: InstanceActivityDigest | null,
  loading: boolean,
  agentName: string,
  workflowsVisible: boolean,
): string {
  if (loading) return `Catching up on what ${agentName} has been doing…`;
  if (!digest) return `${agentName}'s daily brief will appear here once there's activity to summarize.`;

  const sessionCount = digest.recentSessions.length;
  const attention = digest.attentionItems.length;

  if (digest.state === 'not_running') {
    return `${agentName} is stopped right now. Start the agent to pick up where you left off — your brief resumes as soon as it's running.`;
  }
  if (digest.state === 'unreachable') {
    return `${agentName} is ready for your next task. Send a message in the chat to get started.`;
  }
  if (attention > 0) {
    return `${agentName} needs you: ${digest.headline.toLowerCase()}. Clear that and it keeps moving.`;
  }
  if (digest.state === 'responding') {
    return `${agentName} is working right now${
      sessionCount ? ` across ${sessionCount} recent ${sessionCount === 1 ? 'session' : 'sessions'}` : ''
    }. Check back in a moment for the result.`;
  }
  if (sessionCount > 0) {
    const tail = workflowsVisible
      ? 'Pick one up below or kick off a new workflow.'
      : 'Send a message in the chat to pick up where you left off.';
    return `${agentName} has ${sessionCount} recent ${
      sessionCount === 1 ? 'session' : 'sessions'
    } and is waiting on your next message. ${tail}`;
  }
  return workflowsVisible
    ? `${agentName} is ready and waiting for your first task. Try a ready-to-run workflow below to see it in action.`
    : `${agentName} is ready and waiting for your first task. Send a message in the chat to get started.`;
}

export function QuickConnectRow({
  label,
  Icon,
  connected,
  partial,
  loading,
  onClick,
}: {
  label: string;
  Icon: React.ComponentType<{ size?: number }>;
  connected: boolean;
  partial: boolean;
  loading: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`command-panel-connect-${label}`}
      className="cmdp-row"
      style={{
        textAlign: 'left',
        border: '1px solid var(--etched-border)',
        background: connected ? 'color-mix(in srgb, var(--hg-ok) 5%, transparent)' : 'var(--hg-fill-1)',
        padding: '9px 11px',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        cursor: 'pointer',
        minWidth: 0,
      }}
    >
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 26,
          height: 26,
          border: '1px solid var(--etched-border)',
          color: 'var(--ink-black)',
          flexShrink: 0,
        }}
      >
        <Icon size={13} />
      </span>
      <span
        className="serif"
        style={{
          fontSize: 14,
          color: 'var(--ink-black)',
          flex: '1 1 auto',
          minWidth: 0,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {label}
      </span>
      {loading ? (
        <Loader2 size={12} style={{ animation: 'spin 1s linear infinite', opacity: 0.4, flexShrink: 0 }} />
      ) : connected ? (
        <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--hg-ok)', flexShrink: 0 }} />
      ) : (
        <span
          className="mono cmdp-small"
          style={{
            fontSize: 9,
            textTransform: 'uppercase',
            letterSpacing: '0.12em',
            fontWeight: 700,
            color: partial ? 'var(--hg-warn)' : 'var(--text-muted)',
            flexShrink: 0,
          }}
        >
          {partial ? 'Finish' : 'Connect'}
        </span>
      )}
    </button>
  );
}

export function AppPreviewStrip() {
  const PREVIEW_ICONS = [CalendarDays, InboxIcon, GitBranch, Hash, FileText, Layers];
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', opacity: 0.72 }}>
      {PREVIEW_ICONS.map((Icon, i) => (
        <span
          key={i}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 30,
            height: 30,
            border: '1px solid var(--etched-border)',
            color: 'var(--text-muted)',
            flexShrink: 0,
          }}
        >
          <Icon size={15} />
        </span>
      ))}
      <span className="mono cmdp-small" style={{ fontSize: 10, color: 'var(--text-muted)', letterSpacing: '0.04em' }}>
        + 1,400 apps
      </span>
    </div>
  );
}

export function StatusPill({ state }: { state: InstanceActivityDigest['state'] | null }) {
  let label: string;
  let color: string;
  if (state === null) {
    label = 'Connecting';
    color = 'var(--text-muted)';
  } else if (state === 'responding') {
    label = 'Active';
    color = 'var(--hg-ok)';
  } else if (state === 'not_running') {
    label = 'Asleep';
    color = '#71717a';
  } else {
    label = 'Ready';
    color = 'var(--ink-black)';
  }
  return (
    <span
      data-testid="command-panel-status-pill"
      className="mono cmdp-small"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        flexShrink: 0,
        border: '1px solid var(--etched-border)',
        padding: '3px 8px',
        fontSize: 9,
        fontWeight: 800,
        textTransform: 'uppercase',
        letterSpacing: '0.1em',
        color,
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, flexShrink: 0 }} />
      {label}
    </span>
  );
}
