"use client";

import { useCallback, useRef, useState } from "react";
import Image from "next/image";
import { Mic, MicOff, PhoneOff, Volume2, X } from "lucide-react";

import { useWindowEvent } from "@/hooks/primitives/useDomEvent";
import { useLatestRef } from "@/hooks/primitives/useLatestRef";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import type { Message } from "./types";
import styles from "./LiteAgentApp.module.css";
import {
  isSpeechRecognitionSupported,
  isSpeechSynthesisSupported,
  speakReplyText,
  startSpeechRecognition,
  stopSpeaking,
  type SpeechSession,
} from "./voice";

export type VoiceCallPhase = "idle" | "listening" | "thinking" | "speaking" | "muted" | "unsupported";

export interface VoiceCallController {
  open: boolean;
  phase: VoiceCallPhase;
  transcript: string;
  lastReply: string;
  error: string | null;
  ttsSupported: boolean;
  startCall: () => void;
  endCall: () => void;
  toggleMute: () => void;
  interruptAndListen: () => void;
}

export function useVoiceCallController(options: {
  canSend: boolean;
  onSendVoiceMessage: (text: string) => Promise<Message | null>;
}): VoiceCallController {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<VoiceCallPhase>("idle");
  const [transcript, setTranscript] = useState("");
  const [lastReply, setLastReply] = useState("");
  const [error, setError] = useState<string | null>(null);

  const openRef = useRef(false);
  const mutedRef = useRef(false);
  const busyRef = useRef(false);
  const sessionRef = useRef<SpeechSession | null>(null);
  const sendFnRef = useLatestRef(options.onSendVoiceMessage);
  const canSendRef = useLatestRef(options.canSend);

  const stopRecognizer = useCallback((abort = false) => {
    const active = sessionRef.current;
    sessionRef.current = null;
    if (!active) return;
    if (abort) active.abort();
    else active.stop();
  }, []);

  const endCall = useCallback(() => {
    openRef.current = false;
    mutedRef.current = false;
    busyRef.current = false;
    stopRecognizer(true);
    stopSpeaking();
    setOpen(false);
    setPhase("idle");
    setTranscript("");
    setError(null);
  }, [stopRecognizer]);

  const beginListeningRef = useRef<() => void>(() => {});
  const startNextListen = useCallback(() => {
    beginListeningRef.current();
  }, []);

  const handleUtterance = useCallback(
    async (spokenText: string) => {
      const cleaned = spokenText.trim();
      if (!cleaned || !openRef.current || busyRef.current) return;
      if (!canSendRef.current) {
        setError("Chat isn't ready to send right now.");
        setPhase("muted");
        mutedRef.current = true;
        return;
      }
      busyRef.current = true;
      stopRecognizer(true);
      setPhase("thinking");
      setTranscript(cleaned);
      setError(null);

      try {
        const reply = await sendFnRef.current(cleaned);
        if (!openRef.current) return;
        const replyText = reply
          ? (reply.bubbles && reply.bubbles.length > 0 ? reply.bubbles.join(" ") : reply.content).trim()
          : "";
        if (!replyText) {
          busyRef.current = false;
          if (!mutedRef.current && openRef.current) startNextListen();
          return;
        }
        setLastReply(replyText);
        if (isSpeechSynthesisSupported()) {
          setPhase("speaking");
          const started = speakReplyText(replyText, {
            onEnd: () => {
              busyRef.current = false;
              if (openRef.current && !mutedRef.current) {
                startNextListen();
              } else if (openRef.current) {
                setPhase("muted");
              }
            },
          });
          if (!started) {
            busyRef.current = false;
            if (openRef.current && !mutedRef.current) startNextListen();
          }
        } else {
          busyRef.current = false;
          if (openRef.current && !mutedRef.current) startNextListen();
        }
      } catch (err) {
        busyRef.current = false;
        if (!openRef.current) return;
        setError(err instanceof Error ? err.message : "Voice turn failed. Tap mic to try again.");
        setPhase("muted");
        mutedRef.current = true;
      }
    },
    [canSendRef, sendFnRef, startNextListen, stopRecognizer],
  );

  const beginListening = useCallback(() => {
    if (!openRef.current || mutedRef.current || busyRef.current) return;
    stopRecognizer(true);
    setTranscript("");
    const session = startSpeechRecognition({
      continuous: false,
      onStart: () => {
        if (openRef.current && !mutedRef.current && !busyRef.current) {
          setPhase("listening");
        }
      },
      onInterim: (text) => {
        if (openRef.current) setTranscript(text);
      },
      onFinal: (finalText) => {
        if (finalText.trim()) {
          void handleUtterance(finalText);
        }
      },
      onError: (code, message) => {
        if (!openRef.current) return;
        if (code === "not-allowed" || code === "service-not-allowed" || code === "audio-capture") {
          mutedRef.current = true;
          setError(message || "Microphone access is unavailable.");
          setPhase("muted");
        } else if (message) {
          setError(message);
        }
      },
      onEnd: () => {
        sessionRef.current = null;
        if (openRef.current && !mutedRef.current && !busyRef.current) {
          startNextListen();
        }
      },
    });
    if (!session) {
      setPhase("unsupported");
      setError("Live voice calls need Chrome, Safari, or Edge with microphone access.");
      return;
    }
    sessionRef.current = session;
    setPhase("listening");
  }, [handleUtterance, startNextListen, stopRecognizer]);

  const latestBeginListeningRef = useLatestRef(beginListening);
  const startListeningSafe = useCallback(() => {
    latestBeginListeningRef.current();
  }, [latestBeginListeningRef]);

  const startCall = useCallback(() => {
    setError(null);
    setTranscript("");
    setLastReply("");
    openRef.current = true;
    mutedRef.current = false;
    busyRef.current = false;
    setOpen(true);
    if (!isSpeechRecognitionSupported()) {
      setPhase("unsupported");
      return;
    }
    beginListeningRef.current = () => startListeningSafe();
    startListeningSafe();
  }, [startListeningSafe]);

  const toggleMute = useCallback(() => {
    if (!openRef.current || phase === "unsupported") return;
    if (mutedRef.current) {
      mutedRef.current = false;
      setError(null);
      if (!busyRef.current) {
        beginListening();
      }
    } else {
      mutedRef.current = true;
      stopRecognizer(true);
      if (!busyRef.current) setPhase("muted");
    }
  }, [beginListening, phase, stopRecognizer]);

  const interruptAndListen = useCallback(() => {
    if (!openRef.current || phase === "unsupported") return;
    stopSpeaking();
    busyRef.current = false;
    mutedRef.current = false;
    setError(null);
    beginListening();
  }, [beginListening, phase]);

  useWindowEvent(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        endCall();
      }
    },
    open,
  );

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
          <div className={styles.voiceStatusRow}>
            {(controller.phase === "listening" ||
              controller.phase === "thinking" ||
              controller.phase === "speaking") && (
              <ThinkingOrb
                state={controller.phase === "thinking" ? "working" : "ready"}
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
            <div className={styles.voiceTranscriptBox}>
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
                data-active={controller.phase === "muted" ? "true" : "false"}
                onClick={controller.toggleMute}
                aria-label={controller.phase === "muted" ? "Unmute microphone" : "Mute microphone"}
              >
                {controller.phase === "muted" ? <MicOff size={17} /> : <Mic size={17} />}
                <span>{controller.phase === "muted" ? "Unmute" : "Mute"}</span>
              </button>
              {controller.phase === "speaking" && (
                <button
                  type="button"
                  className={styles.voiceControlBtn}
                  onClick={controller.interruptAndListen}
                  aria-label="Interrupt and speak"
                >
                  <Volume2 size={17} />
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
            <PhoneOff size={17} />
            <span>End call</span>
          </button>
        </div>
      </div>
    </div>
  );
}
