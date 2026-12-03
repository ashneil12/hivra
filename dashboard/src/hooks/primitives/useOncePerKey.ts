"use client";

import { useEffect } from "react";
import { useLatestRef } from "./useLatestRef";

export function useOncePerKey(key: string | null | undefined, effect: () => void): void {
  const savedEffect = useLatestRef(effect);

  useEffect(() => {
    if (!key) return;
    savedEffect.current();
  }, [key, savedEffect]);
}
