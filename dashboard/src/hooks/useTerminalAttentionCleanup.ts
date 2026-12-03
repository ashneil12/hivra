"use client";

import { useEffect } from "react";
import { clearInstanceAttention } from "@/lib/attention-inbox-store";

export function useTerminalAttentionCleanup(instanceId: string): void {
  useEffect(() => {
    return () => {
      clearInstanceAttention(instanceId);
    };
  }, [instanceId]);
}
