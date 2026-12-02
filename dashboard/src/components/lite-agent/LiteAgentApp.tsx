"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Bell,
  Brain,
  Check,
  Clock,
  Cloud,
  Cpu,
  KeyRound,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  Send,
  Settings2,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import { splitIntoBubbles } from "@/lib/lite-agents/bubbles";
import { AGENT_PACKS } from "@/lib/lite-agents/packs";

/**
 * Calm, 1-to-1 Personal Agent workspace:
 * - Natural multi-bubble replies with gentle typing pauses between beats
 * - Proactive daily check-ins (morning brief, midday nudge, evening wrap)
 * - Simple connection drawer for Telegram, WhatsApp, Discord, and webhooks
 * - Shared memory across personal and work agents
 */

interface Allowance {
  day: string;
  used: number;
  limit: number;
}

interface EntitlementSummary {
  tier: "paid" | "starter" | "builder" | null;
  maxAgents: number;
  dailyCronQuota: number;
  veniceBoostActive: boolean;
  managedVeniceAvailableMicroUsd: number;
  starterAllowance: {
    claimed: boolean;
    remainingMicroUsd: number;
    remainingDailyMicroUsd?: number;
  };
}

interface Me {
  agents: Array<{ id: string; name: string; createdAt: string }>;
  allowance: Allowance;
  limits: { maxAgents: number; maxSessions: number };
  modelsConfigured: boolean;
  entitlement?: EntitlementSummary;
}

interface ComputeTarget {
  id: string;
  kind: "home_computer" | "gvisor_sandbox" | "cloud_computer";
  name: string;
  label?: string;
  online: boolean;
  status?: string;
}

interface Agent {
  id: string;
  name: string;
  persona: string;
  usesOwnKey: boolean;
  ownKeyModel: string | null;
  sharedMemoryConnected?: boolean;
  sharedMemoryBackend?: "gbrain" | "hivra_pg" | "memory_worker" | null;
  compute?: {
    canUseHomeComputer: boolean;
    canUseCloudSandbox: boolean;
    targets: ComputeTarget[];
  };
  channels?: {
    telegramConnected: boolean;
    whatsappConnected: boolean;
    discordConnected?: boolean;
    webhookConnected?: boolean;
  };
  notes: Array<{ id: number; text: string }>;
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
}

interface BackgroundTask {
  id: string;
  sessionId: string;
  title: string;
  status: "queued" | "running" | "awaiting_approval" | "completed" | "failed" | "cancelled";
  approvalSummary: string | null;
  result: string | null;
}

interface ScheduleItem {
  id: string;
  title: string;
  prompt: string;
  intervalMinutes: number;
  channel: "web" | "telegram" | "discord" | "webhook";
  enabled: boolean;
  nextRunAt: number;
  lastRunAt: number | null;
}

interface Message {
  id: number | string;
  role: "user" | "assistant";
  content: string;
  bubbles?: string[];
  animate?: boolean;
}

type DrawerTab = "agent" | "channels" | "checkins" | "credits";

const API = "/api/lite-agents";

const ERRORS: Record<string, string> = {
  daily_limit: "You hit today's starter pace limit. It resets tomorrow, or add Hivra credits or your own key in Settings.",
  starter_daily_cap_reached: "You hit today's starter pace limit. It resets tomorrow, or add Hivra credits in Billing or your own key in Settings.",
  cron_daily_limit: "You used all of today's check-ins. They reset tomorrow.",
  model_unavailable: "The model didn't answer. Nothing was counted, so try again in a moment.",
  own_key_failed: "Your own model key didn't answer. Check it in Settings.",
  own_key_required: "Add your own model key in Settings before choosing it here.",
  inference_selection_required: "Choose how to run this chat before sending.",
  invalid_managed_request: "Keep this message under 1,000 characters.",
  managed_credits_required: "Your Hivra credit balance is too low for this reply. Add credits in Billing or switch to your own key.",
  managed_request_already_used: "That message already went through. Check the thread before sending again.",
  managed_reply_failed: "No reply came back just now. Check the thread and try again.",
  no_model_configured: "Cloud replies aren't switched on here yet. Add your own key in Settings to start chatting.",
  not_configured: "Cloud replies aren't switched on here yet.",
  agent_limit: "You've reached the agent limit for your current plan.",
  session_limit: "This agent has reached its chat limit. Delete an old chat to start a fresh one.",
  worker_unreachable: "Couldn't reach your agent. Try again in a moment.",
};

const CHECKIN_PRESETS = [
  {
    title: "Morning brief",
    prompt: "Check what you remember about my current goals and send me a short, crisp 3-point plan for today.",
    intervalMinutes: 1440,
  },
  {
    title: "Midday check-in",
    prompt: "Ask me one quick question about my main priority today and help me clear whatever is blocking it.",
    intervalMinutes: 1440,
  },
  {
    title: "Evening wrap",
    prompt: "Help me close out today in 60 seconds: ask what got done and what should move to tomorrow.",
    intervalMinutes: 1440,
  },
] as const;

const STARTER_PROMPTS = [
  "Help me plan today in 3 bullet points",
  "Remember how I like to work and communicate",
  "Let's set up a quick morning check-in",
] as const;

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = typeof data?.error === "string" ? data.error : "unknown";
    const error = new Error(ERRORS[code] ?? "Something went wrong. Try again.") as Error & { code?: string; data?: unknown };
    error.code = code;
    error.data = data;
    throw error;
  }
  return data as T;
}

const PANEL: React.CSSProperties = {
  border: "1px solid var(--etched-border)",
  background: "var(--hg-fill-1)",
  borderRadius: 18,
};

const BUTTON: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  minHeight: 36,
  padding: "0 13px",
  borderRadius: 999,
  border: "1px solid var(--etched-border)",
  background: "transparent",
  color: "var(--text-primary)",
  fontSize: 13,
  fontWeight: 600,
  cursor: "pointer",
};

const PRIMARY: React.CSSProperties = {
  ...BUTTON,
  background: "var(--text-primary)",
  color: "var(--bg-primary, #fff)",
  border: "none",
};

const INPUT: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "10px 12px",
  borderRadius: 12,
  border: "1px solid var(--etched-border)",
  background: "var(--hg-fill-1)",
  color: "var(--text-primary)",
  fontSize: 14,
  fontFamily: "inherit",
};

function formatUsdFromMicro(microUsd: number): string {
  const flooredCents = Math.floor(Math.max(0, microUsd) / 10_000);
  return `$${(flooredCents / 100).toFixed(2)}`;
}

function BubbleGroup({ message, agentName }: { message: Message; agentName: string }) {
  const allBubbles = useMemo(
    () =>
      message.role === "assistant"
        ? message.bubbles && message.bubbles.length > 0
          ? message.bubbles
          : splitIntoBubbles(message.content)
        : [message.content],
    [message.role, message.bubbles, message.content],
  );

  const shouldStagger = Boolean(
    message.animate &&
      message.role === "assistant" &&
      allBubbles.length > 1 &&
      !allBubbles.some((b) => b.includes("```") || b.includes("\n|")),
  );

  const [visibleCount, setVisibleCount] = useState(shouldStagger ? 1 : allBubbles.length);

  useEffect(() => {
    if (!shouldStagger || visibleCount >= allBubbles.length) return;
    const nextText = allBubbles[visibleCount] ?? "";
    const delay = Math.min(550, Math.max(260, nextText.length * 6));
    const timer = window.setTimeout(() => {
      setVisibleCount((c) => Math.min(allBubbles.length, c + 1));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [shouldStagger, visibleCount, allBubbles]);

  const shown = allBubbles.slice(0, visibleCount);
  const stillTyping = visibleCount < allBubbles.length;

  return (
    <div
      style={{
        justifySelf: message.role === "user" ? "end" : "start",
        display: "grid",
        gap: 6,
        maxWidth: "min(82%, 620px)",
      }}
    >
      {shown.map((bubble, idx) => (
        <div
          key={`${message.id}-${idx}`}
          style={{
            padding: "11px 15px",
            borderRadius: message.role === "user" ? "18px 18px 6px 18px" : "18px 18px 18px 6px",
            fontSize: 14,
            lineHeight: 1.55,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            background: message.role === "user" ? "var(--text-primary)" : "var(--hg-fill-2, var(--hg-fill-1))",
            color: message.role === "user" ? "var(--bg-primary, #fff)" : "var(--text-primary)",
            border: message.role === "user" ? "none" : "1px solid var(--etched-border)",
          }}
        >
          {bubble}
        </div>
      ))}
      {stillTyping && (
        <div style={{ display: "inline-flex", gap: 6, alignItems: "center", fontSize: 12, color: "var(--text-muted)", paddingLeft: 4 }}>
          <Loader2 size={12} className="animate-spin" /> {agentName} is typing...
        </div>
      )}
    </div>
  );
}

function AllowanceLine({
  allowance,
  ownKey,
  entitlement,
}: {
  allowance: Allowance | null;
  ownKey: boolean;
  entitlement?: EntitlementSummary;
}) {
  if (ownKey) return <span>Using your own model key</span>;
  if (entitlement) {
    const starter = entitlement.starterAllowance;
    const starterDailyReady =
      starter.remainingDailyMicroUsd === undefined || starter.remainingDailyMicroUsd > 0;
    if (starter.remainingMicroUsd > 0 && starterDailyReady) {
      if (starter.claimed && starter.remainingMicroUsd < 1_000_000) {
        return <span>Starter credits included ({formatUsdFromMicro(starter.remainingMicroUsd)} left)</span>;
      }
      return <span>Starter credits included</span>;
    }
    if (entitlement.managedVeniceAvailableMicroUsd > 0) {
      return <span>Hivra credits ready ({formatUsdFromMicro(entitlement.managedVeniceAvailableMicroUsd)})</span>;
    }
    if (starter.claimed && starter.remainingMicroUsd > 0 && starter.remainingDailyMicroUsd === 0) {
      return <span>Starter pace limit reached for today. Resets tomorrow, or add credits in Billing.</span>;
    }
    return <span>No Hivra credits left. Add credits in Billing or use your own key.</span>;
  }
  if (!allowance) return null;
  const left = Math.max(allowance.limit - allowance.used, 0);
  return <span>{left} starter replies left today</span>;
}

function CreateAgent({ onCreated }: { onCreated: (agent: Agent) => void }) {
  const [name, setName] = useState("");
  const [persona, setPersona] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { agent } = await api<{ agent: Agent }>("POST", "/agents", { name: name.trim(), persona: persona.trim() });
      onCreated(agent);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={create} style={{ ...PANEL, padding: "2rem clamp(1rem, 4vw, 2rem)", display: "grid", gap: 16, maxWidth: 560, margin: "0 auto" }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--text-secondary)", fontSize: 13 }}>
        <Sparkles size={15} /> Your personal cloud agent
      </span>
      <h1 className="serif" style={{ fontSize: "1.85rem", fontWeight: 600, margin: 0, lineHeight: 1.15 }}>
        Name your agent and start talking
      </h1>
      <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 14, lineHeight: 1.6 }}>
        It stays ready in the cloud, remembers how you work, checks in on your schedule, and texts you on Telegram, WhatsApp, or Discord.
      </p>
      <div style={{ display: "grid", gap: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>Start from a preset</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {AGENT_PACKS.map((pack) => (
            <button
              key={pack.id}
              type="button"
              style={{ ...BUTTON, minHeight: 32, padding: "0 11px", fontSize: 12 }}
              onClick={() => {
                setName(pack.defaultName);
                setPersona(pack.persona);
              }}
              title={pack.tagline}
            >
              {pack.name}
            </button>
          ))}
        </div>
      </div>
      <label style={{ display: "grid", gap: 6, fontSize: 13, fontWeight: 600 }}>
        Name
        <input style={INPUT} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Pip" autoFocus />
      </label>
      <label style={{ display: "grid", gap: 6, fontSize: 13, fontWeight: 600 }}>
        <span>
          How should it talk to you? <span style={{ fontWeight: 400, color: "var(--text-muted)" }}>Optional</span>
        </span>
        <textarea
          style={{ ...INPUT, minHeight: 88, resize: "vertical" }}
          value={persona}
          onChange={(e) => setPersona(e.target.value)}
          maxLength={4000}
          placeholder="Warm, sharp, and brief. Help me plan my mornings and keep track of open loops."
        />
      </label>
      {error && <p style={{ margin: 0, color: "var(--danger, #c0392b)", fontSize: 13 }}>{error}</p>}
      <button type="submit" style={{ ...PRIMARY, minHeight: 44 }} disabled={busy || !name.trim()}>
        {busy ? <Loader2 size={16} className="animate-spin" /> : null} Create my agent
      </button>
    </form>
  );
}

function SettingsDrawer({
  agent,
  entitlement,
  schedules,
  scheduleUsage,
  initialTab,
  onChange,
  onSchedulesChanged,
  onDeleted,
  onClose,
}: {
  agent: Agent;
  entitlement?: EntitlementSummary;
  schedules: ScheduleItem[];
  scheduleUsage: { usedToday: number; dailyLimit: number };
  initialTab: DrawerTab;
  onChange: (agent: Agent) => void;
  onSchedulesChanged: () => Promise<void>;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<DrawerTab>(initialTab);
  const [name, setName] = useState(agent.name);
  const [persona, setPersona] = useState(agent.persona);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");

  // Channels state
  const [tgToken, setTgToken] = useState("");
  const [tgSecret, setTgSecret] = useState("");
  const [waPhoneId, setWaPhoneId] = useState("");
  const [waAccessToken, setWaAccessToken] = useState("");
  const [waAppSecret, setWaAppSecret] = useState("");
  const [waVerifyToken, setWaVerifyToken] = useState("");
  const [dcSecret, setDcSecret] = useState("");
  const [dcBotToken, setDcBotToken] = useState("");
  const [dcChannelId, setDcChannelId] = useState("");
  const [whSecret, setWhSecret] = useState("");
  const [whOutbound, setWhOutbound] = useState("");
  const [computerLabel, setComputerLabel] = useState("My computer");
  const [installCommand, setInstallCommand] = useState<string | null>(null);

  // Check-ins state
  const [schedTitle, setSchedTitle] = useState("");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [schedInterval, setSchedInterval] = useState(1440);
  const [schedChannel, setSchedChannel] = useState<"web" | "telegram" | "discord" | "webhook">("web");

  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const run = async (work: () => Promise<void>, done: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await work();
      setMessage(done);
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const patch = (body: Record<string, unknown>, done: string) =>
    run(async () => {
      const { agent: next } = await api<{ agent: Agent }>("PATCH", `/agents/${agent.id}`, body);
      onChange(next);
    }, done);

  const brainActive = agent.sharedMemoryBackend === "gbrain" || agent.sharedMemoryBackend === "hivra_pg";

  const toggleSharedMemory = (enable: boolean) =>
    run(async () => {
      const res = await fetch("/api/account/shared-memory", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          enable
            ? { action: "opt_in", autoJoinPersonalDefault: true }
            : { action: "opt_out", pauseOnly: true },
        ),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: unknown };
      if (!res.ok) {
        throw new Error(typeof data.error === "string" ? data.error : "Could not update shared memory.");
      }
      const { agent: next } = await api<{ agent: Agent }>("GET", `/agents/${agent.id}`);
      onChange(next);
    }, enable ? "Shared memory is on." : "Shared memory is off.");

  const enrollHomeComputer = () =>
    run(async () => {
      const res = await fetch("/api/hivra/bridge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "enroll", label: computerLabel.trim() || "My computer" }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        data?: { command?: string };
        error?: string;
      };
      if (!res.ok || !payload.success || !payload.data?.command) {
        throw new Error(payload.error || "Could not create setup command.");
      }
      setInstallCommand(payload.data.command);
    }, "Paste the command below on your computer to connect it.");

  const createSchedule = (title: string, prompt: string, intervalMinutes: number, channel: "web" | "telegram" | "discord" | "webhook") =>
    run(async () => {
      await api("POST", `/agents/${agent.id}/schedules`, { title, prompt, intervalMinutes, channel });
      await onSchedulesChanged();
      setSchedTitle("");
      setSchedPrompt("");
    }, "Check-in added.");

  return (
    <aside style={{ ...PANEL, padding: "1.25rem", display: "grid", gap: 16, alignContent: "start" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <strong style={{ fontSize: 15 }}>Customize {agent.name}</strong>
        <button type="button" onClick={onClose} style={{ ...BUTTON, minHeight: 30, padding: "0 8px" }} aria-label="Close settings">
          <X size={15} />
        </button>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {(
          [
            ["agent", "Agent"],
            ["channels", "Channels"],
            ["checkins", "Check-ins"],
            ["credits", "Credits"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            style={{
              ...BUTTON,
              minHeight: 30,
              padding: "0 11px",
              fontSize: 12,
              background: tab === id ? "var(--text-primary)" : "transparent",
              color: tab === id ? "var(--bg-primary, #fff)" : "var(--text-primary)",
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "agent" && (
        <div style={{ display: "grid", gap: 16 }}>
          <section style={{ display: "grid", gap: 8 }}>
            <label style={{ display: "grid", gap: 6, fontSize: 13, fontWeight: 600 }}>
              Name
              <input style={INPUT} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            </label>
            <label style={{ display: "grid", gap: 6, fontSize: 13, fontWeight: 600 }}>
              Personality and instructions
              <textarea style={{ ...INPUT, minHeight: 90, resize: "vertical" }} value={persona} onChange={(e) => setPersona(e.target.value)} maxLength={4000} />
            </label>
            <button type="button" style={BUTTON} disabled={busy || !name.trim()} onClick={() => patch({ name: name.trim(), persona: persona.trim() }, "Saved.")}>
              Save changes
            </button>
          </section>

          <section style={{ display: "grid", gap: 10 }}>
            <strong style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Brain size={14} /> What it remembers
            </strong>
            <div
              style={{
                border: "1px solid var(--etched-border)",
                borderRadius: 10,
                padding: "0.75rem 0.85rem",
                display: "grid",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: 12.5 }}>
                  {agent.sharedMemoryBackend === "gbrain"
                    ? "Connected to GBrain"
                    : agent.sharedMemoryBackend === "hivra_pg"
                      ? "Connected to shared memory"
                      : "Shared memory is off"}
                </strong>
              </div>
              <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                Share memories across your personal agent, cloud agents, and GBrain.
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                {brainActive ? (
                  <button
                    type="button"
                    style={{ ...BUTTON, minHeight: 30, padding: "0 10px", fontSize: 12 }}
                    disabled={busy}
                    onClick={() => void toggleSharedMemory(false)}
                  >
                    Turn off
                  </button>
                ) : (
                  <button
                    type="button"
                    style={{ ...PRIMARY, minHeight: 30, padding: "0 12px", fontSize: 12 }}
                    disabled={busy}
                    onClick={() => void toggleSharedMemory(true)}
                  >
                    Turn on shared memory
                  </button>
                )}
                <Link
                  href="/dashboard/settings/memory"
                  style={{ fontSize: 12, color: "var(--text-secondary)", textDecoration: "underline" }}
                >
                  GBrain &amp; memory settings
                </Link>
              </div>
            </div>
            {agent.notes.length === 0 ? (
              <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>Nothing saved yet. Tell it what matters to you in chat and it keeps it.</p>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
                {agent.notes.map((note) => (
                  <li key={note.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13, lineHeight: 1.5 }}>
                    <span style={{ flex: 1 }}>{note.text}</span>
                    <button
                      type="button"
                      aria-label="Forget this"
                      style={{ ...BUTTON, minHeight: 28, padding: "0 6px", border: "none" }}
                      disabled={busy}
                      onClick={() => patch({ deleteNote: note.id }, "Forgotten.")}
                    >
                      <Trash2 size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <button
            type="button"
            style={{ ...BUTTON, color: "var(--danger, #c0392b)" }}
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`Delete ${agent.name} and everything it remembers? This can't be undone.`)) return;
              void run(async () => {
                await api("DELETE", `/agents/${agent.id}`);
                onDeleted();
              }, "Deleted.");
            }}
          >
            Delete this agent
          </button>
        </div>
      )}

      {tab === "channels" && (
        <div style={{ display: "grid", gap: 16 }}>
          <section style={{ display: "grid", gap: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Cpu size={14} /> Computer &amp; Sandbox
              </strong>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                {agent.compute?.targets?.length
                  ? `${agent.compute.targets.length} connected`
                  : "Not connected"}
              </span>
            </div>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Let {agent.name} run commands on your own computer (with your OK) or on a Hivra Cloud computer or sandbox, while keeping this same chat and memory.
            </p>
            {agent.compute?.targets && agent.compute.targets.length > 0 && (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
                {agent.compute.targets.map((t) => (
                  <li
                    key={t.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: 12,
                      padding: "6px 8px",
                      borderRadius: 8,
                      border: "1px solid var(--etched-border)",
                    }}
                  >
                    <span>
                      <strong>{t.name}</strong>{" "}
                      <span style={{ color: "var(--text-secondary)" }}>
                        ({t.label || (t.kind === "gvisor_sandbox" ? "gVisor sandbox" : t.kind === "cloud_computer" ? "Cloud computer" : "Home computer")})
                      </span>
                    </span>
                    <span style={{ color: t.online ? "#22c55e" : "var(--text-secondary)" }}>
                      {t.online ? "Ready" : t.status || "Offline"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {agent.compute?.canUseHomeComputer && (
              <div style={{ display: "grid", gap: 6 }}>
                <input
                  style={INPUT}
                  value={computerLabel}
                  onChange={(e) => setComputerLabel(e.target.value)}
                  placeholder="Computer name (e.g. Ash's MacBook)"
                  maxLength={80}
                />
                <button
                  type="button"
                  style={BUTTON}
                  disabled={busy}
                  onClick={() => void enrollHomeComputer()}
                >
                  Connect my computer
                </button>
                {installCommand && (
                  <div style={{ display: "grid", gap: 4 }}>
                    <code
                      style={{
                        fontSize: 11,
                        padding: 8,
                        borderRadius: 8,
                        border: "1px solid var(--etched-border)",
                        wordBreak: "break-all",
                      }}
                    >
                      {installCommand}
                    </code>
                    <button
                      type="button"
                      style={{ ...BUTTON, minHeight: 28, fontSize: 11 }}
                      onClick={() => void navigator.clipboard?.writeText(installCommand)}
                    >
                      Copy setup command
                    </button>
                  </div>
                )}
              </div>
            )}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              {agent.compute?.canUseCloudSandbox ? (
                <Link
                  href="/dashboard/launch?kind=computer&start=1"
                  style={{ ...BUTTON, minHeight: 30, fontSize: 12, textDecoration: "none" }}
                >
                  Launch cloud computer
                </Link>
              ) : !agent.compute?.canUseHomeComputer ? (
                <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                  Unlock connecting your own computer on Builder ($25) or a Hivra Cloud computer on Pro, Power, or Command.{" "}
                  <Link href="/dashboard/billing" style={{ color: "var(--text-primary)", textDecoration: "underline" }}>
                    View plans
                  </Link>
                </p>
              ) : (
                <Link
                  href="/dashboard/billing"
                  style={{ fontSize: 12, color: "var(--text-secondary)", textDecoration: "underline" }}
                >
                  Upgrade for Hivra Cloud computers
                </Link>
              )}
            </div>
          </section>

          <section style={{ display: "grid", gap: 8, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13 }}>Telegram</strong>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                {agent.channels?.telegramConnected ? "Connected" : "Not connected"}
              </span>
            </div>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Create a bot with @BotFather, paste the token below, and pick a secret phrase (16+ characters).
            </p>
            <input style={INPUT} value={tgToken} onChange={(e) => setTgToken(e.target.value)} placeholder="Telegram bot token" type="password" autoComplete="off" />
            <input style={INPUT} value={tgSecret} onChange={(e) => setTgSecret(e.target.value)} placeholder="Webhook secret (16+ chars)" type="password" autoComplete="off" />
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                style={BUTTON}
                disabled={busy || !tgToken.trim() || tgSecret.trim().length < 16}
                onClick={() =>
                  patch({ telegram: { botToken: tgToken.trim(), webhookSecret: tgSecret.trim() } }, "Telegram connected.").then(() => {
                    setTgToken("");
                    setTgSecret("");
                  })
                }
              >
                <Send size={13} /> Connect Telegram
              </button>
              {agent.channels?.telegramConnected && (
                <button type="button" style={BUTTON} disabled={busy} onClick={() => patch({ telegram: null }, "Telegram disconnected.")}>
                  Disconnect
                </button>
              )}
            </div>
          </section>

          <section style={{ display: "grid", gap: 8, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13 }}>WhatsApp</strong>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                {agent.channels?.whatsappConnected ? "Connected" : "Not connected"}
              </span>
            </div>
            <input style={INPUT} value={waPhoneId} onChange={(e) => setWaPhoneId(e.target.value)} placeholder="Meta phone number ID" />
            <input style={INPUT} value={waAccessToken} onChange={(e) => setWaAccessToken(e.target.value)} placeholder="WhatsApp Cloud API access token" type="password" autoComplete="off" />
            <input style={INPUT} value={waAppSecret} onChange={(e) => setWaAppSecret(e.target.value)} placeholder="Meta app secret (16+ chars)" type="password" autoComplete="off" />
            <input style={INPUT} value={waVerifyToken} onChange={(e) => setWaVerifyToken(e.target.value)} placeholder="Webhook verify token (8+ chars)" autoComplete="off" />
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                style={BUTTON}
                disabled={busy || !waPhoneId.trim() || !waAccessToken.trim() || waAppSecret.trim().length < 16 || waVerifyToken.trim().length < 8}
                onClick={() =>
                  patch(
                    {
                      whatsapp: {
                        phoneNumberId: waPhoneId.trim(),
                        accessToken: waAccessToken.trim(),
                        appSecret: waAppSecret.trim(),
                        verifyToken: waVerifyToken.trim(),
                      },
                    },
                    "WhatsApp connected.",
                  ).then(() => {
                    setWaAccessToken("");
                    setWaAppSecret("");
                  })
                }
              >
                Connect WhatsApp
              </button>
              {agent.channels?.whatsappConnected && (
                <button type="button" style={BUTTON} disabled={busy} onClick={() => patch({ whatsapp: null }, "WhatsApp disconnected.")}>
                  Disconnect
                </button>
              )}
            </div>
          </section>

          <section style={{ display: "grid", gap: 8, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13 }}>Discord</strong>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                {agent.channels?.discordConnected ? "Connected" : "Not connected"}
              </span>
            </div>
            <input style={INPUT} value={dcSecret} onChange={(e) => setDcSecret(e.target.value)} placeholder="Discord webhook secret (16+ chars)" type="password" autoComplete="off" />
            <input style={INPUT} value={dcBotToken} onChange={(e) => setDcBotToken(e.target.value)} placeholder="Bot token (optional, for check-ins)" type="password" autoComplete="off" />
            <input style={INPUT} value={dcChannelId} onChange={(e) => setDcChannelId(e.target.value)} placeholder="Channel ID (optional)" />
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                style={BUTTON}
                disabled={busy || dcSecret.trim().length < 16}
                onClick={() =>
                  patch(
                    {
                      discord: {
                        webhookSecret: dcSecret.trim(),
                        ...(dcBotToken.trim() ? { botToken: dcBotToken.trim() } : {}),
                        ...(dcChannelId.trim() ? { channelId: dcChannelId.trim() } : {}),
                      },
                    },
                    "Discord connected.",
                  ).then(() => {
                    setDcSecret("");
                    setDcBotToken("");
                  })
                }
              >
                Connect Discord
              </button>
              {agent.channels?.discordConnected && (
                <button type="button" style={BUTTON} disabled={busy} onClick={() => patch({ discord: null }, "Discord disconnected.")}>
                  Disconnect
                </button>
              )}
            </div>
          </section>

          <section style={{ display: "grid", gap: 8, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13 }}>Custom webhook</strong>
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                {agent.channels?.webhookConnected ? "Connected" : "Not connected"}
              </span>
            </div>
            <input style={INPUT} value={whSecret} onChange={(e) => setWhSecret(e.target.value)} placeholder="Shared webhook secret (16+ chars)" type="password" autoComplete="off" />
            <input style={INPUT} value={whOutbound} onChange={(e) => setWhOutbound(e.target.value)} placeholder="Outbound HTTPS URL (optional)" />
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                style={BUTTON}
                disabled={busy || whSecret.trim().length < 16}
                onClick={() =>
                  patch(
                    {
                      webhook: {
                        secret: whSecret.trim(),
                        ...(whOutbound.trim() ? { outboundUrl: whOutbound.trim() } : {}),
                      },
                    },
                    "Webhook saved.",
                  ).then(() => setWhSecret(""))
                }
              >
                Save webhook
              </button>
              {agent.channels?.webhookConnected && (
                <button type="button" style={BUTTON} disabled={busy} onClick={() => patch({ webhook: null }, "Webhook removed.")}>
                  Remove
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {tab === "checkins" && (
        <div style={{ display: "grid", gap: 14 }}>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Your agent can reach out on a schedule so you don&apos;t have to remember to ask. ({scheduleUsage.usedToday} of {scheduleUsage.dailyLimit} used today)
          </p>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {CHECKIN_PRESETS.map((preset) => (
              <button
                key={preset.title}
                type="button"
                style={{ ...BUTTON, minHeight: 30, padding: "0 10px", fontSize: 12 }}
                disabled={busy}
                onClick={() => void createSchedule(preset.title, preset.prompt, preset.intervalMinutes, "web")}
              >
                <Plus size={12} /> {preset.title}
              </button>
            ))}
          </div>

          {schedules.length > 0 && (
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
              {schedules.map((s) => (
                <li
                  key={s.id}
                  style={{
                    border: "1px solid var(--etched-border)",
                    borderRadius: 12,
                    padding: "8px 10px",
                    display: "grid",
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <strong>{s.title}</strong>
                    <span style={{ color: "var(--text-muted)" }}>
                      Every {s.intervalMinutes >= 60 ? `${Math.round(s.intervalMinutes / 60)}h` : `${s.intervalMinutes}m`} · {s.channel}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      style={{ ...BUTTON, minHeight: 28, padding: "0 9px", fontSize: 11 }}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await api("POST", `/agents/${agent.id}/schedules/${s.id}/run`, {});
                          await onSchedulesChanged();
                        }, `Ran ${s.title}.`)
                      }
                    >
                      <Play size={11} /> Run now
                    </button>
                    <button
                      type="button"
                      style={{ ...BUTTON, minHeight: 28, padding: "0 9px", fontSize: 11 }}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await api("PATCH", `/agents/${agent.id}/schedules/${s.id}`, { enabled: !s.enabled });
                          await onSchedulesChanged();
                        }, s.enabled ? "Paused." : "Resumed.")
                      }
                    >
                      {s.enabled ? "Pause" : "Resume"}
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${s.title}`}
                      style={{ ...BUTTON, minHeight: 28, padding: "0 7px", border: "none" }}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await api("DELETE", `/agents/${agent.id}/schedules/${s.id}`);
                          await onSchedulesChanged();
                        }, "Removed.")
                      }
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div style={{ display: "grid", gap: 8, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
            <strong style={{ fontSize: 13 }}>Add a custom check-in</strong>
            <input style={INPUT} value={schedTitle} onChange={(e) => setSchedTitle(e.target.value)} placeholder="Title (e.g. Friday review)" maxLength={80} />
            <textarea style={{ ...INPUT, minHeight: 68 }} value={schedPrompt} onChange={(e) => setSchedPrompt(e.target.value)} placeholder="What should your agent check or send?" maxLength={1000} />
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <select style={INPUT} value={schedInterval} onChange={(e) => setSchedInterval(Number(e.target.value))}>
                <option value={60}>Every hour</option>
                <option value={360}>Every 6 hours</option>
                <option value={720}>Twice a day</option>
                <option value={1440}>Once a day</option>
                <option value={10080}>Once a week</option>
              </select>
              <select
                style={INPUT}
                value={schedChannel}
                onChange={(e) => setSchedChannel(e.target.value as "web" | "telegram" | "discord" | "webhook")}
              >
                <option value="web">Web chat</option>
                <option value="telegram">Telegram</option>
                <option value="discord">Discord</option>
                <option value="webhook">Webhook</option>
              </select>
            </div>
            <button
              type="button"
              style={BUTTON}
              disabled={busy || !schedTitle.trim() || !schedPrompt.trim()}
              onClick={() => void createSchedule(schedTitle.trim(), schedPrompt.trim(), schedInterval, schedChannel)}
            >
              Add check-in
            </button>
          </div>
        </div>
      )}

      {tab === "credits" && (
        <div style={{ display: "grid", gap: 16 }}>
          <section style={{ display: "grid", gap: 8 }}>
            <strong style={{ fontSize: 13 }}>Hivra credits</strong>
            <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              {entitlement && entitlement.managedVeniceAvailableMicroUsd > 0
                ? `You have ${formatUsdFromMicro(entitlement.managedVeniceAvailableMicroUsd)} in Hivra model credits ready to use.`
                : entitlement && entitlement.starterAllowance.remainingMicroUsd <= 0
                  ? entitlement.starterAllowance.claimed
                    ? "Your starter credits are used up. Add Hivra credits in Billing or plug in your own model key below."
                    : "Add Hivra credits in Billing or plug in your own model key below to power cloud replies."
                  : "Starter credits are included to get you going. Add Hivra credits anytime in Billing or plug in your own model key below."}
            </p>
            <Link href="/dashboard/billing" style={{ ...BUTTON, textDecoration: "none" }}>
              Add credits in Billing
            </Link>
          </section>

          <section style={{ display: "grid", gap: 8, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
            <strong style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
              <KeyRound size={14} /> Your own model key
            </strong>
            <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              {agent.usesOwnKey
                ? `Using your own key with ${agent.ownKeyModel}.`
                : "Bring any OpenAI-compatible provider key to chat without daily limits."}
            </p>
            {agent.usesOwnKey ? (
              <button type="button" style={BUTTON} disabled={busy} onClick={() => patch({ ownKey: null }, "Switched back to Hivra credits.")}>
                Remove my key
              </button>
            ) : (
              <>
                <input style={INPUT} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.provider.com/v1" />
                <input style={INPUT} value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model id" />
                <input style={INPUT} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="API key" type="password" autoComplete="off" />
                <button
                  type="button"
                  style={BUTTON}
                  disabled={busy || !baseUrl.trim() || !model.trim() || !apiKey.trim()}
                  onClick={() =>
                    patch({ ownKey: { baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey.trim() } }, "Your key is saved.").then(() => setApiKey(""))
                  }
                >
                  Use my key
                </button>
              </>
            )}
          </section>
        </div>
      )}

      {message && <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>{message}</p>}
    </aside>
  );
}

function Chat({
  agent,
  allowance,
  entitlement,
  schedules,
  setAllowance,
  onBilling,
  onAgent,
  onTasksChanged,
  chatRefreshNonce,
  onOpenDrawer,
  explicitInference,
}: {
  agent: Agent;
  allowance: Allowance | null;
  entitlement?: EntitlementSummary;
  schedules: ScheduleItem[];
  setAllowance: (a: Allowance | null) => void;
  onBilling?: (billing: {
    starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
    managedVeniceAvailableMicroUsd?: number;
  }) => void;
  onAgent: (agent: Agent) => void;
  onTasksChanged: () => Promise<void> | void;
  chatRefreshNonce: number;
  onOpenDrawer: (tab: DrawerTab) => void;
  explicitInference: boolean;
}) {
  const [sessionId, setSessionId] = useState<string | null>(agent.sessions[0]?.id ?? null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [inference, setInference] = useState<"" | "byok" | "managed">("");
  const managedAttempt = useRef<{ id: string; sessionId: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const managed = explicitInference && inference === "managed";
  const canSend = !explicitInference || (managed ? draft.trim().length <= 1000 : inference === "byok" && agent.usesOwnKey);

  const refreshAgent = useCallback(async () => {
    const { agent: next } = await api<{ agent: Agent }>("GET", `/agents/${agent.id}`);
    onAgent(next);
  }, [agent.id, onAgent]);

  useEffect(() => {
    if (!sessionId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    api<{ messages: Message[] }>("GET", `/agents/${agent.id}/sessions/${sessionId}`)
      .then(({ messages: list }) => !cancelled && setMessages(list))
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [agent.id, sessionId, chatRefreshNonce]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, sending]);

  const newChat = async () => {
    setError(null);
    try {
      const { session } = await api<{ session: { id: string } }>("POST", `/agents/${agent.id}/sessions`, {});
      setSessionId(session.id);
      await refreshAgent();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const sendText = async (rawContent: string) => {
    const content = rawContent.trim();
    if (!content || sending || !canSend) return;
    setError(null);
    setSending(true);
    let target = sessionId;
    try {
      if (!target) {
        const { session } = await api<{ session: { id: string } }>("POST", `/agents/${agent.id}/sessions`, {});
        target = session.id;
        setSessionId(target);
      }
      setMessages((list) => [...list, { id: `pending-${Date.now()}`, role: "user", content }]);
      setDraft("");
      const path = managed ? "managed-messages" : explicitInference ? "own-key-messages" : "messages";
      if (managed && (managedAttempt.current?.sessionId !== target || managedAttempt.current?.content !== content)) {
        managedAttempt.current = { id: crypto.randomUUID(), sessionId: target, content };
      }
      const result = await api<{
        reply: Message;
        allowance: Allowance | null;
        billing?: {
          starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
          managedVeniceAvailableMicroUsd?: number;
        };
      }>(
        "POST",
        `/agents/${agent.id}/sessions/${target}/${path}`,
        managed ? { content, requestId: managedAttempt.current?.id } : { content },
      );
      if (managed) managedAttempt.current = null;
      setMessages((list) => [...list, { ...result.reply, animate: true }]);
      if (result.allowance) setAllowance(result.allowance);
      if (result.billing && onBilling) onBilling(result.billing);
      await Promise.all([refreshAgent(), onTasksChanged()]);
    } catch (e) {
      const err = e as Error & {
        code?: string;
        data?: {
          allowance?: Allowance;
          starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
        };
      };
      setMessages((list) => list.filter((m) => !(typeof m.id === "string" && m.id.startsWith("pending-"))));
      setDraft(content);
      if (err.code === "managed_credits_required") managedAttempt.current = null;
      if (err.code === "managed_request_already_used" && target) {
        const history = await api<{ messages: Message[] }>("GET", `/agents/${agent.id}/sessions/${target}`).catch(() => null);
        if (history) setMessages(history.messages);
      }
      if (err.data?.allowance) setAllowance(err.data.allowance);
      if (err.data?.starterAllowance && onBilling) {
        onBilling({ starterAllowance: err.data.starterAllowance });
      }
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  const connectedChannels = [
    agent.channels?.telegramConnected && "Telegram",
    agent.channels?.whatsappConnected && "WhatsApp",
    agent.channels?.discordConnected && "Discord",
    agent.channels?.webhookConnected && "Webhook",
  ].filter(Boolean) as string[];

  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 236px) minmax(0, 1fr)", gap: 16 }} className="lite-agent-chat">
      <nav style={{ ...PANEL, padding: 12, display: "grid", gap: 14, alignContent: "start", maxHeight: "74vh", overflowY: "auto" }}>
        <div style={{ display: "grid", gap: 4 }}>
          <button type="button" style={{ ...BUTTON, justifyContent: "flex-start" }} onClick={newChat}>
            <Plus size={14} /> New chat
          </button>
          {agent.sessions.map((session) => (
            <button
              key={session.id}
              type="button"
              onClick={() => setSessionId(session.id)}
              style={{
                ...BUTTON,
                justifyContent: "flex-start",
                border: "none",
                fontWeight: session.id === sessionId ? 600 : 400,
                background: session.id === sessionId ? "var(--hg-fill-2, var(--hg-fill-1))" : "transparent",
                overflow: "hidden",
                whiteSpace: "nowrap",
                textOverflow: "ellipsis",
                display: "block",
                textAlign: "left",
              }}
            >
              {session.title}
            </button>
          ))}
        </div>

        <div style={{ borderTop: "1px solid var(--etched-border)", paddingTop: 10, display: "grid", gap: 6 }}>
          <button
            type="button"
            onClick={() => onOpenDrawer("checkins")}
            style={{ ...BUTTON, border: "none", justifyContent: "space-between", padding: "0 4px", minHeight: 28, fontSize: 12 }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Clock size={13} /> Daily check-ins
            </span>
            <span style={{ color: "var(--text-muted)" }}>{schedules.filter((s) => s.enabled).length}</span>
          </button>
          <button
            type="button"
            onClick={() => onOpenDrawer("channels")}
            style={{ ...BUTTON, border: "none", justifyContent: "space-between", padding: "0 4px", minHeight: 28, fontSize: 12 }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <MessageSquare size={13} /> Channels
            </span>
            <span style={{ color: "var(--text-muted)" }}>
              {connectedChannels.length > 0 ? connectedChannels.join(", ") : "Connect"}
            </span>
          </button>
        </div>
      </nav>

      <section style={{ ...PANEL, display: "grid", gridTemplateRows: "1fr auto", minHeight: "62vh", maxHeight: "76vh" }}>
        <div style={{ overflowY: "auto", padding: "1.25rem", display: "grid", gap: 12, alignContent: "start" }}>
          {messages.length === 0 && !sending && (
            <div style={{ display: "grid", gap: 14, justifyItems: "center", padding: "2.5rem 1rem", textAlign: "center" }}>
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: "50%",
                  border: "1px solid var(--etched-border)",
                  display: "grid",
                  placeItems: "center",
                  fontSize: 18,
                  fontWeight: 600,
                }}
              >
                {agent.name.slice(0, 1).toUpperCase()}
              </div>
              <div style={{ maxWidth: 420, color: "var(--text-secondary)", fontSize: 14, lineHeight: 1.6 }}>
                Hey, I&apos;m <strong style={{ color: "var(--text-primary)" }}>{agent.name}</strong>. Tell me what you&apos;re working on, or tap one below to get moving.
              </div>
              {!explicitInference && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
                  {STARTER_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      style={{ ...BUTTON, minHeight: 34, fontSize: 12 }}
                      onClick={() => void sendText(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {messages.map((m) => (
            <BubbleGroup key={m.id} message={m} agentName={agent.name} />
          ))}
          {sending && (
            <div style={{ justifySelf: "start", display: "inline-flex", gap: 8, alignItems: "center", color: "var(--text-secondary)", fontSize: 13 }}>
              <Loader2 size={14} className="animate-spin" /> {agent.name} is thinking...
            </div>
          )}
          <div ref={endRef} />
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendText(draft);
          }}
          style={{ borderTop: "1px solid var(--etched-border)", padding: 12, display: "grid", gap: 8 }}
        >
          {error && <p style={{ margin: 0, fontSize: 13, color: "var(--danger, #c0392b)" }}>{error}</p>}
          {explicitInference && (
            <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
              Inference for this chat
              <select
                style={INPUT}
                value={inference}
                disabled={sending}
                onChange={(e) => {
                  setInference(e.target.value === "managed" ? "managed" : e.target.value === "byok" ? "byok" : "");
                }}
              >
                <option value="">Choose an inference mode</option>
                <option value="byok" disabled={!agent.usesOwnKey}>My own model key</option>
                <option value="managed">Hivra credits (Preview)</option>
              </select>
            </label>
          )}
          <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendText(draft);
                }
              }}
              maxLength={managed ? 1000 : 8000}
              rows={1}
              placeholder={`Message ${agent.name}...`}
              style={{ ...INPUT, minHeight: 44, maxHeight: 160, resize: "none" }}
            />
            <button type="submit" aria-label="Send" style={{ ...PRIMARY, minHeight: 44, width: 44, padding: 0 }} disabled={sending || !draft.trim() || !canSend}>
              <ArrowUp size={18} />
            </button>
          </div>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {explicitInference ? (
              inference === "managed" ? "One reply on Hivra credits. No tools or memory." : null
            ) : (
              <AllowanceLine allowance={allowance} ownKey={agent.usesOwnKey} entitlement={entitlement} />
            )}
          </span>
        </form>
      </section>
    </div>
  );
}

export function LiteAgentApp({ explicitInference = false }: { explicitInference?: boolean }) {
  const [me, setMe] = useState<Me | null>(null);
  const [agent, setAgent] = useState<Agent | null>(null);
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  const [tasks, setTasks] = useState<BackgroundTask[]>([]);
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [scheduleUsage, setScheduleUsage] = useState({ usedToday: 0, dailyLimit: 3 });
  const [creating, setCreating] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null);
  const [chatRefreshNonce, setChatRefreshNonce] = useState(0);

  const loadTasks = useCallback(async (agentId: string): Promise<BackgroundTask[]> => {
    try {
      const { tasks: list } = await api<{ tasks: BackgroundTask[] }>("GET", `/agents/${agentId}/tasks`);
      setTasks(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  const loadSchedules = useCallback(async (agentId: string) => {
    try {
      const data = await api<{ schedules: ScheduleItem[]; usedToday: number; dailyLimit: number }>("GET", `/agents/${agentId}/schedules`);
      setSchedules(data.schedules);
      setScheduleUsage({ usedToday: data.usedToday, dailyLimit: data.dailyLimit });
    } catch {
      setSchedules([]);
    }
  }, []);

  const selectAgent = useCallback(
    async (agentId: string) => {
      const { agent: full } = await api<{ agent: Agent }>("GET", `/agents/${agentId}`);
      setAgent(full);
      setCreating(false);
      await Promise.all([
        loadTasks(agentId),
        loadSchedules(agentId),
      ]);
    },
    [loadSchedules, loadTasks],
  );

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const data = await api<Me>("GET", "/me");
      setMe(data);
      setAllowance(data.allowance);
      const first = data.agents[0];
      if (first) {
        await selectAgent(first.id);
      } else {
        setAgent(null);
        setTasks([]);
        setSchedules([]);
      }
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [selectAgent]);

  const actOnTask = useCallback(
    async (taskId: string, action: "approve" | "deny" | "cancel") => {
      if (!agent) return;
      if (action === "cancel") {
        await api("POST", `/agents/${agent.id}/tasks/${taskId}/cancel`, {});
      } else {
        await api("POST", `/agents/${agent.id}/tasks/${taskId}/approve`, { approved: action === "approve" });
      }
      const list = await loadTasks(agent.id);
      const updated = list.find((t) => t.id === taskId);
      if (updated && (updated.status === "completed" || updated.status === "failed")) {
        setChatRefreshNonce((n) => n + 1);
      }
    },
    [agent, loadTasks],
  );

  const runningTaskKey = tasks
    .filter((t) => t.status === "queued" || t.status === "running")
    .map((t) => t.id)
    .sort()
    .join(",");

  useEffect(() => {
    if (!agent || !runningTaskKey) return;
    let cancelled = false;
    const runningIds = new Set(runningTaskKey.split(","));
    const poll = async () => {
      try {
        const { tasks: list } = await api<{ tasks: BackgroundTask[] }>("GET", `/agents/${agent.id}/tasks`);
        if (cancelled) return;
        setTasks(list);
        const finished = list.some(
          (t) => runningIds.has(t.id) && (t.status === "completed" || t.status === "failed"),
        );
        if (finished) {
          setChatRefreshNonce((n) => n + 1);
        }
      } catch {
        // Keep polling while running tasks remain.
      }
    };
    const timer = setInterval(() => void poll(), 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [agent, runningTaskKey]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  if (loadError) {
    return (
      <div style={{ ...PANEL, padding: "2rem", textAlign: "center", display: "grid", gap: 12, justifyItems: "center" }}>
        <p style={{ margin: 0, color: "var(--text-secondary)" }}>{loadError}</p>
        <button type="button" style={BUTTON} onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }

  if (!me) {
    return (
      <div style={{ display: "grid", placeItems: "center", minHeight: "40vh", color: "var(--text-secondary)" }}>
        <Loader2 size={20} className="animate-spin" />
      </div>
    );
  }

  if (!agent || creating) {
    return (
      <CreateAgent
        onCreated={(created) => {
          setAgent(created);
          setCreating(false);
          void load();
        }}
      />
    );
  }

  const activeTasks = tasks.filter((t) => t.status === "queued" || t.status === "running" || t.status === "awaiting_approval");

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <style>{`@media (max-width: 720px) { .lite-agent-chat { grid-template-columns: minmax(0, 1fr) !important; } .lite-agent-chat > nav { max-height: 180px !important; } }`}</style>
      <header style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            aria-hidden="true"
            style={{
              width: 38,
              height: 38,
              borderRadius: "50%",
              border: "1px solid var(--etched-border)",
              background: "var(--hg-fill-1)",
              display: "grid",
              placeItems: "center",
              fontWeight: 600,
              fontSize: 15,
              position: "relative",
            }}
          >
            {agent.name.slice(0, 1).toUpperCase()}
            <span
              style={{
                width: 9,
                height: 9,
                borderRadius: "50%",
                background: "#22c55e",
                position: "absolute",
                right: 0,
                bottom: 0,
                border: "2px solid var(--bg-primary, #fff)",
              }}
            />
          </div>
          <div style={{ display: "grid", gap: 2 }}>
            <h1 className="serif" style={{ fontSize: "1.5rem", fontWeight: 600, margin: 0 }}>{agent.name}</h1>
            <span style={{ fontSize: 12, color: "var(--text-secondary)", display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Cloud size={13} /> Always ready
              </span>
              <button
                type="button"
                onClick={() => setDrawerTab((t) => (t === "agent" ? null : "agent"))}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "1px 8px",
                  borderRadius: 999,
                  border: "1px solid var(--etched-border)",
                  background: "transparent",
                  color: "var(--text-secondary)",
                  fontSize: 11.5,
                  cursor: "pointer",
                }}
              >
                <Brain size={12} />{" "}
                {agent.sharedMemoryBackend === "gbrain"
                  ? "GBrain on"
                  : agent.sharedMemoryBackend === "hivra_pg"
                    ? "Shared memory on"
                    : "Shared memory: Off"}
              </button>
              {agent.channels?.telegramConnected && <span>Telegram</span>}
              {agent.channels?.discordConnected && <span>Discord</span>}
            </span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {me.agents.length > 1 && (
            <select
              aria-label="Switch personal agent"
              style={{ ...BUTTON, paddingRight: 28 }}
              value={agent.id}
              onChange={(e) => void selectAgent(e.target.value)}
            >
              {me.agents.map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
          )}
          {me.agents.length < me.limits.maxAgents && (
            <button type="button" style={BUTTON} onClick={() => setCreating(true)}>
              <Plus size={14} /> New agent
            </button>
          )}
          <button type="button" style={BUTTON} onClick={() => setDrawerTab((t) => (t === "checkins" ? null : "checkins"))}>
            <Bell size={14} /> Check-ins
          </button>
          <button type="button" style={BUTTON} onClick={() => setDrawerTab((t) => (t === "channels" ? null : "channels"))}>
            <Send size={14} /> Connect
          </button>
          <Link href={`/dashboard/launch?fromLite=${encodeURIComponent(agent.id)}`} style={{ ...BUTTON, textDecoration: "none" }}>
            <Cpu size={14} /> Give it a computer
          </Link>
          <button type="button" style={BUTTON} onClick={() => setDrawerTab((t) => (t === "agent" ? null : "agent"))} aria-expanded={drawerTab !== null}>
            <Settings2 size={14} /> Settings
          </button>
        </div>
      </header>
      {activeTasks.length > 0 && (
        <div style={{ ...PANEL, padding: "0.75rem 1rem", display: "grid", gap: 8 }}>
          {activeTasks.map((t) => (
            <div key={t.id} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between", fontSize: 13 }}>
              <div>
                <strong>{t.title}</strong>{" "}
                <span style={{ color: "var(--text-secondary)" }}>
                  ({t.status === "awaiting_approval" ? t.approvalSummary || "Waiting for your approval" : t.status})
                </span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                {t.status === "awaiting_approval" ? (
                  <>
                    <button type="button" style={{ ...PRIMARY, minHeight: 30, padding: "0 10px", fontSize: 12 }} onClick={() => void actOnTask(t.id, "approve")}>
                      <Check size={12} /> Approve
                    </button>
                    <button type="button" style={{ ...BUTTON, minHeight: 30, padding: "0 10px", fontSize: 12 }} onClick={() => void actOnTask(t.id, "deny")}>
                      Deny
                    </button>
                  </>
                ) : (
                  <button type="button" style={{ ...BUTTON, minHeight: 30, padding: "0 10px", fontSize: 12 }} onClick={() => void actOnTask(t.id, "cancel")}>
                    Cancel
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {!explicitInference && !me.modelsConfigured && !agent.usesOwnKey && (
        <p style={{ ...PANEL, margin: 0, padding: "0.75rem 1rem", fontSize: 13, color: "var(--text-secondary)" }}>
          Cloud replies aren&apos;t switched on here yet. Add your own model key in Settings to start chatting.
        </p>
      )}
      <div style={{ display: "grid", gridTemplateColumns: drawerTab ? "minmax(0, 1fr) minmax(280px, 360px)" : "minmax(0, 1fr)", gap: 16 }} className="lite-agent-layout">
        <style>{`@media (max-width: 900px) { .lite-agent-layout { grid-template-columns: minmax(0, 1fr) !important; } }`}</style>
        <Chat
          agent={agent}
          allowance={allowance}
          entitlement={me.entitlement}
          schedules={schedules}
          setAllowance={setAllowance}
          onBilling={(billing) => {
            setMe((prev) => {
              if (!prev?.entitlement) return prev;
              return {
                ...prev,
                entitlement: {
                  ...prev.entitlement,
                  ...(billing.starterAllowance ? { starterAllowance: billing.starterAllowance } : {}),
                  ...(typeof billing.managedVeniceAvailableMicroUsd === "number"
                    ? { managedVeniceAvailableMicroUsd: billing.managedVeniceAvailableMicroUsd }
                    : {}),
                },
              };
            });
          }}
          onAgent={setAgent}
          onTasksChanged={() => loadTasks(agent.id).then(() => undefined)}
          chatRefreshNonce={chatRefreshNonce}
          onOpenDrawer={setDrawerTab}
          explicitInference={explicitInference}
        />
        {drawerTab && (
          <SettingsDrawer
            agent={agent}
            entitlement={me.entitlement}
            schedules={schedules}
            scheduleUsage={scheduleUsage}
            initialTab={drawerTab}
            onChange={setAgent}
            onSchedulesChanged={() => loadSchedules(agent.id)}
            onDeleted={() => {
              setDrawerTab(null);
              void load();
            }}
            onClose={() => setDrawerTab(null)}
          />
        )}
      </div>
    </div>
  );
}
