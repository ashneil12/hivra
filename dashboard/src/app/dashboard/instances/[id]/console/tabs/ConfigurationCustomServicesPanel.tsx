'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';

import {
  buildHermesSetupPrompt,
  CUSTOM_SERVICE_PRESETS,
  stripTrailingSlashes,
  type CustomServicePreset,
  type CustomServiceStarter,
  type CustomServiceWorkspaceRoot,
  type PublicCustomService,
} from '@/lib/custom-services';
import styles from '../console.module.css';

type CustomServiceView = PublicCustomService & {
  endpointUrl: string | null;
};

type LiveProbeStatus = {
  listening: boolean;
  loopbackOnly?: boolean;
  logTail: string;
};

type RevealedToken = {
  serviceName: string;
  slug: string;
  token: string;
  endpointUrl: string | null;
  reason: 'created' | 'rotated';
};

type SnippetLang = 'curl' | 'swift' | 'js' | 'python';

const RAW_TEXT_INPUT_PROPS = {
  autoCapitalize: 'none',
  autoCorrect: 'off',
  spellCheck: false,
  autoComplete: 'off',
} as const;

function slugifyName(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  let start = 0, end = s.length;
  while (start < end && s.charCodeAt(start) === 45) start += 1;
  while (end > start && s.charCodeAt(end - 1) === 45) end -= 1;
  return s.slice(start, end).slice(0, 32);
}

function nextDefaultPort(services: readonly CustomServiceView[]): string {
  const used = new Set(services.map((s) => s.port));
  let candidate = 8100;
  while (used.has(candidate) && candidate < 65535) {
    candidate += 1;
  }
  return String(candidate);
}

function buildClientSnippet(
  lang: SnippetLang,
  endpointUrl: string,
  token: string,
): string {
  const healthUrl = `${endpointUrl}/health`;
  if (lang === 'swift') {
    return `var request = URLRequest(url: URL(string: "${healthUrl}")!)
request.setValue("Bearer ${token}", forHTTPHeaderField: "Authorization")
let (data, _) = try await URLSession.shared.data(for: request)
print(String(data: data, encoding: .utf8) ?? "")`;
  }
  if (lang === 'js') {
    return `const res = await fetch("${healthUrl}", {
  headers: { Authorization: "Bearer ${token}" },
});
console.log(await res.json());`;
  }
  if (lang === 'python') {
    return `import requests
res = requests.get("${healthUrl}", headers={"Authorization": "Bearer ${token}"})
print(res.json())`;
  }
  return `curl -H "Authorization: Bearer ${token}" ${healthUrl}`;
}

function ClientSnippetBox({
  endpointUrl,
  token,
  copyKeyPrefix,
  copiedKey,
  onCopy,
}: {
  endpointUrl: string;
  token: string;
  copyKeyPrefix: string;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  const [lang, setLang] = useState<SnippetLang>('curl');
  const snippet = buildClientSnippet(lang, endpointUrl, token);
  const copyKey = `${copyKeyPrefix}-${lang}`;
  const tabs: Array<{ id: SnippetLang; label: string }> = [
    { id: 'curl', label: 'cURL' },
    { id: 'swift', label: 'Swift (macOS)' },
    { id: 'js', label: 'JavaScript' },
    { id: 'python', label: 'Python' },
  ];

  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setLang(tab.id)}
              className="mono"
              style={{
                fontSize: 10.5,
                fontWeight: lang === tab.id ? 700 : 500,
                padding: '3px 8px',
                border: '1px solid var(--etched-border)',
                background: lang === tab.id ? 'var(--text-primary, #111)' : 'var(--bg-surface)',
                color: lang === tab.id ? 'var(--bg-surface, #fff)' : 'inherit',
                cursor: 'pointer',
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => onCopy(copyKey, snippet)}
          className="mono"
          style={{
            fontSize: 10.5,
            fontWeight: 700,
            padding: '3px 8px',
            border: '1px solid var(--etched-border)',
            background: 'var(--bg-surface)',
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
          }}
        >
          {copiedKey === copyKey ? <Check size={11} /> : <Copy size={11} />}
          {copiedKey === copyKey ? 'Copied' : 'Copy snippet'}
        </button>
      </div>
      <pre
        style={{
          margin: 0,
          padding: '0.6rem 0.75rem',
          fontSize: 11.5,
          background: 'var(--bg-surface)',
          border: '1px solid var(--etched-border)',
          overflowX: 'auto',
        }}
      >
        {snippet}
      </pre>
    </div>
  );
}

export function ConfigurationCustomServicesPanel({
  instanceId,
  workspaceRoot: initialWorkspaceRoot = '/workspace',
}: {
  instanceId: string;
  workspaceRoot?: CustomServiceWorkspaceRoot;
}) {
  const [workspaceRoot, setWorkspaceRoot] = useState<CustomServiceWorkspaceRoot>(initialWorkspaceRoot);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [eligible, setEligible] = useState(false);
  const [gatewayBaseUrl, setGatewayBaseUrl] = useState<string | null>(null);
  const [maxServices, setMaxServices] = useState(5);
  const [services, setServices] = useState<CustomServiceView[]>([]);
  const [liveStatus, setLiveStatus] = useState<Record<string, LiveProbeStatus>>({});
  const [probing, setProbing] = useState(false);

  const [showAddForm, setShowAddForm] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState<CustomServicePreset['id']>('python-sqlite');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [port, setPort] = useState('8100');
  const [startCommand, setStartCommand] = useState('python3 server.py');
  const [workingDir, setWorkingDir] = useState(`${initialWorkspaceRoot}/services/my-service`);
  const [workingDirTouched, setWorkingDirTouched] = useState(false);
  const [scaffoldStarter, setScaffoldStarter] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editSlug, setEditSlug] = useState('');
  const [editPort, setEditPort] = useState('');
  const [editStartCommand, setEditStartCommand] = useState('');
  const [editWorkingDir, setEditWorkingDir] = useState<string>(initialWorkspaceRoot);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    id: string;
    kind: 'rotate' | 'delete';
  } | null>(null);
  const [expandedConnectId, setExpandedConnectId] = useState<string | null>(null);

  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null);
  const [revealedToken, setRevealedToken] = useState<RevealedToken | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const mutatingRef = useRef(false); const mutating = submitting || busyId !== null;

  const applyPreset = useCallback(
    (presetId: CustomServicePreset['id'], slugOverride?: string, portOverride?: string) => {
      const preset = CUSTOM_SERVICE_PRESETS.find((p) => p.id === presetId) ?? CUSTOM_SERVICE_PRESETS[0];
      const effectiveSlug = slugOverride ?? slug;
      const effectivePort = Number(portOverride ?? port) || 8100;
      setSelectedPreset(preset.id);
      setStartCommand(preset.commandFor(effectivePort));
      setWorkingDir(preset.workingDirFor(effectiveSlug, workspaceRoot));
      setWorkingDirTouched(false);
      setScaffoldStarter(Boolean(preset.starter));
    },
    [port, slug, workspaceRoot],
  );

  const loadServices = useCallback(
    async (options?: { probe?: boolean; signal?: AbortSignal }) => {
      const wantProbe = options?.probe === true;
      if (wantProbe) {
        setProbing(true);
        setFeedback(null);
      } else {
        setLoadError(null);
      }
      try {
                const res = await fetch(`/api/instances/${encodeURIComponent(instanceId)}/custom-services${wantProbe ? '?probe=1' : ''}`, { cache: 'no-store', signal: options?.signal });
        const payload = await res.json().catch(() => null);
        if (!res.ok || !payload || payload.success !== true || !payload.data) {
          if (!options?.signal?.aborted) {
            const msg = payload?.error || 'Could not load custom services.';
            if (wantProbe) setFeedback({ tone: 'error', message: msg });
            else setLoadError(msg);
          }
          return;
        }
        const data = payload.data as Record<string, unknown>;
        if (!Array.isArray(data.services)) {
          return;
        }
        const nextServices = data.services as CustomServiceView[];
        setEligible(data.eligible === true);
        setGatewayBaseUrl(typeof data.gatewayBaseUrl === 'string' ? data.gatewayBaseUrl : null);
        if (data.workspaceRoot === '/home/bux' || data.workspaceRoot === '/workspace') {
          const nextRoot = data.workspaceRoot;
          setWorkspaceRoot(nextRoot);
          setWorkingDir((prev) =>
            !workingDirTouched && (prev.startsWith('/workspace/') || prev === '/workspace' || prev.startsWith('/home/bux/') || prev === '/home/bux')
              ? `${nextRoot}/services/${slug.trim().toLowerCase() || 'my-service'}`
              : prev,
          );
        }
        if (typeof data.maxServices === 'number') setMaxServices(data.maxServices);
        setServices(nextServices);
        setPort((prev) =>
          prev === '8100' && nextServices.some((s) => s.port === 8100)
            ? nextDefaultPort(nextServices)
            : prev,
        );
        setLoaded(true);
        if (data.liveStatus && typeof data.liveStatus === 'object') {
          setLiveStatus(data.liveStatus as Record<string, LiveProbeStatus>);
        }
        if (wantProbe && typeof data.probeError === 'string' && data.probeError) {
          setFeedback({ tone: 'error', message: data.probeError });
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (!options?.signal?.aborted) {
          if (wantProbe) {
            setFeedback({ tone: 'error', message: 'Network error while checking service status.' });
          } else {
            setLoadError('Network error while loading custom services.');
          }
        }
      } finally {
        if (!options?.signal?.aborted) {
          setLoading(false);
          if (wantProbe) setProbing(false);
        }
      }
    },
    [instanceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadServices({ signal: controller.signal });
    return () => controller.abort();
  }, [loadServices]);

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch {
      setFeedback({ tone: 'error', message: 'Clipboard copy was blocked by the browser.' });
    }
  }

  function resetAddForm(
    nextList: readonly CustomServiceView[] = services,
    presetId: CustomServicePreset['id'] = 'python-sqlite',
  ) {
    const nextPort = nextDefaultPort(nextList);
    setName('');
    setSlug('');
    setSlugTouched(false);
    setPort(nextPort);
    applyPreset(presetId, '', nextPort);
  }

  function openQuickStart(presetId: CustomServicePreset['id']) {
    resetAddForm(services, presetId);
    setShowAddForm(true);
    setFeedback(null);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (mutatingRef.current || mutating) return;
    mutatingRef.current = true; setSubmitting(true);
    setFeedback(null);
    const presetObj = CUSTOM_SERVICE_PRESETS.find((p) => p.id === selectedPreset);
    const chosenStarter: CustomServiceStarter | undefined =
      scaffoldStarter && presetObj?.starter ? presetObj.starter : undefined;

    try {
      const res = await fetch(`/api/instances/${encodeURIComponent(instanceId)}/custom-services`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          slug: slug.trim().toLowerCase(),
          port: Number(port),
          startCommand: startCommand.trim() || undefined,
          workingDir: workingDir.trim() || workspaceRoot,
          ...(chosenStarter ? { scaffoldStarter: chosenStarter } : {}),
        }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setFeedback({
          tone: 'error',
          message: payload?.error || 'Could not add custom service.',
        });
        return;
      }
      const created = payload.data.service as CustomServiceView;
      const nextList = [...services, created];
      setServices(nextList);
      setRevealedToken({
        serviceName: created.name,
        slug: created.slug,
        token: payload.data.authToken as string,
        endpointUrl: payload.data.endpointUrl as string | null,
        reason: 'created',
      });
      const starterNote =
        payload.data.starterScaffolded === 'created'
          ? ' Starter server created in your workspace.'
          : payload.data.starterScaffolded === 'skipped_existing'
            ? ' Existing server file kept untouched.'
            : '';
      setFeedback({
        tone: 'success',
        message: payload.data.supervisorUpgraded
          ? `${created.name} saved.${starterNote} Your computer is running a one-time ~1 min agent upgrade to supervise background services across restarts and updates.`
          : `${created.name} is live at /services/${created.slug}.${starterNote}`,
      });
      resetAddForm(nextList);
      setShowAddForm(false);
    } catch {
      setFeedback({ tone: 'error', message: 'Network error while adding custom service.' });
    } finally { mutatingRef.current = false; setSubmitting(false); }
  }

  function startEdit(svc: CustomServiceView) {
    setEditingId(svc.id);
    setEditName(svc.name);
    setEditSlug(svc.slug);
    setEditPort(String(svc.port));
    setEditStartCommand(svc.startCommand ?? '');
    setEditWorkingDir(svc.workingDir ?? workspaceRoot);
    setConfirmAction(null);
    setFeedback(null);
  }

  async function handleSaveEdit(e: React.FormEvent, svc: CustomServiceView) {
    e.preventDefault();
    if (mutatingRef.current || mutating) return;
    mutatingRef.current = true; setBusyId(svc.id);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/instances/${encodeURIComponent(instanceId)}/custom-services/${encodeURIComponent(svc.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: editName.trim(),
            slug: editSlug.trim().toLowerCase(),
            port: Number(editPort),
            startCommand: editStartCommand.trim() || null,
            workingDir: editWorkingDir.trim() || workspaceRoot,
          }),
        },
      );
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setFeedback({ tone: 'error', message: payload?.error || 'Failed to save changes.' });
        return;
      }
      const updated = payload.data.service as CustomServiceView;
      setServices((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setEditingId(null);
      setFeedback({
        tone: 'success',
        message: payload.data.supervisorUpgraded
          ? `Updated ${updated.name}. Your computer is running a one-time ~1 min agent upgrade to supervise background services.`
          : `Updated ${updated.name}. Your existing service token stays valid.`,
      });
    } catch {
      setFeedback({ tone: 'error', message: 'Network error while saving changes.' });
    } finally { mutatingRef.current = false; setBusyId(null); }
  }

  async function handleRestart(svc: CustomServiceView) {
    if (mutatingRef.current || mutating) return;
    mutatingRef.current = true; setBusyId(svc.id);
    setConfirmAction(null);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/instances/${encodeURIComponent(instanceId)}/custom-services/${encodeURIComponent(svc.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ restart: true }),
        },
      );
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setFeedback({ tone: 'error', message: payload?.error || 'Failed to restart service.' });
        return;
      }
      const updated = payload.data.service as CustomServiceView;
      setServices((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setFeedback({
        tone: 'success',
        message: `Restart requested for ${updated.name}. It will relaunch within ~10 seconds.`,
      });
    } catch {
      setFeedback({ tone: 'error', message: 'Network error while restarting service.' });
    } finally { mutatingRef.current = false; setBusyId(null); }
  }

  async function handleToggle(svc: CustomServiceView) {
    if (mutatingRef.current || mutating) return;
    mutatingRef.current = true; setBusyId(svc.id);
    setConfirmAction(null);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/instances/${encodeURIComponent(instanceId)}/custom-services/${encodeURIComponent(svc.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !svc.enabled }),
        },
      );
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setFeedback({ tone: 'error', message: payload?.error || 'Failed to update service.' });
        return;
      }
      const updated = payload.data.service as CustomServiceView;
      setServices((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setFeedback({
        tone: 'success',
        message: payload.data.supervisorUpgraded
          ? `${updated.name} enabled. Your computer is running a one-time ~1 min agent upgrade to supervise background services.`
          : updated.enabled
            ? `${updated.name} enabled.`
            : `${updated.name} paused.`,
      });
    } catch {
      setFeedback({ tone: 'error', message: 'Network error while updating service.' });
    } finally { mutatingRef.current = false; setBusyId(null); }
  }

  async function handleRotateToken(svc: CustomServiceView) {
    if (mutatingRef.current || mutating) return;
    mutatingRef.current = true; setBusyId(svc.id);
    setConfirmAction(null);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/instances/${encodeURIComponent(instanceId)}/custom-services/${encodeURIComponent(svc.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rotateToken: true }),
        },
      );
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setFeedback({ tone: 'error', message: payload?.error || 'Failed to rotate token.' });
        return;
      }
      const updated = payload.data.service as CustomServiceView;
      setServices((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setRevealedToken({
        serviceName: updated.name,
        slug: updated.slug,
        token: payload.data.authToken as string,
        endpointUrl: payload.data.endpointUrl as string | null,
        reason: 'rotated',
      });
      setFeedback({
        tone: 'success',
        message: `Rotated token for ${updated.name}. The previous token no longer works.`,
      });
    } catch {
      setFeedback({ tone: 'error', message: 'Network error while rotating token.' });
    } finally { mutatingRef.current = false; setBusyId(null); }
  }

  async function handleDelete(svc: CustomServiceView) {
    if (mutatingRef.current || mutating) return;
    mutatingRef.current = true; setBusyId(svc.id);
    setConfirmAction(null);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/instances/${encodeURIComponent(instanceId)}/custom-services/${encodeURIComponent(svc.id)}`,
        { method: 'DELETE' },
      );
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setFeedback({ tone: 'error', message: payload?.error || 'Failed to remove service.' });
        return;
      }
      setServices((prev) => prev.filter((item) => item.id !== svc.id));
      setLiveStatus((prev) => {
        if (!(svc.slug in prev)) return prev;
        const copy = { ...prev };
        delete copy[svc.slug];
        return copy;
      });
      if (editingId === svc.id) setEditingId(null);
      if (revealedToken?.slug === svc.slug) setRevealedToken(null);
      setFeedback({
        tone: 'success',
        message: `Removed ${svc.name}. Its gateway route and token are revoked.`,
      });
    } catch {
      setFeedback({ tone: 'error', message: 'Network error while removing service.' });
    } finally { mutatingRef.current = false; setBusyId(null); }
  }

  const activePresetObj = CUSTOM_SERVICE_PRESETS.find((p) => p.id === selectedPreset);

  return (
    <div
      className="interrogation-box"
      style={{ padding: 'clamp(16px, 5vw, 2rem)' }}
      data-testid="custom-services-card"
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: '1rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Server size={18} />
          <h3 className="serif" style={{ fontSize: '1.25rem', margin: 0, fontWeight: 700 }}>
            Custom Services
          </h3>
        </div>
        {loaded && eligible && !loading && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {services.length > 0 && (
              <button
                type="button"
                onClick={() => loadServices({ probe: true })}
                disabled={probing || mutating}
                className={`mono ${styles.touchTarget}`}
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  padding: '0.45rem 0.75rem',
                  border: '1px solid var(--etched-border)',
                  background: 'var(--bg-surface)',
                  cursor: probing ? 'wait' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <RefreshCw size={13} className={probing ? 'animate-spin' : undefined} />
                {probing ? 'Checking' : 'Check status & logs'}
              </button>
            )}
            {services.length < maxServices && (
              <button
                type="button"
                disabled={mutating}
                onClick={() => {
                  if (showAddForm) resetAddForm();
                  setShowAddForm((open) => !open);
                  setFeedback(null);
                }}
                className={`mono ${styles.saveButton} ${styles.touchTarget}`}
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  padding: '0.45rem 0.85rem',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Plus size={13} />
                {showAddForm ? 'Cancel' : 'Add service'}
              </button>
            )}
          </div>
        )}
      </div>

      <div style={{ display: 'grid', gap: '1rem', maxWidth: 680 }}>
        <p style={{ fontSize: 13, margin: 0, opacity: 0.85, lineHeight: 1.55 }}>
          Host small HTTPS services (like a personal task-sync API) on this Hermes computer at{' '}
          <code>{gatewayBaseUrl ? `${gatewayBaseUrl}/services/<slug>` : '/services/<slug>'}</code>{' '}
          at no extra hosting cost. Each service gets its own{' '}
          <strong>service-only bearer token</strong> — it never grants access to your agent
          dashboard or chat. Store SQLite or app data under <code>{workspaceRoot}</code> (or{' '}
          <code>$HIVRA_SERVICE_DATA_DIR</code>) and provide a start command so both data and the background process survive restarts and updates.{' '}
          <Link href="/dashboard/settings/agents" style={{ textDecoration: 'underline', fontWeight: 600 }}>Connect an external agent →</Link>
        </p>

        {loading && (
          <div style={{ fontSize: 12.5, opacity: 0.72, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Loader2 size={14} className="animate-spin" />
            Loading custom services…
          </div>
        )}

        {!loading && loadError && (
          <div
            role="alert"
            style={{
              padding: '0.75rem 0.9rem',
              fontSize: 12.5,
              border: '1px solid rgba(163, 62, 41, 0.32)',
              background: 'rgba(163, 62, 41, 0.08)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => {
                setLoading(true);
                loadServices();
              }}
              className="mono"
              style={{
                fontSize: 11,
                fontWeight: 700,
                padding: '0.35rem 0.7rem',
                border: '1px solid var(--etched-border)',
                background: 'var(--bg-surface)',
                cursor: 'pointer',
              }}
            >
              Retry
            </button>
          </div>
        )}

        {!loading && loaded && !eligible && (
          <div
            style={{
              padding: '0.85rem 1rem',
              border: '1px solid var(--etched-border)',
              background: 'var(--bg-surface)',
              fontSize: 13,
              lineHeight: 1.5,
              display: 'flex',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <Shield size={16} />
            <span>
              Custom services are included with <strong>Pro, Power, and Command</strong> plans at no
              extra hosting charge.
            </span>
          </div>
        )}

        {feedback && (
          <div
            role={feedback.tone === 'error' ? 'alert' : 'status'}
            style={{
              padding: '0.75rem 0.9rem',
              fontSize: 12.5,
              lineHeight: 1.5,
              border:
                feedback.tone === 'success'
                  ? '1px solid rgba(32, 123, 91, 0.28)'
                  : '1px solid rgba(163, 62, 41, 0.32)',
              background:
                feedback.tone === 'success'
                  ? 'rgba(32, 123, 91, 0.08)'
                  : 'rgba(163, 62, 41, 0.08)',
              color: feedback.tone === 'success' ? '#1f6f55' : 'var(--danger, #b91c1c)',
            }}
          >
            {feedback.message}
          </div>
        )}

        {revealedToken && (
          <div
            data-testid="custom-service-token-reveal"
            style={{
              padding: '1rem',
              border: '1px solid rgba(32, 123, 91, 0.35)',
              background: 'rgba(32, 123, 91, 0.06)',
              display: 'grid',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, textTransform: 'uppercase' }} className="mono">
              {revealedToken.reason === 'created'
                ? `Service token for ${revealedToken.serviceName} (shown once)`
                : `New service token for ${revealedToken.serviceName} (shown once)`}
            </div>
            <p style={{ fontSize: 12.5, margin: 0, opacity: 0.85, lineHeight: 1.45 }}>
              Copy this token now — for security it is stored encrypted and will not be shown again.
              It only authenticates <code>/services/{revealedToken.slug}</code>.
            </p>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <code
                style={{
                  fontSize: 12,
                  padding: '0.45rem 0.65rem',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--etched-border)',
                  wordBreak: 'break-all',
                  flex: '1 1 280px',
                }}
              >
                {revealedToken.token}
              </code>
              <button
                type="button"
                onClick={() => copyText('revealed-token', revealedToken.token)}
                className={`mono ${styles.touchTarget}`}
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  padding: '0.45rem 0.75rem',
                  border: '1px solid var(--etched-border)',
                  background: 'var(--bg-surface)',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {copiedKey === 'revealed-token' ? <Check size={13} /> : <Copy size={13} />}
                {copiedKey === 'revealed-token' ? 'Copied' : 'Copy token'}
              </button>
            </div>
            {revealedToken.endpointUrl && (
              <ClientSnippetBox
                endpointUrl={revealedToken.endpointUrl}
                token={revealedToken.token}
                copyKeyPrefix="reveal-snippet"
                copiedKey={copiedKey}
                onCopy={copyText}
              />
            )}
          </div>
        )}

        {showAddForm && eligible && (
          <form
            onSubmit={handleCreate}
            style={{
              display: 'grid',
              gap: '0.9rem',
              padding: '1rem',
              border: '1px solid var(--etched-border)',
              background: 'var(--bg-surface)',
            }}
          >
            <div style={{ display: 'grid', gap: 6 }}>
              <span className="mono" style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase' }}>
                Start from a preset
              </span>
              <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))' }}>
                {CUSTOM_SERVICE_PRESETS.map((preset) => {
                  const active = selectedPreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => applyPreset(preset.id)}
                      style={{
                        textAlign: 'left',
                        padding: '0.55rem 0.7rem',
                        border: active
                          ? '1.5px solid var(--text-primary, #111)'
                          : '1px solid var(--etched-border)',
                        background: active ? 'rgba(32, 123, 91, 0.08)' : 'transparent',
                        cursor: 'pointer',
                        display: 'grid',
                        gap: 3,
                      }}
                    >
                      <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>
                        {preset.label}
                      </span>
                      <span style={{ fontSize: 11, opacity: 0.72, lineHeight: 1.35 }}>
                        {preset.description}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ display: 'grid', gap: '0.9rem', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
              <label style={{ display: 'grid', gap: 5 }}>
                <span className="mono" style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase' }}>
                  Service name
                </span>
                <input
                  type="text"
                  required
                  value={name}
                  placeholder="Task Sync"
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setName(nextName);
                    if (!slugTouched) {
                      const nextSlug = slugifyName(nextName);
                      setSlug(nextSlug);
                      if (!workingDirTouched && activePresetObj) {
                        setWorkingDir(activePresetObj.workingDirFor(nextSlug, workspaceRoot));
                      }
                    }
                  }}
                  className={styles.field}
                />
              </label>

              <label style={{ display: 'grid', gap: 5 }}>
                <span className="mono" style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase' }}>
                  URL slug
                </span>
                <input
                  type="text"
                  required
                  value={slug}
                  placeholder="task-sync"
                  {...RAW_TEXT_INPUT_PROPS}
                  onChange={(e) => {
                    const nextSlug = e.target.value;
                    setSlugTouched(true);
                    setSlug(nextSlug);
                    if (!workingDirTouched && activePresetObj) {
                      setWorkingDir(activePresetObj.workingDirFor(nextSlug.trim().toLowerCase(), workspaceRoot));
                    }
                  }}
                  className={styles.field}
                />
              </label>

              <label style={{ display: 'grid', gap: 5 }}>
                <span className="mono" style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase' }}>
                  Container port
                </span>
                <input
                  type="number"
                  required
                  min={1024}
                  max={65535}
                  value={port}
                  onChange={(e) => {
                    const nextPort = e.target.value;
                    setPort(nextPort);
                    if (selectedPreset === 'fastapi-uv') {
                      setStartCommand(`uv run uvicorn app:app --host 0.0.0.0 --port ${Number(nextPort) || 8100}`);
                    }
                  }}
                  className={styles.field}
                />
              </label>
            </div>

            <label style={{ display: 'grid', gap: 5 }}>
              <span className="mono" style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase' }}>
                Background start command (recommended)
              </span>
              <input
                type="text"
                value={startCommand}
                placeholder="uv run uvicorn app:app --host 0.0.0.0 --port 8100"
                {...RAW_TEXT_INPUT_PROPS}
                onChange={(e) => setStartCommand(e.target.value)}
                className={`${styles.field} ${styles.fieldWide}`}
              />
              <span style={{ fontSize: 11.5, opacity: 0.72, lineHeight: 1.45 }}>
                Bind to <code>0.0.0.0</code> (or read <code>$HOST</code> / <code>$PORT</code>).
                Supervised automatically across restarts and updates; logs write to{' '}
                <code>~/.hermes/logs/custom-service-{slug || '<slug>'}.log</code>.
              </span>
            </label>

            <label style={{ display: 'grid', gap: 5 }}>
              <span className="mono" style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase' }}>
                Working directory (persistent volume)
              </span>
              <input
                type="text"
                value={workingDir}
                placeholder={`${workspaceRoot}/services/task-sync`}
                {...RAW_TEXT_INPUT_PROPS}
                onChange={(e) => {
                  setWorkingDirTouched(true);
                  setWorkingDir(e.target.value);
                }}
                className={`${styles.field} ${styles.fieldWide}`}
              />
            </label>

            {activePresetObj?.starter && (
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={scaffoldStarter}
                  onChange={(e) => setScaffoldStarter(e.target.checked)}
                  style={{ marginTop: 2 }}
                />
                <span>
                  Create a working starter{' '}
                  <code>{activePresetObj.starter === 'python-sqlite' ? 'server.py' : 'server.js'}</code>{' '}
                  in this folder if it does not exist yet (never overwrites existing files).
                </span>
              </label>
            )}

            <div>
              <button
                type="submit"
                disabled={mutating}
                className={`mono ${styles.saveButton} ${styles.touchTarget}`}
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  padding: '0.5rem 1rem',
                  cursor: submitting ? 'wait' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {submitting && <Loader2 size={14} className="animate-spin" />}
                {submitting ? 'Publishing' : 'Create & expose service'}
              </button>
            </div>
          </form>
        )}

        {!loading && loaded && eligible && services.length === 0 && !showAddForm && (
          <div
            style={{
              padding: '0.95rem 1rem',
              border: '1px solid var(--etched-border)',
              background: 'var(--bg-surface)',
              display: 'grid',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>Get started in 60 seconds</div>
            <ol style={{ margin: 0, paddingLeft: '1.2rem', fontSize: 12.5, lineHeight: 1.6, opacity: 0.85 }}>
              <li>Pick a starter preset (Python + SQLite or Node.js) or enter your own command.</li>
              <li>Copy the generated HTTPS URL and service-only bearer token.</li>
              <li>Connect your Mac/web app or paste the prompt into Hermes Chat to extend it.</li>
            </ol>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => openQuickStart('python-sqlite')}
                className={`mono ${styles.saveButton} ${styles.touchTarget}`}
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  padding: '0.45rem 0.85rem',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Sparkles size={13} />
                Quick-start Python + SQLite API
              </button>
              <button
                type="button"
                onClick={() => openQuickStart('custom')}
                className={`mono ${styles.touchTarget}`}
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  padding: '0.45rem 0.85rem',
                  border: '1px solid var(--etched-border)',
                  background: 'transparent',
                  cursor: 'pointer',
                }}
              >
                Bring my own command
              </button>
            </div>
          </div>
        )}

        {services.length > 0 && (
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {services.map((svc) => {
              const probe = liveStatus[svc.slug];
              const isConfirmingRotate = confirmAction?.id === svc.id && confirmAction.kind === 'rotate';
              const isConfirmingDelete = confirmAction?.id === svc.id && confirmAction.kind === 'delete';
              const isEditing = editingId === svc.id;
              const isConnectOpen = expandedConnectId === svc.id;
              const hermesPrompt = buildHermesSetupPrompt({
                name: svc.name,
                slug: svc.slug,
                port: svc.port,
                workingDir: svc.workingDir,
                startCommand: svc.startCommand,
                endpointUrl: svc.endpointUrl,
                workspaceRoot,
              });

              return (
                <div
                  key={svc.id}
                  data-testid={`custom-service-item-${svc.slug}`}
                  style={{
                    padding: '0.9rem 1rem',
                    border: '1px solid var(--etched-border)',
                    background: 'var(--bg-surface)',
                    display: 'grid',
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 14 }}>{svc.name}</strong>
                      <span
                        className="mono"
                        style={{
                          fontSize: 10.5,
                          padding: '2px 7px',
                          border: svc.enabled
                            ? '1px solid rgba(32, 123, 91, 0.3)'
                            : '1px solid var(--etched-border)',
                          background: svc.enabled ? 'rgba(32, 123, 91, 0.1)' : 'transparent',
                          color: svc.enabled ? '#1f6f55' : 'var(--text-muted)',
                        }}
                      >
                        {svc.enabled ? 'ENABLED' : 'PAUSED'}
                      </span>
                      {probe && (
                        <span
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            padding: '2px 7px',
                            border: probe.listening
                              ? '1px solid rgba(32, 123, 91, 0.3)'
                              : '1px solid rgba(163, 62, 41, 0.3)',
                            color: probe.listening ? '#1f6f55' : 'var(--danger, #b91c1c)',
                          }}
                        >
                          {probe.listening
                            ? `LISTENING :${svc.port}`
                            : probe.loopbackOnly
                              ? `LOCALHOST ONLY :${svc.port} (bind 0.0.0.0)`
                              : `NOT LISTENING :${svc.port}`}
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        disabled={mutating}
                        onClick={() => (isEditing ? setEditingId(null) : startEdit(svc))}
                        className={`mono ${styles.touchTarget}`}
                        style={{
                          fontSize: 11,
                          padding: '0.35rem 0.65rem',
                          border: '1px solid var(--etched-border)',
                          background: 'transparent',
                          cursor: mutating ? 'wait' : 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                      >
                        <Pencil size={12} />
                        {isEditing ? 'Cancel edit' : 'Edit'}
                      </button>
                      {svc.enabled && svc.startCommand && (
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={() => handleRestart(svc)}
                          className={`mono ${styles.touchTarget}`}
                          style={{
                            fontSize: 11,
                            padding: '0.35rem 0.65rem',
                            border: '1px solid var(--etched-border)',
                            background: 'transparent',
                            cursor: mutating ? 'wait' : 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          <RotateCw size={12} />
                          Restart
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={mutating}
                        onClick={() => handleToggle(svc)}
                        className={`mono ${styles.touchTarget}`}
                        style={{
                          fontSize: 11,
                          padding: '0.35rem 0.65rem',
                          border: '1px solid var(--etched-border)',
                          background: 'transparent',
                          cursor: mutating ? 'wait' : 'pointer',
                        }}
                      >
                        {svc.enabled ? 'Pause' : 'Enable'}
                      </button>
                      {isConfirmingRotate ? (
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={() => handleRotateToken(svc)}
                          className={`mono ${styles.touchTarget}`}
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            padding: '0.35rem 0.65rem',
                            border: '1px solid rgba(32, 123, 91, 0.45)',
                            background: 'rgba(32, 123, 91, 0.1)',
                            cursor: 'pointer',
                          }}
                        >
                          Confirm rotate
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={() => setConfirmAction({ id: svc.id, kind: 'rotate' })}
                          className={`mono ${styles.touchTarget}`}
                          style={{
                            fontSize: 11,
                            padding: '0.35rem 0.65rem',
                            border: '1px solid var(--etched-border)',
                            background: 'transparent',
                            cursor: mutating ? 'wait' : 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          <KeyRound size={12} />
                          Rotate token
                        </button>
                      )}
                      {isConfirmingDelete ? (
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={() => handleDelete(svc)}
                          className={`mono ${styles.touchTarget}`}
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            padding: '0.35rem 0.65rem',
                            border: '1px solid rgba(163, 62, 41, 0.5)',
                            color: 'var(--danger, #b91c1c)',
                            background: 'rgba(163, 62, 41, 0.1)',
                            cursor: 'pointer',
                          }}
                        >
                          Confirm remove
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={mutating}
                          onClick={() => setConfirmAction({ id: svc.id, kind: 'delete' })}
                          className={`mono ${styles.touchTarget}`}
                          style={{
                            fontSize: 11,
                            padding: '0.35rem 0.65rem',
                            border: '1px solid rgba(163, 62, 41, 0.35)',
                            color: 'var(--danger, #b91c1c)',
                            background: 'transparent',
                            cursor: mutating ? 'wait' : 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          <Trash2 size={12} />
                          Remove
                        </button>
                      )}
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                    <code>{svc.endpointUrl ?? `/services/${svc.slug}`}</code>
                    {svc.endpointUrl && (
                      <button
                        type="button"
                        onClick={() => copyText(`url-${svc.id}`, svc.endpointUrl!)}
                        className={`mono ${styles.touchTarget}`}
                        style={{
                          fontSize: 10.5,
                          padding: '2px 6px',
                          border: '1px solid var(--etched-border)',
                          background: 'transparent',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                      >
                        {copiedKey === `url-${svc.id}` ? <Check size={11} /> : <Copy size={11} />}
                        {copiedKey === `url-${svc.id}` ? 'Copied' : 'Copy URL'}
                      </button>
                    )}
                    <span style={{ opacity: 0.7 }}>
                      Port <code>{svc.port}</code> · Token <code>{svc.tokenPrefix}…</code> · Data{' '}
                      <code>{stripTrailingSlashes(svc.workingDir || `${workspaceRoot}/services/${svc.slug}`)}/data</code>
                    </span>
                  </div>

                  {svc.startCommand && (
                    <div style={{ fontSize: 12, opacity: 0.8, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <Terminal size={13} />
                      <code>{svc.startCommand}</code>
                      <span style={{ opacity: 0.7 }}>in {svc.workingDir || workspaceRoot}</span>
                    </div>
                  )}

                  {isEditing && (
                    <form
                      onSubmit={(e) => handleSaveEdit(e, svc)}
                      data-testid={`custom-service-edit-form-${svc.slug}`}
                      style={{
                        display: 'grid',
                        gap: '0.75rem',
                        padding: '0.85rem',
                        border: '1px solid var(--etched-border)',
                        background: 'rgba(0, 0, 0, 0.02)',
                      }}
                    >
                      <div style={{ display: 'grid', gap: '0.75rem', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
                        <label style={{ display: 'grid', gap: 4 }}>
                          <span className="mono" style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase' }}>
                            Name
                          </span>
                          <input
                            type="text"
                            required
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            className={styles.field}
                          />
                        </label>
                        <label style={{ display: 'grid', gap: 4 }}>
                          <span className="mono" style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase' }}>
                            Slug
                          </span>
                          <input
                            type="text"
                            required
                            value={editSlug}
                            {...RAW_TEXT_INPUT_PROPS}
                            onChange={(e) => setEditSlug(e.target.value)}
                            className={styles.field}
                          />
                        </label>
                        <label style={{ display: 'grid', gap: 4 }}>
                          <span className="mono" style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase' }}>
                            Port
                          </span>
                          <input
                            type="number"
                            required
                            min={1024}
                            max={65535}
                            value={editPort}
                            onChange={(e) => setEditPort(e.target.value)}
                            className={styles.field}
                          />
                        </label>
                      </div>
                      <label style={{ display: 'grid', gap: 4 }}>
                        <span className="mono" style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase' }}>
                          Start command
                        </span>
                        <input
                          type="text"
                          value={editStartCommand}
                          {...RAW_TEXT_INPUT_PROPS}
                          onChange={(e) => setEditStartCommand(e.target.value)}
                          className={`${styles.field} ${styles.fieldWide}`}
                        />
                      </label>
                      <label style={{ display: 'grid', gap: 4 }}>
                        <span className="mono" style={{ fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase' }}>
                          Working directory
                        </span>
                        <input
                          type="text"
                          value={editWorkingDir}
                          {...RAW_TEXT_INPUT_PROPS}
                          onChange={(e) => setEditWorkingDir(e.target.value)}
                          className={`${styles.field} ${styles.fieldWide}`}
                        />
                      </label>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          type="submit"
                          disabled={mutating}
                          className={`mono ${styles.saveButton} ${styles.touchTarget}`}
                          style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', padding: '0.45rem 0.9rem', cursor: 'pointer' }}
                        >
                          Save changes
                        </button>
                      </div>
                    </form>
                  )}

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                      type="button"
                      onClick={() => copyText(`prompt-${svc.id}`, hermesPrompt)}
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        padding: '3px 8px',
                        border: '1px solid var(--etched-border)',
                        background: 'transparent',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                      }}
                    >
                      {copiedKey === `prompt-${svc.id}` ? <Check size={11} /> : <Sparkles size={11} />}
                      {copiedKey === `prompt-${svc.id}` ? 'Prompt copied' : 'Copy prompt for Hermes'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setExpandedConnectId(isConnectOpen ? null : svc.id)}
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        padding: '3px 8px',
                        border: '1px solid var(--etched-border)',
                        background: 'transparent',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      {isConnectOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                      Connect snippets
                    </button>
                  </div>

                  {isConnectOpen && (
                    <ClientSnippetBox
                      endpointUrl={svc.endpointUrl ?? `https://<your-gateway>/services/${svc.slug}`}
                      token="<YOUR_SERVICE_TOKEN>"
                      copyKeyPrefix={`card-snippet-${svc.id}`}
                      copiedKey={copiedKey}
                      onCopy={copyText}
                    />
                  )}

                  {probe?.loopbackOnly && (
                    <div style={{ fontSize: 12, color: 'var(--danger, #b91c1c)' }}>
                      Your process is listening only on <code>127.0.0.1:{svc.port}</code>. Update it
                      to bind <code>0.0.0.0:{svc.port}</code> (or read <code>$HOST</code>) so Hivra&apos;s
                      gateway can reach it.
                    </div>
                  )}

                  {probe?.logTail && (
                    <pre
                      style={{
                        margin: 0,
                        padding: '0.55rem 0.7rem',
                        fontSize: 11,
                        maxHeight: 160,
                        overflow: 'auto',
                        border: '1px solid var(--etched-border)',
                        background: 'rgba(0, 0, 0, 0.03)',
                      }}
                    >
                      {probe.logTail}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
