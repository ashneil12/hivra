"use client";

import { useEffect, useRef } from "react";
import { useLatestRef } from "./useLatestRef";

export function useOncePerKey(key: string | null | undefined, effect: () => void): void {
  const savedEffect = useLatestRef(effect);
  const seenKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!key || seenKeysRef.current.has(key)) return;
    seenKeysRef.current.add(key);
    savedEffect.current();
  }, [key, savedEffect]);
}
