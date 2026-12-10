import { useState, useEffect, useCallback, useRef } from 'react';
import { pollWhenVisible } from '@/lib/poll-when-visible';
import { Loader2 } from 'lucide-react';

export default function LogsTab({ instanceId }: { instanceId: string }) {
  const [logs, setLogs] = useState<string>('');
  const [source, setSource] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeInstanceIdRef = useRef(instanceId);

  const fetchLogs = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setIsRefreshing(true);
    try {
      const res = await fetch(`/api/instances/${encodeURIComponent(instanceId)}/console/logs`, {
        signal: controller.signal,
      });
      const data = await res.json().catch(() => null);
      if (controller.signal.aborted || activeInstanceIdRef.current !== instanceId || reqSeqRef.current !== seq) return;
      if (res.ok && data?.success && data.data && typeof data.data === 'object') {
        setLogs(typeof data.data.logs === 'string' ? data.data.logs : '');
        setSource(typeof data.data.source === 'string' ? data.data.source : '');
        setPollError(null);
      } else {
        setPollError(data?.error ? `Error finding logs: ${data.error}` : 'Unable to load gateway logs.');
        setSource('error');
      }
    } catch {
      if (controller.signal.aborted || activeInstanceIdRef.current !== instanceId || reqSeqRef.current !== seq) return;
      setPollError('Unable to reach the gateway log stream. Retrying...');
      setSource('error');
    } finally {
      if (activeInstanceIdRef.current === instanceId && reqSeqRef.current === seq) {
        setLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [instanceId]);

  useEffect(() => {
    activeInstanceIdRef.current = instanceId;
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setLogs('');
    setSource('');
    setPollError(null);
    setLoading(true);
    void fetchLogs();
    const interval = setInterval(pollWhenVisible(fetchLogs), 10000);
    return () => {
      reqSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      clearInterval(interval);
    };
  }, [fetchLogs, instanceId]);

  return (
    <div className="interrogation-box" style={{ padding: '1rem', height: 'min(640px, calc(var(--workspace-viewport-height, 100dvh) - 200px))', minHeight: 320, display: 'flex', flexDirection: 'column', background: 'var(--ink-black)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingBottom: '1rem', borderBottom: '1px solid var(--overlay-bg)', marginBottom: '1rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div className="indicator-pulse" />
          <div style={{ display: 'grid', gap: 4 }}>
            <span className="mono" style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.15em', color: 'var(--bg-surface)', fontWeight: 700 }}>Gateway Output Stream</span>
            <span className="mono" style={{ fontSize: 11, letterSpacing: '0.08em', color: 'var(--bg-surface)', opacity: 0.58, textTransform: 'uppercase' }}>
              {source === 'docker-stdout'
                ? 'Source: container stdout fallback'
                : source === 'host-update-log'
                  ? 'Source: host update log'
                  : source === 'error'
                    ? 'Source: unavailable'
                    : source
                      ? `Source: ${source}`
                      : 'Source: resolving'}
            </span>
          </div>
        </div>
        {isRefreshing ? (
          <Loader2
            size={14}
            className="animate-spin"
            aria-hidden="true"
            data-testid="logs-refresh-spinner"
            style={{ color: 'var(--bg-surface)', opacity: 0.5 }}
          />
        ) : null}
      </div>
      {pollError ? (
        <div
          role="status"
          data-testid="logs-poll-error"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            padding: '8px 10px',
            marginBottom: '0.75rem',
            border: '1px solid rgba(245, 158, 11, 0.45)',
            background: 'rgba(245, 158, 11, 0.1)',
            color: '#fcd34d',
            fontFamily: 'var(--font-mono)',
            fontSize: 11,
          }}
        >
          <span style={{ overflowWrap: 'anywhere' }}>{pollError}</span>
          <button
            type="button"
            disabled={isRefreshing}
            onClick={() => void fetchLogs()}
            className="mono"
            style={{
              padding: '4px 10px',
              border: '1px solid rgba(245, 158, 11, 0.6)',
              background: 'transparent',
              color: '#fcd34d',
              fontSize: 10,
              fontWeight: 700,
              textTransform: 'uppercase',
              letterSpacing: '0.1em',
              cursor: isRefreshing ? 'not-allowed' : 'pointer',
              opacity: isRefreshing ? 0.6 : 1,
              flexShrink: 0,
            }}
          >
            {isRefreshing ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      ) : null}
      {loading && !logs ? (
        <div style={{ opacity: 0.3, color: 'var(--bg-surface)' }} className="mono">Connecting to gateway...</div>
      ) : logs || !pollError ? (
        <pre style={{ flex: 1, minHeight: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, fontFamily: 'var(--font-mono)', fontSize: 11, overflowY: 'auto', overscrollBehavior: 'contain', color: '#a1a1aa', lineHeight: 1.55 }}>
          {logs || 'No logs available.'}
        </pre>
      ) : null}
    </div>
  );
}
