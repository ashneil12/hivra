'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw, Trash2, X } from 'lucide-react';
import type { StoredWorkflow } from './WorkflowsPanel';

export function WorkflowUndoBanner({
  title,
  onUndo,
}: {
  title: string;
  onUndo: () => void;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="workflow-hide-undo"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        border: '1px solid var(--etched-border)',
        background: 'var(--hg-fill-2)',
        padding: '7px 10px',
        fontSize: 11.5,
        color: 'var(--text-secondary)',
      }}
    >
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        Hidden &quot;{title}&quot;
      </span>
      <button
        type="button"
        onClick={onUndo}
        data-testid="workflow-hide-undo-btn"
        className="mono cmdp-row cmdp-small"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          border: '1px solid var(--etched-border)',
          background: 'var(--hg-fill-1)',
          color: 'var(--ink-black)',
          fontSize: 9.5,
          textTransform: 'uppercase',
          letterSpacing: '0.08em',
          fontWeight: 800,
          padding: '4px 8px',
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        <RotateCcw size={11} aria-hidden="true" /> Undo
      </button>
    </div>
  );
}

export function HiddenWorkflowsDrawer({
  hidden,
  open,
  onToggle,
  onRestore,
  onDelete,
}: {
  hidden: StoredWorkflow[];
  open: boolean;
  onToggle: () => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div style={{ display: 'grid', gap: 6, minWidth: 0 }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        data-testid="workflow-hidden-toggle"
        className="mono cmdp-row cmdp-small"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          justifySelf: 'start',
          border: 'none',
          background: 'transparent',
          color: 'var(--text-muted)',
          fontSize: 10,
          textTransform: 'uppercase',
          letterSpacing: '0.1em',
          fontWeight: 700,
          padding: '4px 2px',
          cursor: 'pointer',
        }}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Hidden ({hidden.length})
      </button>

      {open ? (
        <div style={{ display: 'grid', gap: 6 }}>
          {hidden.map((wf) => (
            <HiddenWorkflowRow
              key={wf.id}
              wf={wf}
              onRestore={() => onRestore(wf.id)}
              onDelete={() => onDelete(wf.id)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function HiddenWorkflowRow({
  wf,
  onRestore,
  onDelete,
}: {
  wf: StoredWorkflow;
  onRestore: () => void;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const DANGER = 'var(--hg-bad)';

  return (
    <div
      data-testid={`workflow-hidden-row-${wf.id}`}
      style={{
        border: '1px solid var(--etched-border)',
        background: 'var(--hg-fill-1)',
        padding: '8px 10px',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        minWidth: 0,
      }}
    >
      <span
        className="mono"
        style={{
          fontSize: 11.5,
          fontWeight: 700,
          color: confirming ? DANGER : 'var(--text-secondary)',
          flex: '1 1 auto',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {confirming ? 'Delete permanently?' : wf.title}
      </span>

      {confirming ? (
        <>
          <button
            type="button"
            onClick={onDelete}
            aria-label={`Confirm permanent delete of ${wf.title}`}
            data-testid={`workflow-delete-confirm-${wf.id}`}
            className="mono cmdp-row cmdp-small"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              border: `1px solid ${DANGER}`,
              background: 'transparent',
              color: DANGER,
              fontSize: 9.5,
              textTransform: 'uppercase',
              letterSpacing: '0.08em',
              fontWeight: 800,
              padding: '5px 8px',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <Trash2 size={11} aria-hidden="true" /> Delete
          </button>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            aria-label="Cancel delete"
            data-testid={`workflow-delete-cancel-${wf.id}`}
            className="cmdp-icon-btn"
            style={{
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              color: 'var(--text-muted)',
              padding: 2,
              display: 'inline-flex',
              flexShrink: 0,
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={onRestore}
            aria-label={`Restore ${wf.title}`}
            data-testid={`workflow-restore-${wf.id}`}
            className="mono cmdp-row cmdp-small"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              border: '1px solid var(--etched-border)',
              background: 'transparent',
              color: 'var(--ink-black)',
              fontSize: 9.5,
              textTransform: 'uppercase',
              letterSpacing: '0.08em',
              fontWeight: 700,
              padding: '5px 8px',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <RotateCcw size={11} aria-hidden="true" /> Restore
          </button>
          <button
            type="button"
            onClick={() => setConfirming(true)}
            aria-label={`Delete ${wf.title} permanently`}
            title="Delete permanently"
            data-testid={`workflow-delete-${wf.id}`}
            className="cmdp-icon-btn"
            style={{
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              color: 'var(--text-muted)',
              padding: 2,
              display: 'inline-flex',
              flexShrink: 0,
            }}
          >
            <Trash2 size={12} aria-hidden="true" />
          </button>
        </>
      )}
    </div>
  );
}
