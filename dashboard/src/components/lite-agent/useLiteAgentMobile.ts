"use client";

import { useCallback, useRef, useState, useSyncExternalStore } from "react";

import { useLatestRef } from "@/hooks/primitives";
import { useWorkspaceModalLayer } from "@/components/workspace/WorkspaceModalLayerContext";

const MOBILE_CHROME_MEDIA = "(max-width: 767px)";
const MOBILE_RAIL_MEDIA = "(max-width: 900px)";
const OVERLAY_DRAWER_MEDIA = "(max-width: 1040px)";
const REDUCED_MOTION_MEDIA = "(prefers-reduced-motion: reduce)";
const SERVER_FALSE = () => false;

function matchesMedia(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(query).matches;
}

function subscribeMedia(
  query: string,
  onChange: (matches: boolean) => void,
): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia(query);
  const handler = (event: MediaQueryListEvent) => onChange(event.matches);
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }
  if (typeof mql.addListener === "function") {
    mql.addListener(handler);
    return () => mql.removeListener(handler);
  }
  return () => {};
}

function useMediaQuery(
  query: string,
  onMatchesChange?: (matches: boolean) => void,
): boolean {
  const savedOnChange = useLatestRef(onMatchesChange);
  const subscribe = useCallback(
    (notify: () => void) =>
      subscribeMedia(query, (matches) => {
        savedOnChange.current?.(matches);
        notify();
      }),
    [query, savedOnChange],
  );
  const getSnapshot = useCallback(() => matchesMedia(query), [query]);
  return useSyncExternalStore(subscribe, getSnapshot, SERVER_FALSE);
}

function isSwipeIgnoredTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      "input, textarea, select, pre, code, table, .chat-md-table-wrapper, [data-swipe-ignore='true']",
    ),
  );
}

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") {
    return false;
  }
  return Boolean(window.getSelection()?.toString().trim());
}

interface SwipeStart {
  x: number;
  y: number;
  time: number;
}

export function useSwipeGesture({
  enabled,
  direction,
  edgeMaxX,
  minDistance = 56,
  onTrigger,
}: {
  enabled: boolean;
  direction: "left" | "right";
  edgeMaxX?: number;
  minDistance?: number;
  onTrigger: () => void;
}) {
  const startRef = useRef<SwipeStart | null>(null);

  const onTouchStart = useCallback(
    (event: React.TouchEvent) => {
      if (!enabled || event.touches.length !== 1) {
        startRef.current = null;
        return;
      }
      if (isSwipeIgnoredTarget(event.target) || hasActiveTextSelection()) {
        startRef.current = null;
        return;
      }
      const touch = event.touches[0];
      if (typeof edgeMaxX === "number") {
        const containerLeft =
          event.currentTarget instanceof Element
            ? event.currentTarget.getBoundingClientRect().left
            : 0;
        if (touch.clientX - containerLeft > edgeMaxX) {
          startRef.current = null;
          return;
        }
      }
      startRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
    },
    [enabled, edgeMaxX],
  );

  const onTouchMove = useCallback((event: React.TouchEvent) => {
    const start = startRef.current;
    if (!start || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const dx = Math.abs(touch.clientX - start.x);
    const dy = Math.abs(touch.clientY - start.y);
    if (dy > 18 && dy > dx) {
      startRef.current = null;
    }
  }, []);

  const onTouchCancel = useCallback(() => {
    startRef.current = null;
  }, []);

  const onTouchEnd = useCallback(
    (event: React.TouchEvent) => {
      const start = startRef.current;
      startRef.current = null;
      if (!enabled || !start || event.changedTouches.length !== 1) return;
      if (Date.now() - start.time > 700 || hasActiveTextSelection()) return;
      const touch = event.changedTouches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      const directed = direction === "right" ? dx : -dx;
      if (directed >= minDistance && Math.abs(dx) > Math.abs(dy) * 1.45) {
        onTrigger();
      }
    },
    [direction, enabled, minDistance, onTrigger],
  );

  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel };
}

export function useHideMobileBottomNavWhileOpen(modalOrDrawerOpen: boolean): void {
  const isMobileViewport = useMediaQuery(MOBILE_CHROME_MEDIA);
  useWorkspaceModalLayer("surface", isMobileViewport && modalOrDrawerOpen);
}

export function useIsDrawerOverlayMode(): boolean {
  return useMediaQuery(OVERLAY_DRAWER_MEDIA);
}

export function useMobileRailAutoCollapse(onCrossIntoMobileRail: () => void): boolean {
  return useMediaQuery(MOBILE_RAIL_MEDIA, (matches) => {
    if (matches) onCrossIntoMobileRail();
  });
}

function scrollContainerToBottom(el: HTMLDivElement, smooth: boolean): void {
  if (smooth && typeof el.scrollTo === "function") {
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    return;
  }
  el.scrollTop = el.scrollHeight;
}

export function useTranscriptAutoScroll(
  composerRef: React.RefObject<HTMLTextAreaElement | null>,
) {
  const transcriptElRef = useRef<HTMLDivElement | null>(null);
  const transcriptObserverRef = useRef<ResizeObserver | null>(null);
  const threadObserverRef = useRef<ResizeObserver | null>(null);
  const lastTranscriptHeightRef = useRef(0);
  const pinnedToBottomRef = useRef(true);
  const programmaticScrollUntilRef = useRef(0);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const syncScrollMetrics = useCallback(() => {
    const el = transcriptElRef.current;
    if (!el) return;
    const distance = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
    if (distance <= 16) {
      programmaticScrollUntilRef.current = 0;
    }
    if (Date.now() < programmaticScrollUntilRef.current) {
      return;
    }
    pinnedToBottomRef.current = distance <= 120;
    const shouldShowJump = distance > 240;
    setShowJumpToBottom((prev) => (prev === shouldShowJump ? prev : shouldShowJump));
  }, []);

  const handleUserScrollIntent = useCallback(() => {
    programmaticScrollUntilRef.current = 0;
  }, []);

  const scrollToEnd = useCallback(
    (options?: { force?: boolean; instant?: boolean }) => {
      const el = transcriptElRef.current;
      const force = options?.force ?? false;
      if (!force && !pinnedToBottomRef.current) {
        syncScrollMetrics();
        return;
      }
      if (force) {
        pinnedToBottomRef.current = true;
        setShowJumpToBottom(false);
      }
      if (!el) return;
      const smooth = !options?.instant && !matchesMedia(REDUCED_MOTION_MEDIA);
      programmaticScrollUntilRef.current = smooth ? Date.now() + 650 : 0;
      scrollContainerToBottom(el, smooth);
    },
    [syncScrollMetrics],
  );

  const setTranscriptNode = useCallback(
    (node: HTMLDivElement | null) => {
      transcriptObserverRef.current?.disconnect();
      transcriptObserverRef.current = null;
      transcriptElRef.current = node;
      if (!node) return;
      lastTranscriptHeightRef.current = node.clientHeight;
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(() => {
        const nextHeight = node.clientHeight;
        const shrank = lastTranscriptHeightRef.current - nextHeight > 40;
        lastTranscriptHeightRef.current = nextHeight;
        if (
          shrank &&
          pinnedToBottomRef.current &&
          document.activeElement === composerRef.current
        ) {
          programmaticScrollUntilRef.current = 0;
          node.scrollTop = node.scrollHeight;
          return;
        }
        syncScrollMetrics();
      });
      observer.observe(node);
      transcriptObserverRef.current = observer;
    },
    [composerRef, syncScrollMetrics],
  );

  const setThreadNode = useCallback(
    (node: HTMLDivElement | null) => {
      threadObserverRef.current?.disconnect();
      threadObserverRef.current = null;
      if (!node || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(() => {
        const container = transcriptElRef.current;
        if (!container) return;
        if (pinnedToBottomRef.current && Date.now() >= programmaticScrollUntilRef.current) {
          container.scrollTop = container.scrollHeight;
          return;
        }
        syncScrollMetrics();
      });
      observer.observe(node);
      threadObserverRef.current = observer;
    },
    [syncScrollMetrics],
  );

  return {
    setTranscriptNode,
    setThreadNode,
    showJumpToBottom,
    handleTranscriptScroll: syncScrollMetrics,
    handleUserScrollIntent,
    scrollToEnd,
  };
}
