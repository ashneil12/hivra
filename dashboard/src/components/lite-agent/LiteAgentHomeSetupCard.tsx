"use client";

import { useState } from "react";
import styles from "./LiteAgentApp.module.css";

export function detectClientSetupOs(): "unix" | "windows" {
  if (typeof navigator === "undefined") return "unix";
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = (nav.userAgentData?.platform || nav.platform || nav.userAgent || "").toLowerCase();
  return /\bwin(?:32|64|dows|ce|nt)?\b/.test(raw) ? "windows" : "unix";
}

interface LiteAgentHomeSetupCardProps {
  unixCommand: string;
  windowsCommand: string | null;
  copiedCommand: boolean;
  onCopy: (command: string) => void;
}

export function LiteAgentHomeSetupCard({
  unixCommand,
  windowsCommand,
  copiedCommand,
  onCopy,
}: LiteAgentHomeSetupCardProps) {
  const [installOs, setInstallOs] = useState<"unix" | "windows">(() =>
    windowsCommand ? detectClientSetupOs() : "unix",
  );
  const isWindows = installOs === "windows" && Boolean(windowsCommand);
  const activeCommand = isWindows && windowsCommand ? windowsCommand : unixCommand;

  return (
    <div className={styles.detailSection}>
      {windowsCommand && (
        <div className={styles.actionRow} role="group" aria-label="Setup platform">
          <button
            type="button"
            className={!isWindows ? styles.primaryPill : styles.secondaryPill}
            aria-pressed={!isWindows}
            onClick={() => setInstallOs("unix")}
          >
            macOS / Linux
          </button>
          <button
            type="button"
            className={isWindows ? styles.primaryPill : styles.secondaryPill}
            aria-pressed={isWindows}
            onClick={() => setInstallOs("windows")}
          >
            Windows (PowerShell)
          </button>
        </div>
      )}
      <p className={styles.detailHint}>
        {isWindows
          ? "Open PowerShell (standard user, not Administrator) and paste:"
          : "Open Terminal (standard user, not sudo) and paste:"}
      </p>
      <code className={styles.codeBox}>{activeCommand}</code>
      <button type="button" className={styles.secondaryPill} onClick={() => onCopy(activeCommand)}>
        {copiedCommand ? "Copied" : "Copy setup command"}
      </button>
    </div>
  );
}
