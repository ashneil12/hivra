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

export function prepareTextForSpeech(raw: string): string {
  const withoutCodeBlocks = raw.replace(/```[\s\S]*?```/g, " ");
  const withoutLinks = withoutCodeBlocks.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1");
  const withoutUrls = withoutLinks.replace(/https?:\/\/\S+/g, "");
  const withoutMarkdown = withoutUrls
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "");
  return withoutMarkdown.replace(/\s+/g, " ").trim().slice(0, 1200);
}

const SPEECH_ERROR_MESSAGES: Record<string, string> = {
  "not-allowed": "Microphone access was blocked. Allow mic permission in your browser settings.",
  "service-not-allowed": "Speech recognition is blocked by this browser.",
  "audio-capture": "No microphone was found on this device.",
  network: "Speech recognition hit a network snag. Try again.",
  "no-speech": "",
  aborted: "",
};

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
    options.onStart?.();
  };

  rec.onresult = (event) => {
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
    const code = event?.error || "unknown";
    const friendly =
      code in SPEECH_ERROR_MESSAGES
        ? SPEECH_ERROR_MESSAGES[code]
        : "Voice input hit a snag. Try again.";
    options.onError?.(code, friendly);
  };

  rec.onend = () => {
    if (settled) return;
    settled = true;
    options.onEnd?.();
  };

  try {
    rec.start();
  } catch {
    return null;
  }

  return {
    stop: () => {
      try {
        rec.stop();
      } catch {
        // Ignore already-stopped recognition errors.
      }
    },
    abort: () => {
      settled = true;
      try {
        rec.abort();
      } catch {
        // Ignore already-aborted recognition errors.
      }
    },
  };
}

export function stopSpeaking(): void {
  if (!isSpeechSynthesisSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    // Ignore browser TTS cancel errors.
  }
}

export function speakReplyText(
  rawText: string,
  callbacks?: { onStart?: () => void; onEnd?: () => void; onError?: () => void },
): boolean {
  if (!isSpeechSynthesisSupported()) return false;
  const cleaned = prepareTextForSpeech(rawText);
  if (!cleaned) return false;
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
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      callbacks?.onEnd?.();
    };
    utterance.onstart = () => callbacks?.onStart?.();
    utterance.onend = done;
    utterance.onerror = () => {
      if (finished) return;
      finished = true;
      callbacks?.onError?.();
      callbacks?.onEnd?.();
    };
    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    callbacks?.onError?.();
    return false;
  }
}
