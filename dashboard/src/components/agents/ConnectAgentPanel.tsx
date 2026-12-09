'use client';

import { useCallback, useRef, useState } from 'react';
import { useManagedTimeout } from '@/hooks/primitives';
import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
} from 'lucide-react';

export interface AgentKeySummary {
  id: string;
  label: string;
  scopes: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

interface MintedAgentKey {
  id: string;
  label: string;
  token: string;
  scopes: string[];
  createdAt: string;
  hubUrl: string;
  mcpUrl: string;
}

type PresetId = 'standard' | 'readonly' | 'full';
type ClientTab = 'claude' | 'cursor' | 'opencode' | 'codex' | 'curl';

const SCOPE_PRESETS: Record<
  PresetId,
  { label: string; description: string; scopes: string[] }
> = {
  standard: {
    label: 'Standard (Recommended)',
    description:
      'Discover Hermes computers, create/edit/restart Custom Services, and launch or run commands on cloud computers.',
    scopes: [
      'computers:read',
      'computers:manage',
      'computers:exec',
      'computers:launch',
    ],
  },
  readonly: {
    label: 'Read-only',
    description:
      'List your Hermes computers, Custom Services, cloud computers, and paired hosts without making changes.',
    scopes: ['computers:read', 'hosts:read', 'fleet:read'],
  },
  full: {
    label: 'Full Hivra CLI & Fleet',
    description:
      'All personal CLI & MCP scopes including paired home laptops, Fleet OS previews, secrets, and model gateway.',
    scopes: [
      'hosts:read',
      'hosts:write',
      'hosts:files',
      'hosts:jobs',
      'computers:read',
      'computers:exec',
      'computers:launch',
      'computers:manage',
      'fleet:read',
      'fleet:write',
      'secrets:write',
      'models:use',
    ],
  },
};

const STARTER_AGENT_PROMPT =
  'Use my connected Hivra MCP server to list my Hermes computers, find my running Pro Hermes computer, create a Python + SQLite custom service named "Task Sync" at slug "tasks" on port 8100 with the starter template, verify it is listening with probe=true, and show me the HTTPS endpoint URL and auth token.';

function buildClientSnippet(
  tab: ClientTab,
  mcpUrl: string,
  hubUrl: string,
  token: string,
): string {
  if (tab === 'claude') {
    return `claude mcp add --transport http hivra ${mcpUrl} \\
  --header "Authorization: Bearer ${token}"`;
  }
  if (tab === 'cursor') {
    return JSON.stringify(
      {
        mcpServers: {
          hivra: {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2,
    );
  }
  if (tab === 'opencode') {
    return JSON.stringify(
      {
        mcp: {
          hivra: {
            type: 'remote',
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2,
    );
  }
  if (tab === 'codex') {
    return `# Add to ~/.codex/config.toml
[mcp_servers.hivra]
url = "${mcpUrl}"

[mcp_servers.hivra.http_headers]
Authorization = "Bearer ${token}"`;
  }
  return `# Verify connection via Remote MCP (JSON-RPC 2.0)
curl -X POST \\
  -H "Authorization: Bearer ${token}" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \\
  ${mcpUrl}

# List your cloud computers via REST
curl -H "Authorization: Bearer ${token}" \\
  ${hubUrl}/api/cli/computers`;
}

function formatShortDate(iso: string | null): string {
  if (!iso) return 'Never used';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleString();
}

export function ConnectAgentPanel({
  initialKeys = [],
  initialMcpUrl = 'https://hivra.cloud/api/cli/mcp',
}: {
  initialKeys?: AgentKeySummary[];
  initialMcpUrl?: string;
}) {
  const [keys, setKeys] = useState<AgentKeySummary[]>(initialKeys);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [label, setLabel] = useState('');
  const [preset, setPreset] = useState<PresetId>('standard');
  const [creating, setCreating] = useState(false);
  const [minted, setMinted] = useState<MintedAgentKey | null>(null);
  const [activeTab, setActiveTab] = useState<ClientTab>('claude');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [testingMcp, setTestingMcp] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const loadSeqRef = useRef(0);
  const creatingRef = useRef(false);
  const testingMcpRef = useRef(false);
  const revokingRef = useRef(false);

  const loadKeys = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/cli/sessions', { cache: 'no-store' });
      const json = (await res.json().catch(() => ({}))) as {
        data?: { sessions?: AgentKeySummary[] };
        sessions?: AgentKeySummary[];
        error?: string;
      };
      if (seq !== loadSeqRef.current) return;
      if (!res.ok) {
        setError(json.error || 'Could not load connected agent keys.');
        return;
      }
      const list = json.data?.sessions ?? json.sessions ?? [];
      setKeys(Array.isArray(list) ? list : []);
    } catch {
      if (seq !== loadSeqRef.current) return;
      setError('Network error while loading agent keys.');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useManagedTimeout(() => {
    setCopiedId(null);
  }, copiedId ? 2000 : null, copiedId);

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
    } catch {
      setError('Could not copy to clipboard.');
    }
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (creatingRef.current || creating) return;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/api/cli/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: label.trim() || 'External Agent',
          scopes: SCOPE_PRESETS[preset].scopes,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: MintedAgentKey;
        error?: string;
      };
      if (!res.ok || !json.data?.token) {
        setError(json.error || 'Could not create agent key.');
        return;
      }
      setMinted(json.data);
      setTestResult(null);
      setLabel('');
      await loadKeys();
    } catch {
      setError('Network error while creating agent key.');
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const handleTestConnection = async () => {
    if (!minted || testingMcpRef.current || testingMcp) return;
    testingMcpRef.current = true;
    setTestingMcp(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/cli/mcp', {
        method: 'POST',
        credentials: 'omit',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${minted.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        result?: { tools?: unknown[] };
        error?: string | { message?: string };
      };
      if (!res.ok || json.error || !Array.isArray(json.result?.tools)) {
        const msg =
          typeof json.error === 'string'
            ? json.error
            : json.error?.message || (!res.ok ? `Verification failed (HTTP ${res.status}).` : 'Unexpected response from Remote MCP endpoint.');
        setTestResult({ ok: false, message: msg });
        return;
      }
      const count = json.result.tools.length;
      setTestResult({
        ok: true,
        message: `Connected — ${count} MCP tools verified and ready.`,
      });
    } catch {
      setTestResult({ ok: false, message: 'Network error while testing Remote MCP.' });
    } finally {
      testingMcpRef.current = false;
      setTestingMcp(false);
    }
  };

  const handleRevoke = async (id: string) => {
    if (revokingRef.current || revokingId) return;
    revokingRef.current = true;
    setRevokingId(id);
    setError(null);
    try {
      const res = await fetch(`/api/cli/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(json.error || 'Could not revoke agent key.');
        return;
      }
      loadSeqRef.current += 1;
      setLoading(false);
      setKeys((prev) => prev.filter((item) => item.id !== id));
      setMinted((prev) => (prev?.id === id ? null : prev));
    } catch {
      setError('Network error while revoking agent key.');
    } finally {
      revokingRef.current = false;
      setRevokingId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {error ? (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '0.5rem',
            padding: '0.75rem 1rem',
            borderRadius: '0.75rem',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            background: 'rgba(239, 68, 68, 0.08)',
            color: 'var(--text-primary, inherit)',
            fontSize: '0.875rem',
          }}
        >
          <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{error}</span>
        </div>
      ) : null}

      <section
        style={{
          padding: '1.25rem',
          borderRadius: '0.9rem',
          border: '1px solid var(--border-subtle, rgba(128,128,128,0.22))',
          background: 'var(--surface-card, rgba(128,128,128,0.04))',
          display: 'flex',
          flexDirection: 'column',
          gap: '1rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
          <Terminal size={18} />
          <div>
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
              Create an Agent Key (Remote MCP &amp; REST API)
            </h2>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.84rem', opacity: 0.78 }}>
              Works with Claude Code, Cursor, Codex, OpenCode, Windsurf, Antigravity, Hermes, or any HTTP MCP client on your computer — no extra installs required.
            </p>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.6rem',
            flexWrap: 'wrap',
            padding: '0.55rem 0.75rem',
            borderRadius: '0.6rem',
            border: '1px solid var(--border-subtle, rgba(128,128,128,0.22))',
            fontSize: '0.8rem',
          }}
        >
          <span style={{ overflowWrap: 'anywhere' }}>
            <strong>Remote MCP URL:</strong> <code>{initialMcpUrl}</code>
          </span>
          <button
            type="button"
            onClick={() => void copyText('mcp-url', initialMcpUrl)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.3rem',
              padding: '0.25rem 0.55rem',
              borderRadius: '0.45rem',
              border: '1px solid var(--border-subtle, rgba(128,128,128,0.28))',
              background: 'transparent',
              color: 'inherit',
              fontSize: '0.74rem',
              cursor: 'pointer',
            }}
          >
            {copiedId === 'mcp-url' ? <Check size={12} /> : <Copy size={12} />}
            {copiedId === 'mcp-url' ? 'Copied URL' : 'Copy URL'}
          </button>
        </div>

        <form onSubmit={handleCreate} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
            <label htmlFor="agent-key-label" style={{ fontSize: '0.82rem', fontWeight: 500 }}>
              Key label
            </label>
            <input
              id="agent-key-label"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. My MacBook — Claude Code"
              maxLength={80}
              style={{
                padding: '0.55rem 0.75rem',
                borderRadius: '0.55rem',
                border: '1px solid var(--border-subtle, rgba(128,128,128,0.28))',
                background: 'var(--surface-input, transparent)',
                color: 'inherit',
                fontSize: '0.88rem',
              }}
            />
          </div>

          <fieldset style={{ border: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
            <legend style={{ fontSize: '0.82rem', fontWeight: 500, marginBottom: '0.25rem' }}>
              Permissions
            </legend>
            {(Object.keys(SCOPE_PRESETS) as PresetId[]).map((id) => {
              const item = SCOPE_PRESETS[id];
              const selected = preset === id;
              return (
                <label
                  key={id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '0.6rem',
                    padding: '0.65rem 0.75rem',
                    borderRadius: '0.6rem',
                    border: selected
                      ? '1px solid var(--accent-primary, #10b981)'
                      : '1px solid var(--border-subtle, rgba(128,128,128,0.22))',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="radio"
                    name="agent-scope-preset"
                    value={id}
                    checked={selected}
                    onChange={() => setPreset(id)}
                    style={{ marginTop: 3 }}
                  />
                  <span>
                    <strong style={{ display: 'block', fontSize: '0.85rem' }}>{item.label}</strong>
                    <span style={{ display: 'block', fontSize: '0.78rem', opacity: 0.76 }}>
                      {item.description}
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>

          <div>
            <button
              type="submit"
              disabled={creating}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.45rem',
                padding: '0.6rem 1rem',
                borderRadius: '0.6rem',
                border: 'none',
                background: 'var(--accent-primary, #10b981)',
                color: '#09090b',
                fontWeight: 600,
                fontSize: '0.86rem',
                cursor: creating ? 'wait' : 'pointer',
              }}
            >
              {creating ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
              {creating ? 'Creating key...' : 'Create Agent Key'}
            </button>
          </div>
        </form>
      </section>

      {minted ? (
        <section
          style={{
            padding: '1.25rem',
            borderRadius: '0.9rem',
            border: '1px solid rgba(16, 185, 129, 0.45)',
            background: 'rgba(16, 185, 129, 0.06)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.9rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <Shield size={17} />
              <strong style={{ fontSize: '0.95rem' }}>
                Key ready ({minted.label}) — shown once
              </strong>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={testingMcp}
              onClick={() => void handleTestConnection()}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.35rem',
                padding: '0.35rem 0.7rem',
                borderRadius: '0.5rem',
                border: '1px solid var(--accent-primary, #10b981)',
                background: 'rgba(16, 185, 129, 0.14)',
                color: 'inherit',
                fontSize: '0.78rem',
                fontWeight: 500,
                cursor: testingMcp ? 'wait' : 'pointer',
              }}
            >
              {testingMcp ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              {testingMcp ? 'Testing...' : 'Test MCP Connection'}
            </button>
            <button
              type="button"
              onClick={() => void copyText('token', minted.token)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.35rem',
                padding: '0.35rem 0.7rem',
                borderRadius: '0.5rem',
                border: '1px solid var(--border-subtle, rgba(128,128,128,0.3))',
                background: 'transparent',
                color: 'inherit',
                fontSize: '0.78rem',
                cursor: 'pointer',
              }}
            >
              {copiedId === 'token' ? <Check size={13} /> : <Copy size={13} />}
              {copiedId === 'token' ? 'Copied key' : 'Copy raw key'}
            </button>
            </div>
          </div>

          {testResult ? (
            <div
              role="status"
              style={{
                padding: '0.5rem 0.75rem',
                borderRadius: '0.55rem',
                fontSize: '0.8rem',
                border: testResult.ok
                  ? '1px solid rgba(16, 185, 129, 0.45)'
                  : '1px solid rgba(239, 68, 68, 0.4)',
                background: testResult.ok
                  ? 'rgba(16, 185, 129, 0.1)'
                  : 'rgba(239, 68, 68, 0.08)',
              }}
            >
              {testResult.message}
            </div>
          ) : null}

          <p style={{ margin: 0, fontSize: '0.82rem', opacity: 0.85 }}>
            Copy this setup into your agent now. For security, Hivra stores only a SHA-256 hash and cannot display the raw key again.
          </p>

          <div role="tablist" aria-label="Agent client configuration" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
            {(
              [
                ['claude', 'Claude Code'],
                ['cursor', 'Cursor / MCP JSON'],
                ['opencode', 'OpenCode'],
                ['codex', 'Codex'],
                ['curl', 'cURL / REST'],
              ] as const
            ).map(([id, text]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={activeTab === id}
                onClick={() => setActiveTab(id)}
                style={{
                  padding: '0.35rem 0.7rem',
                  borderRadius: '0.5rem',
                  border:
                    activeTab === id
                      ? '1px solid var(--accent-primary, #10b981)'
                      : '1px solid var(--border-subtle, rgba(128,128,128,0.28))',
                  background: activeTab === id ? 'rgba(16, 185, 129, 0.14)' : 'transparent',
                  color: 'inherit',
                  fontSize: '0.78rem',
                  fontWeight: activeTab === id ? 600 : 400,
                  cursor: 'pointer',
                }}
              >
                {text}
              </button>
            ))}
          </div>

          <div style={{ position: 'relative' }}>
            <pre
              style={{
                margin: 0,
                padding: '0.85rem 4.75rem 0.85rem 0.85rem',
                borderRadius: '0.6rem',
                background: '#09090b',
                color: '#f4f4f5',
                overflowX: 'auto',
                fontSize: '0.78rem',
                lineHeight: 1.5,
              }}
            >
              <code>{buildClientSnippet(activeTab, minted.mcpUrl, minted.hubUrl, minted.token)}</code>
            </pre>
            <button
              type="button"
              onClick={() =>
                void copyText(
                  'snippet',
                  buildClientSnippet(activeTab, minted.mcpUrl, minted.hubUrl, minted.token),
                )
              }
              style={{
                position: 'absolute',
                top: 8,
                right: 8,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.3rem',
                padding: '0.3rem 0.6rem',
                borderRadius: '0.45rem',
                border: '1px solid rgba(255,255,255,0.18)',
                background: 'rgba(9,9,11,0.75)',
                color: '#f4f4f5',
                fontSize: '0.74rem',
                cursor: 'pointer',
              }}
            >
              {copiedId === 'snippet' ? <Check size={12} /> : <Copy size={12} />}
              {copiedId === 'snippet' ? 'Copied' : 'Copy'}
            </button>
          </div>

          <div
            style={{
              padding: '0.75rem 0.85rem',
              borderRadius: '0.6rem',
              border: '1px solid var(--border-subtle, rgba(128,128,128,0.24))',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.45rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <span style={{ fontSize: '0.8rem', fontWeight: 600 }}>
                Try asking your agent
              </span>
              <button
                type="button"
                onClick={() => void copyText('prompt', STARTER_AGENT_PROMPT)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.3rem',
                  padding: '0.25rem 0.55rem',
                  borderRadius: '0.45rem',
                  border: '1px solid var(--border-subtle, rgba(128,128,128,0.28))',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: '0.74rem',
                  cursor: 'pointer',
                }}
              >
                {copiedId === 'prompt' ? <Check size={12} /> : <Copy size={12} />}
                {copiedId === 'prompt' ? 'Copied prompt' : 'Copy prompt'}
              </button>
            </div>
            <p style={{ margin: 0, fontSize: '0.8rem', opacity: 0.82, lineHeight: 1.45 }}>
              &ldquo;{STARTER_AGENT_PROMPT}&rdquo;
            </p>
          </div>
        </section>
      ) : null}

      <section
        style={{
          padding: '1.25rem',
          borderRadius: '0.9rem',
          border: '1px solid var(--border-subtle, rgba(128,128,128,0.22))',
          background: 'var(--surface-card, rgba(128,128,128,0.04))',
          display: 'flex',
          flexDirection: 'column',
          gap: '0.85rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <KeyRound size={17} />
            <h2 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 600 }}>
              Active Agent Keys ({keys.length})
            </h2>
          </div>
          <button
            type="button"
            onClick={() => void loadKeys()}
            disabled={loading}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
              padding: '0.35rem 0.65rem',
              borderRadius: '0.5rem',
              border: '1px solid var(--border-subtle, rgba(128,128,128,0.28))',
              background: 'transparent',
              color: 'inherit',
              fontSize: '0.78rem',
              cursor: 'pointer',
            }}
          >
            <RefreshCw size={13} />
            Refresh
          </button>
        </div>

        {loading && keys.length === 0 ? (
          <p style={{ margin: 0, fontSize: '0.84rem', opacity: 0.72 }}>Loading agent keys...</p>
        ) : keys.length === 0 ? (
          <p style={{ margin: 0, fontSize: '0.84rem', opacity: 0.72 }}>
            No external agents connected yet. Create an agent key above to connect Claude Code, Cursor, Codex, or Hermes.
          </p>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {keys.map((key) => (
              <li
                key={key.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.75rem',
                  padding: '0.75rem 0.85rem',
                  borderRadius: '0.65rem',
                  border: '1px solid var(--border-subtle, rgba(128,128,128,0.2))',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '0.88rem', fontWeight: 600 }}>{key.label}</div>
                  <div style={{ fontSize: '0.76rem', opacity: 0.72, marginTop: '0.15rem' }}>
                    Last used: {formatShortDate(key.lastUsedAt)} · Scopes: {key.scopes.join(', ')}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={revokingId === key.id}
                  onClick={() => void handleRevoke(key.id)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.3rem',
                    padding: '0.35rem 0.65rem',
                    borderRadius: '0.5rem',
                    border: '1px solid rgba(239, 68, 68, 0.35)',
                    background: 'rgba(239, 68, 68, 0.08)',
                    color: 'inherit',
                    fontSize: '0.78rem',
                    cursor: revokingId === key.id ? 'wait' : 'pointer',
                    flexShrink: 0,
                  }}
                >
                  {revokingId === key.id ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
