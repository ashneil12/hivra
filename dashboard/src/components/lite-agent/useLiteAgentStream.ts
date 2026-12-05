"use client";

import { useCallback, useRef, useState } from "react";

import {
  liteApiStream,
  type LiteSendResponse,
  type Message,
} from "./types";

export function useLiteAgentStream() {
  const [streamingRaw, setStreamingRaw] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const contextRef = useRef<{ agentId: string; sessionId: string } | null>(null);
  const liveRawRef = useRef("");
  const sendSeqRef = useRef(0);

  const abortStream = useCallback((clearUi = false) => {
    abortRef.current?.abort();
    abortRef.current = null;
    contextRef.current = null;
    liveRawRef.current = "";
    if (clearUi) setStreamingRaw("");
  }, []);

  const abortIfContextChanged = useCallback(
    (agentId: string | null, sessionId: string | null) => {
      const active = contextRef.current;
      if (active && (active.agentId !== agentId || active.sessionId !== sessionId)) {
        abortStream(true);
      }
    },
    [abortStream],
  );

  const nextSendSeq = useCallback(() => {
    sendSeqRef.current += 1;
    return sendSeqRef.current;
  }, []);

  const isCurrentSend = useCallback((seq: number) => sendSeqRef.current === seq, []);

  const clearIfCurrent = useCallback((seq: number) => {
    if (sendSeqRef.current !== seq) return;
    liveRawRef.current = "";
    setStreamingRaw("");
  }, []);

  const consumeLiveRaw = useCallback(() => {
    const raw = liveRawRef.current;
    liveRawRef.current = "";
    setStreamingRaw("");
    return raw;
  }, []);

  const streamMessage = useCallback(
    async (params: {
      agentId: string;
      sessionId: string;
      seq: number;
      payload: Record<string, unknown>;
      isActive: () => boolean;
      onDeltaScroll: () => void;
      onLiveBubble: (bubble: Message) => void;
    }): Promise<LiteSendResponse> => {
      const controller = new AbortController();
      abortRef.current?.abort();
      abortRef.current = controller;
      contextRef.current = { agentId: params.agentId, sessionId: params.sessionId };
      liveRawRef.current = "";
      setStreamingRaw("");
      const isLive = () => params.isActive() && sendSeqRef.current === params.seq;
      try {
        return await liteApiStream<LiteSendResponse>(
          `/agents/${params.agentId}/sessions/${params.sessionId}/messages`,
          params.payload,
          {
            onDelta: (delta) => {
              if (!isLive()) return;
              liveRawRef.current += delta;
              setStreamingRaw(liveRawRef.current);
              params.onDeltaScroll();
            },
            onReset: () => {
              if (!isLive()) return;
              liveRawRef.current = "";
              setStreamingRaw("");
            },
            onBubble: (liveBubble) => {
              if (!isLive()) return;
              params.onLiveBubble(liveBubble);
            },
          },
          { signal: controller.signal },
        );
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          contextRef.current = null;
        }
      }
    },
    [],
  );

  return {
    streamingRaw,
    abortStream,
    abortIfContextChanged,
    nextSendSeq,
    isCurrentSend,
    clearIfCurrent,
    consumeLiveRaw,
    streamMessage,
  };
}
