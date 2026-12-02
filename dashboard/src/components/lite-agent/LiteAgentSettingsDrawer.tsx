"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Brain, Check, Cpu, KeyRound, Palette, Play, Plus, Send, Trash2, X } from "lucide-react";

import { copyTextToClipboard } from "@/lib/client/clipboard";
import { BUBBLE_ACCENTS, type LiteAgentVisualPrefs } from "./bubble-theme";
import {
  CHECKIN_PRESETS,
  formatUsdFromMicro,
  liteApi,
  type Agent,
  type DrawerTab,
  type EntitlementSummary,
  type ScheduleItem,
} from "./types";
import styles from "./LiteAgentApp.module.css";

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
  onSchedulesChanged,
  onDeleted,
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
  onSchedulesChanged: () => Promise<void>;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(agent.name);
  const [persona, setPersona] = useState(agent.persona);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");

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
  const [copiedCommand, setCopiedCommand] = useState(false);

  const [schedTitle, setSchedTitle] = useState("");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [schedInterval, setSchedInterval] = useState(1440);
  const [schedChannel, setSchedChannel] = useState<"web" | "telegram" | "discord" | "webhook">("web");

  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    setName(agent.name);
    setPersona(agent.persona);
  }, [agent.id, agent.name, agent.persona]);

  const run = async (work: () => Promise<void>, done: string): Promise<boolean> => {
    setBusy(true);
    setMessage(null);
    try {
      await work();
      setMessage(done);
      return true;
    } catch (e) {
      setMessage((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const patch = (body: Record<string, unknown>, done: string) =>
    run(async () => {
      const { agent: patched } = await liteApi<{ agent: Agent }>("PATCH", `/agents/${agent.id}`, body);
      const refreshed = await liteApi<{ agent: Agent }>("GET", `/agents/${agent.id}`)
        .then((res) => res.agent)
        .catch(() => ({
          ...patched,
          compute: patched.compute ?? agent.compute,
          sharedMemoryConnected: patched.sharedMemoryConnected ?? agent.sharedMemoryConnected,
          sharedMemoryBackend: patched.sharedMemoryBackend ?? agent.sharedMemoryBackend,
        }));
      onChange(refreshed);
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
    channel: "web" | "telegram" | "discord" | "webhook",
  ) =>
    run(async () => {
      await liteApi("POST", `/agents/${agent.id}/schedules`, { title, prompt, intervalMinutes, channel });
      await onSchedulesChanged();
      setSchedTitle("");
      setSchedPrompt("");
    }, "Check-in added.");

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
            ["channels", "Channels"],
            ["checkins", "Check-ins"],
            ["credits", "Credits"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            id={`lite-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-controls="lite-settings-tabpanel"
            data-active={tab === id ? "true" : "false"}
            className={styles.segmentedTab}
            onClick={() => onTabChange(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {message && <p className={styles.statusMessage} role="status">{message}</p>}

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
                  <strong id="lite-instant-replies-label">Show replies instantly</strong>
                  <span id="lite-instant-replies-hint">Skip typing pauses between multi-bubble beats.</span>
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

              <label className={styles.field}>
                Personality and instructions
                <textarea className={styles.textarea} value={persona} onChange={(e) => setPersona(e.target.value)} maxLength={4000} />
              </label>
              <button
                type="button"
                className={styles.secondaryPill}
                disabled={busy || !name.trim()}
                onClick={() => patch({ name: name.trim(), persona: persona.trim() }, "Saved.")}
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
                onClick={() => {
                  if (!window.confirm(`Delete ${agent.name} and everything it remembers? This can't be undone.`)) return;
                  void run(async () => {
                    await liteApi("DELETE", `/agents/${agent.id}`);
                    onDeleted();
                  }, "Deleted.");
                }}
              >
                Delete this agent
              </button>
            </section>
          </>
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
                Let {agent.name} run commands on your own computer (with your OK) or on a Hivra Cloud computer or sandbox, while keeping this same chat and memory.
              </p>
              {agent.compute?.targets && agent.compute.targets.length > 0 && (
                <ul className={styles.notesList}>
                  {agent.compute.targets.map((t) => (
                    <li key={t.id} className={styles.targetRow}>
                      <span>
                        <strong>{t.name}</strong>{" "}
                        <span className={styles.detailHint}>
                          ({t.label || (t.kind === "gvisor_sandbox" ? "gVisor sandbox" : t.kind === "cloud_computer" ? "Cloud computer" : "Home computer")})
                        </span>
                      </span>
                      <span style={{ color: t.online ? "var(--hg-ok, #16a34a)" : "var(--lite-sub)", fontWeight: 550 }}>
                        {t.online ? "Ready" : t.status || "Offline"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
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
              <div className={styles.actionRow}>
                {agent.compute?.canUseCloudSandbox ? (
                  <Link href="/dashboard/launch?kind=computer&start=1" className={styles.secondaryPill}>
                    Launch cloud computer
                  </Link>
                ) : !agent.compute?.canUseHomeComputer ? (
                  <p className={styles.detailHint}>
                    Unlock connecting your own computer on Builder ($25) or a Hivra Cloud computer on Pro, Power, or Command.{" "}
                    <Link href="/dashboard/billing" className={styles.inlineLink}>
                      View plans
                    </Link>
                  </p>
                ) : (
                  <Link href="/dashboard/billing" className={styles.inlineLink}>
                    Upgrade for Hivra Cloud computers
                  </Link>
                )}
              </div>
            </section>

            <section className={styles.detailSection}>
              <div className={styles.detailSectionHead}>
                <strong className={styles.detailSectionTitle}>Telegram</strong>
                <span className={styles.detailHint}>
                  {agent.channels?.telegramConnected ? "Connected" : "Not connected"}
                </span>
              </div>
              <p className={styles.detailHint}>
                Create a bot with @BotFather, paste the token below, and pick a secret phrase (16+ characters).
              </p>
              <input className={styles.input} value={tgToken} onChange={(e) => setTgToken(e.target.value)} placeholder="Telegram bot token" type="password" autoComplete="off" />
              <input className={styles.input} value={tgSecret} onChange={(e) => setTgSecret(e.target.value)} placeholder="Webhook secret (16+ chars)" type="password" autoComplete="off" />
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.secondaryPill}
                  disabled={busy || !tgToken.trim() || tgSecret.trim().length < 16}
                  onClick={() =>
                    void patch({ telegram: { botToken: tgToken.trim(), webhookSecret: tgSecret.trim() } }, "Telegram connected.").then((ok) => {
                      if (!ok) return;
                      setTgToken("");
                      setTgSecret("");
                    })
                  }
                >
                  <Send size={13} /> Connect Telegram
                </button>
                {agent.channels?.telegramConnected && (
                  <button type="button" className={styles.secondaryPill} disabled={busy} onClick={() => patch({ telegram: null }, "Telegram disconnected.")}>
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
              <input className={styles.input} value={waPhoneId} onChange={(e) => setWaPhoneId(e.target.value)} placeholder="Meta phone number ID" />
              <input className={styles.input} value={waAccessToken} onChange={(e) => setWaAccessToken(e.target.value)} placeholder="WhatsApp Cloud API access token" type="password" autoComplete="off" />
              <input className={styles.input} value={waAppSecret} onChange={(e) => setWaAppSecret(e.target.value)} placeholder="Meta app secret (16+ chars)" type="password" autoComplete="off" />
              <input className={styles.input} value={waVerifyToken} onChange={(e) => setWaVerifyToken(e.target.value)} placeholder="Webhook verify token (8+ chars)" autoComplete="off" />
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
              <input className={styles.input} value={dcSecret} onChange={(e) => setDcSecret(e.target.value)} placeholder="Discord webhook secret (16+ chars)" type="password" autoComplete="off" />
              <input className={styles.input} value={dcBotToken} onChange={(e) => setDcBotToken(e.target.value)} placeholder="Bot token (optional, for check-ins)" type="password" autoComplete="off" />
              <input className={styles.input} value={dcChannelId} onChange={(e) => setDcChannelId(e.target.value)} placeholder="Channel ID (optional)" />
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
                <strong className={styles.detailSectionTitle}>Custom webhook</strong>
                <span className={styles.detailHint}>
                  {agent.channels?.webhookConnected ? "Connected" : "Not connected"}
                </span>
              </div>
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
              <p className={styles.detailHint}>
                Your agent can reach out on a schedule so you don&apos;t have to remember to ask. ({scheduleUsage.usedToday} of {scheduleUsage.dailyLimit} used today)
              </p>

              <div className={styles.actionRow}>
                {CHECKIN_PRESETS.map((preset) => (
                  <button
                    key={preset.title}
                    type="button"
                    className={styles.secondaryPill}
                    disabled={busy}
                    onClick={() => void createSchedule(preset.title, preset.prompt, preset.intervalMinutes, "web")}
                  >
                    <Plus size={12} /> {preset.title}
                  </button>
                ))}
              </div>

              {schedules.length > 0 && (
                <ul className={styles.notesList}>
                  {schedules.map((s) => (
                    <li key={s.id} className={styles.scheduleCard}>
                      <div className={styles.scheduleCardTop}>
                        <strong>{s.title}</strong>
                        <span className={styles.detailHint}>
                          Every {s.intervalMinutes >= 60 ? `${Math.round(s.intervalMinutes / 60)}h` : `${s.intervalMinutes}m`} · {s.channel}
                        </span>
                      </div>
                      <div className={styles.scheduleCardActions}>
                        <button
                          type="button"
                          className={styles.taskNeutralBtn}
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await liteApi("POST", `/agents/${agent.id}/schedules/${s.id}/run`, {});
                              await onSchedulesChanged();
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
                          onClick={() =>
                            void run(async () => {
                              await liteApi("DELETE", `/agents/${agent.id}/schedules/${s.id}`);
                              await onSchedulesChanged();
                            }, "Removed.")
                          }
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className={styles.detailSection}>
              <strong className={styles.detailSectionTitle}>Add a custom check-in</strong>
              <input className={styles.input} value={schedTitle} onChange={(e) => setSchedTitle(e.target.value)} placeholder="Title (e.g. Friday review)" maxLength={80} />
              <textarea className={styles.textarea} style={{ minHeight: 72 }} value={schedPrompt} onChange={(e) => setSchedPrompt(e.target.value)} placeholder="What should your agent check or send?" maxLength={1000} />
              <div className={styles.twoCol}>
                <select className={styles.select} value={schedInterval} onChange={(e) => setSchedInterval(Number(e.target.value))}>
                  <option value={60}>Every hour</option>
                  <option value={360}>Every 6 hours</option>
                  <option value={720}>Twice a day</option>
                  <option value={1440}>Once a day</option>
                  <option value={10080}>Once a week</option>
                </select>
                <select
                  className={styles.select}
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
            <section className={styles.detailSection}>
              <strong className={styles.detailSectionTitle}>Hivra credits</strong>
              <p className={styles.detailHint}>
                {entitlement && entitlement.managedVeniceAvailableMicroUsd > 0
                  ? `You have ${formatUsdFromMicro(entitlement.managedVeniceAvailableMicroUsd)} in Hivra model credits ready to use.`
                  : entitlement && entitlement.starterAllowance.remainingMicroUsd <= 0
                    ? entitlement.starterAllowance.claimed
                      ? "Your starter credits are used up. Add Hivra credits in Billing or plug in your own model key below."
                      : "Add Hivra credits in Billing or plug in your own model key below to power cloud replies."
                    : "Starter credits are included to get you going. Add Hivra credits anytime in Billing or plug in your own model key below."}
              </p>
              <Link href="/dashboard/billing" className={styles.secondaryPill}>
                Add credits in Billing
              </Link>
            </section>

            <section className={styles.detailSection}>
              <strong className={styles.detailSectionTitle}>
                <KeyRound size={14} aria-hidden="true" /> Your own model key
              </strong>
              <p className={styles.detailHint}>
                {agent.usesOwnKey
                  ? `Using your own key with ${agent.ownKeyModel}.`
                  : "Bring any OpenAI-compatible provider key to chat without daily limits."}
              </p>
              {agent.usesOwnKey ? (
                <button type="button" className={styles.secondaryPill} disabled={busy} onClick={() => patch({ ownKey: null }, "Switched back to Hivra credits.")}>
                  Remove my key
                </button>
              ) : (
                <>
                  <input className={styles.input} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.provider.com/v1" />
                  <input className={styles.input} value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model id" />
                  <input className={styles.input} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="API key" type="password" autoComplete="off" />
                  <button
                    type="button"
                    className={styles.secondaryPill}
                    disabled={busy || !baseUrl.trim() || !model.trim() || !apiKey.trim()}
                    onClick={() =>
                      void patch({ ownKey: { baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey.trim() } }, "Your key is saved.").then((ok) => {
                        if (ok) setApiKey("");
                      })
                    }
                  >
                    Use my key
                  </button>
                </>
              )}
            </section>
          </>
        )}

      </div>
    </aside>
  );
}
