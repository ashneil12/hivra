"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getHitstopMs, getImpactMs, hermesMotion } from "@/components/ui/motion";
import tactileStyles from "@/components/ui/tactile.module.css";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function getReducedMotionMedia(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  return window.matchMedia(REDUCED_MOTION_QUERY);
}

function subscribeReducedMotion(onChange: () => void): () => void {
  const media = getReducedMotionMedia();
  if (!media) return () => {};
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }
  return () => {};
}

function readReducedMotion(): boolean {
  return getReducedMotionMedia()?.matches ?? false;
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, readReducedMotion, () => false);
}

export interface HoverGraceOptions<T = void> {
  openDelayMs?: number;
  closeDelayMs?: number;
  onOpen?: (payload: T) => void;
  onClose?: () => void;
}

export function useHoverGrace<T = void>({
  openDelayMs = 0,
  closeDelayMs = hermesMotion.tactile.coyoteHoverMs,
  onOpen,
  onClose,
}: HoverGraceOptions<T> = {}) {
  const [open, setOpen] = useState(false);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onOpenRef = useRef(onOpen);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onOpenRef.current = onOpen;
    onCloseRef.current = onClose;
  }, [onOpen, onClose]);

  const cancel = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancel, [cancel]);

  const openNow = useCallback(
    (payload: T) => {
      cancel();
      setOpen(true);
      onOpenRef.current?.(payload);
    },
    [cancel]
  );

  const closeNow = useCallback(() => {
    cancel();
    setOpen(false);
    onCloseRef.current?.();
  }, [cancel]);

  const enter = useCallback(
    (payload: T) => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (openDelayMs <= 0) {
        if (openTimerRef.current !== null) {
          clearTimeout(openTimerRef.current);
          openTimerRef.current = null;
        }
        setOpen(true);
        onOpenRef.current?.(payload);
        return;
      }
      if (openTimerRef.current !== null) {
        clearTimeout(openTimerRef.current);
      }
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = null;
        setOpen(true);
        onOpenRef.current?.(payload);
      }, openDelayMs);
    },
    [openDelayMs]
  );

  const leave = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeDelayMs <= 0) {
      closeNow();
      return;
    }
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
      onCloseRef.current?.();
    }, closeDelayMs);
  }, [closeDelayMs, closeNow]);

  return { open, enter, leave, cancel, openNow, closeNow };
}

export function useHitstopPress(reduceMotionOverride?: boolean) {
  const prefersReduced = usePrefersReducedMotion();
  const reduceMotion = reduceMotionOverride ?? prefersReduced;
  const [active, setActive] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const trigger = useCallback(() => {
    const ms = getHitstopMs(reduceMotion);
    if (ms <= 0) return;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    setActive(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setActive(false);
    }, ms + 60);
  }, [reduceMotion]);

  return {
    active: !reduceMotion && active,
    className: !reduceMotion && active ? tactileStyles.hitstopActive : "",
    trigger,
  };
}

export type ImpactTone = "ok" | "accent";

export function useImpactFrame(tone: ImpactTone = "ok", reduceMotionOverride?: boolean) {
  const prefersReduced = usePrefersReducedMotion();
  const reduceMotion = reduceMotionOverride ?? prefersReduced;
  const [active, setActive] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const trigger = useCallback(() => {
    const ms = getImpactMs(reduceMotion);
    if (ms <= 0) return;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    setActive(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setActive(false);
    }, ms);
  }, [reduceMotion]);

  const toneClass = tone === "accent" ? tactileStyles.impactAccent : tactileStyles.impactOk;

  return {
    active: !reduceMotion && active,
    className: !reduceMotion && active ? toneClass : "",
    trigger,
  };
}

export interface GraceCommitOptions<T> {
  delayMs?: number;
  onCommit: (item: T) => void | Promise<void>;
  flushOnUnmount?: boolean;
}

export function useGraceCommit<T>({
  delayMs = hermesMotion.tactile.coyoteUndoMs,
  onCommit,
  flushOnUnmount = true,
}: GraceCommitOptions<T>) {
  const [pending, setPending] = useState<T | null>(null);
  const pendingRef = useRef<T | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCommitRef = useRef(onCommit);
  const flushOnUnmountRef = useRef(flushOnUnmount);

  useEffect(() => {
    onCommitRef.current = onCommit;
    flushOnUnmountRef.current = flushOnUnmount;
  }, [onCommit, flushOnUnmount]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const commitNow = useCallback(() => {
    clearTimer();
    const item = pendingRef.current;
    if (item === null) return;
    pendingRef.current = null;
    setPending(null);
    void onCommitRef.current(item);
  }, [clearTimer]);

  const cancel = useCallback(() => {
    clearTimer();
    pendingRef.current = null;
    setPending(null);
  }, [clearTimer]);

  const schedule = useCallback(
    (item: T) => {
      if (pendingRef.current !== null) {
        commitNow();
      }
      pendingRef.current = item;
      setPending(item);
      if (delayMs <= 0) {
        commitNow();
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const ready = pendingRef.current;
        pendingRef.current = null;
        setPending(null);
        if (ready !== null) {
          void onCommitRef.current(ready);
        }
      }, delayMs);
    },
    [commitNow, delayMs]
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const leftover = pendingRef.current;
      pendingRef.current = null;
      if (leftover !== null && flushOnUnmountRef.current) {
        void onCommitRef.current(leftover);
      }
    };
  }, []);

  return { pending, schedule, cancel, commitNow };
}
