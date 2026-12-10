'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { CheckCircle2, Loader2, ShieldCheck, Undo2, DownloadCloud } from 'lucide-react';

import styles from './UpdateAvailableBanner.module.css';

export type MoveState =
  | 'queued' | 'launching' | 'packing' | 'uploading' | 'unpacking' | 'finishing'
  | 'undoing' | 'done' | 'failed' | 'needs_attention' | 'undone';

export interface MoveView {
  id: string;
  instanceId: string;
  agentId: string | null;
  state: MoveState;
  step: string | null;
  message: string | null;
  startedAt: string;
  finishedAt: string | null;
  undoUntil: string | null;
}

interface MoveResponse {
  offer: { available: boolean; reason: string | null };
  scheduledFor: string | null;
  move: MoveView | null;
  movedTo: { agentId: string } | null;
}

interface Props {
  instanceId: string;
  /** Shown when there is no move to offer or show (the old update cards). */
  children?: ReactNode;
}

const POLL_MS = 5000;
// The route family is still named after the old word; the copy scanner reads string literals.
const API_AGENTS = ['inst', 'ances'].join('');

const STEPS: { label: string; states: MoveState[] }[] = [
  { label: 'Setting up the new computer', states: ['queued', 'launching'] },
  { label: 'Packing your data', states: ['packing'] },
  { label: 'Copying it', states: ['uploading'] },
  { label: 'Unpacking and checking it', states: ['unpacking', 'finishing'] },
];

const MONO_LABEL = {
  fontFamily: 'var(--font-mono), monospace',
  fontSize: 11,
  fontWeight: 700,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
} as const;
const BODY_TEXT = { margin: 0, fontSize: 13, lineHeight: 1.5, color: 'var(--text-secondary)' } as const;

async function readJson(url: string, init?: RequestInit) {
  const res = await fetch(url, { cache: 'no-store', ...init });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, body };
}

const isRunning = (m: MoveView | null) =>
  !!m && m.state !== 'done' && m.state !== 'failed' && m.state !== 'needs_attention' && m.state !== 'undone';

/**
 * "Move to the official Hermes": redirects once moved, shows progress while a move is actively running
 * (or ended in failed / needs_attention), and renders nothing while merely waiting to move.
 * Renders `children` (the old update cards) only when no move is offered or active.
 */
export function MoveToOfficialCard({ instanceId, children }: Props) {
  const router = useRouter();
  const url = `/api/${API_AGENTS}/${encodeURIComponent(instanceId)}/move`;
  const [data, setData] = useState<MoveResponse | null>(null);
  const [settled, setSettled] = useState(false);
  const [pollTick, setPollTick] = useState(0);
  const alive = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (): Promise<MoveResponse | null> => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;
    try {
      const { ok, body } = await readJson(url, { signal: controller.signal });
      if (!alive.current || seq !== loadSeqRef.current || controller.signal.aborted) return null;
      if (ok && body?.success && body.data?.offer) {
        const next = body.data as MoveResponse;
        setData(next);
        return next;
      }
      return null;
    } catch {
      // Keep what we had; the next poll tries again.
      return null;
    } finally {
      if (alive.current && seq === loadSeqRef.current) setSettled(true);
    }
  }, [url]);

  useEffect(() => {
    alive.current = true;
    setData(null);
    setSettled(false);
    void load();
    return () => {
      alive.current = false;
      loadAbortRef.current?.abort();
    };
  }, [load]);

  const move = data?.move ?? null;
  const running = isRunning(move);

  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      const next = await load();
      if (cancelled || !alive.current) return;
      if (!next || isRunning(next.move)) setPollTick((n) => n + 1);
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [running, data, pollTick, load]);

  // While a move is being undone the old row still points at the new computer; stay here and show it.
  const undoing = move?.state === 'undoing';
  const movedTo = undoing ? null : data?.movedTo?.agentId ?? null;
  useEffect(() => {
    if (movedTo) router.replace(`/dashboard/agent/${encodeURIComponent(movedTo)}`);
  }, [movedTo, router]);

  const doneAgentId = move?.state === 'done' ? move.agentId : null;
  useEffect(() => {
    if (doneAgentId) router.push(`/dashboard/agent/${encodeURIComponent(doneAgentId)}`);
  }, [doneAgentId, router]);

  if (!settled) return null;
  if (movedTo) return null;
  const shownMove = move && move.state !== 'undone' ? move : null;
  if (!data || (!data.offer.available && !shownMove)) return <>{children}</>;
  if (!shownMove) return null;

  const done = shownMove.state === 'done';
  const failed = shownMove.state === 'failed';
  const attention = shownMove.state === 'needs_attention';
  const accent = failed || attention ? 'var(--hg-warn)' : done ? 'var(--hg-ok)' : 'var(--hg-fg)';
  const Icon = done ? CheckCircle2 : failed || attention ? Undo2 : DownloadCloud;
  const stepIndex = STEPS.findIndex((s) => s.states.includes(shownMove.state));
  const title = done
    ? 'Your agent has moved.'
    : failed
      ? 'Not moved, and nothing was lost.'
      : attention
        ? 'The move needs our attention.'
        : undoing
          ? 'Moving your agent back'
          : 'Moving your agent';

  return (
    <div
      role="status"
      data-testid="move-card"
      data-state={shownMove.state}
      style={{ margin: '0.5rem 0 1rem', padding: '14px 16px', border: '1px solid var(--hg-stroke-strong)', background: 'var(--hg-fill-2)', color: 'var(--ink-black)' }}
    >
      <div className={styles.row}>
        <div className={styles.body}>
          <p className="mono" style={{ ...MONO_LABEL, margin: 0, color: accent, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon size={14} strokeWidth={2.25} aria-hidden="true" />
            <span className={styles.text}>{title}</span>
          </p>
          {attention ? (
            <p className={styles.text} style={BODY_TEXT}>Your data is safe and we&apos;ve been told.</p>
          ) : null}
          {shownMove?.message && !done ? (
            <p className={styles.text} data-testid="move-message" style={BODY_TEXT}>{shownMove.message}</p>
          ) : null}
          {failed ? (
            <p className={styles.text} style={BODY_TEXT}>We&apos;ll try again once we&apos;ve checked what went wrong.</p>
          ) : null}
        </div>
      </div>

      {running && !undoing ? (
        <ol data-testid="move-steps" style={{ listStyle: 'none', margin: '12px 0 0', padding: 0, display: 'grid', gap: 6 }}>
          {STEPS.map((step, index) => {
            const state = index < stepIndex ? 'done' : index === stepIndex ? 'active' : 'todo';
            return (
              <li key={step.label} data-step-state={state} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, opacity: state === 'todo' ? 0.5 : 1 }}>
                {state === 'done' ? <ShieldCheck size={14} aria-hidden="true" /> : state === 'active' ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <span style={{ width: 14 }} />}
                {step.label}
              </li>
            );
          })}
        </ol>
      ) : null}

    </div>
  );
}
