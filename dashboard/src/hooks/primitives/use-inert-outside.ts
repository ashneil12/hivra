"use client";

import { useEffect, type RefObject } from "react";

export function useInertOutside(layerRef: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const layer = layerRef.current;
    if (!active || !layer) return;
    const made: Element[] = [];
    let branch: Element = layer;
    while (branch.parentElement) {
      const parent: HTMLElement = branch.parentElement;
      for (const element of Array.from(parent.children)) {
        if (element === branch || element.hasAttribute("inert")) continue;
        element.setAttribute("inert", "");
        made.push(element);
      }
      if (parent === document.body) break;
      branch = parent;
    }
    return () => {
      for (const element of made) element.removeAttribute("inert");
    };
  }, [active, layerRef]);
}
