"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  getTelegramWakeSetting,
  saveAgentSleepSettings,
  saveTelegramWakeSetting,
  sleepAgentNow,
  wakeAgent,
  type AgentSleepPolicy,
  type HivraAgent,
  type TelegramWakeSetting,
} from "@/lib/hivra/agent-api";
import { agentSleepView, telegramWakeUiEnabled } from "@/lib/hivra/agent-sleep-ui";
import { holdAutoWake, releaseAutoWake } from "../useAgentWake";
import { ManageChannelWake } from "./ManageChannelWake";
import { manageButtonGhost, manageCard, manageDisabled, manageLabel, manageMuted, manageSpin } from "./manage-styles";

type ActionBusy = "nap" | "hibernate" | "wake" | null;
type SavingSwitches = { policy: boolean; always_on: boolean; telegram: boolean };

/** Plain words for how a manual sleep ended. */
function sleepNote(tier: "nap" | "hibernate", outcome: string): string {
  if (outcome === "slept") return tier === "nap" ? "Your agent is napping." : "Your agent is hibernating.";
  if (outcome === "aborted" || outcome === "not_idle") return "Your agent is busy right now, so it stayed awake.";
  return "Your agent cannot sleep right now, so it stayed awake.";
}

function Switch({ checked, label, disabled, busy, onToggle }: {
  checked: boolean; label: string; disabled: boolean; busy: boolean; onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={onToggle}
      style={{
        flex: "none", width: 38, height: 22, borderRadius: 11, padding: 2, marginTop: 1,
        border: "1px solid " + (checked ? "var(--ink-black)" : "var(--etched-border)"),
        background: checked ? "var(--ink-black)" : "transparent",
        cursor: disabled ? "default" : "pointer", opacity: disabled && !busy ? 0.6 : 1,
      }}
    >
      <span style={{
        display: "block", width: 16, height: 16, borderRadius: 8,
        background: checked ? "var(--bg-surface)" : "var(--text-muted)",
        transform: checked ? "translateX(16px)" : "none", transition: "transform 120ms ease",
      }} />
    </button>
  );
}

/**
 * Manage › Overview: when this agent may sleep. "Sleep when idle" lets it nap
 * while nobody uses it, "Keep awake" stops that, and the test buttons put it to
 * sleep or wake it by hand. Shown only where the sleep screens are switched on,
 * for a running agent.
 */
export function ManageSleepSettings({ agent, onChanged }: { agent: HivraAgent; onChanged: () => void }) {
  const view = agentSleepView(agent);
  const [saved, setSaved] = useState<{ agentId: string; policy?: AgentSleepPolicy | null; alwaysOn?: boolean } | null>(null);
  const [optimisticSleep, setOptimisticSleep] = useState<{ agentId: string; policy?: AgentSleepPolicy | null; alwaysOn?: boolean } | null>(null);
  const [optimisticTelegram, setOptimisticTelegram] = useState<{ agentId: string; enabled: boolean } | null>(null);
  const [savingSwitches, setSavingSwitches] = useState<SavingSwitches>({ policy: false, always_on: false, telegram: false });
  const [actionBusy, setActionBusy] = useState<ActionBusy>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const policyReqRef = useRef(0);
  const alwaysOnReqRef = useRef(0);
  const [telegram, setTelegram] = useState<{ agentId: string; setting: TelegramWakeSetting } | null>(null);
  useEffect(() => {
    if (!telegramWakeUiEnabled()) return;
    let live = true;
    getTelegramWakeSetting(agent.id)
      .then((setting) => { if (live) setTelegram({ agentId: agent.id, setting }); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [agent.id]);
  const telegramSetting = telegram?.agentId === agent.id ? telegram.setting : null;

  const own = saved?.agentId === agent.id ? saved : null;
  const optSleep = optimisticSleep?.agentId === agent.id ? optimisticSleep : null;
  const policy = optSleep?.policy !== undefined ? optSleep.policy : own?.policy !== undefined ? own.policy : agent.sleep_policy ?? null;
  const holderSeat = agent.seat_funding === "holder";
  const storedAlwaysOn = optSleep?.alwaysOn !== undefined ? optSleep.alwaysOn : own?.alwaysOn !== undefined ? own.alwaysOn : agent.always_on;
  const alwaysOn = !holderSeat && storedAlwaysOn === true;
  const sleepWhenIdle = holderSeat ? storedAlwaysOn === false && (policy === "full" || policy === "t1") : policy === "full";
  const telegramChecked = optimisticTelegram?.agentId === agent.id ? optimisticTelegram.enabled : Boolean(telegramSetting?.enabled);
  const asleep = view !== "awake";

  const save = async (which: "policy" | "always_on", patch: { sleep_policy?: "off" | "full"; always_on?: boolean }) => {
    if (savingSwitches[which] || actionBusy !== null) return;
    const reqRef = which === "policy" ? policyReqRef : alwaysOnReqRef;
    const reqId = ++reqRef.current;
    const targetAgentId = agent.id;
    const clearHolderAlwaysOn = which === "policy" && holderSeat;
    setSavingSwitches((prev) => ({ ...prev, [which]: true }));
    setOptimisticSleep((prev) => ({
      agentId: targetAgentId,
      ...(prev?.agentId === targetAgentId ? prev : {}),
      ...(patch.sleep_policy !== undefined ? { policy: patch.sleep_policy } : {}),
      ...(patch.always_on !== undefined ? { alwaysOn: patch.always_on } : {}),
      ...(holderSeat && patch.sleep_policy === "full" ? { alwaysOn: false } : {}),
    }));
    setError(null);
    setNote(null);
    const clearOptimisticField = () => {
      setOptimisticSleep((prev) => {
        if (!prev || prev.agentId !== targetAgentId) return prev;
        const next = { ...prev };
        if (which === "policy") {
          delete next.policy;
          if (clearHolderAlwaysOn) delete next.alwaysOn;
        } else {
          delete next.alwaysOn;
        }
        return next.policy === undefined && next.alwaysOn === undefined ? null : next;
      });
    };
    try {
      const result = await saveAgentSleepSettings(targetAgentId, patch);
      if (reqRef.current === reqId) {
        setSaved((prev) => {
          const base = prev?.agentId === targetAgentId ? prev : { agentId: targetAgentId };
          return which === "policy"
            ? { ...base, policy: result.sleep_policy, ...(clearHolderAlwaysOn ? { alwaysOn: result.always_on } : {}) }
            : { ...base, alwaysOn: result.always_on };
        });
        clearOptimisticField();
      }
      onChanged();
    } catch (cause) {
      if (reqRef.current === reqId) {
        clearOptimisticField();
        setError(cause instanceof Error ? cause.message : "Could not save this setting.");
      }
    } finally {
      setSavingSwitches((prev) => ({ ...prev, [which]: false }));
    }
  };

  const saveTelegram = async (enabled: boolean) => {
    if (savingSwitches.telegram || actionBusy !== null) return;
    setSavingSwitches((prev) => ({ ...prev, telegram: true }));
    setOptimisticTelegram({ agentId: agent.id, enabled });
    setError(null);
    setNote(null);
    try {
      const setting = await saveTelegramWakeSetting(agent.id, enabled);
      setTelegram({ agentId: agent.id, setting });
      setOptimisticTelegram(null);
      onChanged();
    } catch (cause) {
      setOptimisticTelegram(null);
      setError(cause instanceof Error ? cause.message : "Could not save this setting.");
    } finally {
      setSavingSwitches((prev) => ({ ...prev, telegram: false }));
    }
  };

  const anySaving = savingSwitches.policy || savingSwitches.always_on || savingSwitches.telegram;
  const actionsIdle = actionBusy === null && !anySaving;

  const sleepNow = async (tier: "nap" | "hibernate") => {
    if (!actionsIdle) return;
    setActionBusy(tier);
    setError(null);
    setNote(null);
    try {
      const result = await sleepAgentNow(agent.id, tier);
      if (result.outcome === "slept") holdAutoWake(agent.id);
      setNote(sleepNote(tier, result.outcome));
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not put your agent to sleep.");
    } finally {
      setActionBusy(null);
    }
  };

  const wakeNow = async () => {
    if (!actionsIdle) return;
    setActionBusy("wake");
    setError(null);
    setNote(null);
    releaseAutoWake(agent.id);
    const result = await wakeAgent(agent.id);
    if (result.state === "failed") setError(result.message);
    else setNote(result.state === "awake" ? "Your agent is awake." : "Your agent is still waking up.");
    setActionBusy(null);
    onChanged();
  };

  const sleepDisabled = !actionsIdle || asleep;
  return (
    <div style={{ display: "grid", gap: 10 }} data-testid="manage-sleep">
      <div className="mono" style={manageLabel}>Sleep</div>
      <div style={manageCard}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
          <Switch
            checked={sleepWhenIdle && !alwaysOn}
            label="Sleep when idle"
            disabled={savingSwitches.policy || actionBusy !== null || alwaysOn || (holderSeat && sleepWhenIdle)}
            busy={savingSwitches.policy}
            onToggle={() => void save("policy", { sleep_policy: sleepWhenIdle ? "off" : "full" })}
          />
          <div style={{ display: "grid", gap: 2 }}>
            <div style={{ fontSize: 12.5, color: "var(--text-primary)", display: "flex", alignItems: "center", gap: 6 }}>
              Sleep when idle
              {savingSwitches.policy ? <Loader2 size={12} style={{ ...manageSpin, color: "var(--text-muted)" }} /> : null}
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {holderSeat
                ? "This computer is funded by holding tokens. Once enabled, it naps after 4 minutes idle and saves to disk after 16 minutes total."
                : "Your agent naps when no one is using it and wakes when you open it."}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
          <Switch
            checked={alwaysOn}
            label="Keep awake"
            disabled={savingSwitches.always_on || actionBusy !== null || holderSeat}
            busy={savingSwitches.always_on}
            onToggle={() => void save("always_on", { always_on: !alwaysOn })}
          />
          <div style={{ display: "grid", gap: 2 }}>
            <div style={{ fontSize: 12.5, color: "var(--text-primary)", display: "flex", alignItems: "center", gap: 6 }}>
              Keep awake
              {savingSwitches.always_on ? <Loader2 size={12} style={{ ...manageSpin, color: "var(--text-muted)" }} /> : null}
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {holderSeat
                ? "Always on is only available on a paid seat. Token holder terms do not include it."
                : "Your agent never sleeps, so it answers at once."}
            </div>
          </div>
        </div>
        {telegramSetting?.available ? (
          <div style={{ display: "flex", alignItems: "flex-start", gap: 10, borderTop: "1px solid var(--etched-border)", paddingTop: 12 }}>
            <Switch
              checked={telegramChecked}
              label="Wake on Telegram messages"
              disabled={savingSwitches.telegram || actionBusy !== null}
              busy={savingSwitches.telegram}
              onToggle={() => void saveTelegram(!telegramChecked)}
            />
            <div style={{ display: "grid", gap: 2 }}>
              <div style={{ fontSize: 12.5, color: "var(--text-primary)", display: "flex", alignItems: "center", gap: 6 }}>
                Wake on Telegram messages
                {savingSwitches.telegram ? <Loader2 size={12} style={{ ...manageSpin, color: "var(--text-muted)" }} /> : null}
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
                Your agent can sleep while connected to Telegram, and a new message wakes it in a few seconds.
              </div>
            </div>
          </div>
        ) : null}
        <ManageChannelWake agentId={agent.id} disabled={actionBusy !== null} onChanged={onChanged} />
        <div style={{ borderTop: "1px solid var(--etched-border)", paddingTop: 12, display: "grid", gap: 8 }}>
          <div style={manageMuted}>For testing: put this agent to sleep now, or wake it.</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" disabled={sleepDisabled} onClick={() => void sleepNow("nap")} style={manageDisabled(manageButtonGhost, sleepDisabled)}>
              {actionBusy === "nap" ? <Loader2 size={14} style={manageSpin} /> : null} Nap now
            </button>
            <button type="button" disabled={sleepDisabled} onClick={() => void sleepNow("hibernate")} style={manageDisabled(manageButtonGhost, sleepDisabled)}>
              {actionBusy === "hibernate" ? <Loader2 size={14} style={manageSpin} /> : null} Hibernate now
            </button>
            <button type="button" disabled={!actionsIdle || !asleep} onClick={() => void wakeNow()} style={manageDisabled(manageButtonGhost, !actionsIdle || !asleep)}>
              {actionBusy === "wake" ? <Loader2 size={14} style={manageSpin} /> : null} Wake
            </button>
          </div>
        </div>
        {note ? <div role="status" style={{ ...manageMuted, color: "var(--ink-black)" }}>{note}</div> : null}
        {error ? <div role="alert" style={{ ...manageMuted, color: "var(--hg-bad)" }}>{error}</div> : null}
      </div>
    </div>
  );
}
