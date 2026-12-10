"use client";

import { Check, CircleUserRound, Coins, KeyRound } from "lucide-react";
import { useEffect, useId, useState } from "react";

import type { Provider } from "@/lib/models";
import type { LaunchModelAccess, LaunchProfileId } from "@/lib/launch/contracts";
import {
  bothWalletsFunded,
  choicesFromVeniceKeyCheck,
  choosesModel,
  creditsAvailableMicroUsd,
  effectiveModel,
  effectiveProvider,
  formatCredits,
  modelChoices,
  providerName,
  requiresSavedKey,
  AI_CONNECTION_QUESTION,
  savedKeyHint,
  savedKeysFor,
  type CreditsBalance,
  type ModelChoice,
  type ModelAccessOption,
  type SavedModelKey,
} from "@/lib/launch/model-access";

import { VENICE_API_KEYS_URL, veniceSetupCallLink } from "@/lib/venice/onboarding";

import type { VeniceKeyCheckResult } from "@/app/api/launch/venice-key-check/route";

import styles from "./ModelAccessControl.module.css";

const KEY_CHECK_DELAY_MS = 600;

const CONNECTION_ICONS = {
  native: CircleUserRound,
  "api-key": KeyRound,
  credits: Coins,
};

type KeyCheck =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; models: ModelChoice[] }
  | { state: "invalid" }
  | { state: "unreachable" };

function modelOptionLabel(choice: ModelChoice, selected: boolean): string {
  if (selected) return choice.label;
  return [choice.label, choice.private && "Private", choice.recommended && "Recommended"].filter(Boolean).join(" · ");
}

/** How the agent reaches a model, the same three choices for every agent:
 * sign in inside it after it opens, send your own API key to its computer,
 * or pay with Hivra credits. Only the choices a runtime supports are shown,
 * and one that can't be used here says why instead of being pressed. */
export function ModelAccessControl({
  profileId,
  agentName,
  access,
  options,
  onChange,
  pastedKey,
  onPastedKeyChange,
  savedKeys,
  providers,
  balance,
  onAddCredit,
  problem,
  disabled = false,
}: {
  profileId: LaunchProfileId;
  agentName: string;
  access: LaunchModelAccess;
  options: readonly ModelAccessOption[];
  onChange: (change: Partial<LaunchModelAccess>) => void;
  /** The key typed for this launch; held by the page, never stored. */
  pastedKey: string;
  onPastedKeyChange: (value: string) => void;
  savedKeys: readonly SavedModelKey[];
  providers: readonly Provider[];
  balance: CreditsBalance;
  onAddCredit: () => void;
  problem: string | null;
  disabled?: boolean;
}) {
  const id = useId();
  const name = agentName.trim() || "this agent";
  const provider = effectiveProvider(profileId, access);
  const saved = savedKeysFor(profileId, access, savedKeys)[0] ?? null;
  const savedOnly = requiresSavedKey(profileId, access);
  const usingSaved = access.mode === "api-key" && (access.keySource === "saved" || savedOnly);
  const [keyCheck, setKeyCheck] = useState<KeyCheck>({ state: "idle" });
  const checkedKey = access.mode === "api-key" && provider === "venice" && !usingSaved ? pastedKey.trim() : "";
  // A Venice key is checked shortly after it is pasted. The key goes to
  // Hivra's server for that one check only; the answer lists what it can use.
  useEffect(() => {
    if (checkedKey.length < 8) { setKeyCheck({ state: "idle" }); return; }
    const controller = new AbortController();
    setKeyCheck({ state: "checking" });
    const timer = setTimeout(async () => {
      try {
        const response = await fetch("/api/launch/venice-key-check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: checkedKey }),
          signal: controller.signal,
        });
        const result = (await response.json().catch(() => null)) as VeniceKeyCheckResult | null;
        if (controller.signal.aborted) return;
        if (!result || typeof result !== "object") {
          setKeyCheck({ state: "unreachable" });
          return;
        }
        if (response.ok !== false && result.ok) {
          setKeyCheck({ state: "ok", models: choicesFromVeniceKeyCheck(Array.isArray(result.models) ? result.models : []) });
        } else {
          const reason = !result.ok ? result.reason : undefined;
          setKeyCheck({ state: reason === "invalid_key" ? "invalid" : "unreachable" });
        }
      } catch {
        if (!controller.signal.aborted) setKeyCheck({ state: "unreachable" });
      }
    }, KEY_CHECK_DELAY_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [checkedKey]);
  const liveModels = keyCheck.state === "ok" && checkedKey && keyCheck.models.length > 0 ? keyCheck.models : null;
  const models: ModelChoice[] = liveModels ?? modelChoices(profileId, access);
  const model = effectiveModel(profileId, access);
  // Keep the picker on a model the key can use.
  const firstLive = liveModels ? (liveModels.find(choice => choice.private) ?? liveModels[0]).value : null;
  const needsLiveModel = Boolean(liveModels && !access.model.trim() && !liveModels.some(choice => choice.value === model));
  useEffect(() => {
    if (needsLiveModel && firstLive) onChange({ model: firstLive });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the list first arrives.
  }, [needsLiveModel, firstLive]);
  const selectedModel = models.find(choice => choice.value === model);
  const modelBadges = [
    selectedModel?.recommended && "Recommended",
    selectedModel?.private && "Private",
  ].filter((badge): badge is string => typeof badge === "string");
  const customModel = model !== "" && !selectedModel;
  const usesVenice = access.mode === "credits" || (access.mode === "api-key" && provider === "venice");
  const setupCall = veniceSetupCallLink(agentName.trim() || null);
  const availableCredits = creditsAvailableMicroUsd(access, balance);
  const creditsLabel = availableCredits === null
    ? balance.state === "loading" ? "Checking balance…" : "Balance unavailable"
    : `${formatCredits(availableCredits)} available`;

  const chooseMode = (mode: LaunchModelAccess["mode"]) => {
    if (mode === access.mode) return;
    // A saved key is offered first when the owner has one for this provider;
    // it is still sent only after they confirm it for this launch.
    const savedForMode = mode === "api-key" ? savedKeysFor(profileId, { ...access, mode }, savedKeys)[0] ?? null : null;
    // A key typed for one choice is never carried into another.
    onPastedKeyChange("");
    onChange({
      mode,
      source: "custom",
      model: "",
      keySource: savedForMode ? "saved" : "paste",
      vaultKeyId: savedForMode?.id ?? null,
      sendSavedKey: false,
    });
  };

  const chooseProvider = (providerId: string) => {
    const savedForProvider = savedKeys.find(key => key.provider === providerId) ?? null;
    onPastedKeyChange("");
    onChange({
      provider: providerId,
      model: "",
      keySource: savedForProvider ? "saved" : "paste",
      vaultKeyId: savedForProvider?.id ?? null,
      sendSavedKey: false,
      baseUrl: "",
    });
  };

  // A custom endpoint has no list to pick from: its model ID is typed.
  const typedModelOnly = access.mode === "api-key" && provider === "custom_llm";
  const modelPicker = !choosesModel(profileId, access.mode) ? null : typedModelOnly ? (
    <div className={styles.field}>
      <label htmlFor={`${id}-model-id`}>Model ID</label>
      <input
        id={`${id}-model-id`}
        value={access.model}
        disabled={disabled}
        maxLength={128}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="done"
        placeholder="e.g. llama3.2"
        onChange={event => onChange({ model: event.target.value.trim() })}
      />
      <small>The model your endpoint serves.</small>
    </div>
  ) : (
    <div className={styles.field}>
      <div className={styles.modelHeading}>
        <label htmlFor={`${id}-model`}>Model</label>
        {modelBadges.length > 0 ? (
          <span id={`${id}-model-badges`} className={styles.modelBadges}>
            {modelBadges.map(badge => <small key={badge} className={styles.badge}>{badge}</small>)}
          </span>
        ) : null}
      </div>
      <select
        id={`${id}-model`}
        className={styles.modelSelect}
        aria-describedby={modelBadges.length > 0 ? `${id}-model-badges` : undefined}
        value={customModel ? "__custom" : model}
        disabled={disabled}
        onChange={event => onChange({ model: event.target.value === "__custom" ? access.model : event.target.value })}
      >
        {models.map(choice => <option key={choice.value} value={choice.value}>{modelOptionLabel(choice, choice === selectedModel)}</option>)}
        {customModel ? <option value="__custom">{model} (entered under Advanced)</option> : null}
      </select>
      <details className={styles.advanced} open={customModel || undefined}>
        <summary>Advanced</summary>
        <div className={styles.field}>
          <label htmlFor={`${id}-model-id`}>Model ID</label>
          <input
            id={`${id}-model-id`}
            aria-describedby={`${id}-model-id-help`}
            value={access.model}
            disabled={disabled}
            maxLength={128}
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="done"
            placeholder={models[0]?.value ?? "model-id"}
            onChange={event => onChange({ model: event.target.value.trim() })}
          />
          <small id={`${id}-model-id-help`}>Leave it empty to use the model chosen above.</small>
        </div>
      </details>
    </div>
  );

  return (
    <div className={styles.control}>
      <p id={`${id}-question`} className={styles.question}>{AI_CONNECTION_QUESTION}</p>
      <div className={styles.connections} role="group" aria-label="Model access" aria-describedby={`${id}-question`}>
        {options.map(option => {
          const selected = access.mode === option.mode;
          const Icon = CONNECTION_ICONS[option.mode];
          const optionId = `${id}-${option.mode}`;
          const showBalance = option.mode === "credits" && (!option.unavailable || option.offerAddCredit);
          return (
            <div key={option.mode} className={styles.connection}>
              <button
                type="button"
                className={styles.connectionButton}
                aria-pressed={selected}
                aria-labelledby={optionId}
                aria-describedby={showBalance ? `${optionId}-detail ${optionId}-balance` : `${optionId}-detail`}
                // The chosen option is never shown pressed but disabled; the
                // problem line below says what to change.
                disabled={disabled || (Boolean(option.unavailable) && !selected)}
                onClick={() => chooseMode(option.mode)}
              >
                <span className={styles.connectionIcon}><Icon size={17} aria-hidden="true" /></span>
                <span className={styles.connectionCopy}>
                  <span className={styles.connectionHeading}>
                    <strong id={optionId}>{option.title}</strong>
                    {showBalance ? <span id={`${optionId}-balance`} className={styles.badge}>{creditsLabel}</span> : null}
                  </span>
                  <small id={`${optionId}-detail`}>
                    {option.offerAddCredit ? "Powered by Venice. " : null}
                    {option.unavailable ?? option.detail}
                  </small>
                </span>
                <span className={styles.selection} aria-hidden="true">
                  {selected ? <Check size={12} strokeWidth={2.5} /> : null}
                </span>
              </button>
              {option.offerAddCredit ? (
                <button type="button" className={styles.inlineAction} disabled={disabled} onClick={onAddCredit}>
                  Add credit
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      {access.mode === "api-key" ? (
        <div className={styles.details}>
          {profileId === "hermes" ? (
            <div className={styles.field}>
              <label htmlFor={`${id}-provider`}>Provider</label>
              <select id={`${id}-provider`} value={provider} disabled={disabled} onChange={event => chooseProvider(event.target.value)}>
                {providers.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
              </select>
            </div>
          ) : null}

          {saved && !savedOnly ? (
            <div className={styles.keySource} role="group" aria-label="Which key">
              <button
                type="button"
                aria-pressed={usingSaved}
                disabled={disabled}
                onClick={() => onChange({ keySource: "saved", vaultKeyId: saved.id, sendSavedKey: false })}
              >
                Use my saved key {savedKeyHint(saved)}
              </button>
              <button
                type="button"
                aria-pressed={!usingSaved}
                disabled={disabled}
                onClick={() => onChange({ keySource: "paste", sendSavedKey: false })}
              >
                Paste a new key
              </button>
            </div>
          ) : null}

          {usingSaved ? (
            saved ? (
              <label className={styles.consent}>
                <input
                  type="checkbox"
                  checked={access.sendSavedKey && access.vaultKeyId === saved.id}
                  disabled={disabled}
                  onChange={event => onChange({ vaultKeyId: saved.id, sendSavedKey: event.target.checked })}
                />
                <span>
                  <strong>Send this key to {name}&apos;s computer</strong>
                  <small>Your saved {providerName(provider)} key {savedKeyHint(saved)} is sent for this launch only. {providerName(provider)} bills its usage.</small>
                </span>
              </label>
            ) : (
              <p className={styles.note}>{providerName(provider)} signs in with a saved session, and none is in your Vault yet.</p>
            )
          ) : (
            <div className={styles.field}>
              <label htmlFor={`${id}-key`}>{providerName(provider)} API key</label>
              <input
                id={`${id}-key`}
                type="password"
                value={pastedKey}
                disabled={disabled}
                maxLength={512}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="done"
                data-ph-no-capture="true"
                className="ph-no-capture"
                placeholder={`Paste your ${providerName(provider)} key`}
                onChange={event => onPastedKeyChange(event.target.value)}
              />
              <small>Sent only to {name}&apos;s computer. It isn&apos;t kept in this browser.</small>
              {provider === "venice" ? (
                <small>
                  No key yet? <a href={VENICE_API_KEYS_URL} target="_blank" rel="noopener noreferrer">Create one in your Venice settings</a>, then paste it here.
                </small>
              ) : null}
              {provider === "venice" && keyCheck.state !== "idle" ? (
                <small aria-live="polite">
                  {keyCheck.state === "checking" ? "Checking your key…"
                    : keyCheck.state === "ok" ? "Key works."
                    : keyCheck.state === "invalid" ? "Venice doesn't accept this key. Check it and try again."
                    : "Couldn't reach Venice to check this key. You can still launch."}
                </small>
              ) : null}
              <label className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={access.saveKey}
                  disabled={disabled}
                  onChange={event => onChange({ saveKey: event.target.checked })}
                />
                <span>{saved
                  ? `Save it in my Vault for next time, replacing your saved key ${savedKeyHint(saved)}`
                  : "Save it in my Vault for next time"}</span>
              </label>
            </div>
          )}

          {profileId === "hermes" && provider === "custom_llm" ? (
            <div className={styles.field}>
              <label htmlFor={`${id}-base-url`}>Base URL</label>
              <input
                id={`${id}-base-url`}
                type="url"
                inputMode="url"
                value={access.baseUrl}
                disabled={disabled}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="done"
                placeholder="https://api.example.com/v1"
                onChange={event => onChange({ baseUrl: event.target.value.trim() })}
              />
            </div>
          ) : null}
          {modelPicker}
        </div>
      ) : null}

      {access.mode === "credits" ? (
        <div className={styles.details}>
          {bothWalletsFunded(balance) ? (
            <div className={styles.field}>
              <label htmlFor={`${id}-wallet`}>Pay from</label>
              <select
                id={`${id}-wallet`}
                value={access.walletType}
                disabled={disabled}
                onChange={event => onChange({ walletType: event.target.value === "hermesos" ? "hermesos" : "card" })}
              >
                <option value="card">Card credits</option>
                <option value="hermesos">Token credits</option>
              </select>
            </div>
          ) : null}
          {profileId === "aeon" ? (
            <p className={styles.note}>Aeon adds the credits to its model settings when you connect GitHub. You can change this choice there.</p>
          ) : profileId === "openclaw" || profileId === "agent-zero" || profileId === "openbot" || profileId === "hermes-computer" ? (
            <p className={styles.note}>You can change its provider later in its own settings.</p>
          ) : null}
          {modelPicker}
          {modelPicker ? <p className={styles.note}>Venice says models marked Private don&apos;t retain your prompts.</p> : null}
        </div>
      ) : null}

      {problem ? <p className={styles.problem} role="status">{problem}</p> : null}

      {usesVenice ? (
        <p className={styles.note}>
          Want a hand connecting Venice?{" "}
          <a
            href={setupCall.href}
            data-cta="launch-venice-setup-call"
            {...(setupCall.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
          >
            Book a setup call
          </a>
        </p>
      ) : null}
    </div>
  );
}
