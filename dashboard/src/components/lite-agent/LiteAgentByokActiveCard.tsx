"use client";

import { useRef, useState } from "react";
import { KeyRound, RefreshCw, ShieldCheck } from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { useManagedTimeout } from "@/hooks/primitives";
import {
  formatByokProviderLabel,
  type LiteByokModelOption,
} from "@/lib/lite-agents/byok-presets";
import type { Agent } from "./types";
import styles from "./LiteAgentApp.module.css";

const CUSTOM_MODEL_SENTINEL = "__custom__";

export function LiteAgentByokActiveCard({
  formId,
  agent,
  modelOptions,
  busy,
  verifyingAction,
  inlineError,
  onClearError,
  onPatch,
  onTestActiveKey,
  onStartSwap,
}: {
  formId: string;
  agent: Agent;
  modelOptions: readonly LiteByokModelOption[];
  busy: boolean;
  verifyingAction: null | "save" | "active" | string;
  inlineError: string | null;
  onClearError: () => void;
  onPatch: (body: Record<string, unknown>, done: string) => Promise<boolean>;
  onTestActiveKey: () => Promise<void>;
  onStartSwap: () => void;
}) {
  const [customModelMode, setCustomModelMode] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState("");
  const customInputRef = useRef<HTMLInputElement | null>(null);
  useManagedTimeout(() => customInputRef.current?.focus(), customModelMode ? 0 : null);

  const activeHost = (() => {
    if (!agent.ownKeyBaseUrl) return null;
    try {
      return new URL(agent.ownKeyBaseUrl).hostname;
    } catch {
      return null;
    }
  })();

  const rawActiveModel = (agent.ownKeyModel ?? "").trim();
  const selectValue = customModelMode
    ? CUSTOM_MODEL_SENTINEL
    : rawActiveModel && modelOptions.some((m) => m.id === rawActiveModel)
      ? rawActiveModel
      : "";

  const handleApplyCustomModel = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = customModelDraft.trim();
    if (!trimmed || busy || verifyingAction !== null) return;
    onClearError();
    if (trimmed === rawActiveModel) {
      setCustomModelMode(false);
      return;
    }
    const ok = await onPatch({ ownKey: { model: trimmed } }, `Switched model to ${trimmed}.`);
    if (ok) setCustomModelMode(false);
  };

  return (
    <>
      <div className={styles.byokActiveCard}>
        <div className={styles.byokActiveMeta}>
          <strong>
            <ShieldCheck size={14} aria-hidden="true" />{" "}
            {formatByokProviderLabel(agent.ownKeyProvider)}
          </strong>
          <span className={styles.detailHint}>
            {agent.ownKeyPreview ? agent.ownKeyPreview : "Encrypted key"}
            {agent.ownKeyProvider === "custom" && activeHost ? ` · ${activeHost}` : ""}
            {agent.ownKeyWire === "anthropic" ? " · Native Anthropic API" : ""}
          </span>
        </div>
        {agent.ownKeyVaultStale ? (
          <span className={styles.tagWarn}>Vault rotated</span>
        ) : agent.ownKeyVaultId ? (
          <span className={styles.tagOk}>In Vault</span>
        ) : null}
      </div>

      <label className={styles.field} htmlFor={`${formId}-active-model`}>
        Model
        <select
          id={`${formId}-active-model`}
          className={styles.select}
          value={selectValue}
          disabled={busy || verifyingAction !== null}
          onChange={(e) => {
            onClearError();
            const next = e.target.value;
            if (next === CUSTOM_MODEL_SENTINEL) {
              setCustomModelMode(true);
              setCustomModelDraft(rawActiveModel);

              return;
            }
            setCustomModelMode(false);
            if (next && next !== rawActiveModel) {
              void onPatch({ ownKey: { model: next } }, `Switched model to ${next}.`);
            }
          }}
        >
          {!selectValue && <option value="">Select a model…</option>}
          {modelOptions.map((m) => (
            <option key={m.id} value={m.id}>
              {m.badge ? `${m.label} (${m.badge})` : m.label}
            </option>
          ))}
          <option value={CUSTOM_MODEL_SENTINEL}>Other model ID…</option>
        </select>
      </label>

      {customModelMode && (
        <form className={styles.actionRow} onSubmit={(e) => void handleApplyCustomModel(e)}>
          <input
            ref={customInputRef}
            className={styles.input}
            aria-label="Custom model ID"
            value={customModelDraft}
            onChange={(e) => setCustomModelDraft(e.target.value)}
            placeholder="e.g. claude-opus-4-7"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
          />
          <button
            type="submit"
            className={styles.primaryPillSmall}
            disabled={busy || verifyingAction !== null || !customModelDraft.trim()}
          >
            Apply
          </button>
        </form>
      )}

      <label className={styles.byokCheckRow}>
        <input
          type="checkbox"
          checked={agent.ownKeyAllowSearch === true}
          disabled={busy || verifyingAction !== null}
          onChange={(e) => {
            onClearError();
            const enabled = e.target.checked;
            void onPatch(
              { ownKey: { allowManagedSearch: enabled } },
              enabled
                ? "Enabled Hivra web search for this agent."
                : "Disabled Hivra web search for this agent.",
            );
          }}
        />
        <span>Allow Hivra web search (uses your Hivra credits)</span>
      </label>

      {inlineError && (
        <p className={styles.byokInlineError} role="alert">
          {inlineError}
        </p>
      )}

      <div className={styles.actionRow}>
        <button
          type="button"
          className={styles.taskNeutralBtn}
          disabled={busy || verifyingAction !== null}
          onClick={() => void onTestActiveKey()}
        >
          {verifyingAction === "active" ? (
            <ThinkingOrb state="working" size={12} />
          ) : (
            <RefreshCw size={12} aria-hidden="true" />
          )}{" "}
          Test &amp; refresh models
        </button>
        <button
          type="button"
          className={styles.taskNeutralBtn}
          disabled={busy || verifyingAction !== null}
          onClick={onStartSwap}
        >
          Change key
        </button>
        <button
          type="button"
          className={styles.secondaryPill}
          disabled={busy || verifyingAction !== null}
          onClick={() => {
            onClearError();
            setCustomModelMode(false);
            void onPatch(
              { ownKey: null, modelProvider: "managed", preferredModel: null },
              "Switched back to Hivra Cloud.",
            );
          }}
        >
          <KeyRound size={13} aria-hidden="true" /> Remove key
        </button>
      </div>
    </>
  );
}
