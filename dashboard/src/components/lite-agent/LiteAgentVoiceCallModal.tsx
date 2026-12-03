"use client";

import { useCallback, useRef, useState } from "react";
import Image from "next/image";
import { Mic, MicOff, PhoneOff, Volume2, X } from "lucide-react";

import { useWindowEvent } from "@/hooks/primitives/useDomEvent";
import { useLatestRef } from "@/hooks/primitives/useLatestRef";
import { useManagedTimeout } from "@/hooks/primitives/useManagedTimer";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { useModalBehavior } from "./LiteAgentModals";
import type { Message } from "./types";
import styles from "./LiteAgentApp.module.css";
import {
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speakReplyText,
  startSpeechRecognition,
  stopSpeaking,
  type SpeechPlaybackHandle,
  type SpeechSession,
} from "./voice";

export type VoiceCallPhase = "idle" | "listening" | "thinking" | "speaking" | "muted" | "unsupported";

export interface VoiceCallController {
  open: boolean;
  phase: VoiceCallPhase;
  muted: boolean;
  transcript: string;
  lastReply: string;
  error: string | null;
  ttsSupported: boolean;
  startCall: () => void;
  endCall: () => void;
  toggleMute: () => void;
  interruptAndListen: () => void;
}

const MAX_CONSECUTIVE_NO_SPEECH = 3;
const MAX_CONSECUTIVE_VOICE_ERRORS = 2;

export function useVoiceCallController(options: {
  canSend: boolean;
  onSendVoiceMessage: (text: string) => Promise<Message | null>;
  onOpenChange?: (open: boolean) => void;
}): VoiceCallController {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<VoiceCallPhase>("idle");
  const [muted, setMuted] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [lastReply, setLastReply] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [retrySchedule, setRetrySchedule] = useState<{ delayMs: number; key: number } | null>(null);

  const openRef = useRef(false);
  const mutedRef = useRef(false);
  const busyRef = useRef(false);
  const callEpochRef = useRef(0);
  const retryKeyRef = useRef(0);
  const noSpeechCountRef = useRef(0);
  const errorCountRef = useRef(0);
  const lastErrorCodeRef = useRef<string | null>(null);
  const sessionRef = useRef<SpeechSession | null>(null);
  const speechHandleRef = useRef<SpeechPlaybackHandle | null>(null);

  const sendFnRef = useLatestRef(options.onSendVoiceMessage);
  const canSendRef = useLatestRef(options.canSend);
  const onOpenChangeRef = useLatestRef(options.onOpenChange);

  const cancelPlayback = useCallback(() => {
    const active = speechHandleRef.current;
    speechHandleRef.current = null;
    if (active) active.cancel();
    else stopSpeaking();
  }, []);

  const stopRecognizer = useCallback((abort = false) => {
    const active = sessionRef.current;
    sessionRef.current = null;
    if (!active) return;
    if (abort) active.abort();
    else active.stop();
  }, []);

  const endCall = useCallback(() => {
    callEpochRef.current += 1;
    openRef.current = false;
    mutedRef.current = false;
    busyRef.current = false;
    noSpeechCountRef.current = 0;
    errorCountRef.current = 0;
    lastErrorCodeRef.current = null;
    setRetrySchedule(null);
    stopRecognizer(true);
    cancelPlayback();
    setOpen(false);
    onOpenChangeRef.current?.(false);
    setMuted(false);
    setPhase("idle");
    setTranscript("");
    setError(null);
  }, [cancelPlayback, onOpenChangeRef, stopRecognizer]);

  const beginListeningRef = useRef<() => void>(() => {});
  const startNextListen = useCallback(() => {
    beginListeningRef.current();
  }, []);

  const pauseToMuted = useCallback(
    (msg?: string) => {
      mutedRef.current = true;
      setMuted(true);
      setRetrySchedule(null);
      stopRecognizer(true);
      if (msg) setError(msg);
      if (!busyRef.current) setPhase("muted");
    },
    [stopRecognizer],
  );

  const handleUtterance = useCallback(
    async (spokenText: string, epoch: number) => {
      const cleaned = spokenText.trim();
      if (!cleaned || !openRef.current || busyRef.current || callEpochRef.current !== epoch) return;
      if (!canSendRef.current) {
        pauseToMuted("Chat isn't ready to send right now.");
        return;
      }
      busyRef.current = true;
      noSpeechCountRef.current = 0;
      errorCountRef.current = 0;
      setRetrySchedule(null);
      stopRecognizer(true);
      setPhase("thinking");
      setTranscript(cleaned);
      setError(null);

      try {
        const reply = await sendFnRef.current(cleaned);
        if (!openRef.current || callEpochRef.current !== epoch) return;
        const replyText = reply
          ? (reply.bubbles && reply.bubbles.length > 0 ? reply.bubbles.join(" ") : reply.content).trim()
          : "";
        if (!replyText) {
          busyRef.current = false;
          if (!mutedRef.current && openRef.current && callEpochRef.current === epoch) {
            startNextListen();
          } else if (openRef.current && callEpochRef.current === epoch) {
            setPhase("muted");
          }
          return;
        }
        setLastReply(replyText);
        if (isSpeechSynthesisSupported()) {
          setPhase("speaking");
          const handle = speakReplyText(replyText, {
            onEnd: () => {
              if (speechHandleRef.current === handle) {
                speechHandleRef.current = null;
              }
              if (callEpochRef.current !== epoch || !openRef.current) return;
              busyRef.current = false;
              if (!mutedRef.current) {
                startNextListen();
              } else {
                setPhase("muted");
              }
            },
          });
          speechHandleRef.current = handle;
          if (!handle) {
            busyRef.current = false;
            if (openRef.current && !mutedRef.current && callEpochRef.current === epoch) {
              startNextListen();
            } else if (openRef.current && callEpochRef.current === epoch) {
              setPhase("muted");
            }
          }
        } else {
          busyRef.current = false;
          if (openRef.current && !mutedRef.current && callEpochRef.current === epoch) {
            startNextListen();
          } else if (openRef.current && callEpochRef.current === epoch) {
            setPhase("muted");
          }
        }
      } catch (err) {
        if (callEpochRef.current !== epoch) return;
        busyRef.current = false;
        if (!openRef.current) return;
        pauseToMuted(err instanceof Error ? err.message : "Voice turn failed. Tap Unmute to try again.");
      }
    },
    [canSendRef, pauseToMuted, sendFnRef, startNextListen, stopRecognizer],
  );

  const beginListening = useCallback(() => {
    const epoch = callEpochRef.current;
    if (!openRef.current || mutedRef.current || busyRef.current) return;
    setRetrySchedule(null);
    stopRecognizer(true);
    setTranscript("");
    lastErrorCodeRef.current = null;
    let sawSpeechResult = false;
    setPhase("idle");

    const session = startSpeechRecognition({
      continuous: false,
      onStart: () => {
        if (callEpochRef.current === epoch && openRef.current && !mutedRef.current && !busyRef.current) {
          setPhase("listening");
        }
      },
      onInterim: (text) => {
        if (callEpochRef.current !== epoch || !openRef.current) return;
        sawSpeechResult = true;
        noSpeechCountRef.current = 0;
        errorCountRef.current = 0;
        setTranscript(text);
      },
      onFinal: (finalText) => {
        if (callEpochRef.current !== epoch || !openRef.current) return;
        if (finalText.trim()) {
          sawSpeechResult = true;
          void handleUtterance(finalText, epoch);
        }
      },
      onError: (code, message) => {
        if (callEpochRef.current !== epoch || !openRef.current) return;
        lastErrorCodeRef.current = code;
        if (code === "not-allowed" || code === "service-not-allowed" || code === "audio-capture") {
          pauseToMuted(message || "Microphone access is unavailable.");
          return;
        }
        if (code === "no-speech") {
          noSpeechCountRef.current += 1;
          return;
        }
        if (code === "aborted") return;
        errorCountRef.current += 1;
        if (message) setError(message);
        if (code === "network" || errorCountRef.current >= MAX_CONSECUTIVE_VOICE_ERRORS) {
          pauseToMuted(message || "Voice input paused after repeated errors. Tap Unmute to retry.");
        }
      },
      onEnd: () => {
        if (sessionRef.current === session) sessionRef.current = null;
        if (callEpochRef.current !== epoch || !openRef.current || mutedRef.current || busyRef.current) return;
        if (!sawSpeechResult && lastErrorCodeRef.current === null) {
          noSpeechCountRef.current += 1;
        }
        if (noSpeechCountRef.current >= MAX_CONSECUTIVE_NO_SPEECH) {
          pauseToMuted("No speech heard for a bit — mic paused. Tap Unmute when ready.");
          return;
        }
        retryKeyRef.current += 1;
        const backoffMs = Math.min(2000, 450 * Math.max(1, noSpeechCountRef.current + errorCountRef.current));
        setRetrySchedule({ delayMs: backoffMs, key: retryKeyRef.current });
      },
    });
    if (!session) {
      setPhase("unsupported");
      setError("Live voice calls need Chrome, Safari, or Edge with microphone access.");
      return;
    }
    sessionRef.current = session;
  }, [handleUtterance, pauseToMuted, stopRecognizer]);

  const latestBeginListeningRef = useLatestRef(beginListening);
  const startListeningSafe = useCallback(() => {
    latestBeginListeningRef.current();
  }, [latestBeginListeningRef]);

  useManagedTimeout(
    () => {
      setRetrySchedule(null);
      startListeningSafe();
    },
    retrySchedule?.delayMs ?? null,
    retrySchedule?.key,
  );

  const startCall = useCallback(() => {
    callEpochRef.current += 1;
    cancelPlayback();
    stopRecognizer(true);
    setRetrySchedule(null);
    setError(null);
    setTranscript("");
    setLastReply("");
    noSpeechCountRef.current = 0;
    errorCountRef.current = 0;
    lastErrorCodeRef.current = null;
    openRef.current = true;
    mutedRef.current = false;
    busyRef.current = false;
    setMuted(false);
    setOpen(true);
    onOpenChangeRef.current?.(true);
    if (!isSpeechRecognitionSupported()) {
      setPhase("unsupported");
      return;
    }
    beginListeningRef.current = () => startListeningSafe();
    startListeningSafe();
  }, [cancelPlayback, onOpenChangeRef, startListeningSafe, stopRecognizer]);

  const toggleMute = useCallback(() => {
    if (!openRef.current || phase === "unsupported") return;
    if (mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
      noSpeechCountRef.current = 0;
      errorCountRef.current = 0;
      setError(null);
      if (!busyRef.current) {
        beginListeningRef.current = () => startListeningSafe();
        startListeningSafe();
      }
    } else {
      pauseToMuted();
    }
  }, [pauseToMuted, phase, startListeningSafe]);

  const interruptAndListen = useCallback(() => {
    if (!openRef.current || phase === "unsupported") return;
    cancelPlayback();
    setRetrySchedule(null);
    busyRef.current = false;
    mutedRef.current = false;
    noSpeechCountRef.current = 0;
    errorCountRef.current = 0;
    setMuted(false);
    setError(null);
    beginListeningRef.current = () => startListeningSafe();
    startListeningSafe();
  }, [cancelPlayback, phase, startListeningSafe]);

  useWindowEvent(
    "pagehide",
    () => {
      if (openRef.current) endCall();
    },
    open,
  );

  return {
    open,
    phase,
    muted,
    transcript,
    lastReply,
    error,
    ttsSupported: isSpeechSynthesisSupported(),
    startCall,
    endCall,
    toggleMute,
    interruptAndListen,
  };
}

export function LiteAgentVoiceCallModal({
  controller,
  agentName,
  agentAvatarUrl,
}: {
  controller: VoiceCallController;
  agentName: string;
  agentAvatarUrl?: string | null;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalBehavior(controller.open, controller.endCall, dialogRef);

  if (!controller.open) return null;

  const initial = (agentName.trim()[0] || "P").toUpperCase();
  const statusCopy =
    controller.phase === "listening"
      ? "Listening… speak naturally"
      : controller.phase === "thinking"
        ? `${agentName} is thinking…`
        : controller.phase === "speaking"
          ? `${agentName} is speaking`
          : controller.phase === "muted"
            ? "Microphone muted"
            : controller.phase === "unsupported"
              ? "Browser voice unavailable"
              : "Connecting…";

  return (
    <div
      className={styles.modalBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) controller.endCall();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`${styles.modalCard} ${styles.voiceCallCard}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="lite-voice-call-title"
      >
        <div className={styles.modalHeader}>
          <div className={styles.modalTitleRow}>
            <span className={styles.voiceLiveDot} data-phase={controller.phase} aria-hidden="true" />
            <h2 id="lite-voice-call-title" className={styles.modalTitle}>
              Live call with {agentName}
            </h2>
          </div>
          <button
            type="button"
            className={styles.drawerClose}
            onClick={controller.endCall}
            aria-label="Close voice call"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.voiceStage}>
          <div className={styles.voiceAvatarRing} data-phase={controller.phase}>
            {agentAvatarUrl ? (
              <Image
                src={agentAvatarUrl}
                alt=""
                width={88}
                height={88}
                unoptimized
                className={styles.voiceAvatarImg}
              />
            ) : (
              <span className={styles.voiceAvatarInitial}>{initial}</span>
            )}
          </div>
          <div className={styles.voiceStatusRow} role="status" aria-live="polite">
            {(controller.phase === "listening" ||
              controller.phase === "thinking" ||
              controller.phase === "speaking") && (
              <ThinkingOrb
                state={
                  controller.phase === "thinking"
                    ? "working"
                    : controller.phase === "speaking"
                      ? "composing"
                      : "breathing"
                }
                size={15}
              />
            )}
            <span className={styles.voiceStatusLabel}>{statusCopy}</span>
          </div>

          {controller.phase === "unsupported" ? (
            <p className={styles.voiceNote}>
              Live voice calls use your browser&apos;s built-in speech engine and need Chrome, Safari, or Edge.
            </p>
          ) : (
            <div className={styles.voiceTranscriptBox} aria-live="polite">
              {controller.transcript ? (
                <p className={styles.voiceUserLine}>
                  <strong>You:</strong> {controller.transcript}
                </p>
              ) : null}
              {controller.lastReply ? (
                <p className={styles.voiceAgentLine}>
                  <strong>{agentName}:</strong> {controller.lastReply}
                </p>
              ) : !controller.transcript ? (
                <p className={styles.voicePlaceholder}>
                  Say anything — your conversation saves straight into this chat thread.
                </p>
              ) : null}
            </div>
          )}

          {controller.error && (
            <p className={styles.composerError} role="alert" style={{ paddingLeft: 0, textAlign: "center" }}>
              {controller.error}
            </p>
          )}
        </div>

        <div className={styles.voiceControls}>
          {controller.phase !== "unsupported" && (
            <>
              <button
                type="button"
                className={styles.voiceControlBtn}
                data-active={controller.muted ? "true" : "false"}
                onClick={controller.toggleMute}
                aria-label={controller.muted ? "Unmute microphone" : "Mute microphone"}
              >
                {controller.muted ? <MicOff size={17} aria-hidden="true" /> : <Mic size={17} aria-hidden="true" />}
                <span>{controller.muted ? "Unmute" : "Mute"}</span>
              </button>
              {controller.phase === "speaking" && (
                <button
                  type="button"
                  className={styles.voiceControlBtn}
                  onClick={controller.interruptAndListen}
                  aria-label="Interrupt and speak"
                >
                  <Volume2 size={17} aria-hidden="true" />
                  <span>Talk now</span>
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className={styles.voiceEndBtn}
            onClick={controller.endCall}
            aria-label="End voice call"
          >
            <PhoneOff size={17} aria-hidden="true" />
            <span>End call</span>
          </button>
        </div>
      </div>
    </div>
  );
}
