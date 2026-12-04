"use client";

import { useRef, useState, type CSSProperties } from "react";
import { Camera, Check, Sparkles, Trash2 } from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { AGENT_PACKS } from "@/lib/lite-agents/packs";
import { DEFAULT_AGENT_VIBE, type AgentVibe } from "@/lib/lite-agents/vibes";
import { VibePicker } from "./VibePicker";
import { prepareAvatarDataUrl } from "./attachments";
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
  const [vibe, setVibe] = useState<AgentVibe>(DEFAULT_AGENT_VIBE);
  const [persona, setPersona] = useState("");
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [accent, setAccent] = useState<BubbleAccentKey>("blue");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  const accentSpec = resolveBubbleAccent(accent);
  const previewInitial = avatarInitial(name, "P");

  const handlePhotoChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);
    try {
      const prepared = await prepareAvatarDataUrl(file);
      setAvatarUrl(prepared);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { agent } = await liteApi<{ agent: Agent }>("POST", "/agents", {
        name: name.trim(),
        vibe,
        persona: persona.trim(),
        ...(avatarUrl ? { avatarUrl } : {}),
        seedWelcome: true,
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
            <div className={styles.avatarUploadStack}>
              <button
                type="button"
                className={styles.onboardingAvatarBtn}
                onClick={() => photoInputRef.current?.click()}
                aria-label="Upload agent photo"
                title="Upload a photo for your agent"
              >
                <span className={styles.onboardingAvatar}>
                  {avatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={avatarUrl} alt={name.trim() || "Agent avatar"} className={styles.avatarImg} />
                  ) : (
                    previewInitial
                  )}
                </span>
                <span className={styles.avatarCameraBadge} aria-hidden="true">
                  <Camera size={12} />
                </span>
              </button>
              <input
                ref={photoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className={styles.hiddenFileInput}
                onChange={(e) => void handlePhotoChange(e)}
              />
              {avatarUrl && (
                <button
                  type="button"
                  className={styles.ghostLinkBtn}
                  onClick={() => setAvatarUrl(null)}
                >
                  <Trash2 size={12} aria-hidden="true" /> Remove photo
                </button>
              )}
            </div>
            <span className={styles.onboardingKicker}>
              <Sparkles size={13} aria-hidden="true" /> Your personal cloud agent
            </span>
            <h1 className={styles.onboardingTitle}>Name your agent and start talking</h1>
            <p className={styles.onboardingSubtitle}>
              It introduces itself right away, remembers how you work, runs daily check-ins, and texts you on Telegram, WhatsApp, or Discord.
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
                  setVibe(pack.vibe);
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

            <VibePicker
              value={vibe}
              hint="Writes like a real person with a backbone by default. Pick how you want it to come across:"
              onChange={(next) => {
                setSelectedPackId(null);
                setVibe(next);
              }}
            />

            <label className={styles.field}>
              <span>
                Extra instructions <span className={styles.fieldOptional}>Optional</span>
              </span>
              <textarea
                className={styles.textarea}
                value={persona}
                onChange={(e) => {
                  setSelectedPackId(null);
                  setPersona(e.target.value);
                }}
                maxLength={4000}
                placeholder="Help me plan my mornings, challenge weak ideas, and keep track of open loops."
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

          {error && <p className={styles.composerError} role="alert" style={{ paddingLeft: 0 }}>{error}</p>}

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
