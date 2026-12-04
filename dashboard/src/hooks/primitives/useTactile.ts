"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { getHitstopMs, getImpactMs, hermesMotion } from "@/components/ui/motion";
import tactileStyles from "@/components/ui/tactile.module.css";
import { useLatestRef } from "./useLatestRef";
import { useDebouncedTimer } from "./useManagedTimer";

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

export function useMountedRef(): RefObject<boolean> {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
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
  const { schedule: scheduleOpen, cancel: cancelOpen } = useDebouncedTimer();
  const { schedule: scheduleClose, cancel: cancelClose } = useDebouncedTimer();
  const onOpenRef = useLatestRef(onOpen);
  const onCloseRef = useLatestRef(onClose);

  const cancel = useCallback(() => {
    cancelOpen();
    cancelClose();
  }, [cancelOpen, cancelClose]);

  const openNow = useCallback(
    (payload: T) => {
      cancel();
      setOpen(true);
      onOpenRef.current?.(payload);
    },
    [cancel, onOpenRef],
  );

  const closeNow = useCallback(() => {
    cancel();
    setOpen(false);
    onCloseRef.current?.();
  }, [cancel, onCloseRef]);

  const enter = useCallback(
    (payload: T) => {
      cancelClose();
      if (openDelayMs <= 0) {
        cancelOpen();
        setOpen(true);
        onOpenRef.current?.(payload);
        return;
      }
      scheduleOpen(() => {
        setOpen(true);
        onOpenRef.current?.(payload);
      }, openDelayMs);
    },
    [cancelClose, cancelOpen, openDelayMs, onOpenRef, scheduleOpen],
  );

  const leave = useCallback(() => {
    cancelOpen();
    if (closeDelayMs <= 0) {
      closeNow();
      return;
    }
    scheduleClose(() => {
      setOpen(false);
      onCloseRef.current?.();
    }, closeDelayMs);
  }, [cancelOpen, closeDelayMs, closeNow, onCloseRef, scheduleClose]);

  return { open, enter, leave, cancel, openNow, closeNow };
}

export function useHitstopPress(reduceMotionOverride?: boolean) {
  const prefersReduced = usePrefersReducedMotion();
  const reduceMotion = reduceMotionOverride ?? prefersReduced;
  const [active, setActive] = useState(false);
  const { schedule: scheduleReset } = useDebouncedTimer();

  const trigger = useCallback(() => {
    const ms = getHitstopMs(reduceMotion);
    if (ms <= 0) return;
    setActive(true);
    scheduleReset(() => setActive(false), ms + 60);
  }, [reduceMotion, scheduleReset]);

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
  const { schedule: scheduleReset } = useDebouncedTimer();

  const trigger = useCallback(() => {
    const ms = getImpactMs(reduceMotion);
    if (ms <= 0) return;
    setActive(true);
    scheduleReset(() => setActive(false), ms);
  }, [reduceMotion, scheduleReset]);

  const toneClass = tone === "accent" ? tactileStyles.impactAccent : tactileStyles.impactOk;

  return {
    active: !reduceMotion && active,
    className: !reduceMotion && active ? toneClass : "",
    trigger,
  };
}

export function useImpactOnValueTransition<T>(
  value: T,
  shouldTrigger: (prev: T, next: T) => boolean,
  tone: ImpactTone = "ok",
  reduceMotionOverride?: boolean,
) {
  const { active, className, trigger } = useImpactFrame(tone, reduceMotionOverride);
  const shouldTriggerRef = useLatestRef(shouldTrigger);
  const prevRef = useRef(value);

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = value;
    if (shouldTriggerRef.current(prev, value)) {
      trigger();
    }
  }, [value, trigger, shouldTriggerRef]);

  return { active, className, trigger };
}

export function useImpactOnTransition(
  shouldTrigger: boolean,
  tone: ImpactTone = "ok",
  reduceMotionOverride?: boolean,
) {
  return useImpactOnValueTransition(
    shouldTrigger,
    (prev, next) => !prev && next,
    tone,
    reduceMotionOverride,
  );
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
  const stateRef = useRef<{
    pending: T | null;
    onCommit: (item: T) => void | Promise<void>;
    flushOnUnmount: boolean;
  }>({ pending: null, onCommit, flushOnUnmount });
  const { schedule: scheduleCommit, cancel: cancelCommitTimer } = useDebouncedTimer();

  useEffect(() => {
    stateRef.current.onCommit = onCommit;
    stateRef.current.flushOnUnmount = flushOnUnmount;
  }, [onCommit, flushOnUnmount]);

  const commitNow = useCallback(() => {
    cancelCommitTimer();
    const item = stateRef.current.pending;
    if (item === null) return;
    stateRef.current.pending = null;
    setPending(null);
    void stateRef.current.onCommit(item);
  }, [cancelCommitTimer]);

  const cancel = useCallback(() => {
    cancelCommitTimer();
    stateRef.current.pending = null;
    setPending(null);
  }, [cancelCommitTimer]);

  const schedule = useCallback(
    (item: T) => {
      if (stateRef.current.pending !== null) {
        commitNow();
      }
      stateRef.current.pending = item;
      setPending(item);
      if (delayMs <= 0) {
        commitNow();
        return;
      }
      scheduleCommit(() => {
        const ready = stateRef.current.pending;
        stateRef.current.pending = null;
        setPending(null);
        if (ready !== null) {
          void stateRef.current.onCommit(ready);
        }
      }, delayMs);
    },
    [commitNow, delayMs, scheduleCommit],
  );

  useEffect(() => {
    const state = stateRef.current;
    return () => {
      cancelCommitTimer();
      const leftover = state.pending;
      state.pending = null;
      if (leftover !== null && state.flushOnUnmount) {
        void state.onCommit(leftover);
      }
    };
  }, [cancelCommitTimer]);

  return { pending, schedule, cancel, commitNow };
}
