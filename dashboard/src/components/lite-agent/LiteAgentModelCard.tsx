"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  LogOut,
  RefreshCw,
  Sparkles,
} from "lucide-react";

import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { copyTextToClipboard } from "@/lib/client/clipboard";
import {
  type Agent,
  type EntitlementSummary,
  type LiteCodexModelOption,
  type LiteModelsCatalogResponse,
} from "./types";
import styles from "./LiteAgentApp.module.css";

type ModelSourceTab = "managed" | "codex" | "own_key";

const FALLBACK_CODEX_MODELS: LiteCodexModelOption[] = [
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    badge: "Default",
    summary: "Fast everyday GPT-6.2 for chat, writing, and coding.",
  },
  {
    id: "gpt-6.2-astra",
    label: "GPT-6.2 Astra",
    badge: "Flagship",
    summary: "Deep reasoning, architecture, and hard multi-step work.",
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    badge: "Fast",
    summary: "Lightweight low-latency ChatGPT tier.",
  },
];

const KNOWN_MODEL_LABELS: Record<string, string> = {
  "deepseek-v4-1-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "claude-opus-4-8": "Claude Opus 4.8",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-fable-5": "Claude Fable 5",
  "gemini-3-1-pro-preview": "Gemini 3.1 Pro",
  "gemini-3-flash-preview": "Gemini 3 Flash",
  "kimi-k2-6": "Kimi K2.6",
  "grok-4-20": "Grok 4.20",
  "zai-org-glm-5-1": "GLM-5.1",
  "qwen3-vl-235b-a22b": "Qwen3 VL 235B",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6-luna": "GPT-6 Luna",
};

export function formatFriendlyModelLabel(modelId: string | null | undefined): string {
  const trimmed = (modelId ?? "").trim();
  if (!trimmed || trimmed === "auto") return "Auto (DeepSeek V4.1 Flash)";
  return KNOWN_MODEL_LABELS[trimmed] ?? trimmed;
}

function formatRate(usdPerMillion: number): string {
  if (usdPerMillion < 0.01) return "$0.01";
  return `$${usdPerMillion.toFixed(2)}`;
}

export function describeActiveAgentModel(agent: Agent): string {
  if (agent.usesOwnKey) {
    return agent.ownKeyModel ? `Own key · ${agent.ownKeyModel}` : "Own API key";
  }
  if (agent.modelProvider === "codex") {
    return `ChatGPT · ${formatFriendlyModelLabel(agent.preferredModel || "gpt-6.2-sol")}`;
  }
  if (
    agent.preferredModel &&
    agent.preferredModel !== "auto" &&
    agent.preferredModel !== "deepseek-v4-1-flash"
  ) {
    return `Hivra Cloud · ${formatFriendlyModelLabel(agent.preferredModel)}`;
  }
  return "Hivra Cloud · Auto (DeepSeek V4.1 Flash)";
}

export function LiteAgentModelCard({
  agent,
  entitlement,
  busy,
  onPatch,
  onStatusMessage,
}: {
  agent: Agent;
  entitlement?: EntitlementSummary;
  busy: boolean;
  onPatch: (body: Record<string, unknown>, done: string) => Promise<boolean>;
  onStatusMessage: (msg: { text: string; isError: boolean }) => void;
}) {
  const activeSource: ModelSourceTab = agent.usesOwnKey
    ? "own_key"
    : agent.modelProvider === "codex"
      ? "codex"
      : "managed";

  const [selectedSource, setSelectedSource] = useState<ModelSourceTab>(activeSource);
  const [catalog, setCatalog] = useState<LiteModelsCatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState(false);

  const [baseUrl, setBaseUrl] = useState("");
  const [ownModel, setOwnModel] = useState("");
  const [apiKey, setApiKey] = useState("");

  const [deviceFlow, setDeviceFlow] = useState<{
    verificationUrl: string;
    userCode: string;
    stateToken: string;
    intervalSeconds: number;
    expiresAtMs: number;
  } | null>(null);
  const [deviceAction, setDeviceAction] = useState<"signin" | "disconnect" | null>(null);
  const deviceBusy = deviceAction !== null;
  const [copiedCode, setCopiedCode] = useState(false);

  const pollTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const deviceBusyRef = useRef(false);
  const catalogReqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const sourceBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onPatchRef = useRef(onPatch);
  const onStatusMessageRef = useRef(onStatusMessage);
  const preferredCodexModelRef = useRef<string | null>(
    activeSource === "codex" ? (agent.preferredModel ?? null) : null,
  );

  useEffect(() => {
    onPatchRef.current = onPatch;
  }, [onPatch]);

  useEffect(() => {
    onStatusMessageRef.current = onStatusMessage;
  }, [onStatusMessage]);

  useEffect(() => {
    preferredCodexModelRef.current =
      activeSource === "codex" ? (agent.preferredModel ?? null) : null;
  }, [activeSource, agent.preferredModel]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setSelectedSource(activeSource);
  }, [activeSource, agent.id]);

  const loadCatalog = useCallback(() => {
    const reqId = ++catalogReqIdRef.current;
    setCatalogLoading(true);
    setCatalogError(false);
    void fetch("/api/lite-agents/models", { cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<LiteModelsCatalogResponse>;
      })
      .then((data) => {
        if (catalogReqIdRef.current === reqId && mountedRef.current) setCatalog(data);
      })
      .catch(() => {
        if (catalogReqIdRef.current === reqId && mountedRef.current) setCatalogError(true);
      })
      .finally(() => {
        if (catalogReqIdRef.current === reqId && mountedRef.current) setCatalogLoading(false);
      });
    return () => {
      if (catalogReqIdRef.current === reqId) catalogReqIdRef.current += 1;
    };
  }, []);

  useEffect(() => loadCatalog(), [loadCatalog, agent.id]);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!deviceFlow) {
      stopPolling();
      return;
    }
    let cancelled = false;
    let consecutiveErrors = 0;
    const MAX_CONSECUTIVE_POLL_ERRORS = 3;
    const poll = async () => {
      if (cancelled || !mountedRef.current) return;
      if (Date.now() >= deviceFlow.expiresAtMs) {
        stopPolling();
        setDeviceFlow(null);
        onStatusMessageRef.current({
          text: "Sign-in code expired. Start ChatGPT sign-in again to get a fresh code.",
          isError: true,
        });
        return;
      }
      try {
        const res = await fetch("/api/lite-agents/chatgpt-auth/poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stateToken: deviceFlow.stateToken }),
          cache: "no-store",
        });
        const data = (await res.json().catch(() => ({}))) as {
          status?: string;
          defaultModel?: string;
          models?: LiteCodexModelOption[];
          source?: "live" | "curated";
          error?: string;
        };
        if (cancelled || !mountedRef.current) return;

        if (!res.ok) {
          if (
            res.status === 400 ||
            res.status === 401 ||
            res.status === 403 ||
            res.status === 500 ||
            res.status === 502 ||
            res.status === 503
          ) {
            stopPolling();
            setDeviceFlow(null);
            onStatusMessageRef.current({
              text: "ChatGPT sign-in failed to complete. Try connecting with ChatGPT again.",
              isError: true,
            });
            return;
          }
        }

        if (res.ok && data.status === "connected") {
          stopPolling();
          setDeviceFlow(null);
          const nextDefault = data.defaultModel || "gpt-6.2-sol";
          const nextModels =
            Array.isArray(data.models) && data.models.length > 0
              ? data.models
              : FALLBACK_CODEX_MODELS;
          const preservedModel = preferredCodexModelRef.current;
          const targetModel =
            preservedModel && (data.source !== "live" || nextModels.some((m) => m.id === preservedModel))
              ? preservedModel
              : nextDefault;
          setCatalog((prev) =>
            prev
              ? {
                  ...prev,
                  codex: {
                    connected: true,
                    needsReconnect: false,
                    defaultModel: nextDefault,
                    models: nextModels,
                    source: data.source ?? "curated",
                  },
                }
              : {
                  managedDefaultModel: "deepseek-v4-1-flash",
                  managedModels: [],
                  codex: {
                    connected: true,
                    needsReconnect: false,
                    defaultModel: nextDefault,
                    models: nextModels,
                    source: data.source ?? "curated",
                  },
                },
          );
          await onPatchRef.current(
            { ownKey: null, modelProvider: "codex", preferredModel: targetModel },
            `Connected with ChatGPT (${formatFriendlyModelLabel(targetModel)}).`,
          );
          return;
        }
        if (res.ok && data.status === "expired") {
          stopPolling();
          setDeviceFlow(null);
          onStatusMessageRef.current({
            text: "Sign-in code expired. Start ChatGPT sign-in again to get a fresh code.",
            isError: true,
          });
          return;
        }
        if (res.ok) {
          consecutiveErrors = 0;
        } else {
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            stopPolling();
            setDeviceFlow(null);
            onStatusMessageRef.current({
              text: "ChatGPT sign-in check failed repeatedly. Try connecting with ChatGPT again.",
              isError: true,
            });
            return;
          }
        }
      } catch {
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          stopPolling();
          setDeviceFlow(null);
          onStatusMessageRef.current({
            text: "Lost connection while waiting for ChatGPT sign-in. Try connecting with ChatGPT again.",
            isError: true,
          });
          return;
        }
      }
      if (!cancelled && mountedRef.current) {
        pollTimerRef.current = window.setTimeout(
          () => void poll(),
          Math.max(3, deviceFlow.intervalSeconds) * 1000,
        );
      }
    };

    pollTimerRef.current = window.setTimeout(
      () => void poll(),
      Math.max(3, deviceFlow.intervalSeconds) * 1000,
    );
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [deviceFlow]);

  const startChatGptSignIn = async () => {
    if (deviceBusyRef.current || busy) return;
    deviceBusyRef.current = true;
    setDeviceAction("signin");
    try {
      const res = await fetch("/api/lite-agents/chatgpt-auth/start", {
        method: "POST",
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as {
        verificationUrl?: string;
        userCode?: string;
        stateToken?: string;
        intervalSeconds?: number;
        error?: string;
      };
      if (!mountedRef.current) return;
      if (!res.ok || !data.verificationUrl || !data.userCode || !data.stateToken) {
        onStatusMessageRef.current({
          text:
            data.error === "codex_auth_not_configured"
              ? "ChatGPT sign-in isn't enabled on this server yet."
              : "Could not start ChatGPT sign-in right now. Try again in a moment.",
          isError: true,
        });
        return;
      }
      const ttlSeconds =
        typeof (data as { expiresInSeconds?: unknown }).expiresInSeconds === "number"
          ? ((data as { expiresInSeconds: number }).expiresInSeconds)
          : 900;
      setDeviceFlow({
        verificationUrl: data.verificationUrl,
        userCode: data.userCode,
        stateToken: data.stateToken,
        intervalSeconds: data.intervalSeconds ?? 5,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      });
    } catch {
      if (mountedRef.current) {
        onStatusMessageRef.current({
          text: "Could not reach Hivra to start ChatGPT sign-in. Try again.",
          isError: true,
        });
      }
    } finally {
      deviceBusyRef.current = false;
      if (mountedRef.current) setDeviceAction(null);
    }
  };

  const disconnectChatGpt = async () => {
    if (deviceBusyRef.current || busy) return;
    deviceBusyRef.current = true;
    setDeviceAction("disconnect");
    try {
      const res = await fetch("/api/lite-agents/chatgpt-auth", {
        method: "DELETE",
        cache: "no-store",
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        onStatusMessageRef.current({
          text: "Could not disconnect ChatGPT right now. Try again.",
          isError: true,
        });
        return;
      }
      setCatalog((prev) =>
        prev
          ? {
              ...prev,
              codex: {
                ...prev.codex,
                connected: false,
                needsReconnect: false,
                models: FALLBACK_CODEX_MODELS,
                source: "curated",
              },
            }
          : prev,
      );
      if (activeSource === "codex") {
        const ok = await onPatchRef.current(
          { modelProvider: "managed", preferredModel: null },
          "Disconnected ChatGPT and switched back to Hivra Cloud.",
        );
        if (!ok && mountedRef.current) {
          setSelectedSource("managed");
          onStatusMessageRef.current({
            text: "Disconnected ChatGPT, but couldn't switch the agent automatically. Pick a Hivra Cloud model below.",
            isError: true,
          });
        }
      } else {
        onStatusMessageRef.current({ text: "Disconnected ChatGPT account.", isError: false });
      }
    } catch {
      if (mountedRef.current) {
        onStatusMessageRef.current({
          text: "Network error while disconnecting ChatGPT. Try again.",
          isError: true,
        });
      }
    } finally {
      deviceBusyRef.current = false;
      if (mountedRef.current) setDeviceAction(null);
    }
  };

  const codexConnected = catalog?.codex.connected === true;
  const codexNeedsReconnect = catalog?.codex.needsReconnect === true && !codexConnected;
  const codexModels =
    catalog?.codex.models && catalog.codex.models.length > 0
      ? catalog.codex.models
      : FALLBACK_CODEX_MODELS;
  const managedModels = catalog?.managedModels ?? [];
  const frontierModels = managedModels.filter((m) => m.group === "frontier");
  const moreModels = managedModels.filter((m) => m.group === "more");

  const currentManagedValue =
    activeSource === "managed" &&
    agent.preferredModel &&
    agent.preferredModel !== "auto" &&
    agent.preferredModel !== "deepseek-v4-1-flash"
      ? agent.preferredModel
      : "auto";

  const hasCurrentManagedOption =
    currentManagedValue === "auto" ||
    frontierModels.some((m) => m.id === currentManagedValue) ||
    moreModels.some((m) => m.id === currentManagedValue);

  const currentCodexValue =
    activeSource === "codex" && agent.preferredModel
      ? agent.preferredModel
      : catalog?.codex.defaultModel || "gpt-6.2-sol";

  const hasCurrentCodexOption = codexModels.some((m) => m.id === currentCodexValue);

  const selectedFrontierWithoutCredits =
    selectedSource === "managed" &&
    activeSource === "managed" &&
    currentManagedValue !== "auto" &&
    entitlement !== undefined &&
    entitlement.managedVeniceAvailableMicroUsd <= 0;

  return (
    <section className={styles.detailSection}>
      <div className={styles.detailSectionHead}>
        <strong className={styles.detailSectionTitle}>
          <Sparkles size={14} aria-hidden="true" /> Model &amp; provider
        </strong>
        <span
          className={
            activeSource === "codex"
              ? catalog === null
                ? styles.tagMuted
                : codexConnected
                  ? styles.tagOk
                  : codexNeedsReconnect
                    ? styles.tagWarn
                    : styles.tagMuted
              : styles.tagMuted
          }
        >
          {activeSource === "own_key"
            ? "Own key"
            : activeSource === "codex"
              ? catalog === null
                ? catalogError
                  ? "Status unavailable"
                  : "Checking…"
                : codexConnected
                  ? "ChatGPT active"
                  : codexNeedsReconnect
                    ? "Session expired"
                    : "ChatGPT sign-in needed"
              : "Hivra Cloud"}
        </span>
      </div>

      <div
        className={styles.modelSourceTabs}
        role="tablist"
        aria-label="Model provider source"
      >
        {(
          [
            ["managed", "Hivra Cloud"],
            ["codex", "ChatGPT"],
            ["own_key", "Own key"],
          ] as const
        ).map(([src, label], idx, all) => {
          const selected = selectedSource === src;
          return (
            <button
              key={src}
              ref={(el) => {
                sourceBtnRefs.current[idx] = el;
              }}
              id={`lite-model-tab-${src}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`lite-model-panel-${src}`}
              tabIndex={selected ? 0 : -1}
              data-selected={selected ? "true" : "false"}
              className={styles.modelSourceTab}
              onKeyDown={(e) => {
                let delta = 0;
                if (e.key === "ArrowRight" || e.key === "ArrowDown") delta = 1;
                else if (e.key === "ArrowLeft" || e.key === "ArrowUp") delta = -1;
                else return;
                e.preventDefault();
                const nextIdx = (idx + delta + all.length) % all.length;
                sourceBtnRefs.current[nextIdx]?.focus();
                setSelectedSource(all[nextIdx][0]);
              }}
              onClick={() => setSelectedSource(src)}
            >
              {label}
            </button>
          );
        })}
      </div>

      {catalogError && (
        <div className={styles.actionRow}>
          <span className={styles.detailHint}>Couldn&apos;t load the live model list.</span>
          <button
            type="button"
            className={styles.taskNeutralBtn}
            disabled={catalogLoading}
            onClick={() => loadCatalog()}
          >
            <RefreshCw size={12} aria-hidden="true" /> Retry
          </button>
        </div>
      )}

      {selectedSource === "managed" && (
        <div role="tabpanel" id="lite-model-panel-managed" aria-labelledby="lite-model-tab-managed" className={styles.modelTabPanel}>
          <label className={styles.field}>
            Cloud model
            <select
              aria-label="Hivra Cloud model"
              className={styles.select}
              disabled={busy || catalogLoading}
              value={currentManagedValue}
              onChange={(e) => {
                const next = e.target.value;
                void onPatch(
                  {
                    ownKey: null,
                    modelProvider: "managed",
                    preferredModel: next === "auto" ? null : next,
                  },
                  next === "auto"
                    ? "Switched to Auto (DeepSeek V4.1 Flash)."
                    : `Model set to ${formatFriendlyModelLabel(next)}.`,
                );
              }}
            >
              <optgroup label="Included with Starter &amp; credits">
                <option value="auto">Auto · DeepSeek V4.1 Flash (fast default)</option>
              </optgroup>
              {!hasCurrentManagedOption && (
                <optgroup label="Current model">
                  <option value={currentManagedValue}>
                    {formatFriendlyModelLabel(currentManagedValue)}
                  </option>
                </optgroup>
              )}
              {frontierModels.length > 0 && (
                <optgroup label="Frontier models (uses Hivra credits)">
                  {frontierModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} ({formatRate(m.inputUsdPerMillion)}/{formatRate(m.outputUsdPerMillion)} per 1M)
                    </option>
                  ))}
                </optgroup>
              )}
              {moreModels.length > 0 && (
                <optgroup label="More Venice models (uses Hivra credits)">
                  {moreModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} ({formatRate(m.inputUsdPerMillion)}/{formatRate(m.outputUsdPerMillion)} per 1M)
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          {activeSource !== "managed" && (
            <div className={styles.actionRow}>
              <button
                type="button"
                className={styles.primaryPillSmall}
                disabled={busy}
                onClick={() =>
                  void onPatch(
                    { ownKey: null, modelProvider: "managed", preferredModel: null },
                    "Switched to Hivra Cloud (Auto).",
                  )
                }
              >
                {activeSource === "own_key"
                  ? "Switch to Hivra Cloud (removes own key)"
                  : "Use Hivra Cloud"}
              </button>
            </div>
          )}
          <p className={styles.detailHint}>
            {selectedFrontierWithoutCredits
              ? "Frontier models bill to your Hivra credit balance (not Starter allowance). Add credits below before sending your next message."
              : "Auto runs on fast DeepSeek V4.1 Flash (Starter-included). Pick Claude Opus 4.8, Sonnet 4.6, Gemini 3.1 Pro, DeepSeek V4 Pro, or any live Venice model anytime using Hivra credits."}
          </p>
        </div>
      )}

      {selectedSource === "codex" && (
        <div role="tabpanel" id="lite-model-panel-codex" aria-labelledby="lite-model-tab-codex" className={styles.modelTabPanel}>
          {catalog === null && catalogLoading ? (
            <div className={styles.deviceWaitRow} role="status">
              <span aria-hidden="true">
                <ThinkingOrb state="working" size={14} />
              </span>
              <span>Checking ChatGPT connection…</span>
            </div>
          ) : catalog === null && catalogError ? (
            <p className={styles.detailHint}>
              Couldn&apos;t verify your ChatGPT connection right now. Use Retry above to check again.
            </p>
          ) : codexConnected ? (
            <>
              <label className={styles.field}>
                ChatGPT model
                <select
                  aria-label="ChatGPT model"
                  className={styles.select}
                  disabled={busy || deviceBusy || catalogLoading}
                  value={currentCodexValue}
                  onChange={(e) => {
                    const next = e.target.value;
                    void onPatch(
                      { ownKey: null, modelProvider: "codex", preferredModel: next },
                      `Switched to ChatGPT (${formatFriendlyModelLabel(next)}).`,
                    );
                  }}
                >
                  {!hasCurrentCodexOption && (
                    <option value={currentCodexValue}>
                      {formatFriendlyModelLabel(currentCodexValue)}
                    </option>
                  )}
                  {codexModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                      {m.badge ? ` · ${m.badge}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <p className={styles.detailHint}>
                Connected to your ChatGPT account (uses $0 Hivra credits).
                {catalog?.codex.source === "live" ? " Live model list synced from ChatGPT." : ""}
              </p>
              <div className={styles.actionRow}>
                {activeSource !== "codex" && (
                  <button
                    type="button"
                    className={styles.primaryPillSmall}
                    disabled={busy || deviceBusy}
                    onClick={() =>
                      void onPatch(
                        { ownKey: null, modelProvider: "codex", preferredModel: currentCodexValue },
                        `Switched to ChatGPT (${formatFriendlyModelLabel(currentCodexValue)}).`,
                      )
                    }
                  >
                    {activeSource === "own_key"
                      ? `Switch to ChatGPT (removes own key)`
                      : `Use ChatGPT for ${agent.name}`}
                  </button>
                )}
                <button
                  type="button"
                  className={styles.taskNeutralBtn}
                  disabled={busy || deviceBusy || catalogLoading}
                  onClick={() => void disconnectChatGpt()}
                >
                  {deviceAction === "disconnect" ? (
                    <span aria-hidden="true">
                      <ThinkingOrb state="working" size={14} />
                    </span>
                  ) : (
                    <LogOut size={12} aria-hidden="true" />
                  )}{" "}
                  Disconnect ChatGPT
                </button>
              </div>
            </>
          ) : deviceFlow ? (
            <div className={styles.deviceCodeBox}>
              <span className={styles.detailHint}>
                Enter this one-time code on OpenAI to connect your ChatGPT account (keep this panel open until connected):
              </span>
              <div className={styles.deviceCodeRow}>
                <code className={styles.deviceCodeValue}>{deviceFlow.userCode}</code>
                <button
                  type="button"
                  className={styles.copyBoxBtn}
                  onClick={() => {
                    void copyTextToClipboard(deviceFlow.userCode).then((ok) => {
                      if (!mountedRef.current) return;
                      setCopiedCode(ok);
                      if (ok) {
                        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                        copyTimerRef.current = window.setTimeout(() => {
                          if (mountedRef.current) setCopiedCode(false);
                        }, 2000);
                      } else {
                        onStatusMessageRef.current({
                          text: "Couldn't copy code automatically. Select and copy it manually.",
                          isError: true,
                        });
                      }
                    });
                  }}
                >
                  {copiedCode ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  {copiedCode ? "Copied" : "Copy"}
                </button>
              </div>
              <div className={styles.actionRow}>
                <a
                  href={deviceFlow.verificationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.primaryPillSmall}
                >
                  Open OpenAI sign-in <ExternalLink size={12} aria-hidden="true" />
                </a>
                <button
                  type="button"
                  className={styles.taskNeutralBtn}
                  onClick={() => {
                    stopPolling();
                    setDeviceFlow(null);
                  }}
                >
                  Cancel
                </button>
              </div>
              <div className={styles.deviceWaitRow} role="status">
                <ThinkingOrb state="working" size={14} />
                <span>Waiting for you to approve on OpenAI…</span>
              </div>
            </div>
          ) : codexNeedsReconnect ? (
            <>
              {activeSource !== "codex" && (
                <div className={styles.actionRow}>
                  <span className={styles.tagWarn}>Session expired</span>
                </div>
              )}
              <p className={styles.detailHint}>
                Your saved ChatGPT session expired. Reconnect with ChatGPT to keep using your ChatGPT models ($0 Hivra credits).
              </p>
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.primaryPillSmall}
                  disabled={busy || deviceBusy || catalogLoading}
                  onClick={() => void startChatGptSignIn()}
                >
                  {deviceAction === "signin" ? (
                    <span aria-hidden="true">
                      <ThinkingOrb state="working" size={14} />
                    </span>
                  ) : null}
                  Reconnect with ChatGPT
                </button>
                <button
                  type="button"
                  className={styles.taskNeutralBtn}
                  disabled={busy || deviceBusy || catalogLoading}
                  onClick={() => void disconnectChatGpt()}
                >
                  {deviceAction === "disconnect" ? (
                    <span aria-hidden="true">
                      <ThinkingOrb state="working" size={14} />
                    </span>
                  ) : (
                    <LogOut size={12} aria-hidden="true" />
                  )}{" "}
                  Remove expired session
                </button>
              </div>
            </>
          ) : (
            <>
              <p className={styles.detailHint}>
                Sign in with ChatGPT to power {agent.name} with GPT-6.2 Sol, GPT-6.2 Astra, and GPT-6 Luna directly on your ChatGPT subscription ($0 Hivra credits).
              </p>
              <div className={styles.actionRow}>
                <button
                  type="button"
                  className={styles.primaryPillSmall}
                  disabled={busy || deviceBusy || catalogLoading}
                  onClick={() => void startChatGptSignIn()}
                >
                  {deviceAction === "signin" ? (
                    <span aria-hidden="true">
                      <ThinkingOrb state="working" size={14} />
                    </span>
                  ) : null}
                  Sign in with ChatGPT
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {selectedSource === "own_key" && (
        <div role="tabpanel" id="lite-model-panel-own_key" aria-labelledby="lite-model-tab-own_key" className={styles.modelTabPanel}>
          <p className={styles.detailHint}>
            {agent.usesOwnKey
              ? `Using your own key with ${agent.ownKeyModel}.`
              : "Bring any OpenAI-compatible provider key (OpenRouter, Anthropic proxy, Venice, OpenAI) to chat without credit limits."}
          </p>
          {agent.usesOwnKey ? (
            <button
              type="button"
              className={styles.secondaryPill}
              disabled={busy}
              onClick={() =>
                void onPatch(
                  { ownKey: null, modelProvider: "managed", preferredModel: null },
                  "Switched back to Hivra Cloud.",
                )
              }
            >
              <KeyRound size={13} aria-hidden="true" /> Remove my key
            </button>
          ) : (
            <>
              <label className={styles.field}>
                Provider base URL
                <input
                  className={styles.input}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.provider.com/v1"
                />
              </label>
              <label className={styles.field}>
                Model ID
                <input
                  className={styles.input}
                  value={ownModel}
                  onChange={(e) => setOwnModel(e.target.value)}
                  placeholder="Model id"
                />
              </label>
              <label className={styles.field}>
                API key
                <input
                  className={styles.input}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="API key"
                  type="password"
                  autoComplete="off"
                />
              </label>
              <button
                type="button"
                className={styles.secondaryPill}
                disabled={busy || !baseUrl.trim() || !ownModel.trim() || !apiKey.trim()}
                onClick={() =>
                  void onPatch(
                    { ownKey: { baseUrl: baseUrl.trim(), model: ownModel.trim(), apiKey: apiKey.trim() } },
                    "Your key is saved.",
                  ).then((ok) => {
                    if (ok) setApiKey("");
                  })
                }
              >
                Use my key
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
