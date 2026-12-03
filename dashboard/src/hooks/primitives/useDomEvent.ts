"use client";

import { useEffect } from "react";
import { useLatestRef } from "./useLatestRef";

export function useWindowEvent<K extends keyof WindowEventMap>(
  type: K,
  handler: (event: WindowEventMap[K]) => void,
  enabled = true
): void {
  const savedHandler = useLatestRef(handler);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const listener = (event: WindowEventMap[K]) => savedHandler.current(event);
    window.addEventListener(type, listener);
    return () => window.removeEventListener(type, listener);
  }, [type, enabled, savedHandler]);
}

export function useDocumentEvent<K extends keyof DocumentEventMap>(
  type: K,
  handler: (event: DocumentEventMap[K]) => void,
  enabled = true
): void {
  const savedHandler = useLatestRef(handler);

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const listener = (event: DocumentEventMap[K]) => savedHandler.current(event);
    document.addEventListener(type, listener);
    return () => document.removeEventListener(type, listener);
  }, [type, enabled, savedHandler]);
}
