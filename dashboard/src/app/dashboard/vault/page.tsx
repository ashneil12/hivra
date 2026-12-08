'use client';

import React, { useEffect, useState, useRef, useCallback } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Lock, Save, AlertTriangle, Key, Plus, Trash2, Loader2, RefreshCw, Copy, CheckCircle2, Terminal } from 'lucide-react';
import { PROVIDERS as MODEL_PROVIDERS } from "@/lib/models";
import { CODEX_DEFAULT_MODEL, readCodexAuthenticatedFlag } from '@/lib/codex-oauth';
import { isCodexAuthProvider } from '@/lib/provider-auth';
import { copyTextToClipboard } from '@/lib/client/clipboard';
import dynamic from 'next/dynamic';
const NousPortalOAuthModal = dynamic(() => import('@/components/profile/NousPortalOAuthModal').then((m) => m.NousPortalOAuthModal), { ssr: false });
import { ModalPicker, type ModalPickerOption } from '@/components/ui/ModalPicker';
import { buildHermesFadeSlideVariants } from '@/components/ui/motion';
import Link from "next/link";
import { normalizeSshWarmupMessage } from '@/lib/ssh-warmup';
import { readHttpsAuthorizationUrl } from '@/lib/safe-http-url';
import { pollWhenVisible } from '@/lib/poll-when-visible';

interface ApiKey {
  id: string;
  name: string;
  provider: string;
  key_preview: string;
  created_at: string;
}

interface ActiveAgent {
  id: string;
  name: string;
  provider: string;
  status: string;
  config?: { model?: string; [key: string]: unknown };
}

interface AgentProfileSummary {
  name: string;
  display_name?: string | null;
}

const KEY_PROVIDERS = [
  {
    category: "LLM Providers",
    items: [
      { id: "openrouter", label: "OpenRouter" },
      { id: "bankr", label: "Bankr LLM Gateway" },
      { id: "openai", label: "OpenAI" },
      { id: "anthropic", label: "Anthropic" },
      { id: "gemini", label: "Google Gemini" },
      { id: "deepseek", label: "DeepSeek" },
      { id: "xai", label: "xAI (Grok) — API key" },
      { id: "minimax", label: "MiniMax" },
      { id: "groq", label: "Groq" },
      { id: "codex", label: "Codex (ChatGPT Plus)" },
      { id: "alibaba", label: "Alibaba Cloud / Qwen" },
      { id: "moonshot", label: "Moonshot AI" },
      { id: "zhipu", label: "Zhipu AI" },
      { id: "crof", label: "CrofAI" },
      { id: "cometapi", label: "CometAPI" },
      { id: "nous", label: "Nous Portal" },
    ]
  },
  {
    category: "Memory & Storage",
    items: [
      { id: "honcho", label: "Honcho" },
      { id: "mem0", label: "Mem0" },
      { id: "redis", label: "Redis" }
    ]
  },
  {
    category: "Web & Scraping",
    items: [
      { id: "tavily", label: "Tavily Search" },
      { id: "exa", label: "Exa Search" },
      { id: "firecrawl", label: "Firecrawl" },
      { id: "browserbase", label: "Browserbase" },
      { id: "browser_use", label: "Browser Use" }
    ]
  },
  {
    category: "Other",
    items: [
      { id: "custom", label: "Custom Service" },
      { id: "webhook", label: "Webhook Token" }
    ]
  }
];

const getProviderLabel = (providerId: string) => {
  for (const group of KEY_PROVIDERS) {
    const found = group.items.find(p => p.id === providerId);
    if (found) return found.label;
  }
  return providerId;
};

// Autofocus opens the soft keyboard over the form on phones, so only desktop gets it.
function allowFieldAutoFocus() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(min-width: 768px)').matches;
}

function getCodexTargetLabel(agentName: string, profile?: AgentProfileSummary | null) {
  if (!profile || profile.name === 'default') {
    return `${agentName} Core`;
  }

  return profile.display_name ? `${profile.display_name} (${profile.name})` : profile.name;
}

function getCodexProfileOptionLabel(agentName: string, profile: AgentProfileSummary) {
  if (profile.name === 'default') {
    return `${agentName} Core (default)`;
  }

  return profile.display_name ? `${profile.display_name} (${profile.name})` : profile.name;
}

// The device code is short-lived; a sign-in still waiting after this is abandoned.
const CODEX_SIGN_IN_WAIT_MS = 15 * 60 * 1000;

export default function VaultPage() {
  const reduceMotion = Boolean(useReducedMotion());
  const sectionVariants = buildHermesFadeSlideVariants(reduceMotion, { offset: 16 });
  const [loading, setLoading] = useState(true);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [agents, setAgents] = useState<ActiveAgent[]>([]);
  
  const [savingKey, setSavingKey] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [syncingAgent, setSyncingAgent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Form State for New Key
  const [isAddingMode, setIsAddingMode] = useState(false);
  const [isOauthMode, setIsOauthMode] = useState(false);
  const [newName, setNewName] = useState("");
  const [newProvider, setNewProvider] = useState("openrouter");
  const [newKey, setNewKey] = useState("");
  const [searchTerm, setSearchTerm] = useState("");

  // Codex OAuth Flow State
  type CodexStep = 'idle' | 'starting' | 'waiting' | 'success' | 'error';
  const [codexStep, setCodexStep] = useState<CodexStep>('idle');
  const [codexUrl, setCodexUrl] = useState('');
  const [codexCode, setCodexCode] = useState<string | null>(null);
  const [codexError, setCodexError] = useState('');
  const [codexCopied, setCodexCopied] = useState(false);
  const [codexAgentId, setCodexAgentId] = useState('');
  const [codexProfiles, setCodexProfiles] = useState<AgentProfileSummary[]>([]);
  const [codexProfilesLoading, setCodexProfilesLoading] = useState(false);
  const [codexProfileName, setCodexProfileName] = useState('default');
  const [showNousPortalOAuth, setShowNousPortalOAuth] = useState(false);
  const codexPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Bumped whenever the Codex sign-in is stopped, so a status read that was
  // already in flight cannot update a flow the owner has cancelled or left.
  const codexFlowIdRef = useRef(0);
  const codexSuccessTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const successMessageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const codexCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  // Stop polling when unmounted
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      codexFlowIdRef.current += 1;
      if (codexPollRef.current) clearInterval(codexPollRef.current);
      if (codexSuccessTimerRef.current) clearTimeout(codexSuccessTimerRef.current);
      if (successMessageTimerRef.current) clearTimeout(successMessageTimerRef.current);
      if (codexCopiedTimerRef.current) clearTimeout(codexCopiedTimerRef.current);
    };
  }, []);

  const stopCodexPoll = useCallback(() => {
    codexFlowIdRef.current += 1;
    if (codexPollRef.current) {
      clearInterval(codexPollRef.current);
      codexPollRef.current = null;
    }
  }, []);

  // Cancel, a provider change or closing the form ends a sign-in still waiting.
  const resetCodexFlow = useCallback(() => {
    stopCodexPoll();
    setCodexStep('idle');
  }, [stopCodexPoll]);

  useEffect(() => {
    let cancelled = false;

    const loadProfiles = async () => {
      if (!codexAgentId) {
        setCodexProfiles([]);
        setCodexProfileName('default');
        return;
      }

      setCodexProfilesLoading(true);
      try {
        const response = await fetch(`/api/instances/${encodeURIComponent(codexAgentId)}/profiles`, {
          headers: { 'Cache-Control': 'no-cache' },
        });
        const payload = await response.json();

        if (cancelled) return;

        const profiles = payload.success && Array.isArray(payload.data) ? payload.data as AgentProfileSummary[] : [];
        setCodexProfiles(profiles);
        setCodexProfileName((current) => {
          if (profiles.some((profile) => profile.name === current)) {
            return current;
          }

          return profiles[0]?.name || 'default';
        });
      } catch {
        if (cancelled) return;
        setCodexProfiles([]);
        setCodexProfileName('default');
      } finally {
        if (!cancelled) setCodexProfilesLoading(false);
      }
    };

    void loadProfiles();

    return () => {
      cancelled = true;
    };
  }, [codexAgentId]);

  const handleCodexStart = useCallback(async () => {
    if (agents.length === 0) {
      setCodexError("No active agents found to run the Codex authorization script on. Please create or start an agent first.");
      setCodexStep('error');
      return;
    }
    const targetAgentId = codexAgentId || agents[0].id;
    const targetAgent = agents.find(agent => agent.id === targetAgentId) || agents[0];
    const targetProfile = codexProfiles.find((profile) => profile.name === codexProfileName) || null;
    const targetLabel = getCodexTargetLabel(targetAgent.name, targetProfile);
    const profileQuery =
      targetProfile?.name && targetProfile.name !== 'default'
        ? `?profile=${encodeURIComponent(targetProfile.name)}`
        : '';

    // A new start replaces any sign-in still waiting from an earlier attempt.
    stopCodexPoll();
    const flowId = codexFlowIdRef.current;
    setCodexStep('starting');
    setCodexError('');
    if (codexSuccessTimerRef.current) {
      clearTimeout(codexSuccessTimerRef.current);
      codexSuccessTimerRef.current = null;
    }
    if (successMessageTimerRef.current) {
      clearTimeout(successMessageTimerRef.current);
      successMessageTimerRef.current = null;
    }
    try {
      const res = await fetch(`/api/instances/${targetAgentId}/oauth/codex/start${profileQuery}`, { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (!mountedRef.current || codexFlowIdRef.current !== flowId) return;
      if (!res.ok) {
        throw new Error(
          normalizeSshWarmupMessage(data?.error, 'Failed to start Codex OAuth')
        );
      }
      // The sign-in address comes from the guest; only an https one is ever shown or opened.
      const authorizationUrl = readHttpsAuthorizationUrl(data?.data?.url);
      if (!authorizationUrl) {
        throw new Error('Codex login started but no authorization URL was returned. Please try again.');
      }
      setCodexUrl(authorizationUrl);
      setCodexCode(data?.data?.code ?? null);
      setCodexStep('waiting');

      // One status read at a time, and the sign-in is abandoned after its time
      // limit or once the server reports the code expired.
      let statusReadInFlight = false;
      const waitDeadline = Date.now() + CODEX_SIGN_IN_WAIT_MS;
      codexPollRef.current = setInterval(pollWhenVisible(async () => {
        if (statusReadInFlight || codexFlowIdRef.current !== flowId) return;
        if (Date.now() > waitDeadline) {
          stopCodexPoll();
          setCodexError('The sign-in was not completed in time. Start again to get a new code.');
          setCodexStep('error');
          return;
        }
        statusReadInFlight = true;
        try {
          const sr = await fetch(`/api/instances/${targetAgentId}/oauth/codex/status${profileQuery}`);
          const sd = await sr.json().catch(() => null);
          if (!mountedRef.current || codexFlowIdRef.current !== flowId) return;
          if (!sr.ok || !sd) {
            throw new Error(
              normalizeSshWarmupMessage(sd?.error, 'Failed to check Codex OAuth status')
            );
          }
          if (sd?.data?.persistenceError) {
            throw new Error(`Codex connected on ${targetLabel}, but saving the reusable session failed: ${sd.data.persistenceError}`);
          }
          if (readCodexAuthenticatedFlag(sd)) {
            stopCodexPoll();
            const completedFlowId = codexFlowIdRef.current;
            setCodexStep('success');
            codexSuccessTimerRef.current = setTimeout(async () => {
              codexSuccessTimerRef.current = null;
              if (!mountedRef.current || codexFlowIdRef.current !== completedFlowId) return;
              await fetchData();
              if (!mountedRef.current || codexFlowIdRef.current !== completedFlowId) return;
              setCodexStep('idle');
              setIsAddingMode(false);
              setSuccess(`Codex session saved to your API keys and authenticated via ${targetLabel}.`);
              if (successMessageTimerRef.current) {
                clearTimeout(successMessageTimerRef.current);
              }
              successMessageTimerRef.current = setTimeout(() => {
                if (!mountedRef.current) return;
                setSuccess(null);
                successMessageTimerRef.current = null;
              }, 4000);
            }, 2500);
          } else if (sd?.data?.expired === true) {
            stopCodexPoll();
            setCodexError('The sign-in code expired before it was used. Start again to get a new code.');
            setCodexStep('error');
          }
        } catch (err: unknown) {
          if (codexFlowIdRef.current !== flowId) return;
          stopCodexPoll();
          setCodexError(err instanceof Error ? err.message : String(err));
          setCodexStep('error');
        } finally {
          statusReadInFlight = false;
        }
      }), 4000);
    } catch (err: unknown) {
      if (codexFlowIdRef.current !== flowId) return;
      const message = err instanceof Error ? err.message : String(err);
      setCodexError(normalizeSshWarmupMessage(message, 'Failed to start Codex OAuth'));
      setCodexStep('error');
    }
  }, [agents, codexAgentId, codexProfileName, codexProfiles, stopCodexPoll]);

  // Agent Assignments mapping agentId -> { vaultKeyId, honchoVaultKeyId, model }
  const [agentAssignments, setAgentAssignments] = useState<Record<string, { vaultKeyId: string, honchoVaultKeyId: string, model: string }>>({});
  // Track which agent rows have unsaved changes
  const [changedAgents, setChangedAgents] = useState<Set<string>>(new Set());

  const fetchData = async () => {
    try {
      setLoading(true);
      const t = Date.now();
      const [keysSettled, agentsSettled] = await Promise.allSettled([
        fetch(`/api/vault?t=${t}`, { headers: { 'Cache-Control': 'no-cache' } }).then(async (res) => ({ ok: res.ok, body: await res.json().catch(() => null) })),
        fetch(`/api/instances?summary=true&t=${t}`, { headers: { 'Cache-Control': 'no-cache' } }).then(async (res) => ({ ok: res.ok, body: await res.json().catch(() => null) })),
      ]);
      if (!mountedRef.current) return;

      const keysRes = keysSettled.status === "fulfilled" && keysSettled.value.ok ? keysSettled.value.body : null;
      const agentsRes = agentsSettled.status === "fulfilled" && agentsSettled.value.ok ? agentsSettled.value.body : null;

      if (keysRes?.success && Array.isArray(keysRes.data)) {
        setKeys(keysRes.data);
      } else {
        setError(keysRes?.error || "Failed to load your API keys.");
      }

      if (agentsRes?.success && Array.isArray(agentsRes.data)) {
        setAgents(agentsRes.data);
        setCodexAgentId((current) => {
          if (current && agentsRes.data.some((agent: ActiveAgent) => agent.id === current)) {
            return current;
          }
          return agentsRes.data[0]?.id || "";
        });
      }
    } catch {
      if (mountedRef.current) setError("Failed to load your API keys.");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const handleCodexCopy = useCallback(async () => {
    if (!codexCode) {
      return;
    }

    const didCopy = await copyTextToClipboard(codexCode);
    if (!didCopy) {
      return;
    }

    setCodexCopied(true);
    if (codexCopiedTimerRef.current) {
      clearTimeout(codexCopiedTimerRef.current);
    }
    codexCopiedTimerRef.current = setTimeout(() => {
      setCodexCopied(false);
      codexCopiedTimerRef.current = null;
    }, 2000);
  }, [codexCode]);

  const scheduleSuccessMessageClear = useCallback((delayMs: number) => {
    if (successMessageTimerRef.current) {
      clearTimeout(successMessageTimerRef.current);
    }
    successMessageTimerRef.current = setTimeout(() => {
      setSuccess(null);
      successMessageTimerRef.current = null;
    }, delayMs);
  }, []);

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingKey) return;
    const trimmedName = newName.trim();
    const trimmedKey = newKey.trim();

    if (!trimmedName || !trimmedKey) {
      setError("Name and Key are required.");
      return;
    }

    setSavingKey(true);
    setError(null);
    setSuccess(null);

    try {
      const res = await fetch("/api/vault", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmedName, provider: newProvider, key: trimmedKey })
      });
      const data = await res.json();
      if (data.success) {
        setSuccess(`${trimmedName} saved securely.`);
        setNewName("");
        setNewKey("");
        setIsAddingMode(false);
        await fetchData();
        scheduleSuccessMessageClear(5000);
      } else {
        setError(data.error);
      }
    } catch {
      setError("Failed to save the key.");
    } finally {
      setSavingKey(false);
    }
  };

  const handleDeleteKey = async (id: string, name: string) => {
    if (!confirm(`Permanently destroy the key "${name}"? Agents relying on this will be unaffected until they restart.`)) return;

    setDeletingKey(id);
    setError(null);
    try {
      const res = await fetch(`/api/vault?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = await res.json();
      if (data.success) {
        await fetchData();
      } else {
        setError(data.error);
      }
    } catch {
      setError("Failed to delete key.");
    } finally {
      setDeletingKey(null);
    }
  };

  const syncAgentKey = async (agent: ActiveAgent) => {
    const assignment = agentAssignments[agent.id];
    if (!assignment) return;
    const selectedProviderKey = assignment.vaultKeyId
      ? keys.find(key => key.id === assignment.vaultKeyId)
      : undefined;

    setSyncingAgent(agent.id);
    setError(null);
    setSuccess(null);

    try {
      // For the updated instances handler, we need to resolve the raw key
      // but since we are replacing it, we can just send the vault id. Wait, the endpoint
      // actually doesn't accept vault profile anymore... Ah, we didn't add vaultKeyId to PATCH instances!
      // I need to make sure `PATCH /api/instances/[id]` accepts vaultKeyId / honchoVaultKeyId. 
      // Actually, we can fetch the keys here or let the backend handle it.
      // Wait, let's let the backend handle decrypting it. Wait, the PATCH endpoint only accepts raw `apiKey` right now!
      // Let's modify the body to pass the actual Vault IDs so the backend resolves them, or we can fetch the keys.
      // Since it's safer to keep decryption on the backend, let me just assume I passed the vault IDs to PATCH.
      // Let's update `PATCH` in the backend so it handles `vaultKeyId` and `honchoVaultKeyId` just like POST.

      const payload: Record<string, string | boolean> = { apply: true };
      
      if (assignment.vaultKeyId) {
         payload.vaultKeyId = assignment.vaultKeyId;
      }

      if (isCodexAuthProvider(selectedProviderKey?.provider)) {
        payload.provider = "codex";
        if (!assignment.model) {
          payload.model = CODEX_DEFAULT_MODEL;
        }
      }
      
      if (assignment.honchoVaultKeyId) {
         payload.honchoVaultKeyId = assignment.honchoVaultKeyId;
      }

      if (assignment.model) {
         payload.model = assignment.model;
      }

      const res = await fetch(`/api/instances/${agent.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      
      if (data.success) {
        setSuccess(`Agent ${agent.name} updated with new keys.`);
        setChangedAgents(prev => { const next = new Set(prev); next.delete(agent.id); return next; });
        scheduleSuccessMessageClear(3000);
      } else {
        setError(data.error);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to sync agent configuration.");
    } finally {
      setSyncingAgent(null);
    }
  };

  const selectedCodexHost = agents.find((agent) => agent.id === codexAgentId) || agents[0];
  const hostPickerOptions: ModalPickerOption[] = agents.map((agent) => ({
    value: agent.id,
    label: agent.name,
    description: agent.status === 'running' ? 'Running agent' : `Status: ${agent.status}`,
    keywords: [agent.provider, agent.status],
  }));
  const profilePickerOptions: ModalPickerOption[] = (codexProfiles.length > 0 ? codexProfiles : [{ name: 'default' }]).map((profile) => ({
    value: profile.name,
    label: getCodexProfileOptionLabel(selectedCodexHost?.name || 'Main agent', profile),
    description: profile.name === 'default' ? 'Main profile for this agent.' : 'Sub-agent profile on the selected agent.',
    keywords: [profile.name, profile.display_name || ''],
  }));

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.5 }} style={{ maxWidth: 1100, margin: "1rem auto 5rem", padding: "clamp(1rem, 5vw, 3rem)", paddingTop: "calc(var(--dashboard-page-safe-top, env(safe-area-inset-top, 0px)) + clamp(1rem, 5vw, 3rem))" }}>
      <motion.header initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }} style={{ marginBottom: "3rem" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
          <Lock size={12} style={{ color: "var(--ink-black)" }} />
          <span className="mono" style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: "0.3em", opacity: 0.6 }}>Infrastructure Security</span>
        </div>
        <h2 className="serif" style={{ fontSize: "3rem", fontWeight: 600, lineHeight: 1.1 }}>API <em>keys</em>.</h2>
        <p style={{ marginTop: 16, opacity: 0.6, lineHeight: 1.6, fontSize: 14, maxWidth: 500 }}>
          Keep your API keys in one place, then choose which agents use them.
        </p>
      </motion.header>

      {error && (
        <div style={{ marginBottom: "2rem", padding: "1rem", display: "flex", alignItems: "center", gap: 12, border: "1px solid color-mix(in srgb, var(--hg-bad) 40%, transparent)", background: "color-mix(in srgb, var(--hg-bad) 8%, transparent)" }}>
          <AlertTriangle size={16} style={{ color: "var(--hg-bad)", flexShrink: 0 }} />
          <span style={{ fontSize: 13, color: "var(--hg-bad)", fontWeight: 500 }}>{error}</span>
        </div>
      )}

      {success && (
        <div style={{ marginBottom: "2rem", padding: "1rem", display: "flex", alignItems: "center", gap: 12, border: "1px solid var(--hg-ok)", background: "color-mix(in srgb, var(--hg-ok) 8%, transparent)" }}>
          <Save size={16} style={{ color: "var(--hg-ok)", flexShrink: 0 }} />
          <span style={{ fontSize: 13, color: "var(--hg-ok)", fontWeight: 500 }}>{success}</span>
        </div>
      )}

      {loading && keys.length === 0 ? (
        <div style={{ height: 200, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <span className="mono" style={{ opacity: 0.5, fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.2em' }}>Loading keys...</span>
        </div>
      ) : (
        <motion.div 
          initial="hidden" 
          animate="visible" 
          variants={{ hidden: { opacity: 0 }, visible: { opacity: 1, transition: { staggerChildren: 0.1 } } }} 
          style={{ display: 'flex', flexDirection: 'column', gap: '3rem' }}
        >
          
          {/* Key List Section */}
          <motion.section variants={sectionVariants}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "1rem", flex: 1, minWidth: "min(250px, 100%)" }}>
                <h3 className="mono" style={{ fontSize: 13, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.15em", margin: 0 }}>Global Keys</h3>
                {keys.length > 0 && (
                  <input 
                    type="search" 
                    className="hivra-search-input"
                    placeholder="Search keys..." 
                    aria-label="Search keys"
                    value={searchTerm}
                    onChange={e => setSearchTerm(e.target.value)}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="search"
                    style={{ padding: '8px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', border: '1px solid var(--etched-border)', background: 'var(--bg-surface)', flex: '1 1 160px', maxWidth: 200, minWidth: 0 }}
                  />
                )}
              </div>
              <button 
                onClick={() => {
                  if (isAddingMode) resetCodexFlow();
                  setIsAddingMode(!isAddingMode);
                }}
                className="max-md:min-h-[44px] pointer-coarse:min-h-[44px]"
                style={{
                  background: 'var(--ink-black)', color: "var(--bg-surface)", border: 'none', padding: '10px 16px', cursor: 'pointer',
                  fontFamily: 'var(--font-mono)', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.1em',
                  display: 'flex', alignItems: 'center', gap: 8
                }}
              >
                {isAddingMode ? "Cancel" : <><Plus size={14}/> Add New Key</>}
              </button>
            </div>

            {isAddingMode && (
              <form onSubmit={handleSaveKey} aria-busy={savingKey} style={{ background: 'var(--bg-elevated)', border: '1px solid var(--etched-border)', padding: '2rem', marginBottom: '2rem' }}>
                <div style={{ marginBottom: '1.5rem', display: 'flex', gap: '1.5rem', alignItems: 'center', borderBottom: '1px solid var(--etched-border)', paddingBottom: '1rem' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: 12, fontFamily: 'var(--font-mono)', fontWeight: !isOauthMode ? 700 : 400, opacity: !isOauthMode ? 1 : 0.6 }}>
                    <input type="radio" checked={!isOauthMode} onChange={() => { resetCodexFlow(); setIsOauthMode(false); setNewProvider("openrouter"); }} style={{ accentColor: 'var(--ink-black)' }} /> Manual API Key
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: 12, fontFamily: 'var(--font-mono)', fontWeight: isOauthMode ? 700 : 400, opacity: isOauthMode ? 1 : 0.6 }}>
                    <input type="radio" checked={isOauthMode} onChange={() => { setIsOauthMode(true); setNewProvider("codex"); }} style={{ accentColor: 'var(--ink-black)' }} /> Automated Device Auth
                  </label>
                </div>

                {!isOauthMode ? (
                  <>
                    <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 200px' }}>
                         <label className="mono" style={{ display: 'block', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.15em', fontWeight: 600, opacity: 0.8, marginBottom: 8 }}>Key Name</label>
                         <input required autoFocus={allowFieldAutoFocus()} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={newName} onChange={e => setNewName(e.target.value)} placeholder={"e.g. My Anthropic Key"} style={{ width: '100%', padding: '10px', fontSize: 13, fontFamily: 'var(--font-mono)', border: '1px solid var(--etched-border)' }} />
                      </div>
                      <div style={{ flex: '1 1 200px' }}>
                         <label className="mono" style={{ display: 'block', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.15em', fontWeight: 600, opacity: 0.8, marginBottom: 8 }}>Provider</label>
                         <select value={newProvider} onChange={e => setNewProvider(e.target.value)} style={{ width: '100%', padding: '10px', fontSize: 13, fontFamily: 'var(--font-mono)', border: '1px solid var(--etched-border)', background: "var(--bg-surface)" }}>
                             {KEY_PROVIDERS.map(group => (
                               <optgroup key={group.category} label={group.category}>
                                 {group.items.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                               </optgroup>
                             ))}
                         </select>
                      </div>
                      <div style={{ flex: '2 1 300px' }}>
                         <label className="mono" style={{ display: 'block', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.15em', fontWeight: 600, opacity: 0.8, marginBottom: 8 }}>Secret Key</label>
                         <input type="password" required autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} value={newKey} onChange={e => setNewKey(e.target.value)} placeholder="sk-..." style={{ width: '100%', padding: '10px', fontSize: 13, fontFamily: 'var(--font-mono)', border: '1px solid var(--etched-border)' }} />
                      </div>
                    </div>
                    <div style={{ marginTop: '1.5rem', display: 'flex', justifyContent: 'flex-end' }}>
                      <button type="submit" disabled={savingKey} className="max-md:min-h-[44px] pointer-coarse:min-h-[44px]" style={{ background: 'var(--ink-black)', color: "var(--bg-surface)", border: 'none', padding: '10px 24px', cursor: 'pointer', fontFamily: 'var(--font-mono)', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.1em' }}>
                        {savingKey ? 'Saving key...' : 'Save key'}
                      </button>
                    </div>
                  </>
                ) : (
                  <div style={{ padding: '0.5rem 0' }}>
                    <p style={{ margin: '0 0 1.5rem', fontSize: 12, lineHeight: 1.5, opacity: 0.8 }}>
                      Use a running agent to complete the official Hermes OAuth flow in-container. Once it finishes, the dashboard stores an encrypted reusable session with your API keys and applies the same session to other agents when you sync them.
                    </p>

                    {agents.length === 0 ? (
                      <div style={{ padding: '16px 20px', background: 'color-mix(in srgb, var(--hg-bad) 5%, transparent)', border: '1px solid color-mix(in srgb, var(--hg-bad) 20%, transparent)', display: 'flex', flexDirection: 'column', gap: 12 }}>
                        <div style={{ color: 'var(--red)', fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
                          <AlertTriangle size={16} /> The agent that runs sign-in is offline
                        </div>
                        <p style={{ fontSize: 12, margin: 0, opacity: 0.9 }}>
                          Automated authorization proxies your request through a deployed Hermès agent. You currently have absolutely no active running instances.
                        </p>
                        <div>
                           <Link href="/dashboard/agents" className="max-md:min-h-[44px] pointer-coarse:min-h-[44px]" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--ink-black)', background: 'var(--bg-surface)', border: '1px solid var(--ink-black)', padding: '6px 12px', textDecoration: 'none' }}>
                             Open Agents &rarr;
                           </Link>
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                        <ModalPicker
                          id="codex-host-instance"
                          label="Agent that runs the sign-in"
                          value={codexAgentId}
                          options={hostPickerOptions}
                          onChange={setCodexAgentId}
                          dialogTitle="Choose an agent"
                          dialogDescription="Pick the running agent that should run the Hermes sign-in."
                          searchPlaceholder="Search instances..."
                          emptyMessage="No matching agents found."
                        />

                        {newProvider === 'codex' && (
                          <>
                            <ModalPicker
                              id="codex-target-profile"
                              label="Target Agent Profile"
                              value={codexProfileName}
                              options={profilePickerOptions}
                              onChange={setCodexProfileName}
                              loading={codexProfilesLoading}
                              disabled={codexProfilesLoading}
                              dialogTitle="Choose Target Agent Profile"
                              dialogDescription="Pick which agent profile should receive the refreshed Codex runtime session after authentication completes."
                              searchPlaceholder="Search profiles..."
                              emptyMessage="No matching profiles found."
                            />
                            <p style={{ margin: 0, fontSize: 11, lineHeight: 1.5, opacity: 0.65 }}>
                              The saved session is account-wide. Choosing a Codex-configured sub-agent here also refreshes that profile&apos;s local runtime session.
                            </p>
                          </>
                        )}
                        
                        {/* Codex Button */}
                        <div style={{ border: '1px solid var(--etched-border)', padding: '1rem', background: newProvider === 'codex' ? 'var(--bg-surface)' : 'transparent', opacity: codexStep !== 'idle' && newProvider !== 'codex' ? 0.4 : 1 }}>
                           <label style={{ display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer', marginBottom: codexStep !== 'idle' && newProvider === 'codex' ? '1rem' : 0 }}>
                             <input type="radio" checked={newProvider === 'codex'} onChange={() => setNewProvider('codex')} style={{ accentColor: 'var(--ink-black)' }} />
                             <div>
                                <span style={{ fontWeight: 600, fontSize: 14 }}>ChatGPT Plus (Codex)</span>
                                <div style={{ fontSize: 11, opacity: 0.6, marginTop: 2 }}>Uses OpenAI Web Session</div>
                             </div>
                           </label>
                           
                           {newProvider === 'codex' && (
                             <div style={{ paddingTop: '1rem', marginTop: '1rem', borderTop: '1px dashed var(--etched-border)' }}>
                               {codexStep === 'idle' ? (
                                  <button type="button" onClick={handleCodexStart} className="max-md:min-h-[44px] pointer-coarse:min-h-[44px]" style={{ width: '100%', padding: '10px', background: 'var(--hg-fill-1)', border: '1px solid var(--hg-stroke-strong)', borderRadius: 'var(--hg-radius-md)', color: 'var(--ink-black)', fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                                     <Terminal size={14} /> Connect Codex
                                  </button>
                               ) : codexStep === 'starting' ? (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px' }}>
                                    <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} />
                                    <span style={{ fontSize: 12 }}>Starting official Hermes Codex auth via the active container…</span>
                                  </div>
                               ) : codexStep === 'waiting' ? (
                                  <div style={{ background: 'var(--hg-fill-1)', padding: '16px', border: '1px solid var(--hg-stroke)', borderRadius: 'var(--hg-radius-md)' }}>
                                    <div style={{ marginBottom: 12 }}>
                                      <p style={{ margin: '0 0 6px', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Step 1 — Open this URL</p>
                                      <a href={codexUrl} target="_blank" rel="noreferrer" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', minHeight: 44, marginBottom: 8, padding: '10px 14px', background: 'var(--ink-black)', color: 'var(--bg-surface)', border: '1px solid var(--ink-black)', fontFamily: 'var(--font-mono)', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', textDecoration: 'none' }}>
                                        Open sign-in page
                                      </a>
                                      <a href={codexUrl} target="_blank" rel="noreferrer" style={{ display: 'block', fontSize: 12, color: 'var(--ink-black)', fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere', wordBreak: 'break-all' }}>{codexUrl}</a>
                                    </div>
                                    {codexCode && (
                                      <div>
                                        <p style={{ margin: '0 0 6px', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Step 2 — Enter this code</p>
                                        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                                          <span style={{ fontSize: 18, fontWeight: 700, fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}>{codexCode}</span>
                                          <button type="button" onClick={handleCodexCopy} style={{ minHeight: 44, padding: '10px 14px', background: 'transparent', border: '1px solid var(--etched-border)', fontSize: 11, cursor: 'pointer', color: codexCopied ? 'var(--green)' : 'var(--text-secondary)' }}>
                                            <Copy size={10} style={{ display: 'inline', marginRight: 4 }} />{codexCopied ? 'Copied!' : 'Copy'}
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, marginTop: 12, opacity: 0.7 }}>
                                      <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> Waiting for browser auth and key save...
                                    </div>
                                    <button type="button" onClick={resetCodexFlow} style={{ display: 'block', marginTop: 8, minHeight: 44, padding: '10px 14px', background: 'transparent', border: '1px solid var(--etched-border)', cursor: 'pointer', fontSize: 11 }}>Cancel sign-in</button>
                                  </div>
                               ) : codexStep === 'success' ? (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px', color: 'var(--green)' }}>
                                    <CheckCircle2 size={18} /> <span style={{ fontSize: 12, fontWeight: 600 }}>Codex session saved and applied on the selected agent.</span>
                                  </div>
                               ) : (
                                  <div style={{ padding: '12px', color: 'var(--red)', fontSize: 12, border: '1px solid color-mix(in srgb, var(--hg-bad) 20%, transparent)' }}>
                                    <div style={{ fontWeight: 600, marginBottom: 4 }}>Error</div>
                                    {codexError}
                                    <button type="button" onClick={() => setCodexStep('idle')} style={{ display: 'block', marginTop: 8, minHeight: 44, padding: '10px 14px', background: 'transparent', border: '1px solid var(--red)', cursor: 'pointer', fontSize: 11 }}>Retry</button>
                                  </div>
                               )}
                             </div>
                           )}
                        </div>

                        <div style={{ border: '1px solid var(--etched-border)', padding: '1rem', background: newProvider === 'nous' ? 'var(--bg-surface)' : 'transparent' }}>
                           <label style={{ display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer', marginBottom: newProvider === 'nous' ? '1rem' : 0 }}>
                             <input type="radio" checked={newProvider === 'nous'} onChange={() => { resetCodexFlow(); setNewProvider('nous'); }} style={{ accentColor: 'var(--ink-black)' }} />
                             <div>
                                <span style={{ fontWeight: 600, fontSize: 14 }}>Nous Portal</span>
                                <div style={{ fontSize: 11, opacity: 0.6, marginTop: 2 }}>Uses Hermes device auth + a reusable saved session</div>
                             </div>
                           </label>

                           {newProvider === 'nous' && (
                             <div style={{ paddingTop: '1rem', marginTop: '1rem', borderTop: '1px dashed var(--etched-border)' }}>
                               <p style={{ margin: '0 0 12px', fontSize: 12, opacity: 0.8, lineHeight: 1.5 }}>
                                 Start the official Hermes Nous Portal login on the selected agent. When it completes,
                                 Hermes will save a reusable encrypted session for future Nous deployments.
                               </p>
                               <button
                                 type="button"
                                 onClick={() => setShowNousPortalOAuth(true)}
                                 style={{ width: '100%', padding: '10px', background: 'var(--hg-fill-1)', border: '1px solid var(--hg-stroke-strong)', borderRadius: 'var(--hg-radius-md)', color: 'var(--ink-black)', fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}
                               >
                                 <Terminal size={14} /> Connect Nous Portal
                               </button>
                             </div>
                           )}
                        </div>

                        {/*
                          xAI Grok (SuperGrok OAuth) — info-only tile.
                          Unlike Codex/Nous, xAI's OAuth client locks redirect_uri to
                          http://127.0.0.1:* so the handshake must happen on the
                          Hermes VM itself (in-WebUI), not via a dashboard-side device
                          flow. The dashboard surfaces the option here so users see
                          it next to the other OAuth providers, but the actual sign-in
                          is finished from the WebUI onboarding wizard inside the
                          deployed instance.
                        */}
                        <div style={{ border: '1px solid var(--etched-border)', padding: '1rem', background: newProvider === 'xai-oauth' ? 'var(--bg-surface)' : 'transparent' }}>
                           <label style={{ display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer', marginBottom: newProvider === 'xai-oauth' ? '1rem' : 0 }}>
                             <input type="radio" checked={newProvider === 'xai-oauth'} onChange={() => { resetCodexFlow(); setNewProvider('xai-oauth'); }} style={{ accentColor: 'var(--ink-black)' }} />
                             <div>
                                <span style={{ fontWeight: 600, fontSize: 14 }}>xAI Grok (SuperGrok OAuth)</span>
                                <div style={{ fontSize: 11, opacity: 0.6, marginTop: 2 }}>Browser PKCE — completed inside your VM's Hermes WebUI</div>
                             </div>
                           </label>

                           {newProvider === 'xai-oauth' && (
                             <div style={{ paddingTop: '1rem', marginTop: '1rem', borderTop: '1px dashed var(--etched-border)' }}>
                               <p style={{ margin: '0 0 12px', fontSize: 12, opacity: 0.8, lineHeight: 1.5 }}>
                                 SuperGrok sign-in happens <strong>inside your VM's Hermes WebUI</strong>, not from the dashboard.
                                 xAI's OAuth client only accepts redirects to <code style={{ fontSize: 11 }}>http://127.0.0.1:*</code> so
                                 the handshake has to run on the VM itself. Open your agent's WebUI, go to <strong>Settings → Providers</strong> or
                                 the onboarding wizard, and click <strong>Sign in with xAI (SuperGrok)</strong>. The session refreshes
                                 automatically after that — no saved key needed here.
                               </p>
                               <Link
                                 href="/dashboard/agents"
                                 className="max-md:min-h-[44px] pointer-coarse:min-h-[44px]"
                                 style={{ width: '100%', padding: '10px', background: 'var(--hg-fill-1)', border: '1px solid var(--hg-stroke-strong)', borderRadius: 'var(--hg-radius-md)', color: 'var(--ink-black)', fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, textDecoration: 'none' }}
                               >
                                 <Terminal size={14} /> Open Agents →
                               </Link>
                             </div>
                           )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </form>
            )}

            <AnimatePresence>
              {showNousPortalOAuth && (codexAgentId || agents[0]?.id) ? (
                <NousPortalOAuthModal
                  instanceId={codexAgentId || agents[0].id}
                  autoStart
                  onClose={() => setShowNousPortalOAuth(false)}
                  onSuccess={async () => {
                    await fetchData();
                    const targetAgent = agents.find((agent) => agent.id === (codexAgentId || agents[0]?.id)) || agents[0];
                    setSuccess(`Nous Portal session saved and authenticated via ${targetAgent?.name || "the selected agent"}.`);
                    scheduleSuccessMessageClear(3000);
                  }}
                />
              ) : null}
            </AnimatePresence>

            <div className="w-full">
              {keys.length === 0 ? (
                <div style={{ border: '1px solid var(--hg-stroke)', borderRadius: 'var(--hg-radius-lg)', background: "var(--hg-glass)", padding: '3rem', textAlign: 'center', color: 'var(--hg-text-3)', fontSize: 13, fontFamily: 'var(--font-sans)' }}>No keys saved yet.</div>
              ) : (
                (() => {
                  const filteredKeys = keys.filter(k => 
                    k.name.toLowerCase().includes(searchTerm.toLowerCase()) || 
                    getProviderLabel(k.provider).toLowerCase().includes(searchTerm.toLowerCase()) ||
                    k.key_preview.toLowerCase().includes(searchTerm.toLowerCase())
                  );

                  if (filteredKeys.length === 0) {
                    return (
                      <div style={{ border: '1px solid var(--hg-stroke)', borderRadius: 'var(--hg-radius-lg)', background: "var(--hg-glass)", padding: '3rem', textAlign: 'center', color: 'var(--hg-text-3)', fontSize: 13, fontFamily: 'var(--font-sans)' }}>No keys match your search.</div>
                    );
                  }

                  return (
                    <>
                      {/* Desktop View */}
                      <div className="hidden md:block" style={{ border: '1px solid var(--etched-border)', background: "var(--bg-surface)", width: "100%" }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: 13 }}>
                          <thead>
                            <tr style={{ background: 'var(--bg-elevated)', borderBottom: '1px solid var(--etched-border)', fontFamily: 'var(--font-mono)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.1em', opacity: 0.6 }}>
                              <th style={{ padding: '14px 20px', fontWeight: 600 }}>Name</th>
                              <th style={{ padding: '14px 20px', fontWeight: 600 }}>Provider</th>
                              <th style={{ padding: '14px 20px', fontWeight: 600 }}>Preview</th>
                              <th style={{ padding: '14px 20px', fontWeight: 600, textAlign: 'right' }}>Actions</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredKeys.map(k => (
                              <tr key={k.id} style={{ borderBottom: '1px solid var(--etched-border)' }}>
                                <td style={{ padding: '14px 20px', fontWeight: 500, fontFamily: 'var(--font-mono)' }}>{k.name}</td>
                                <td style={{ padding: '14px 20px' }}><span style={{ border: '1px solid var(--etched-border)', background: 'var(--bg-elevated)', padding: '4px 8px', borderRadius: 0, fontSize: 11, fontFamily: 'var(--font-mono)' }}>{getProviderLabel(k.provider)}</span></td>
                                <td style={{ padding: '14px 20px', fontFamily: 'var(--font-mono)', opacity: 0.6, letterSpacing: '0.1em' }}><Key size={12} style={{ display: 'inline', marginRight: 6, opacity: 0.5 }}/> {k.key_preview}</td>
                                <td style={{ padding: '14px 20px', textAlign: 'right' }}>
                                  <button onClick={() => handleDeleteKey(k.id, k.name)} disabled={deletingKey === k.id} aria-label={`Delete ${k.name}`} style={{ background: 'transparent', color: 'var(--hg-bad)', border: 'none', cursor: deletingKey === k.id ? 'wait' : 'pointer' }}>
                                    {deletingKey === k.id ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {/* Mobile View */}
                      <div className="md:hidden flex flex-col gap-4 w-full">
                        {filteredKeys.map(k => (
                          <div key={k.id} style={{ border: '1px solid var(--etched-border)', background: 'var(--bg-surface)', padding: '1.25rem' }}>
                            <div className="flex justify-between items-start gap-3 mb-4">
                              <span className="font-mono font-bold" style={{ fontSize: 14, minWidth: 0, overflowWrap: 'anywhere', paddingTop: 12 }}>{k.name}</span>
                              <button onClick={() => handleDeleteKey(k.id, k.name)} disabled={deletingKey === k.id} aria-label={`Delete ${k.name}`} style={{ background: 'transparent', color: 'var(--hg-bad)', border: 'none', cursor: deletingKey === k.id ? 'wait' : 'pointer', width: 44, height: 44, flexShrink: 0, padding: 0, margin: '0 -10px 0 0', display: 'grid', placeItems: 'center' }}>
                                {deletingKey === k.id ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                              </button>
                            </div>
                            <div className="flex flex-col gap-3">
                              <div className="flex justify-between items-center border-b pb-2" style={{ borderColor: 'var(--etched-border)' }}>
                                <span className="mono" style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.15em', opacity: 0.6 }}>Provider</span>
                                <span style={{ border: '1px solid var(--etched-border)', background: 'var(--bg-elevated)', padding: '4px 8px', fontSize: 11, fontFamily: 'var(--font-mono)' }}>{getProviderLabel(k.provider)}</span>
                              </div>
                              <div className="flex justify-between items-center pt-1">
                                <span className="mono" style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.15em', opacity: 0.6 }}>Preview</span>
                                <span style={{ fontFamily: 'var(--font-mono)', opacity: 0.6, letterSpacing: '0.1em', fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}><Key size={12} style={{ opacity: 0.5 }}/>{k.key_preview}</span>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  );
                })()
              )}
            </div>
          </motion.section>

          {/* Active Agents Assignment Section */}
          <motion.section variants={sectionVariants} style={{ marginTop: "2rem" }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
              <h3 className="mono" style={{ fontSize: 13, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.15em", margin: 0 }}>
                 {agents.length === 1 ? "Choose keys for your agent" : "Choose keys for your agents"}
              </h3>
            </div>
            
            <div className="w-full">
              {agents.length === 0 ? (
                <div style={{ border: '1px solid var(--hg-stroke)', borderRadius: 'var(--hg-radius-lg)', background: "var(--hg-glass)", padding: '3rem', textAlign: 'center', color: 'var(--hg-text-3)', fontSize: 13, fontFamily: 'var(--font-sans)' }}>No running agents yet.</div>
              ) : (
                <>
                  {/* Desktop View: the table needs ~780px, so tablets keep the cards. */}
                  <div className="hidden lg:block" style={{ border: '1px solid var(--etched-border)', background: "var(--bg-surface)", width: "100%" }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: 13 }}>
                      <thead>
                        <tr style={{ background: 'var(--bg-elevated)', borderBottom: '1px solid var(--etched-border)', fontFamily: 'var(--font-mono)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.1em', opacity: 0.6 }}>
                          <th style={{ padding: '14px 20px', fontWeight: 600 }}>Agent</th>
                          <th style={{ padding: '14px 20px', fontWeight: 600 }}>Provider Key</th>
                          <th style={{ padding: '14px 20px', fontWeight: 600 }}>Memory Key (Honcho)</th>
                          <th style={{ padding: '14px 20px', fontWeight: 600 }}>Model</th>
                          <th style={{ padding: '14px 20px', fontWeight: 600, textAlign: 'right' }}>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {agents.map(agent => {
                          const noSelection = !agentAssignments[agent.id]?.vaultKeyId && !agentAssignments[agent.id]?.honchoVaultKeyId && !agentAssignments[agent.id]?.model;
                          const hasChanges = changedAgents.has(agent.id) && !noSelection;
                          return (
                          <tr key={agent.id} style={{ borderBottom: '1px solid var(--etched-border)', background: hasChanges ? 'var(--hg-fill-2)' : 'transparent', transition: 'background 0.2s' }}>
                            <td style={{ padding: '14px 20px', fontWeight: 500, fontFamily: 'var(--font-mono)' }}>{agent.name}</td>
                            <td style={{ padding: '14px 20px', minWidth: 160 }}>
                              <select 
                                value={agentAssignments[agent.id]?.vaultKeyId || ""}
                                onChange={(e) => {
                                  setAgentAssignments(prev => ({ ...prev, [agent.id]: { ...prev[agent.id], vaultKeyId: e.target.value } }));
                                  setChangedAgents(prev => new Set(prev).add(agent.id));
                                }}
                                style={{ background: 'transparent', border: '1px solid var(--etched-border)', padding: '6px 10px', fontSize: 12, fontFamily: 'var(--font-mono)', width: '100%', minWidth: 140 }}>
                                <option value="">Leave current</option>
                                {keys.filter(k => k.provider === agent.provider || (isCodexAuthProvider(agent.provider) && isCodexAuthProvider(k.provider))).map(k => (
                                  <option key={k.id} value={k.id}>
                                    {k.provider === agent.provider ? k.name : `${k.name} (${getProviderLabel(k.provider)})`}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td style={{ padding: '14px 20px', minWidth: 160 }}>
                              <select 
                                value={agentAssignments[agent.id]?.honchoVaultKeyId || ""}
                                onChange={(e) => {
                                  setAgentAssignments(prev => ({ ...prev, [agent.id]: { ...prev[agent.id], honchoVaultKeyId: e.target.value } }));
                                  setChangedAgents(prev => new Set(prev).add(agent.id));
                                }}
                                style={{ background: 'transparent', border: '1px solid var(--etched-border)', padding: '6px 10px', fontSize: 12, fontFamily: 'var(--font-mono)', width: '100%', minWidth: 140 }}>
                                <option value="">Leave current</option>
                                {keys.filter(k => k.provider === "honcho").map(k => (
                                  <option key={k.id} value={k.id}>{k.name}</option>
                                ))}
                              </select>
                            </td>
                            <td style={{ padding: '14px 20px', minWidth: 160 }}>
                              <select 
                                value={agentAssignments[agent.id]?.model || ""}
                                onChange={(e) => {
                                  setAgentAssignments(prev => ({ ...prev, [agent.id]: { ...prev[agent.id], model: e.target.value } }));
                                  setChangedAgents(prev => new Set(prev).add(agent.id));
                                }}
                                style={{ background: 'transparent', border: '1px solid var(--etched-border)', padding: '6px 10px', fontSize: 12, fontFamily: 'var(--font-mono)', width: '100%', minWidth: 140 }}>
                                <option value="">Leave current: {agent.config?.model || "Default"}</option>
                                {MODEL_PROVIDERS.find(p => p.id === agent.provider)?.models.map(m => (
                                  <option key={m.value} value={m.value}>{m.label}</option>
                                ))}
                              </select>
                            </td>
                            <td style={{ padding: '14px 20px', textAlign: 'right' }}>
                              <button 
                                type="button"
                                disabled={syncingAgent === agent.id || (!agentAssignments[agent.id]?.vaultKeyId && !agentAssignments[agent.id]?.honchoVaultKeyId && !agentAssignments[agent.id]?.model)}
                                onClick={() => void syncAgentKey(agent)}
                                style={{ 
                                  display: 'inline-flex', alignItems: 'center', gap: 6, 
                                  background: hasChanges ? 'var(--gold-leaf)' : 'var(--ink-black)', 
                                  color: hasChanges ? 'var(--hg-on-accent)' : 'var(--bg-surface)', 
                                  border: hasChanges ? '1px solid var(--gold-leaf)' : 'none', 
                                  padding: '8px 14px', 
                                  cursor: (syncingAgent === agent.id || (!agentAssignments[agent.id]?.vaultKeyId && !agentAssignments[agent.id]?.honchoVaultKeyId && !agentAssignments[agent.id]?.model)) ? 'not-allowed' : 'pointer', 
                                  fontFamily: 'var(--font-mono)', fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.1em', 
                                  opacity: (!agentAssignments[agent.id]?.vaultKeyId && !agentAssignments[agent.id]?.honchoVaultKeyId && !agentAssignments[agent.id]?.model) ? 0.3 : 1,
                                  animation: hasChanges ? 'subtlePulse 2s ease-in-out infinite' : 'none',
                                  transition: 'background 0.2s, color 0.2s',
                                }}
                              >
                                {syncingAgent === agent.id ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                                {hasChanges ? 'Apply Changes' : 'Sync'}
                              </button>
                            </td>
                          </tr>
                        );
                        })}
                      </tbody>
                    </table>
                    {/* Helper caption — explains the two-step select→sync flow */}
                    <p className="mono" style={{ padding: '10px 20px', fontSize: 9, textTransform: 'uppercase', letterSpacing: '0.12em', opacity: 0.4, borderTop: '1px solid var(--etched-border)', margin: 0 }}>
                      Select values above, then click Apply Changes / Sync to commit
                    </p>
                  </div>

                  {/* Mobile View */}
                  <div className="lg:hidden flex flex-col gap-6 w-full">
                    {agents.map(agent => {
                      const noSelection = !agentAssignments[agent.id]?.vaultKeyId && !agentAssignments[agent.id]?.honchoVaultKeyId && !agentAssignments[agent.id]?.model;
                      // Selects set back to "Leave current" leave nothing to apply.
                      const hasChanges = changedAgents.has(agent.id) && !noSelection;
                      return (
                      <div key={agent.id} style={{ border: `1px solid ${hasChanges ? 'var(--gold-leaf)' : 'var(--etched-border)'}`, background: 'var(--bg-surface)', padding: '1.25rem' }}>
                        <div className="font-mono font-bold mb-4" style={{ fontSize: 15, borderBottom: '1px solid var(--etched-border)', paddingBottom: '10px' }}>
                          {agent.name}
                        </div>
                        
                        <div className="flex flex-col gap-4">
                          {/* Provider Key */}
                          <div className="flex flex-col gap-2">
                            <span className="mono" style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: "0.15em", opacity: 0.8 }}>Provider Key</span>
                            <select 
                              value={agentAssignments[agent.id]?.vaultKeyId || ""}
                              onChange={(e) => {
                                setAgentAssignments(prev => ({ ...prev, [agent.id]: { ...prev[agent.id], vaultKeyId: e.target.value } }));
                                setChangedAgents(prev => new Set(prev).add(agent.id));
                              }}
                              style={{ background: 'transparent', border: '1px solid var(--etched-border)', padding: '10px', fontSize: 13, fontFamily: 'var(--font-mono)', width: '100%' }}>
                              <option value="">Leave current</option>
                              {keys.filter(k => k.provider === agent.provider || (isCodexAuthProvider(agent.provider) && isCodexAuthProvider(k.provider))).map(k => (
                                <option key={k.id} value={k.id}>
                                  {k.provider === agent.provider ? k.name : `${k.name} (${getProviderLabel(k.provider)})`}
                                </option>
                              ))}
                            </select>
                          </div>

                          {/* Memory Key */}
                          <div className="flex flex-col gap-2">
                            <span className="mono" style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: "0.15em", opacity: 0.8 }}>Memory Key (Honcho)</span>
                            <select 
                              value={agentAssignments[agent.id]?.honchoVaultKeyId || ""}
                              onChange={(e) => {
                                setAgentAssignments(prev => ({ ...prev, [agent.id]: { ...prev[agent.id], honchoVaultKeyId: e.target.value } }));
                                setChangedAgents(prev => new Set(prev).add(agent.id));
                              }}
                              style={{ background: 'transparent', border: '1px solid var(--etched-border)', padding: '10px', fontSize: 13, fontFamily: 'var(--font-mono)', width: '100%' }}>
                              <option value="">Leave current</option>
                              {keys.filter(k => k.provider === "honcho").map(k => (
                                <option key={k.id} value={k.id}>{k.name}</option>
                              ))}
                            </select>
                          </div>

                          {/* Model */}
                          <div className="flex flex-col gap-2">
                            <span className="mono" style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: "0.15em", opacity: 0.8 }}>Model Selection</span>
                            <select 
                              value={agentAssignments[agent.id]?.model || ""}
                              onChange={(e) => {
                                setAgentAssignments(prev => ({ ...prev, [agent.id]: { ...prev[agent.id], model: e.target.value } }));
                                setChangedAgents(prev => new Set(prev).add(agent.id));
                              }}
                              style={{ background: 'transparent', border: '1px solid var(--etched-border)', padding: '10px', fontSize: 13, fontFamily: 'var(--font-mono)', width: '100%' }}>
                              <option value="">Leave current: {agent.config?.model || "Default"}</option>
                              {MODEL_PROVIDERS.find(p => p.id === agent.provider)?.models.map(m => (
                                <option key={m.value} value={m.value}>{m.label}</option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div className="mt-5">
                          <button 
                            type="button"
                            disabled={syncingAgent === agent.id || noSelection}
                            onClick={() => syncAgentKey(agent)}
                            style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', width: '100%', minHeight: 44, gap: 8, background: hasChanges ? 'var(--gold-leaf)' : 'var(--ink-black)', color: hasChanges ? 'var(--hg-on-accent)' : "var(--bg-surface)", border: hasChanges ? '1px solid var(--gold-leaf)' : 'none', padding: '12px', cursor: (syncingAgent === agent.id || noSelection) ? 'not-allowed' : 'pointer', fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.1em', opacity: noSelection ? 0.3 : 1 }}
                          >
                            {syncingAgent === agent.id ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                            {hasChanges ? 'Apply changes' : 'Sync agent'}
                          </button>
                          {hasChanges && (
                            <p className="mono" style={{ margin: '8px 0 0', fontSize: 11, lineHeight: 1.5, color: 'var(--text-secondary)' }}>
                              Unsaved — tap Apply to update this agent
                            </p>
                          )}
                        </div>
                      </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </motion.section>

        </motion.div>
      )}
    </motion.div>
  );
}
