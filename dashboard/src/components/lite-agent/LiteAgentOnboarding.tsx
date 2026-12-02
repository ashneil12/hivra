"use client";

import { useState, type CSSProperties } from "react";
import { Check, Sparkles } from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { AGENT_PACKS } from "@/lib/lite-agents/packs";
import { avatarInitial, BUBBLE_ACCENTS, resolveBubbleAccent, type BubbleAccentKey } from "./bubble-theme";
import { liteApi, type Agent } from "./types";
import styles from "./LiteAgentApp.module.css";

export function LiteAgentOnboarding({
  canCancel,
  onCancel,
  onCreated,
}: {
  canCancel: boolean;
  onCancel: () => void;
  onCreated: (agent: Agent, accent: BubbleAccentKey) => void;
}) {
  const [name, setName] = useState("");
  const [persona, setPersona] = useState("");
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [accent, setAccent] = useState<BubbleAccentKey>("blue");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accentSpec = resolveBubbleAccent(accent);
  const previewInitial = avatarInitial(name, "P");

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { agent } = await liteApi<{ agent: Agent }>("POST", "/agents", {
        name: name.trim(),
        persona: persona.trim(),
      });
      onCreated(agent, accent);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={styles.root}
      style={
        {
          "--lite-bubble-bg": accentSpec.bg,
          "--lite-bubble-ink": accentSpec.ink,
        } as CSSProperties
      }
    >
      <div className={styles.onboardingWrap}>
        <form onSubmit={create} className={styles.onboarding}>
          <div className={styles.onboardingHero}>
            <div className={styles.onboardingAvatar} aria-hidden="true">
              {previewInitial}
            </div>
            <span className={styles.onboardingKicker}>
              <Sparkles size={13} aria-hidden="true" /> Your personal cloud agent
            </span>
            <h1 className={styles.onboardingTitle}>Name your agent and start talking</h1>
            <p className={styles.onboardingSubtitle}>
              It stays ready in the cloud, remembers how you work, checks in on your schedule, and texts you on Telegram, WhatsApp, or Discord.
            </p>
          </div>

          <div className={styles.presetRow} aria-label="Start from a preset">
            {AGENT_PACKS.map((pack) => (
              <button
                key={pack.id}
                type="button"
                className={styles.presetChip}
                data-selected={selectedPackId === pack.id ? "true" : "false"}
                onClick={() => {
                  setSelectedPackId(pack.id);
                  setName(pack.defaultName);
                  setPersona(pack.persona);
                }}
                title={pack.tagline}
              >
                {pack.name}
              </button>
            ))}
          </div>

          <div className={styles.onboardingFields}>
            <label className={styles.field}>
              Name
              <input
                className={styles.input}
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={60}
                placeholder="Pip"
                autoFocus
              />
            </label>

            <label className={styles.field}>
              <span>
                How should it talk to you? <span className={styles.fieldOptional}>Optional</span>
              </span>
              <textarea
                className={styles.textarea}
                value={persona}
                onChange={(e) => setPersona(e.target.value)}
                maxLength={4000}
                placeholder="Warm, sharp, and brief. Help me plan my mornings and keep track of open loops."
              />
            </label>

            <fieldset className={styles.swatchFieldset}>
              <legend>Bubble color</legend>
              <div className={styles.swatchRow} role="radiogroup" aria-label="Bubble color">
                {BUBBLE_ACCENTS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role="radio"
                    aria-checked={accent === item.key}
                    aria-label={item.label}
                    className={styles.swatchBtn}
                    style={{ background: item.swatch, color: item.ink }}
                    onClick={() => setAccent(item.key)}
                  >
                    {accent === item.key && <Check size={15} aria-hidden="true" />}
                  </button>
                ))}
              </div>
            </fieldset>
          </div>

          {error && <p className={styles.composerError} style={{ paddingLeft: 0 }}>{error}</p>}

          <button type="submit" className={styles.primaryPill} disabled={busy || !name.trim()}>
            {busy ? <ThinkingOrb state="working" size={18} /> : null}
            Create my agent
          </button>

          {canCancel && (
            <button type="button" className={styles.onboardingBack} onClick={onCancel}>
              Back to chat
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
