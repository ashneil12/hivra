"use client";

export interface BrowserSpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

export interface BrowserSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: BrowserSpeechRecognitionAlternative;
}

export interface BrowserSpeechRecognitionEvent {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    [index: number]: BrowserSpeechRecognitionResult;
  };
}

export interface BrowserSpeechRecognitionErrorEvent {
  readonly error: string;
  readonly message?: string;
}

export interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

type WindowWithSpeech = Window & {
  SpeechRecognition?: SpeechRecognitionCtor;
  webkitSpeechRecognition?: SpeechRecognitionCtor;
};

export interface SpeechSession {
  stop: () => void;
  abort: () => void;
}

export interface SpeechPlaybackHandle {
  cancel: () => void;
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as WindowWithSpeech;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function isSpeechSynthesisSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis?.speak === "function" &&
    typeof SpeechSynthesisUtterance === "function"
  );
}

function stripFencedCodeBlocks(raw: string): string {
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < raw.length) {
    const open = raw.indexOf("```", cursor);
    if (open === -1) {
      parts.push(raw.slice(cursor));
      break;
    }
    parts.push(raw.slice(cursor, open));
    const close = raw.indexOf("```", open + 3);
    if (close === -1) {
      break;
    }
    parts.push(" ");
    cursor = close + 3;
  }
  return parts.join("");
}

export function prepareTextForSpeech(raw: string): string {
  const withoutCodeBlocks = stripFencedCodeBlocks(raw);
  const withoutLinks = withoutCodeBlocks.replace(/\[([^\]]{1,240})\]\((https?:\/\/[^\s)]{1,500})\)/g, "$1");
  const withoutUrls = withoutLinks.replace(/https?:\/\/\S+/g, "");
  const withoutMarkdown = withoutUrls
    .replace(/`([^`]{1,240})`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "");
  return withoutMarkdown.replace(/\s+/g, " ").trim().slice(0, 1200);
}

const SPEECH_ERROR_MESSAGES: Record<string, string> = {
  "not-allowed": "Microphone access was blocked. Allow mic permission in your browser settings.",
  "service-not-allowed": "Speech recognition is blocked by this browser.",
  "audio-capture": "No microphone was found on this device.",
  network: "Speech recognition hit a network snag. Tap Unmute to try again.",
  "no-speech": "",
  aborted: "",
};

function isBenignSpeechStateError(error: unknown): boolean {
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "InvalidStateError" || error.name === "AbortError";
  }
  return false;
}

export function startSpeechRecognition(options: {
  continuous?: boolean;
  lang?: string;
  onStart?: () => void;
  onInterim?: (transcript: string) => void;
  onFinal?: (transcript: string) => void;
  onError?: (code: string, message: string) => void;
  onEnd?: () => void;
}): SpeechSession | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) return null;

  const rec = new Ctor();
  rec.lang = options.lang ?? (typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US");
  rec.continuous = options.continuous === true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  let finalizedBuffer = "";
  let settled = false;

  rec.onstart = () => {
    if (!settled) options.onStart?.();
  };

  rec.onresult = (event) => {
    if (settled) return;
    let interim = "";
    let newlyFinal = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      const transcript = result?.[0]?.transcript ?? "";
      if (!transcript) continue;
      if (result.isFinal) {
        newlyFinal += transcript;
      } else {
        interim += transcript;
      }
    }
    if (newlyFinal) {
      finalizedBuffer = `${finalizedBuffer} ${newlyFinal}`.replace(/\s+/g, " ").trim();
      options.onFinal?.(options.continuous ? finalizedBuffer : newlyFinal.trim());
    }
    const combinedInterim = `${finalizedBuffer} ${interim}`.replace(/\s+/g, " ").trim();
    if (combinedInterim) {
      options.onInterim?.(combinedInterim);
    }
  };

  rec.onerror = (event) => {
    if (settled) return;
    const code = event?.error || "unknown";
    const friendly =
      code in SPEECH_ERROR_MESSAGES
        ? SPEECH_ERROR_MESSAGES[code]
        : "Voice input hit a snag. Tap Unmute to try again.";
    options.onError?.(code, friendly);
  };

  rec.onend = () => {
    if (settled) return;
    settled = true;
    options.onEnd?.();
  };

  try {
    rec.start();
  } catch (error) {
    if (!isBenignSpeechStateError(error)) return null;
    return null;
  }

  return {
    stop: () => {
      try {
        rec.stop();
      } catch (error) {
        if (!isBenignSpeechStateError(error)) throw error;
      }
    },
    abort: () => {
      settled = true;
      rec.onstart = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch (error) {
        if (!isBenignSpeechStateError(error)) throw error;
      }
    },
  };
}

export function stopSpeaking(): void {
  if (!isSpeechSynthesisSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch (error) {
    if (!isBenignSpeechStateError(error)) return;
  }
}

export function speakReplyText(
  rawText: string,
  callbacks?: { onStart?: () => void; onEnd?: () => void; onError?: () => void },
): SpeechPlaybackHandle | null {
  if (!isSpeechSynthesisSupported()) return null;
  const cleaned = prepareTextForSpeech(rawText);
  if (!cleaned) return null;
  let finished = false;
  let cancelled = false;
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(cleaned);
    utterance.rate = 1.03;
    utterance.pitch = 1.0;
    const voices = window.speechSynthesis.getVoices?.() ?? [];
    const preferred =
      voices.find((v) => v.lang?.toLowerCase().startsWith("en") && /samantha|alex|daniel|google us english|aria|ava/i.test(v.name)) ??
      voices.find((v) => v.lang?.toLowerCase().startsWith("en") && v.localService) ??
      voices.find((v) => v.lang?.toLowerCase().startsWith("en"));
    if (preferred) utterance.voice = preferred;

    const finish = () => {
      if (finished || cancelled) return;
      finished = true;
      callbacks?.onEnd?.();
    };
    utterance.onstart = () => {
      if (!cancelled) callbacks?.onStart?.();
    };
    utterance.onend = finish;
    utterance.onerror = () => {
      if (finished || cancelled) return;
      finished = true;
      callbacks?.onError?.();
      callbacks?.onEnd?.();
    };
    window.speechSynthesis.speak(utterance);
    return {
      cancel: () => {
        cancelled = true;
        finished = true;
        utterance.onstart = null;
        utterance.onend = null;
        utterance.onerror = null;
        stopSpeaking();
      },
    };
  } catch {
    callbacks?.onError?.();
    return null;
  }
}
