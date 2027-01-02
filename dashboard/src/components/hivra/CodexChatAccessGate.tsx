"use client";

import { useCallback, useRef, useState } from "react";
import { Loader2, RefreshCw, Settings2 } from "lucide-react";
import { LoadingState } from "@/components/ui/LoadingState";
import { useLatestRef, useManagedTimeout, useMountedRef, useOncePerKey } from "@/hooks/primitives";
import {
  AgentModelSettingsError,
  cancelAgentLaunchModel,
  continueAgentLaunchModel,
  getAgentModelSettings,
  resumeAgentModelSettings,
  type AgentModelSettings,
} from "@/lib/hivra/agent-model-settings-api";
import { HivraLogin } from "./HivraLogin";

// Covers the full 30s server launch admission lease + 15s guest delivery lease (18 * 2.5s = 45s).
const MAX_IN_FLIGHT_POLLS = 18;
const IN_FLIGHT_POLL_MS = 2_500;
const MAX_SAVED_LLM_RETRY_KEYS = 64;

// Persists across page.tsx reloadKey unmount/remount cycles so genuine guest
// drift (DB has Venice saved, guest reports provider: null) triggers at most
// one automatic readiness re-check instead of looping infinitely.
const retriedSavedLlmKeys = new Set<string>();

function rememberSavedLlmRetry(key: string): void {
  if (retriedSavedLlmKeys.has(key)) return;
  if (retriedSavedLlmKeys.size >= MAX_SAVED_LLM_RETRY_KEYS) {
    const oldest = retriedSavedLlmKeys.values().next().value;
    if (oldest) retriedSavedLlmKeys.delete(oldest);
  }
  retriedSavedLlmKeys.add(key);
}

function clearSavedLlmRetriesForAgent(agentId: string): void {
  const prefix = `${agentId}:`;
  for (const key of retriedSavedLlmKeys) {
    if (key.startsWith(prefix)) retriedSavedLlmKeys.delete(key);
  }
}

/** Test-only helper to reset cross-mount saved-LLM retry tracking. */
export function resetCodexChatAccessGateStateForTests(): void {
  retriedSavedLlmKeys.clear();
}

export type CodexChatAccessGateProps = {
  agentId: string;
  ready: boolean;
  onManageModel: () => void;
  boxUrl: string;
  onDone: () => void;
  agentKind?: "claude" | "codex" | "generic" | "operatoros";
  productName?: string;
  displayName?: string;
  emoji?: string | null;
  token?: string | null;
  untrustedLinks?: boolean;
  reauth?: boolean;
};

/**
 * Guards `<HivraLogin />` on the Chat tab for Codex agents launched with a
 * saved Hivra credits / BYOK Venice connection (`hivra_launch_model_requests`).
 *
 * Non-Codex agents delegate straight to `<HivraLogin />`. Native Codex agents
 * (no saved launch intent, pending change, or saved Venice config) also render
 * `<HivraLogin />`. Credits/BYOK Codex agents auto-continue a ready launch
 * connection or present inline recovery instead of falsely demanding a BYO
 * ChatGPT login.
 */
export function CodexChatAccessGate({
  agentId,
  ready,
  onManageModel,
  boxUrl,
  onDone,
  agentKind = "claude",
  productName,
  displayName,
  emoji,
  token,
  untrustedLinks = false,
  reauth = false,
}: CodexChatAccessGateProps) {
  if (agentKind !== "codex") {
    return (
      <HivraLogin
        boxUrl={boxUrl}
        onDone={onDone}
        agentKind={agentKind}
        productName={productName}
        displayName={displayName}
        emoji={emoji}
        token={token}
        untrustedLinks={untrustedLinks}
        reauth={reauth}
      />
    );
  }

  return (
    <CodexLaunchModelChatGate
      key={agentId}
      agentId={agentId}
      ready={ready}
      onManageModel={onManageModel}
      boxUrl={boxUrl}
      onDone={onDone}
      productName={productName}
      displayName={displayName}
      emoji={emoji}
      token={token}
      untrustedLinks={untrustedLinks}
      reauth={reauth}
    />
  );
}

function CodexLaunchModelChatGate({
  agentId,
  ready,
  onManageModel,
  boxUrl,
  onDone,
  productName,
  displayName,
  emoji,
  token,
  untrustedLinks,
  reauth,
}: Omit<CodexChatAccessGateProps, "agentKind">) {
  const [settings, setSettings] = useState<AgentModelSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  const [serverErrorStopped, setServerErrorStopped] = useState(false);
  const [autoAttemptedRequestId, setAutoAttemptedRequestId] = useState<string | null>(null);
  const [fallbackToNative, setFallbackToNative] = useState(false);
  const [inFlightPollCount, setInFlightPollCount] = useState(0);

  const mountedRef = useMountedRef();
  const busyRef = useRef(false);
  const refreshEpoch = useRef(0);
  const readControllerRef = useRef<AbortController | null>(null);
  const notifiedAppliedRef = useRef(false);
  const observedNotReadyRef = useRef(!ready);
  const onDoneRef = useLatestRef(onDone);

  if (!ready) observedNotReadyRef.current = true;

  const refresh = useCallback(async () => {
    const epoch = ++refreshEpoch.current;
    readControllerRef.current?.abort();
    const controller = new AbortController();
    readControllerRef.current = controller;
    setLoading(true);
    try {
      const value = await getAgentModelSettings(agentId, { signal: controller.signal });
      if (!mountedRef.current || epoch !== refreshEpoch.current) return null;
      setSettings(value);
      setLoadError(null);
      return value;
    } catch (cause) {
      if (!mountedRef.current || epoch !== refreshEpoch.current) return null;
      setSettings(null);
      setLoadError(cause instanceof Error ? cause.message : "Could not check your model connection.");
      return null;
    } finally {
      if (readControllerRef.current === controller) readControllerRef.current = null;
      if (mountedRef.current && epoch === refreshEpoch.current) setLoading(false);
    }
  }, [agentId, mountedRef]);

  useOncePerKey(`load:${agentId}`, () => {
    void refresh();
  });

  // Re-fetch once when ready actually transitions false -> true while waiting_for_computer.
  const readyRefreshKey =
    ready && observedNotReadyRef.current && !loading && !acting && settings?.launch?.state === "waiting_for_computer"
      ? `ready-refresh:${agentId}:${settings.launch.requestId}`
      : null;
  useOncePerKey(readyRefreshKey, () => {
    setInFlightPollCount(0);
    void refresh();
  });

  // If the control plane already recorded Venice as applied (with no pending
  // change) while Chat readiness was still reading the guest, trigger at most
  // one cross-mount re-check per saved config so genuine guest drift never loops.
  const savedLlmRetryKey =
    !loading && !acting && !notifiedAppliedRef.current && settings?.llm && !settings.pending
      ? `${agentId}:${settings.llm.enabledAt}`
      : null;
  const shouldAutoRecheckSavedLlm =
    savedLlmRetryKey !== null && !retriedSavedLlmKeys.has(savedLlmRetryKey);
  useOncePerKey(shouldAutoRecheckSavedLlm ? `saved:${savedLlmRetryKey}` : null, () => {
    if (!savedLlmRetryKey || retriedSavedLlmKeys.has(savedLlmRetryKey)) return;
    rememberSavedLlmRetry(savedLlmRetryKey);
    onDoneRef.current();
  });

  const runLaunchAction = useCallback(async (action: "continue" | "cancel" | "resume", automatic = false) => {
    if (!mountedRef.current || busyRef.current || loading) return;
    const launch = settings?.launch;
    const pending = settings?.pending;

    if (action === "continue") {
      if (!ready || !launch || pending || upgradeRequired) return;
      if (automatic && launch.state !== "ready_to_apply") return;
    } else if (action === "cancel") {
      if (!launch || pending) return;
    } else if (action === "resume") {
      if (!ready || !pending || upgradeRequired) return;
    }

    busyRef.current = true;
    setActing(true);
    setNotice(null);
    setServerErrorStopped(false);
    setInFlightPollCount(0);
    if (action === "continue" && automatic && launch) {
      setAutoAttemptedRequestId(launch.requestId);
    }

    let nextNotice: string | null = null;
    let shouldNotifyDone = false;
    let autoReturnedWaiting = false;
    let caughtServerError = false;

    try {
      if (action === "cancel" && launch) {
        await cancelAgentLaunchModel(agentId, launch.requestId);
      } else if (action === "resume" && pending) {
        const result = await resumeAgentModelSettings(agentId, pending.operationId);
        if (result.status === "applied") shouldNotifyDone = true;
        else nextNotice = "Your model connection is still finishing. Try again in a moment or open Model settings.";
      } else if (action === "continue" && launch) {
        const result = await continueAgentLaunchModel(agentId, launch.requestId, launch.operationId, automatic);
        if (result.status === "applied") {
          shouldNotifyDone = true;
        } else {
          autoReturnedWaiting = automatic;
          nextNotice = "Setup is not confirmed yet. Continue setup or open Model settings to check details.";
        }
      }
    } catch (cause) {
      if (mountedRef.current) {
        nextNotice = cause instanceof Error ? cause.message : "Model connection could not be confirmed.";
        if (cause instanceof AgentModelSettingsError && cause.code) {
          if (action !== "cancel") {
            caughtServerError = true;
          }
          if (cause.code === "guest_upgrade_required") {
            setUpgradeRequired(true);
          }
        }
      }
    } finally {
      if (mountedRef.current) {
        if (shouldNotifyDone) {
          notifiedAppliedRef.current = true;
        }
        const refreshed = await refresh();
        if (mountedRef.current) {
          if (shouldNotifyDone && refreshed?.llm) {
            rememberSavedLlmRetry(`${agentId}:${refreshed.llm.enabledAt}`);
          }
          // Only a genuine 202 race loss ("waiting") defers silently to an active
          // lease or already-settled Venice config. An explicit server error code
          // (guest_unavailable, guest_upgrade_required, etc.) stops the dead-lease
          // spinner and surfaces the error immediately.
          const raceSettledOrActive = Boolean(
            refreshed?.launch?.state === "setup_requested"
            || refreshed?.pending?.applying
            || (refreshed?.llm && !refreshed.pending),
          );
          if (caughtServerError) {
            setServerErrorStopped(true);
          }
          setNotice(autoReturnedWaiting && raceSettledOrActive ? null : nextNotice);
          setActing(false);
        }
      }
      busyRef.current = false;
    }

    if (shouldNotifyDone && mountedRef.current) {
      onDoneRef.current();
    }
  }, [agentId, loading, mountedRef, onDoneRef, ready, refresh, settings, upgradeRequired]);

  // Automatically deliver a ready launch connection once when opening Chat.
  const autoContinueKey =
    ready && !loading && !acting && !upgradeRequired && settings?.launch?.state === "ready_to_apply"
      ? `auto:${agentId}:${settings.launch.requestId}`
      : null;
  useOncePerKey(autoContinueKey, () => {
    void runLaunchAction("continue", true);
  });

  const inFlightState = Boolean(
    settings?.launch?.state === "setup_requested"
    || settings?.launch?.state === "waiting_for_computer"
    || settings?.pending?.applying,
  );
  const pollExhausted = inFlightState && inFlightPollCount >= MAX_IN_FLIGHT_POLLS;
  const shouldPollInFlight =
    !loading && !acting && !upgradeRequired && !serverErrorStopped && inFlightState && !pollExhausted;

  useManagedTimeout(
    () => {
      if (!mountedRef.current || busyRef.current) return;
      setInFlightPollCount((count) => count + 1);
      void refresh();
    },
    shouldPollInFlight ? IN_FLIGHT_POLL_MS : null,
    inFlightPollCount,
  );

  if (fallbackToNative) {
    return (
      <HivraLogin
        boxUrl={boxUrl}
        onDone={onDone}
        agentKind="codex"
        productName={productName}
        displayName={displayName}
        emoji={emoji}
        token={token}
        untrustedLinks={untrustedLinks}
        reauth={reauth}
      />
    );
  }

  if (loading && !settings && !loadError) {
    return <LoadingState compact label="Checking your model connection…" />;
  }

  const launch = settings?.launch ?? null;
  const pending = settings?.pending ?? null;
  const savedLlm = settings?.llm ?? null;

  // True native Codex launch (or cancelled launch connection): show native ChatGPT sign-in.
  if (!loadError && !launch && !pending && !savedLlm) {
    return (
      <HivraLogin
        boxUrl={boxUrl}
        onDone={onDone}
        agentKind="codex"
        productName={productName}
        displayName={displayName}
        emoji={emoji}
        token={token}
        untrustedLinks={untrustedLinks}
        reauth={reauth}
      />
    );
  }

  const label = displayName || productName || "Codex";
  const pendingNativeSwitch = Boolean(pending && !pending.requested);
  const connectionName = launch
    ? launch.requested.mode === "managed" ? "Hivra credits" : "your Venice API key"
    : pendingNativeSwitch
      ? "native ChatGPT sign-in"
      : savedLlm?.mode === "managed" || pending?.requested?.mode === "managed"
        ? "Hivra credits"
        : "Venice";

  const readyToApplyAlreadyAttempted = Boolean(
    launch?.state === "ready_to_apply" && autoAttemptedRequestId === launch.requestId,
  );
  const waitingForReady = Boolean(
    launch?.state === "ready_to_apply" && !ready && !readyToApplyAlreadyAttempted,
  );
  const canContinueLaunch = Boolean(
    launch
    && !pending
    && !upgradeRequired
    && (launch.state === "needs_attention" || readyToApplyAlreadyAttempted),
  );
  const canResumePending = Boolean(pending && !pending.applying && !upgradeRequired);
  const connecting = Boolean(
    acting
    || (!upgradeRequired && !serverErrorStopped && (
      waitingForReady
      || (launch?.state === "ready_to_apply" && ready && !readyToApplyAlreadyAttempted)
      || (inFlightState && !pollExhausted)
    )),
  );

  const title = loadError
    ? "Couldn’t check your model connection"
    : upgradeRequired
      ? `${label} needs a guest update`
      : connecting
        ? `Connecting ${label} with ${connectionName}…`
        : pending
          ? `Finish connecting ${label} with ${connectionName}`
          : savedLlm
            ? `${label}’s ${connectionName} connection isn’t active yet`
            : `Finish connecting ${label} with ${connectionName}`;

  const body = loadError
    ? loadError
    : upgradeRequired
      ? "This computer needs the model-settings update before its saved connection can be applied. Open Model settings to update, or sign in with ChatGPT."
      : connecting
        ? launch?.state === "waiting_for_computer" || waitingForReady
          ? "Your saved model choice is waiting for this computer to finish starting."
          : "Applying the model connection you chose at launch. Chat opens automatically as soon as it’s confirmed."
        : pollExhausted
          ? "Your model connection is still taking longer than expected. Check again or open Model settings to inspect its status."
          : pending
            ? "A model connection change is still pending confirmation on this computer."
            : savedLlm
              ? "Hivra recorded your Venice connection, but this computer did not report it yet. Check again or open Model settings."
              : serverErrorStopped
                ? canContinueLaunch || canResumePending
                  ? "The connection attempt could not be confirmed on this computer yet. Try again in a moment or open Model settings."
                  : "The connection attempt could not be confirmed on this computer yet. Check again in a moment or open Model settings."
                : "The first connection attempt wasn’t confirmed yet. Continue setup to apply your saved connection without signing in to ChatGPT.";

  const buttonBase: React.CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 8,
    padding: "10px 16px",
    border: "1px solid var(--etched-border)",
    background: "var(--bg-surface)",
    color: "var(--ink-black)",
    fontSize: 13,
    cursor: "pointer",
  };
  const primaryButton: React.CSSProperties = {
    ...buttonBase,
    background: "var(--ink-black)",
    color: "var(--bg-surface)",
    borderColor: "var(--ink-black)",
  };

  return (
    <div style={{ padding: "clamp(32px, 6vw, 56px) clamp(16px, 4vw, 40px)", maxHeight: "100%", overflowY: "auto", textAlign: "center", color: "var(--text-muted)" }}>
      <div role="status" aria-live="polite" style={{ maxWidth: 480, margin: "0 auto" }}>
        {connecting ? (
          <div style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}>
            <Loader2 size={24} className="animate-spin" aria-hidden="true" />
          </div>
        ) : null}
        <div className="serif" style={{ fontSize: 22, fontWeight: 600, color: "var(--ink-black)", marginBottom: 8 }}>
          {title}
        </div>
        <p style={{ fontSize: 13.5, lineHeight: 1.6, margin: 0 }}>{body}</p>
        {notice ? (
          <p role="alert" style={{ fontSize: 13, lineHeight: 1.5, marginTop: 12, color: "var(--ink-black)" }}>
            {notice}
          </p>
        ) : null}
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 10, marginTop: 20 }}>
          {canContinueLaunch ? (
            <button
              type="button"
              style={primaryButton}
              disabled={!ready || acting || loading}
              onClick={() => void runLaunchAction("continue", false)}
            >
              {acting ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
              Continue setup
            </button>
          ) : canResumePending ? (
            <button
              type="button"
              style={primaryButton}
              disabled={!ready || acting || loading}
              onClick={() => void runLaunchAction("resume", false)}
            >
              {acting ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
              Resume setup
            </button>
          ) : (
            <button
              type="button"
              style={primaryButton}
              disabled={acting || loading}
              onClick={() => {
                setNotice(null);
                setUpgradeRequired(false);
                setServerErrorStopped(false);
                setInFlightPollCount(0);
                void refresh().then((fresh) => {
                  if (!mountedRef.current) return;
                  if (fresh?.llm && !fresh.pending) {
                    notifiedAppliedRef.current = true;
                    rememberSavedLlmRetry(`${agentId}:${fresh.llm.enabledAt}`);
                    onDoneRef.current();
                  } else if (fresh && !fresh.llm) {
                    clearSavedLlmRetriesForAgent(agentId);
                  }
                });
              }}
            >
              <RefreshCw size={14} aria-hidden="true" />
              Check again
            </button>
          )}
          <button type="button" style={buttonBase} onClick={onManageModel}>
            <Settings2 size={14} aria-hidden="true" />
            Open Model settings
          </button>
          {launch && !pending ? (
            <button
              type="button"
              style={buttonBase}
              disabled={acting || loading}
              onClick={() => void runLaunchAction("cancel", false)}
            >
              Use ChatGPT sign-in instead
            </button>
          ) : loadError || savedLlm || upgradeRequired || pendingNativeSwitch ? (
            <button
              type="button"
              style={buttonBase}
              disabled={acting}
              onClick={() => setFallbackToNative(true)}
            >
              Sign in with ChatGPT
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
