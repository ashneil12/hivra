"use client";

import { useId, useRef, useState } from "react";
import {
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
} from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { useManagedTimeout, useMountedRef } from "@/hooks/primitives";
import {
  LITE_BYOK_PROVIDER_PRESETS,
  formatByokProviderLabel,
  getByokProviderPreset,
  type LiteByokModelOption,
  type LiteByokProviderId,
  type LiteByokProviderPreset,
  type LiteByokVaultKeySummary,
  type LiteByokWire,
} from "@/lib/lite-agents/byok-presets";
import { LiteAgentByokActiveCard } from "./LiteAgentByokActiveCard";
import { resolveByokApiError, safeExternalHref, type Agent } from "./types";
import styles from "./LiteAgentApp.module.css";

const CUSTOM_MODEL_SENTINEL = "__custom__";

interface VerifyResponse {
  ok?: boolean;
  providerId?: LiteByokProviderId;
  wire?: LiteByokWire;
  baseUrl?: string;
  keyPreview?: string;
  models?: LiteByokModelOption[];
  defaultModel?: string;
  source?: "live" | "curated";
  code?: string;
  error?: string;
  detail?: string;
}

function mergePresetAndLiveModels(
  preset: LiteByokProviderPreset | null,
  liveModels: LiteByokModelOption[] | undefined,
  pinnedModel?: string | null,
): LiteByokModelOption[] {
  const out: LiteByokModelOption[] = [];
  const seen = new Set<string>();
  for (const m of preset?.models ?? []) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  for (const m of liveModels ?? []) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  const trimmedPinned = (pinnedModel ?? "").trim();
  if (trimmedPinned && trimmedPinned !== CUSTOM_MODEL_SENTINEL && !seen.has(trimmedPinned)) {
    out.unshift({ id: trimmedPinned, label: trimmedPinned });
  }
  return out;
}

function validateClientHttpsBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Enter a public https:// base URL for your custom provider.";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return "Provider base URL must start with https://.";
    if (!parsed.hostname || !parsed.hostname.includes(".") || parsed.hostname === "localhost") {
      return "Provider URL must be a public https:// hostname (no localhost or internal addresses).";
    }
    if (parsed.port && parsed.port !== "443") {
      return "Provider URL must use standard HTTPS port 443.";
    }
    return null;
  } catch {
    return "Enter a valid https:// provider base URL.";
  }
}

export function LiteAgentByokPanel({
  agent,
  presets,
  vaultKeys,
  busy,
  onPatch,
  onStatusMessage,
  onCatalogRefresh,
}: {
  agent: Agent;
  presets: readonly LiteByokProviderPreset[];
  vaultKeys: readonly LiteByokVaultKeySummary[];
  busy: boolean;
  onPatch: (body: Record<string, unknown>, done: string) => Promise<boolean>;
  onStatusMessage: (msg: { text: string; isError: boolean }) => void;
  onCatalogRefresh: () => void;
}) {
  const formId = useId();
  const mountedRef = useMountedRef();
  const effectivePresets = presets.length > 0 ? presets : LITE_BYOK_PROVIDER_PRESETS;
  const activePreset = getByokProviderPreset(agent.ownKeyProvider) ?? getByokProviderPreset("custom");

  const initialProviderId: LiteByokProviderId =
    agent.ownKeyProvider && getByokProviderPreset(agent.ownKeyProvider)
      ? agent.ownKeyProvider
      : "anthropic";
  const initialPreset =
    effectivePresets.find((p) => p.id === initialProviderId) ??
    getByokProviderPreset(initialProviderId) ??
    effectivePresets[0];

  const [swapping, setSwapping] = useState(false);
  const [providerId, setProviderId] = useState<LiteByokProviderId>(initialProviderId);
  const selectedPreset =
    effectivePresets.find((p) => p.id === providerId) ??
    getByokProviderPreset(providerId) ??
    effectivePresets[0];

  const [customWire, setCustomWire] = useState<LiteByokWire>(
    agent.ownKeyWire === "anthropic" ? "anthropic" : "openai",
  );
  const [baseUrl, setBaseUrl] = useState(agent.ownKeyProvider === "custom" ? (agent.ownKeyBaseUrl ?? "") : "");
  const [selectedModel, setSelectedModel] = useState<string>(
    initialPreset.id === "custom"
      ? CUSTOM_MODEL_SENTINEL
      : (agent.ownKeyModel?.trim() || initialPreset.defaultModel || CUSTOM_MODEL_SENTINEL),
  );
  const [customModelDraft, setCustomModelDraft] = useState(
    initialPreset.id === "custom" ? (agent.ownKeyModel ?? "") : "",
  );
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [saveToVault, setSaveToVault] = useState(true);
  const [allowSearchOnSave, setAllowSearchOnSave] = useState(Boolean(agent.ownKeyAllowSearch));

  const [liveModelsByProvider, setLiveModelsByProvider] = useState<
    Partial<Record<LiteByokProviderId, LiteByokModelOption[]>>
  >({});
  const [verifyingAction, setVerifyingAction] = useState<null | "save" | "active" | string>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ baseUrl?: string; model?: string; apiKey?: string }>({});

  const busyGuardRef = useRef(false);
  const providerSelectRef = useRef<HTMLSelectElement | null>(null);
  const baseUrlInputRef = useRef<HTMLInputElement | null>(null);
  const modelSelectRef = useRef<HTMLSelectElement | null>(null);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);

  useManagedTimeout(() => providerSelectRef.current?.focus(), swapping ? 0 : null);
  useManagedTimeout(
    () => modelInputRef.current?.focus(),
    selectedPreset.id !== "custom" && selectedModel === CUSTOM_MODEL_SENTINEL ? 0 : null,
  );

  const formModelOptions = mergePresetAndLiveModels(
    selectedPreset,
    liveModelsByProvider[providerId],
    selectedModel !== CUSTOM_MODEL_SENTINEL ? selectedModel : null,
  );
  const activeModelOptions = mergePresetAndLiveModels(
    activePreset,
    agent.ownKeyProvider ? liveModelsByProvider[agent.ownKeyProvider] : undefined,
    agent.ownKeyModel,
  );

  const resolvedModelInput =
    selectedModel === CUSTOM_MODEL_SENTINEL || selectedPreset.id === "custom"
      ? customModelDraft.trim()
      : selectedModel.trim();

  const clearErrors = () => {
    setInlineError(null);
    setFieldErrors({});
  };

  const handleStartSwap = () => {
    const nextProviderId: LiteByokProviderId =
      agent.ownKeyProvider && getByokProviderPreset(agent.ownKeyProvider)
        ? agent.ownKeyProvider
        : "anthropic";
    const nextPreset =
      effectivePresets.find((p) => p.id === nextProviderId) ??
      getByokProviderPreset(nextProviderId) ??
      effectivePresets[0];
    setProviderId(nextProviderId);
    setCustomWire(agent.ownKeyWire === "anthropic" ? "anthropic" : "openai");
    setBaseUrl(nextProviderId === "custom" ? (agent.ownKeyBaseUrl ?? "") : "");
    const existingModel = (agent.ownKeyModel ?? "").trim();
    if (nextPreset.id === "custom") {
      setSelectedModel(CUSTOM_MODEL_SENTINEL);
      setCustomModelDraft(existingModel);
    } else {
      setSelectedModel(existingModel || nextPreset.defaultModel || CUSTOM_MODEL_SENTINEL);
      setCustomModelDraft("");
    }
    setAllowSearchOnSave(Boolean(agent.ownKeyAllowSearch));
    setApiKey("");
    setShowKey(false);
    clearErrors();
    setSwapping(true);

  };

  const handleProviderChange = (nextId: LiteByokProviderId) => {
    setProviderId(nextId);
    const nextPreset = effectivePresets.find((p) => p.id === nextId) ?? getByokProviderPreset(nextId);
    setSelectedModel(nextPreset?.defaultModel || CUSTOM_MODEL_SENTINEL);
    setCustomModelDraft("");
    setBaseUrl("");
    clearErrors();
  };

  const handleUseVaultKey = async (vaultKey: LiteByokVaultKeySummary) => {
    if (busy || busyGuardRef.current) return;
    busyGuardRef.current = true;
    setVerifyingAction(vaultKey.id);
    clearErrors();
    try {
      const preset = getByokProviderPreset(vaultKey.providerId);
      const res = await fetch("/api/lite-agents/byok/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ vaultKeyId: vaultKey.id }),
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as VerifyResponse;
      if (!mountedRef.current) return;
      if (!res.ok || !data.ok) {
        setInlineError(resolveByokApiError(data, "Could not verify that saved Vault key."));
        return;
      }
      if (Array.isArray(data.models) && data.models.length > 0) {
        setLiveModelsByProvider((prev) => ({ ...prev, [vaultKey.providerId]: data.models }));
      }
      const nextModel = data.defaultModel || preset?.defaultModel || data.models?.[0]?.id || "";
      const saved = await onPatch(
        {
          ownKey: {
            vaultKeyId: vaultKey.id,
            model: nextModel,
            ...(agent.ownKeyAllowSearch ? { allowManagedSearch: true } : {}),
          },
        },
        `Switched to ${formatByokProviderLabel(vaultKey.providerId)} (${nextModel}) from Hivra Vault.`,
      );
      if (!mountedRef.current) return;
      if (saved) {
        setSwapping(false);
      } else {
        setInlineError("Another settings change is still saving. Try clicking again in a moment.");
      }
    } catch {
      if (mountedRef.current) {
        setInlineError("Network error while verifying your saved Vault key. Try again.");
      }
    } finally {
      busyGuardRef.current = false;
      if (mountedRef.current) setVerifyingAction(null);
    }
  };

  const handleSaveSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy || busyGuardRef.current) return;

    const nextFieldErrors: { baseUrl?: string; model?: string; apiKey?: string } = {};
    const trimmedBase = baseUrl.trim();
    const trimmedKey = apiKey.trim();

    if (selectedPreset.id === "custom") {
      const urlErr = validateClientHttpsBaseUrl(trimmedBase);
      if (urlErr) nextFieldErrors.baseUrl = urlErr;
    }
    if (!resolvedModelInput) {
      nextFieldErrors.model = "Choose or enter a model ID.";
    }
    if (!trimmedKey) {
      nextFieldErrors.apiKey = `Paste your ${selectedPreset.label} API key.`;
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      setInlineError(null);
      if (nextFieldErrors.baseUrl) baseUrlInputRef.current?.focus();
      else if (nextFieldErrors.model) (modelInputRef.current ?? modelSelectRef.current)?.focus();
      else if (nextFieldErrors.apiKey) apiKeyInputRef.current?.focus();
      return;
    }

    busyGuardRef.current = true;
    setVerifyingAction("save");
    clearErrors();
    try {
      const verifyPayload: Record<string, unknown> = {
        providerId: selectedPreset.id,
        apiKey: trimmedKey,
        model: resolvedModelInput,
        ...(selectedPreset.id === "custom" ? { baseUrl: trimmedBase, wire: customWire } : {}),
      };
      const verifyRes = await fetch("/api/lite-agents/byok/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(verifyPayload),
        cache: "no-store",
      });
      const verified = (await verifyRes.json().catch(() => ({}))) as VerifyResponse;
      if (!mountedRef.current) return;
      if (!verifyRes.ok || !verified.ok) {
        const msg = resolveByokApiError(
          verified,
          "Could not verify that API key. Double-check it and try again.",
        );
        const code = verified.code || (typeof verified.error === "string" && !verified.error.includes(" ") ? verified.error : "");
        if (
          code === "own_key_base_url_invalid" ||
          code === "own_key_base_url_unsafe" ||
          (selectedPreset.id === "custom" && code === "own_key_verify_failed")
        ) {
          setFieldErrors({ baseUrl: msg });
          baseUrlInputRef.current?.focus();
        } else if (code === "own_key_model_not_found" || code === "own_key_model_invalid") {
          setFieldErrors({ model: msg });
          (modelInputRef.current ?? modelSelectRef.current)?.focus();
        } else if (code === "own_key_auth_failed" || code === "own_key_api_key_invalid") {
          setFieldErrors({ apiKey: msg });
          apiKeyInputRef.current?.focus();
        } else {
          setInlineError(msg);
        }
        return;
      }

      if (Array.isArray(verified.models) && verified.models.length > 0) {
        setLiveModelsByProvider((prev) => ({ ...prev, [selectedPreset.id]: verified.models }));
      }

      const ok = await onPatch(
        {
          ownKey: {
            providerId: verified.providerId ?? selectedPreset.id,
            wire: verified.wire ?? (selectedPreset.id === "custom" ? customWire : selectedPreset.wire),
            baseUrl: verified.baseUrl ?? (selectedPreset.id === "custom" ? trimmedBase : selectedPreset.baseUrl),
            model: resolvedModelInput,
            apiKey: trimmedKey,
            ...(selectedPreset.id !== "custom" && saveToVault ? { saveToVault: true } : {}),
            ...(allowSearchOnSave ? { allowManagedSearch: true } : {}),
          },
        },
        `Verified and connected ${selectedPreset.label} (${resolvedModelInput}).`,
      );
      if (!mountedRef.current) return;
      if (ok) {
        setApiKey("");
        setShowKey(false);
        setSwapping(false);
        if (selectedPreset.id !== "custom" && saveToVault) {
          onCatalogRefresh();
        }
      } else {
        setInlineError("Could not save the key right now — try again in a moment.");
      }
    } catch {
      if (mountedRef.current) {
        setInlineError("Network error while verifying your API key. Try again.");
      }
    } finally {
      busyGuardRef.current = false;
      if (mountedRef.current) setVerifyingAction(null);
    }
  };

  const handleTestActiveKey = async () => {
    if (busy || busyGuardRef.current) return;
    busyGuardRef.current = true;
    setVerifyingAction("active");
    clearErrors();
    try {
      const res = await fetch(`/api/lite-agents/agents/${encodeURIComponent(agent.id)}/own-key/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as VerifyResponse;
      if (!mountedRef.current) return;
      if (!res.ok || !data.ok) {
        setInlineError(
          resolveByokApiError(data, "Key test failed. Check that your API key is still active."),
        );
        return;
      }
      const targetProvider = data.providerId ?? agent.ownKeyProvider ?? "custom";
      if (Array.isArray(data.models) && data.models.length > 0) {
        setLiveModelsByProvider((prev) => ({ ...prev, [targetProvider]: data.models }));
      }
      onStatusMessage({
        text:
          data.source === "live" && data.models?.length
            ? `Key verified — loaded ${data.models.length} live models.`
            : "Key verified and ready.",
        isError: false,
      });
    } catch {
      if (mountedRef.current) {
        setInlineError("Network error while testing your saved key. Try again.");
      }
    } finally {
      busyGuardRef.current = false;
      if (mountedRef.current) setVerifyingAction(null);
    }
  };

  const showSetupForm = !agent.usesOwnKey || swapping;
  const consoleHref = safeExternalHref(selectedPreset.consoleUrl);
  const baseUrlErrId = `${formId}-base-url-error`;
  const modelErrId = `${formId}-model-error`;
  const apiKeyErrId = `${formId}-api-key-error`;

  return (
    <div
      role="tabpanel"
      id="lite-model-panel-own_key"
      aria-labelledby="lite-model-tab-own_key"
      className={styles.modelTabPanel}
    >
      {agent.usesOwnKey && !swapping && (
        <LiteAgentByokActiveCard
          formId={formId}
          agent={agent}
          modelOptions={activeModelOptions}
          busy={busy}
          verifyingAction={verifyingAction}
          inlineError={inlineError}
          onClearError={clearErrors}
          onPatch={onPatch}
          onTestActiveKey={handleTestActiveKey}
          onStartSwap={handleStartSwap}
        />
      )}

      {showSetupForm && (
        <>
          <p className={styles.detailHint}>
            Connect your own Anthropic, OpenAI, OpenRouter, Gemini, Venice, DeepSeek, xAI, Groq, or custom
            provider API key. Keys are verified live and encrypted at rest.
          </p>

          {vaultKeys.length > 0 && (
            <div className={styles.byokVaultSection}>
              <span className={styles.byokSubLabel}>Use a key from your Hivra Vault</span>
              <div className={styles.byokVaultList}>
                {vaultKeys.map((vk) => {
                  const isWorking = verifyingAction === vk.id;
                  const isCurrent = agent.usesOwnKey && agent.ownKeyVaultId === vk.id && !agent.ownKeyVaultStale;
                  return (
                    <button
                      key={vk.id}
                      type="button"
                      className={styles.byokVaultBtn}
                      disabled={busy || verifyingAction !== null || isCurrent}
                      onClick={() => void handleUseVaultKey(vk)}
                    >
                      <span className={styles.byokVaultBtnMain}>
                        {isWorking ? (
                          <ThinkingOrb state="working" size={12} />
                        ) : isCurrent ? (
                          <Check size={12} aria-hidden="true" />
                        ) : (
                          <KeyRound size={12} aria-hidden="true" />
                        )}
                        <strong>{formatByokProviderLabel(vk.providerId)}</strong>
                        <span className={styles.detailHint}>{vk.keyPreview}</span>
                      </span>
                      <span className={styles.byokVaultAction}>
                        {isCurrent ? "Active" : agent.ownKeyVaultId === vk.id && agent.ownKeyVaultStale ? "Re-sync" : "Use"}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <form
            className={styles.byokForm}
            onSubmit={(e) => void handleSaveSubmit(e)}
            noValidate
            aria-label="Connect your own API key"
          >
            <label className={styles.field} htmlFor={`${formId}-provider`}>
              Provider
              <select
                ref={providerSelectRef}
                id={`${formId}-provider`}
                name="providerId"
                className={styles.select}
                value={providerId}
                disabled={busy || verifyingAction !== null}
                onChange={(e) => handleProviderChange(e.target.value as LiteByokProviderId)}
              >
                {effectivePresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                    {preset.wire === "anthropic" ? " (Native Messages API)" : ""}
                  </option>
                ))}
              </select>
            </label>

            {selectedPreset.id === "custom" && (
              <>
                <label className={styles.field} htmlFor={`${formId}-wire`}>
                  API protocol
                  <select
                    id={`${formId}-wire`}
                    name="wire"
                    className={styles.select}
                    value={customWire}
                    disabled={busy || verifyingAction !== null}
                    onChange={(e) => setCustomWire(e.target.value === "anthropic" ? "anthropic" : "openai")}
                  >
                    <option value="openai">OpenAI Chat Completions (/chat/completions)</option>
                    <option value="anthropic">Anthropic Messages (/messages)</option>
                  </select>
                </label>

                <label className={styles.field} htmlFor={`${formId}-base-url`}>
                  Provider base URL
                  <input
                    ref={baseUrlInputRef}
                    id={`${formId}-base-url`}
                    name="baseUrl"
                    type="url"
                    className={styles.input}
                    value={baseUrl}
                    onChange={(e) => {
                      setBaseUrl(e.target.value);
                      if (fieldErrors.baseUrl) setFieldErrors((prev) => ({ ...prev, baseUrl: undefined }));
                      if (inlineError) setInlineError(null);
                    }}
                    placeholder="https://api.provider.com/v1"
                    required
                    aria-invalid={fieldErrors.baseUrl ? "true" : "false"}
                    aria-describedby={fieldErrors.baseUrl ? baseUrlErrId : undefined}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                  {fieldErrors.baseUrl && (
                    <span id={baseUrlErrId} className={styles.byokInlineError} role="alert">
                      {fieldErrors.baseUrl}
                    </span>
                  )}
                </label>
              </>
            )}

            {selectedPreset.id !== "custom" && (
              <label className={styles.field} htmlFor={`${formId}-model-select`}>
                Model
                <select
                  ref={modelSelectRef}
                  id={`${formId}-model-select`}
                  name="modelPreset"
                  className={styles.select}
                  value={selectedModel}
                  disabled={busy || verifyingAction !== null}
                  aria-invalid={fieldErrors.model && selectedModel !== CUSTOM_MODEL_SENTINEL ? "true" : "false"}
                  aria-describedby={fieldErrors.model && selectedModel !== CUSTOM_MODEL_SENTINEL ? modelErrId : undefined}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSelectedModel(next);
                    if (fieldErrors.model) setFieldErrors((prev) => ({ ...prev, model: undefined }));
                    if (inlineError) setInlineError(null);
                    if (next === CUSTOM_MODEL_SENTINEL) {

                    }
                  }}
                >
                  {formModelOptions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.badge ? `${m.label} (${m.badge})` : m.label}
                    </option>
                  ))}
                  <option value={CUSTOM_MODEL_SENTINEL}>Other model ID…</option>
                </select>
                {fieldErrors.model && selectedModel !== CUSTOM_MODEL_SENTINEL && (
                  <span id={modelErrId} className={styles.byokInlineError} role="alert">
                    {fieldErrors.model}
                  </span>
                )}
              </label>
            )}

            {(selectedPreset.id === "custom" || selectedModel === CUSTOM_MODEL_SENTINEL) && (
              <label className={styles.field} htmlFor={`${formId}-model-custom`}>
                Model ID
                <input
                  ref={modelInputRef}
                  id={`${formId}-model-custom`}
                  name="modelId"
                  type="text"
                  className={styles.input}
                  value={customModelDraft}
                  onChange={(e) => {
                    setCustomModelDraft(e.target.value);
                    if (fieldErrors.model) setFieldErrors((prev) => ({ ...prev, model: undefined }));
                    if (inlineError) setInlineError(null);
                  }}
                  placeholder={selectedPreset.defaultModel || "e.g. claude-sonnet-4-6"}
                  required
                  aria-invalid={fieldErrors.model ? "true" : "false"}
                  aria-describedby={fieldErrors.model ? modelErrId : undefined}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                {fieldErrors.model && (
                  <span id={modelErrId} className={styles.byokInlineError} role="alert">
                    {fieldErrors.model}
                  </span>
                )}
              </label>
            )}

            <div className={styles.field}>
              <div className={styles.byokFieldHead}>
                <label htmlFor={`${formId}-api-key`}>API key</label>
                {consoleHref && (
                  <a
                    href={consoleHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.byokLink}
                  >
                    Get {selectedPreset.label} key <ExternalLink size={11} aria-hidden="true" />
                  </a>
                )}
              </div>
              <div className={styles.byokKeyWrap}>
                <input
                  ref={apiKeyInputRef}
                  id={`${formId}-api-key`}
                  name="apiKey"
                  className={styles.input}
                  type={showKey ? "text" : "password"}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    if (fieldErrors.apiKey) setFieldErrors((prev) => ({ ...prev, apiKey: undefined }));
                    if (inlineError) setInlineError(null);
                  }}
                  placeholder={selectedPreset.keyPlaceholder}
                  required
                  aria-invalid={fieldErrors.apiKey ? "true" : "false"}
                  aria-describedby={fieldErrors.apiKey ? apiKeyErrId : undefined}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className={styles.byokKeyToggle}
                  aria-pressed={showKey}
                  aria-label="Show API key"
                  onClick={() => setShowKey((prev) => !prev)}
                >
                  {showKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                </button>
              </div>
              {fieldErrors.apiKey && (
                <span id={apiKeyErrId} className={styles.byokInlineError} role="alert">
                  {fieldErrors.apiKey}
                </span>
              )}
            </div>

            {selectedPreset.id !== "custom" && (
              <label className={styles.byokCheckRow}>
                <input
                  type="checkbox"
                  checked={saveToVault}
                  disabled={busy || verifyingAction !== null}
                  onChange={(e) => setSaveToVault(e.target.checked)}
                />
                <span>Save to my Hivra Vault (reuse across agents)</span>
              </label>
            )}

            <label className={styles.byokCheckRow}>
              <input
                type="checkbox"
                checked={allowSearchOnSave}
                disabled={busy || verifyingAction !== null}
                onChange={(e) => setAllowSearchOnSave(e.target.checked)}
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
                type="submit"
                className={styles.primaryPillSmall}
                disabled={busy || verifyingAction !== null}
              >
                {verifyingAction === "save" ? (
                  <>
                    <ThinkingOrb state="working" size={13} /> Testing &amp; saving…
                  </>
                ) : (
                  <>
                    <KeyRound size={13} aria-hidden="true" /> Test &amp; save key
                  </>
                )}
              </button>
              {swapping && (
                <button
                  type="button"
                  className={styles.taskNeutralBtn}
                  disabled={busy || verifyingAction !== null}
                  onClick={() => {
                    setSwapping(false);
                    setApiKey("");
                    setShowKey(false);
                    clearErrors();
                  }}
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        </>
      )}
    </div>
  );
}
