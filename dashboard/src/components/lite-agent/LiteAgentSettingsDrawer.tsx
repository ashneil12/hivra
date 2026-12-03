"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Bell,
  Brain,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  ExternalLink,
  MessageCircle,
  Palette,
  Play,
  Plus,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { copyTextToClipboard } from "@/lib/client/clipboard";
import { useWebPushNotifications } from "@/lib/pwa/web-push-client";
import { normalizeAgentVibe, type AgentVibe } from "@/lib/lite-agents/vibes";
import { LiteAgentComposioCard } from "./LiteAgentComposioCard";
import { describeActiveAgentModel, LiteAgentModelCard } from "./LiteAgentModelCard";
import { VibePicker } from "./VibePicker";
import { prepareAvatarDataUrl } from "./attachments";
import { avatarInitial, BUBBLE_ACCENTS, type LiteAgentVisualPrefs } from "./bubble-theme";
import {
  CHECKIN_PRESETS,
  formatUsdFromMicro,
  liteApi,
  type Agent,
  type DrawerTab,
  type EnsureSandboxResponse,
  type EntitlementSummary,
  type ProactiveMode,
  type ScheduleChannel,
  type ScheduleItem,
} from "./types";
import styles from "./LiteAgentApp.module.css";

const CHANNEL_LABELS: Record<ScheduleChannel, string> = {
  web: "Web chat",
  push: "App & browser alert",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  discord: "Discord",
  webhook: "Webhook",
};

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={styles.copyBox}>
      <span className={styles.copyBoxLabel}>{label}</span>
      <div className={styles.copyBoxRow}>
        <code className={styles.copyBoxCode}>{value}</code>
        <button
          type="button"
          className={styles.copyBoxBtn}
          onClick={() => {
            void copyTextToClipboard(value).then((ok) => {
              setCopied(ok);
              if (ok) window.setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

function SetupGuide({
  id,
  title,
  open,
  onToggle,
  children,
}: {
  id: string;
  title: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.guideWrap}>
      <button
        type="button"
        className={styles.guideToggle}
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
      >
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        <span>{title}</span>
      </button>
      {open && <div id={id} className={styles.guideBody}>{children}</div>}
    </div>
  );
}

export function LiteAgentSettingsDrawer({
  agent,
  entitlement,
  schedules,
  scheduleUsage,
  tab,
  onTabChange,
  prefs,
  onPrefsChange,
  onChange,
  onRefreshAgent,
  onSchedulesChanged,
  onOpenComputeModal,
  highlightAppSlug,
  onAppsChanged,
  onSpinSandbox,
  spinningSandbox,
  onRequestDelete,
  onClose,
}: {
  agent: Agent;
  entitlement?: EntitlementSummary;
  schedules: ScheduleItem[];
  scheduleUsage: { usedToday: number; dailyLimit: number };
  tab: DrawerTab;
  onTabChange: (next: DrawerTab) => void;
  prefs: LiteAgentVisualPrefs;
  onPrefsChange: (next: LiteAgentVisualPrefs) => void;
  onChange: (agent: Agent) => void;
  onRefreshAgent?: () => Promise<void>;
  onSchedulesChanged: () => Promise<void>;
  onOpenComputeModal: () => void;
  highlightAppSlug?: string | null;
  onAppsChanged?: () => void;
  onSpinSandbox: () => Promise<EnsureSandboxResponse | null>;
  spinningSandbox: boolean;
  onRequestDelete: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(agent.name);
  const [vibe, setVibe] = useState<AgentVibe>(() => normalizeAgentVibe(agent.vibe));
  const [persona, setPersona] = useState(agent.persona);


  const [tgToken, setTgToken] = useState("");
  const [tgSecret, setTgSecret] = useState("");
  const [tgAdvanced, setTgAdvanced] = useState(false);
  const [waPhoneId, setWaPhoneId] = useState("");
  const [waAccessToken, setWaAccessToken] = useState("");
  const [waAppSecret, setWaAppSecret] = useState("");
  const [waVerifyToken, setWaVerifyToken] = useState("");
  const [waOwnerPhone, setWaOwnerPhone] = useState("");
  const [dcSecret, setDcSecret] = useState("");
  const [dcBotToken, setDcBotToken] = useState("");
  const [dcChannelId, setDcChannelId] = useState("");
  const [whSecret, setWhSecret] = useState("");
  const [whOutbound, setWhOutbound] = useState("");
  const [computerLabel, setComputerLabel] = useState("My computer");
  const [installCommand, setInstallCommand] = useState<string | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);

  const [openGuide, setOpenGuide] = useState<"telegram" | "whatsapp" | "discord" | "imessage" | null>(null);

  const [schedTitle, setSchedTitle] = useState("");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [schedInterval, setSchedInterval] = useState(1440);
  const [schedChannel, setSchedChannel] = useState<ScheduleChannel>("web");
  const [confirmDeleteScheduleId, setConfirmDeleteScheduleId] = useState<string | null>(null);
  const [highlightedScheduleId, setHighlightedScheduleId] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);

  const photoInputRef = useRef<HTMLInputElement>(null);
  const scheduleRefs = useRef<Record<string, HTMLLIElement | null>>({});
  const tabBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const push = useWebPushNotifications();

  useEffect(() => {
    setName(agent.name);
  }, [agent.id, agent.name]);

  useEffect(() => {
    setVibe(normalizeAgentVibe(agent.vibe));
  }, [agent.id, agent.vibe]);

  useEffect(() => {
    setPersona(agent.persona);
  }, [agent.id, agent.persona]);

  useEffect(() => {
    if (!highlightedScheduleId) return;
    const el = scheduleRefs.current[highlightedScheduleId];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    const timer = window.setTimeout(() => setHighlightedScheduleId(null), 2200);
    return () => window.clearTimeout(timer);
  }, [highlightedScheduleId, schedules]);

  const run = async (work: () => Promise<string | void>, fallbackDone: string): Promise<boolean> => {
    setBusy(true);
    setMessage(null);
    try {
      const custom = await work();
      setMessage({ text: typeof custom === "string" ? custom : fallbackDone, isError: false });
      return true;
    } catch (e) {
      setMessage({ text: (e as Error).message, isError: true });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const patch = (body: Record<string, unknown>, done: string) =>
    run(async () => {
      const res = await liteApi<{
        agent: Agent;
        telegramSetup?: { botUsername?: string; webhookRegistered: boolean };
      }>("PATCH", `/agents/${agent.id}`, body);
      const patched = res.agent;
      const refreshed = await liteApi<{ agent: Agent }>("GET", `/agents/${agent.id}`)
        .then((r) => r.agent)
        .catch(() => ({
          ...patched,
          compute: patched.compute ?? agent.compute,
          sharedMemoryConnected: patched.sharedMemoryConnected ?? agent.sharedMemoryConnected,
          sharedMemoryBackend: patched.sharedMemoryBackend ?? agent.sharedMemoryBackend,
        }));
      onChange(refreshed);
      if (res.telegramSetup?.botUsername) {
        return res.telegramSetup.webhookRegistered
          ? `Connected @${res.telegramSetup.botUsername}. Open it in Telegram and tap Start.`
          : `Saved @${res.telegramSetup.botUsername}.`;
      }
      return done;
    }, done);

  const handleAvatarUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    await run(async () => {
      const dataUrl = await prepareAvatarDataUrl(file);
      const res = await liteApi<{ agent: Agent }>("PATCH", `/agents/${agent.id}`, { avatarUrl: dataUrl });
      const refreshed = await liteApi<{ agent: Agent }>("GET", `/agents/${agent.id}`)
        .then((r) => r.agent)
        .catch(() => ({
          ...res.agent,
          compute: res.agent.compute ?? agent.compute,
          sharedMemoryConnected: res.agent.sharedMemoryConnected ?? agent.sharedMemoryConnected,
          sharedMemoryBackend: res.agent.sharedMemoryBackend ?? agent.sharedMemoryBackend,
        }));
      onChange(refreshed);
    }, "Photo updated.");
  };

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
      const { agent: next } = await liteApi<{ agent: Agent }>("GET", `/agents/${agent.id}`);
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

  const createSchedule = (
    title: string,
    prompt: string,
    intervalMinutes: number,
    channel: ScheduleChannel,
  ) =>
    run(async () => {
      const created = await liteApi<{ schedule?: ScheduleItem }>("POST", `/agents/${agent.id}/schedules`, {
        title,
        prompt,
        intervalMinutes,
        channel,
      });
      await onSchedulesChanged();
      setSchedTitle("");
      setSchedPrompt("");
      if (created.schedule?.id) {
        setHighlightedScheduleId(created.schedule.id);
      }
    }, `Added "${title}".`);

  const findExistingScheduleByTitle = (title: string) =>
    schedules.find((s) => s.title.trim().toLowerCase() === title.trim().toLowerCase());

  const homeComputers = (agent.compute?.targets ?? []).filter((t) => t.kind === "home_computer");

  return (
    <aside className={styles.detailsPanel} aria-label={`Customize ${agent.name}`}>
      <div className={styles.detailsHeader}>
        <strong>Customize {agent.name}</strong>
        <button type="button" onClick={onClose} className={styles.closeCircleBtn} aria-label="Close settings">
          <X size={15} />
        </button>
      </div>

      <div className={styles.segmentedTabs} role="tablist" aria-label="Agent settings sections">
        {(
          [
            ["agent", "Agent"],
            ["apps", "Apps"],
            ["channels", "Channels"],
            ["checkins", "Check-ins"],
            ["credits", "Credits"],
          ] as const
        ).map(([id, label], idx, all) => (
          <button
            key={id}
            ref={(el) => {
              tabBtnRefs.current[idx] = el;
            }}
            id={`lite-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            aria-controls="lite-settings-tabpanel"
            data-active={tab === id ? "true" : "false"}
            className={styles.segmentedTab}
            onKeyDown={(e) => {
              let delta = 0;
              if (e.key === "ArrowRight") delta = 1;
              else if (e.key === "ArrowLeft") delta = -1;
              else return;
              e.preventDefault();
              const nextIdx = (idx + delta + all.length) % all.length;
              setMessage(null);
              onTabChange(all[nextIdx][0]);
              tabBtnRefs.current[nextIdx]?.focus();
            }}
            onClick={() => {
              setMessage(null);
              onTabChange(id);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {message && (
        <p
          className={message.isError ? `${styles.statusMessage} ${styles.statusMessageError}` : styles.statusMessage}
          role={message.isError ? "alert" : "status"}
        >
          {message.text}
        </p>
      )}

      <div
        id="lite-settings-tabpanel"
        role="tabpanel"
        aria-labelledby={`lite-tab-${tab}`}
        className={styles.detailsBody}
      >
        {tab === "agent" && (
          <>
            <section className={styles.detailSection}>
              <span className={styles.detailSectionTitle}>
                <Palette size={14} aria-hidden="true" /> Name and bubbles
              </span>

              <div className={styles.avatarEditorRow}>
                <button
                  type="button"
                  className={styles.drawerAvatarBtn}
                  disabled={busy}
                  onClick={() => photoInputRef.current?.click()}
                  aria-label={`Upload photo for ${agent.name}`}
                  title="Change agent photo"
                >
                  <span className={styles.drawerAvatarCircle}>
                    {agent.avatarUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={agent.avatarUrl} alt={agent.name} className={styles.avatarImg} />
                    ) : (
                      avatarInitial(agent.name)
                    )}
                  </span>
                  <span className={styles.avatarCameraBadge} aria-hidden="true">
                    <Camera size={11} />
                  </span>
                </button>
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className={styles.hiddenFileInput}
                  onChange={(e) => void handleAvatarUpload(e)}
                />
                <div className={styles.avatarEditorMeta}>
                  <strong>Agent photo</strong>
                  <span className={styles.detailHint}>PNG, JPG, or WebP. Shown in chat and sidebar.</span>
                  <div className={styles.actionRow}>
                    <button
                      type="button"
                      className={styles.taskNeutralBtn}
                      disabled={busy}
                      onClick={() => photoInputRef.current?.click()}
                    >
                      <Camera size={12} aria-hidden="true" /> {agent.avatarUrl ? "Change photo" : "Upload photo"}
                    </button>
                    {agent.avatarUrl && (
                      <button
                        type="button"
                        className={styles.taskNeutralBtn}
                        disabled={busy}
                        onClick={() => void patch({ avatarUrl: null }, "Photo removed.")}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <label className={styles.field}>
                Name
                <input className={styles.input} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
              </label>

              <fieldset className={styles.swatchFieldset}>
                <legend>Bubble color</legend>
                <div className={styles.swatchRow} role="radiogroup" aria-label="Bubble color">
                  {BUBBLE_ACCENTS.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="radio"
                      aria-checked={prefs.accent === item.key}
                      aria-label={item.label}
                      className={styles.swatchBtn}
                      style={{ background: item.swatch, color: item.ink }}
                      onClick={() => onPrefsChange({ ...prefs, accent: item.key })}
                    >
                      {prefs.accent === item.key && <Check size={15} aria-hidden="true" />}
                    </button>
                  ))}
                </div>
              </fieldset>

              <div className={styles.swatchPreview} aria-hidden="true">
                <span className={styles.swatchPreviewOut}>Quick check before lunch?</span>
                <span className={styles.swatchPreviewIn}>On it. Ready whenever you are.</span>
              </div>

              <div className={styles.switchCard}>
                <div className={styles.switchCopy}>
                  <strong id="lite-instant-replies-label">Send replies all at once</strong>
                  <span id="lite-instant-replies-hint">
                    Normally {agent.name} splits longer answers into a few short text bubbles with brief pauses, like texting. Turn this on to show the whole answer immediately.
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.instantReplies}
                  aria-labelledby="lite-instant-replies-label"
                  aria-describedby="lite-instant-replies-hint"
                  data-on={prefs.instantReplies ? "true" : "false"}
                  className={styles.toggleSwitch}
                  onClick={() => onPrefsChange({ ...prefs, instantReplies: !prefs.instantReplies })}
                >
                  <span />
                </button>
              </div>

              <div className={styles.modelQuickRow}>
                <div className={styles.modelQuickCopy}>
                  <span className={styles.modelQuickLabel}>Active model</span>
                  <strong className={styles.modelQuickValue}>{describeActiveAgentModel(agent)}</strong>
                </div>
                <button
                  type="button"
                  aria-label="Change active model"
                  className={styles.taskNeutralBtn}
                  onClick={() => {
                    setMessage(null);
                    onTabChange("credits");
                    tabBtnRefs.current[3]?.focus();
                  }}
                >
                  Change
                </button>
              </div>

              <VibePicker
                value={vibe}
                disabled={busy}
                hint={`Human writing and honest pushback are always on. Switch how ${agent.name} comes across anytime:`}
                onChange={(nextVibe) => {
                  if (nextVibe === vibe || busy) return;
                  const prevVibe = vibe;
                  setVibe(nextVibe);
                  void patch({ vibe: nextVibe }, "Vibe updated.").then((ok) => {
                    if (!ok) setVibe(prevVibe);
                  });
                }}
              />

              <label className={styles.field}>
                Extra instructions
                <textarea
                  className={styles.textarea}
                  value={persona}
                  onChange={(e) => setPersona(e.target.value)}
                  maxLength={4000}
                  placeholder="Optional role details, rules, or recurring preferences to layer on top."
                />
              </label>
              <button
                type="button"
                className={styles.secondaryPill}
                disabled={busy || !name.trim()}
                onClick={() => patch({ name: name.trim(), vibe, persona: persona.trim() }, "Saved.")}
              >
                Save changes
              </button>
            </section>

            <section className={styles.detailSection}>
              <span className={styles.detailSectionTitle}>
                <Brain size={14} aria-hidden="true" /> What it remembers
              </span>
              <div className={styles.memoryCard}>
                <strong style={{ fontSize: 13 }}>
                  {agent.sharedMemoryBackend === "gbrain"
                    ? "Connected to GBrain"
                    : agent.sharedMemoryBackend === "hivra_pg"
                      ? "Connected to shared memory"
                      : "Shared memory is off"}
                </strong>
                <p className={styles.detailHint}>
                  Share memories across your personal agent, cloud agents, and GBrain.
                </p>
                <div className={styles.memoryCardActions}>
                  {brainActive ? (
                    <button
                      type="button"
                      className={styles.secondaryPill}
                      disabled={busy}
                      onClick={() => void toggleSharedMemory(false)}
                    >
                      Turn off
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={styles.primaryPill}
                      style={{ minHeight: 34, padding: "0 14px", fontSize: 12.5 }}
                      disabled={busy}
                      onClick={() => void toggleSharedMemory(true)}
                    >
                      Turn on shared memory
                    </button>
                  )}
                  <Link href="/dashboard/settings/memory" className={styles.inlineLink}>
                    GBrain &amp; memory settings
                  </Link>
                </div>
              </div>

              {agent.notes.length === 0 ? (
                <p className={styles.detailHint}>
                  Nothing saved yet. Tell it what matters to you in chat and it keeps it.
                </p>
              ) : (
                <ul className={styles.notesList}>
                  {agent.notes.map((note) => (
                    <li key={note.id} className={styles.noteItem}>
                      <span>{note.text}</span>
                      <button
                        type="button"
                        aria-label="Forget this"
                        className={styles.iconGhostBtn}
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

            <section className={styles.detailSection}>
              <button
                type="button"
                className={styles.dangerPill}
                disabled={busy}
                onClick={onRequestDelete}
              >
                Delete this agent
              </button>
            </section>
          </>
        )}

        {tab === "apps" && (
          <LiteAgentComposioCard
            agentName={agent.name}
            highlightSlug={highlightAppSlug}
            onStatusMessage={setMessage}
            onConnectedChanged={onAppsChanged}
          />
        )}

        {tab === "channels" && (
          <>
            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <span className={styles.detailSectionTitle}>
                  <Cpu size={14} aria-hidden="true" /> Computer &amp; Sandbox
                </span>
                <span className={styles.detailHint}>
                  {agent.compute?.targets?.length ? `${agent.compute.targets.length} connected` : "Not connected"}
                </span>
              </div>
              <p className={styles.detailHint}>
                {agent.compute?.canUseCloudSandbox
                  ? `On your plan, ${agent.name} can automatically spin up a Linux cloud sandbox whenever you ask it to run code, or connect your own Mac or PC.`
                  : `Upgrade to a paid plan so ${agent.name} can spin up a Linux cloud sandbox automatically, or connect your own Mac/PC on Builder ($25).`}
              </p>
              {agent.compute?.targets && agent.compute.targets.length > 0 && (
                <ul className={styles.notesList}>
                  {agent.compute.targets.map((t) => (
                    <li key={t.id} className={styles.targetRow}>
                      <span>
                        <strong>{t.name}</strong>{" "}
                        <span className={styles.detailHint}>
                          ({t.label || (t.kind === "gvisor_sandbox" ? "Cloud sandbox" : t.kind === "cloud_computer" ? "Cloud computer" : "Home computer")})
                        </span>
                      </span>
                      <span style={{ color: t.online ? "var(--hg-ok, #16a34a)" : "var(--lite-sub)", fontWeight: 550 }}>
                        {t.online ? "Ready" : t.status || "Offline"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className={styles.actionRow}>
                {agent.compute?.canUseCloudSandbox && (
                  <button
                    type="button"
                    className={styles.secondaryPill}
                    disabled={busy || spinningSandbox}
                    onClick={() =>
                      void run(async () => {
                        const res = await onSpinSandbox();
                        if (!res) return "Checked sandbox status.";
                        if (!res.ok) throw new Error(res.error || "Could not spin up sandbox.");
                        return res.message || (res.created ? "Cloud sandbox is ready!" : "Your cloud sandbox is ready.");
                      }, "Cloud sandbox is ready.")
                    }
                  >
                    {spinningSandbox ? <ThinkingOrb state="working" size={13} /> : <Sparkles size={13} aria-hidden="true" />}
                    Spin up cloud sandbox
                  </button>
                )}
                <button
                  type="button"
                  className={styles.secondaryPill}
                  onClick={onOpenComputeModal}
                >
                  Compare options
                </button>
              </div>
              {agent.compute?.canUseHomeComputer && (
                <div className={styles.detailSection}>
                  <input
                    className={styles.input}
                    value={computerLabel}
                    onChange={(e) => setComputerLabel(e.target.value)}
                    placeholder="Computer name (e.g. Ash's MacBook)"
                    maxLength={80}
                  />
                  <button type="button" className={styles.secondaryPill} disabled={busy} onClick={() => void enrollHomeComputer()}>
                    Connect my computer
                  </button>
                  {installCommand && (
                    <div className={styles.detailSection}>
                      <code className={styles.codeBox}>{installCommand}</code>
                      <button
                        type="button"
                        className={styles.secondaryPill}
                        onClick={() => {
                          void copyTextToClipboard(installCommand).then((ok) => {
                            setCopiedCommand(ok);
                            if (ok) window.setTimeout(() => setCopiedCommand(false), 2000);
                          });
                        }}
                      >
                        {copiedCommand ? "Copied" : "Copy setup command"}
                      </button>
                    </div>
                  )}
                </div>
              )}
              {agent.compute?.canUseCloudSandbox && (
                <div className={styles.actionRow}>
                  <Link href="/dashboard/launch?kind=computer&start=1" className={styles.inlineLink}>
                    Launch cloud computer <ArrowUpRight size={12} aria-hidden="true" />
                  </Link>
                </div>
              )}
            </section>

            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>Telegram</strong>
                <span className={styles.detailHint}>
                  {agent.channels?.telegramConnected
                    ? agent.channels.telegramBotUsername
                      ? `Connected · @${agent.channels.telegramBotUsername}`
                      : "Connected"
                    : "Not connected"}
                </span>
              </div>
              <p className={styles.detailHint}>
                Just paste your bot token from @BotFather. Hivra registers the webhook automatically.
              </p>
              <SetupGuide
                id="lite-guide-telegram"
                title="How to get a Telegram bot token (60 sec)"
                open={openGuide === "telegram"}
                onToggle={() => setOpenGuide(openGuide === "telegram" ? null : "telegram")}
              >
                <ol className={styles.guideSteps}>
                  <li>
                    Open{" "}
                    <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className={styles.inlineLink}>
                      @BotFather in Telegram <ExternalLink size={11} aria-hidden="true" />
                    </a>{" "}
                    and send <code>/newbot</code>.
                  </li>
                  <li>Pick any display name (e.g. <strong>{agent.name}</strong>) and a username ending in <code>bot</code>.</li>
                  <li>Copy the <strong>HTTP API token</strong> (looks like <code>123456:ABC...</code>) and paste it below.</li>
                  <li>Click <strong>Connect Telegram</strong>, then open your new bot in Telegram and tap <strong>Start</strong>.</li>
                </ol>
              </SetupGuide>
              <input
                className={styles.input}
                value={tgToken}
                onChange={(e) => setTgToken(e.target.value)}
                placeholder="Paste BotFather token (e.g. 123456:ABC...)"
                type="password"
                autoComplete="off"
              />
              <button
                type="button"
                className={styles.ghostLinkBtn}
                onClick={() => setTgAdvanced((v) => !v)}
              >
                {tgAdvanced ? "Hide custom webhook secret" : "Advanced: custom webhook secret (optional)"}
              </button>
              {tgAdvanced && (
                <input
                  className={styles.input}
                  value={tgSecret}
                  onChange={(e) => setTgSecret(e.target.value)}
                  placeholder="Optional webhook secret (16+ chars, auto-generated if blank)"
                  type="password"
                  autoComplete="off"
                />
              )}
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryPill}
                  disabled={busy || !tgToken.trim() || (tgSecret.trim().length > 0 && tgSecret.trim().length < 16)}
                  onClick={() =>
                    void patch(
                      {
                        telegram: {
                          botToken: tgToken.trim(),
                          autoRegisterWebhook: true,
                          ...(tgSecret.trim() ? { webhookSecret: tgSecret.trim() } : {}),
                        },
                      },
                      "Telegram connected. Open your bot and tap Start.",
                    ).then((ok) => {
                      if (!ok) return;
                      setTgToken("");
                      setTgSecret("");
                    })
                  }
                >
                  <Send size={13} /> Connect Telegram
                </button>
                {agent.channels?.telegramConnected && (
                  <button
                    type="button"
                    className={styles.secondaryPill}
                    disabled={busy}
                    onClick={() => patch({ telegram: null }, "Telegram disconnected.")}
                  >
                    Disconnect
                  </button>
                )}
              </div>
            </section>

            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>WhatsApp</strong>
                <span className={styles.detailHint}>
                  {agent.channels?.whatsappConnected ? "Connected" : "Not connected"}
                </span>
              </div>
              <p className={styles.detailHint}>
                Connect via Meta&apos;s free WhatsApp Cloud API (service replies to your messages are free).
              </p>
              <SetupGuide
                id="lite-guide-whatsapp"
                title="How to connect WhatsApp (Meta Cloud API)"
                open={openGuide === "whatsapp"}
                onToggle={() => setOpenGuide(openGuide === "whatsapp" ? null : "whatsapp")}
              >
                <ol className={styles.guideSteps}>
                  <li>
                    Open{" "}
                    <a href="https://developers.facebook.com/apps" target="_blank" rel="noreferrer" className={styles.inlineLink}>
                      Meta for Developers <ExternalLink size={11} aria-hidden="true" />
                    </a>
                    , click <strong>Create App</strong> → <strong>Other</strong> → <strong>Business</strong>, and add the <strong>WhatsApp</strong> product.
                  </li>
                  <li>
                    In <strong>WhatsApp → API Setup</strong>, copy your <strong>Phone number ID</strong> and generate a permanent <strong>Access Token</strong> (System User token).
                  </li>
                  <li>
                    In <strong>App Settings → Basic</strong>, copy your <strong>App Secret</strong>.
                  </li>
                  <li>
                    In <strong>WhatsApp → Configuration</strong>, paste the Webhook URL below and choose any 8+ character Verify Token, then subscribe to <code>messages</code>.
                  </li>
                </ol>
                {agent.webhookUrls?.whatsapp && (
                  <CopyRow label="Your WhatsApp webhook URL" value={agent.webhookUrls.whatsapp} />
                )}
              </SetupGuide>
              <input className={styles.input} value={waPhoneId} onChange={(e) => setWaPhoneId(e.target.value)} placeholder="Meta phone number ID" />
              <input className={styles.input} value={waAccessToken} onChange={(e) => setWaAccessToken(e.target.value)} placeholder="WhatsApp Cloud API access token" type="password" autoComplete="off" />
              <input className={styles.input} value={waAppSecret} onChange={(e) => setWaAppSecret(e.target.value)} placeholder="Meta app secret (16+ chars)" type="password" autoComplete="off" />
              <input className={styles.input} value={waVerifyToken} onChange={(e) => setWaVerifyToken(e.target.value)} placeholder="Webhook verify token (8+ chars)" autoComplete="off" />
              <input className={styles.input} value={waOwnerPhone} onChange={(e) => setWaOwnerPhone(e.target.value)} placeholder="Your WhatsApp number for check-ins (e.g. 15551234567, optional)" autoComplete="off" />
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryPill}
                  disabled={busy || !waPhoneId.trim() || !waAccessToken.trim() || waAppSecret.trim().length < 16 || waVerifyToken.trim().length < 8}
                  onClick={() =>
                    patch(
                      {
                        whatsapp: {
                          phoneNumberId: waPhoneId.trim(),
                          accessToken: waAccessToken.trim(),
                          appSecret: waAppSecret.trim(),
                          verifyToken: waVerifyToken.trim(),
                          ...(waOwnerPhone.trim() ? { ownerPhone: waOwnerPhone.trim() } : {}),
                        },
                      },
                      "WhatsApp connected.",
                    ).then((ok) => {
                      if (!ok) return;
                      setWaAccessToken("");
                      setWaAppSecret("");
                    })
                  }
                >
                  Connect WhatsApp
                </button>
                {agent.channels?.whatsappConnected && (
                  <button type="button" className={styles.secondaryPill} disabled={busy} onClick={() => patch({ whatsapp: null }, "WhatsApp disconnected.")}>
                    Disconnect
                  </button>
                )}
              </div>
            </section>

            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>Discord</strong>
                <span className={styles.detailHint}>
                  {agent.channels?.discordConnected ? "Connected" : "Not connected"}
                </span>
              </div>
              <SetupGuide
                id="lite-guide-discord"
                title="How to set up Discord"
                open={openGuide === "discord"}
                onToggle={() => setOpenGuide(openGuide === "discord" ? null : "discord")}
              >
                <ol className={styles.guideSteps}>
                  <li>
                    Go to the{" "}
                    <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer" className={styles.inlineLink}>
                      Discord Developer Portal <ExternalLink size={11} aria-hidden="true" />
                    </a>{" "}
                    and click <strong>New Application</strong>.
                  </li>
                  <li>
                    Open <strong>Bot</strong> → <strong>Reset Token</strong> → copy the bot token, and enable <strong>Message Content Intent</strong>.
                  </li>
                  <li>
                    In Discord, turn on <strong>Developer Mode</strong> (Settings → Advanced), right-click your channel, and click <strong>Copy Channel ID</strong>.
                  </li>
                  <li>
                    Pick any 16+ character webhook secret below and send requests with header <code>x-hivra-discord-secret</code> to the webhook URL.
                  </li>
                </ol>
                {agent.webhookUrls?.discord && (
                  <CopyRow label="Your Discord webhook URL" value={agent.webhookUrls.discord} />
                )}
              </SetupGuide>
              <input className={styles.input} value={dcSecret} onChange={(e) => setDcSecret(e.target.value)} placeholder="Discord webhook secret (16+ chars)" type="password" autoComplete="off" />
              <input className={styles.input} value={dcBotToken} onChange={(e) => setDcBotToken(e.target.value)} placeholder="Bot token (needed for replies & check-ins)" type="password" autoComplete="off" />
              <input className={styles.input} value={dcChannelId} onChange={(e) => setDcChannelId(e.target.value)} placeholder="Channel ID (needed for check-ins)" />
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryPill}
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
                    ).then((ok) => {
                      if (!ok) return;
                      setDcSecret("");
                      setDcBotToken("");
                    })
                  }
                >
                  Connect Discord
                </button>
                {agent.channels?.discordConnected && (
                  <button type="button" className={styles.secondaryPill} disabled={busy} onClick={() => patch({ discord: null }, "Discord disconnected.")}>
                    Disconnect
                  </button>
                )}
              </div>
            </section>

            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>
                  <MessageCircle size={13} aria-hidden="true" /> iMessage (Mac only)
                </strong>
                <span className={styles.detailHint}>
                  {homeComputers.some((c) => c.online) ? "Mac ready" : "Requires a Mac"}
                </span>
              </div>
              <p className={styles.detailHint}>
                Apple does not offer a cloud API for iMessage. Messages have to go through the Messages app on a Mac you own (via Hivra Desktop or BlueBubbles).
              </p>
              <SetupGuide
                id="lite-guide-imessage"
                title="How iMessage works with Hivra"
                open={openGuide === "imessage"}
                onToggle={() => setOpenGuide(openGuide === "imessage" ? null : "imessage")}
              >
                <ol className={styles.guideSteps}>
                  <li>Install <strong>Hivra for Mac</strong> and connect your Mac under <strong>Computers</strong>.</li>
                  <li>Grant Messages / Automation permission on macOS so your agent can send &amp; read iMessages locally on your Mac.</li>
                  <li>Want instant phone texting without leaving a Mac running 24/7? Use <strong>Telegram</strong> above or enable <strong>App &amp; browser alerts</strong> in Check-ins.</li>
                </ol>
              </SetupGuide>
              <div className={styles.actionRow}>
                <Link href="/dashboard/computers" className={styles.secondaryPill}>
                  Connect a Mac <ArrowUpRight size={12} aria-hidden="true" />
                </Link>
              </div>
            </section>

            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>Custom webhook</strong>
                <span className={styles.detailHint}>
                  {agent.channels?.webhookConnected ? "Connected" : "Not connected"}
                </span>
              </div>
              {agent.webhookUrls?.webhook && (
                <CopyRow label="Inbound webhook URL" value={agent.webhookUrls.webhook} />
              )}
              <input className={styles.input} value={whSecret} onChange={(e) => setWhSecret(e.target.value)} placeholder="Shared webhook secret (16+ chars)" type="password" autoComplete="off" />
              <input className={styles.input} value={whOutbound} onChange={(e) => setWhOutbound(e.target.value)} placeholder="Outbound HTTPS URL (optional)" />
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryPill}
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
                    ).then((ok) => {
                      if (ok) setWhSecret("");
                    })
                  }
                >
                  Save webhook
                </button>
                {agent.channels?.webhookConnected && (
                  <button type="button" className={styles.secondaryPill} disabled={busy} onClick={() => patch({ webhook: null }, "Webhook removed.")}>
                    Remove
                  </button>
                )}
              </div>
            </section>
          </>
        )}

        {tab === "checkins" && (
          <>
            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>
                  <Sparkles size={14} aria-hidden="true" /> Proactive nudges
                </strong>
                <span className={(agent.proactiveMode ?? "on") === "on" ? styles.tagOk : styles.tagMuted}>
                  {(agent.proactiveMode ?? "on") === "on"
                    ? "On"
                    : agent.proactiveMode === "quiet"
                      ? "Quiet"
                      : "Off"}
                </span>
              </div>
              <div className={styles.modelSourceTabs} role="radiogroup" aria-label="Proactive nudges">
                {(
                  [
                    ["on", "On"],
                    ["quiet", "Quiet"],
                    ["off", "Off"],
                  ] as const
                ).map(([mode, label]) => {
                  const active = (agent.proactiveMode ?? "on") === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-selected={active ? "true" : "false"}
                      className={styles.modelSourceTab}
                      disabled={busy}
                      onClick={() =>
                        void patch(
                          { proactiveMode: mode satisfies ProactiveMode },
                          mode === "on"
                            ? `${agent.name} will check in proactively when something is genuinely useful.`
                            : mode === "quiet"
                              ? "Quiet mode on — only your explicit check-ins will run."
                              : "Proactive nudges turned off.",
                        )
                      }
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <p className={styles.detailHint}>
                When on, {agent.name} can wake up occasionally to follow up on your goals or surface something timely — backs off if you&apos;re busy and stops immediately if you say &ldquo;leave me alone.&rdquo;
              </p>
            </section>

            <section className={styles.detailSection}>
              <div className={styles.pushBanner}>
                <div className={styles.pushBannerCopy}>
                  <strong>
                    <Bell size={13} aria-hidden="true" /> Phone &amp; desktop alerts
                  </strong>
                  <span className={styles.detailHint}>
                    {push.status === "subscribed"
                      ? "Lock-screen alerts are active on this device for check-ins set to App & browser alert."
                      : push.status === "needs-ios-install"
                        ? "On iPhone/iPad: tap Share → Add to Home Screen, open Hivra from your Home Screen, then turn on alerts."
                        : push.status === "denied"
                          ? "Notifications are blocked in your browser settings. Re-enable them for Hivra and refresh."
                          : "Get a push notification on your phone or browser whenever a reminder or check-in runs."}
                  </span>
                </div>
                {(push.status === "ready" || push.status === "subscribed") && (
                  <div className={styles.actionRow}>
                    {push.status === "ready" ? (
                      <button
                        type="button"
                        className={styles.primaryPillSmall}
                        disabled={push.busy}
                        onClick={() => void push.subscribe()}
                      >
                        <Bell size={12} aria-hidden="true" /> {push.busy ? "Enabling..." : "Enable alerts"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={styles.taskNeutralBtn}
                        disabled={push.busy}
                        onClick={() => void push.sendTest()}
                      >
                        Send test alert
                      </button>
                    )}
                  </div>
                )}
                {push.testFeedback && <span className={styles.detailHint}>{push.testFeedback}</span>}
                {push.error && <span className={styles.composerError} style={{ paddingLeft: 0 }}>{push.error}</span>}
              </div>

              <p className={styles.detailHint}>
                {agent.name} can reach out on a schedule so you don&apos;t have to remember to ask. ({scheduleUsage.usedToday} of {scheduleUsage.dailyLimit} used today)
              </p>

              <div className={styles.actionRow}>
                {CHECKIN_PRESETS.map((preset) => {
                  const existing = findExistingScheduleByTitle(preset.title);
                  return (
                    <button
                      key={preset.title}
                      type="button"
                      className={existing ? styles.presetAddedPill : styles.secondaryPill}
                      disabled={busy}
                      onClick={() => {
                        if (existing) {
                          setHighlightedScheduleId(existing.id);
                          setMessage({ text: `"${preset.title}" is already set up below.`, isError: false });
                          return;
                        }
                        const defaultCh: ScheduleChannel = push.status === "subscribed" ? "push" : "web";
                        void createSchedule(preset.title, preset.prompt, preset.intervalMinutes, defaultCh);
                      }}
                    >
                      {existing ? <Check size={12} aria-hidden="true" /> : <Plus size={12} aria-hidden="true" />}
                      {preset.title}
                      {existing ? " · Added" : ""}
                    </button>
                  );
                })}
              </div>

              {schedules.length > 0 && (
                <ul className={styles.notesList}>
                  {schedules.map((s) => {
                    const confirming = confirmDeleteScheduleId === s.id;
                    const highlighted = highlightedScheduleId === s.id;
                    return (
                      <li
                        key={s.id}
                        ref={(el) => {
                          scheduleRefs.current[s.id] = el;
                        }}
                        className={`${styles.scheduleCard} ${highlighted ? styles.scheduleCardHighlight : ""}`}
                      >
                        <div className={styles.scheduleCardTop}>
                          <strong>{s.title}</strong>
                          <span className={styles.detailHint}>
                            Every {s.intervalMinutes >= 60 ? `${Math.round(s.intervalMinutes / 60)}h` : `${s.intervalMinutes}m`} · {CHANNEL_LABELS[s.channel] ?? s.channel}
                          </span>
                        </div>
                        {confirming ? (
                          <div className={styles.confirmInlineRow}>
                            <span className={styles.detailHint}>Remove &ldquo;{s.title}&rdquo;?</span>
                            <div className={styles.scheduleCardActions}>
                              <button
                                type="button"
                                className={styles.taskNeutralBtn}
                                disabled={busy}
                                onClick={() => setConfirmDeleteScheduleId(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className={styles.dangerInlineBtn}
                                disabled={busy}
                                onClick={() =>
                                  void run(async () => {
                                    await liteApi("DELETE", `/agents/${agent.id}/schedules/${s.id}`);
                                    setConfirmDeleteScheduleId(null);
                                    await onSchedulesChanged();
                                  }, "Removed.")
                                }
                              >
                                Confirm delete
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className={styles.scheduleCardActions}>
                            <button
                              type="button"
                              className={styles.taskNeutralBtn}
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  await liteApi("POST", `/agents/${agent.id}/schedules/${s.id}/run`, {});
                                  await onSchedulesChanged();
                                  if (onRefreshAgent) await onRefreshAgent().catch(() => {});
                                }, `Ran ${s.title}.`)
                              }
                            >
                              <Play size={11} /> Run now
                            </button>
                            <button
                              type="button"
                              className={styles.taskNeutralBtn}
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  await liteApi("PATCH", `/agents/${agent.id}/schedules/${s.id}`, { enabled: !s.enabled });
                                  await onSchedulesChanged();
                                }, s.enabled ? "Paused." : "Resumed.")
                              }
                            >
                              {s.enabled ? "Pause" : "Resume"}
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete ${s.title}`}
                              className={styles.iconGhostBtn}
                              disabled={busy}
                              onClick={() => setConfirmDeleteScheduleId(s.id)}
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className={styles.detailSection}>
              <strong className={styles.detailSectionTitle}>Add a custom check-in</strong>
              <input className={styles.input} value={schedTitle} onChange={(e) => setSchedTitle(e.target.value)} placeholder="Title (e.g. Friday review)" maxLength={80} />
              <textarea className={styles.textarea} style={{ minHeight: 72 }} value={schedPrompt} onChange={(e) => setSchedPrompt(e.target.value)} placeholder="What should your agent check or send?" maxLength={1000} />
              <div className={styles.twoCol}>
                <select
                  aria-label="Check-in frequency"
                  className={styles.select}
                  value={schedInterval}
                  onChange={(e) => setSchedInterval(Number(e.target.value))}
                >
                  <option value={60}>Every hour</option>
                  <option value={360}>Every 6 hours</option>
                  <option value={720}>Twice a day</option>
                  <option value={1440}>Once a day</option>
                  <option value={10080}>Once a week</option>
                </select>
                <select
                  aria-label="Check-in delivery channel"
                  className={styles.select}
                  value={schedChannel}
                  onChange={(e) => setSchedChannel(e.target.value as ScheduleChannel)}
                >
                  <option value="web">Web chat</option>
                  <option value="push">App &amp; browser alert</option>
                  <option value="telegram">Telegram</option>
                  <option value="whatsapp">WhatsApp</option>
                  <option value="discord">Discord</option>
                  <option value="webhook">Webhook</option>
                </select>
              </div>
              <button
                type="button"
                className={styles.secondaryPill}
                disabled={busy || !schedTitle.trim() || !schedPrompt.trim()}
                onClick={() => void createSchedule(schedTitle.trim(), schedPrompt.trim(), schedInterval, schedChannel)}
              >
                Add check-in
              </button>
            </section>
          </>
        )}

        {tab === "credits" && (
          <>
            <LiteAgentModelCard
              key={agent.id}
              agent={agent}
              entitlement={entitlement}
              busy={busy}
              onPatch={patch}
              onStatusMessage={setMessage}
            />

            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>Hivra credits</strong>
                {entitlement && entitlement.managedVeniceAvailableMicroUsd > 0 && (
                  <span className={styles.tagOk}>
                    {formatUsdFromMicro(entitlement.managedVeniceAvailableMicroUsd)} ready
                  </span>
                )}
              </div>
              <p className={styles.detailHint}>
                {entitlement && entitlement.managedVeniceAvailableMicroUsd > 0
                  ? `You have ${formatUsdFromMicro(entitlement.managedVeniceAvailableMicroUsd)} in Hivra model credits ready to use across frontier models, chat, images, and web search.`
                  : entitlement && entitlement.starterAllowance.remainingMicroUsd <= 0
                    ? entitlement.starterAllowance.claimed
                      ? "Your starter credits are used up. Top up Hivra credits below, sign in with ChatGPT, or plug in your own model key above."
                      : "Top up Hivra credits below, sign in with ChatGPT, or plug in your own model key above."
                    : "Starter credits are included for Auto mode. Top up Hivra credits for frontier models, or sign in with ChatGPT above."}
              </p>
              <div className={styles.actionRow}>
                <Link href="/dashboard/billing?tab=credits#managed-venice" className={styles.primaryPillSmall}>
                  Add credits <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
                <Link href="/dashboard/billing?tab=plans" className={styles.secondaryPill}>
                  Manage plan
                </Link>
              </div>
            </section>
          </>
        )}
      </div>
    </aside>
  );
}
